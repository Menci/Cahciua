import type { ToolSchema } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { afterEach, describe, expect, it } from 'vitest';

import { createLoopbackMcpServer } from './server';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('mcp-server-test');

const servers: ReturnType<typeof createLoopbackMcpServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
});

const rpcPost = async (url: string, body: Record<string, unknown>, accept?: string) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(accept !== undefined ? { accept } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: text ? JSON.parse(text) as Record<string, unknown> : null,
  };
};

describe('createLoopbackMcpServer', () => {
  it('handles server/discover, initialize, notifications, tools/list, tools/call (text + image passthrough), and auth', async () => {
    const server = createLoopbackMcpServer({ logger });
    servers.push(server);

    const echoTool: ToolSchema = {
      name: 'echo',
      description: 'Echo text',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    };

    const imgTool: ToolSchema = {
      name: 'img',
      description: 'Return PNG image',
      parameters: { type: 'object', properties: {} },
    };

    const sampleImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const endpoint = await server.registerChat('-100999', {
      tools: [echoTool, imgTool],
      instructions: 'Call via cahciua.',
      callTool: async (name, args) => {
        if (name === 'img') {
          return {
            callId: 'c1',
            payload: [
              { kind: 'text', text: 'image caption' },
              { kind: 'image', data: sampleImage, mimeType: 'image/png', detail: 'high' },
            ],
          };
        }
        return {
          callId: 'c2',
          payload: String(args.text ?? ''),
        };
      },
    });

    // Wrong token is rejected with 401.
    const badAuth = await fetch(endpoint.url.replace(endpoint.token, '0'.repeat(endpoint.token.length)), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badAuth.status).toBe(401);

    // AGY's server/discover probe gets JSON-RPC -32601 so it falls back to standard initialize.
    const discover = await rpcPost(endpoint.url, { jsonrpc: '2.0', id: 1, method: 'server/discover' });
    expect(discover.status).toBe(200);
    expect(discover.json).toMatchObject({ id: 1, error: { code: -32601 } });

    // Standard initialize handshake with narrow Accept: application/json header.
    const init = await rpcPost(
      endpoint.url,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      },
      'application/json',
    );
    expect(init.status).toBe(200);
    expect(init.json).toMatchObject({
      id: 2,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        instructions: 'Call via cahciua.',
      },
    });

    // Notification without `id` gets HTTP 202 Accepted.
    const notify = await rpcPost(endpoint.url, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notify.status).toBe(202);
    expect(notify.json).toBeNull();

    // tools/list exposes active chat tools.
    const list = await rpcPost(endpoint.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect((list.json?.result as { tools: Array<{ name: string }> }).tools.map(t => t.name)).toEqual(['echo', 'img']);

    const payload = `HEAD_${'🔥'.repeat(3000)}_TAIL`;
    const bigCall = await rpcPost(endpoint.url, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: payload } },
    });
    const bigBlock = (bigCall.json?.result as { content: Array<{ type: string; text: string }> }).content[0]!;
    expect(bigBlock.type).toBe('text');
    expect(Buffer.byteLength(bigBlock.text, 'utf8')).toBeLessThanOrEqual(9_600);
    expect(bigBlock.text.startsWith('HEAD_')).toBe(true);
    expect(bigBlock.text.endsWith('_TAIL')).toBe(true);

    const imgCall = await rpcPost(endpoint.url, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'img', arguments: {} },
    });
    const imgContent = (imgCall.json?.result as { content: Array<{ type: string; text?: string; mimeType?: string; data?: string }> }).content;
    expect(imgContent).toEqual([
      { type: 'text', text: 'image caption' },
      { type: 'image', mimeType: 'image/png', data: sampleImage.toString('base64') },
    ]);

    endpoint.unregister();
    const afterUnregister = await rpcPost(endpoint.url, { jsonrpc: '2.0', id: 6, method: 'ping' });
    expect(afterUnregister.status).toBe(401);
  });
});
