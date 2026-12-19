import type {
  AgentDriver,
  ChatEvent,
  ChatPlatform,
  HostStepResult,
  LlmStepDriver,
  PromptEnvelope,
  TokenUsage,
  ToolSchema,
} from '@cahciua/contracts';
import type { DB } from '@cahciua/db';
import { createChatStores, createDatabase, runMigrations } from '@cahciua/db';
import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSubagentManager } from './subagent-manager';
import { subagentSessionRole } from './subagent-runner';
import type { ResolvedChatConfig, ResolvedSubagentsConfig } from '../config/config';
import type { ChatEnv } from '../env';

const logger = createLogg('subagent-manager-test');

const usageOf = (inputTokens = 10, outputTokens = 5): TokenUsage => ({
  inputTokens,
  outputTokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

const makeStubPlatform = (): ChatPlatform => ({
  channelName: 'telegram',
  botUserId: 'bot-1',
  botUsername: 'testbot',
  start: async () => {},
  stop: async () => {},
  sendMessage: async () => ({ messageId: 'm1', date: 1 }),
  sendSticker: async () => ({ messageId: 'm2', date: 1 }),
  setMessageReaction: async () => {},
  sendTypingAction: async () => {},
  setTypingPolling: () => {},
  downloadMessageMedia: async () => undefined,
  banSpammer: async () => ({ status: 'rejected', reason: 'message_limit', detail: 'stub' }),
});

interface StepContext {
  readonly agentPath: string;
  readonly stepNumber: number;
  readonly userPrompt?: PromptEnvelope;
  readonly tools: readonly ToolSchema[];
  readonly signal?: AbortSignal;
}

const createTestEnv = (options: {
  readonly onStep: (ctx: StepContext) => Promise<HostStepResult> | HostStepResult;
  readonly onDriverDisposed?: (role: string) => void;
  readonly maxConcurrent?: number;
  readonly maxDepth?: number;
  readonly idleTtlMs?: number;
}): {
  readonly db: DB;
  readonly env: ChatEnv;
  readonly subagentsConfig: ResolvedSubagentsConfig;
  readonly reports: Array<{ readonly eventId: number; readonly event: ChatEvent }>;
} => {
  const db = createDatabase(':memory:', logger);
  runMigrations(db, logger);
  const stores = createChatStores(db, '-1001');
  const reports: Array<{ readonly eventId: number; readonly event: ChatEvent }> = [];

  const workerEndpoint = {
    apiBaseUrl: 'https://llm.example/v1',
    apiKey: 'k',
    model: 'worker-model',
    apiFormat: 'responses' as const,
  };
  const subagentsConfig: ResolvedSubagentsConfig = {
    backend: {
      kind: 'llm',
      key: 'worker',
      endpoint: workerEndpoint,
    },
    maxConcurrent: options.maxConcurrent ?? 5,
    maxDepth: options.maxDepth ?? 3,
    idleTtlMs: options.idleTtlMs ?? 86_400_000,
    tools: ['bash', 'read_tool_output'],
  };

  const config: ResolvedChatConfig = {
    primary: subagentsConfig.backend,
    systemFiles: [],
    sendTypingAction: false,
    blockedUserIds: new Set(),
    operatorUserIds: new Set(),
    debounce: { initialDelayMs: 10, typingExtendMs: 10, maxDelayMs: 50 },
    compaction: { maxContextTokens: 100_000, keepMinMessages: 5, keepMaxMessages: 20, keepMaxTokens: 20_000 },
    probe: { model: workerEndpoint },
    maxAnimationFrames: 5,
    subagents: subagentsConfig,
    tools: { banSpammer: false },
  };

  const resolveAgentPathForRole = (role: string): string => {
    const match = stores.subagents.loadAllLive().find(r => subagentSessionRole(r) === role);
    if (!match) throw new Error(`No live subagent matching role: ${role}`);
    return match.agentPath;
  };

  const createDriver = (_ref: unknown, ctx: { readonly role: string }): AgentDriver => {
    expect(ctx.role).not.toContain('/');
    const agentPath = resolveAgentPathForRole(ctx.role);
    let stepNumber = 0;
    const driver: LlmStepDriver = {
      mode: 'host_step',
      kind: 'llm:worker',
      model: 'worker-model',
      openSession: () => {
        let chunks: string[] = [];
        return {
          step: async ({ userPrompt, tools, signal }) => {
            stepNumber += 1;
            const res = await options.onStep({
              agentPath,
              stepNumber,
              userPrompt,
              tools,
              signal,
            });
            chunks.push(`step:${stepNumber}`);
            return res;
          },
          recordToolResults: async () => {},
          recordToolNotifications: async () => {},
          getState: () => JSON.stringify({ stepNumber }),
          drainPendingChunks: () => {
            const out = chunks;
            chunks = [];
            return out;
          },
        };
      },
      compactLive: async () => ({ ok: false, reason: 'unused' }),
      compactCold: async () => ({ text: 'summary', usage: usageOf() }),
      dispose: async () => {
        options.onDriverDisposed?.(ctx.role);
      },
    };
    return driver;
  };

  const env: ChatEnv = {
    chatId: '-1001',
    config,
    stores,
    services: {
      platform: makeStubPlatform(),
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      memoryLimits: { maxUserChars: 2000, maxChatChars: 8000 },
      stickerPacks: {
        buildWindowSnapshot: () => ({
          favorites: { packs: [], total: 0, skipped: 0, shown: 0, omitted: 0 },
        }),
        control: {
          addFavorite: async () => { throw new Error('unused'); },
          removeFavorite: () => ({ removed: false }),
          listFavorites: () => ({ packs: [], total: 0, skipped: 0, shown: 0, omitted: 0 }),
          viewPack: async () => { throw new Error('unused'); },
          resolvePackSticker: async () => { throw new Error('unused'); },
          recordPackUsed: () => {},
        },
        onChatProfile: () => {},
        syncTracked: async () => {},
        startPolling: () => {},
        stop: async () => {},
      },
      createDriver,
      logger,
    },
    logger,
  };

  return { db, env, subagentsConfig, reports };
};

const flattenPromptText = (prompt?: PromptEnvelope): string =>
  (prompt?.stableGroups ?? [])
    .flat()
    .map(p => (p.kind === 'text' ? p.text : '[image]'))
    .join('\n');

describe('SubagentManager tree orchestration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('spawns a worker, delivers message_agent + self-stop without extra step, and resumes idle worker on follow-up message', async () => {
    const stepCounts = new Map<string, number>();
    const promptsSeen: string[] = [];

    const { env, subagentsConfig, reports } = createTestEnv({
      onStep: ({ agentPath, stepNumber, userPrompt }) => {
        stepCounts.set(agentPath, stepNumber);
        promptsSeen.push(flattenPromptText(userPrompt));
        if (stepNumber === 1) {
          return {
            text: '',
            toolCalls: [
              { callId: 'c1', name: 'message_agent', args: JSON.stringify({ target: '/root', message: 'first report' }) },
              { callId: 'c2', name: 'stop_agent', args: JSON.stringify({ target: '/root/research' }) },
            ],
            usage: usageOf(),
          };
        }
        return {
          text: '',
          toolCalls: [
            { callId: 'c3', name: 'message_agent', args: JSON.stringify({ target: '/root', message: 'follow-up report' }) },
            { callId: 'c4', name: 'stop_agent', args: JSON.stringify({ target: '/root/research' }) },
          ],
          usage: usageOf(),
        };
      },
    });

    const mgr = createSubagentManager({
      env,
      config: subagentsConfig,
      onSubagentReport: (eventId, event) => reports.push({ eventId, event }),
    });
    cleanups.push(() => mgr.dispose());

    const spawned = await mgr.rootCollab.spawnAgent({ taskName: 'research', message: 'Check release notes' });
    expect(spawned).toEqual({ agentPath: '/root/research' });

    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]!.event.payload).toEqual({
      type: 'agent_message',
      fromAgentPath: '/root/research',
      messageType: 'message',
      content: 'first report',
    });
    expect(stepCounts.get('/root/research')).toBe(1);
    expect(mgr.rootCollab.listAgents()).toEqual({
      agents: [{ agentPath: '/root/research', status: 'idle' }],
    });

    const dup = await mgr.rootCollab.spawnAgent({ taskName: 'research', message: 'again' });
    expect('error' in dup).toBe(true);

    const follow = await mgr.rootCollab.messageAgent({ target: 'research', message: 'Also check changelog' });
    expect(follow).toEqual({ target: '/root/research' });

    await vi.waitFor(() => expect(reports).toHaveLength(2));
    expect(reports[1]!.event.payload).toEqual({
      type: 'agent_message',
      fromAgentPath: '/root/research',
      messageType: 'message',
      content: 'follow-up report',
    });
    expect(promptsSeen[1]).toContain('Also check changelog');
  });

  it('supports nested spawning up to maxDepth, suppresses premature fallback while child runs, and supports sibling messaging', async () => {
    const childToolsSeen: string[][] = [];

    const { env, subagentsConfig, reports } = createTestEnv({
      maxDepth: 2,
      onStep: ({ agentPath, stepNumber, userPrompt, tools }) => {
        const promptText = flattenPromptText(userPrompt);
        if (agentPath === '/root/lead') {
          if (stepNumber === 1) {
            return {
              text: '',
              toolCalls: [
                { callId: 'l1', name: 'spawn_agent', args: JSON.stringify({ task_name: 'leaf', message: 'dig deeper' }) },
              ],
              usage: usageOf(),
            };
          }
          if (stepNumber === 2) {
            // Plain-text exit while `/root/lead/leaf` is active exercises fallback suppression to `/root`.
            return { text: 'waiting for leaf', toolCalls: [], usage: usageOf() };
          }
          expect(promptText).toContain('leaf findings');
          return {
            text: '',
            toolCalls: [
              { callId: 'l3', name: 'message_agent', args: JSON.stringify({ target: '/root', message: 'lead synthesized: leaf findings' }) },
              { callId: 'l4', name: 'stop_agent', args: JSON.stringify({ target: '/root/lead' }) },
            ],
            usage: usageOf(),
          };
        }

        if (agentPath === '/root/lead/leaf') {
          childToolsSeen.push(tools.map(t => t.name));
          // Plain-text exit with no active descendants triggers the fallback, waking `/root/lead` with a `result` message.
          return { text: 'leaf findings', toolCalls: [], usage: usageOf() };
        }

        if (agentPath === '/root/peer_a') {
          if (stepNumber === 1) {
            return {
              text: '',
              toolCalls: [
                { callId: 'a1', name: 'message_agent', args: JSON.stringify({ target: '/root/peer_b', message: 'ping from a' }) },
                { callId: 'a2', name: 'stop_agent', args: JSON.stringify({ target: '/root/peer_a' }) },
              ],
              usage: usageOf(),
            };
          }
          expect(promptText).toContain('pong from b');
          return {
            text: '',
            toolCalls: [
              { callId: 'a3', name: 'message_agent', args: JSON.stringify({ target: '/root', message: 'peer handshake ok' }) },
              { callId: 'a4', name: 'stop_agent', args: JSON.stringify({ target: '/root/peer_a' }) },
            ],
            usage: usageOf(),
          };
        }

        if (agentPath === '/root/peer_b') {
          if (stepNumber === 1 && !promptText.includes('ping from a')) {
            return {
              text: '',
              toolCalls: [
                { callId: 'b0', name: 'message_agent', args: JSON.stringify({ target: '/root', message: 'peer_b ready' }) },
                { callId: 'b0s', name: 'stop_agent', args: JSON.stringify({ target: '/root/peer_b' }) },
              ],
              usage: usageOf(),
            };
          }
          return {
            text: '',
            toolCalls: [
              { callId: 'b1', name: 'message_agent', args: JSON.stringify({ target: '/root/peer_a', message: 'pong from b' }) },
              { callId: 'b2', name: 'stop_agent', args: JSON.stringify({ target: '/root/peer_b' }) },
            ],
            usage: usageOf(),
          };
        }

        return { text: 'ok', toolCalls: [], usage: usageOf() };
      },
    });

    const mgr = createSubagentManager({
      env,
      config: subagentsConfig,
      onSubagentReport: (eventId, event) => reports.push({ eventId, event }),
    });
    cleanups.push(() => mgr.dispose());

    await mgr.rootCollab.spawnAgent({ taskName: 'lead', message: 'coordinate leaf' });
    await vi.waitFor(() => expect(reports).toHaveLength(1));

    expect(reports[0]!.event.payload).toEqual({
      type: 'agent_message',
      fromAgentPath: '/root/lead',
      messageType: 'message',
      content: 'lead synthesized: leaf findings',
    });
    expect(childToolsSeen[0]).not.toContain('spawn_agent');
    expect(childToolsSeen[0]).toContain('message_agent');

    await mgr.rootCollab.spawnAgent({ taskName: 'peer_b', message: 'stand by' });
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    await mgr.rootCollab.spawnAgent({ taskName: 'peer_a', message: 'talk to peer_b' });
    await vi.waitFor(() => expect(reports).toHaveLength(3));
    expect(reports[2]!.event.payload).toEqual({
      type: 'agent_message',
      fromAgentPath: '/root/peer_a',
      messageType: 'message',
      content: 'peer handshake ok',
    });

    expect(mgr.rootCollab.listAgents('/root/lead')).toEqual({
      agents: [
        { agentPath: '/root/lead', status: 'idle' },
        { agentPath: '/root/lead/leaf', status: 'idle' },
      ],
    });
  });

  it('queues turns past maxConcurrent, releases slot on stop_agent, evicts LRU idle runners, and resets cleanly on clearAll', async () => {
    const disposed: string[] = [];
    let slowStarted!: () => void;
    const slowStartedPromise = new Promise<void>(resolve => { slowStarted = resolve; });

    const { env, subagentsConfig, reports } = createTestEnv({
      maxConcurrent: 1,
      onDriverDisposed: role => disposed.push(role),
      onStep: async ({ agentPath, signal }) => {
        if (agentPath === '/root/slow') {
          slowStarted();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return { text: `done:${agentPath}`, toolCalls: [], usage: usageOf() };
      },
    });

    const mgr = createSubagentManager({
      env,
      config: subagentsConfig,
      maxMountedRunnersForTesting: 1,
      onSubagentReport: (eventId, event) => reports.push({ eventId, event }),
    });
    cleanups.push(() => mgr.dispose());

    await mgr.rootCollab.spawnAgent({ taskName: 'slow', message: 'long job' });
    await slowStartedPromise;

    await mgr.rootCollab.spawnAgent({ taskName: 'fast', message: 'quick job' });
    expect(mgr.rootCollab.listAgents()).toEqual({
      agents: [
        { agentPath: '/root/slow', status: 'running' },
        { agentPath: '/root/fast', status: 'queued' },
      ],
    });

    const slowRecord = env.stores.subagents.loadLive('/root/slow')!;
    expect(await mgr.rootCollab.stopAgent('/root/slow')).toEqual({ ok: true });
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]!.event.payload).toEqual({
      type: 'agent_message',
      fromAgentPath: '/root/fast',
      messageType: 'result',
      content: 'done:/root/fast',
    });

    await vi.waitFor(() => expect(disposed).toContain(subagentSessionRole(slowRecord)));

    expect('error' in await mgr.rootCollab.stopAgent('/root')).toBe(true);

    const fastGen1 = env.stores.subagents.loadLive('/root/fast')!;
    await mgr.clearAll();
    expect(mgr.rootCollab.listAgents()).toEqual({ agents: [] });
    expect(env.stores.subagents.loadById(fastGen1.id).retiredAt).not.toBeNull();
    expect(env.stores.subagents.loadEventsFromId(fastGen1.id).length).toBeGreaterThan(0);

    expect(await mgr.rootCollab.spawnAgent({ taskName: 'fast', message: 'fresh epoch' })).toEqual({ agentPath: '/root/fast' });
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    const fastGen2 = env.stores.subagents.loadLive('/root/fast')!;
    expect(fastGen2.id).not.toBe(fastGen1.id);
  });

  it('retires idle root subtrees only after the whole subtree exceeds idleTtlMs while preserving rows and traces', async () => {
    let fakeNow = Date.now();
    const { db, env, subagentsConfig, reports } = createTestEnv({
      idleTtlMs: 5_000,
      onStep: ({ agentPath, stepNumber }) => {
        if (agentPath === '/root/tree') {
          if (stepNumber === 1) {
            return {
              text: '',
              toolCalls: [
                { callId: 't1', name: 'spawn_agent', args: JSON.stringify({ task_name: 'child', message: 'subtask' }) },
              ],
              usage: usageOf(),
            };
          }
          if (stepNumber === 2) {
            return { text: 'waiting', toolCalls: [], usage: usageOf() };
          }
          return {
            text: '',
            toolCalls: [
              { callId: 't2', name: 'message_agent', args: JSON.stringify({ target: '/root', message: 'tree done' }) },
              { callId: 't3', name: 'stop_agent', args: JSON.stringify({ target: '/root/tree' }) },
            ],
            usage: usageOf(),
          };
        }
        return { text: 'child done', toolCalls: [], usage: usageOf() };
      },
    });

    const mgr = createSubagentManager({
      env,
      config: subagentsConfig,
      now: () => fakeNow,
      onSubagentReport: (eventId, event) => reports.push({ eventId, event }),
    });
    cleanups.push(() => mgr.dispose());

    await mgr.rootCollab.spawnAgent({ taskName: 'tree', message: 'run tree' });
    await vi.waitFor(() => expect(reports).toHaveLength(1));

    const parentGen1 = env.stores.subagents.loadLive('/root/tree')!;
    const childGen1 = env.stores.subagents.loadLive('/root/tree/child')!;
    expect(parentGen1).toBeTruthy();
    expect(childGen1).toBeTruthy();

    // Backdate parent past idleTtlMs while child stays within it (store stamps updated_at via Date.now()).
    const childTs = childGen1.updatedAt;
    db.$client.prepare('UPDATE subagents SET updated_at = ? WHERE id = ?').run(childTs - 10_000, parentGen1.id);
    fakeNow = childTs + 2_000;
    expect(mgr.rootCollab.listAgents()).toEqual({
      agents: [
        { agentPath: '/root/tree', status: 'idle' },
        { agentPath: '/root/tree/child', status: 'idle' },
      ],
    });

    fakeNow = childTs + 5_000;
    expect(mgr.rootCollab.listAgents()).toEqual({ agents: [] });
    expect(env.stores.subagents.loadLive('/root/tree')).toBeNull();
    expect(env.stores.subagents.loadLive('/root/tree/child')).toBeNull();

    expect(env.stores.subagents.loadById(parentGen1.id).retiredAt).toBe(fakeNow);
    expect(env.stores.subagents.loadById(childGen1.id).retiredAt).toBe(fakeNow);
    expect(env.stores.subagents.loadEventsFromId(parentGen1.id).length).toBeGreaterThan(0);
    expect(env.stores.subagents.loadEventsFromId(childGen1.id).length).toBeGreaterThan(0);

    expect(await mgr.rootCollab.spawnAgent({ taskName: 'tree', message: 'second generation' }))
      .toEqual({ agentPath: '/root/tree' });
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    const parentGen2 = env.stores.subagents.loadLive('/root/tree')!;
    expect(parentGen2.id).not.toBe(parentGen1.id);
    expect(env.stores.subagents.loadById(parentGen1.id).retiredAt).toBe(fakeNow);
  });
});
