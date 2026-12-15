import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { plainPrompt, ProviderError } from '@cahciua/contracts';
import type { BackgroundTaskCompletion } from '@cahciua/contracts';
import { createChatStores, createDatabase, runMigrations } from '@cahciua/db';
import type { OpenAiResponsesEndpoint } from '@cahciua/llm';
import { createLogg } from '@guiiai/logg';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAgent } from './agent';
import { createBackgroundTaskManager } from './background-task';
import { runWithOverflowRecovery } from './compaction';
import { createLlmDriver } from './llm-driver';
import { createSerialExecutor } from './serial-executor';
import { createToolExecutor } from './tool-executor';
import type { ToolDefinition } from './tool-types';
import type { AcpTurnDriver, AgentHistory, AgentPhase, AgentToolCallRecord } from './types';

const logger = createLogg('agent-test');

const startResponsesMock = async (
  handler: (body: Record<string, unknown>, idx: number) => { status?: number; headers?: Record<string, string>; body: unknown },
): Promise<{ baseUrl: string; requests: Record<string, unknown>[]; close: () => Promise<void> }> => {
  const requests: Record<string, unknown>[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push(parsed);
      const reply = handler(parsed, requests.length);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    }),
  };
};

const makeTextResponse = (id: string, text: string, inputTokens = 150) => ({
  id,
  object: 'response',
  status: 'completed',
  output: [{ type: 'message', id: `m_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
  usage: { input_tokens: inputTokens, output_tokens: 10, total_tokens: inputTokens + 10 },
});

describe('agent runtime, compaction, retry, quarantine, and serial executor', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('runs stateful turn with early-stop yield, phase tracking, two-phase compaction, epoch fencing, and atomic crash recovery', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    let stepIdx = 0;
    const mock = await startResponsesMock((body, reqNum) => {
      stepIdx = reqNum;
      // 1. Seed turn returns yield tool call
      if (reqNum === 1) {
        return {
          body: {
            id: 'resp_1',
            object: 'response',
            status: 'completed',
            output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'reply', arguments: '{"text":"yo"}' }],
            usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 },
          },
        };
      }
      // 2. Live compaction (Phase 1) attempts a tool call -> falls back to Phase 2 cold compaction
      if (reqNum === 2) {
        return {
          body: {
            id: 'resp_2',
            object: 'response',
            status: 'completed',
            output: [{ type: 'function_call', id: 'fc_bad', call_id: 'call_bad', name: 'reply', arguments: '{}' }],
            usage: { input_tokens: 520, output_tokens: 10, total_tokens: 530 },
          },
        };
      }
      // 3. Cold compaction (Phase 2) returns summary text
      if (reqNum === 3) {
        expect(body.store).toBe(false);
        return { body: makeTextResponse('resp_3', 'Compacted summary.', 200) };
      }
      // 4. Epoch-fenced compaction test
      if (reqNum === 4) {
        epoch += 1;
        return { body: makeTextResponse('resp_4', 'Stale summary.', 200) };
      }
      // 5. Recovery turn after crash completes cleanly
      return { body: makeTextResponse(`resp_${stepIdx}`, 'recovered', 150) };
    });
    cleanups.push(mock.close);

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
      maxImagesAllowed: 2,
    };

    const replyTool: ToolDefinition = {
      name: 'reply',
      description: 'reply',
      schema: v.object({ text: v.string() }),
      meta: { concurrency: 'exclusive', recordEvent: false, truncateOutput: false },
      execute: () => ({ content: '{"ok":true}', turnControl: 'yield' }),
    };

    const recordedCalls: AgentToolCallRecord[] = [];
    const commitOrder: string[] = [];
    let advancedCursor = 0;
    let epoch = 1;
    const sessionStore = stores.session('primary');

    const history: AgentHistory = {
      getEpoch: () => epoch,
      advanceCursor: cursor => { advancedCursor = cursor; },
      appendToolCall: call => { recordedCalls.push(call); },
      selectCompaction: () => ({
        nextCursor: 8,
        allowLive: true,
        livePrompt: 'summarize live',
        buildFallbackSlice: () => ({
          prompt: plainPrompt([{ kind: 'text', text: 'chatlog' }]),
          itemCount: 5,
        }),
      }),
      commitCompaction: ({ summary }) => {
        expect(agent.hasWarmSession()).toBe(false);
        commitOrder.push(summary);
      },
    };

    const driver = createLlmDriver({ endpoint, chatId: '-1001', role: 'primary', logger });
    const agent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [replyTool],
        compaction: {
          maxContextTokens: 10_000,
          eager: false,
          fallbackSystemPrompt: 'compact sys',
          fallbackInstruction: 'summarize cold',
        },
        retry: { maxRetries: 0 },
      },
      {
        driver,
        sessionStore,
        toolOutputStore: stores.toolOutputs,
        history,
        describeImage: async () => 'alt-img',
        logger,
      },
    );

    const phases: AgentPhase[] = [];
    const outcome1 = await agent.runTurn({
      onPhaseChange: p => phases.push(p),
      context: {
        loadFullWindow: () => ({
          cursor: 10,
          prompt: plainPrompt([
            { kind: 'text', text: '<image>' },
            { kind: 'image', data: Buffer.from('i1'), mimeType: 'image/webp' },
            { kind: 'text', text: '</image><image>' },
            { kind: 'image', data: Buffer.from('i2'), mimeType: 'image/webp' },
            { kind: 'text', text: '</image><image>' },
            { kind: 'image', data: Buffer.from('i3'), mimeType: 'image/webp' },
            { kind: 'text', text: '</image>' },
          ]),
        }),
        loadDelta: () => ({ cursor: 10, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    expect(outcome1).toMatchObject({ status: 'completed', lastFedCursor: 10, terminated: false });
    expect(mock.requests).toHaveLength(1);
    expect(advancedCursor).toBe(10);
    expect(agent.getStats().activeImageCount).toBe(1);
    expect(agent.hasWarmSession()).toBe(true);
    expect(phases).toEqual(['compacting', 'idle', 'thinking', 'running_tools', 'yielding', 'idle']);
    expect(agent.getActivity()).toMatchObject({ running: false, phase: 'idle', activeTools: [], lastTool: 'reply', toolCallCount: 1 });

    // Compaction: Phase 1 live fails because model attempted tool call -> falls back to Phase 2 cold.
    const compacted = await agent.compact({ mode: 'threshold', maxContextTokens: 400 });
    expect(compacted).toBe(true);
    expect(commitOrder).toEqual(['Compacted summary.']);

    // Stale compaction is discarded when window epoch advances concurrently (e.g. /clear).
    const discarded = await agent.compact({ mode: 'manual' });
    expect(discarded).toBe(false);
    expect(commitOrder).toEqual(['Compacted summary.']);

    // Crash recovery: running row with pending tool call records interrupted tool & clears session atomically.
    sessionStore.replace({
      backendKind: agent.backendKind,
      modelName: agent.model,
      systemHash: 'old',
      turnState: {
        status: 'running',
        pendingTools: [{ callId: 'crashed-1', name: 'bash', args: '{"command":"rm"}' }],
      },
    });
    expect(agent.hasUnfinishedTurn()).toBe(true);

    const outcome2 = await agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 12, prompt: plainPrompt([{ kind: 'text', text: 'reseeded' }]) }),
        loadDelta: () => ({ cursor: 12, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    expect(outcome2.status).toBe('completed');
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]).toMatchObject({ callId: 'crashed-1', name: 'bash', args: '{"command":"rm"}' });
    expect(recordedCalls[0]!.result).toBeUndefined();
    expect(agent.hasUnfinishedTurn()).toBe(false);
  });

  it('quarantines warm LLM session when an error occurs after persisting unanswered tool_use chunks', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const mock = await startResponsesMock((_body, reqNum) => {
      if (reqNum === 1) {
        return {
          body: {
            id: 'resp_tool',
            object: 'response',
            status: 'completed',
            output: [{ type: 'function_call', id: 'fc_img', call_id: 'call_img', name: 'get_img', arguments: '{}' }],
            usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
          },
        };
      }
      return { body: makeTextResponse('resp_ok', 'clean reseed') };
    });
    cleanups.push(mock.close);

    const imgTool: ToolDefinition = {
      name: 'get_img',
      description: 'img',
      schema: v.object({}),
      meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
      execute: () => ({ content: [{ kind: 'image', data: Buffer.from('x'), mimeType: 'image/webp' }] }),
    };

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
      maxImagesAllowed: 0,
    };
    const agent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [imgTool],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
        retry: { maxRetries: 0 },
      },
      {
        driver: createLlmDriver({ endpoint, chatId: '-1001', role: 'primary', logger }),
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: {
          advanceCursor: () => {},
          appendToolCall: () => {},
          selectCompaction: () => null,
          commitCompaction: () => {},
        },
        // Throw during zero-cap tool image budgeting AFTER `tool_use` chunk was persisted.
        describeImage: async () => { throw new Error('VLM failed'); },
        logger,
      },
    );

    await expect(agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 5, prompt: plainPrompt([{ kind: 'text', text: 'hi' }]) }),
        loadDelta: () => ({ cursor: 5, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    })).rejects.toThrow('VLM failed');

    // Session MUST be cleared (quarantined), never left warm/idle with dangling `tool_use`.
    expect(agent.hasWarmSession()).toBe(false);
    expect(agent.hasUnfinishedTurn()).toBe(false);
    expect(stores.session('primary').load()).toBeNull();
  });

  it('retries retryable 429/502 provider errors with Retry-After and triggers completionGuard follow-up', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const mock = await startResponsesMock((_body, reqNum) => {
      if (reqNum === 1) {
        return {
          status: 429,
          headers: { 'retry-after': '0' },
          body: { error: { message: 'slow down', type: 'rate_limit_error' } },
        };
      }
      if (reqNum === 2) {
        return {
          status: 502,
          body: { error: { message: 'bad gateway', type: 'server_error' } },
        };
      }
      if (reqNum === 3) return { body: makeTextResponse('resp_3', 'plain draft') };
      return { body: makeTextResponse('resp_4', 'finalized answer') };
    });
    cleanups.push(mock.close);

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
    };
    const texts: string[] = [];
    const agent = createAgent(
      {
        role: 'subagent:sa-1',
        systemPrompt: 'sys',
        tools: [],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
        retry: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
        completionGuard: {
          check: ({ remindersSent }) => (remindersSent === 0 ? 'Please finalize your task.' : null),
        },
      },
      {
        driver: createLlmDriver({ endpoint, chatId: '-1001', role: 'subagent:sa-1', logger }),
        sessionStore: stores.session('subagent:sa-1'),
        toolOutputStore: stores.toolOutputs,
        history: {
          advanceCursor: () => {},
          appendToolCall: () => {},
          appendAssistantText: text => { texts.push(text); },
          selectCompaction: () => null,
          commitCompaction: () => {},
        },
        logger,
      },
    );

    const outcome = await agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 3, prompt: plainPrompt([{ kind: 'text', text: 'task' }]) }),
        loadDelta: () => ({ cursor: 3, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    expect(outcome.status).toBe('completed');
    expect(mock.requests).toHaveLength(4);
    expect(texts).toEqual(['plain draft', 'finalized answer']);
  });

  it('fences ACP lastFedCursor behind onSendEntered, retries pre-send failures, and quarantines post-send failures', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    let turnCallIdx = 0;
    const terminatedStates: Array<string | null> = [];
    let healthy = true;
    const remoteDriver: AcpTurnDriver = {
      mode: 'remote_turn',
      kind: 'acp:test',
      model: 'agy-test',
      isContinuationValid: state => Boolean(state),
      acquireSession: async () => ({
        async runTurn(_prompt, options) {
          turnCallIdx += 1;
          // 1. Pre-send transient error -> retries cleanly without advancing cursor.
          if (turnCallIdx === 1)
            throw new ProviderError('transient', 'attach hiccup');
          // 2. First turn succeeds cleanly.
          if (turnCallIdx === 2) {
            options.onSendEntered?.();
            return { stopReason: 'end_turn', text: 'first ok', usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } };
          }
          // 3. Second turn fails AFTER onSendEntered -> MUST quarantine (reset session) so cursor 20 is never lost.
          options.onSendEntered?.();
          healthy = false;
          throw new ProviderError('transient', 'mid-flight disconnect');
        },
        steer: async () => false,
        getState: () => JSON.stringify({ sessionId: 'remote-1' }),
        isHealthy: () => healthy,
      }),
      compactLive: async () => ({ ok: false, reason: 'unused' }),
      compactCold: async () => ({ text: 'sum', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
      terminateContinuation: async state => { terminatedStates.push(state); },
      dispose: async () => {},
    };

    const agent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
        retry: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
      },
      {
        driver: remoteDriver,
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: {
          advanceCursor: () => {},
          appendToolCall: () => {},
          selectCompaction: () => null,
          commitCompaction: () => {},
        },
        logger,
      },
    );

    const out1 = await agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 10, prompt: plainPrompt([{ kind: 'text', text: 'hello' }]) }),
        loadDelta: () => ({ cursor: 10, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    expect(out1).toMatchObject({ status: 'completed', lastFedCursor: 10 });
    expect(turnCallIdx).toBe(2);
    expect(agent.hasWarmSession()).toBe(true);

    // Turn 2 fails post-send -> MUST NOT retry blindly (turnCallIdx stays 3) and MUST quarantine session row.
    await expect(agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 20, prompt: plainPrompt([{ kind: 'text', text: 'full' }]) }),
        loadDelta: () => ({ cursor: 20, prompt: plainPrompt([{ kind: 'text', text: 'delta 20' }]), hasExternalContent: true }),
      },
    })).rejects.toThrow('mid-flight disconnect');

    expect(turnCallIdx).toBe(3);
    expect(agent.hasWarmSession()).toBe(false);
    expect(stores.session('primary').load()).toBeNull();
    expect(terminatedStates).toEqual([JSON.stringify({ sessionId: 'remote-1' })]);
  });

  it('recovers once on context_overflow via runWithOverflowRecovery', async () => {
    let attempts = 0;
    const onOverflow = vi.fn(async () => true);
    const res = await runWithOverflowRecovery({
      label: 'test',
      logger,
      onOverflow,
      run: async () => {
        attempts++;
        if (attempts === 1) throw new ProviderError('context_overflow', 'too long');
        return 'ok';
      },
    });
    expect(res).toBe('ok');
    expect(attempts).toBe(2);
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });

  it('clears running turnState on non-abort provider errors so callers do not spin-loop', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const mock = await startResponsesMock(() => ({
      status: 500,
      body: { error: { message: 'boom', type: 'server_error' } },
    }));
    cleanups.push(mock.close);

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
    };
    const agent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
        retry: { maxRetries: 0 },
      },
      {
        driver: createLlmDriver({ endpoint, chatId: '-1001', role: 'primary', logger }),
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: {
          advanceCursor: () => {},
          appendToolCall: () => {},
          selectCompaction: () => null,
          commitCompaction: () => {},
        },
        logger,
      },
    );

    await expect(agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 1, prompt: plainPrompt([{ kind: 'text', text: 'hi' }]) }),
        loadDelta: () => ({ cursor: 1, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    })).rejects.toThrow();

    expect(agent.hasUnfinishedTurn()).toBe(false);
    expect(agent.hasWarmSession()).toBe(false);
  });

  it('prioritizes preempting tasks ahead of normal queued tasks and catches onWake errors in SerialExecutor', async () => {
    const events: string[] = [];
    const errors: unknown[] = [];
    let releaseFirst!: () => void;

    const lane = createSerialExecutor({
      onWake: async () => {
        events.push('wake:throw');
        throw new Error('wake boom');
      },
      onError: err => { errors.push(err); },
      onIdle: () => { events.push('idle'); },
    });

    const firstDone = lane.enqueue(async signal => {
      events.push('normal1:start');
      await new Promise<void>(resolve => {
        releaseFirst = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      events.push(signal.aborted ? 'normal1:aborted' : 'normal1:done');
    });

    await vi.waitFor(() => expect(events).toEqual(['normal1:start']));
    const normal2 = lane.enqueue(async () => { events.push('normal2'); });
    const preempt1 = lane.enqueue(async () => { events.push('preempt1'); }, { preempt: true });

    await Promise.all([firstDone, normal2, preempt1]);
    expect(events).toEqual(['normal1:start', 'normal1:aborted', 'preempt1', 'normal2', 'idle']);

    lane.wake();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect((errors[0] as Error).message).toBe('wake boom');
    expect(lane.isBusy()).toBe(false);
    void releaseFirst;
    await lane.dispose();
  });

  it('promotes any slow tool declaring meta.background transparently with live progress and independent lifecycle', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const tasks = createBackgroundTaskManager({ maxOutputBytes: 64_000, maxTasksPerScope: 4 }, logger);
    cleanups.push(() => tasks.disposeAll());

    const completions: BackgroundTaskCompletion[] = [];
    const scope = tasks.createScope({
      toolOutputStore: stores.toolOutputs,
      onCompleted: ev => completions.push(ev),
    });

    let finishWork!: () => void;
    let observedSignalAborted = false;

    const SlowSchema = v.object({ label: v.string(), wait_ms: v.number() });
    const slowTool: ToolDefinition = {
      name: 'slow_transfer',
      description: 'generic slow tool',
      schema: SlowSchema,
      meta: {
        concurrency: 'parallel',
        recordEvent: true,
        truncateOutput: false,
        background: raw => {
          const input = raw as v.InferOutput<typeof SlowSchema>;
          return { waitMs: input.wait_ms, maxTimeoutMs: 5_000, preview: input.label, intention: 'transfer' };
        },
      },
      execute: async (raw, ctx) => {
        const input = raw as v.InferOutput<typeof SlowSchema>;
        ctx.progress?.appendOutput(`starting ${input.label}\n`);
        ctx.signal?.addEventListener('abort', () => { observedSignalAborted = true; }, { once: true });
        await new Promise<void>(resolve => { finishWork = resolve; });
        return { content: JSON.stringify({ ok: true, label: input.label }) };
      },
    };

    const exec = createToolExecutor({
      tools: [slowTool],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      backgroundTasks: scope,
      logger,
    });

    const turnAbort = new AbortController();
    const res = await exec.execute(
      { callId: 'c1', name: 'slow_transfer', args: { label: 'big.bin', wait_ms: 25 } },
      { signal: turnAbort.signal },
    );
    const payload = JSON.parse((res.content[0] as { text: string }).text) as { status: string; task_id: number; tool: string; partial_output: string };
    expect(payload).toMatchObject({ status: 'running_in_background', tool: 'slow_transfer', partial_output: 'starting big.bin\n' });

    turnAbort.abort(new Error('turn ended'));
    expect(observedSignalAborted).toBe(false);
    expect(scope.peekLiveOutput(payload.task_id)).toMatchObject({ output: 'starting big.bin\n' });

    finishWork();
    await vi.waitFor(() => expect(completions).toHaveLength(1), { timeout: 2_000 });
    expect(completions[0]).toMatchObject({
      taskId: payload.task_id,
      taskType: 'slow_transfer',
      intention: 'transfer',
      finalSummary: '{"ok":true,"label":"big.bin"}',
    });
  });
});
