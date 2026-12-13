import type { ToolSchema } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createLoopbackMcpServer,
  MAX_MCP_TEXT_BYTES,
  sliceUtf8Prefix,
  sliceUtf8Suffix,
  truncateUtf8HeadTail,
} from './server';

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
  it('handles server/discover, initialize, notifications, tools/list, tools/call (text + image + truncation), and auth', async () => {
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

  it('truncates UTF-8 strings on grapheme cluster boundaries without splitting ZWJ emoji or combining sequences', () => {
    const family = '👨‍👩‍👧‍👦'; // 25 UTF-8 bytes as a single ZWJ grapheme cluster
    const accented = 'e\u0301'; // 3 UTF-8 bytes as a combining sequence

    expect(sliceUtf8Prefix(`a${family}b`, 25)).toBe('a');
    expect(sliceUtf8Prefix(`a${family}b`, 26)).toBe(`a${family}`);
    expect(sliceUtf8Suffix(`a${family}b`, 25)).toBe('b');
    expect(sliceUtf8Suffix(`a${family}b`, 26)).toBe(`${family}b`);

    expect(sliceUtf8Prefix(`a${accented}b`, 2)).toBe('a');
    expect(sliceUtf8Prefix(`a${accented}b`, 4)).toBe(`a${accented}`);
    expect(sliceUtf8Suffix(`a${accented}b`, 3)).toBe('b');
    expect(sliceUtf8Suffix(`a${accented}b`, 4)).toBe(`${accented}b`);

    const repeated = `${family}${accented}`.repeat(20);
    const budget = 140;
    const truncated = truncateUtf8HeadTail(repeated, budget);
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(budget);
    const [head, tail] = truncated.split(/\n\.\.\. \[truncated \d+ bytes to fit MCP result budget\] \.\.\.\n/);
    expect(head).toBeDefined();
    expect(tail).toBeDefined();
    // Every cluster in head and tail must remain intact (no orphaned ZWJ or combining marks).
    expect(head!.endsWith('\u200d')).toBe(false);
    expect(tail!.startsWith('\u200d')).toBe(false);
    expect(tail!.startsWith('\u0301')).toBe(false);
    expect(head!).toMatch(/^(?:👨‍👩‍👧‍👦|e\u0301)*$/u);
    expect(tail!).toMatch(/^(?:👨‍👩‍👧‍👦|e\u0301)*$/u);
  });
});
