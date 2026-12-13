import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { InputPart, ToolResult as IRToolResult, ToolSchema } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';

// AGY middle-truncates MCP CallToolResult text at >= 10,163 UTF-8 bytes into
// host-private brain files that cannot be read once built-in file tools are
// stripped. Keep all returned MCP text under 9,600 bytes with head+tail slices.
export const MAX_MCP_TEXT_BYTES = 9_600;
const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024;
const STREAMABLE_HTTP_ACCEPT = 'application/json, text/event-stream';

const graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

export interface McpChatBinding {
  tools: ToolSchema[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<IRToolResult>;
  instructions?: string;
}

export interface RegisteredMcpEndpoint {
  url: string;
  token: string;
  unregister: () => void;
}

export const sliceUtf8Prefix = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (bytes + segBytes > maxBytes) break;
    bytes += segBytes;
    end += segment.length;
  }
  return text.slice(0, end);
};

export const sliceUtf8Suffix = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const segments = [...graphemeSegmenter.segment(text)];
  let bytes = 0;
  let start = text.length;
  for (let i = segments.length - 1; i >= 0; i--) {
    const { segment, index } = segments[i]!;
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (bytes + segBytes > maxBytes) break;
    bytes += segBytes;
    start = index;
  }
  return text.slice(start);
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

const toMcpContent = async (payload: string | InputPart[]): Promise<CallToolResult['content']> => {
  if (typeof payload === 'string') {
    return [{ type: 'text', text: truncateUtf8HeadTail(payload, MAX_MCP_TEXT_BYTES) }];
  }

  const textParts: string[] = [];
  const imageBlocks: Array<{ type: 'image'; mimeType: string; data: string }> = [];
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

  const blocks: CallToolResult['content'] = [];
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

const sendJsonRpcError = (res: ServerResponse, id: string | number | null, code: number, message: string): void => {
  const data = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
  res.writeHead(200, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data, 'utf8'),
  });
  res.end(data);
};

// StreamableHTTPServerTransport rejects POST requests whose Accept header omits
// either application/json or text/event-stream with HTTP 406. Normalize missing
// or narrow Accept headers on both req.headers and req.rawHeaders (used by
// @hono/node-server when materializing Web Standard headers).
const normalizeAcceptHeader = (req: IncomingMessage): void => {
  const accept = req.headers.accept ?? '';
  if (accept.includes('application/json') && accept.includes('text/event-stream')) return;

  req.headers.accept = STREAMABLE_HTTP_ACCEPT;
  const nextRawHeaders: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i]!;
    const value = req.rawHeaders[i + 1]!;
    if (key.toLowerCase() !== 'accept') nextRawHeaders.push(key, value);
  }
  nextRawHeaders.push('accept', STREAMABLE_HTTP_ACCEPT);
  req.rawHeaders = nextRawHeaders;
};

export const createLoopbackMcpServer = (deps: { logger: Logger }) => {
  const log = deps.logger.withContext('mcp-server');
  const registrations = new Map<string, { token: string; binding: McpChatBinding }>();
  let server: HttpServer | null = null;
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

    let parsedBody: unknown;
    try {
      const raw = await readBody(req);
      parsedBody = JSON.parse(raw);
    } catch (error) {
      log.withError(error).warn('Failed to parse MCP JSON-RPC request');
      sendJsonRpcError(res, null, -32700, 'Parse error');
      return;
    }

    normalizeAcceptHeader(req);

    // Unregistered methods such as AGY's `server/discover` probe automatically
    // receive JSON-RPC -32601 (Method not found) from the SDK Server, causing
    // AGY to fall back cleanly to standard Streamable HTTP `initialize`.
    const mcpServer = new McpServer(
      { name: 'cahciua', version: '1.0.0' },
      {
        capabilities: { tools: {} },
        ...(entry.binding.instructions ? { instructions: entry.binding.instructions } : {}),
      },
    );

    mcpServer.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: entry.binding.tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters as McpTool['inputSchema'],
      })),
    }));

    mcpServer.setRequestHandler(CallToolRequestSchema, async request => {
      const toolName = request.params.name;
      const toolArgs = request.params.arguments ?? {};
      try {
        const result = await entry.binding.callTool(toolName, toolArgs);
        return { content: await toMcpContent(result.payload) };
      } catch (error) {
        log.withError(error).withFields({ chatId, toolName }).error('Unhandled error in MCP tool execution');
        throw error;
      }
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    transport.onerror = error => {
      log.withError(error).withFields({ chatId }).debug('MCP transport error');
    };

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } finally {
      await mcpServer.close();
    }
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
