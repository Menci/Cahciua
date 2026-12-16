import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import { isProviderError, plainPrompt } from '@cahciua/contracts';
import { encodeOutboundImage, inspectImage } from '@cahciua/media';
import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it } from 'vitest';

import { buildAcpSubprocessEnv, createAgyProvider, evaluateAcpPermission } from './agy-provider';
import { encodePromptForAcp } from './encode-image';
import { createAcpRuntime } from './index';
import type { AcpEndpoint } from './index';
import { createLoopbackMcpServer } from './mcp-server';

const logger = createLogg('acp-test');

const makeTinyWebp = async (): Promise<Buffer> => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.alloc(1 + 4 * 4);
  row.fill(255, 1);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: 4 }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const encoded = await encodeOutboundImage(png, 'image/png', { format: 'webp' });
  return encoded!.data;
};

describe('@cahciua/acp', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('converts WebP to PNG by default, honors images.{format,quality}, and enforces maxPromptBytes as context_overflow', async () => {
    const webp = await makeTinyWebp();
    const blocks = await encodePromptForAcp(
      plainPrompt([
        { kind: 'text', text: '<image>' },
        { kind: 'image', data: webp, mimeType: 'image/webp' },
        { kind: 'text', text: '</image>' },
      ]),
      1024,
    );

    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({ type: 'text', text: '<image>' });
    expect(blocks[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(blocks[2]).toEqual({ type: 'text', text: '</image>' });

    const jpegBlocks = await encodePromptForAcp(
      plainPrompt([{ kind: 'image', data: webp, mimeType: 'image/webp' }]),
      1024,
      { format: 'jpeg', quality: 80 },
    );
    expect(jpegBlocks).toHaveLength(1);
    expect(jpegBlocks[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    if (jpegBlocks[0]?.type === 'image') {
      const meta = await inspectImage(Buffer.from(jpegBlocks[0].data, 'base64'));
      expect(meta.format).toBe('jpeg');
    }

    await expect(encodePromptForAcp(
      plainPrompt([{ kind: 'text', text: 'x'.repeat(200) }]),
      100,
    )).rejects.toSatisfy(err => isProviderError(err, 'context_overflow'));
  });

  it('strips host secrets from ACP subprocess env while keeping explicit overrides', () => {
    const env = buildAcpSubprocessEnv(
      {
        PATH: '/usr/bin',
        HOME: '/root',
        TELEGRAM_BOT_TOKEN: 'secret-bot',
        OPENAI_API_KEY: 'secret-key',
        NODE_ENV: 'production',
        NODE_SECRET_TOKEN: 'hidden',
      },
      { CUSTOM_API_KEY: 'explicit-override' },
    );

    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/root',
      NODE_ENV: 'production',
      CUSTOM_API_KEY: 'explicit-override',
    });
  });

  it('launches default AGY agent without dangerously-skip-permissions and writes isolated permission settings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-agy-prep-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const provider = createAgyProvider(join(dir, 'no-auth'));
    const endpoint: AcpEndpoint = {
      name: 'agy-test',
      provider: 'agy',
      command: 'agy',
      args: [],
      workspaceDir: dir,
      turnTimeoutSec: 30,
      processPerSession: false,
    };

    const cwd = await provider.prepareWorkspace(endpoint);
    const spec = provider.buildSpawnSpec(endpoint, cwd);
    expect(spec.args).not.toContain('--agent');
    expect(spec.args).not.toContain('--dangerously-skip-permissions');
    expect(spec.args).toContain('acp');
    expect(spec.args).toContain('--gemini-dir');

    const settings = JSON.parse(readFileSync(join(cwd, '.agy-data', 'state', 'settings.json'), 'utf8')) as {
      agentMode: string;
      toolPermission: string;
      permissions: { allow: string[]; ask: string[] };
    };
    expect(settings.agentMode).toBe('');
    expect(settings.toolPermission).toBe('request-review');
    expect(settings.permissions.allow).toContain('mcp(cahciua/*)');
    expect(settings.permissions.ask).toEqual(expect.arrayContaining(['read_file(*)', 'write_file(*)', 'command(*)']));
  });

  it('allows only session MCP tools (including hash-disambiguated eager names) and denies AGY built-ins', () => {
    const policy = {
      serverName: 'cahciua',
      allowedTools: new Set(['send_message', 'bash']),
      refuseAll: () => false,
    };

    expect(evaluateAcpPermission({ name: 'mcp_cahciua_send_message' }, policy))
      .toEqual({ allow: true, toolName: 'send_message', isOwnMcpTool: true, refusedByPolicy: false });
    expect(evaluateAcpPermission({ name: 'default_api:mcp_cahciua-deadbeef_bash' }, policy))
      .toEqual({ allow: true, toolName: 'bash', isOwnMcpTool: true, refusedByPolicy: false });
    expect(evaluateAcpPermission({
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'cahciua', ToolName: 'send_message', Arguments: {} },
    }, policy)).toEqual({ allow: true, toolName: 'send_message', isOwnMcpTool: true, refusedByPolicy: false });

    // Built-in AGY tools and unregistered/foreign MCP tools are always denied.
    expect(evaluateAcpPermission({ name: 'default_api:run_command' }, policy).allow).toBe(false);
    expect(evaluateAcpPermission({ name: 'read_file' }, policy).allow).toBe(false);
    expect(evaluateAcpPermission({ name: 'mcp_cahciua_unknown' }, policy).allow).toBe(false);
    expect(evaluateAcpPermission({ name: 'mcp_other_bash' }, policy).allow).toBe(false);

    // Under refuseAll (live compaction), even own MCP tools are denied and flagged.
    const refusingPolicy = { ...policy, refuseAll: () => true };
    expect(evaluateAcpPermission({ name: 'mcp_cahciua_send_message' }, refusingPolicy))
      .toEqual({ allow: false, toolName: 'send_message', isOwnMcpTool: true, refusedByPolicy: true });
  });

  it('serves interleaved multimodal tool outputs over isolated loopback MCP registrations without extra truncation', async () => {
    const mcp = createLoopbackMcpServer({ logger });
    cleanups.push(() => mcp.close());

    const webp = await makeTinyWebp();
    const longText = 'a'.repeat(12_000);
    const ep1 = await mcp.register({
      tools: [{ name: 'read_image', description: 'read', parameters: { type: 'object' } }],
      callTool: async () => [
        { kind: 'text', text: '<image>' },
        { kind: 'image', data: webp, mimeType: 'image/webp' },
        { kind: 'text', text: `</image>${longText}` },
      ],
    });
    const ep2 = await mcp.register({
      tools: [{ name: 'other', description: 'other', parameters: { type: 'object' } }],
      images: { format: 'jpeg', quality: 80 },
      callTool: async () => [{ kind: 'image', data: webp, mimeType: 'image/webp' }],
    });
    expect(ep1.url).not.toBe(ep2.url);

    const badRes = await fetch(`${ep1.url}bad`, { method: 'POST', body: '{}' });
    expect(badRes.status).toBe(401);

    const callRes = await fetch(ep1.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_image', arguments: {} },
      }),
    });
    expect(callRes.status).toBe(200);
    const payload = await callRes.json() as {
      result: { content: Array<{ type: string; text?: string; mimeType?: string }> };
    };
    expect(payload.result.content).toHaveLength(3);
    expect(payload.result.content[0]).toEqual({ type: 'text', text: '<image>' });
    expect(payload.result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(payload.result.content[2]).toEqual({ type: 'text', text: `</image>${longText}` });

    const callRes2 = await fetch(ep2.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'other', arguments: {} },
      }),
    });
    expect(callRes2.status).toBe(200);
    const payload2 = await callRes2.json() as {
      result: { content: Array<{ type: string; mimeType?: string; data?: string }> };
    };
    expect(payload2.result.content[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });

    ep1.unregister();
    ep2.unregister();
  });

  it('passes forceAllToolsEager, enforces permission review, parses usage_update & alert frames, and falls back session/resume -> session/load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-test-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Fake ACP stdio server exercising eager MCP meta, permission allow/deny, usage_update,
    // AGY `⚠` alert frame detection, session/resume -32601 -> session/load fallback, and -32002.
    const fakeServerScript = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      const sessions = new Map();
      const pendingPerms = new Map();
      let sessionCounter = 0;
      let reqCounter = 1000;
      const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
      const askPermission = (sessionId, toolName) => new Promise(resolve => {
        const id = ++reqCounter;
        pendingPerms.set(id, resolve);
        send({
          jsonrpc: '2.0',
          id,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { sessionUpdate: 'tool_call', toolCallId: 'tc-' + id, name: toolName, status: 'pending' },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        });
      });

      rl.on('line', async line => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (!msg.method && msg.id && pendingPerms.has(msg.id)) {
          const resolve = pendingPerms.get(msg.id);
          pendingPerms.delete(msg.id);
          resolve(msg.result);
          return;
        }
        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                sessionCapabilities: { resume: {}, load: {} },
                _meta: { antigravity: { systemPrompt: { append: true } } },
              },
            },
          });
        } else if (msg.method === 'session/new') {
          const id = 'sess-' + (++sessionCounter);
          const srv = msg.params.mcpServers?.[0];
          sessions.set(id, {
            mcpUrl: srv?.url ?? null,
            eagerFlag: srv?._meta?.antigravity?.forceAllToolsEager === true,
            eagerMeta: msg.params._meta?.antigravity?.eagerMcpServers ?? [],
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: id } });
        } else if (msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/resume') {
          if (msg.params.sessionId === 'fallback-load') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
          } else {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found' } });
          }
        } else if (msg.method === 'session/load') {
          sessions.set(msg.params.sessionId, { mcpUrl: msg.params.mcpServers?.[0]?.url ?? null, eagerFlag: true, eagerMeta: [] });
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/close') {
          sessions.delete(msg.params.sessionId);
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          const sess = sessions.get(msg.params.sessionId);
          const promptText = msg.params.prompt?.[0]?.text ?? '';
          if (promptText === 'trigger-alert') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n\\u26a0 Quota exhausted for model\\n' } },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }

          let summary = 'ok';
          if (promptText === 'interactive-test') {
            const nativePerm = await askPermission(msg.params.sessionId, 'default_api:run_command');
            const mcpPerm = await askPermission(msg.params.sessionId, 'mcp_cahciua_echo');
            let toolText = '';
            if (sess.mcpUrl && mcpPerm?.outcome?.optionId === 'allow') {
              const r = await fetch(sess.mcpUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 99,
                  method: 'tools/call',
                  params: { name: 'echo', arguments: { value: 'hi' } },
                }),
              });
              const data = await r.json();
              toolText = data.result.content[0].text;
            }
            summary = [
              'eager=' + sess.eagerFlag,
              'eagerMeta=' + sess.eagerMeta.join(','),
              'native=' + nativePerm?.outcome?.optionId,
              'mcp=' + mcpPerm?.outcome?.optionId,
              'tool=' + toolText,
            ].join('|');
          } else if (promptText === 'compact-live' && sess.mcpUrl) {
            const r = await fetch(sess.mcpUrl, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 100,
                method: 'tools/call',
                params: { name: 'echo', arguments: { value: 'nope' } },
              }),
            });
            await r.json();
            summary = 'refused';
          }

          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: {
                sessionUpdate: 'usage_update',
                used: 120,
                size: 100000,
                _meta: { antigravity: { turnUsage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, cachedWriteTokens: 0 } } },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `;

    const wrapperPath = join(dir, 'fake-agy.cjs');
    const { writeFileSync, chmodSync } = await import('node:fs');
    writeFileSync(wrapperPath, `#!/usr/bin/env node\n${fakeServerScript}`, 'utf8');
    chmodSync(wrapperPath, 0o755);

    const runtime = createAcpRuntime({ logger, agyAuthSourceDir: join(dir, 'no-auth') });
    cleanups.push(() => runtime.dispose());

    const realEndpoint: AcpEndpoint = {
      name: 'fake-agy',
      provider: 'agy',
      command: wrapperPath,
      args: [],
      workspaceDir: dir,
      turnTimeoutSec: 15,
      processPerSession: false,
    };

    // 1. Interactive turn: eager flags sent, native tool denied, MCP tool allowed, usage_update parsed, onSendEntered fired.
    let sendEnteredCount = 0;
    const conv1 = runtime.openConversation({
      endpoint: realEndpoint,
      systemPrompt: 'sys',
      toolMode: {
        kind: 'interactive',
        tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
        callTool: async (_name, args) => [{ kind: 'text', text: `echoed:${String(args.value)}` }],
      },
    });
    const res1 = await conv1.runTurn(plainPrompt([{ kind: 'text', text: 'interactive-test' }]), {
      onSendEntered: () => { sendEnteredCount += 1; },
    });
    expect(sendEnteredCount).toBe(1);
    expect(res1.text).toBe('eager=true|eagerMeta=cahciua|native=deny|mcp=allow|tool=echoed:hi');
    expect(res1.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 });
    expect(conv1.isHealthy()).toBe(true);

    // 2. Per-turn `refuseAllTools: true` on the same attached warm conversation refuses MCP calls without session/resume.
    const res2 = await conv1.runTurn(plainPrompt([{ kind: 'text', text: 'compact-live' }]), {
      refuseAllTools: true,
    });
    expect(res2.refusedToolCalls).toEqual(['echo']);

    // 3. AGY `⚠` alert frame maps to ProviderError('rate_limited') and quarantines the conversation.
    await expect(conv1.runTurn(plainPrompt([{ kind: 'text', text: 'trigger-alert' }])))
      .rejects.toSatisfy(err => isProviderError(err, 'rate_limited'));
    expect(conv1.isHealthy()).toBe(false);
    expect(conv1.getState()).toBeNull();
    await conv1.close({ closeRemote: true });

    // 4. session/resume returning -32601 transparently falls back to session/load.
    const convLoad = runtime.openConversation({
      endpoint: realEndpoint,
      state: JSON.stringify({ sessionId: 'fallback-load' }),
      systemPrompt: 'sys',
      toolMode: { kind: 'none' },
    });
    const resLoad = await convLoad.runTurn(plainPrompt([{ kind: 'text', text: 'hello' }]));
    expect(resLoad.text).toBe('ok');
    await convLoad.close({ closeRemote: true });

    // 5. Missing remote session maps -32002 -> ProviderError('session_not_found').
    const convMissing = runtime.openConversation({
      endpoint: realEndpoint,
      state: JSON.stringify({ sessionId: 'missing-session' }),
      systemPrompt: 'sys',
      toolMode: { kind: 'none' },
    });
    await expect(convMissing.runTurn(plainPrompt([{ kind: 'text', text: 'hi' }])))
      .rejects.toSatisfy(err => isProviderError(err, 'session_not_found'));
    await convMissing.close();
  });
});
