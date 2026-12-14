import type { InputPart, ToolCall } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBashTool } from './bash';
import { createTool, toToolSchema } from './create-tool';
import { createDecideTool, extractDecideResult } from './decide';
import { createDownloadFileTool } from './download-file';
import { executeToolCall } from './execution';
import { createManageTaskTool } from './manage-task';
import { createReadImageTool } from './read-image';
import { createSendMessageTool } from './send-message';
import { createWebFetchTool, createWebSearchTool } from './web';
import type { KillTaskResult, ReadTaskOutputResult, TaskSummaryItem } from '../background-task';
import type { RuntimeConfig } from '../config/config';
import { createWorkspaceFileReader } from '../runtime-file';

const createTinyPng = async (): Promise<Buffer> => {
  const { default: sharp } = await import('sharp');
  return await sharp({
    create: {
      width: 1,
      height: 1,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  }).png().toBuffer();
};

const createStubLogger = (): Logger => {
  const stub = {
    withFields: () => stub,
    withError: () => stub,
    error: () => {},
    log: () => {},
  };
  return stub as unknown as Logger;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createTool and toToolSchema', () => {
  it('generates clean JSON Schema without $schema and validates inputs with Valibot', () => {
    const tool = createTool({
      name: 'sample',
      description: 'Sample tool.',
      schema: v.object({
        query: v.pipe(v.string(), v.minLength(1), v.description('Search text')),
        count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.description('Limit'))),
      }),
      execute: ({ query, count }) => ({
        content: `${query}:${count ?? 0}`,
        requiresFollowUp: false,
      }),
    });

    expect(tool.parameters).not.toHaveProperty('$schema');
    expect(tool.parameters).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, description: 'Search text' },
        count: { type: 'integer', minimum: 1, description: 'Limit' },
      },
      required: ['query'],
    });
    expect(toToolSchema(tool)).toEqual({
      name: 'sample',
      description: 'Sample tool.',
      parameters: tool.parameters,
    });

    expect(tool.validate({ query: 'hello', count: 3 })).toEqual({
      valid: true,
      value: { query: 'hello', count: 3 },
    });

    const invalid = tool.validate({ query: '', count: 1.5 });
    expect(invalid.valid).toBe(false);
    if (!invalid.valid) {
      expect(invalid.errors.some(err => err.startsWith('query:'))).toBe(true);
      expect(invalid.errors.some(err => err.startsWith('count:'))).toBe(true);
    }
  });
});

describe('createReadImageTool', () => {
  it('returns native WebP buffer InputPart via attachment file_id', async () => {
    const tinyPng = await createTinyPng();
    const downloadAttachment = vi.fn(async () => tinyPng);
    const readFile = vi.fn(async () => tinyPng);
    const tool = createReadImageTool({ downloadAttachment, readFile });

    expect(tool.description).toContain('filesystem');
    expect((tool.parameters.properties as Record<string, unknown>).path).toMatchObject({ type: 'string' });

    const result = await tool.execute({ file_id: '1:0' });
    expect(downloadAttachment).toHaveBeenCalledWith('1:0');
    expect(result.requiresFollowUp).toBe(true);
    const parts = result.content as InputPart[];
    expect(parts).toHaveLength(1);
    const imagePart = parts[0]!;
    expect(imagePart.kind).toBe('image');
    if (imagePart.kind === 'image') {
      expect(Buffer.isBuffer(imagePart.data)).toBe(true);
      expect(imagePart.data.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(imagePart.data.subarray(8, 12).toString('ascii')).toBe('WEBP');
      expect(imagePart.mimeType).toBe('image/webp');
      expect(imagePart.detail).toBe('low');
    }
  });

  it('rejects when both file_id and path are provided', async () => {
    const tool = createReadImageTool({
      downloadAttachment: async () => await createTinyPng(),
      readFile: async () => await createTinyPng(),
    });

    const result = await tool.execute({ file_id: '1:0', path: '/tmp/test.png' });
    expect(result).toEqual({
      content: JSON.stringify({ error: 'Provide exactly one of file_id or path.' }),
      requiresFollowUp: true,
    });
  });

  it('returns native WebP buffer InputPart when reading from filesystem path', async () => {
    const tinyPng = await createTinyPng();
    const readFile = vi.fn(async () => tinyPng);
    const tool = createReadImageTool({
      downloadAttachment: async () => { throw new Error('should not be called'); },
      readFile,
    });

    const result = await tool.execute({ path: '/tmp/test.png', detail: 'high' });
    expect(readFile).toHaveBeenCalledWith('/tmp/test.png');
    expect(result.requiresFollowUp).toBe(true);
    const parts = result.content as InputPart[];
    expect(parts).toHaveLength(1);
    const imagePart = parts[0]!;
    expect(imagePart.kind).toBe('image');
    if (imagePart.kind === 'image') {
      expect(Buffer.isBuffer(imagePart.data)).toBe(true);
      expect(imagePart.mimeType).toBe('image/webp');
      expect(imagePart.detail).toBe('high');
    }
  });
});

describe('createSendMessageTool', () => {
  it('uses still_working as the follow-up contract and normalizes attachment file_name', async () => {
    const sendMessage = vi.fn(async () => ({ messageId: '42' }));
    const tool = createSendMessageTool({
      sendMessage,
      sendSticker: async () => ({ messageId: '43' }),
      messageExists: () => true,
      loadMessageAttachments: () => undefined,
    });
    const properties = tool.parameters.properties as Record<string, unknown>;

    expect(properties).toHaveProperty('still_working');
    expect(properties).toHaveProperty('sticker_file_id');
    expect(properties).not.toHaveProperty('await_response');
    expect(tool.parameters.required).toEqual([]);

    await expect(tool.execute({
      text: 'working',
      still_working: true,
      attachments: [{ type: 'document', path: 'out.txt', file_name: 'report.txt' }],
    })).resolves.toMatchObject({ requiresFollowUp: true });
    expect(sendMessage).toHaveBeenCalledWith('working', undefined, [{ type: 'document', path: 'out.txt', fileName: 'report.txt' }]);

    await expect(tool.execute({
      attachments: [{ type: 'photo', path: 'pic.png' }],
    })).resolves.toMatchObject({ requiresFollowUp: false });
    expect(sendMessage).toHaveBeenCalledWith('', undefined, [{ type: 'photo', path: 'pic.png' }]);

    await expect(tool.execute({ text: 'done' }))
      .resolves.toMatchObject({ requiresFollowUp: false });
  });

  it('sends in-context stickers and animations (with optional animation captions) via sticker_file_id and rejects invalid combinations or file IDs', async () => {
    const stickerAtt = {
      type: 'sticker' as const,
      documentId: '701',
      stickerSetName: 'Cute Cats',
      stickerSetShortName: 'CuteCatsPack',
      mimeType: 'image/webp',
    };
    const animAtt = {
      type: 'animation' as const,
      documentId: '801',
      mimeType: 'video/mp4',
    };
    const photoAtt = {
      type: 'photo' as const,
      width: 640,
      height: 480,
    };
    const sendMessage = vi.fn(async () => ({ messageId: '42' }));
    const sendSticker = vi.fn(async () => ({ messageId: '88' }));
    const loadMessageAttachments = vi.fn((id: string) => {
      if (id === '100') return [stickerAtt];
      if (id === '101') return [animAtt];
      if (id === '102') return [photoAtt];
      return undefined;
    });
    const tool = createSendMessageTool({
      sendMessage,
      sendSticker,
      messageExists: id => id === '10',
      loadMessageAttachments,
    });

    await expect(tool.execute({
      sticker_file_id: '100:0',
      reply_to: '10',
      still_working: true,
    })).resolves.toEqual({
      content: JSON.stringify({ ok: true, message_id: '88' }),
      requiresFollowUp: true,
    });
    expect(sendSticker).toHaveBeenLastCalledWith({
      sourceMessageId: '100',
      attachment: stickerAtt,
    }, '10', undefined);

    await expect(tool.execute({
      text: '',
      sticker_file_id: '101:0',
    })).resolves.toEqual({
      content: JSON.stringify({ ok: true, message_id: '88' }),
      requiresFollowUp: false,
    });
    expect(sendSticker).toHaveBeenLastCalledWith({
      sourceMessageId: '101',
      attachment: animAtt,
    }, undefined, undefined);

    await expect(tool.execute({
      text: '**look at this**',
      sticker_file_id: '101:0',
      reply_to: '10',
    })).resolves.toEqual({
      content: JSON.stringify({ ok: true, message_id: '88' }),
      requiresFollowUp: false,
    });
    expect(sendSticker).toHaveBeenLastCalledWith({
      sourceMessageId: '101',
      attachment: animAtt,
    }, '10', '**look at this**');

    const stickerWithCaption = await tool.execute({ sticker_file_id: '100:0', text: 'caption not allowed' });
    expect(stickerWithCaption.requiresFollowUp).toBe(true);
    const stickerCaptionError = (JSON.parse(stickerWithCaption.content as string) as { error: string }).error;
    expect(stickerCaptionError).toContain('stickers do not support captions');
    expect(stickerCaptionError).not.toContain('Telegram');

    loadMessageAttachments.mockClear();
    for (const invalidFileId of [
      '100:lp:0',
      '100:00',
      '100:01',
      ' 100:0',
      '100:0 ',
      'user-avatar:1:2',
      '100:999999999999999999999',
      '   ',
    ]) {
      const res = await tool.execute({ sticker_file_id: invalidFileId });
      expect(res.requiresFollowUp).toBe(true);
      expect(JSON.parse(res.content as string)).toEqual({ error: expect.stringContaining('Invalid sticker_file_id') });
    }
    expect(loadMessageAttachments).not.toHaveBeenCalled();

    for (const badInput of [
      { sticker_file_id: '100:0', attachments: [{ type: 'photo', path: 'x.png' }] },
      { sticker_file_id: '999:0' },
      { sticker_file_id: '102:0' },
      { text: '   ', attachments: [] },
    ]) {
      const res = await tool.execute(badInput);
      expect(res.requiresFollowUp).toBe(true);
      expect(JSON.parse(res.content as string)).toEqual({ error: expect.any(String) });
    }
    expect(sendSticker).toHaveBeenCalledTimes(3);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('createBashTool', () => {
  it('formats completed command output and passes defaultWaitMs + default timeout', async () => {
    const runCommand = vi.fn(async () => ({
      status: 'completed' as const,
      exitCode: 0,
      output: 'hello\n',
      truncated: false,
      totalLines: 1,
      totalBytes: 6,
    }));
    const tool = createBashTool({ runCommand, defaultWaitMs: 5000 });

    const result = await tool.execute({ command: 'echo hello' });
    expect(runCommand).toHaveBeenCalledWith({
      command: 'echo hello',
      waitMs: 5000,
      timeoutMs: 120_000,
    });
    expect(result.requiresFollowUp).toBe(true);
    expect(JSON.parse(result.content as string)).toEqual({
      status: 'completed',
      exit_code: 0,
      output: 'hello\n',
      truncated: false,
      total_lines: 1,
      total_bytes: 6,
    });
  });

  it('formats backgrounded running task output with explicit wait_ms, timeout_seconds, and intention', async () => {
    const runCommand = vi.fn(async () => ({
      status: 'running' as const,
      taskId: 7,
      output: 'starting...',
      truncated: false,
      totalLines: 1,
      totalBytes: 11,
    }));
    const tool = createBashTool({ runCommand, defaultWaitMs: 5000 });

    const result = await tool.execute({
      command: 'pnpm test',
      wait_ms: 0,
      timeout_seconds: 300,
      intention: 'run tests',
    });
    expect(runCommand).toHaveBeenCalledWith({
      command: 'pnpm test',
      waitMs: 0,
      timeoutMs: 300_000,
      intention: 'run tests',
    });
    expect(JSON.parse(result.content as string)).toEqual({
      status: 'running',
      task_id: 7,
      partial_output: 'starting...',
      output_truncated: false,
      total_lines: 1,
      total_bytes: 11,
      message: expect.any(String),
    });
  });
});

describe('createManageTaskTool', () => {
  it('handles list, output, kill, and error envelopes with snake_case JSON', async () => {
    const listTasks = vi.fn((): TaskSummaryItem[] => [
      {
        id: 2,
        status: 'completed',
        command: 'echo ok',
        intention: 'check output',
        startedMs: 500,
        completedMs: 900,
        timeoutMs: 30_000,
        lines: 1,
        bytes: 3,
        exitCode: 0,
      },
      {
        id: 3,
        status: 'running',
        command: 'sleep 30',
        startedMs: 1000,
        timeoutMs: 60_000,
        lines: 0,
        bytes: 0,
      },
    ]);
    const readTaskOutput = vi.fn(async (): Promise<ReadTaskOutputResult> => ({
      status: 'running',
      content: 'line 1\nline 2',
      totalLines: 2,
      truncated: false,
    }));
    const killTask = vi.fn((): KillTaskResult => ({ ok: true }));
    const tool = createManageTaskTool({ listTasks, readTaskOutput, killTask });

    const listed = await tool.execute({ action: 'list' });
    expect(JSON.parse(listed.content as string)).toEqual({
      tasks: [
        {
          id: 2,
          status: 'completed',
          command: 'echo ok',
          intention: 'check output',
          started_ms: 500,
          completed_ms: 900,
          timeout_ms: 30_000,
          lines: 1,
          bytes: 3,
          exit_code: 0,
        },
        {
          id: 3,
          status: 'running',
          command: 'sleep 30',
          started_ms: 1000,
          timeout_ms: 60_000,
          lines: 0,
          bytes: 0,
        },
      ],
    });

    const output = await tool.execute({ action: 'output', task_id: 3, offset: 0, limit: 50 });
    expect(readTaskOutput).toHaveBeenCalledWith(3, 0, 50);
    expect(JSON.parse(output.content as string)).toEqual({
      status: 'running',
      content: 'line 1\nline 2',
      total_lines: 2,
      truncated: false,
    });

    readTaskOutput.mockResolvedValueOnce({ error: 'No task with id 99' });
    const missingTaskOutput = await tool.execute({ action: 'output', task_id: 99 });
    expect(JSON.parse(missingTaskOutput.content as string)).toEqual({
      error: 'No task with id 99',
    });

    const killed = await tool.execute({ action: 'kill', task_id: 3 });
    expect(killTask).toHaveBeenCalledWith(3);
    expect(JSON.parse(killed.content as string)).toEqual({ ok: true });

    killTask.mockReturnValueOnce({ error: 'Task 2 is already completed' });
    const killError = await tool.execute({ action: 'kill', task_id: 2 });
    expect(JSON.parse(killError.content as string)).toEqual({
      error: 'Task 2 is already completed',
    });

    const missingForOutput = await tool.execute({ action: 'output' });
    expect(JSON.parse(missingForOutput.content as string)).toEqual({
      error: expect.any(String),
    });
    expect(readTaskOutput).toHaveBeenCalledTimes(2);
  });
});

describe('web search and web fetch', () => {
  it('supports tavily, microsoft-grounding, jina, and exa search providers', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      results: [{ title: 'T1', url: 'https://t.test', content: 'snippet', published_date: '2026-01-01' }],
    }), { status: 200 }));
    const tavily = await createWebSearchTool({ provider: 'tavily', apiKey: 'tk' }).execute({ query: 'hello' });
    expect(tavily.requiresFollowUp).toBe(true);
    expect(JSON.parse(tavily.content as string)).toEqual({
      results: [{ title: 'T1', url: 'https://t.test', snippet: 'snippet', page_age: '2026-01-01' }],
    });
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toMatchObject({ include_answer: false, api_key: 'tk' });

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      webResults: [
        { title: 'M1', url: 'https://m.test', content: 'passage', crawledAt: '2026-02-01' },
        { title: 123, url: 'https://bad.test' },
      ],
    }), { status: 200 }));
    const ms = await createWebSearchTool({ provider: 'microsoft-grounding', apiKey: 'mk' }).execute({ query: 'ms' });
    expect(JSON.parse(ms.content as string)).toEqual({
      results: [{ title: 'M1', url: 'https://m.test', snippet: 'passage', page_age: '2026-02-01' }],
    });
    expect(fetchMock.mock.calls[1]![1]!.headers).toMatchObject({ 'x-apikey': 'mk' });
    expect(JSON.parse(fetchMock.mock.calls[1]![1]!.body as string)).toMatchObject({ contentFormat: 'passage' });

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      data: [{ title: 'J1', url: 'https://j.test', content: 'jina text', date: '2026-03-01' }],
    }), { status: 200 }));
    const jina = await createWebSearchTool({ provider: 'jina', apiKey: 'jk' }).execute({ query: 'jina' });
    expect(JSON.parse(jina.content as string)).toEqual({
      results: [{ title: 'J1', url: 'https://j.test', snippet: 'jina text', page_age: '2026-03-01' }],
    });
    expect(fetchMock.mock.calls[2]![1]!.headers).toMatchObject({ 'X-Retain-Images': 'none', Authorization: 'Bearer jk' });

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      results: [{ title: 'E1', url: 'https://e.test', text: 'exa text', publishedDate: '2026-04-01' }],
    }), { status: 200 }));
    const exa = await createWebSearchTool({ provider: 'exa', apiKey: 'ek' }).execute({ query: 'exa' });
    expect(JSON.parse(exa.content as string)).toEqual({
      results: [{ title: 'E1', url: 'https://e.test', snippet: 'exa text', page_age: '2026-04-01' }],
    });
    expect(JSON.parse(fetchMock.mock.calls[3]![1]!.body as string)).toMatchObject({ type: 'auto', contents: { text: true } });
  });

  it('supports Jina Reader fetch and formats web_fetch tool output', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      code: 200,
      data: { title: 'Example', url: 'https://example.test/final', content: '# Hello' },
    }), { status: 200 }));

    const fetchTool = createWebFetchTool({ provider: 'jina', jina: { apiKey: '' } });
    const fetched = await fetchTool.execute({ url: 'https://example.test' });
    expect(fetched).toEqual({
      content: 'Title: Example\nURL: https://example.test/final\n\n# Hello',
      requiresFollowUp: true,
    });
    expect(fetchMock.mock.calls[0]![1]!.headers).toEqual({
      Accept: 'application/json',
      'X-Engine': 'auto',
      'X-Timeout': '15',
    });
  });
});

describe('createDecideTool and extractDecideResult', () => {
  it('extracts valid decide arguments from ToolCall[] and ignores invalid entries', () => {
    const tool = createDecideTool();
    expect(tool.validate({ should_act: 'send_message', reason: 'user asked a question' }).valid).toBe(true);
    expect(tool.validate({ should_act: 'unknown', reason: 'bad' }).valid).toBe(false);

    const calls: ToolCall[] = [
      { callId: '1', name: 'other', args: '{}' },
      { callId: '2', name: 'decide', args: '{bad json' },
      { callId: '3', name: 'decide', args: JSON.stringify({ should_act: 'invalid', reason: 'nope' }) },
      { callId: '4', name: 'decide', args: JSON.stringify({ should_act: 'any', reason: 'needs a reaction' }) },
    ];
    expect(extractDecideResult(calls)).toEqual({ should_act: 'any', reason: 'needs a reaction' });
    expect(extractDecideResult([{ callId: '1', name: 'other', args: '{}' }])).toBeNull();
  });
});

describe('runtime-file and download-file with execa', () => {
  it('reads binary buffers via createWorkspaceFileReader and wraps command errors', async () => {
    const runtime: RuntimeConfig = {
      shell: [process.execPath, '-e'],
      writeFile: [process.execPath, '-e', 'process.stderr.write("disk full"); process.exit(1)'],
      readFile: [process.execPath, '-e', 'process.stdout.write(Buffer.from([0xDE, 0xAD, 0xBE, 0xEF]))'],
      writeFileSizeLimit: 1024,
      readFileSizeLimit: 1024,
    };

    const readFile = createWorkspaceFileReader(runtime);
    const bytes = await readFile('sample.bin');
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes).toEqual(Buffer.from([0xDE, 0xAD, 0xBE, 0xEF]));

    const failingReader = createWorkspaceFileReader({
      ...runtime,
      readFile: [process.execPath, '-e', 'process.exit(1)'],
    });
    await expect(failingReader('missing.bin')).rejects.toThrow('Failed to read file "missing.bin"');

    const downloadTool = createDownloadFileTool({
      downloadAttachment: async () => Buffer.from('payload'),
      runtime,
    });
    await expect(downloadTool.execute({ file_id: '1:0', path: 'out.bin' })).rejects.toThrow('Failed to write file: disk full');
  });
});

describe('executeToolCall', () => {
  const log = createStubLogger();

  const greetTool = createTool({
    name: 'greet',
    description: 'Test tool.',
    schema: v.object({
      name: v.string(),
    }),
    execute: ({ name }) => ({ content: `hello ${name}`, requiresFollowUp: false }),
  });

  const pingTool = createTool({
    name: 'ping',
    description: 'No-arg tool.',
    schema: v.object({}),
    execute: () => ({ content: 'pong', requiresFollowUp: false }),
  });

  it('substitutes failureMessage for the thrown error text', async () => {
    const failing = createTool({
      name: 'sensitive',
      description: 'Test tool that fails with material the model must not repeat.',
      schema: v.strictObject({}),
      execute: async () => { throw new Error('internal detail: spammer@example'); },
      failureMessage: 'The request failed. Do not repeat the account details.',
    });
    const result = await executeToolCall('id1', 'sensitive', '{}', [failing], log);
    const payload = JSON.parse(result.payload as string) as { error: string };
    expect(payload.error).toContain('Do not repeat the account details');
    expect(payload.error).not.toContain('spammer@example');
  });

  it('treats empty or whitespace args as an empty object', async () => {
    const result = await executeToolCall('id-empty', 'ping', '   ', [pingTool], log);
    expect(result).toEqual({
      callId: 'id-empty',
      payload: 'pong',
      requiresFollowUp: false,
    });
  });

  it('returns error for unknown tool', async () => {
    const result = await executeToolCall('id1', 'nonexistent', '{}', [greetTool], log);
    const payload = JSON.parse(result.payload as string) as { error: string };
    expect(payload.error).toContain('Unknown tool: nonexistent');
  });

  it('returns error for invalid JSON args', async () => {
    const result = await executeToolCall('id1', 'greet', '{not json', [greetTool], log);
    const payload = JSON.parse(result.payload as string) as { error: string };
    expect(payload.error).toContain('Invalid JSON');
    expect(payload.error).toContain('{not json');
  });

  it('returns error when args fail schema validation', async () => {
    const result = await executeToolCall('id1', 'greet', '{"age": 5}', [greetTool], log);
    const payload = JSON.parse(result.payload as string) as { error: string };
    expect(payload.error).toContain('do not match schema');
    expect(payload.error).toContain('name');
  });

  it('executes successfully with valid args and omits legacy kind field', async () => {
    const result = await executeToolCall('id1', 'greet', '{"name": "world"}', [greetTool], log);
    expect(result).toEqual({
      callId: 'id1',
      payload: 'hello world',
      requiresFollowUp: false,
    });
  });

  it('returns error when tool.execute throws', async () => {
    const throwingTool = createTool({
      name: 'greet',
      description: 'Test tool.',
      schema: v.object({ name: v.string() }),
      execute: async () => { throw new Error('boom'); },
    });
    const result = await executeToolCall('id1', 'greet', '{"name": "x"}', [throwingTool], log);
    const payload = JSON.parse(result.payload as string) as { error: string };
    expect(payload.error).toContain('boom');
    expect(result.requiresFollowUp).toBe(true);
  });
});
