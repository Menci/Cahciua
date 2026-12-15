import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isProviderError, plainPrompt } from '@cahciua/contracts';
import { createLogg } from '@guiiai/logg';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';

import { buildAcpSubprocessEnv } from './agy-provider';
import { encodePromptForAcp } from './encode-image';
import { createAcpRuntime } from './index';
import type { AcpEndpoint } from './index';
import { createLoopbackMcpServer } from './mcp-server';

const logger = createLogg('acp-test');

const makeTinyWebp = (): Promise<Buffer> =>
  sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } })
    .webp()
    .toBuffer();

describe('@cahciua/acp', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('converts WebP to PNG in order and enforces maxPromptBytes as context_overflow', async () => {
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
      callTool: async () => [{ kind: 'text', text: 'ep2' }],
    });
    expect(ep1.url).not.toBe(ep2.url);

    // Invalid token -> 401
    const badRes = await fetch(`${ep1.url}bad`, { method: 'POST', body: '{}' });
    expect(badRes.status).toBe(401);

    // Valid tool call preserves exact text -> PNG image -> long text order without truncation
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

    ep1.unregister();
    ep2.unregister();
  });

  it('runs interactive and refuse_all turns through createAcpRuntime and maps -32002 to session_not_found', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-test-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Tiny fake ACP stdio server exercising initialize, session/new, session/resume (-32002),
    // session/prompt -> MCP tools/call -> agent_message_chunk -> result.
    const fakeServerScript = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      let mcpUrl = null;
      let sessionCounter = 0;
      const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', async line => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === 'session/new') {
          mcpUrl = msg.params.mcpServers?.[0]?.url ?? null;
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + (++sessionCounter) } });
        } else if (msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/resume') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found' } });
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          let toolText = '';
          if (mcpUrl) {
            const r = await fetch(mcpUrl, {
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
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + toolText } },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40 } },
          });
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

    // 1. Interactive tool mode
    const conv1 = runtime.openConversation({
      endpoint: realEndpoint,
      systemPrompt: 'sys',
      toolMode: {
        kind: 'interactive',
        tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
        callTool: async (_name, args) => [{ kind: 'text', text: `echoed:${String(args.value)}` }],
      },
    });
    const res1 = await conv1.runTurn(plainPrompt([{ kind: 'text', text: 'go' }]));
    expect(res1.text).toBe('reply:echoed:hi');
    expect(res1.refusedToolCalls).toEqual([]);
    expect(res1.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 });
    expect(conv1.getState()).toContain('sess-1');
    await conv1.close({ closeRemote: true });

    // 2. refuse_all tool mode records refused tool names
    const conv2 = runtime.openConversation({
      endpoint: realEndpoint,
      systemPrompt: 'sys',
      toolMode: {
        kind: 'refuse_all',
        tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
      },
    });
    const res2 = await conv2.runTurn(plainPrompt([{ kind: 'text', text: 'compact' }]));
    expect(res2.refusedToolCalls).toEqual(['echo']);
    await conv2.close({ closeRemote: true });

    // 3. Resuming unknown remote session maps -32002 -> ProviderError('session_not_found')
    const conv3 = runtime.openConversation({
      endpoint: realEndpoint,
      state: JSON.stringify({ sessionId: 'missing-session' }),
      systemPrompt: 'sys',
      toolMode: { kind: 'none' },
    });
    await expect(conv3.runTurn(plainPrompt([{ kind: 'text', text: 'hi' }])))
      .rejects.toSatisfy(err => isProviderError(err, 'session_not_found'));
    await conv3.close();
  });
});
