import type { Logger } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { callLlm, getLlmProtocol } from './index';
import { openaiChatProtocol } from './openai-chat';
import { openaiResponsesProtocol } from './openai-responses';
import { postJson } from '../http';
import { resolveForcing } from '../tool-choice';
import type { ForceToolChoiceSupport, NativeEntry, ProviderFormat, ToolSchema } from '../types';

const createNoopLogger = (): Logger => {
  const logger = {
    withError: () => logger,
    withFields: () => logger,
    error: () => {},
    log: () => {},
  };
  return logger as unknown as Logger;
};

const tools: ToolSchema[] = [
  { name: 'send_message', description: 'send a message', parameters: { type: 'object', properties: {} } },
  { name: 'bash', description: 'run shell command', parameters: { type: 'object', properties: {} } },
];

const pngBytes = Buffer.from('png-data');
const jpgBytes = Buffer.from('jpg-data');

const mockProviderResponse = (format: ProviderFormat): Record<string, unknown> => {
  if (format === 'anthropic-messages') {
    return {
      content: [{ type: 'tool_use', id: 't1', name: 'send_message', input: {} }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  if (format === 'openai-chat') {
    return {
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 't1', type: 'function', function: { name: 'send_message', arguments: '{}' } }],
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    };
  }
  return {
    status: 'completed',
    output: [{ type: 'function_call', id: 'fc_1', call_id: 't1', name: 'send_message', arguments: '{}' }],
    usage: { input_tokens: 1, output_tokens: 1 },
  };
};

const captureCall = async (opts: {
  support?: ForceToolChoiceSupport;
  reasoningEffort?: string;
  format?: ProviderFormat;
  extraBody?: Record<string, unknown>;
  forceToolChoice?: 'any' | { name: string };
}) => {
  const format = opts.format ?? 'anthropic-messages';
  let capturedBody: Record<string, unknown> = {};
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    return new Response(JSON.stringify(mockProviderResponse(format)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }));

  const result = await callLlm({
    endpoint: {
      apiBaseUrl: 'http://x',
      apiKey: 'k',
      model: 'm',
      apiFormat: format,
      ...(opts.support ? { forceToolChoiceSupport: opts.support } : {}),
      ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts.extraBody ? { extraBody: opts.extraBody } : {}),
    },
    system: 'sys',
    userParts: [{ kind: 'text', text: 'hi' }],
    tools,
    forceToolChoice: opts.forceToolChoice ?? { name: 'send_message' },
    log: createNoopLogger(),
    label: 't',
  });

  return { body: capturedBody, forceApplied: result.forceApplied };
};

const extractToolNames = (body: Record<string, unknown>): string[] => {
  const wireTools = (body.tools as Record<string, unknown>[] | undefined) ?? [];
  return wireTools.map(t => {
    if (typeof t.name === 'string') return t.name;
    const fn = t.function as { name?: string } | undefined;
    return fn?.name ?? '';
  });
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('callLlm', () => {
  it('places Anthropic 1h cache breakpoint right before the trailing userPart block', async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 2 },
      }), { status: 200 });
    }));

    await callLlm({
      endpoint: {
        apiBaseUrl: 'http://x',
        apiKey: 'k',
        model: 'claude',
        apiFormat: 'anthropic-messages',
      },
      system: 'sys',
      userParts: [
        { kind: 'text', text: 'stable history' },
        { kind: 'text', text: 'late-binding' },
      ],
      log: createNoopLogger(),
      label: 'probe',
    });

    const messages = capturedBody.messages as NativeEntry[];
    expect(messages).toHaveLength(1);
    const content = messages[0]!.content as Record<string, unknown>[];
    expect(content).toEqual([
      { type: 'text', text: 'stable history', cache_control: { type: 'ephemeral', ttl: '1h' } },
      { type: 'text', text: 'late-binding' },
    ]);
  });

  it('forwards prompt_cache_key on OpenAI Responses and Chat Completions unless disablePromptCacheKey is true', async () => {
    for (const format of ['responses', 'openai-chat'] as const) {
      const captured: Record<string, unknown>[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        captured.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify(mockProviderResponse(format)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }));

      await callLlm({
        endpoint: { apiBaseUrl: 'http://x', apiKey: 'k', model: 'gpt-5', apiFormat: format },
        system: 'sys',
        userParts: [{ kind: 'text', text: 'hi' }],
        log: createNoopLogger(),
        label: 't',
        promptCacheKey: 'cahciua:-1001:probe',
      });
      await callLlm({
        endpoint: {
          apiBaseUrl: 'http://x',
          apiKey: 'k',
          model: 'gpt-5',
          apiFormat: format,
          disablePromptCacheKey: true,
        },
        system: 'sys',
        userParts: [{ kind: 'text', text: 'hi' }],
        log: createNoopLogger(),
        label: 't',
        promptCacheKey: 'cahciua:-1001:probe',
      });

      expect(captured[0]!.prompt_cache_key).toBe('cahciua:-1001:probe');
      expect(captured[1]).not.toHaveProperty('prompt_cache_key');
    }
  });
});

describe('forceToolChoiceSupport & reasoning effort', () => {
  it('full (and default) names the tool and keeps every schema', async () => {
    const explicit = await captureCall({ support: 'full' });
    expect(extractToolNames(explicit.body)).toEqual(['send_message', 'bash']);
    expect(explicit.body.tool_choice).toEqual({ type: 'tool', name: 'send_message' });
    expect(explicit.forceApplied).toBe(true);

    const defaulted = await captureCall({});
    expect(defaulted.body.tool_choice).toEqual({ type: 'tool', name: 'send_message' });
    expect(defaulted.forceApplied).toBe(true);
  });

  it('anyToolOnly narrows to one tool for named forcing and keeps all tools for any', async () => {
    const named = await captureCall({ support: 'anyToolOnly' });
    expect(extractToolNames(named.body)).toEqual(['send_message']);
    expect(named.body.tool_choice).toEqual({ type: 'any' });
    expect(named.forceApplied).toBe(true);

    const anyChoice = await captureCall({ support: 'anyToolOnly', forceToolChoice: 'any', format: 'openai-chat' });
    expect(extractToolNames(anyChoice.body)).toEqual(['send_message', 'bash']);
    expect(anyChoice.body.tool_choice).toBe('required');
    expect(anyChoice.forceApplied).toBe(true);
  });

  it('none omits tool_choice while preserving reasoning effort across protocols', async () => {
    const anthropic = await captureCall({ support: 'none', reasoningEffort: 'high', format: 'anthropic-messages' });
    expect(anthropic.body.tool_choice).toBeUndefined();
    expect(anthropic.body.thinking).toEqual({ type: 'adaptive' });
    expect(anthropic.body.output_config).toEqual({ effort: 'high' });
    expect(anthropic.forceApplied).toBe(false);

    const chat = await captureCall({ support: 'none', reasoningEffort: 'low', format: 'openai-chat' });
    expect(chat.body.reasoning_effort).toBe('low');
    expect(chat.body.tool_choice).toBeUndefined();
    expect(chat.forceApplied).toBe(false);

    const responses = await captureCall({ support: 'none', reasoningEffort: 'low', format: 'responses' });
    expect(responses.body.reasoning).toEqual({ effort: 'low' });
    expect(responses.body.tool_choice).toBeUndefined();
    expect(responses.forceApplied).toBe(false);
  });

  it('merges reasoningEffort into extraBody.reasoning on Responses API', async () => {
    const { body } = await captureCall({
      support: 'none',
      format: 'responses',
      reasoningEffort: 'medium',
      extraBody: { reasoning: { summary: 'detailed' } },
    });
    expect(body.reasoning).toEqual({ summary: 'detailed', effort: 'medium' });
  });

  it('rejects non-object extraBody.reasoning when reasoningEffort is set on Responses API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(callLlm({
      endpoint: {
        apiBaseUrl: 'http://x',
        apiKey: 'k',
        model: 'm',
        apiFormat: 'responses',
        reasoningEffort: 'medium',
        extraBody: { reasoning: 'high' },
      },
      system: 'sys',
      userParts: [{ kind: 'text', text: 'hi' }],
      log: createNoopLogger(),
      label: 't',
    })).rejects.toThrow('Responses API extraBody.reasoning must be an object when reasoningEffort is set');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws when forcing without tools or naming an unknown tool under anyToolOnly', () => {
    const endpoint = { apiBaseUrl: 'http://x', apiKey: 'k', model: 'm', apiFormat: 'openai-chat' as const };
    expect(() => resolveForcing(endpoint, 'any', undefined)).toThrow();
    expect(() => resolveForcing(endpoint, 'any', [])).toThrow();
    expect(() => resolveForcing(
      { ...endpoint, forceToolChoiceSupport: 'anyToolOnly' },
      { name: 'missing' },
      tools,
    )).toThrow();
  });
});

describe('openaiResponsesProtocol', () => {
  it('constructs user messages, merges consecutive user entries, builds tool outputs, and strips reasoning', () => {
    const userMsg = openaiResponsesProtocol.makeUserMessage([
      { kind: 'text', text: 'hello' },
      { kind: 'image', data: pngBytes, mimeType: 'image/png', detail: 'low' },
    ]);
    expect(userMsg).toEqual({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'hello' },
        { type: 'input_image', image_url: `data:image/png;base64,${pngBytes.toString('base64')}`, detail: 'low' },
      ],
    });

    const merged = openaiResponsesProtocol.appendUserMessage(
      [openaiResponsesProtocol.makeUserMessage([{ kind: 'text', text: 'first' }])],
      openaiResponsesProtocol.makeUserMessage([{ kind: 'text', text: 'second' }]),
    );
    expect(merged).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'first' },
          { type: 'input_text', text: 'second' },
        ],
      },
    ]);
    expect(() => openaiResponsesProtocol.appendUserMessage(
      [{ type: 'message', role: 'user', content: 'first' }],
      openaiResponsesProtocol.makeUserMessage([{ kind: 'text', text: 'second' }]),
    )).toThrow('Expected user message content to be an array');

    const toolEntries = openaiResponsesProtocol.makeToolResultEntries([
      { callId: 'c1', payload: 'done' },
      { callId: 'c2', payload: [{ kind: 'image', data: jpgBytes, mimeType: 'image/jpeg' }] },
    ]);
    expect(toolEntries).toEqual([
      { type: 'function_call_output', call_id: 'c1', output: 'done' },
      {
        type: 'function_call_output',
        call_id: 'c2',
        output: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${jpgBytes.toString('base64')}` }],
      },
    ]);

    expect(openaiResponsesProtocol.stripReasoning({ type: 'reasoning', id: 'rs_1', summary: [] })).toBeNull();
    const fc: NativeEntry = { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' };
    expect(openaiResponsesProtocol.stripReasoning(fc)).toBe(fc);

    const pending = openaiResponsesProtocol.findPendingToolCalls([
      { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' },
      { type: 'function_call', call_id: 'c2', name: 'web_fetch', arguments: '{"url":"https://a"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ]);
    expect(pending).toEqual([
      { callId: 'c2', name: 'web_fetch', args: '{"url":"https://a"}' },
    ]);

    expect(() => openaiResponsesProtocol.findPendingToolCalls([
      { role: 'user' },
    ])).toThrow('Persisted Responses API entry missing string type');
    expect(() => openaiResponsesProtocol.findPendingToolCalls([
      { type: 'function_call', call_id: 'c1', name: 'bash' },
    ])).toThrow('Responses API function_call entry missing string call_id, name, or arguments');
    expect(() => openaiResponsesProtocol.findPendingToolCalls([
      { type: 'function_call_output', output: 'ok' },
    ])).toThrow('Persisted Responses API function_call_output entry missing string call_id');
  });

  it('preserves assistant output items verbatim, counts entry images, and rejects incomplete responses', async () => {
    let capturedBody: Record<string, unknown> = {};
    const rawOutput = [
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'thinking' }], encrypted_content: 'enc' },
      { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'Hi!' }] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{"cmd":"ls"}' },
      { type: 'web_search_call', id: 'ws_1' },
    ];

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        status: 'completed',
        output: rawOutput,
        usage: { input_tokens: 50, output_tokens: 20, input_tokens_details: { cached_tokens: 15 } },
      }), { status: 200 });
    }));

    const entries: NativeEntry[] = [
      openaiResponsesProtocol.makeUserMessage([{ kind: 'image', data: pngBytes, mimeType: 'image/png', detail: 'low' }]),
      ...openaiResponsesProtocol.makeToolResultEntries([
        { callId: 'c1', payload: [{ kind: 'image', data: jpgBytes, mimeType: 'image/jpeg', detail: 'high' }] },
      ]),
    ];

    expect(openaiResponsesProtocol.countEntryImages(entries)).toBe(2);
    expect(openaiResponsesProtocol.countEntryImages([
      openaiResponsesProtocol.makeUserMessage([{ kind: 'text', text: 'text only' }]),
    ])).toBe(0);

    const res = await openaiResponsesProtocol.call({
      endpoint: {
        apiBaseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-1',
        model: 'gpt-5',
        apiFormat: 'responses',
      },
      entries,
      system: 'instructions here',
      log: createNoopLogger(),
      label: 'resp',
    });

    expect(capturedBody.input).toEqual(entries);

    expect(res.entries).toEqual(rawOutput.slice(0, 3));
    expect(res.text).toBe('Hi!');
    expect(res.toolCalls).toEqual([{ callId: 'call_1', name: 'bash', args: '{"cmd":"ls"}' }]);
    expect(res.usage).toEqual({
      inputTokens: 50,
      outputTokens: 20,
      cacheReadTokens: 15,
      cacheWriteTokens: 0,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [],
    }), { status: 200 })));

    await expect(openaiResponsesProtocol.call({
      endpoint: { apiBaseUrl: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'gpt-5', apiFormat: 'responses' },
      entries: [],
      system: '',
      log: createNoopLogger(),
      label: 'resp',
    })).rejects.toThrow('Responses API returned incomplete: max_output_tokens');
  });
});

describe('openaiChatProtocol', () => {
  it('hoists tool result images into trailing user messages after all role:tool entries', () => {
    const entries = openaiChatProtocol.makeToolResultEntries([
      {
        callId: 'c1',
        payload: [{ kind: 'image', data: pngBytes, mimeType: 'image/png', detail: 'high' }],
      },
      { callId: 'c2', payload: 'plain' },
      {
        callId: 'c3',
        payload: [
          { kind: 'text', text: 'screenshot attached' },
          { kind: 'image', data: jpgBytes, mimeType: 'image/jpeg' },
        ],
      },
    ]);

    expect(entries.map(e => e.role)).toEqual(['tool', 'tool', 'tool', 'user', 'user']);
    expect(entries[0]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: '[Refer to the image below for tool result c1]',
    });
    expect(entries[1]).toEqual({ role: 'tool', tool_call_id: 'c2', content: 'plain' });
    expect(entries[2]).toEqual({ role: 'tool', tool_call_id: 'c3', content: 'screenshot attached' });
    expect(entries[3]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '(Images from tool result c1:)' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBytes.toString('base64')}`, detail: 'high' } },
      ],
    });
    expect(entries[4]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '(Images from tool result c3:)' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpgBytes.toString('base64')}` } },
      ],
    });
  });

  it('merges consecutive user messages and strips all chat reasoning variants cleanly', () => {
    const merged = openaiChatProtocol.appendUserMessage(
      [openaiChatProtocol.makeUserMessage([{ kind: 'text', text: 'first' }])],
      openaiChatProtocol.makeUserMessage([{ kind: 'text', text: 'second' }]),
    );
    expect(merged).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      },
    ]);
    expect(() => openaiChatProtocol.appendUserMessage(
      [{ role: 'user', content: 'first' }],
      openaiChatProtocol.makeUserMessage([{ kind: 'text', text: 'second' }]),
    )).toThrow('Expected user message content to be an array');

    expect(openaiChatProtocol.stripReasoning({
      role: 'assistant',
      content: 'reply',
      reasoning: 'r1',
      reasoning_content: 'r2',
      reasoning_text: 'r3',
      reasoning_details: [{ type: 'r' }],
      reasoning_opaque: 'sig',
      custom: 42,
    })).toEqual({
      role: 'assistant',
      content: 'reply',
      custom: 42,
    });

    expect(openaiChatProtocol.stripReasoning({
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'redacted_thinking', data: 'x' }],
    })).toBeNull();

    expect(openaiChatProtocol.stripReasoning({
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'hmm' }],
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    })).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    });

    expect(openaiChatProtocol.stripReasoning({
      role: 'assistant',
      content: null,
      reasoning_content: 'only thought',
    })).toBeNull();
  });

  it('keeps choice.message verbatim, counts entry images, and reads DeepSeek cache hit usage', async () => {
    let capturedBody: Record<string, unknown> = {};
    const rawMessage = {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Answer' }],
      reasoning_content: 'thought',
      vendor_signature: 'abc',
      tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'ping', arguments: '{"a":1}' } }],
    };

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'tool_calls', message: rawMessage }],
        usage: { prompt_tokens: 120, completion_tokens: 30, prompt_cache_hit_tokens: 80 },
      }), { status: 200 });
    }));

    const entries: NativeEntry[] = [
      openaiChatProtocol.makeUserMessage([{ kind: 'image', data: pngBytes, mimeType: 'image/png', detail: 'high' }]),
      ...openaiChatProtocol.makeToolResultEntries([
        { callId: 'c1', payload: [{ kind: 'image', data: jpgBytes, mimeType: 'image/jpeg' }] },
      ]),
    ];

    expect(openaiChatProtocol.countEntryImages(entries)).toBe(2);

    const res = await openaiChatProtocol.call({
      endpoint: {
        apiBaseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'ds-key',
        model: 'deepseek-reasoner',
        apiFormat: 'openai-chat',
      },
      entries,
      system: 'sys prompt',
      log: createNoopLogger(),
      label: 'chat',
    });

    const sentMessages = capturedBody.messages as NativeEntry[];
    expect(sentMessages[0]).toEqual({ role: 'system', content: 'sys prompt' });
    expect(sentMessages.slice(1)).toEqual(entries);

    expect(res.entries).toEqual([rawMessage]);
    expect(res.text).toBe('Answer');
    expect(res.toolCalls).toEqual([{ callId: 'tc_1', name: 'ping', args: '{"a":1}' }]);
    expect(res.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 80,
      cacheWriteTokens: 0,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 0 },
    }), { status: 200 })));

    await expect(openaiChatProtocol.call({
      endpoint: { apiBaseUrl: 'https://api.deepseek.com/v1', apiKey: 'ds-key', model: 'm', apiFormat: 'openai-chat' },
      entries: [],
      system: '',
      log: createNoopLogger(),
      label: 'chat',
    })).rejects.toThrow('Chat Completions response contained no choices');
  });

  it('finds pending tool_calls and normalizes interleaved per-tool results and hoisted image user messages on the wire', async () => {
    const entries: NativeEntry[] = [
      openaiChatProtocol.makeUserMessage([{ kind: 'text', text: 'check both' }]),
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_image', arguments: '{"id":"1"}' } },
          { id: 'c2', type: 'function', function: { name: 'read_image', arguments: '{"id":"2"}' } },
        ],
      },
      ...openaiChatProtocol.makeToolResultEntries([
        { callId: 'c1', payload: [{ kind: 'image', data: pngBytes, mimeType: 'image/png' }] },
      ]),
    ];

    expect(openaiChatProtocol.findPendingToolCalls(entries)).toEqual([
      { callId: 'c2', name: 'read_image', args: '{"id":"2"}' },
    ]);

    const completed: NativeEntry[] = [
      ...entries,
      ...openaiChatProtocol.makeToolResultEntries([
        { callId: 'c2', payload: [{ kind: 'image', data: jpgBytes, mimeType: 'image/jpeg' }] },
      ]),
      openaiChatProtocol.makeUserMessage([{ kind: 'text', text: 'follow-up' }]),
    ];
    expect(openaiChatProtocol.findPendingToolCalls(completed)).toEqual([]);

    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200 });
    }));

    const snapshot = structuredClone(completed);
    await openaiChatProtocol.call({
      endpoint: { apiBaseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm', apiFormat: 'openai-chat' },
      entries: completed,
      system: 'sys',
      log: createNoopLogger(),
      label: 'chat',
    });

    expect(completed).toEqual(snapshot);
    const sent = capturedBody.messages as NativeEntry[];
    expect(sent.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'user']);
    expect(sent[3]!.tool_call_id).toBe('c1');
    expect(sent[4]!.tool_call_id).toBe('c2');
    const coalescedUser = sent[5]!.content as Record<string, unknown>[];
    expect(coalescedUser).toHaveLength(5);
    expect(coalescedUser[0]).toEqual({ type: 'text', text: '(Images from tool result c1:)' });
    expect(coalescedUser[2]).toEqual({ type: 'text', text: '(Images from tool result c2:)' });
    expect(coalescedUser[4]).toEqual({ type: 'text', text: 'follow-up' });

    // Legitimate assistant entries with tool_calls: null pass, while corrupted entries throw loudly.
    expect(openaiChatProtocol.findPendingToolCalls([
      { role: 'assistant', content: 'ok', tool_calls: null },
    ])).toEqual([]);
    expect(() => openaiChatProtocol.findPendingToolCalls([
      { role: 'unknown', content: 'x' },
    ])).toThrow('Unexpected Chat Completions persisted entry role');
    expect(() => openaiChatProtocol.findPendingToolCalls([
      { role: 'assistant', content: null, tool_calls: 'corrupted' },
    ])).toThrow('Persisted Chat Completions assistant tool_calls must be an array');
    expect(() => openaiChatProtocol.findPendingToolCalls([
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'bash' } }] },
    ])).toThrow('Invalid Chat Completions tool_calls item');
    expect(() => openaiChatProtocol.findPendingToolCalls([
      { role: 'tool', content: 'ok' },
    ])).toThrow('Persisted Chat Completions tool entry missing string tool_call_id');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(openaiChatProtocol.call({
      endpoint: { apiBaseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm', apiFormat: 'openai-chat' },
      entries: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_image', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        { role: 'user', content: 'corrupted-string' },
        openaiChatProtocol.makeUserMessage([{ kind: 'text', text: 'next' }]),
      ],
      system: 'sys',
      log: createNoopLogger(),
      label: 'chat',
    })).rejects.toThrow('Expected user message content to be an array');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('postJson HTTP transport', () => {
  it('propagates non-OK status errors with apiName and body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad request', { status: 400 })));

    await expect(postJson({
      url: 'http://x/messages',
      headers: {},
      body: {},
      apiName: 'Messages API',
    })).rejects.toThrow('Messages API 400: bad request');
  });

  it('forwards pre-aborted and mid-flight caller AbortSignal and supports timeoutSec', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('caller cancelled'));

    let receivedSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      receivedSignal = init.signal ?? undefined;
      if (receivedSignal?.aborted) throw receivedSignal.reason;
      return new Response('{}', { status: 200 });
    }));

    await expect(postJson({
      url: 'http://x/responses',
      headers: {},
      body: {},
      signal: preAborted.signal,
      apiName: 'Responses API',
    })).rejects.toThrow('caller cancelled');
    expect(receivedSignal?.aborted).toBe(true);

    const midFlight = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })));
    const inflight = postJson({
      url: 'http://x/responses',
      headers: {},
      body: {},
      signal: midFlight.signal,
      apiName: 'Responses API',
    });
    midFlight.abort(new Error('aborted mid-flight'));
    await expect(inflight).rejects.toThrow('aborted mid-flight');

    vi.useFakeTimers();
    const pending = postJson({
      url: 'http://x/chat/completions',
      headers: {},
      body: {},
      timeoutSec: 5,
      apiName: 'Chat Completions API',
    });
    const assertion = expect(pending).rejects.toThrow('Chat Completions API request timed out after 5s');
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
  });
});

describe('extractTranscript across all protocols', () => {
  it('extracts text, decoded images, and tool calls/results while stripping reasoning and folding hoisted chat images', () => {
    const imgBytes = Buffer.from('fake-webp-bytes');
    const imgB64 = imgBytes.toString('base64');

    const anthropic = getLlmProtocol('anthropic-messages');
    expect(anthropic.extractTranscript([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret' },
          { type: 'text', text: 'checking logs' },
          { type: 'tool_use', id: 'tu_1', name: 'read_image', input: { file_id: '1:0' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content: [
              { type: 'text', text: 'ok' },
              { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: imgB64 } },
            ],
          },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'redacted_thinking', data: 'opaque' }],
      },
    ])).toEqual([
      { kind: 'message', role: 'assistant', parts: [{ kind: 'text', text: 'checking logs' }] },
      { kind: 'tool_call', callId: 'tu_1', name: 'read_image', args: '{"file_id":"1:0"}' },
      {
        kind: 'tool_result',
        callId: 'tu_1',
        parts: [
          { kind: 'text', text: 'ok' },
          { kind: 'image', mimeType: 'image/webp', data: imgBytes },
        ],
      },
    ]);

    const chat = getLlmProtocol('openai-chat');
    const chatToolEntries = chat.makeToolResultEntries([
      { callId: 'tc_1', payload: [{ kind: 'image', mimeType: 'image/webp', data: imgBytes, detail: 'high' }] },
    ]);
    const coalescedChatEntries = chat.appendUserMessage([
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_image', arguments: '{"file_id":"1:0"}' } }],
      },
      ...chatToolEntries,
    ], chat.makeUserMessage([{ kind: 'text', text: 'follow-up user turn' }]));
    expect(chat.extractTranscript(coalescedChatEntries)).toEqual([
      { kind: 'tool_call', callId: 'tc_1', name: 'read_image', args: '{"file_id":"1:0"}' },
      {
        kind: 'tool_result',
        callId: 'tc_1',
        parts: [{ kind: 'image', mimeType: 'image/webp', data: imgBytes, detail: 'high' }],
      },
      { kind: 'message', role: 'user', parts: [{ kind: 'text', text: 'follow-up user turn' }] },
    ]);

    const responses = getLlmProtocol('responses');
    expect(responses.extractTranscript([
      { type: 'reasoning', summary: [] },
      { type: 'function_call', call_id: 'fc_1', name: 'read_image', arguments: '{"file_id":"1:0"}' },
      {
        type: 'function_call_output',
        call_id: 'fc_1',
        output: [
          { type: 'input_text', text: 'caption' },
          { type: 'input_image', image_url: `data:image/webp;base64,${imgB64}`, detail: 'low' },
        ],
      },
    ])).toEqual([
      { kind: 'tool_call', callId: 'fc_1', name: 'read_image', args: '{"file_id":"1:0"}' },
      {
        kind: 'tool_result',
        callId: 'fc_1',
        parts: [
          { kind: 'text', text: 'caption' },
          { kind: 'image', mimeType: 'image/webp', data: imgBytes, detail: 'low' },
        ],
      },
    ]);

    expect(() => anthropic.extractTranscript([{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1' }] }])).toThrow();
    expect(() => anthropic.extractTranscript([{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://x.test/a.png' } }] }])).toThrow();
    expect(() => chat.extractTranscript([{ role: 'tool', content: 'ok' }])).toThrow();
    expect(() => chat.extractTranscript([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] }])).toThrow();
    expect(() => responses.extractTranscript([{ type: 'function_call_output', output: 'ok' }])).toThrow();
    expect(() => responses.extractTranscript([{ role: 'user', content: [] }])).toThrow();
  });
});
