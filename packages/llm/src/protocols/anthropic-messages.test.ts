import type { Logger } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { anthropicMessagesProtocol, applyAnthropicCachePointsForTesting } from './anthropic-messages';
import type { InputPart, NativeEntry, ToolResult } from '../types';

const CACHE_1H = { type: 'ephemeral', ttl: '1h' };

const createNoopLogger = (): Logger => {
  const logger = {
    withError: () => logger,
    withFields: () => logger,
    error: () => {},
    log: () => {},
  };
  return logger as unknown as Logger;
};

const pngBytes = Buffer.from('fake-png');
const jpgBytes = Buffer.from('fake-jpg');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('applyAnthropicCachePointsForTesting', () => {
  it('wraps system into a text block with 1h cache_control', () => {
    const { system } = applyAnthropicCachePointsForTesting('You are helpful.', []);
    expect(system).toEqual([{ type: 'text', text: 'You are helpful.', cache_control: CACHE_1H }]);
  });

  it('omits system when input is undefined', () => {
    const { system } = applyAnthropicCachePointsForTesting(undefined, []);
    expect(system).toBeUndefined();
  });

  it('tags last block of second-to-last message and leaves last message untouched', () => {
    const messages: NativeEntry[] = [
      { role: 'user', content: [{ type: 'text', text: 'history' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply A' }, { type: 'text', text: 'reply B' }] },
      { role: 'user', content: [{ type: 'text', text: 'late-binding (volatile)' }] },
    ];
    const { messages: out } = applyAnthropicCachePointsForTesting('sys', messages);
    const second = out[1]!.content as Record<string, unknown>[];
    expect(second[0]).toEqual({ type: 'text', text: 'reply A' });
    expect(second[1]).toEqual({ type: 'text', text: 'reply B', cache_control: CACHE_1H });
    const last = out[2]!.content as Record<string, unknown>[];
    expect(last[0]).toEqual({ type: 'text', text: 'late-binding (volatile)' });
    expect(last[0]).not.toHaveProperty('cache_control');
  });

  it('does not mutate caller input', () => {
    const targetBlock = { type: 'text', text: 'block' };
    const messages: NativeEntry[] = [
      { role: 'user', content: [targetBlock] },
      { role: 'assistant', content: [{ type: 'text', text: 'last' }] },
    ];
    applyAnthropicCachePointsForTesting('sys', messages);
    expect(targetBlock).toEqual({ type: 'text', text: 'block' });
    expect(messages[0]!.content).toEqual([{ type: 'text', text: 'block' }]);
  });

  it('skips message tagging when only one message with a single block is present', () => {
    const messages: NativeEntry[] = [
      { role: 'user', content: [{ type: 'text', text: 'lonely' }] },
    ];
    const { messages: out } = applyAnthropicCachePointsForTesting('sys', messages);
    const block = (out[0]!.content as Record<string, unknown>[])[0]!;
    expect(block).not.toHaveProperty('cache_control');
  });

  it('tags the second-to-last content block on a single multi-block user message', () => {
    const messages: NativeEntry[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<message id="1">hi</message>' },
          { type: 'text', text: '<message id="2">hello</message>' },
          { type: 'text', text: 'Current time: volatile late-binding' },
        ],
      },
    ];
    const { messages: out } = applyAnthropicCachePointsForTesting('sys', messages);
    const blocks = out[0]!.content as Record<string, unknown>[];
    expect(blocks[0]).not.toHaveProperty('cache_control');
    expect(blocks[1]).toEqual({ type: 'text', text: '<message id="2">hello</message>', cache_control: CACHE_1H });
    expect(blocks[2]).not.toHaveProperty('cache_control');
  });

  it('skips message tagging when target message has empty content array or string content', () => {
    const emptyRes = applyAnthropicCachePointsForTesting('sys', [
      { role: 'user', content: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'last' }] },
    ]);
    expect(emptyRes.messages[0]!.content).toEqual([]);

    const strRes = applyAnthropicCachePointsForTesting('sys', [
      { role: 'user', content: 'plain string' },
      { role: 'assistant', content: [{ type: 'text', text: 'last' }] },
    ]);
    expect(strRes.messages[0]!.content).toBe('plain string');
  });

  it('tags the last non-thinking block when the target message is an assistant message', () => {
    const messages: NativeEntry[] = [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 's1' },
          { type: 'text', text: 'answer' },
          { type: 'redacted_thinking', data: 'opaque' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ];
    const { messages: out } = applyAnthropicCachePointsForTesting('sys', messages);
    const blocks = out[1]!.content as Record<string, unknown>[];
    expect(blocks[0]).not.toHaveProperty('cache_control');
    expect(blocks[1]).toEqual({ type: 'text', text: 'answer', cache_control: CACHE_1H });
    expect(blocks[2]).not.toHaveProperty('cache_control');
  });

  it('walks backward to the nearest prior cacheable message when the second-to-last assistant message has only thinking blocks', () => {
    const messages: NativeEntry[] = [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'only thought', signature: 's1' },
          { type: 'redacted_thinking', data: 'opaque' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ];
    const { messages: out } = applyAnthropicCachePointsForTesting('sys', messages);
    const priorBlocks = out[0]!.content as Record<string, unknown>[];
    expect(priorBlocks[0]).toEqual({ type: 'text', text: 'q', cache_control: CACHE_1H });
    const thinkingBlocks = out[1]!.content as Record<string, unknown>[];
    expect(thinkingBlocks[0]).not.toHaveProperty('cache_control');
    expect(thinkingBlocks[1]).not.toHaveProperty('cache_control');

    const noPrior = applyAnthropicCachePointsForTesting('sys', [
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'only', signature: 's1' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ]);
    expect((noPrior.messages[0]!.content as Record<string, unknown>[])[0]).not.toHaveProperty('cache_control');
    expect((noPrior.messages[1]!.content as Record<string, unknown>[])[0]).not.toHaveProperty('cache_control');
  });
});

describe('anthropicMessagesProtocol', () => {
  it('builds user messages with text and base64 images', () => {
    const parts: InputPart[] = [
      { kind: 'text', text: 'look at this' },
      { kind: 'image', data: pngBytes, mimeType: 'image/png', detail: 'high' },
    ];
    expect(anthropicMessagesProtocol.makeUserMessage(parts)).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'look at this' },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: pngBytes.toString('base64'),
          },
        },
      ],
    });
  });

  it('groups tool results into one user message and returns empty array for no results', () => {
    expect(anthropicMessagesProtocol.makeToolResultEntries([])).toEqual([]);

    const results: ToolResult[] = [
      { callId: 'tu_1', payload: 'plain output' },
      {
        callId: 'tu_2',
        payload: [
          { kind: 'text', text: 'caption' },
          { kind: 'image', data: jpgBytes, mimeType: 'image/jpeg' },
        ],
      },
    ];
    expect(anthropicMessagesProtocol.makeToolResultEntries(results)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'plain output' },
          {
            type: 'tool_result',
            tool_use_id: 'tu_2',
            content: [
              { type: 'text', text: 'caption' },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/jpeg',
                  data: jpgBytes.toString('base64'),
                },
              },
            ],
          },
        ],
      },
    ]);
  });

  it('merges consecutive user messages without mutating while keeping non-tool content separate after tool_result', () => {
    const first = anthropicMessagesProtocol.makeUserMessage([{ kind: 'text', text: 'a' }]);
    const second = anthropicMessagesProtocol.makeUserMessage([{ kind: 'text', text: 'b' }]);
    const merged = anthropicMessagesProtocol.appendUserMessage([first], second);
    expect(merged).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      },
    ]);
    expect(first.content).toEqual([{ type: 'text', text: 'a' }]);

    const toolResults = anthropicMessagesProtocol.makeToolResultEntries([
      { callId: 'tu_1', payload: 'ok' },
    ]);
    const afterTool = anthropicMessagesProtocol.appendUserMessage(toolResults, second);
    expect(afterTool).toEqual([
      ...toolResults,
      second,
    ]);

    expect(() => anthropicMessagesProtocol.appendUserMessage(
      [{ role: 'user', content: 'a' }],
      second,
    )).toThrow('Expected user message content to be an array');
  });

  it('finds unresolved tool_use calls and coalesces adjacent per-tool user entries on the wire', async () => {
    const entries: NativeEntry[] = [
      anthropicMessagesProtocol.makeUserMessage([{ kind: 'text', text: 'go' }]),
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 'tu_2', name: 'web_fetch', input: { url: 'https://example.com' } },
        ],
      },
      ...anthropicMessagesProtocol.makeToolResultEntries([{ callId: 'tu_1', payload: 'ok' }]),
    ];

    expect(anthropicMessagesProtocol.findPendingToolCalls(entries)).toEqual([
      { callId: 'tu_2', name: 'web_fetch', args: '{"url":"https://example.com"}' },
    ]);

    const completed: NativeEntry[] = [
      ...entries,
      ...anthropicMessagesProtocol.makeToolResultEntries([{ callId: 'tu_2', payload: '{"error":"interrupted"}' }]),
      anthropicMessagesProtocol.makeUserMessage([{ kind: 'text', text: 'follow-up' }]),
    ];
    expect(anthropicMessagesProtocol.findPendingToolCalls(completed)).toEqual([]);

    let capturedBody: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: 'resumed' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }), { status: 200 });
    }));

    const snapshot = structuredClone(completed);
    await anthropicMessagesProtocol.call({
      endpoint: {
        apiBaseUrl: 'https://api.example.com',
        apiKey: 'secret',
        model: 'claude-test',
        apiFormat: 'anthropic-messages',
      },
      entries: completed,
      system: 'sys',
      log: createNoopLogger(),
      label: 'test',
    });

    expect(completed).toEqual(snapshot);
    const messages = capturedBody?.messages as NativeEntry[];
    expect(messages).toHaveLength(4);
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'user']);
    expect(messages[2]!.content).toMatchObject([
      { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'tu_2', content: '{"error":"interrupted"}' },
    ]);
    expect(messages[3]!.content).toEqual([
      { type: 'text', text: 'follow-up' },
    ]);
  });

  it('strips thinking and redacted_thinking blocks from assistant entries', () => {
    const userMsg: NativeEntry = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
    expect(anthropicMessagesProtocol.stripReasoning(userMsg)).toBe(userMsg);

    const mixed: NativeEntry = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'thought', signature: 'sig' },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'text', text: 'hello' },
      ],
    };
    expect(anthropicMessagesProtocol.stripReasoning(mixed)).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'hello' }],
    });

    const thinkingOnly: NativeEntry = {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'thought' }],
    };
    expect(anthropicMessagesProtocol.stripReasoning(thinkingOnly)).toBeNull();
  });

  it('counts native image blocks across user messages and nested tool_result blocks', () => {
    const entries: NativeEntry[] = [
      anthropicMessagesProtocol.makeUserMessage([
        { kind: 'text', text: 'first' },
        { kind: 'image', data: pngBytes, mimeType: 'image/png' },
      ]),
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'snap', input: {} }] },
      ...anthropicMessagesProtocol.makeToolResultEntries([
        { callId: 't1', payload: [{ kind: 'image', data: jpgBytes, mimeType: 'image/jpeg' }] },
      ]),
      anthropicMessagesProtocol.makeUserMessage([
        { kind: 'text', text: 'latest' },
        { kind: 'image', data: pngBytes, mimeType: 'image/png' },
      ]),
    ];

    expect(anthropicMessagesProtocol.countEntryImages(entries)).toBe(3);
  });

  it('sends Anthropic headers/body and preserves raw assistant content verbatim', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const rawContent = [
      { type: 'thinking', thinking: 'plan', signature: 'sig_xyz', custom_tag: 1 },
      { type: 'text', text: 'Hello ' },
      { type: 'text', text: 'world' },
      { type: 'tool_use', id: 'tu_9', name: 'ping', input: { host: '1.1.1.1' }, vendor_ext: true },
    ];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      capturedUrl = url;
      capturedHeaders = init.headers as Record<string, string>;
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        content: rawContent,
        usage: {
          input_tokens: 100,
          output_tokens: 40,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 200,
        },
      }), { status: 200 });
    }));

    const result = await anthropicMessagesProtocol.call({
      endpoint: {
        apiBaseUrl: 'https://api.anthropic.com/v1/',
        apiKey: 'ak-123',
        model: 'claude-opus',
        apiFormat: 'anthropic-messages',
        anthropicBetas: ['beta-a', 'beta-b'],
        reasoningEffort: 'high',
      },
      entries: [anthropicMessagesProtocol.makeUserMessage([{ kind: 'text', text: 'hi' }])],
      system: 'be helpful',
      tools: [{ name: 'ping', description: 'ping host', parameters: { type: 'object', properties: {} } }],
      log: createNoopLogger(),
      label: 'primary',
    });

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    expect(capturedHeaders['x-api-key']).toBe('ak-123');
    expect(capturedHeaders['anthropic-version']).toBe('2023-06-01');
    expect(capturedHeaders['anthropic-beta']).toBe('beta-a,beta-b');
    expect(capturedBody.thinking).toEqual({ type: 'adaptive' });
    expect(capturedBody.output_config).toEqual({ effort: 'high' });

    expect(result.entries).toEqual([{ role: 'assistant', content: rawContent }]);
    expect(result.text).toBe('Hello world');
    expect(result.toolCalls).toEqual([{ callId: 'tu_9', name: 'ping', args: '{"host":"1.1.1.1"}' }]);
    expect(result.usage).toEqual({
      inputTokens: 800,
      outputTokens: 40,
      cacheReadTokens: 500,
      cacheWriteTokens: 200,
    });
    expect(result.forceApplied).toBe(false);
  });

  it('rejects malformed text and tool_use response blocks', async () => {
    const endpoint = {
      apiBaseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'ak-123',
      model: 'claude-opus',
      apiFormat: 'anthropic-messages' as const,
    };
    const callWithContent = (content: Record<string, unknown>[]) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        content,
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200 })));
      return anthropicMessagesProtocol.call({
        endpoint,
        entries: [anthropicMessagesProtocol.makeUserMessage([{ kind: 'text', text: 'hi' }])],
        system: 'sys',
        log: createNoopLogger(),
        label: 'test',
      });
    };

    await expect(callWithContent([{ type: 'text', text: 42 }]))
      .rejects.toThrow('Messages API text block missing string text');
    await expect(callWithContent([{ type: 'tool_use', name: 'ping', input: {} }]))
      .rejects.toThrow('Messages API tool_use block missing string id or name');
    await expect(callWithContent([{ type: 'tool_use', id: 'tu_1', input: {} }]))
      .rejects.toThrow('Messages API tool_use block missing string id or name');
  });

  it('rejects corrupted persisted entries in findPendingToolCalls and adjacent user coalescing', async () => {
    expect(() => anthropicMessagesProtocol.findPendingToolCalls([
      { role: 'system', content: [] },
    ])).toThrow('Unexpected Anthropic persisted entry role');
    expect(() => anthropicMessagesProtocol.findPendingToolCalls([
      { role: 'assistant', content: 'not-an-array' },
    ])).toThrow('Expected Anthropic assistant message content to be an array');
    expect(() => anthropicMessagesProtocol.findPendingToolCalls([
      { role: 'user', content: 'not-an-array' },
    ])).toThrow('Expected user message content to be an array');
    expect(() => anthropicMessagesProtocol.findPendingToolCalls([
      { role: 'assistant', content: ['bad-block'] },
    ])).toThrow('Expected Anthropic content block to be an object');
    expect(() => anthropicMessagesProtocol.findPendingToolCalls([
      { role: 'assistant', content: [{ type: 'tool_use', name: 'bash', input: {} }] },
    ])).toThrow('Persisted Anthropic tool_use block missing string id or name');
    expect(() => anthropicMessagesProtocol.findPendingToolCalls([
      { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
    ])).toThrow('Persisted Anthropic tool_result block missing string tool_use_id');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(anthropicMessagesProtocol.call({
      endpoint: {
        apiBaseUrl: 'https://api.example.com',
        apiKey: 'secret',
        model: 'claude-test',
        apiFormat: 'anthropic-messages',
      },
      entries: [
        { role: 'user', content: 'corrupted-string' },
        anthropicMessagesProtocol.makeUserMessage([{ kind: 'text', text: 'next' }]),
      ],
      system: 'sys',
      log: createNoopLogger(),
      label: 'test',
    })).rejects.toThrow('Expected user message content to be an array');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
