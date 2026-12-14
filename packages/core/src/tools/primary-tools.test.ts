import { describeImage } from '@cahciua/media';
import type { Logger } from '@guiiai/logg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPrimaryTools } from './primary-tools';
import type { PrimaryToolsDependencies } from './primary-tools';
import type { CahciuaTool } from './types';

vi.mock('@cahciua/media', () => ({
  describeImage: vi.fn(),
}));

const findTool = (tools: CahciuaTool[], name: string): CahciuaTool => {
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Missing tool: ${name}`);
  return tool;
};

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

const createFixture = () => {
  const logger = {
    withFields: vi.fn(),
    log: vi.fn(),
  };
  logger.withFields.mockImplementation(() => logger);

  const endpoint = {
    apiBaseUrl: 'https://llm.example.test',
    apiKey: 'secret',
    model: 'vision-model',
    apiFormat: 'anthropic-messages' as const,
    maxImagesAllowed: 3,
  };
  const deps: PrimaryToolsDependencies = {
    chatId: 'chat-1',
    chatConfig: {
      tools: {
        banSpammer: false,
        bash: { defaultWaitMs: 5000 },
      },
    },
    runtimeConfig: {
      shell: [process.execPath, '-e'],
      writeFile: [process.execPath, '-e', 'process.stdin.resume()'],
      readFile: [process.execPath, '-e', 'process.stdout.write(Buffer.alloc(0))'],
      writeFileSizeLimit: 1024 * 1024,
      readFileSizeLimit: 1024 * 1024,
    },
    sendMessage: vi.fn(async () => ({ messageId: '77' })),
    banSpammer: async () => ({ status: 'rejected' as const, reason: 'unknown_message' as const }),
    setMessageReaction: vi.fn(async () => {}),
    loadMessageAttachments: vi.fn(() => [{ type: 'photo' as const }]),
    loadMessageLinkPreviews: vi.fn(() => undefined),
    messageExists: vi.fn(() => true),
    downloadMessageMedia: vi.fn(async () => undefined),
    downloadWebPagePhoto: vi.fn(async () => undefined),
    downloadPreviewImage: vi.fn(async () => Buffer.alloc(0)),
    readOldMessages: vi.fn(() => ''),
    backgroundTask: {
      runCommand: vi.fn(async () => ({
        status: 'running' as const,
        taskId: 9,
        output: '',
        truncated: false,
        totalLines: 0,
        totalBytes: 0,
      })),
      listTasks: vi.fn(() => []),
      readTaskOutput: vi.fn(async () => ({
        status: 'completed' as const,
        content: 'done',
        totalLines: 1,
        truncated: false,
      })),
      killTask: vi.fn(() => ({ ok: true as const })),
    },
    log: logger as unknown as Logger,
  };

  return { deps, endpoint, logger };
};

beforeEach(() => {
  vi.mocked(describeImage).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createPrimaryTools', () => {
  it('omits moderation tools and descriptions when the chat disables moderation', () => {
    const { deps } = createFixture();
    const tools = createPrimaryTools(deps);
    expect(tools.some(tool => tool.name === 'ban_spammer')).toBe(false);
    expect(JSON.stringify(tools.map(tool => ({ name: tool.name, description: tool.description })))).not.toContain('ban_spammer');
  });

  it('wires moderation when enabled and preserves its follow-up', async () => {
    const { deps } = createFixture();
    deps.chatConfig.tools.banSpammer = true;
    deps.banSpammer = vi.fn(async () => ({ status: 'rejected' as const, reason: 'message_limit' as const }));
    const result = await findTool(createPrimaryTools(deps), 'ban_spammer').execute({ message_id: '42', reason: 'unsolicited promotion' });
    expect(deps.banSpammer).toHaveBeenCalledExactlyOnceWith('42');
    expect(result.requiresFollowUp).toBe(true);
  });

  it('preserves tool order and inserts configured web providers in place', async () => {
    const { deps } = createFixture();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        code: 200,
        data: { url: 'https://example.test', content: 'page' },
      }), { status: 200 }));

    expect(createPrimaryTools(deps).map(tool => tool.name)).toEqual([
      'send_message',
      'react',
      'bash',
      'download_file',
      'read_image',
      'manage_task',
      'read_old_messages',
    ]);

    const webSearch = { provider: 'exa' as const, apiKey: 'exa-key' };
    const webFetch = { provider: 'jina' as const, jina: { apiKey: 'jina-key' } };
    deps.chatConfig.tools.webSearch = webSearch;
    deps.chatConfig.tools.webFetch = webFetch;
    const tools = createPrimaryTools(deps);

    expect(tools.map(tool => tool.name)).toEqual([
      'send_message',
      'react',
      'bash',
      'web_search',
      'web_fetch',
      'download_file',
      'read_image',
      'manage_task',
      'read_old_messages',
    ]);

    await findTool(tools, 'web_search').execute({ query: 'query' });
    await findTool(tools, 'web_fetch').execute({ url: 'https://example.test' });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.exa.ai/search');
    expect(fetchMock.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: 'Bearer exa-key' });
    expect(fetchMock.mock.calls[1]![0]).toBe('https://r.jina.ai/https://example.test');
    expect(fetchMock.mock.calls[1]![1]!.headers).toMatchObject({ Authorization: 'Bearer jina-key' });
  });

  it('keeps send_message semantics and checks Telegram message ids before I/O', async () => {
    const { deps, logger } = createFixture();
    vi.mocked(deps.messageExists).mockImplementation(messageId => messageId === '42');
    const tools = createPrimaryTools(deps);
    const sendMessage = findTool(tools, 'send_message');
    const react = findTool(tools, 'react');

    expect(sendMessage.parameters).toMatchObject({
      properties: { still_working: { type: 'boolean' } },
      required: ['text'],
    });
    await expect(sendMessage.execute(
      { text: 'invalid reply', reply_to: '404' },
    )).resolves.toMatchObject({ requiresFollowUp: true });
    await expect(react.execute(
      { message_id: '404', emoji: '\u{1F44D}' },
    )).resolves.toMatchObject({ requiresFollowUp: true });
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(deps.setMessageReaction).not.toHaveBeenCalled();

    const text = 'x'.repeat(101);
    const attachments = [{ type: 'photo' as const, path: 'image.png' }];
    await expect(sendMessage.execute(
      { text, reply_to: '42', still_working: true, attachments },
    )).resolves.toEqual({
      content: JSON.stringify({ ok: true, message_id: '77' }),
      requiresFollowUp: true,
    });
    await expect(sendMessage.execute(
      { text: 'done' },
    )).resolves.toMatchObject({ requiresFollowUp: false });
    await react.execute(
      { message_id: '42', emoji: '\u{1F44D}' },
    );

    expect(deps.sendMessage).toHaveBeenCalledWith(text, '42', attachments);
    expect(deps.setMessageReaction).toHaveBeenCalledWith('42', '\u{1F44D}');
    expect(logger.withFields).toHaveBeenCalledWith({
      chatId: 'chat-1',
      text: `${'x'.repeat(100)}...`,
      replyTo: '42',
      attachments: 1,
    });
    expect(logger.log).toHaveBeenCalledWith('send_message tool called');
  });

  it('wires bash and manage_task operations to chat-bound backgroundTask deps', async () => {
    const { deps } = createFixture();
    const tools = createPrimaryTools(deps);

    await findTool(tools, 'bash').execute({
      command: 'long-command',
      wait_ms: 2500,
      timeout_seconds: 11,
      intention: 'wait for output',
    });
    await findTool(tools, 'manage_task').execute({ action: 'list' });
    await findTool(tools, 'manage_task').execute({
      action: 'output',
      task_id: 9,
      offset: 10,
      limit: 20,
    });
    await findTool(tools, 'manage_task').execute({ action: 'kill', task_id: 9 });

    expect(deps.backgroundTask.runCommand).toHaveBeenCalledWith({
      command: 'long-command',
      waitMs: 2500,
      timeoutMs: 11_000,
      intention: 'wait for output',
    });
    expect(deps.backgroundTask.listTasks).toHaveBeenCalledOnce();
    expect(deps.backgroundTask.readTaskOutput).toHaveBeenCalledWith(9, 10, 20);
    expect(deps.backgroundTask.killTask).toHaveBeenCalledWith(9);
  });

  it('shares the Telegram attachment downloader with download_file', async () => {
    const { deps } = createFixture();
    vi.mocked(deps.downloadMessageMedia).mockResolvedValue(Buffer.from('file'));
    const result = await findTool(createPrimaryTools(deps), 'download_file').execute({
      file_id: '123:0',
      path: 'downloaded.bin',
    });

    expect(deps.loadMessageAttachments).toHaveBeenCalledWith('123');
    expect(deps.downloadMessageMedia).toHaveBeenCalledWith('123');
    expect(result).toEqual({
      content: JSON.stringify({ ok: true, path: 'downloaded.bin', size: 4 }),
      requiresFollowUp: true,
    });
  });

  it('uses the configured model through the media description call for read_image', async () => {
    const { deps, endpoint } = createFixture();
    const image = await createTinyPng();
    deps.chatConfig.imageToText = { model: endpoint };
    vi.mocked(deps.downloadMessageMedia).mockResolvedValue(image);
    vi.mocked(describeImage).mockResolvedValue('described image');

    const result = await findTool(createPrimaryTools(deps), 'read_image').execute({
      file_id: '123:0',
      detail: 'high',
    });

    expect(describeImage).toHaveBeenCalledOnce();
    const params = vi.mocked(describeImage).mock.calls[0]![0];
    expect(params).toMatchObject({
      model: endpoint,
      detail: 'high',
      log: deps.log,
    });
    expect(Buffer.isBuffer(params.buffer)).toBe(true);
    expect(result).toEqual({
      content: JSON.stringify({ ok: true, description: 'described image' }),
      requiresFollowUp: true,
    });
  });

  it('forwards message IDs directly to chat-bound readOldMessages', async () => {
    const { deps } = createFixture();
    vi.mocked(deps.readOldMessages).mockReturnValue('<message id="10">hi</message>');

    const result = await findTool(createPrimaryTools(deps), 'read_old_messages').execute({
      message_ids: ['10', '11'],
    });

    expect(deps.readOldMessages).toHaveBeenCalledExactlyOnceWith(['10', '11']);
    expect(result).toEqual({
      content: '<message id="10">hi</message>',
      requiresFollowUp: true,
    });
  });

  it('resolves link preview image file_ids (messageId:lp:index) for read_image across native and HTTP sources', async () => {
    const { deps, endpoint } = createFixture();
    const image = await createTinyPng();
    deps.chatConfig.imageToText = { model: endpoint };
    deps.loadMessageLinkPreviews = vi.fn(() => [
      { url: 'https://t.me/post/1', image: { fromPlatformWebPage: true } },
      { url: 'https://example.com/a', resolvedUrl: 'https://example.com/a', image: { imageUrl: 'https://cdn.example/cover.png' } },
    ]);
    deps.downloadWebPagePhoto = vi.fn(async () => image);
    deps.downloadPreviewImage = vi.fn(async () => image);
    vi.mocked(describeImage).mockResolvedValue('preview cover');

    const readImage = findTool(createPrimaryTools(deps), 'read_image');
    await expect(readImage.execute({ file_id: '55:lp:0', detail: 'high' })).resolves.toEqual({
      content: JSON.stringify({ ok: true, description: 'preview cover' }),
      requiresFollowUp: true,
    });
    expect(deps.downloadWebPagePhoto).toHaveBeenCalledExactlyOnceWith('55');

    await expect(readImage.execute({ file_id: '55:lp:1', detail: 'low' })).resolves.toEqual({
      content: JSON.stringify({ ok: true, description: 'preview cover' }),
      requiresFollowUp: true,
    });
    expect(deps.downloadPreviewImage).toHaveBeenCalledExactlyOnceWith('https://cdn.example/cover.png', 'https://example.com/a');
  });

  it('resolves user-avatar:<uid>:<photoId> and chat-avatar:<chatId>:<photoId> for read_image and download_file, guards cross-chat access, and rejects invalid or missing avatars', async () => {
    const { deps } = createFixture();
    const image = await createTinyPng();
    deps.downloadUserAvatar = vi.fn(async (_userId, photoId) => (photoId === '987654321' ? image : undefined));
    deps.downloadChatAvatar = vi.fn(async photoId => (photoId === '555001' ? image : undefined));

    const tools = createPrimaryTools(deps);
    const nativeReadImage = findTool(tools, 'read_image');
    const downloadFile = findTool(tools, 'download_file');

    const nativeResult = await nativeReadImage.execute({ file_id: 'user-avatar:123:987654321', detail: 'high' });
    expect(deps.downloadUserAvatar).toHaveBeenCalledExactlyOnceWith('123', '987654321');
    expect(nativeResult.requiresFollowUp).toBe(true);
    expect(Array.isArray(nativeResult.content) && nativeResult.content[0]).toMatchObject({
      kind: 'image',
      mimeType: 'image/webp',
      detail: 'high',
    });

    const chatAvatarResult = await nativeReadImage.execute({ file_id: 'chat-avatar:chat-1:555001', detail: 'low' });
    expect(chatAvatarResult.requiresFollowUp).toBe(true);
    expect(deps.downloadChatAvatar).toHaveBeenCalledExactlyOnceWith('555001');

    await expect(downloadFile.execute({ file_id: 'user-avatar:123:987654321', path: 'user-avatar.png' })).resolves.toEqual({
      content: JSON.stringify({ ok: true, path: 'user-avatar.png', size: image.length }),
      requiresFollowUp: true,
    });
    await expect(downloadFile.execute({ file_id: 'chat-avatar:chat-1:555001', path: 'chat-avatar.png' })).resolves.toEqual({
      content: JSON.stringify({ ok: true, path: 'chat-avatar.png', size: image.length }),
      requiresFollowUp: true,
    });
    expect(deps.downloadUserAvatar).toHaveBeenCalledTimes(2);
    expect(deps.downloadChatAvatar).toHaveBeenCalledTimes(2);

    await expect(nativeReadImage.execute({ file_id: 'chat-avatar:-1009:555001' })).rejects.toThrow();
    await expect(downloadFile.execute({ file_id: 'chat-avatar:-1009:555001', path: 'other.png' })).rejects.toThrow();
    expect(deps.downloadChatAvatar).toHaveBeenCalledTimes(2);

    for (const invalidFileId of [
      'avatar:123:987654321',
      'avatar:123:0',
      'user-avatar:123',
      'user-avatar:123:',
      'user-avatar::987654321',
      'user-avatar:123:987654321:extra',
      'chat-avatar:chat-1',
      'chat-avatar:chat-1:',
      'chat-avatar::555001',
      'chat-avatar:chat-1:555001:extra',
    ]) {
      await expect(nativeReadImage.execute({ file_id: invalidFileId })).rejects.toThrow(/Invalid .*file_id/);
      await expect(downloadFile.execute({ file_id: invalidFileId, path: 'invalid.png' })).rejects.toThrow(/Invalid .*file_id/);
    }
    expect(deps.loadMessageAttachments).not.toHaveBeenCalled();
    expect(deps.downloadUserAvatar).toHaveBeenCalledTimes(2);
    expect(deps.downloadChatAvatar).toHaveBeenCalledTimes(2);

    await expect(nativeReadImage.execute({ file_id: 'chat-avatar:chat-1:missing' })).rejects.toThrow();
    await expect(nativeReadImage.execute({ file_id: 'user-avatar:123:missing' })).rejects.toThrow();
  });
});
