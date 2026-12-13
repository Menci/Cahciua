import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Logger } from '@guiiai/logg';

import type { CahciuaTool } from '../driver/tools/types';
import type { InputPart, ToolResult as IRToolResult } from '../unified-api/types';

// AGY middle-truncates MCP CallToolResult text at >= 10,163 UTF-8 bytes into
// host-private brain files that cannot be read once built-in file tools are
// stripped. Keep all returned MCP text under 9,600 bytes with head+tail slices.
export const MAX_MCP_TEXT_BYTES = 9_600;
const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2025-11-25';

export interface McpChatBinding {
  tools: CahciuaTool[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<IRToolResult>;
  instructions?: string;
}

export interface RegisteredMcpEndpoint {
  url: string;
  token: string;
  unregister: () => void;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpTextBlock {
  type: 'text';
  text: string;
}

interface McpImageBlock {
  type: 'image';
  mimeType: string;
  data: string;
}

type McpContentBlock = McpTextBlock | McpImageBlock;

export const sliceUtf8Prefix = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return text.slice(0, end);
};

export const sliceUtf8Suffix = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = [...text];
  let bytes = 0;
  let count = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const chBytes = Buffer.byteLength(chars[i]!, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    count++;
  }
  return chars.slice(chars.length - count).join('');
};

export const truncateUtf8HeadTail = (text: string, maxBytes: number): string => {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;

  const markerTemplate = (omitted: number) =>
    `\n... [truncated ${omitted} bytes to fit MCP result budget] ...\n`;
  // Reserve enough bytes for the marker with the worst-case digit width.
  const maxMarkerBytes = Buffer.byteLength(markerTemplate(totalBytes), 'utf8');
  const available = Math.max(0, maxBytes - maxMarkerBytes);
  const headBudget = Math.floor(available * 0.6);
  const tailBudget = available - headBudget;

  const head = sliceUtf8Prefix(text, headBudget);
  const tail = sliceUtf8Suffix(text, tailBudget);
  const omitted = Math.max(1, totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  return `${head}${markerTemplate(omitted)}${tail}`;
};

const toMcpContent = async (payload: string | InputPart[]): Promise<McpContentBlock[]> => {
  if (typeof payload === 'string') {
    return [{ type: 'text', text: truncateUtf8HeadTail(payload, MAX_MCP_TEXT_BYTES) }];
  }

  const textParts: string[] = [];
  const imageBlocks: McpImageBlock[] = [];
  for (const part of payload) {
    if (part.kind === 'text') {
      textParts.push(part.text);
    } else {
      const pngBuffer = await part.image.png().toBuffer();
      imageBlocks.push({
        type: 'image',
        mimeType: 'image/png',
        data: pngBuffer.toString('base64'),
      });
    }
  }

  const blocks: McpContentBlock[] = [];
  if (textParts.length > 0) {
    blocks.push({
      type: 'text',
      text: truncateUtf8HeadTail(textParts.join('\n'), MAX_MCP_TEXT_BYTES),
    });
  }
  blocks.push(...imageBlocks);
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
};

const tokensEqual = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
};

const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let total = 0;
  req.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > MAX_HTTP_BODY_BYTES) {
      reject(new Error('MCP request body exceeds size limit'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data, 'utf8'),
  });
  res.end(data);
};

const sendJsonRpcResult = (res: ServerResponse, id: string | number | null, result: unknown): void => {
  sendJson(res, 200, { jsonrpc: '2.0', id, result });
};

const sendJsonRpcError = (res: ServerResponse, id: string | number | null, code: number, message: string): void => {
  sendJson(res, 200, { jsonrpc: '2.0', id, error: { code, message } });
};

export const createLoopbackMcpServer = (deps: { logger: Logger }) => {
  const log = deps.logger.withContext('mcp-server');
  const registrations = new Map<string, { token: string; binding: McpChatBinding }>();
  let server: Server | null = null;
  let listenPort: number | null = null;
  let startPromise: Promise<number> | null = null;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const segments = pathname.split('/').filter(Boolean);
    if (segments.length !== 3 || segments[0] !== 'mcp') {
      res.writeHead(404).end();
      return;
    }

    const chatId = decodeURIComponent(segments[1]!);
    const token = segments[2]!;
    const entry = registrations.get(chatId);
    if (!entry || !tokensEqual(entry.token, token)) {
      res.writeHead(401).end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }

    let payload: JsonRpcRequest;
    try {
      const raw = await readBody(req);
      payload = JSON.parse(raw) as JsonRpcRequest;
    } catch (error) {
      log.withError(error).warn('Failed to parse MCP JSON-RPC request');
      sendJsonRpcError(res, null, -32700, 'Parse error');
      return;
    }

    const { id, method, params } = payload;
    // JSON-RPC notifications omit `id` and expect HTTP 202 Accepted with no body.
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }

    if (typeof method !== 'string') {
      sendJsonRpcError(res, id, -32600, 'Invalid Request');
      return;
    }

    // AGY probes `server/discover` before standard MCP `initialize`; returning
    // -32601 makes it fall back cleanly to Streamable HTTP `initialize`.
    if (method === 'server/discover') {
      sendJsonRpcError(res, id, -32601, 'Method not found');
      return;
    }

    if (method === 'initialize') {
      sendJsonRpcResult(res, id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'cahciua', version: '1.0.0' },
        ...(entry.binding.instructions ? { instructions: entry.binding.instructions } : {}),
      });
      return;
    }

    if (method === 'ping') {
      sendJsonRpcResult(res, id, {});
      return;
    }

    if (method === 'tools/list') {
      sendJsonRpcResult(res, id, {
        tools: entry.binding.tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters,
        })),
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      const rawArgs = params?.arguments;
      const toolArgs = rawArgs != null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
      if (!toolName) {
        sendJsonRpcError(res, id, -32602, 'Missing tool name');
        return;
      }
      try {
        const result = await entry.binding.callTool(toolName, toolArgs);
        const content = await toMcpContent(result.payload);
        sendJsonRpcResult(res, id, { content });
      } catch (error) {
        log.withError(error).withFields({ chatId, toolName }).error('Unhandled error in MCP tool execution');
        sendJsonRpcError(res, id, -32603, error instanceof Error ? error.message : String(error));
      }
      return;
    }

    sendJsonRpcError(res, id, -32601, `Method not found: ${method}`);
  };

  const ensureStarted = (): Promise<number> => {
    if (listenPort != null) return Promise.resolve(listenPort);
    startPromise ??= new Promise<number>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void handleRequest(req, res).catch(error => {
          log.withError(error).error('Unexpected error handling MCP HTTP request');
          if (!res.headersSent) res.writeHead(500).end();
        });
      });
      srv.once('error', error => {
        startPromise = null;
        reject(error);
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as AddressInfo | null;
        if (!addr) {
          startPromise = null;
          reject(new Error('Failed to bind loopback MCP HTTP server'));
          return;
        }
        server = srv;
        listenPort = addr.port;
        log.withFields({ port: listenPort }).log('Loopback MCP HTTP server listening');
        resolve(listenPort);
      });
    });
    return startPromise;
  };

  const registerChat = async (chatId: string, binding: McpChatBinding): Promise<RegisteredMcpEndpoint> => {
    const port = await ensureStarted();
    const token = randomBytes(24).toString('hex');
    registrations.set(chatId, { token, binding });
    const url = `http://127.0.0.1:${port}/mcp/${encodeURIComponent(chatId)}/${token}`;
    return {
      url,
      token,
      unregister: () => {
        const current = registrations.get(chatId);
        if (current?.token === token) registrations.delete(chatId);
      },
    };
  };

  const close = async (): Promise<void> => {
    registrations.clear();
    const srv = server;
    server = null;
    listenPort = null;
    startPromise = null;
    if (!srv) return;
    await new Promise<void>((resolve, reject) => {
      srv.close(error => (error ? reject(error) : resolve()));
      srv.closeAllConnections();
    });
    log.log('Loopback MCP HTTP server stopped');
  };

  return {
    ensureStarted,
    registerChat,
    close,
  };
};

export type LoopbackMcpServer = ReturnType<typeof createLoopbackMcpServer>;
