import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgyProvider, createLoopbackMcpServer } from '@cahciua/acp';
import type { AcpClient, AcpClientPool, AcpContentBlock, AcpEndpoint, AcpPromptResult } from '@cahciua/acp';
import type { AgentMessagePayload, ChatEvent } from '@cahciua/contracts';
import {
  createAgentSessionStore,
  createDatabase,
  createSubagentStore,
  runMigrations,
} from '@cahciua/db';
import { getLlmProtocol, LlmHttpError } from '@cahciua/llm';
import type { LlmCallResult, LlmEndpoint } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAcpAgentSession } from './acp-session';
import { createSubagentManager } from './subagent-manager';
import { createBackgroundCommandManager, parseSubagentOwnerKey } from '../background-task';
import type { ResolvedSubagentsConfig } from '../config/config';
import type { CahciuaTool } from '../tools';
import { createBashTool } from '../tools/bash';
import { createTool } from '../tools/create-tool';
import { createManageTaskTool } from '../tools/manage-task';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('subagent-manager-test');
const anthropicCall = vi.spyOn(getLlmProtocol('anthropic-messages'), 'call');
const responsesCall = vi.spyOn(getLlmProtocol('responses'), 'call');
const mcpServers: ReturnType<typeof createLoopbackMcpServer>[] = [];

const usage = { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };

const makeLlmEndpoint = (model = 'sub-model'): LlmEndpoint => ({
  apiBaseUrl: 'https://llm.example',
  apiKey: 'key',
  model,
  apiFormat: 'anthropic-messages',
});

const makeAcpEndpoint = (name = 'agy'): AcpEndpoint => ({
  name,
  provider: 'agy',
  model: 'claude-sonnet',
  thoughtLevel: 'high',
  command: 'agy',
  args: [],
  workspaceDir: '/tmp/unused-mock',
  turnTimeoutSec: 30,
  processPerSession: false,
});

const makeDummyTool = (name: string, result = 'ok', requiresFollowUp = true): CahciuaTool => createTool({
  name,
  description: `${name} tool`,
  schema: v.object({ input: v.optional(v.string()) }),
  execute: () => ({ content: result, requiresFollowUp }),
});

const toolUseResult = (
  callId: string,
  name: string,
  input: Record<string, unknown>,
  overrideUsage = usage,
): LlmCallResult => ({
  entries: [{
    role: 'assistant',
    content: [{ type: 'tool_use', id: callId, name, input }],
  }],
  text: '',
  toolCalls: [{ callId, name, args: JSON.stringify(input) }],
  usage: overrideUsage,
  forceApplied: false,
});

const waitUntil = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

beforeEach(() => {
  anthropicCall.mockReset();
});

afterEach(async () => {
  await Promise.all(mcpServers.splice(0).map(s => s.close()));
});

describe('createSubagentManager', () => {
  it('runs 0-RAM idle lifecycle with lazy re-hydration across restart, strict tool ceiling including read_old_messages, and single-source agent_message reports', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1001';
      const subagentStore = createSubagentStore(db, chatId);
      const emittedToMain: ChatEvent<AgentMessagePayload>[] = [];

      const defaultEndpoint = makeLlmEndpoint('sub-default');
      const researchEndpoint = makeLlmEndpoint('sub-research');
      const models = new Map<string, LlmEndpoint>([
        ['sub-default', defaultEndpoint],
        ['sub-research', researchEndpoint],
      ]);

      const config: ResolvedSubagentsConfig = {
        backend: { kind: 'llm', modelKey: 'sub-default', model: defaultEndpoint },
        maxConcurrent: 1,
        presets: new Map([
          ['research', {
            name: 'research',
            backend: { kind: 'llm', modelKey: 'sub-research', model: researchEndpoint },
            tools: ['web_search', 'bash', 'read_old_messages'],
            description: 'Web research preset',
          }],
        ]),
      };

      const mixedTools: CahciuaTool[] = [
        makeDummyTool('send_message'),
        makeDummyTool('react'),
        makeDummyTool('ban_spammer'),
        makeDummyTool('start_subagent'),
        makeDummyTool('bash', 'branch=main'),
        makeDummyTool('web_search', 'search results'),
        makeDummyTool('download_file', 'downloaded'),
        makeDummyTool('read_old_messages', '<message id="42">old context</message>'),
      ];

      const manager1 = createSubagentManager({
        chatId,
        config,
        maxContextEstTokens: 50_000,
        models,
        createInternalTools: () => mixedTools,
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emittedToMain.push(event); },
        logger,
      });
      manager1.start();

      anthropicCall.mockResolvedValueOnce(
        toolUseResult('c1', 'message_main', { type: 'question', message: 'Which branch should I inspect?' }),
      );

      const started = manager1.startSubagent({
        task: 'Check repository status',
        context: 'Focus on active release branch',
        expectedOutput: 'One-line summary',
        preset: 'research',
      });
      expect(started).toEqual({ ok: true, subagentId: 'sa-1', status: 'running', preset: 'research' });

      await waitUntil(() => subagentStore.load('sa-1')?.status === 'idle' && manager1.getLoadedRuntimeIdsForTesting().length === 0);
      expect(manager1.getLoadedRuntimeIdsForTesting()).toEqual([]);
      expect(emittedToMain).toHaveLength(1);
      expect(emittedToMain[0]!.payload).toEqual({
        type: 'agent_message',
        fromAgentId: 'sa-1',
        messageType: 'question',
        content: 'Which branch should I inspect?',
        final: false,
      });

      const persisted = subagentStore.load('sa-1')!;
      expect(persisted.configSnapshot).toEqual({
        backendRef: { kind: 'llm', modelKey: 'sub-research' },
        toolNames: ['bash', 'web_search', 'read_old_messages'],
      });

      const call1 = anthropicCall.mock.calls[0]![0];
      expect(call1.endpoint.model).toBe('sub-research');
      expect((call1.tools ?? []).map(t => t.name)).toEqual([
        'message_main',
        'finalize_subagent',
        'bash',
        'web_search',
        'read_old_messages',
      ]);
      expect(manager1.getActiveSubagents()).toEqual([
        expect.objectContaining({ subagentId: 'sa-1', status: 'idle', preset: 'research', backend: 'llm:sub-research' }),
      ]);

      await manager1.dispose();

      // Clear presets across restart so re-hydration must resolve from the persisted snapshot.
      const manager2 = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-default', model: defaultEndpoint },
          maxConcurrent: 1,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        createInternalTools: () => mixedTools,
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emittedToMain.push(event); },
        logger,
      });
      manager2.start();
      expect(manager2.getLoadedRuntimeIdsForTesting()).toEqual([]);

      anthropicCall
        .mockResolvedValueOnce(toolUseResult('c2', 'read_old_messages', {}))
        .mockResolvedValueOnce(toolUseResult('c3', 'finalize_subagent', {
          message: 'Checked main branch',
          result: 'Clean working tree on main',
        }));

      expect(await manager2.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Check message 42 and finish.',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });

      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized' && manager2.getLoadedRuntimeIdsForTesting().length === 0);

      const call2 = anthropicCall.mock.calls[1]![0];
      expect(call2.endpoint.model).toBe('sub-research');
      expect((call2.tools ?? []).map(t => t.name)).toEqual([
        'message_main',
        'finalize_subagent',
        'bash',
        'web_search',
        'read_old_messages',
      ]);
      const call2Body = JSON.stringify(call2.entries);
      expect(call2Body).toContain('Check repository status');
      expect(call2Body).toContain('Check message 42 and finish.');

      expect(emittedToMain).toHaveLength(2);
      expect(emittedToMain[1]!.payload).toEqual({
        type: 'agent_message',
        fromAgentId: 'sa-1',
        messageType: 'result',
        content: 'Checked main branch\n\nClean working tree on main',
        final: true,
      });

      expect(await manager2.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'too late',
      })).toEqual({ error: expect.any(String) });

      await manager2.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('auto-resumes running subagents on startup and queues overflow beyond maxConcurrent', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1002';
      const subagentStore = createSubagentStore(db, chatId);
      const model = makeLlmEndpoint('sub-m');
      const models = new Map([['sub-m', model]]);

      let startedCalls = 0;
      const hangUntilAborted = (params: { signal?: AbortSignal }) => new Promise<LlmCallResult>((_resolve, reject) => {
        startedCalls++;
        params.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });

      anthropicCall
        .mockImplementationOnce(hangUntilAborted)
        .mockImplementationOnce(hangUntilAborted);

      const manager1 = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-m', model },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        createInternalTools: () => [],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: () => {},
        logger,
      });
      manager1.start();

      expect(manager1.startSubagent({ task: 'Subagent 1 active task' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      expect(manager1.startSubagent({ task: 'Subagent 2 queued task' })).toMatchObject({ ok: true, subagentId: 'sa-2' });
      await waitUntil(() => startedCalls === 2);

      await manager1.dispose();
      expect(subagentStore.load('sa-1')?.status).toBe('running');
      expect(subagentStore.load('sa-2')?.status).toBe('running');

      let releaseSa1Resume!: () => void;
      const sa1ResumeGate = new Promise<void>(r => { releaseSa1Resume = r; });
      let sa1ResumedCallEntries = '';
      let sa2ResumedCallEntries = '';
      let sa1StartedResume!: () => void;
      const sa1StartedResumeP = new Promise<void>(r => { sa1StartedResume = r; });

      anthropicCall
        .mockImplementationOnce(async params => {
          sa1ResumedCallEntries = JSON.stringify(params.entries);
          sa1StartedResume();
          await sa1ResumeGate;
          return toolUseResult('f1', 'finalize_subagent', { message: 'sa-1 recovered cleanly' });
        })
        .mockImplementationOnce(async params => {
          sa2ResumedCallEntries = JSON.stringify(params.entries);
          return toolUseResult('f2', 'finalize_subagent', { message: 'sa-2 dequeued and finished' });
        });

      const emitted2: ChatEvent<AgentMessagePayload>[] = [];
      const manager2 = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-m', model },
          maxConcurrent: 1,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        createInternalTools: () => [],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted2.push(event); },
        logger,
      });
      manager2.start();

      await sa1StartedResumeP;
      expect(manager2.getLoadedRuntimeIdsForTesting()).toEqual(['sa-1']);
      expect(sa1ResumedCallEntries).toContain('status=resumed_after_restart');

      releaseSa1Resume();
      await waitUntil(() =>
        subagentStore.load('sa-1')?.status === 'finalized'
        && subagentStore.load('sa-2')?.status === 'finalized'
        && manager2.getLoadedRuntimeIdsForTesting().length === 0);

      expect(sa2ResumedCallEntries).toContain('Subagent 2 queued task');
      expect(sa2ResumedCallEntries).toContain('status=resumed_after_restart');
      expect(emitted2.map(e => `${e.payload.fromAgentId}:${e.payload.content}`)).toEqual([
        'sa-1:sa-1 recovered cleanly',
        'sa-2:sa-2 dequeued and finished',
      ]);

      await manager2.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('fails loudly without silent fallback when a snapshot model or ACP backend is removed from config, and rejects malformed persisted IDs', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1003';
      const subagentStore = createSubagentStore(db, chatId);
      const defaultModel = makeLlmEndpoint('default-m');

      subagentStore.create({
        subagentId: 'sa-1',
        status: 'idle',
        preset: 'deleted-preset',
        backend: 'llm:removed-model',
        configSnapshot: {
          backendRef: { kind: 'llm', modelKey: 'removed-model' },
          toolNames: ['bash'],
        },
        task: 'Idle task on removed model',
        context: null,
        expectedOutput: null,
      });
      subagentStore.create({
        subagentId: 'sa-2',
        status: 'running',
        preset: 'deleted-acp-preset',
        backend: 'acp:removed-acp',
        configSnapshot: {
          backendRef: { kind: 'acp', acpKey: 'removed-acp' },
          toolNames: ['bash'],
        },
        task: 'Running task on removed ACP',
        context: null,
        expectedOutput: null,
      });

      const emitted: ChatEvent<AgentMessagePayload>[] = [];
      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'default', model: defaultModel },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models: new Map([['default', defaultModel]]),
        createInternalTools: () => [makeDummyTool('bash')],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });

      manager.start();
      expect(subagentStore.load('sa-2')?.status).toBe('failed');
      expect(subagentStore.load('sa-2')?.errorMessage).toContain('removed-acp');
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.payload).toMatchObject({
        fromAgentId: 'sa-2',
        messageType: 'error',
        final: true,
      });

      const res = await manager.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'continue',
      });
      expect(res).toEqual({ error: expect.stringContaining('removed-model') });
      expect(subagentStore.load('sa-1')?.status).toBe('failed');
      expect(anthropicCall).not.toHaveBeenCalled();

      await manager.dispose();

      subagentStore.create({
        subagentId: 'malformed-id',
        status: 'idle',
        preset: null,
        backend: 'llm:default-m',
        configSnapshot: {
          backendRef: { kind: 'llm', modelKey: 'default' },
          toolNames: [],
        },
        task: 'Corrupted subagent id',
        context: null,
        expectedOutput: null,
      });
      expect(() => createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'default', model: defaultModel },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models: new Map([['default', defaultModel]]),
        createInternalTools: () => [],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: () => {},
        logger,
      })).toThrow();
    } finally {
      db.$client.close();
    }
  });

  it('compacts LLM subagent context mid-turn via cache-friendly live prefix when inputTokens exceed threshold and resumes with seedSummary', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1004';
      const subagentStore = createSubagentStore(db, chatId);
      const subModel = makeLlmEndpoint('sub-m');

      let firstTurnSystem = '';
      let firstTurnTools: string[] = [];
      let compactionCallSystem = '';
      let compactionCallTools: string[] = [];
      let compactionPrompt = '';
      let postCompactionEntries = '';
      let postFollowUpEntries = '';
      let subCalls = 0;

      anthropicCall.mockImplementation(async params => {
        if (params.label.includes(':live')) {
          compactionCallSystem = params.system;
          compactionCallTools = params.tools?.map(t => t.name) ?? [];
          compactionPrompt = JSON.stringify(params.entries);
          return {
            entries: [{ role: 'assistant', content: [{ type: 'text', text: 'Progress: step 1 ran bash and found marker-xyz.' }] }],
            text: 'Progress: step 1 ran bash and found marker-xyz.',
            toolCalls: [],
            usage,
            forceApplied: false,
          };
        }
        subCalls++;
        if (subCalls === 1) {
          firstTurnSystem = params.system;
          firstTurnTools = params.tools?.map(t => t.name) ?? [];
          return toolUseResult('b1', 'bash', {}, {
            inputTokens: 500,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          });
        }
        if (subCalls === 2) {
          postCompactionEntries = JSON.stringify(params.entries);
          return toolUseResult('u1', 'message_main', { type: 'question', message: 'Ready for next step?' });
        }
        postFollowUpEntries = JSON.stringify(params.entries);
        return toolUseResult('fin', 'finalize_subagent', { message: 'Finished after compaction' });
      });

      const emitted: ChatEvent<AgentMessagePayload>[] = [];
      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-m', model: subModel },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 200,
        models: new Map([['sub-m', subModel]]),
        createInternalTools: () => [makeDummyTool('bash', 'found marker-xyz in logs')],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });
      manager.start();

      expect(manager.startSubagent({
        task: 'Analyze huge build output',
        context: 'Check for marker-xyz',
      })).toMatchObject({ ok: true, subagentId: 'sa-1' });

      await waitUntil(() => subagentStore.load('sa-1')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);

      const initialMessageId = subagentStore.loadMessages('sa-1')[0]!.id;
      expect(subagentStore.load('sa-1')?.compactedUpToMessageId).toBe(initialMessageId);
      expect(compactionCallSystem).toBe(firstTurnSystem);
      expect(compactionCallTools).toEqual(firstTurnTools);
      expect(compactionPrompt).toContain('Analyze huge build output');
      expect(compactionPrompt).toContain('found marker-xyz in logs');
      // Post-compaction seed uses summary cleanly with 0 new inbox messages and does NOT re-inject compacted message #1.
      expect(postCompactionEntries).toContain('Progress: step 1 ran bash and found marker-xyz.');
      expect(postCompactionEntries).not.toContain('Analyze huge build output');

      expect(await manager.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Post-compaction follow-up instruction',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });

      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized');
      expect(postFollowUpEntries).toContain('Post-compaction follow-up instruction');
      expect(postFollowUpEntries).not.toContain('Analyze huge build output');
      expect(emitted.at(-1)?.payload).toMatchObject({
        fromAgentId: 'sa-1',
        messageType: 'result',
        content: 'Finished after compaction',
        final: true,
      });

      await manager.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('compacts ACP subagent context via live ACP session when inputTokens exceed threshold and resumes with seedSummary', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1004b';
      const subagentStore = createSubagentStore(db, chatId);
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);
      const endpoint = makeAcpEndpoint('agy');

      let nextSid = 1;
      const mcpUrls = new Map<string, string>();
      const closed: string[] = [];
      let postCompactionSeedText = '';
      let sa1Call = 0;

      const callMcp = async (url: string, name: string, args: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        expect(res.ok).toBe(true);
        return await res.json();
      };

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          const sid = `acp-${nextSid++}`;
          if (p.mcpServers[0]) mcpUrls.set(sid, p.mcpServers[0].url);
          return sid;
        },
        resumeSession: async (sid, p) => {
          if (p.mcpServers[0]) mcpUrls.set(sid, p.mcpServers[0].url);
        },
        closeSession: async sid => { closed.push(sid); },
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async (sid, blocks) => {
          const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
          if (sid === 'acp-1') {
            sa1Call++;
            if (sa1Call === 1) {
              await callMcp(mcpUrls.get(sid)!, 'message_main', { type: 'question', message: 'Need approval?' });
              return {
                stopReason: 'end_turn',
                text: '',
                thoughts: '',
                usage: { inputTokens: 500, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 520 },
              };
            }
            return {
              stopReason: 'end_turn',
              text: 'ACP progress summary: asked main for approval.',
              thoughts: '',
              usage: { inputTokens: 520, outputTokens: 30, cachedReadTokens: 480, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 1030 },
            };
          }
          expect(sid).toBe('acp-2');
          postCompactionSeedText = text;
          await callMcp(mcpUrls.get(sid)!, 'finalize_subagent', { message: 'ACP done after compaction' });
          return {
            stopReason: 'end_turn',
            text: '',
            thoughts: '',
            usage: { inputTokens: 80, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 90 },
          };
        },
        steerTurn: () => false,
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const acpPool: AcpClientPool = {
        getClient: () => client,
        disposeAll: async () => {},
      };

      const emitted: ChatEvent<AgentMessagePayload>[] = [];
      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'acp', acp: endpoint },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 200,
        models: new Map(),
        acp: { endpoints: new Map([['agy', endpoint]]), acpPool, mcpServer },
        createInternalTools: () => [makeDummyTool('bash', 'ok')],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });
      manager.start();

      expect(manager.startSubagent({
        task: 'Large ACP investigation',
      })).toMatchObject({ ok: true, subagentId: 'sa-1' });

      await waitUntil(() => subagentStore.load('sa-1')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);

      const initialMessageId = subagentStore.loadMessages('sa-1')[0]!.id;
      expect(subagentStore.load('sa-1')?.compactedUpToMessageId).toBe(initialMessageId);
      expect(closed).toContain('acp-1');

      expect(await manager.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Approved, finish up',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });

      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized');
      expect(postCompactionSeedText).toContain('ACP progress summary: asked main for approval.');
      expect(postCompactionSeedText).toContain('Approved, finish up');
      expect(postCompactionSeedText).not.toContain('Large ACP investigation');
      expect(emitted.at(-1)?.payload).toMatchObject({
        fromAgentId: 'sa-1',
        messageType: 'result',
        content: 'ACP done after compaction',
        final: true,
      });

      await manager.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('supports ACP subagents with 0-RAM idle (closeRemote=false), lazy resume, steering, and kill_subagent closing remote ACP session even while idle', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1005';
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);
      const endpoint = makeAcpEndpoint('agy');

      let nextSid = 1;
      const mcpUrls = new Map<string, string>();
      const steers = new Map<string, AcpContentBlock[][]>();
      const resumed: string[] = [];
      const cancelled: string[] = [];
      const closed: string[] = [];
      const turnHandlers = new Map<string, (mcpUrl: string, sid: string) => Promise<AcpPromptResult>>();

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          const sid = `acp-${nextSid++}`;
          mcpUrls.set(sid, p.mcpServers[0]!.url);
          return sid;
        },
        resumeSession: async (sid, p) => {
          resumed.push(sid);
          mcpUrls.set(sid, p.mcpServers[0]!.url);
        },
        closeSession: async sid => { closed.push(sid); },
        setConfigOption: async () => {},
        cancelSession: sid => { cancelled.push(sid); },
        runTurn: async sid => {
          const handler = turnHandlers.get(sid);
          if (!handler) throw new Error(`No turnHandler registered for ${sid}`);
          return await handler(mcpUrls.get(sid)!, sid);
        },
        steerTurn: (sid, blocks) => {
          const list = steers.get(sid) ?? [];
          list.push(blocks);
          steers.set(sid, list);
          return true;
        },
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const acpPool: AcpClientPool = {
        getClient: () => client,
        disposeAll: async () => {},
      };

      const callMcp = async (url: string, name: string, args: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        expect(res.ok).toBe(true);
        return await res.json();
      };

      const primaryStore = createAgentSessionStore(db, chatId, 'primary');
      const primarySession = createAcpAgentSession({ chatId, client, mcpServer, store: primaryStore, logger });
      turnHandlers.set('acp-1', async () => ({
        stopReason: 'end_turn',
        text: '',
        thoughts: '',
        usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
      }));
      await primarySession.runTurn({
        systemPrompt: 'primary sys',
        tools: [makeDummyTool('send_message', '{"ok":true}', false)],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({ segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'hi' }] }], lastFedEventId: 1, cursorMs: 0 }),
        hooks: { onProcessedEventId: () => {} },
      });

      const subagentStore = createSubagentStore(db, chatId);
      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'acp', acp: endpoint },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models: new Map(),
        acp: { endpoints: new Map([['agy', endpoint]]), acpPool, mcpServer },
        createInternalTools: () => [makeDummyTool('bash', 'acp-bash-ok')],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: () => {},
        logger,
      });
      manager.start();

      let sa1Turn = 0;
      let sa1ReadyForSteer!: () => void;
      const sa1ReadyP = new Promise<void>(r => { sa1ReadyForSteer = r; });
      let releaseSa1!: () => void;
      const sa1Gate = new Promise<void>(r => { releaseSa1 = r; });

      turnHandlers.set('acp-2', async mcpUrl => {
        sa1Turn++;
        if (sa1Turn === 1) {
          await callMcp(mcpUrl, 'message_main', { type: 'question', message: 'Need input' });
        } else {
          await callMcp(mcpUrl, 'bash', { input: 'ls' });
          sa1ReadyForSteer();
          await sa1Gate;
          await callMcp(mcpUrl, 'finalize_subagent', { message: 'ACP work complete' });
        }
        return {
          stopReason: 'end_turn',
          text: '',
          thoughts: '',
          usage: { inputTokens: 30, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 40 },
        };
      });

      expect(manager.startSubagent({ task: 'Run ACP task' })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(closed).not.toContain('acp-2');

      expect(await manager.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Proceed now',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
      await sa1ReadyP;
      expect(resumed).toContain('acp-2');

      expect(await manager.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Also check tests',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
      await waitUntil(() => (steers.get('acp-2')?.length ?? 0) === 1);
      expect(JSON.stringify(steers.get('acp-2'))).toContain('Also check tests');

      releaseSa1();
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(closed).toContain('acp-2');

      turnHandlers.set('acp-3', async mcpUrl => {
        await callMcp(mcpUrl, 'message_main', { type: 'update', message: 'waiting idle' });
        return {
          stopReason: 'end_turn',
          text: '',
          thoughts: '',
          usage: { inputTokens: 15, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 20 },
        };
      });
      expect(manager.startSubagent({ task: 'Idle killable ACP task' })).toEqual({ ok: true, subagentId: 'sa-2', status: 'running' });
      await waitUntil(() => subagentStore.load('sa-2')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);

      const killIdleRes = await manager.killSubagent('sa-2');
      expect(killIdleRes).toEqual({ ok: true, subagentId: 'sa-2', status: 'killed' });
      expect(subagentStore.load('sa-2')?.status).toBe('killed');
      expect(closed).toContain('acp-3');
      expect(createAgentSessionStore(db, chatId, 'subagent:sa-2').loadActive()).toBeNull();

      let sa3Running!: () => void;
      const sa3RunningP = new Promise<void>(r => { sa3Running = r; });
      let releaseSa3!: () => void;
      const sa3Gate = new Promise<void>(r => { releaseSa3 = r; });
      turnHandlers.set('acp-4', async () => {
        sa3Running();
        await sa3Gate;
        return {
          stopReason: 'cancelled',
          text: '',
          thoughts: '',
          usage: { inputTokens: 5, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 5 },
        };
      });
      expect(manager.startSubagent({ task: 'Running killable ACP task' })).toEqual({ ok: true, subagentId: 'sa-3', status: 'running' });
      await sa3RunningP;

      const killRunningRes = await manager.killSubagent('sa-3');
      expect(killRunningRes).toEqual({ ok: true, subagentId: 'sa-3', status: 'killed' });
      expect(cancelled).toContain('acp-4');
      expect(closed).toContain('acp-4');
      releaseSa3();

      await manager.dispose();
      await primarySession.dispose();
      expect(closed).not.toContain('acp-1');
    } finally {
      db.$client.close();
    }
  });

  it('never strands messageSubagent dispatched synchronously or in a microtask during idle exit and propagates dispose errors', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1006';
      const subagentStore = createSubagentStore(db, chatId);
      const model = makeLlmEndpoint('sub-m');
      const models = new Map([['sub-m', model]]);

      const silentResult: LlmCallResult = {
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'thinking' }] }],
        text: 'thinking',
        toolCalls: [],
        usage,
        forceApplied: false,
      };

      anthropicCall
        .mockResolvedValueOnce(silentResult)
        .mockResolvedValueOnce(silentResult)
        .mockResolvedValueOnce(toolUseResult('fin', 'finalize_subagent', { message: 'All 3 turns ran' }))
        .mockResolvedValueOnce(toolUseResult('fin2', 'finalize_subagent', { message: 'Slot free' }));

      let idleEventCount = 0;
      const pendingFollowUps: Promise<unknown>[] = [];
      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-m', model },
          maxConcurrent: 1,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        createInternalTools: () => [],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => {
          if (event.payload.fromAgentId !== 'sa-1' || event.payload.final) return;
          idleEventCount++;
          if (idleEventCount === 1) {
            pendingFollowUps.push(manager.messageSubagent({
              subagentId: 'sa-1',
              type: 'instruction',
              message: 'sync follow-up',
            }).then(res => {
              expect(res).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
            }));
          } else if (idleEventCount === 2) {
            queueMicrotask(() => {
              pendingFollowUps.push(manager.messageSubagent({
                subagentId: 'sa-1',
                type: 'instruction',
                message: 'microtask follow-up',
              }).then(res => {
                expect(res).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
              }));
            });
          }
        },
        logger,
      });
      manager.start();

      expect(manager.startSubagent({ task: 'Multi-turn idle race test' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized');
      await Promise.all(pendingFollowUps);
      expect(idleEventCount).toBe(2);

      expect(manager.startSubagent({ task: 'Verify slot released' })).toMatchObject({ ok: true, subagentId: 'sa-2' });
      await waitUntil(() => subagentStore.load('sa-2')?.status === 'finalized');

      await manager.dispose();
      expect(() => manager.startSubagent({ task: 'After dispose' })).toThrow();
      await expect(manager.messageSubagent({ subagentId: 'sa-1', type: 'instruction', message: 'hi' })).rejects.toThrow();
      await expect(manager.killSubagent('sa-1')).rejects.toThrow();
    } finally {
      db.$client.close();
    }
  });

  it('retries transient upstream errors with backoff, returns recoverable idle on exhaustion keeping sessions alive, and aborts backoff on kill', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1007';
      const subagentStore = createSubagentStore(db, chatId);
      const model = makeLlmEndpoint('sub-m');
      const models = new Map([['sub-m', model]]);
      const emitted: ChatEvent<AgentMessagePayload>[] = [];

      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-m', model },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        retryDelaysMs: [5, 10],
        createInternalTools: () => [],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });
      manager.start();

      // 1) Transient 502 recovers on retry without notifying main of failure.
      anthropicCall
        .mockRejectedValueOnce(new Error('Messages API 502: SS: EOF'))
        .mockResolvedValueOnce(toolUseResult('fin1', 'finalize_subagent', { message: 'Recovered after 502' }));

      expect(manager.startSubagent({ task: 'Transient retry task' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized');
      expect(anthropicCall).toHaveBeenCalledTimes(2);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.payload).toMatchObject({ fromAgentId: 'sa-1', messageType: 'result', final: true });

      // 2) Exhausted transient retries transition to recoverable idle (final=false), NOT terminal failed,
      //    and subsequent messageSubagent resumes and finalizes cleanly.
      anthropicCall.mockReset();
      emitted.length = 0;
      anthropicCall
        .mockRejectedValueOnce(new Error('Messages API 429: rate limited'))
        .mockRejectedValueOnce(new Error('Messages API 503: unavailable'))
        .mockRejectedValueOnce(new Error('TypeError: fetch failed'))
        .mockResolvedValueOnce(toolUseResult('fin2', 'finalize_subagent', { message: 'Completed after recovery' }));

      expect(manager.startSubagent({ task: 'Exhausted transient task' })).toMatchObject({ ok: true, subagentId: 'sa-2' });
      await waitUntil(() => subagentStore.load('sa-2')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(anthropicCall).toHaveBeenCalledTimes(3);
      expect(subagentStore.load('sa-2')).toMatchObject({
        status: 'idle',
        finalizedAt: null,
        errorMessage: 'TypeError: fetch failed',
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.payload).toMatchObject({
        fromAgentId: 'sa-2',
        messageType: 'error',
        final: false,
      });

      expect(await manager.messageSubagent({
        subagentId: 'sa-2',
        type: 'instruction',
        message: 'Retry now',
      })).toEqual({ ok: true, subagentId: 'sa-2', status: 'running' });
      await waitUntil(() => subagentStore.load('sa-2')?.status === 'finalized');
      expect(subagentStore.load('sa-2')?.errorMessage).toBeNull();

      // 3) Deterministic 400 error skips retry immediately and returns recoverable idle (not failed).
      anthropicCall.mockReset();
      emitted.length = 0;
      anthropicCall.mockRejectedValueOnce(new Error('Messages API 400: exceeded 512 token budget'));
      expect(manager.startSubagent({ task: 'Non-transient 400 task' })).toMatchObject({ ok: true, subagentId: 'sa-3' });
      await waitUntil(() => subagentStore.load('sa-3')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(anthropicCall).toHaveBeenCalledTimes(1);
      expect(emitted[0]!.payload).toMatchObject({ fromAgentId: 'sa-3', messageType: 'error', final: false });

      await manager.dispose();

      // 4) killSubagent during a long retry backoff aborts sleep immediately.
      const slowRetryManager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-m', model },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        retryDelaysMs: [60_000],
        createInternalTools: () => [],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: () => {},
        logger,
      });
      slowRetryManager.start();
      anthropicCall.mockReset();
      let firstFailed!: () => void;
      const firstFailedP = new Promise<void>(r => { firstFailed = r; });
      anthropicCall.mockImplementationOnce(async () => {
        firstFailed();
        throw new Error('Messages API 502: SS: EOF');
      });

      expect(slowRetryManager.startSubagent({ task: 'Kill during backoff' })).toMatchObject({ ok: true, subagentId: 'sa-4' });
      await firstFailedP;
      const startedKillMs = Date.now();
      expect(await slowRetryManager.killSubagent('sa-4')).toEqual({ ok: true, subagentId: 'sa-4', status: 'killed' });
      await slowRetryManager.dispose();
      expect(Date.now() - startedKillMs).toBeLessThan(2000);
    } finally {
      db.$client.close();
    }
  });

  it('tracks live runtime progress during tool execution and isolates/reaps owner background tasks without leaking to primary', async () => {
    const db = createDatabase(':memory:', logger);
    const rootDir = mkdtempSync(join(tmpdir(), 'cahciua-sa-bg-test-'));
    const outputDir = join(rootDir, 'task-logs');
    const primaryCompletions: string[] = [];
    let manager!: ReturnType<typeof createSubagentManager>;
    const bgManager = createBackgroundCommandManager({
      shell: ['/bin/bash', '-c'],
      outputDir,
      retentionCount: 10,
      logger,
      onTaskCompleted: (ownerKey, completion) => {
        const subagentOwner = parseSubagentOwnerKey(ownerKey);
        if (subagentOwner) {
          void manager.onBackgroundTaskCompleted(subagentOwner.subagentId, completion);
          return;
        }
        primaryCompletions.push(ownerKey);
      },
    });
    try {
      runMigrations(db, logger);
      const chatId = '-1008';
      const subagentStore = createSubagentStore(db, chatId);
      const model = makeLlmEndpoint('sub-m');
      const models = new Map([['sub-m', model]]);
      const emitted: ChatEvent<AgentMessagePayload>[] = [];

      let toolRunning!: () => void;
      const toolRunningP = new Promise<void>(r => { toolRunning = r; });
      let releaseTool!: () => void;
      const toolGate = new Promise<void>(r => { releaseTool = r; });
      let afterToolBeforeNextLlm!: () => void;
      const afterToolP = new Promise<void>(r => { afterToolBeforeNextLlm = r; });
      let releaseNextLlm!: () => void;
      const nextLlmGate = new Promise<void>(r => { releaseNextLlm = r; });

      manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-m', model },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        createInternalTools: ownerKey => [
          createBashTool({
            runCommand: params => bgManager.runCommand(ownerKey, params),
            defaultWaitMs: 5000,
          }),
          createManageTaskTool({
            listTasks: () => bgManager.listTasks(ownerKey),
            readTaskOutput: (taskId, offset, limit) => bgManager.readTaskOutput(ownerKey, taskId, offset, limit),
            killTask: taskId => bgManager.killTask(ownerKey, taskId),
          }),
          createTool({
            name: 'web_search',
            description: 'slow search',
            schema: v.object({ q: v.optional(v.string()) }),
            execute: async () => {
              toolRunning();
              await toolGate;
              return { content: 'search-ok', requiresFollowUp: true };
            },
          }),
        ],
        reapBackgroundTasks: ownerKey => { bgManager.reapOwner(ownerKey); },
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });
      manager.start();

      // 1) Progress visibility during and after tool execution.
      anthropicCall
        .mockResolvedValueOnce(toolUseResult('t1', 'web_search', { q: 'progress' }))
        .mockImplementationOnce(async () => {
          afterToolBeforeNextLlm();
          await nextLlmGate;
          return toolUseResult('t2', 'finalize_subagent', { message: 'Progress checked' });
        });

      expect(manager.startSubagent({ task: 'Track runtime progress' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      await toolRunningP;
      expect(manager.getActiveSubagents()[0]).toMatchObject({
        subagentId: 'sa-1',
        status: 'running',
        startedAt: expect.any(Number),
        currentTool: 'web_search',
        toolCallCount: 1,
      });
      expect(manager.listSubagents()[0]).toMatchObject({
        subagentId: 'sa-1',
        currentTool: 'web_search',
        toolCallCount: 1,
      });

      releaseTool();
      await afterToolP;
      const betweenTools = manager.getActiveSubagents()[0]!;
      expect(betweenTools.currentTool).toBeUndefined();
      expect(betweenTools.lastTool).toBe('web_search');
      expect(betweenTools.toolCallCount).toBe(1);

      releaseNextLlm();
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(manager.listSubagents().find(s => s.subagentId === 'sa-1')?.currentTool).toBeUndefined();

      // 2) Subagent launches a background bash task, goes idle, and receives its own completion
      //    without leaking into primary's tasks or primary's completions.
      anthropicCall.mockReset();
      const releaseFile = join(rootDir, 'bg-release');
      let wokeEntries = '';
      anthropicCall
        .mockResolvedValueOnce(toolUseResult('bg1', 'bash', {
          command: `echo sub-bg-start; while [ ! -f "${releaseFile}" ]; do sleep 0.02; done; echo sub-bg-finished`,
          wait_ms: 0,
          timeout_seconds: 30,
          intention: 'subagent bg build',
        }))
        .mockResolvedValueOnce(toolUseResult('m1', 'message_main', {
          type: 'update',
          message: 'Waiting for background build',
        }))
        .mockImplementationOnce(async params => {
          wokeEntries = JSON.stringify(params.entries);
          return toolUseResult('fbg', 'finalize_subagent', { message: 'BG build completed' });
        });

      expect(manager.startSubagent({ task: 'Run background build' })).toMatchObject({ ok: true, subagentId: 'sa-2' });
      await waitUntil(() => subagentStore.load('sa-2')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(bgManager.getActiveTasks(chatId)).toEqual([]);
      expect(bgManager.getActiveTasks(`${chatId}:subagent:sa-2`)).toHaveLength(1);

      writeFileSync(releaseFile, '');
      await waitUntil(() => subagentStore.load('sa-2')?.status === 'finalized');
      expect(primaryCompletions).toEqual([]);
      expect(wokeEntries).toContain('<runtime-event type=\\"task_completed\\"');
      expect(wokeEntries).toContain('sub-bg-finished');
      expect(bgManager.listTasks(`${chatId}:subagent:sa-2`)).toEqual([]);

      // 3) Killing a subagent with a lingering background command reaps its process cleanly.
      anthropicCall.mockReset();
      anthropicCall
        .mockResolvedValueOnce(toolUseResult('bg2', 'bash', {
          command: 'sleep 30',
          wait_ms: 0,
          timeout_seconds: 30,
        }))
        .mockResolvedValueOnce(toolUseResult('m2', 'message_main', {
          type: 'update',
          message: 'Started sleep 30',
        }));

      expect(manager.startSubagent({ task: 'Killable bg task' })).toMatchObject({ ok: true, subagentId: 'sa-3' });
      await waitUntil(() => subagentStore.load('sa-3')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(bgManager.getActiveTasks(`${chatId}:subagent:sa-3`)).toHaveLength(1);

      expect(await manager.killSubagent('sa-3')).toEqual({ ok: true, subagentId: 'sa-3', status: 'killed' });
      expect(bgManager.getActiveTasks(`${chatId}:subagent:sa-3`)).toEqual([]);
      expect(bgManager.listTasks(`${chatId}:subagent:sa-3`)).toEqual([]);
      expect(primaryCompletions).toEqual([]);

      await manager.dispose();
    } finally {
      bgManager.shutdown();
      db.$client.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent messageSubagent across ACP idle unload, preserves remote ACP session on transient error, and archives SQLite row even when unloaded closeSession throws', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1009';
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);
      const endpoint = makeAcpEndpoint('agy');

      let nextSid = 1;
      const mcpUrls = new Map<string, string>();
      const closed: string[] = [];
      let resumeFailuresRemaining = 0;
      let throwOnClose = false;
      let turnHandlers = new Map<string, (mcpUrl: string) => Promise<AcpPromptResult>>();

      // Wrap mcpServer.registerChat to assert unregister completes before re-register on the same mcpKey.
      const registeredKeys = new Set<string>();
      let duplicateMcpCollision = false;
      const originalRegister = mcpServer.registerChat.bind(mcpServer);
      const guardedMcpServer = {
        ...mcpServer,
        registerChat: async (...args: Parameters<typeof mcpServer.registerChat>) => {
          const [key] = args;
          if (registeredKeys.has(key)) duplicateMcpCollision = true;
          registeredKeys.add(key);
          const reg = await originalRegister(...args);
          return {
            ...reg,
            unregister: () => {
              registeredKeys.delete(key);
              reg.unregister();
            },
          };
        },
      };

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          const sid = `acp-${nextSid++}`;
          mcpUrls.set(sid, p.mcpServers[0]!.url);
          return sid;
        },
        resumeSession: async (sid, p) => {
          if (resumeFailuresRemaining > 0) {
            resumeFailuresRemaining--;
            throw new Error('ACP connection closed temporarily');
          }
          mcpUrls.set(sid, p.mcpServers[0]!.url);
        },
        closeSession: async sid => {
          closed.push(sid);
          if (throwOnClose) throw new Error('remote close RPC failed');
        },
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async sid => await turnHandlers.get(sid)!(mcpUrls.get(sid)!),
        steerTurn: () => true,
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const acpPool: AcpClientPool = {
        getClient: () => client,
        disposeAll: async () => {},
      };

      const callMcp = async (url: string, name: string, args: Record<string, unknown>) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        expect(res.ok).toBe(true);
      };

      const subagentStore = createSubagentStore(db, chatId);
      const emitted: ChatEvent<AgentMessagePayload>[] = [];
      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'acp', acp: endpoint },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models: new Map(),
        retryDelaysMs: [5],
        acp: { endpoints: new Map([['agy', endpoint]]), acpPool, mcpServer: guardedMcpServer },
        createInternalTools: () => [],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });
      manager.start();

      let turn1Ended!: () => void;
      const turn1EndedP = new Promise<void>(r => { turn1Ended = r; });
      let turnCount = 0;
      turnHandlers = new Map([
        ['acp-1', async mcpUrl => {
          turnCount++;
          if (turnCount === 1) {
            await callMcp(mcpUrl, 'message_main', { type: 'question', message: 'Ready?' });
            queueMicrotask(() => { turn1Ended(); });
          } else {
            await callMcp(mcpUrl, 'message_main', { type: 'update', message: 'Still alive' });
          }
          return {
            stopReason: 'end_turn',
            text: '',
            thoughts: '',
            usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
          };
        }],
      ]);

      expect(manager.startSubagent({ task: 'ACP transition serialization' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      await turn1EndedP;

      // Immediately dispatch concurrent messageSubagent right as turn 1 winds down to idle.
      expect(await manager.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Continue cleanly',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
      await waitUntil(() => turnCount === 2 && subagentStore.load('sa-1')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(duplicateMcpCollision).toBe(false);

      // Transient resumeSession error exhausts retries -> returns recoverable idle with closeRemote=false!
      resumeFailuresRemaining = 2;
      expect(await manager.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Trigger transient resume failure',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'idle' && manager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(closed).not.toContain('acp-1');
      expect(createAgentSessionStore(db, chatId, 'subagent:sa-1').loadActive()?.providerSessionId).toBe('acp-1');
      expect(emitted.at(-1)?.payload).toMatchObject({ fromAgentId: 'sa-1', messageType: 'error', final: false });

      // Unloaded killSubagent whose remote closeSession throws STILL archives the SQLite row in finally.
      throwOnClose = true;
      await expect(manager.killSubagent('sa-1')).rejects.toThrow('remote close RPC failed');
      expect(subagentStore.load('sa-1')?.status).toBe('killed');
      expect(createAgentSessionStore(db, chatId, 'subagent:sa-1').loadActive()).toBeNull();

      // Teardown emitToMain error after idle unload does NOT misattribute failure to the subagent or leak the concurrency slot.
      throwOnClose = false;
      let throwNextIdleEmit = true;
      const emitted2: ChatEvent<AgentMessagePayload>[] = [];
      const teardownManager = createSubagentManager({
        chatId: '-1010',
        config: {
          backend: { kind: 'acp', acp: endpoint },
          maxConcurrent: 1,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models: new Map(),
        acp: { endpoints: new Map([['agy', endpoint]]), acpPool, mcpServer: guardedMcpServer },
        createInternalTools: () => [],
        subagentStore: createSubagentStore(db, '-1010'),
        createSessionStore: role => createAgentSessionStore(db, '-1010', role),
        onAgentMessageEvent: event => {
          emitted2.push(event);
          if (throwNextIdleEmit) {
            throwNextIdleEmit = false;
            throw new Error('main event sink failed');
          }
        },
        logger,
      });
      teardownManager.start();
      turnHandlers.set('acp-2', async () => ({
        stopReason: 'end_turn',
        text: '',
        thoughts: '',
        usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
      }));
      turnHandlers.set('acp-3', async mcpUrl => {
        await callMcp(mcpUrl, 'finalize_subagent', { message: 'slot available' });
        return {
          stopReason: 'end_turn',
          text: '',
          thoughts: '',
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
        };
      });
      expect(teardownManager.startSubagent({ task: 'Silent turn with failing idle emit' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      const store1010 = createSubagentStore(db, '-1010');
      await waitUntil(() => store1010.load('sa-1')?.status === 'idle' && teardownManager.getLoadedRuntimeIdsForTesting().length === 0);
      expect(store1010.load('sa-1')?.errorMessage).toBeNull();
      expect(closed).not.toContain('acp-2');
      // Slot is released cleanly so sa-2 can start immediately.
      expect(teardownManager.startSubagent({ task: 'Confirm slot freed after teardown error' })).toMatchObject({ ok: true, subagentId: 'sa-2' });
      await waitUntil(() => store1010.load('sa-2')?.status === 'finalized');
      expect(emitted2.some(e => e.payload.fromAgentId === 'sa-1' && e.payload.messageType === 'error')).toBe(false);

      await teardownManager.dispose();
      await manager.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('recovers from HTTP 400 context overflow on an active subagent session via immediate compaction and single retry', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1097';
      const subagentStore = createSubagentStore(db, chatId);
      const model = makeLlmEndpoint('sub-overflow');
      const models = new Map([['sub-overflow', model]]);
      const emitted: ChatEvent<AgentMessagePayload>[] = [];

      const manager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-overflow', model },
          maxConcurrent: 1,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models,
        createInternalTools: () => [makeDummyTool('bash', 'huge output')],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });
      manager.start();

      // Step 1 commits an active session with entries so step 2 triggers overflow recovery; the second 400 overflows live-prefix compaction into tool-less fallback.
      anthropicCall
        .mockResolvedValueOnce(toolUseResult('c1', 'bash', { input: 'go' }))
        .mockRejectedValueOnce(new LlmHttpError('Messages API', 400, '{"error":{"message":"prompt is too long: 210000 > 200000"}}'))
        .mockRejectedValueOnce(new LlmHttpError('Messages API', 400, '{"error":{"message":"prompt is too long"}}'))
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'Compacted subagent progress' }] }],
          text: 'Compacted subagent progress',
          toolCalls: [],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce(toolUseResult('c2', 'finalize_subagent', { message: 'Recovered after overflow' }));

      expect(manager.startSubagent({ task: 'Long running research' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized' && manager.getLoadedRuntimeIdsForTesting().length === 0);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.payload).toMatchObject({
        type: 'agent_message',
        fromAgentId: 'sa-1',
        messageType: 'result',
        content: 'Recovered after overflow',
        final: true,
      });
      await manager.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('carries forward persisted multimodal tool calls and images when a subagent resumes on a different LLM provider', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1098';
      const subagentStore = createSubagentStore(db, chatId);
      const imgBytes = Buffer.from('subagent-chart-webp');

      const anthropicEndpoint: LlmEndpoint = {
        apiBaseUrl: 'https://llm.example',
        apiKey: 'key',
        model: 'claude-sub',
        apiFormat: 'anthropic-messages',
      };
      const responsesEndpoint: LlmEndpoint = {
        apiBaseUrl: 'https://llm.example',
        apiKey: 'key',
        model: 'gpt-sub',
        apiFormat: 'responses',
      };

      const readImageTool = createTool({
        name: 'read_image',
        description: 'read image',
        schema: v.object({ file: v.string() }),
        execute: () => ({
          content: [{ kind: 'image', data: imgBytes, mimeType: 'image/webp', detail: 'high' }],
          requiresFollowUp: true,
        }),
      });
      const bashTool = makeDummyTool('bash', '<message id="9"><b>raw html</b></message>');

      const manager1 = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-model', model: anthropicEndpoint },
          maxConcurrent: 1,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models: new Map([['sub-model', anthropicEndpoint]]),
        createInternalTools: () => [readImageTool, bashTool],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: () => {},
        logger,
      });
      manager1.start();

      anthropicCall
        .mockResolvedValueOnce(toolUseResult('c1', 'read_image', { file: 'chart.webp' }))
        .mockResolvedValueOnce(toolUseResult('c2', 'bash', { input: 'cat log' }))
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'Waiting for follow-up.' }] }],
          text: 'Waiting for follow-up.',
          toolCalls: [],
          usage,
          forceApplied: false,
        });

      expect(manager1.startSubagent({ task: 'Analyze chart and log' })).toMatchObject({ ok: true, subagentId: 'sa-1' });
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'idle' && manager1.getLoadedRuntimeIdsForTesting().length === 0);
      await manager1.dispose();

      responsesCall.mockReset();
      responsesCall.mockResolvedValueOnce({
        entries: [{
          type: 'function_call',
          call_id: 'fc_final',
          name: 'finalize_subagent',
          arguments: JSON.stringify({ message: 'Switched cleanly with image and XML intact' }),
        }],
        text: '',
        toolCalls: [{
          callId: 'fc_final',
          name: 'finalize_subagent',
          args: JSON.stringify({ message: 'Switched cleanly with image and XML intact' }),
        }],
        usage,
        forceApplied: false,
      });

      const emitted: ChatEvent<AgentMessagePayload>[] = [];
      const manager2 = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'sub-model', model: responsesEndpoint },
          maxConcurrent: 1,
          presets: new Map(),
        },
        maxContextEstTokens: 50_000,
        models: new Map([['sub-model', responsesEndpoint]]),
        createInternalTools: () => [readImageTool, bashTool],
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => { emitted.push(event); },
        logger,
      });
      manager2.start();

      expect(await manager2.messageSubagent({
        subagentId: 'sa-1',
        type: 'instruction',
        message: 'Now finalize based on the chart.',
      })).toEqual({ ok: true, subagentId: 'sa-1', status: 'running' });
      await waitUntil(() => subagentStore.load('sa-1')?.status === 'finalized' && manager2.getLoadedRuntimeIdsForTesting().length === 0);

      const seededEntries = responsesCall.mock.calls[0]![0].entries;
      const seededContent = (seededEntries[0] as { content: Array<{ type: string; text?: string; image_url?: string; detail?: string }> }).content;
      const seededText = seededContent.filter(b => b.type === 'input_text').map(b => b.text).join('\n');
      const seededImages = seededContent.filter(b => b.type === 'input_image');

      expect(seededText).toContain('[Tool Call: read_image]');
      expect(seededText).toContain('[Tool Call: bash]');
      expect(seededText).toContain('<message id="9"><b>raw html</b></message>');
      expect(seededText).toContain('[Assistant]\nWaiting for follow-up.\n[/Assistant]');
      expect(seededText).toContain('Now finalize based on the chart.');
      expect(seededImages).toHaveLength(1);
      expect(seededImages[0]).toEqual({
        type: 'input_image',
        image_url: `data:image/webp;base64,${imgBytes.toString('base64')}`,
        detail: 'low',
      });
      expect(emitted[0]!.payload).toMatchObject({
        fromAgentId: 'sa-1',
        messageType: 'result',
        content: 'Switched cleanly with image and XML intact',
        final: true,
      });

      await manager2.dispose();
    } finally {
      db.$client.close();
    }
  });
});
