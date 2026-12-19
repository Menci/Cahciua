import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { crc32, deflateSync } from 'node:zlib';

import { isProviderError, plainPrompt } from '@cahciua/contracts';
import type { DecisionQuestion, PromptEnvelope } from '@cahciua/contracts';
import { encodeOutboundImage, inspectImage } from '@cahciua/media';
import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it } from 'vitest';

import {
  callDecisions,
  callLlm,
  createLlmConversation,
  createLlmDriver,
  generateImage,
  getLlmBackendKind,
  isDecisionEndpoint,
} from './index';
import type {
  AnthropicMessagesEndpoint,
  GeminiGenerateContentEndpoint,
  OpenAiChatEndpoint,
  OpenAiDecisionsEndpoint,
  OpenAiImagesEndpoint,
  OpenAiResponsesEndpoint,
  SystemOneEndpoint,
} from './types';

interface MultipartPart {
  name: string;
  contentType: string;
  data: Buffer;
}

interface RecordedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
  parts?: ReadonlyMap<string, MultipartPart>;
  partsList?: readonly MultipartPart[];
}

const logger = createLogg('llm-test');

const makePng = (width: number, height: number): Buffer => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.alloc(1 + width * 4);
  row.fill(128, 1);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const makeWebp = async (width: number, height: number): Promise<Buffer> => {
  const encoded = await encodeOutboundImage(makePng(width, height), 'image/png', { format: 'webp' });
  return encoded!.data;
};

const parseMultipartBody = (
  raw: Buffer,
  contentType: string,
): { body: Record<string, unknown>; parts: Map<string, MultipartPart>; partsList: MultipartPart[] } => {
  const boundaryMatch = /boundary=([^\s;]+)/i.exec(contentType);
  if (!boundaryMatch) throw new Error(`Missing multipart boundary in "${contentType}"`);
  const delimiter = Buffer.from(`--${boundaryMatch[1]!}`);
  const headerSep = Buffer.from('\r\n\r\n');
  const parts = new Map<string, MultipartPart>();
  const partsList: MultipartPart[] = [];
  let requestBody: Record<string, unknown> = {};

  let offset = raw.indexOf(delimiter);
  while (offset !== -1) {
    offset += delimiter.length;
    if (raw.subarray(offset, offset + 2).toString('utf8') === '--') break;
    if (raw.subarray(offset, offset + 2).toString('utf8') === '\r\n') offset += 2;
    const nextBoundary = raw.indexOf(delimiter, offset);
    if (nextBoundary === -1) break;
    const section = raw.subarray(offset, nextBoundary - 2); // strip trailing \r\n before delimiter
    const headerEnd = section.indexOf(headerSep);
    if (headerEnd === -1) break;
    const headerText = section.subarray(0, headerEnd).toString('utf8');
    const data = section.subarray(headerEnd + headerSep.length);
    const nameMatch = /name="([^"]+)"/i.exec(headerText);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
    const name = nameMatch?.[1];
    const partType = typeMatch?.[1]?.trim() ?? 'application/octet-stream';
    if (name === 'request') {
      requestBody = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    } else if (name) {
      const part: MultipartPart = { name, contentType: partType, data: Buffer.from(data) };
      parts.set(name, part);
      partsList.push(part);
    }
    offset = nextBoundary;
  }
  return { body: requestBody, parts, partsList };
};

const startMockServer = async (
  handler: (req: RecordedRequest) => { status?: number; headers?: Record<string, string>; body: unknown },
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> => {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
      let parsed: Record<string, unknown>;
      let parts: ReadonlyMap<string, MultipartPart> | undefined;
      let partsList: readonly MultipartPart[] | undefined;
      if (contentType.startsWith('multipart/form-data')) {
        const multi = parseMultipartBody(raw, contentType);
        parsed = multi.body;
        parts = multi.parts;
        partsList = multi.partsList;
      } else {
        parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      }
      const record: RecordedRequest = {
        url: req.url ?? '/',
        headers: req.headers,
        body: parsed,
        ...(parts ? { parts } : {}),
        ...(partsList ? { partsList } : {}),
      };
      requests.push(record);
      const reply = handler(record);
      const payload = JSON.stringify(reply.body);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
      res.end(payload);
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    }),
  };
};

describe('@cahciua/llm', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('unifies stateful and stateless OpenAI Responses with single-step not-found fallback, seamless toggling, and store=false for callLlm', async () => {
    let callIndex = 0;
    const mock = await startMockServer(req => {
      callIndex++;
      if (callIndex === 1) {
        return {
          body: {
            id: 'resp_1',
            object: 'response',
            status: 'completed',
            output: [
              { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'send_message', arguments: '{"text":"hi"}' },
            ],
            usage: {
              input_tokens: 120,
              output_tokens: 20,
              input_tokens_details: { cached_tokens: 50 },
              total_tokens: 140,
            },
          },
        };
      }
      // Step 2 stateful attempt with resp_1 fails with previous_response_not_found -> triggers single-step full replay fallback
      if (req.body.previous_response_id === 'resp_1') {
        return {
          status: 400,
          body: {
            error: {
              message: "Previous response with id 'resp_1' not found.",
              type: 'invalid_request_error',
              param: 'previous_response_id',
              code: 'previous_response_not_found',
            },
          },
        };
      }
      return {
        body: {
          id: `resp_${callIndex}`,
          object: 'response',
          status: 'completed',
          output: [
            { type: 'message', id: `msg_${callIndex}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] },
          ],
          usage: {
            input_tokens: 200,
            output_tokens: 10,
            input_tokens_details: { cached_tokens: 150 },
            total_tokens: 210,
          },
        },
      };
    });
    cleanups.push(mock.close);

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'test-key',
      model: 'gpt-test',
      reasoning: { effort: 'medium', summary: 'auto' },
    };
    expect(getLlmBackendKind(endpoint)).toBe('llm:responses');
    expect(getLlmBackendKind({ ...endpoint, stateful: false })).toBe('llm:responses');

    const conv = createLlmConversation({
      endpoint,
      system: 'sys',
      logger,
      promptCacheKey: 'chat:1',
    });

    const step1 = await conv.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'hello' }]),
      tools: [{ name: 'send_message', description: 'send', parameters: { type: 'object', properties: {} } }],
      label: 'primary',
    });

    expect(step1.toolCalls).toEqual([{ callId: 'call_1', name: 'send_message', args: '{"text":"hi"}' }]);
    expect(step1.usage).toEqual({ inputTokens: 120, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0 });

    // Early-stop: record tool result with image, persist both chunks and state, and restore across restart.
    await conv.recordToolResults([{
      callId: 'call_1',
      content: [
        { kind: 'text', text: 'ok' },
        { kind: 'image', data: Buffer.from('webp-bytes'), mimeType: 'image/webp', detail: 'high' },
      ],
    }]);
    const chunksAfter1 = conv.drainPendingChunks();
    expect(chunksAfter1).toHaveLength(3);
    const savedState = conv.getState();
    expect(savedState).toBe(JSON.stringify({ previousResponseId: 'resp_1', syncedHistoryCount: 2 }));

    const restored = createLlmConversation({
      endpoint,
      system: 'sys',
      state: savedState,
      initialChunks: chunksAfter1,
      logger,
      promptCacheKey: 'chat:1',
    });

    // Step 2 tries previous_response_id='resp_1' (delta only), receives 400 not found,
    // and transparently falls back to full replay for this step only (acquiring resp_3).
    const step2 = await restored.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'next message' }]),
      label: 'primary',
    });
    expect(step2.text).toBe('done');
    expect(mock.requests).toHaveLength(3);

    // Attempt 1 of step 2: delta only with previous_response_id
    expect(mock.requests[1]!.body).toMatchObject({
      store: true,
      previous_response_id: 'resp_1',
      prompt_cache_key: 'chat:1',
    });
    const deltaInput2 = mock.requests[1]!.body.input as Array<Record<string, unknown>>;
    expect(deltaInput2).toHaveLength(2);
    expect(deltaInput2[0]).toMatchObject({ type: 'function_call_output', call_id: 'call_1' });
    expect(deltaInput2[1]).toMatchObject({ type: 'message', role: 'user' });

    // Fallback attempt of step 2: full replay without previous_response_id, still store=true
    expect(mock.requests[2]!.body.previous_response_id).toBeUndefined();
    expect(mock.requests[2]!.body.store).toBe(true);
    expect((mock.requests[2]!.body.input as unknown[])).toHaveLength(4);

    // Step 3 resumes stateful using the fresh resp_3 from fallback!
    const step3 = await restored.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'third turn' }]),
      label: 'primary',
    });
    expect(step3.text).toBe('done');
    expect(mock.requests[3]!.body).toMatchObject({
      store: true,
      previous_response_id: 'resp_3',
    });
    expect((mock.requests[3]!.body.input as unknown[])).toHaveLength(1);

    // Toggling stateful -> false on the same persisted session/chunks replays full history and still records previousResponseId
    const chunksAfter3 = [...chunksAfter1, ...restored.drainPendingChunks()];
    const toggledOff = createLlmConversation({
      endpoint: { ...endpoint, stateful: false },
      system: 'sys',
      state: restored.getState(),
      initialChunks: chunksAfter3,
      logger,
      promptCacheKey: 'chat:1',
    });
    await toggledOff.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'fourth turn stateless' }]),
      label: 'primary',
    });
    expect(mock.requests[4]!.body.previous_response_id).toBeUndefined();
    expect(mock.requests[4]!.body.store).toBe(false);
    expect((mock.requests[4]!.body.input as unknown[])).toHaveLength(8);
    expect(toggledOff.getState()).toBe(JSON.stringify({ previousResponseId: 'resp_5', syncedHistoryCount: 9 }));

    // Stateless callLlm always forces store=false even when endpoint defaults to stateful.
    const probeRes = await callLlm({
      endpoint,
      system: 'probe',
      prompt: plainPrompt([{ kind: 'text', text: 'decide' }]),
      logger,
      label: 'probe',
    });
    expect(probeRes.text).toBe('done');
    expect(mock.requests[5]!.body.store).toBe(false);
  });

  it('normalizes Anthropic /v1 baseURL, enforces <=4 cache breakpoints, and echoes thinking blocks verbatim', async () => {
    let step = 0;
    const mock = await startMockServer(() => {
      step++;
      if (step === 1) {
        return {
          body: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-test',
            stop_reason: 'tool_use',
            content: [
              { type: 'thinking', thinking: 'internal', signature: 'sig_abc' },
              { type: 'tool_use', id: 'tu_1', name: 'bash', input: { command: 'ls' } },
            ],
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 80,
              cache_creation_input_tokens: 20,
              output_tokens: 15,
            },
          },
        };
      }
      return {
        body: {
          id: 'msg_2',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'all good' }],
          usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 8 },
        },
      };
    });
    cleanups.push(mock.close);

    const endpoint: AnthropicMessagesEndpoint = {
      apiFormat: 'anthropic-messages',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'ant-key',
      model: 'claude-test',
      betas: ['interleaved-thinking-2025-05-14'],
      thinking: { type: 'adaptive' },
      effort: 'high',
    };

    const conv = createLlmConversation({ endpoint, system: 'sys', logger });
    const envelope: PromptEnvelope = {
      stableGroups: [
        [{ kind: 'text', text: 'g0' }],
        [{ kind: 'text', text: 'g1' }],
        [{ kind: 'text', text: 'g2' }],
        [{ kind: 'text', text: 'g3' }],
      ],
      volatileTail: [{ kind: 'text', text: 'now' }],
    };

    const res1 = await conv.step({
      userPrompt: envelope,
      tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
      label: 'primary',
    });

    expect(res1.usage).toEqual({
      inputTokens: 110,
      outputTokens: 15,
      cacheReadTokens: 80,
      cacheWriteTokens: 20,
    });
    expect(mock.requests[0]!.url).toBe('/v1/messages');
    expect(mock.requests[0]!.headers['anthropic-beta']).toContain('interleaved-thinking-2025-05-14');
    expect(mock.requests[0]!.body.output_config).toEqual({ effort: 'high' });

    // Count cache_control on messages (must be <= 3, never on volatileTail 'now').
    const wireMsgs1 = mock.requests[0]!.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
    const cachedBlocks = wireMsgs1[0]!.content.filter(b => b.cache_control !== undefined);
    expect(cachedBlocks).toHaveLength(3);
    expect(wireMsgs1[0]!.content.at(-1)!.cache_control).toBeUndefined();

    // Incremental tool results coalesce cleanly and echo raw thinking signature back verbatim.
    await conv.recordToolResults([{ callId: 'tu_1', content: [{ kind: 'text', text: 'out' }] }]);
    const chunksAfter1 = conv.drainPendingChunks();
    expect(chunksAfter1).toHaveLength(3);

    const resumed = createLlmConversation({
      endpoint,
      system: 'sys',
      initialChunks: chunksAfter1,
      logger,
    });
    const res2 = await resumed.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'follow up' }]),
      label: 'primary',
    });
    expect(res2.text).toBe('all good');

    const wireMsgs2 = mock.requests[1]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(wireMsgs2.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(wireMsgs2[1]!.content[0]).toMatchObject({ type: 'thinking', signature: 'sig_abc' });
  });

  it('supports OpenAI Chat Completions and classifies provider errors cleanly', async () => {
    let mode: 'ok' | 'overflow' | 'ratelimit' = 'ok';
    const mock = await startMockServer(() => {
      if (mode === 'overflow') {
        return {
          status: 400,
          body: { error: { message: 'This model maximum context length is 128000 tokens', type: 'invalid_request_error' } },
        };
      }
      if (mode === 'ratelimit') {
        return {
          status: 429,
          body: { error: { message: 'Too many requests', type: 'rate_limit_error' } },
        };
      }
      return {
        body: {
          id: 'chatcmpl_1',
          object: 'chat.completion',
          created: 1,
          model: 'chat-test',
          choices: [{
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'hello back' },
          }],
          usage: {
            prompt_tokens: 50,
            completion_tokens: 10,
            total_tokens: 60,
            prompt_tokens_details: { cached_tokens: 20 },
          },
        },
      };
    });
    cleanups.push(mock.close);

    const endpoint: OpenAiChatEndpoint = {
      apiFormat: 'openai-chat',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'chat-test',
      reasoningEffort: 'low',
    };

    const res = await callLlm({
      endpoint,
      system: 'sys',
      prompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      logger,
      label: 'test',
      promptCacheKey: 'chat:2',
    });
    expect(res.text).toBe('hello back');
    expect(res.usage).toEqual({ inputTokens: 50, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0 });
    expect(mock.requests[0]!.body).toMatchObject({
      reasoning_effort: 'low',
      prompt_cache_key: 'chat:2',
    });

    mode = 'overflow';
    await expect(callLlm({
      endpoint,
      system: 'sys',
      prompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      logger,
      label: 'test',
    })).rejects.toSatisfy(err => isProviderError(err, 'context_overflow'));

    mode = 'ratelimit';
    await expect(callLlm({
      endpoint,
      system: 'sys',
      prompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      logger,
      label: 'test',
    })).rejects.toSatisfy(err => isProviderError(err, 'rate_limited'));
  });

  it('classifies previous_response_not_found & 413, guards failed Responses status, strips stateless ids, and skips caching volatileTail', async () => {
    let scenario: 'session_missing' | 'too_large' | 'failed_status' | 'stateless_ok' = 'session_missing';
    const mock = await startMockServer(() => {
      if (scenario === 'session_missing') {
        return {
          status: 400,
          body: { error: { message: "Previous response with id 'resp_gone' not found.", type: 'invalid_request_error', param: 'previous_response_id', code: 'previous_response_not_found' } },
        };
      }
      if (scenario === 'too_large') {
        return {
          status: 413,
          body: { type: 'error', error: { type: 'request_too_large', message: 'Request exceeds maximum size' } },
        };
      }
      if (scenario === 'failed_status') {
        return {
          body: {
            id: 'resp_failed',
            object: 'response',
            status: 'failed',
            error: { code: 'server_error', message: 'backend boom' },
            output: [],
          },
        };
      }
      return {
        body: {
          id: 'resp_ok',
          object: 'response',
          status: 'completed',
          output: [
            { type: 'message', id: 'msg_server_id', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] },
          ],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      };
    });
    cleanups.push(mock.close);

    const responsesEp: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-4o',
    };
    await expect(callLlm({
      endpoint: responsesEp,
      system: 's',
      prompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      logger,
      label: 't',
    })).rejects.toSatisfy(err => isProviderError(err, 'session_not_found'));

    // HTTP 413 classifies as context_overflow
    scenario = 'too_large';
    const anthropicEp: AnthropicMessagesEndpoint = {
      apiFormat: 'anthropic-messages',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'claude-test',
    };
    await expect(callLlm({
      endpoint: anthropicEp,
      system: 's',
      prompt: { stableGroups: [], volatileTail: [{ kind: 'text', text: 'volatile-only' }] },
      logger,
      label: 't',
    })).rejects.toSatisfy(err => isProviderError(err, 'context_overflow'));

    // Pure volatileTail must NOT receive cache_control on Anthropic
    const antMsgs = mock.requests[1]!.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(antMsgs[0]!.content[0]!.cache_control).toBeUndefined();

    // Failed Responses status rejects without mutating previousResponseId
    scenario = 'failed_status';
    const statefulConv = createLlmConversation({ endpoint: responsesEp, system: 's', logger });
    await expect(statefulConv.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      label: 't',
    })).rejects.toSatisfy(err => isProviderError(err, 'transient'));
    expect(statefulConv.getState()).toBeNull();

    // Stateless Responses without reasoning omits `include` and strips server `id` from persisted replay items
    scenario = 'stateless_ok';
    const statelessConv = createLlmConversation({
      endpoint: { ...responsesEp, stateful: false },
      system: 's',
      logger,
    });
    await statelessConv.step({ userPrompt: plainPrompt([{ kind: 'text', text: 'hi' }]), label: 't' });
    expect(mock.requests[3]!.body.include).toBeUndefined();
    const persisted = statelessConv.drainPendingChunks().map(c => JSON.parse(c) as Record<string, unknown>);
    expect(persisted[1]!.id).toBeUndefined();
  });

  it('exposes createLlmDriver live/cold compaction behavior and parses HTTP 429 Retry-After into ProviderError.retryAfterMs', async () => {
    let reqIdx = 0;
    const mock = await startMockServer(() => {
      reqIdx += 1;
      if (reqIdx === 1) {
        return {
          body: {
            id: 'resp_tool',
            object: 'response',
            status: 'completed',
            output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'reply', arguments: '{}' }],
            usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
          },
        };
      }
      if (reqIdx === 2) {
        return {
          body: {
            id: 'resp_cold',
            object: 'response',
            status: 'completed',
            output: [{ type: 'message', id: 'm_cold', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Cold summary.', annotations: [] }] }],
            usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90 },
          },
        };
      }
      return {
        status: 429,
        headers: { 'retry-after': '3' },
        body: { error: { message: 'rate limited', type: 'rate_limit_error' } },
      };
    });
    cleanups.push(mock.close);

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
    };
    const driver = createLlmDriver({ endpoint, chatId: '-1001', role: 'primary', logger });

    const liveRes = await driver.compactLive({
      systemPrompt: 'sys',
      prompt: 'summarize',
      state: null,
      loadChunks: () => [],
      toolSchemas: [{ name: 'reply', description: 'reply', parameters: { type: 'object', properties: {} } }],
    });
    expect(liveRes).toEqual({ ok: false, reason: 'attempted 1 tool call(s) (reply)' });

    const coldRes = await driver.compactCold({
      systemPrompt: 'compact sys',
      prompt: plainPrompt([{ kind: 'text', text: 'history' }]),
    });
    expect(coldRes.text).toBe('Cold summary.');
    expect(mock.requests[1]!.body.store).toBe(false);
    expect(mock.requests[1]!.body.prompt_cache_key).toBeUndefined();

    const session = driver.openSession({ systemPrompt: 'sys', state: null, initialChunks: [] });
    await expect(session.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      tools: [],
    })).rejects.toSatisfy(err => isProviderError(err, 'rate_limited') && err.retryAfterMs === 3000);
  });

  it('calls OpenAI /v1/decisions and TypeSafe /v1/systemone, converts WebP images to JPEG, handles refusals, and classifies HTTP errors', async () => {
    const webpBuf = await makeWebp(8, 8);

    const questions: DecisionQuestion[] = [
      {
        type: 'predicate',
        name: 'addressed',
        instructions: 'Was the bot addressed?',
        criteria: { yes: 'Mentioned directly', no: 'Not mentioned' },
      },
      {
        type: 'predicate',
        name: 'safe_to_reply',
        instructions: 'Is this safe to reply to?',
      },
    ];

    const mock = await startMockServer(req => {
      if ((req.url === '/v1/decisions' || req.url === '/v1/systemone') && req.body.model === 'err-model') {
        return {
          status: 429,
          headers: { 'retry-after': '2' },
          body: { error: { message: 'too many requests' } },
        };
      }
      if (req.url === '/v1/decisions') {
        return {
          body: {
            model: 'gpt-6-luna',
            answers: [
              { type: 'predicate', name: 'addressed', probability: 0.91 },
              { type: 'refusal', name: 'safe_to_reply', reason: 'policy' },
            ],
            usage: {
              input_tokens: 150,
              output_tokens: 0,
              input_tokens_details: { cached_tokens: 100, cache_write_tokens: 50 },
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 150,
            },
          },
        };
      }
      if (req.url === '/v1/systemone') {
        return {
          body: {
            model: 'microsoft-decision-1-1',
            answers: {
              addressed: { type: 'noul', noul: 0.12 },
              safe_to_reply: { type: 'noul', noul: 0.88 },
            },
            usage: { input_tokens: 200, output_tokens: 0 },
          },
        };
      }
      return { status: 404, body: { error: { message: 'not found' } } };
    });
    cleanups.push(mock.close);

    const prompt: PromptEnvelope = {
      stableGroups: [[
        { kind: 'text', text: '<message id="1">' },
        { kind: 'image', data: webpBuf, mimeType: 'image/webp' },
        { kind: 'text', text: '</message>' },
      ]],
      volatileTail: [{ kind: 'text', text: 'Current time: now' }],
    };

    // Bare baseURL (without /v1) is normalized to /v1/decisions by the OpenAI Decisions adapter.
    const decisionsEndpoint: OpenAiDecisionsEndpoint = {
      apiFormat: 'decisions',
      apiBaseUrl: mock.baseUrl,
      apiKey: 'k1',
      model: 'gpt-6-luna-decisions',
      enablePromptCacheKey: true,
    };
    const systemOneEndpoint: SystemOneEndpoint = {
      apiFormat: 'systemone',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k2',
      model: 'microsoft-decision-1-1',
      enableLongContext: true,
    };
    expect(isDecisionEndpoint(decisionsEndpoint)).toBe(true);
    expect(isDecisionEndpoint(systemOneEndpoint)).toBe(true);

    const decRes = await callDecisions({
      endpoint: decisionsEndpoint,
      system: 'sys prompt',
      prompt,
      questions,
      promptCacheKey: 'chat:probe',
      logger,
      label: 'test-dec',
    });
    expect(decRes.usage).toEqual({ inputTokens: 150, outputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 50 });
    expect(decRes.answers.get('addressed')).toEqual({ type: 'predicate', name: 'addressed', probability: 0.91 });
    expect(decRes.answers.get('safe_to_reply')).toEqual({ type: 'refusal', name: 'safe_to_reply', reason: 'policy' });

    const decReq = mock.requests[0]!;
    expect(decReq.url).toBe('/v1/decisions');
    expect(decReq.body.prompt_cache_key).toBe('chat:probe');
    const decInput = decReq.body.input as Array<{ role: string; content: unknown }>;
    expect(decInput[0]).toEqual({ role: 'developer', content: 'sys prompt' });
    const decUserParts = decInput[1]!.content as Array<{ type: string; image_url?: string }>;
    expect(decUserParts.find(p => p.type === 'input_image')?.image_url).toMatch(/^data:image\/jpeg;base64,/);
    const decQuestions = decReq.body.questions as Array<Record<string, unknown>>;
    expect(decQuestions[0]!.criteria).toBeUndefined();
    expect(String(decQuestions[0]!.instructions)).toContain('Yes: Mentioned directly');

    // Multimodal prompt with leading text-only groups freezes those groups into `developer`
    // while keeping the first image group onward and `volatileTail` in `user`, staying byte-identical
    // across subsequent trailing text groups.
    const leadingTextPrompt = {
      stableGroups: [
        [{ kind: 'text' as const, text: '<message id="1">older text</message>' }],
        [{ kind: 'text' as const, text: '<message id="2">more text</message>' }],
        [{ kind: 'text' as const, text: '<image>' }, { kind: 'image' as const, data: webpBuf, mimeType: 'image/webp' as const }, { kind: 'text' as const, text: '</image>' }],
      ],
      volatileTail: [{ kind: 'text' as const, text: 'Current time: t1' }],
    };
    await callDecisions({
      endpoint: decisionsEndpoint,
      system: 'sys prompt',
      prompt: leadingTextPrompt,
      questions,
      promptCacheKey: 'chat:probe',
      logger,
      label: 'test-dec-hybrid-1',
    });
    await callDecisions({
      endpoint: decisionsEndpoint,
      system: 'sys prompt',
      prompt: {
        stableGroups: [...leadingTextPrompt.stableGroups, [{ kind: 'text' as const, text: '<message id="3">new text</message>' }]],
        volatileTail: [{ kind: 'text' as const, text: 'Current time: t2' }],
      },
      questions,
      promptCacheKey: 'chat:probe',
      logger,
      label: 'test-dec-hybrid-2',
    });
    const hybridInput1 = mock.requests[1]!.body.input as Array<{ role: string; content: unknown }>;
    const hybridInput2 = mock.requests[2]!.body.input as Array<{ role: string; content: unknown }>;
    expect(hybridInput1[0]).toEqual({
      role: 'developer',
      content: 'sys prompt\n\n<message id="1">older text</message>\n<message id="2">more text</message>',
    });
    expect(hybridInput2[0]).toEqual(hybridInput1[0]);
    const hybridUser2 = hybridInput2[1]!.content as Array<{ type: string; text?: string; image_url?: string }>;
    expect(hybridUser2.find(p => p.type === 'input_image')?.image_url).toMatch(/^data:image\/jpeg;base64,/);
    expect(hybridUser2.filter(p => p.type === 'input_text').map(p => p.text).join('')).toContain('<message id="3">new text</message>');

    // Text-only prompts freeze `developer` on 32 KiB stride boundaries so per-message growth
    // does not bust the exact-match `developer` cache every turn.
    const smallTextPrompt = {
      stableGroups: [[{ kind: 'text' as const, text: '<message id="1">hello</message>' }]],
      volatileTail: [{ kind: 'text' as const, text: 'Current time: now' }],
    };
    await callDecisions({
      endpoint: decisionsEndpoint,
      system: 'sys prompt',
      prompt: smallTextPrompt,
      questions,
      promptCacheKey: 'chat:probe',
      logger,
      label: 'test-dec-text-small',
    });
    const smallTextInput = mock.requests[3]!.body.input as Array<{ role: string; content: unknown }>;
    expect(smallTextInput[0]).toEqual({ role: 'developer', content: 'sys prompt' });

    const bigBlock = 'a'.repeat(35_000);
    await callDecisions({
      endpoint: decisionsEndpoint,
      system: 'sys prompt',
      prompt: {
        stableGroups: [[{ kind: 'text' as const, text: bigBlock }], [{ kind: 'text' as const, text: 'tail1' }]],
        volatileTail: [{ kind: 'text' as const, text: 't1' }],
      },
      questions,
      promptCacheKey: 'chat:probe',
      logger,
      label: 'test-dec-text-stride-1',
    });
    await callDecisions({
      endpoint: decisionsEndpoint,
      system: 'sys prompt',
      prompt: {
        stableGroups: [
          [{ kind: 'text' as const, text: bigBlock }],
          [{ kind: 'text' as const, text: 'tail1' }],
          [{ kind: 'text' as const, text: 'tail2' }],
        ],
        volatileTail: [{ kind: 'text' as const, text: 't2' }],
      },
      questions,
      promptCacheKey: 'chat:probe',
      logger,
      label: 'test-dec-text-stride-2',
    });
    const strideInput1 = mock.requests[4]!.body.input as Array<{ role: string; content: unknown }>;
    const strideInput2 = mock.requests[5]!.body.input as Array<{ role: string; content: unknown }>;
    expect(strideInput1[0]).toEqual({ role: 'developer', content: `sys prompt\n\n${bigBlock}` });
    expect(strideInput2[0]).toEqual(strideInput1[0]);

    const sysOneRes = await callDecisions({
      endpoint: systemOneEndpoint,
      system: 'sys prompt',
      prompt,
      questions,
      logger,
      label: 'test-sysone',
    });
    expect(sysOneRes.answers.get('addressed')).toEqual({ type: 'predicate', name: 'addressed', probability: 0.12 });
    expect(sysOneRes.answers.get('safe_to_reply')).toEqual({ type: 'predicate', name: 'safe_to_reply', probability: 0.88 });

    const sysReq = mock.requests[6]!;
    expect(sysReq.url).toBe('/v1/systemone');
    expect(sysReq.headers['typesafe-danger-zone-images']).toBe('true');
    expect(sysReq.headers['typesafe-danger-zone-long-context']).toBe('true');
    expect(typeof sysReq.body.state).toBe('string');
    expect(sysReq.body.state).toMatch(/<image:[0-9a-f]{32}>/);
    const sysQuestions = sysReq.body.questions as Record<string, { type: string; criteria?: { true?: string; false?: string } }>;
    expect(sysQuestions.addressed?.criteria).toEqual({ true: 'Mentioned directly', false: 'Not mentioned' });
    const sysAssets = sysReq.body.assets as Record<string, { type: string; part: string }>;
    const assetEntry = Object.values(sysAssets)[0]!;
    expect(assetEntry.type).toBe('image');
    const assetPart = sysReq.parts?.get(assetEntry.part);
    expect(assetPart?.contentType).toBe('image/jpeg');
    expect((await inspectImage(assetPart!.data)).format).toBe('jpeg');

    await expect(callDecisions({
      endpoint: { ...decisionsEndpoint, model: 'err-model' },
      system: 'sys',
      prompt,
      questions,
      logger,
      label: 'test-err-dec',
    })).rejects.toSatisfy(err => isProviderError(err, 'rate_limited') && err.retryAfterMs === 2000);

    await expect(callDecisions({
      endpoint: { ...systemOneEndpoint, model: 'err-model' },
      system: 'sys',
      prompt,
      questions,
      logger,
      label: 'test-err-sysone',
    })).rejects.toSatisfy(err => isProviderError(err, 'rate_limited') && err.retryAfterMs === 2000);
  });

  it('encodes outbound prompt and tool-result images according to per-endpoint images.{format,quality}', async () => {
    const webpBuf = await makeWebp(8, 8);
    const pngBuf = makePng(8, 8);

    let responsesStep = 0;
    const mock = await startMockServer(req => {
      if (req.url === '/v1/responses') {
        responsesStep += 1;
        return {
          body: {
            id: `resp_img_${responsesStep}`,
            object: 'response',
            status: 'completed',
            output: responsesStep === 1
              ? [{ type: 'function_call', id: 'fc_img', call_id: 'call_img', name: 'view', arguments: '{}' }]
              : [{ type: 'message', id: 'm_img', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          },
        };
      }
      if (req.url === '/v1/messages') {
        return {
          body: {
            id: 'msg_img',
            type: 'message',
            role: 'assistant',
            model: 'claude-img',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        };
      }
      if (req.url === '/v1/chat/completions') {
        return {
          body: {
            id: 'chatcmpl_img',
            object: 'chat.completion',
            created: 1,
            model: 'chat-img',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          },
        };
      }
      if (req.url === '/v1/decisions') {
        return {
          body: {
            model: 'gpt-6-luna',
            answers: [{ type: 'predicate', name: 'q', probability: 0.5 }],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        };
      }
      return {
        body: {
          model: 'microsoft-decision-1-1',
          answers: { q: { type: 'noul', noul: 0.5 } },
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      };
    });
    cleanups.push(mock.close);

    // 1. OpenAI Responses: WebP prompt image + PNG tool-result image both encode to JPEG.
    const responsesEp: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-img',
      stateful: false,
      images: { format: 'jpeg', quality: 80 },
    };
    const conv = createLlmConversation({ endpoint: responsesEp, system: 'sys', logger });
    await conv.step({
      userPrompt: plainPrompt([{ kind: 'image', data: webpBuf, mimeType: 'image/webp' }]),
      tools: [{ name: 'view', description: 'view', parameters: { type: 'object', properties: {} } }],
      label: 'img-responses-1',
    });
    await conv.recordToolResults([{
      callId: 'call_img',
      content: [{ kind: 'image', data: pngBuf, mimeType: 'image/png' }],
    }]);
    await conv.step({ label: 'img-responses-2' });

    const respInput1 = mock.requests[0]!.body.input as Array<{ content: Array<{ type: string; image_url?: string }> }>;
    const respUrl1 = respInput1[0]!.content[0]!.image_url!;
    expect(respUrl1).toMatch(/^data:image\/jpeg;base64,/);
    expect((await inspectImage(Buffer.from(respUrl1.split(',')[1]!, 'base64'))).format).toBe('jpeg');

    const respInput2 = mock.requests[1]!.body.input as Array<{ type?: string; output?: Array<{ type: string; image_url?: string }> }>;
    const toolOut = respInput2.find(i => i.type === 'function_call_output')!.output!;
    expect(toolOut[0]!.image_url).toMatch(/^data:image\/jpeg;base64,/);
    expect((await inspectImage(Buffer.from(toolOut[0]!.image_url!.split(',')[1]!, 'base64'))).format).toBe('jpeg');

    // 2. Anthropic Messages: explicit format='png' converts WebP to PNG.
    const anthropicEp: AnthropicMessagesEndpoint = {
      apiFormat: 'anthropic-messages',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'claude-img',
      images: { format: 'png' },
    };
    await callLlm({
      endpoint: anthropicEp,
      system: 'sys',
      prompt: plainPrompt([{ kind: 'image', data: webpBuf, mimeType: 'image/webp' }]),
      logger,
      label: 'img-anthropic',
    });
    const antMsgs = mock.requests[2]!.body.messages as Array<{ content: Array<{ source: { media_type: string; data: string } }> }>;
    expect(antMsgs[0]!.content[0]!.source.media_type).toBe('image/png');
    expect((await inspectImage(Buffer.from(antMsgs[0]!.content[0]!.source.data, 'base64'))).format).toBe('png');

    // 3. OpenAI Chat Completions: explicit format='webp' + quality converts PNG to WebP.
    const chatEp: OpenAiChatEndpoint = {
      apiFormat: 'openai-chat',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'chat-img',
      images: { format: 'webp', quality: 75 },
    };
    await callLlm({
      endpoint: chatEp,
      system: 'sys',
      prompt: plainPrompt([{ kind: 'image', data: pngBuf, mimeType: 'image/png' }]),
      logger,
      label: 'img-chat',
    });
    const chatMsgs = mock.requests[3]!.body.messages as Array<{ content: Array<{ image_url?: { url: string } }> }>;
    const chatUrl = chatMsgs[1]!.content[0]!.image_url!.url;
    expect(chatUrl).toMatch(/^data:image\/webp;base64,/);
    expect((await inspectImage(Buffer.from(chatUrl.split(',')[1]!, 'base64'))).format).toBe('webp');

    // 4. Decisions & SystemOne: explicit format='png' overrides default JPEG fallback.
    const question: DecisionQuestion[] = [{ type: 'predicate', name: 'q', instructions: 'Check?' }];
    await callDecisions({
      endpoint: {
        apiFormat: 'decisions',
        apiBaseUrl: `${mock.baseUrl}/v1`,
        apiKey: 'k',
        model: 'gpt-6-luna',
        images: { format: 'png' },
      },
      system: 'sys',
      prompt: plainPrompt([{ kind: 'image', data: webpBuf, mimeType: 'image/webp' }]),
      questions: question,
      logger,
      label: 'img-decisions',
    });
    const decInput = mock.requests[4]!.body.input as Array<{ content: Array<{ type: string; image_url?: string }> }>;
    expect(decInput[1]!.content[0]!.image_url).toMatch(/^data:image\/png;base64,/);

    await callDecisions({
      endpoint: {
        apiFormat: 'systemone',
        apiBaseUrl: `${mock.baseUrl}/v1`,
        apiKey: 'k',
        model: 'microsoft-decision-1-1',
        images: { format: 'png' },
      },
      system: 'sys',
      prompt: plainPrompt([{ kind: 'image', data: webpBuf, mimeType: 'image/webp' }]),
      questions: question,
      logger,
      label: 'img-systemone',
    });
    const sysAssets = mock.requests[5]!.body.assets as Record<string, { type: string; part: string }>;
    const sysPartName = Object.values(sysAssets)[0]!.part;
    const sysPart = mock.requests[5]!.parts?.get(sysPartName);
    expect(sysPart?.contentType).toBe('image/png');
    expect((await inspectImage(sysPart!.data)).format).toBe('png');
  });

  it('supports Google Gemini GenerateContent via @google/genai with thoughtSignature echo, multimodal functionResponse, and error mapping', async () => {
    const pngBuf = makePng(4, 4);
    const webpBuf = await makeWebp(4, 4);
    let callNum = 0;

    const mock = await startMockServer(() => {
      callNum++;
      if (callNum === 1) {
        // Turn 1: return a thought part, a functionCall with id + thoughtSignature, and a functionCall without id
        return {
          body: {
            candidates: [{
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [
                  { thought: true, text: 'Let me check both tools.', thoughtSignature: 'sig-thought-1' },
                  {
                    functionCall: { id: 'fc_1', name: 'read_img', args: { id: '1' } },
                    thoughtSignature: 'sig-fc-1',
                  },
                  {
                    functionCall: { name: 'ping', args: {} },
                    thoughtSignature: 'sig-fc-2',
                  },
                ],
              },
            }],
            usageMetadata: {
              promptTokenCount: 1200,
              toolUsePromptTokenCount: 50,
              cachedContentTokenCount: 900,
              candidatesTokenCount: 30,
              thoughtsTokenCount: 45,
              totalTokenCount: 1325,
            },
          },
        };
      }
      if (callNum === 2) {
        return {
          body: {
            candidates: [{
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [{ text: 'All done!', thoughtSignature: 'sig-final' }],
              },
            }],
            usageMetadata: {
              promptTokenCount: 1600,
              cachedContentTokenCount: 1200,
              candidatesTokenCount: 12,
              thoughtsTokenCount: 8,
            },
          },
        };
      }
      if (callNum === 3) {
        return {
          status: 429,
          headers: { 'retry-after': '3' },
          body: { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } },
        };
      }
      if (callNum === 4) {
        return {
          status: 400,
          body: { error: { code: 400, message: 'The input token count (2000000) exceeds the maximum number of tokens allowed (1048576).' } },
        };
      }
      return {
        body: {
          promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'blocked' },
        },
      };
    });
    cleanups.push(mock.close);

    const endpoint: GeminiGenerateContentEndpoint = {
      apiFormat: 'gemini-generate-content',
      apiBaseUrl: `${mock.baseUrl}/v1beta`,
      apiKey: 'gem-key',
      model: 'gemini-4-carbon',
      maxOutputTokens: 4096,
      thinking: { includeThoughts: true, thinkingLevel: 'high' },
      images: { format: 'jpeg', quality: 80 },
    };
    expect(getLlmBackendKind(endpoint)).toBe('llm:gemini-generate-content');
    expect(isDecisionEndpoint(endpoint)).toBe(false);

    const conv = createLlmConversation({ endpoint, system: 'Be helpful.', logger });
    const step1 = await conv.step({
      userPrompt: plainPrompt([
        { kind: 'text', text: 'Inspect this' },
        { kind: 'image', data: webpBuf, mimeType: 'image/webp' },
      ]),
      tools: [
        { name: 'read_img', description: 'Read image', parameters: { type: 'object', properties: { id: { type: 'string' } } } },
        { name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } },
      ],
      label: 'gem-step-1',
    });

    expect(step1.reasoning).toBe('Let me check both tools.');
    expect(step1.text).toBe('');
    expect(step1.toolCalls).toHaveLength(2);
    expect(step1.toolCalls[0]).toEqual({ callId: 'fc_1', name: 'read_img', args: '{"id":"1"}' });
    expect(step1.toolCalls[1]!.name).toBe('ping');
    expect(step1.toolCalls[1]!.callId).toMatch(/^gemini_call_/);
    expect(step1.usage).toEqual({
      inputTokens: 1250,
      outputTokens: 75,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
    });

    // Verify Turn 1 wire payload: v1beta path extracted from apiBaseUrl, x-goog-api-key,
    // parametersJsonSchema, thinkingConfig, safetySettings, and JPEG-transcoded inlineData.
    const req1 = mock.requests[0]!;
    expect(req1.url).toBe('/v1beta/models/gemini-4-carbon:generateContent');
    expect(req1.headers['x-goog-api-key']).toBe('gem-key');
    expect(req1.body.systemInstruction).toEqual({ parts: [{ text: 'Be helpful.' }] });
    expect(req1.body.generationConfig).toMatchObject({
      maxOutputTokens: 4096,
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
    });
    const req1Tools = req1.body.tools as Array<{ functionDeclarations: Array<{ name: string; parametersJsonSchema: unknown }> }>;
    expect(req1Tools[0]!.functionDeclarations[0]!.parametersJsonSchema).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
    });
    const req1Contents = req1.body.contents as Array<{ role: string; parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> }>;
    expect(req1Contents[0]!.parts[1]!.inlineData!.mimeType).toBe('image/jpeg');
    expect((await inspectImage(Buffer.from(req1Contents[0]!.parts[1]!.inlineData!.data, 'base64'))).format).toBe('jpeg');

    // Restore from persisted chunks, record incremental tool results (multimodal + text) plus a mid-turn steer.
    const persisted = conv.drainPendingChunks();
    const restored = createLlmConversation({ endpoint, system: 'Be helpful.', initialChunks: persisted, logger });
    await restored.recordToolResults([{
      callId: 'fc_1',
      content: [
        { kind: 'text', text: 'image loaded' },
        { kind: 'image', data: pngBuf, mimeType: 'image/png' },
      ],
    }]);
    await restored.recordToolResults([{
      callId: step1.toolCalls[1]!.callId,
      content: [{ kind: 'text', text: 'pong' }],
    }]);
    const step2 = await restored.step({
      userPrompt: plainPrompt([{ kind: 'text', text: 'Continue.' }]),
      label: 'gem-step-2',
    });
    expect(step2.text).toBe('All done!');
    expect(step2.usage).toEqual({
      inputTokens: 1600,
      outputTokens: 20,
      cacheReadTokens: 1200,
      cacheWriteTokens: 0,
    });

    // Verify Turn 2 echoes raw model parts (thought + thoughtSignature) verbatim and coalesces
    // both functionResponse parts + mid-turn user steer into a single alternating user turn.
    const req2Contents = mock.requests[1]!.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(req2Contents.map(c => c.role)).toEqual(['user', 'model', 'user']);
    expect(req2Contents[1]!.parts).toEqual([
      { thought: true, text: 'Let me check both tools.', thoughtSignature: 'sig-thought-1' },
      { functionCall: { id: 'fc_1', name: 'read_img', args: { id: '1' } }, thoughtSignature: 'sig-fc-1' },
      { functionCall: { name: 'ping', args: {} }, thoughtSignature: 'sig-fc-2' },
    ]);
    expect(req2Contents[2]!.parts).toHaveLength(3);
    const fr1 = req2Contents[2]!.parts[0]!.functionResponse as {
      id?: string;
      name: string;
      response: { output: string };
      parts?: Array<{ inlineData: { mimeType: string; data: string } }>;
    };
    expect(fr1.id).toBe('fc_1');
    expect(fr1.name).toBe('read_img');
    expect(fr1.response).toEqual({ output: 'image loaded' });
    expect(fr1.parts![0]!.inlineData.mimeType).toBe('image/jpeg');
    expect(req2Contents[2]!.parts[1]!.functionResponse).toEqual({
      name: 'ping',
      response: { output: 'pong' },
    });
    expect(req2Contents[2]!.parts[2]).toEqual({ text: 'Continue.' });

    // Error classifications: 429 + Retry-After, 400 context overflow, and promptFeedback block.
    await expect(callLlm({
      endpoint,
      system: '',
      prompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      logger,
      label: 'gem-429',
    })).rejects.toSatisfy((err: unknown) =>
      isProviderError(err, 'rate_limited') && err.retryAfterMs === 3000);

    await expect(callLlm({
      endpoint,
      system: '',
      prompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      logger,
      label: 'gem-overflow',
    })).rejects.toSatisfy((err: unknown) => isProviderError(err, 'context_overflow'));

    await expect(callLlm({
      endpoint,
      system: '',
      prompt: plainPrompt([{ kind: 'text', text: 'hi' }]),
      logger,
      label: 'gem-blocked',
    })).rejects.toSatisfy((err: unknown) => isProviderError(err, 'payload_rejected'));
  });

  it('sends native custom freeform tools on Responses/Chat Completions and lowers them on Anthropic/Gemini', async () => {
    const freeformTool = {
      kind: 'freeform' as const,
      name: 'exec',
      description: 'Run JS',
      format: { type: 'grammar' as const, syntax: 'lark' as const, definition: 'start: /[\\s\\S]+/' },
    };

    // 1. OpenAI Responses: native type: 'custom', custom_tool_call, custom_tool_call_output
    let respCalls = 0;
    const respMock = await startMockServer(() => {
      respCalls += 1;
      if (respCalls === 1) {
        return {
          body: {
            id: 'resp_ff_1',
            status: 'completed',
            output: [{ type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_ff_1', name: 'exec', input: 'text("hi")' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        };
      }
      return {
        body: {
          id: 'resp_ff_2',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
          usage: { input_tokens: 15, output_tokens: 3 },
        },
      };
    });
    cleanups.push(respMock.close);

    const respConv = createLlmConversation({
      endpoint: { apiFormat: 'responses', apiBaseUrl: respMock.baseUrl, apiKey: 'k', model: 'gpt-6-luna', stateful: false },
      system: 'sys',
      logger,
    });
    const rStep1 = await respConv.step({ userPrompt: plainPrompt([{ kind: 'text', text: 'go' }]), tools: [freeformTool], label: 'ff-r1' });
    expect(rStep1.toolCalls).toEqual([{ callId: 'call_ff_1', name: 'exec', args: 'text("hi")', kind: 'freeform' }]);
    expect((respMock.requests[0]!.body.tools as Array<Record<string, unknown>>)[0]).toEqual({
      type: 'custom',
      name: 'exec',
      description: 'Run JS',
      format: { type: 'grammar', syntax: 'lark', definition: 'start: /[\\s\\S]+/' },
    });
    await respConv.recordToolResults([{ callId: 'call_ff_1', content: [{ kind: 'text', text: 'ok' }] }]);
    await respConv.step({ tools: [freeformTool], label: 'ff-r2' });
    const rInput2 = respMock.requests[1]!.body.input as Array<Record<string, unknown>>;
    expect(rInput2.at(-1)).toEqual({ type: 'custom_tool_call_output', call_id: 'call_ff_1', output: 'ok' });

    // 2. OpenAI Chat Completions: native ChatCompletionCustomTool + custom tool_call
    const chatMock = await startMockServer(() => ({
      body: {
        id: 'chat_ff_1',
        object: 'chat.completion',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc_ff_1', type: 'custom', custom: { name: 'exec', input: 'text(1)' } }],
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    }));
    cleanups.push(chatMock.close);

    const chatConv = createLlmConversation({
      endpoint: { apiFormat: 'openai-chat', apiBaseUrl: chatMock.baseUrl, apiKey: 'k', model: 'gpt-6' },
      system: 'sys',
      logger,
    });
    const cStep1 = await chatConv.step({ userPrompt: plainPrompt([{ kind: 'text', text: 'go' }]), tools: [freeformTool], label: 'ff-c1' });
    expect(cStep1.toolCalls).toEqual([{ callId: 'tc_ff_1', name: 'exec', args: 'text(1)', kind: 'freeform' }]);
    expect((chatMock.requests[0]!.body.tools as Array<Record<string, unknown>>)[0]).toEqual({
      type: 'custom',
      custom: {
        name: 'exec',
        description: 'Run JS',
        format: { type: 'grammar', grammar: { syntax: 'lark', definition: 'start: /[\\s\\S]+/' } },
      },
    });

    // 3. Anthropic Messages: lowered { input: string } schema + unwrapped raw input
    const anthMock = await startMockServer(() => ({
      body: {
        id: 'msg_ff_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: 'tu_ff_1', name: 'exec', input: { input: 'text("anth")' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }));
    cleanups.push(anthMock.close);

    const anthConv = createLlmConversation({
      endpoint: { apiFormat: 'anthropic-messages', apiBaseUrl: anthMock.baseUrl, apiKey: 'k', model: 'claude-sonnet-4-6' },
      system: 'sys',
      logger,
    });
    const aStep1 = await anthConv.step({ userPrompt: plainPrompt([{ kind: 'text', text: 'go' }]), tools: [freeformTool], label: 'ff-a1' });
    expect(aStep1.toolCalls).toEqual([{ callId: 'tu_ff_1', name: 'exec', args: 'text("anth")', kind: 'freeform' }]);
    expect((anthMock.requests[0]!.body.tools as Array<Record<string, unknown>>)[0]!.input_schema).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['input'],
      properties: { input: { type: 'string', description: 'Lark grammar: start: /[\\s\\S]+/' } },
    });

    // 4. Gemini GenerateContent: lowered { input: string } parametersJsonSchema + unwrapped raw input
    const gemMock = await startMockServer(() => ({
      body: {
        candidates: [{
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'gfc_1', name: 'exec', args: { input: 'text("gem")' } } }],
          },
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      },
    }));
    cleanups.push(gemMock.close);

    const gemConv = createLlmConversation({
      endpoint: { apiFormat: 'gemini-generate-content', apiBaseUrl: gemMock.baseUrl, apiKey: 'k', model: 'gemini-4-carbon' },
      system: 'sys',
      logger,
    });
    const gStep1 = await gemConv.step({ userPrompt: plainPrompt([{ kind: 'text', text: 'go' }]), tools: [freeformTool], label: 'ff-g1' });
    expect(gStep1.toolCalls).toEqual([{ callId: 'gfc_1', name: 'exec', args: 'text("gem")', kind: 'freeform' }]);
    const gemDecls = (gemMock.requests[0]!.body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>)[0]!.functionDeclarations;
    expect(gemDecls[0]!.parametersJsonSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['input'],
      properties: { input: { type: 'string', description: 'Lark grammar: start: /[\\s\\S]+/' } },
    });

    // Verify recordToolNotifications encodes protocol-valid user notifications across all 4 protocols.
    const notif = { callId: 'call_ff_1', cellId: '1', toolName: 'exec', text: 'PING_42' };

    await respConv.recordToolNotifications([notif]);
    await respConv.step({ tools: [freeformTool], label: 'ff-r3' });
    const rInput3 = respMock.requests[2]!.body.input as Array<Record<string, unknown>>;
    expect(rInput3.at(-1)).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '[exec notification (cell 1)]\nPING_42' }],
    });

    await chatConv.recordToolResults([{ callId: 'tc_ff_1', content: [{ kind: 'text', text: 'ok' }] }]);
    await chatConv.recordToolNotifications([notif]);
    await chatConv.step({ tools: [freeformTool], label: 'ff-c2' });
    const cMsgs2 = chatMock.requests[1]!.body.messages as Array<Record<string, unknown>>;
    expect(cMsgs2.at(-2)).toMatchObject({ role: 'tool', tool_call_id: 'tc_ff_1', content: 'ok' });
    expect(cMsgs2.at(-1)).toEqual({ role: 'user', content: '[exec notification (cell 1)]\nPING_42' });

    await anthConv.recordToolResults([{ callId: 'tu_ff_1', content: [{ kind: 'text', text: 'ok' }] }]);
    await anthConv.recordToolNotifications([notif]);
    await anthConv.step({ tools: [freeformTool], label: 'ff-a2' });
    const aMsgs2 = anthMock.requests[1]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(aMsgs2.at(-1)!.role).toBe('user');
    expect(aMsgs2.at(-1)!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'tu_ff_1', content: 'ok' },
      { type: 'text', text: '[exec notification (cell 1)]\nPING_42', cache_control: { type: 'ephemeral' } },
    ]);

    await gemConv.recordToolResults([{ callId: 'gfc_1', content: [{ kind: 'text', text: 'ok' }] }]);
    await gemConv.recordToolNotifications([notif]);
    await gemConv.step({ tools: [freeformTool], label: 'ff-g2' });
    const gContents2 = gemMock.requests[1]!.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(gContents2.at(-1)!.role).toBe('user');
    expect(gContents2.at(-1)!.parts).toEqual([
      { functionResponse: { id: 'gfc_1', name: 'exec', response: { output: 'ok' } } },
      { text: '[exec notification (cell 1)]\nPING_42' },
    ]);
  });

  it('generates and edits images via 1st-party OpenAI Images and Gemini GenerateContent SDKs', async () => {
    const outPng = makePng(16, 16);
    const draftPng = makePng(4, 4);
    const refPngA = makePng(8, 8);
    const refPngB = makePng(10, 10);

    let geminiCallCount = 0;
    const mock = await startMockServer(req => {
      if (req.url === '/v1/images/generations') {
        return {
          body: {
            created: 1_700_000_000,
            model: 'gpt-image-2.6',
            output_format: 'png',
            data: [{ b64_json: outPng.toString('base64'), revised_prompt: 'refined cat sticker' }],
            usage: { input_tokens: 40, output_tokens: 120, total_tokens: 160 },
          },
        };
      }
      if (req.url === '/v1/images/edits') {
        return {
          body: {
            created: 1_700_000_001,
            model: 'gpt-image-2.6',
            output_format: 'png',
            data: [{ b64_json: outPng.toString('base64') }],
            usage: { input_tokens: 90, output_tokens: 140, total_tokens: 230 },
          },
        };
      }
      if (req.url.includes(':generateContent')) {
        geminiCallCount += 1;
        if (geminiCallCount === 2) {
          return {
            body: {
              candidates: [{ finishReason: 'IMAGE_SAFETY', finishMessage: 'blocked' }],
              usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 0 },
            },
          };
        }
        return {
          body: {
            candidates: [{
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [
                  { thought: true, inlineData: { mimeType: 'image/png', data: draftPng.toString('base64') } },
                  { text: 'Here is your transparent cutout.' },
                  { inlineData: { mimeType: 'image/png', data: outPng.toString('base64') } },
                ],
              },
            }],
            usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 200 },
          },
        };
      }
      return { status: 404, body: { error: { message: `unexpected ${req.url}` } } };
    });
    cleanups.push(mock.close);

    // 1. OpenAI Images generate (aspect_ratio -> size + transparent -> png output_format)
    const openAiImgEp: OpenAiImagesEndpoint = {
      apiFormat: 'openai-images',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'sk-test',
      model: 'gpt-image-2.6',
    };
    const genRes = await generateImage({
      endpoint: openAiImgEp,
      prompt: 'draw a cute cat sticker',
      aspectRatio: '16:9',
      quality: 'high',
      background: 'transparent',
      logger,
      label: 'img-gen-openai',
    });
    expect(genRes.data.equals(outPng)).toBe(true);
    expect(genRes.mimeType).toBe('image/png');
    expect(genRes.revisedPrompt).toBe('refined cat sticker');
    expect(mock.requests[0]!.url).toBe('/v1/images/generations');
    expect(mock.requests[0]!.body).toMatchObject({
      model: 'gpt-image-2.6',
      prompt: 'draw a cute cat sticker',
      size: '1536x1024',
      quality: 'high',
      background: 'transparent',
      output_format: 'png',
    });

    // 2. OpenAI Images edit (multipart with multiple inputs + quality)
    const editRes = await generateImage({
      endpoint: openAiImgEp,
      prompt: 'combine both characters',
      inputImages: [
        { data: refPngA, mimeType: 'image/png', fileName: 'a.png' },
        { data: refPngB, mimeType: 'image/png', fileName: 'b.png' },
      ],
      quality: 'max',
      logger,
      label: 'img-edit-openai',
    });
    expect(editRes.data.equals(outPng)).toBe(true);
    expect(mock.requests[1]!.url).toBe('/v1/images/edits');
    const editParts = mock.requests[1]!.partsList ?? [];
    const uploadedImages = editParts.filter(p => p.name === 'image[]' || p.name === 'image');
    expect(uploadedImages).toHaveLength(2);
    expect(uploadedImages[0]!.data.equals(refPngA)).toBe(true);
    expect(uploadedImages[1]!.data.equals(refPngB)).toBe(true);
    expect(mock.requests[1]!.parts?.get('quality')?.data.toString('utf8')).toBe('max');

    // 3. Gemini GenerateContent image edit (skips thought draft image, sets imageConfig, classifies safety refusal)
    const geminiImgEp: GeminiGenerateContentEndpoint = {
      apiFormat: 'gemini-generate-content',
      apiBaseUrl: mock.baseUrl,
      apiKey: 'gk-test',
      model: 'gemini-3.1-flash-image-preview',
    };
    const gemRes = await generateImage({
      endpoint: geminiImgEp,
      prompt: 'add sunglasses and make transparent',
      inputImages: [{ data: refPngA, mimeType: 'image/png' }],
      aspectRatio: '1:1',
      imageSize: '2K',
      background: 'transparent',
      logger,
      label: 'img-edit-gemini',
    });
    expect(gemRes.data.equals(outPng)).toBe(true);
    expect(gemRes.text).toBe('Here is your transparent cutout.');
    const gemReqBody = mock.requests[2]!.body as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      generationConfig: { responseModalities: string[]; imageConfig: Record<string, unknown> };
    };
    expect(gemReqBody.generationConfig.responseModalities).toEqual(['TEXT', 'IMAGE']);
    expect(gemReqBody.generationConfig.imageConfig).toEqual({
      aspectRatio: '1:1',
      imageSize: '2K',
      background: 'TRANSPARENT',
    });
    expect(gemReqBody.contents[0]!.parts[0]).toEqual({
      inlineData: { mimeType: 'image/png', data: refPngA.toString('base64') },
    });

    await expect(generateImage({
      endpoint: geminiImgEp,
      prompt: 'blocked prompt',
      logger,
      label: 'img-blocked-gemini',
    })).rejects.toSatisfy(err => isProviderError(err, 'payload_rejected'));
  });
});
