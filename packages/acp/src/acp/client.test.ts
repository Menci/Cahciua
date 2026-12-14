import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { afterEach, describe, expect, it } from 'vitest';

import { createAgyProvider } from './agy-provider';
import { createAcpClient } from './client';
import { AcpRpcError, AcpSessionNotFoundError } from './types';
import type { AcpEndpoint } from './types';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('acp-client-test');

const tempDirs: string[] = [];
const clients: ReturnType<typeof createAcpClient>[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.dispose()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Inline Node.js mock ACP server speaking NDJSON JSON-RPC 2.0 over stdio.
// Emulates AGY's steering handover (prompt #2 resolves prompt #1 immediately
// with partial usage and transfers completion to prompt #2), permission prompts,
// -32002 missing sessions, idle cancellation, and clean crashes.
const MOCK_ACP_SERVER_SCRIPT = `
const sessions = new Map();
let nextSess = 1;
let pendingSteer = null;
let permissionReply = null;
let receivedErrorResponses = 0;
let buf = '';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);

    // Response to server-to-client request or stray error response from client
    if (msg.method === undefined && msg.id !== undefined) {
      if (msg.error) {
        receivedErrorResponses++;
      } else {
        permissionReply = msg.result;
      }
      continue;
    }

    if (msg.method === 'initialize') {
      process.stdout.write('startup banner noise (non-JSON)\\n');
      process.stdout.write('42\\n');
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === 'session/new') {
      const id = 'sess-' + (nextSess++);
      sessions.set(id, { config: {} });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: id } });
    } else if (msg.method === 'session/resume') {
      if (!sessions.has(msg.params.sessionId)) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found' } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    } else if (msg.method === 'session/close') {
      sessions.delete(msg.params.sessionId);
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/set_config_option') {
      const s = sessions.get(msg.params.sessionId);
      if (s) s.config[msg.params.configId] = msg.params.value;
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/cancel') {
      if (pendingSteer) {
        const p = pendingSteer;
        pendingSteer = null;
        send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } } });
      }
    } else if (msg.method === 'session/prompt') {
      const text = (msg.params.prompt || []).map(b => b.text || '').join('');
      const sid = msg.params.sessionId;
      if (text.includes('CRASH_NOW')) {
        process.exit(2);
      } else if (text.includes('ASK_PERM')) {
        send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: sid } });
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm=' + JSON.stringify(permissionReply) } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
        }, 40);
      } else if (text.includes('HOLD_FOR_STEER')) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part1;' } } } });
        pendingSteer = { id: msg.id, sid };
      } else if (text.includes('STEER_PAYLOAD') && pendingSteer) {
        const old = pendingSteer;
        pendingSteer = null;
        // Handover: resolve old prompt immediately with partial usage.
        send({ jsonrpc: '2.0', id: old.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 10, totalTokens: 120 } } });
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part2' } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 30, cachedReadTokens: 25, totalTokens: 80 } } });
        }, 30);
      } else if (text.includes('RPC_ERROR')) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal boom', data: { detail: 'x' } } });
      } else if (text.includes('CHECK_NOISE')) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'errors=' + receivedErrorResponses } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } });
      } else if (text.includes('HANG_FOREVER')) {
        pendingSteer = { id: msg.id, sid };
      } else {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + text } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 12, cachedReadTokens: 5, cachedWriteTokens: 2, thoughtTokens: 3, totalTokens: 52 } } });
      }
    }
  }
});
`;

const makeMockClient = () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'cahciua-acp-client-'));
  tempDirs.push(workspaceDir);

  const endpoint: AcpEndpoint = {
    name: 'mock-agy',
    provider: 'agy',
    model: 'mock-model',
    thoughtLevel: 'medium',
    command: process.execPath,
    args: [],
    workspaceDir,
    turnTimeoutSec: 10,
    processPerSession: false,
  };

  const baseProvider = createAgyProvider();
  const provider = {
    ...baseProvider,
    buildSpawnSpec: () => ({
      command: process.execPath,
      args: ['-e', MOCK_ACP_SERVER_SCRIPT],
      env: { ...process.env },
    }),
  };

  const client = createAcpClient({ endpoint, provider, logger });
  clients.push(client);
  return { client, workspaceDir };
};

describe('createAcpClient', () => {
  it('runs initialize, session/new, prompt streaming, permission cancellation, and -32002 resume error', async () => {
    const { client, workspaceDir } = makeMockClient();
    const cwd = await client.ensureWorkspace();
    expect(cwd).toBe(workspaceDir);

    const sessionId = await client.createSession({ cwd, mcpServers: [] });
    await client.setConfigOption(sessionId, 'model', 'mock-model');

    const result = await client.runTurn(sessionId, [{ type: 'text', text: 'hello' }], { timeoutMs: 2000 });
    expect(result).toEqual({
      stopReason: 'end_turn',
      text: 'echo:hello',
      thoughts: 'thinking...',
      usage: {
        inputTokens: 40,
        outputTokens: 12,
        cachedReadTokens: 5,
        cachedWriteTokens: 2,
        thoughtTokens: 3,
        totalTokens: 52,
      },
    });

    // Server-to-client permission prompt is cancelled automatically.
    const permResult = await client.runTurn(sessionId, [{ type: 'text', text: 'ASK_PERM' }], { timeoutMs: 2000 });
    expect(permResult.text).toContain('"outcome":"cancelled"');

    // Non-existent session throws typed AcpSessionNotFoundError (-32002).
    await expect(client.resumeSession('sess-missing', { cwd, mcpServers: [] }))
      .rejects.toBeInstanceOf(AcpSessionNotFoundError);

    // Other JSON-RPC errors map to AcpRpcError with code and data preserved.
    await expect(client.runTurn(sessionId, [{ type: 'text', text: 'RPC_ERROR' }], { timeoutMs: 2000 }))
      .rejects.toMatchObject({ name: 'AcpRpcError', code: -32603, data: { detail: 'x' } });
    await expect(client.runTurn(sessionId, [{ type: 'text', text: 'RPC_ERROR' }], { timeoutMs: 2000 }))
      .rejects.toBeInstanceOf(AcpRpcError);

    // Non-JSON / non-object stdout noise is filtered without sending JSON-RPC errors back to stdin.
    const noiseCheck = await client.runTurn(sessionId, [{ type: 'text', text: 'CHECK_NOISE' }], { timeoutMs: 2000 });
    expect(noiseCheck.text).toBe('errors=0');
  });

  it('handles AGY mid-turn steering handover and accumulates usage across superseded and final prompts', async () => {
    const { client } = makeMockClient();
    const cwd = await client.ensureWorkspace();
    const sessionId = await client.createSession({ cwd, mcpServers: [] });

    const turnPromise = client.runTurn(sessionId, [{ type: 'text', text: 'HOLD_FOR_STEER' }], { timeoutMs: 2000 });
    await new Promise(resolve => setTimeout(resolve, 40));

    const accepted = client.steerTurn(sessionId, [{ type: 'text', text: 'STEER_PAYLOAD' }]);
    expect(accepted).toBe(true);

    const result = await turnPromise;
    expect(result.text).toBe('part1;part2');
    expect(result.usage).toEqual({
      inputTokens: 150,
      outputTokens: 50,
      cachedReadTokens: 35,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 200,
    });
  });

  it('cancels timed-out turns via session/cancel and respawns cleanly after a subprocess crash', async () => {
    const { client } = makeMockClient();
    const cwd = await client.ensureWorkspace();
    const sessionId = await client.createSession({ cwd, mcpServers: [] });

    const cancelled = await client.runTurn(sessionId, [{ type: 'text', text: 'HANG_FOREVER' }], { timeoutMs: 60 });
    expect(cancelled.stopReason).toBe('cancelled');

    let exitCount = 0;
    const unsubscribe = client.onProcessExit(() => { exitCount++; });
    await expect(client.runTurn(sessionId, [{ type: 'text', text: 'CRASH_NOW' }], { timeoutMs: 2000 }))
      .rejects.toThrow(/exited unexpectedly|closed/);
    expect(exitCount).toBe(1);

    unsubscribe();
    const respawnedSessionId = await client.createSession({ cwd, mcpServers: [] });
    const recovered = await client.runTurn(respawnedSessionId, [{ type: 'text', text: 'back' }], { timeoutMs: 2000 });
    expect(recovered.text).toBe('echo:back');

    await expect(client.runTurn(respawnedSessionId, [{ type: 'text', text: 'CRASH_NOW' }], { timeoutMs: 2000 }))
      .rejects.toThrow(/exited unexpectedly|closed/);
    expect(exitCount).toBe(1);
  });
});
