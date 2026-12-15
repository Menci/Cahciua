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
import { createLlmBackend } from './llm-backend';
import { createSerialExecutor } from './serial-executor';
import { createToolExecutor } from './tool-executor';
import type { ToolDefinition } from './tool-types';
import type { AgentHistory, AgentToolCallRecord } from './types';

const logger = createLogg('agent-test');

const startResponsesMock = async (
  handler: (body: Record<string, unknown>, idx: number) => { status?: number; body: unknown },
): Promise<{ baseUrl: string; requests: Record<string, unknown>[]; close: () => Promise<void> }> => {
  const requests: Record<string, unknown>[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push(parsed);
      const reply = handler(parsed, requests.length);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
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

describe('agent runtime, compaction, and serial executor', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('runs stateful turn with early-stop yield, activity tracking, two-phase compaction, systemHash validation, and crash recovery', async () => {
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
        return {
          body: {
            id: 'resp_3',
            object: 'response',
            status: 'completed',
            output: [{ type: 'message', id: 'm_sum', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Compacted summary.', annotations: [] }] }],
            usage: { input_tokens: 200, output_tokens: 30, total_tokens: 230 },
          },
        };
      }
      // 4. Recovery turn after crash completes cleanly
      return {
        body: {
          id: `resp_${stepIdx}`,
          object: 'response',
          status: 'completed',
          output: [{ type: 'message', id: 'm_ok', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'recovered', annotations: [] }] }],
          usage: { input_tokens: 150, output_tokens: 10, total_tokens: 160 },
        },
      };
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
    const sessionStore = stores.session('primary');

    const history: AgentHistory = {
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

    const backend = createLlmBackend({ endpoint, chatId: '-1001', role: 'primary', logger });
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
      },
      {
        backend,
        sessionStore,
        toolOutputStore: stores.toolOutputs,
        history,
        describeImage: async () => 'alt-img',
        logger,
      },
    );

    // Turn 1: seeds with 3 images (> cap 2 -> headroom downgrades oldest 2 to keep floor(2*0.75)=1)
    // and early-stops on `yield` with ZERO second LLM round-trip.
    const outcome1 = await agent.runTurn({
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
    expect(agent.getActivity()).toMatchObject({ running: false, lastTool: 'reply', toolCallCount: 1 });

    // An agent constructed with a different static systemPrompt immediately sees warm=false via systemHash.
    const changedPromptAgent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'different-sys',
        tools: [replyTool],
        compaction: {
          maxContextTokens: 10_000,
          fallbackSystemPrompt: 'compact sys',
          fallbackInstruction: 'summarize cold',
        },
      },
      {
        backend: createLlmBackend({ endpoint, chatId: '-1001', role: 'primary', logger }),
        sessionStore,
        toolOutputStore: stores.toolOutputs,
        history,
        describeImage: async () => 'alt-img',
        logger,
      },
    );
    expect(changedPromptAgent.hasWarmSession()).toBe(false);

    // Compaction: Phase 1 live fails because model attempted tool call -> falls back to Phase 2 cold,
    // resets warm session BEFORE commitCompaction.
    const compacted = await agent.compact({ mode: 'threshold', maxContextTokens: 400 });
    expect(compacted).toBe(true);
    expect(commitOrder).toEqual(['Compacted summary.']);

    // Crash recovery: simulate crashed running row with pending tool call -> records interrupted tool & re-seeds.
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
    expect(recordedCalls[0]).toMatchObject({
      callId: 'crashed-1',
      name: 'bash',
      args: '{"command":"rm"}',
    });
    expect(recordedCalls[0]!.result).toBeUndefined();
    expect(agent.hasUnfinishedTurn()).toBe(false);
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
        compaction: {
          maxContextTokens: 100_000,
          fallbackSystemPrompt: 's',
          fallbackInstruction: 'i',
        },
      },
      {
        backend: createLlmBackend({ endpoint, chatId: '-1001', role: 'primary', logger }),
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

  it('serializes wakes and preempts in-flight work cleanly via SerialExecutor', async () => {
    const events: string[] = [];
    let releaseFirstWake!: () => void;
    let firstAborted = false;

    const lane = createSerialExecutor({
      onWake: async signal => {
        events.push('wake:start');
        await new Promise<void>(resolve => {
          releaseFirstWake = resolve;
          signal.addEventListener('abort', () => {
            firstAborted = true;
            resolve();
          }, { once: true });
        });
        events.push(signal.aborted ? 'wake:aborted' : 'wake:done');
      },
      onIdle: () => {
        events.push('idle');
      },
    });

    lane.wake();
    await vi.waitFor(() => expect(events).toEqual(['wake:start']));
    expect(lane.isBusy()).toBe(true);

    const preemptRes = await lane.enqueue(async () => {
      events.push('preempt:run');
      return 42;
    }, { preempt: true });

    expect(firstAborted).toBe(true);
    expect(preemptRes).toBe(42);
    expect(events).toEqual(['wake:start', 'wake:aborted', 'preempt:run', 'idle']);
    expect(lane.isBusy()).toBe(false);
    void releaseFirstWake;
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

    // Aborting the turn after promotion does NOT kill the backgrounded task.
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
