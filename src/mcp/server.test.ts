import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';

import { createLoopbackMcpServer, MAX_MCP_TEXT_BYTES } from './server';
import { createTool } from '../driver/tools/create-tool';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('mcp-server-test');

const servers: ReturnType<typeof createLoopbackMcpServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
});

const rpcPost = async (url: string, body: Record<string, unknown>) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: text ? JSON.parse(text) as Record<string, unknown> : null,
  };
};

describe('createLoopbackMcpServer', () => {
  it('handles server/discover, initialize, notifications, tools/list, tools/call (text + image + truncation), and auth', async () => {
    const server = createLoopbackMcpServer({ logger });
    servers.push(server);

    const echoTool = createTool({
      name: 'echo',
      description: 'Echo text',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute: input => ({ content: String((input as { text: string }).text), requiresFollowUp: true }),
    });

    const imgTool = createTool({
      name: 'img',
      description: 'Return PNG image',
      parameters: { type: 'object', properties: {} },
      execute: () => ({ content: 'unused', requiresFollowUp: true }),
    });

    const endpoint = await server.registerChat('-100999', {
      tools: [echoTool, imgTool],
      instructions: 'Call via cahciua.',
      callTool: async (name, args) => {
        if (name === 'img') {
          const image = sharp({
            create: { width: 2, height: 2, channels: 4, background: { r: 0, g: 128, b: 255, alpha: 1 } },
          });
          return {
            kind: 'toolResult',
            callId: 'c1',
            payload: [
              { kind: 'text', text: 'image caption' },
              { kind: 'image', image, detail: 'high' },
            ],
            requiresFollowUp: true,
          };
        }
        return {
          kind: 'toolResult',
          callId: 'c2',
          payload: String(args.text ?? ''),
          requiresFollowUp: true,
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

    // Standard initialize handshake.
    const init = await rpcPost(endpoint.url, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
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

    // Oversized text result with multi-byte emoji is capped <= MAX_MCP_TEXT_BYTES cleanly.
    const huge = `HEAD_${'🔥'.repeat(4000)}_TAIL`;
    const bigCall = await rpcPost(endpoint.url, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: huge } },
    });
    const bigBlock = (bigCall.json?.result as { content: Array<{ type: string; text: string }> }).content[0]!;
    expect(bigBlock.type).toBe('text');
    expect(Buffer.byteLength(bigBlock.text, 'utf8')).toBeLessThanOrEqual(MAX_MCP_TEXT_BYTES);
    expect(bigBlock.text).toContain('HEAD_');
    expect(bigBlock.text).toContain('_TAIL');
    expect(bigBlock.text).toContain('truncated');

    // Multimodal tool result encodes Sharp image as base64 PNG.
    const imgCall = await rpcPost(endpoint.url, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'img', arguments: {} },
    });
    const imgContent = (imgCall.json?.result as { content: Array<{ type: string; text?: string; mimeType?: string; data?: string }> }).content;
    expect(imgContent).toHaveLength(2);
    expect(imgContent[0]).toEqual({ type: 'text', text: 'image caption' });
    expect(imgContent[1]?.type).toBe('image');
    expect(imgContent[1]?.mimeType).toBe('image/png');
    const decoded = await sharp(Buffer.from(imgContent[1]!.data!, 'base64')).metadata();
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);

    endpoint.unregister();
    const afterUnregister = await rpcPost(endpoint.url, { jsonrpc: '2.0', id: 6, method: 'ping' });
    expect(afterUnregister.status).toBe(401);
  });
});
