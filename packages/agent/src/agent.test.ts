import { plainPrompt, ProviderError } from '@cahciua/contracts';
import type {
  AcpTurnDriver,
  DriverLiveCompactionResult,
  HostStepResult,
  HostToolNotification,
  LlmStepDriver,
  PromptEnvelope,
  TokenUsage,
  ToolSchema,
} from '@cahciua/contracts';
import { createChatStores, createDatabase, runMigrations } from '@cahciua/db';
import { createLogg } from '@guiiai/logg';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAgent } from './agent';
import { runWithOverflowRecovery } from './compaction';
import { createSerialExecutor } from './serial-executor';
import { createToolExecutor } from './tool-executor';
import type { ToolDefinition } from './tool-types';
import type { AgentHistory, AgentToolCallRecord, AgentTurnEvent } from './types';

const logger = createLogg('agent-test');

const usageOf = (inputTokens: number, outputTokens = 10): TokenUsage => ({
  inputTokens,
  outputTokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

interface FakeLlmDriverOptions {
  readonly maxImagesAllowed?: number;
  readonly onStep: (ctx: {
    readonly stepNumber: number;
    readonly userPrompt?: PromptEnvelope;
    readonly tools: readonly ToolSchema[];
  }) => HostStepResult | Promise<HostStepResult>;
  readonly onToolNotifications?: (notifications: readonly HostToolNotification[]) => void;
  readonly onCompactLive?: () => DriverLiveCompactionResult | Promise<DriverLiveCompactionResult>;
  readonly onCompactCold?: () => { text: string; usage: TokenUsage } | Promise<{ text: string; usage: TokenUsage }>;
}

const createFakeLlmDriver = (options: FakeLlmDriverOptions): {
  driver: LlmStepDriver;
  stepCount: () => number;
} => {
  let steps = 0;
  const driver: LlmStepDriver = {
    mode: 'host_step',
    kind: 'llm:responses',
    model: 'gpt-test',
    ...(options.maxImagesAllowed !== undefined ? { maxImagesAllowed: options.maxImagesAllowed } : {}),
    openSession: ({ state }) => {
      let currentState = state;
      const pendingChunks: string[] = [];
      return {
        async step({ userPrompt, tools }) {
          steps += 1;
          const res = await options.onStep({ stepNumber: steps, userPrompt, tools });
          currentState = JSON.stringify({ step: steps });
          pendingChunks.push(JSON.stringify({ step: steps, toolCalls: res.toolCalls.length }));
          return res;
        },
        async recordToolResults(results) {
          pendingChunks.push(JSON.stringify({ toolResults: results.length }));
        },
        async recordToolNotifications(notifications) {
          options.onToolNotifications?.(notifications);
          pendingChunks.push(JSON.stringify({ toolNotifications: notifications }));
        },
        getState: () => currentState,
        drainPendingChunks: () => pendingChunks.splice(0, pendingChunks.length),
      };
    },
    compactLive: async () =>
      options.onCompactLive ? await options.onCompactLive() : { ok: false, reason: 'unused' },
    compactCold: async () =>
      options.onCompactCold ? await options.onCompactCold() : { text: 'Compacted summary.', usage: usageOf(200) },
    dispose: async () => {},
  };
  return { driver, stepCount: () => steps };
};

describe('agent runtime, compaction, retry, quarantine, and serial executor', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('runs stateful turn with early-stop yield, phase tracking, two-phase compaction, epoch fencing, and atomic crash recovery', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    let coldCount = 0;
    const fake = createFakeLlmDriver({
      maxImagesAllowed: 2,
      onStep: ({ stepNumber }) => {
        if (stepNumber === 1) {
          return {
            text: '',
            toolCalls: [{ callId: 'call_1', name: 'reply', args: '{"text":"yo"}' }],
            usage: usageOf(500, 20),
          };
        }
        return { text: 'recovered', toolCalls: [], usage: usageOf(150) };
      },
      onCompactLive: () => ({ ok: false, reason: 'live compaction attempted a tool call' }),
      onCompactCold: () => {
        coldCount += 1;
        if (coldCount === 2) epoch += 1;
        return { text: coldCount === 1 ? 'Compacted summary.' : 'Stale summary.', usage: usageOf(200) };
      },
    });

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
        buildColdBatch: () => ({
          nextCursor: 8,
          prompt: plainPrompt([{ kind: 'text', text: 'chatlog' }]),
          eventCount: 5,
        }),
      }),
      commitCompaction: ({ summary }) => {
        expect(agent.getStats().warm).toBe(false);
        commitOrder.push(summary);
      },
    };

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
        driver: fake.driver,
        sessionStore,
        toolOutputStore: stores.toolOutputs,
        history,
        describeImage: async () => 'alt-img',
        logger,
      },
    );

    const events: AgentTurnEvent[] = [];
    const outcome1 = await agent.runTurn({
      onEvent: ev => events.push(ev),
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
    expect(outcome1).toMatchObject({ status: 'completed', lastFedCursor: 10 });
    expect(fake.stepCount()).toBe(1);
    expect(advancedCursor).toBe(10);
    expect(agent.getStats().activeImageCount).toBe(1);
    expect(agent.getStats().warm).toBe(true);
    expect(events).toEqual([
      { type: 'tool_started', callId: 'call_1', name: 'reply' },
      { type: 'tool_ended', callId: 'call_1', name: 'reply', turnControl: 'yield' },
      { type: 'step_completed', stepNumber: 1, willContinue: false },
      { type: 'turn_ended' },
    ]);
    expect(agent.getActivity()).toMatchObject({ running: false, phase: 'idle', lastTool: 'reply', toolCallCount: 1 });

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

    const fake = createFakeLlmDriver({
      maxImagesAllowed: 0,
      onStep: () => ({
        text: '',
        toolCalls: [{ callId: 'call_img', name: 'get_img', args: '{}' }],
        usage: usageOf(100),
      }),
    });

    const imgTool: ToolDefinition = {
      name: 'get_img',
      description: 'img',
      schema: v.object({}),
      meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
      execute: () => ({ content: [{ kind: 'image', data: Buffer.from('x'), mimeType: 'image/webp' }] }),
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
        driver: fake.driver,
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
    expect(agent.getStats().warm).toBe(false);
    expect(agent.hasUnfinishedTurn()).toBe(false);
    expect(stores.session('primary').load()).toBeNull();
  });

  it('retries retryable rate_limited/transient provider errors with Retry-After and returns finalText', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const fake = createFakeLlmDriver({
      onStep: ({ stepNumber }) => {
        if (stepNumber === 1)
          throw new ProviderError('rate_limited', 'slow down', { status: 429, retryAfterMs: 0 });
        if (stepNumber === 2)
          throw new ProviderError('transient', 'bad gateway', { status: 502 });
        return { text: 'finalized answer', toolCalls: [], usage: usageOf(150) };
      },
    });

    const texts: string[] = [];
    const agent = createAgent(
      {
        role: 'subagent:1:root.worker',
        systemPrompt: 'sys',
        tools: [],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
        retry: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
      },
      {
        driver: fake.driver,
        sessionStore: stores.session('subagent:1:root.worker'),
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
    if (outcome.status === 'completed') expect(outcome.finalText).toBe('finalized answer');
    expect(fake.stepCount()).toBe(3);
    expect(texts).toEqual(['finalized answer']);
  });

  it('honors stop_batch early-stop only when all sibling tools succeed and no new input arrived', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    let sendShouldFail = true;
    const sendTool: ToolDefinition = {
      name: 'message_agent',
      description: 'send',
      schema: v.object({ target: v.string() }),
      meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
      execute: () => (sendShouldFail
        ? { content: JSON.stringify({ error: 'send failed' }), isError: true }
        : { content: JSON.stringify({ target: '/root' }) }),
    };
    const stopSelfTool: ToolDefinition = {
      name: 'stop_agent',
      description: 'stop self',
      schema: v.object({ target: v.string() }),
      meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
      execute: () => ({ content: JSON.stringify({ ok: true }), turnControl: 'stop_batch' }),
    };

    const fake = createFakeLlmDriver({
      onStep: ({ stepNumber }) => {
        if (stepNumber === 1) {
          return {
            text: '',
            toolCalls: [
              { callId: 'c1', name: 'message_agent', args: JSON.stringify({ target: '/root' }) },
              { callId: 'c2', name: 'stop_agent', args: JSON.stringify({ target: '/root/worker' }) },
            ],
            usage: usageOf(50),
          };
        }
        if (stepNumber === 2) {
          sendShouldFail = false;
          return {
            text: '',
            toolCalls: [
              { callId: 'c3', name: 'message_agent', args: JSON.stringify({ target: '/root' }) },
              { callId: 'c4', name: 'stop_agent', args: JSON.stringify({ target: '/root/worker' }) },
            ],
            usage: usageOf(50),
          };
        }
        throw new Error('Unexpected step 3 after successful stop_batch');
      },
    });

    const agent = createAgent(
      {
        role: 'subagent:1:root.worker',
        systemPrompt: 'sys',
        tools: [sendTool, stopSelfTool],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
      },
      {
        driver: fake.driver,
        sessionStore: stores.session('subagent:1:root.worker'),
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

    const outcome = await agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 1, prompt: plainPrompt([{ kind: 'text', text: 'task' }]) }),
        loadDelta: () => ({ cursor: 1, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    expect(outcome.status).toBe('completed');
    expect(fake.stepCount()).toBe(2);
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
      acquireSession: async () => ({
        async runTurn(_prompt, options) {
          turnCallIdx += 1;
          // 1. Pre-send transient error -> retries cleanly without advancing cursor.
          if (turnCallIdx === 1)
            throw new ProviderError('transient', 'attach hiccup');
          // 2. First turn succeeds cleanly.
          if (turnCallIdx === 2) {
            options.onSendEntered?.();
            return { text: 'first ok', usage: usageOf(50) };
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
      compactCold: async () => ({ text: 'sum', usage: usageOf(1, 1) }),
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
    expect(agent.getStats().warm).toBe(true);

    // Turn 2 fails post-send -> MUST NOT retry blindly (turnCallIdx stays 3) and MUST quarantine session row.
    await expect(agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 20, prompt: plainPrompt([{ kind: 'text', text: 'full' }]) }),
        loadDelta: () => ({ cursor: 20, prompt: plainPrompt([{ kind: 'text', text: 'delta 20' }]), hasExternalContent: true }),
      },
    })).rejects.toThrow('mid-flight disconnect');

    expect(turnCallIdx).toBe(3);
    expect(agent.getStats().warm).toBe(false);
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

    const fake = createFakeLlmDriver({
      onStep: () => { throw new ProviderError('transient', 'boom', { status: 500 }); },
    });

    const agent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
        retry: { maxRetries: 0 },
      },
      {
        driver: fake.driver,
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
    expect(agent.getStats().warm).toBe(false);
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

  it('executes freeform tools with raw strings or lowered { input } objects and flags validation/runtime errors', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const seenInputs: string[] = [];
    const freeformTool: ToolDefinition = {
      kind: 'freeform',
      name: 'exec',
      description: 'Run code',
      format: { type: 'grammar', syntax: 'lark', definition: 'start: /\\s\\S*/' },
      meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
      execute: input => {
        seenInputs.push(input);
        return { content: `ran:${input}` };
      },
    };
    const strictTool: ToolDefinition = {
      name: 'strict_tool',
      description: 'Strict schema tool',
      schema: v.object({ count: v.number() }),
      meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
      execute: () => {
        throw new Error('boom');
      },
    };

    const exec = createToolExecutor({
      tools: [freeformTool, strictTool],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });

    expect(exec.schemas[0]).toMatchObject({ kind: 'freeform', name: 'exec' });

    const direct = await exec.execute({ callId: 'c1', name: 'exec', args: 'text(1 + 1);' });
    const lowered = await exec.execute({ callId: 'c2', name: 'exec', args: { input: 'text(2 + 2);' } });
    expect(direct.isError).toBeUndefined();
    expect((direct.content[0] as { text: string }).text).toBe('ran:text(1 + 1);');
    expect((lowered.content[0] as { text: string }).text).toBe('ran:text(2 + 2);');
    expect(seenInputs).toEqual(['text(1 + 1);', 'text(2 + 2);']);

    const badArgs = await exec.execute({ callId: 'c3', name: 'strict_tool', args: { count: 'nope' } });
    expect(badArgs.isError).toBe(true);
    const runtimeErr = await exec.execute({ callId: 'c4', name: 'strict_tool', args: { count: 1 } });
    expect(runtimeErr.isError).toBe(true);
    expect((runtimeErr.content[0] as { text: string }).text).toContain('boom');
  });

  it('binary-halves oversized cold compaction slices on context_overflow and honors onSendEntered fencing in compactLive', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const items = ['m1', 'm2', 'm3', 'm4'];
    let cursor = 0;
    let currentSummary = '';
    const coldSeenPrompts: string[] = [];
    const seenBudgets: number[] = [];
    const committed: Array<{ nextCursor: number; summary: string }> = [];
    const fake = createFakeLlmDriver({
      onStep: () => ({ text: 'ok', toolCalls: [], usage: usageOf(500) }),
      onCompactCold: () => {
        const text = coldSeenPrompts.at(-1)!;
        if (text.includes('m1') && text.includes('m4'))
          throw new ProviderError('context_overflow', 'evicted slice exceeds prompt limit');
        if (text.includes('m1')) return { text: 'Half 1 summary', usage: usageOf(100) };
        expect(text).toContain('Half 1 summary');
        return { text: 'Merged 1+2 summary', usage: usageOf(120) };
      },
    });

    const halvingAgent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [],
        compaction: {
          maxContextTokens: 100_000,
          fallbackSystemPrompt: 'compact sys',
          fallbackInstruction: 'summarize cold',
        },
        retry: { maxRetries: 0 },
      },
      {
        driver: fake.driver,
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: {
          advanceCursor: () => {},
          appendToolCall: () => {},
          estimateWindowTokens: () => (cursor < items.length ? 150_000 : 10_000),
          selectCompaction: ({ coldBatchTokenBudget }) => {
            if (cursor >= items.length) return null;
            seenBudgets.push(coldBatchTokenBudget);
            const remaining = items.slice(cursor);
            return {
              nextCursor: items.length,
              allowLive: false,
              livePrompt: 'unused',
              hasMoreColdBatches: false,
              buildColdBatch: maxEvents => {
                const count = maxEvents !== undefined ? Math.min(maxEvents, remaining.length) : remaining.length;
                const slice = remaining.slice(0, count);
                const body = `${currentSummary ? `<summary>${currentSummary}</summary>\n` : ''}${slice.join(',')}`;
                coldSeenPrompts.push(body);
                return {
                  nextCursor: cursor + count,
                  prompt: plainPrompt([{ kind: 'text', text: body }]),
                  eventCount: count,
                };
              },
            };
          },
          commitCompaction: ({ nextCursor, summary }) => {
            cursor = nextCursor;
            currentSummary = summary;
            committed.push({ nextCursor, summary });
          },
        },
        logger,
      },
    );

    expect(halvingAgent.needsCompaction()).toBe(true);
    const compacted = await halvingAgent.compact({ mode: 'threshold', maxContextTokens: 100_000 });
    expect(compacted).toBe(true);
    expect(halvingAgent.needsCompaction()).toBe(false);
    expect(committed).toEqual([
      { nextCursor: 2, summary: 'Half 1 summary' },
      { nextCursor: 4, summary: 'Merged 1+2 summary' },
    ]);
    // Second batch automatically shrinks budget after the first batch halved once on overflow.
    expect(seenBudgets).toEqual([60_000, 30_000]);

    // Verify compactLive send fence: post-send transient error must NOT retry or silently fall back to compactCold.
    let liveCalls = 0;
    let coldCalls = 0;
    const fencedDriver: AcpTurnDriver = {
      mode: 'remote_turn',
      kind: 'acp:test',
      model: 'agy-test',
      acquireSession: async () => ({
        runTurn: async (_p, opts) => {
          opts.onSendEntered?.();
          return { text: 'warm', usage: usageOf(500) };
        },
        steer: async () => false,
        getState: () => JSON.stringify({ sessionId: 's1' }),
        isHealthy: () => true,
      }),
      compactLive: async req => {
        liveCalls += 1;
        req.onSendEntered?.();
        throw new ProviderError('transient', 'post-send disconnect');
      },
      compactCold: async () => {
        coldCalls += 1;
        return { text: 'unexpected', usage: usageOf(1) };
      },
      dispose: async () => {},
    };

    const fencedAgent = createAgent(
      {
        role: 'subagent:sa-fence',
        systemPrompt: 'sys',
        tools: [],
        compaction: { maxContextTokens: 100_000, fallbackSystemPrompt: 's', fallbackInstruction: 'i' },
        retry: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
      },
      {
        driver: fencedDriver,
        sessionStore: stores.session('subagent:sa-fence'),
        toolOutputStore: stores.toolOutputs,
        history: {
          advanceCursor: () => {},
          appendToolCall: () => {},
          selectCompaction: () => ({
            nextCursor: 2,
            allowLive: true,
            livePrompt: 'summarize live',
            buildColdBatch: () => ({
              nextCursor: 2,
              prompt: plainPrompt([{ kind: 'text', text: 'log' }]),
              eventCount: 1,
            }),
          }),
          commitCompaction: () => {},
        },
        logger,
      },
    );

    await fencedAgent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 2, prompt: plainPrompt([{ kind: 'text', text: 'hello' }]) }),
        loadDelta: () => ({ cursor: 2, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    await expect(fencedAgent.compact({ mode: 'manual' })).rejects.toThrow('post-send disconnect');
    expect(liveCalls).toBe(1);
    expect(coldCalls).toBe(0);
  });

  it('steers trailing events only during continuing tool work, never on silent exit or yield', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1009');

    let latestEvent = 1;
    let deltaLoads = 0;

    const workTool: ToolDefinition = {
      name: 'work',
      description: 'continuing tool',
      schema: v.object({}),
      meta: { concurrency: 'exclusive', recordEvent: false, truncateOutput: false },
      execute: () => {
        latestEvent += 1;
        agent.notifyNewEvents();
        return { content: 'worked', turnControl: 'continue' };
      },
    };
    const replyTool: ToolDefinition = {
      name: 'reply',
      description: 'yielding tool',
      schema: v.object({}),
      meta: { concurrency: 'exclusive', recordEvent: false, truncateOutput: false },
      execute: () => {
        latestEvent += 1;
        agent.notifyNewEvents();
        return { content: 'sent', turnControl: 'yield' };
      },
    };

    const fake = createFakeLlmDriver({
      onStep: ({ stepNumber }) => {
        if (stepNumber === 1) {
          // Silent step while a new external event arrives mid-inference -> must exit without steering.
          latestEvent += 1;
          agent.notifyNewEvents();
          return { text: 'silent', toolCalls: [], usage: usageOf(100) };
        }
        if (stepNumber === 2) {
          // Continuing tool triggers an external event -> must steer into step 3.
          return { text: '', toolCalls: [{ callId: 'c1', name: 'work', args: '{}' }], usage: usageOf(120) };
        }
        // Step 3 receives steered delta and calls yielding tool while another event arrives -> must exit without step 4.
        return { text: '', toolCalls: [{ callId: 'c2', name: 'reply', args: '{}' }], usage: usageOf(140) };
      },
    });

    const agent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [workTool, replyTool],
        compaction: {
          maxContextTokens: 100_000,
          eager: false,
          fallbackSystemPrompt: 'compact sys',
          fallbackInstruction: 'summarize cold',
        },
        retry: { maxRetries: 0 },
      },
      {
        driver: fake.driver,
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: {
          getEpoch: () => 1,
          advanceCursor: () => {},
          appendToolCall: () => {},
          commitCompaction: () => {},
          selectCompaction: () => null,
        },
        logger,
      },
    );

    const ctx = {
      loadFullWindow: () => ({ cursor: 1, prompt: plainPrompt([{ kind: 'text', text: 'initial' }]) }),
      loadDelta: (afterCursor: number, reason: 'turn_start' | 'steer') => {
        deltaLoads += 1;
        return {
          cursor: latestEvent,
          prompt: plainPrompt([{ kind: 'text', text: `${reason}:${afterCursor}->${latestEvent}` }]),
          hasExternalContent: latestEvent > afterCursor,
        };
      },
    };

    // Turn 1: silent exit must stop at step 1 without consuming event 2.
    const t1 = await agent.runTurn({ context: ctx });
    expect(t1).toMatchObject({ status: 'completed', lastFedCursor: 1 });
    expect(fake.stepCount()).toBe(1);
    expect(deltaLoads).toBe(0);

    // Turn 2: turn_start loads event 2 -> step 2 calls continuing `work` (event 3 arrives) -> steers into step 3
    // -> step 3 calls yielding `reply` (event 4 arrives) -> exits immediately without step 4 or consuming event 4.
    const t2 = await agent.runTurn({ context: ctx });
    expect(t2).toMatchObject({ status: 'completed', lastFedCursor: 3 });
    expect(fake.stepCount()).toBe(3);
    expect(deltaLoads).toBe(2);
  });

  it('delivers mid-turn tool notifications during tool execution and inference, and drops idle notifications', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1007');
    const recordedNotifs: Array<readonly HostToolNotification[]> = [];

    const execTool: ToolDefinition = {
      kind: 'freeform',
      name: 'exec',
      description: 'Run code',
      meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
      execute: (_input, ctx) => {
        expect(ctx.callId).toBe('c_exec_1');
        expect(agent.injectToolNotification({
          callId: ctx.callId!,
          cellId: '1',
          toolName: 'exec',
          text: 'sync-marker',
        })).toBe(true);
        return { content: 'Script completed\nWall time 0.0 seconds\nOutput:\ndone' };
      },
    };

    const fake = createFakeLlmDriver({
      onToolNotifications: notifs => {
        recordedNotifs.push(notifs);
      },
      onStep: ({ stepNumber }) => {
        if (stepNumber === 1) {
          return {
            text: '',
            toolCalls: [{ callId: 'c_exec_1', name: 'exec', args: 'notify("sync-marker")', kind: 'freeform' }],
            usage: usageOf(100),
          };
        }
        if (stepNumber === 2) {
          // Background cell notifies while model is generating a tool-less response -> must trigger step 3.
          expect(agent.injectToolNotification({
            callId: 'c_exec_1',
            cellId: '1',
            toolName: 'exec',
            text: 'async-mid-step',
          })).toBe(true);
          return { text: 'waiting...', toolCalls: [], usage: usageOf(120) };
        }
        return { text: 'saw async marker', toolCalls: [], usage: usageOf(140) };
      },
    });

    const agent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [execTool],
        compaction: {
          maxContextTokens: 100_000,
          eager: false,
          fallbackSystemPrompt: 'compact sys',
          fallbackInstruction: 'summarize cold',
        },
        retry: { maxRetries: 0 },
      },
      {
        driver: fake.driver,
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: {
          getEpoch: () => 1,
          advanceCursor: () => {},
          appendToolCall: () => {},
          commitCompaction: () => {},
          selectCompaction: () => null,
        },
        logger,
      },
    );

    // Idle injection returns false (Codex inject_if_running semantics).
    expect(agent.injectToolNotification({
      callId: 'c_idle',
      cellId: '1',
      toolName: 'exec',
      text: 'ignored-while-idle',
    })).toBe(false);

    const outcome = await agent.runTurn({
      context: {
        loadFullWindow: () => ({ cursor: 1, prompt: plainPrompt([{ kind: 'text', text: 'start' }]) }),
        loadDelta: () => ({ cursor: 1, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    expect(outcome).toMatchObject({ status: 'completed', lastFedCursor: 1 });
    expect(fake.stepCount()).toBe(3);
    expect(recordedNotifs).toEqual([
      [{ callId: 'c_exec_1', cellId: '1', toolName: 'exec', text: 'sync-marker' }],
      [{ callId: 'c_exec_1', cellId: '1', toolName: 'exec', text: 'async-mid-step' }],
    ]);

    // Idle again after turn completion.
    expect(agent.injectToolNotification({
      callId: 'c_exec_1',
      cellId: '1',
      toolName: 'exec',
      text: 'post-turn-idle',
    })).toBe(false);
  });

  it('emits accurate turn lifecycle events across host_step reseed/eager-compaction and remote_turn turns', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1008');

    const trace: string[] = [];
    const imgTool: ToolDefinition = {
      name: 'fetch_img',
      description: 'Fetch an image',
      schema: v.object({}),
      meta: { concurrency: 'parallel', recordEvent: false, truncateOutput: false },
      execute: () => ({
        content: [{ kind: 'image', data: Buffer.from('img'), mimeType: 'image/webp' }],
        turnControl: 'continue',
      }),
    };
    const sendTool: ToolDefinition = {
      name: 'send_message',
      description: 'Send',
      schema: v.object({}),
      meta: { concurrency: 'exclusive', recordEvent: false, truncateOutput: false },
      execute: () => ({ content: '{"ok":true}', turnControl: 'yield' }),
    };

    let hostStep = 0;
    let fullWindowLoads = 0;
    const hostFake = createFakeLlmDriver({
      maxImagesAllowed: 1,
      onStep: () => {
        hostStep += 1;
        if (hostStep === 1) {
          return {
            text: '',
            toolCalls: [{ callId: 'c1', name: 'fetch_img', args: '{}' }],
            usage: usageOf(100),
          };
        }
        return {
          text: '',
          toolCalls: [{ callId: 'c2', name: 'send_message', args: '{}' }],
          usage: usageOf(500),
        };
      },
      onCompactLive: () => {
        trace.push('eager_compact');
        return { ok: true, summary: 'summary', usage: usageOf(50) };
      },
    });

    const hostAgent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [imgTool, sendTool],
        compaction: {
          maxContextTokens: 400,
          eager: true,
          fallbackSystemPrompt: 'compact sys',
          fallbackInstruction: 'compact cold',
        },
        retry: { maxRetries: 0 },
      },
      {
        driver: hostFake.driver,
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: {
          getEpoch: () => 1,
          advanceCursor: () => {},
          appendToolCall: () => {},
          selectCompaction: () => ({
            nextCursor: 5,
            allowLive: true,
            livePrompt: 'summarize',
            buildColdBatch: () => null,
          }),
          commitCompaction: () => {},
        },
        describeImage: async () => 'img-desc',
        logger,
      },
    );

    const hostOutcome = await hostAgent.runTurn({
      onEvent: ev => {
        if (ev.type === 'step_completed') trace.push(`step:${ev.stepNumber}:${ev.willContinue}`);
        else if (ev.type === 'tool_started') trace.push(`start:${ev.name}`);
        else if (ev.type === 'tool_ended') trace.push(`end:${ev.name}:${ev.turnControl}`);
        else trace.push('turn_ended');
      },
      context: {
        loadFullWindow: () => {
          fullWindowLoads += 1;
          return {
            cursor: 5,
            prompt: plainPrompt([
              { kind: 'text', text: '<image>' },
              { kind: 'image', data: Buffer.from('seed-img'), mimeType: 'image/webp' },
              { kind: 'text', text: '</image>' },
            ]),
          };
        },
        loadDelta: () => ({ cursor: 5, prompt: plainPrompt([]), hasExternalContent: false }),
      },
    });
    expect(hostOutcome.status).toBe('completed');
    expect(fullWindowLoads).toBe(2);
    // Watermark reseed after step 1 keeps step numbering across the turn, and turn_ended fires before eager compaction.
    expect(trace).toEqual([
      'start:fetch_img',
      'end:fetch_img:continue',
      'step:1:true',
      'start:send_message',
      'end:send_message:yield',
      'step:2:false',
      'turn_ended',
      'eager_compact',
    ]);

    // Remote ACP driver: yield-only step 1 never continues; continue tool enters step 2.
    const stores2 = createChatStores(db, '-1009');
    let remoteRunIdx = 0;
    const acpDriver: AcpTurnDriver = {
      mode: 'remote_turn',
      kind: 'acp:agy',
      model: 'agy-test',
      acquireSession: async () => ({
        isHealthy: () => true,
        getState: () => 's1',
        steer: async () => true,
        runTurn: async (_prompt, opts) => {
          remoteRunIdx += 1;
          opts.onSendEntered?.();
          if (remoteRunIdx === 1) {
            await opts.onToolCall({ name: 'send_message', args: {} });
            return { text: '', usage: usageOf(50) };
          }
          await opts.onToolCall({ name: 'fetch_img', args: {} });
          await opts.onToolCall({ name: 'send_message', args: {} });
          return { text: '', usage: usageOf(80) };
        },
      }),
      compactLive: async () => ({ ok: false, reason: 'unused' }),
      compactCold: async () => ({ text: 'summary', usage: usageOf(20) }),
      dispose: async () => {},
    };

    const remoteAgent = createAgent(
      {
        role: 'primary',
        systemPrompt: 'sys',
        tools: [imgTool, sendTool],
        compaction: {
          maxContextTokens: 100_000,
          eager: false,
          fallbackSystemPrompt: 'compact sys',
          fallbackInstruction: 'compact cold',
        },
        retry: { maxRetries: 0 },
      },
      {
        driver: acpDriver,
        sessionStore: stores2.session('primary'),
        toolOutputStore: stores2.toolOutputs,
        history: {
          getEpoch: () => 1,
          advanceCursor: () => {},
          appendToolCall: () => {},
          selectCompaction: () => null,
          commitCompaction: () => {},
        },
        logger,
      },
    );

    const runRemoteEvents = async (): Promise<string[]> => {
      const seq: string[] = [];
      await remoteAgent.runTurn({
        onEvent: ev => {
          if (ev.type === 'step_completed') seq.push(`step:${ev.stepNumber}:${ev.willContinue}`);
          else if (ev.type === 'tool_started') seq.push(`start:${ev.name}`);
          else if (ev.type === 'tool_ended') seq.push(`end:${ev.name}:${ev.turnControl}`);
          else seq.push('turn_ended');
        },
        context: {
          loadFullWindow: () => ({ cursor: 1, prompt: plainPrompt([{ kind: 'text', text: 'hi' }]) }),
          loadDelta: () => ({ cursor: 2, prompt: plainPrompt([{ kind: 'text', text: 'next' }]), hasExternalContent: true }),
        },
      });
      return seq;
    };

    expect(await runRemoteEvents()).toEqual([
      'start:send_message',
      'end:send_message:yield',
      'step:1:false',
      'turn_ended',
    ]);
    expect(await runRemoteEvents()).toEqual([
      'start:fetch_img',
      'end:fetch_img:continue',
      'step:1:true',
      'start:send_message',
      'end:send_message:yield',
      'step:2:false',
      'turn_ended',
    ]);
  });
});
