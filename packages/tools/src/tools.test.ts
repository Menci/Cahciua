import { crc32, deflateSync } from 'node:zlib';

import { createToolExecutor, toToolSchema } from '@cahciua/agent';
import type { ToolDefinition } from '@cahciua/agent';
import type { UnobservedCellCompletion } from '@cahciua/codemode';
import type {
  AgentCollabControl,
  ChatPlatform,
  ForwardMessagesResult,
  ImageGenControl,
  ImageGenRequest,
  SendMessageAttachment,
  SendStickerTarget,
  StickerPackControl,
} from '@cahciua/contracts';
import { createChatStores, createDatabase, runMigrations } from '@cahciua/db';
import { inspectImageWithAlpha } from '@cahciua/media';
import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBashTool } from './bash';
import {
  createPrimaryToolPartition,
  createPrimaryToolset,
  createSubagentToolPartition,
  createSubagentToolset,
} from './catalog';
import { formatUnobservedCellCompletion } from './codemode-adapter';
import { createWebSearchTool } from './web';

const logger = createLogg('tools-test');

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
  row.fill(100, 1);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const makeStubPlatform = (): ChatPlatform => ({
  channelName: 'telegram',
  botUserId: 'bot-1',
  start: async () => {},
  stop: async () => {},
  sendMessage: vi.fn(async () => ({ messageId: '999', date: 1 })),
  sendSticker: vi.fn(async () => ({ messageId: '1000', date: 1 })),
  setMessageReaction: vi.fn(async () => {}),
  sendTypingAction: async () => {},
  setTypingPolling: () => {},
  downloadMessageMedia: vi.fn(async () => undefined),
  banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
});

const makeStubCollab = (overrides?: Partial<AgentCollabControl>): AgentCollabControl => ({
  callerPath: '/root/worker',
  depth: 1,
  maxDepth: 3,
  spawnAgent: async ({ taskName }) => ({ agentPath: `${overrides?.callerPath ?? '/root/worker'}/${taskName}` }),
  messageAgent: async ({ target }) => ({ target }),
  stopAgent: async target => (target === (overrides?.callerPath ?? '/root/worker') ? { ok: true, selfStop: true } : { ok: true }),
  listAgents: () => ({ agents: [] }),
  ...overrides,
});

const makeStubStickerPacks = (): StickerPackControl => ({
  addFavorite: async () => { throw new Error('unused'); },
  removeFavorite: () => ({ removed: false }),
  listFavorites: () => ({ packs: [], total: 0, skipped: 0, shown: 0, omitted: 0 }),
  viewPack: async () => { throw new Error('unused'); },
  resolvePackSticker: async () => { throw new Error('unused'); },
  recordPackUsed: () => {},
});

describe('L4 tools and codemode runtime', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('enforces FIFO readers-writer gate and single DB-backed text + multimodal truncation in ToolExecutor', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const trace: string[] = [];
    const delay = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
    const emptySchema = (await import('valibot')).object({});

    const tools: ToolDefinition[] = [
      {
        name: 'par_a',
        description: 'parallel A',
        schema: emptySchema,
        meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
        execute: async () => {
          trace.push('par_a:start');
          await delay(30);
          trace.push('par_a:end');
          return { content: 'a' };
        },
      },
      {
        name: 'par_b',
        description: 'parallel B',
        schema: emptySchema,
        meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
        execute: async () => {
          trace.push('par_b:start');
          await delay(10);
          trace.push('par_b:end');
          return { content: 'b' };
        },
      },
      {
        name: 'excl',
        description: 'exclusive',
        schema: emptySchema,
        meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: true },
        execute: async () => {
          trace.push('excl:start');
          await delay(10);
          trace.push('excl:end');
          return { content: 'x'.repeat(1_200) };
        },
      },
      {
        name: 'par_c',
        description: 'parallel C queued behind exclusive',
        schema: emptySchema,
        meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
        execute: async () => {
          trace.push('par_c:start');
          return {
            content: [
              { kind: 'text', text: 'y'.repeat(1_200) },
              { kind: 'image', data: Buffer.from('img'), mimeType: 'image/webp' },
            ],
          };
        },
      },
    ];

    const executor = createToolExecutor({
      tools,
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 800,
      logger,
    });

    const results = await executor.executeBatch([
      { callId: '1', name: 'par_a', args: '{}' },
      { callId: '2', name: 'par_b', args: '{}' },
      { callId: '3', name: 'excl', args: '{}' },
      { callId: '4', name: 'par_c', args: '{}' },
    ]);

    // par_a & par_b ran concurrently before excl; par_c waited strictly behind excl (FIFO fairness)
    expect(trace.indexOf('par_b:start')).toBeLessThan(trace.indexOf('par_a:end'));
    expect(trace.indexOf('excl:start')).toBeGreaterThan(trace.indexOf('par_a:end'));
    expect(trace.indexOf('par_c:start')).toBeGreaterThan(trace.indexOf('excl:end'));

    // Both oversized text and oversized multimodal output persisted to tool_outputs
    const exclText = results[2]!.content[0]!;
    expect(exclText.kind).toBe('text');
    expect((exclText as { text: string }).text).toContain('output_id=1');
    expect(stores.toolOutputs.readSlice(1, 0, 2000)?.content).toBe('x'.repeat(1_200));

    expect(results[3]!.content).toHaveLength(1);
    expect((results[3]!.content[0] as { text: string }).text).toContain('output_id=2');
    expect(stores.toolOutputs.readSlice(2, 0, 2000)?.content).toBe(`${'y'.repeat(1_200)}[image]`);
  });

  it('runs bash synchronously and honors timeout_sec and AbortSignal cancellation', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const bashExec = createToolExecutor({
      tools: [createBashTool({
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      })],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });

    const syncRes = await bashExec.execute({
      callId: 'b1',
      name: 'bash',
      args: { command: 'echo hello-sync', timeout_sec: 10 },
    });
    expect((syncRes.content[0] as { text: string }).text).toContain('Exit code: 0');
    expect((syncRes.content[0] as { text: string }).text).toContain('hello-sync');

    const timedOut = await bashExec.execute({
      callId: 'b2',
      name: 'bash',
      args: { command: 'sleep 5', timeout_sec: 1 },
    });
    expect((timedOut.content[0] as { text: string }).text).toContain('Timed out after 1s.');

    const abortController = new AbortController();
    setTimeout(() => abortController.abort(new Error('cancelled')), 50);
    await expect(bashExec.execute(
      { callId: 'b3', name: 'bash', args: { command: 'sleep 5', timeout_sec: 10 } },
      { signal: abortController.signal },
    )).rejects.toThrow('cancelled');
  });

  it('wires primary & subagent catalogs cleanly including read_image visual XML and unconditional read_tool_output', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');
    const platform = makeStubPlatform();

    const png = makePng(32, 32);
    platform.getCustomEmojiInfo = vi.fn(async (ids: string[]) => ids.map(id => ({
      customEmojiId: id,
      format: 'static' as const,
      download: async () => png,
    })));

    const shared = {
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      memories: stores.memories,
      stickerPacks: {
        ...makeStubStickerPacks(),
        resolvePackSticker: async (packId: string, index: number) => ({
          packId,
          title: 'Cat Pack',
          sticker: { index, documentId: `doc-${index}`, format: 'static' as const, emoji: '🐱' },
        }),
      },
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 9_000,
      blockedUserIds: new Set<string>(),
      lookupCustomEmoji: () => ({ customEmojiId: 'ce-7', status: 'ready' as const, thumbnailWebp: '', width: 32, height: 32, pack: 'BlobCats' }),
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    };

    const primaryPart = createPrimaryToolPartition(shared);
    expect(primaryPart.direct.map(t => t.name)).toEqual(['send_message', 'react']);
    expect(primaryPart.nested.some(t => t.name === 'download_file')).toBe(true);
    expect(primaryPart.nested.some(t => t.name === 'manage_task')).toBe(false);

    const primaryTools = [...primaryPart.direct, ...primaryPart.nested];
    const primaryExec = createToolExecutor({
      tools: primaryTools,
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });

    // send_message with still_working omitted -> yield + recordEvent: false
    const sent = await primaryExec.execute({ callId: 'c1', name: 'send_message', args: { text: 'hello' } });
    expect(sent.turnControl).toBe('yield');
    expect(sent.recordEvent).toBe(false);

    // read_image on custom-emoji file-id wraps in <custom-emoji pack="BlobCats"><image ... detail="high">
    const readImg = await primaryExec.execute({ callId: 'c2', name: 'read_image', args: { file_id: 'custom-emoji:ce-7' } });
    expect(readImg.content).toHaveLength(3);
    expect(readImg.content[0]).toEqual({ kind: 'text', text: '<custom-emoji pack="BlobCats"><image file-id="custom-emoji:ce-7" size="32x32" detail="high">' });
    expect(readImg.content[1]).toMatchObject({ kind: 'image', detail: 'high', meta: { kind: 'custom_emoji', pack: 'BlobCats' } });
    expect(readImg.content[2]).toEqual({ kind: 'text', text: '</image></custom-emoji>' });

    // read_image rejects cross-chat chat-avatar file-ids
    const crossChat = await primaryExec.execute({
      callId: 'c2b',
      name: 'read_image',
      args: { file_id: 'chat-avatar:-9999:photo1' },
    });
    expect((crossChat.content[0] as { text: string }).text).toContain('does not belong to this chat');

    // read_tool_output stays strictly within maxToolTextBytes even on JSON-heavy saved content
    const saved = stores.toolOutputs.save('bash', JSON.stringify({ lines: Array.from({ length: 400 }, () => '"quoted\\nline"') }));
    const sliceRes = await primaryExec.execute({
      callId: 'c2c',
      name: 'read_tool_output',
      args: { output_id: saved.id, offset_chars: 0, limit_chars: 20_000 },
    });
    expect(Buffer.byteLength((sliceRes.content[0] as { text: string }).text, 'utf8')).toBeLessThanOrEqual(9_000);

    // Subagent catalog unconditionally includes read_tool_output in nested and exposes collaboration tools in direct
    const saPart = createSubagentToolPartition({
      ...shared,
      allowedInternalTools: ['bash'],
      collab: makeStubCollab({ callerPath: '/root/worker', depth: 1, maxDepth: 3 }),
    });
    expect(saPart.nested.map(t => t.name)).toEqual(['bash', 'read_tool_output']);
    expect(saPart.direct.map(t => t.name)).toEqual(['spawn_agent', 'message_agent', 'stop_agent', 'list_agents']);

    const leafPart = createSubagentToolPartition({
      ...shared,
      allowedInternalTools: ['bash'],
      collab: makeStubCollab({ callerPath: '/root/a/b/c', depth: 3, maxDepth: 3 }),
    });
    expect(leafPart.direct.map(t => t.name)).toEqual(['message_agent', 'stop_agent', 'list_agents']);

    const saExec = createToolExecutor({
      tools: [...saPart.direct, ...saPart.nested],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });
    const selfStop = await saExec.execute({ callId: 'c3', name: 'stop_agent', args: { target: '/root/worker' } });
    expect(selfStop.turnControl).toBe('stop_batch');
    const otherStop = await saExec.execute({ callId: 'c4', name: 'stop_agent', args: { target: '/root/other' } });
    expect(otherStop.turnControl).toBe('continue');
  });

  it('enforces ban_spammer confidentiality notices and separates settled removals from operational failures', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');
    const platform = makeStubPlatform();
    const banSpammer = vi.mocked(platform.banSpammer);

    const part = createPrimaryToolPartition({
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      memories: stores.memories,
      stickerPacks: {
        ...makeStubStickerPacks(),
        resolvePackSticker: async (packId: string, index: number) => ({
          packId,
          title: 'Cat Pack',
          sticker: { index, documentId: `doc-${index}`, format: 'static' as const, emoji: '🐱' },
        }),
      },
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: true },
      maxToolTextBytes: 9_000,
      blockedUserIds: new Set<string>(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    });
    expect(part.direct.map(t => t.name)).toContain('ban_spammer');
    const exec = createToolExecutor({
      tools: [...part.direct, ...part.nested],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });

    // Settled removal with already-gone messages -> silent guidance, no account_link
    banSpammer.mockResolvedValueOnce({
      status: 'completed',
      userId: '42',
      ban: { status: 'unresolved' },
      deletion: { deletedMessageIds: [], unavailableMessageIds: ['100'], notDeletableMessageIds: [], failedMessageIds: [] },
    });
    const settled = await exec.execute({ callId: 'm1', name: 'ban_spammer', args: { message_id: '100', reason: 'One-off crypto ad' } });
    const settledBody = JSON.parse((settled.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(settledBody.account_link).toBeUndefined();
    expect(String(settledBody.next_action)).toContain('stay silent');

    // Operational failure -> account_link + confidentiality notice
    banSpammer.mockResolvedValueOnce({
      status: 'partial',
      userId: '42',
      ban: { status: 'missing_permissions' },
      deletion: { deletedMessageIds: [], unavailableMessageIds: [], notDeletableMessageIds: ['101'], failedMessageIds: [] },
    });
    const failed = await exec.execute({ callId: 'm2', name: 'ban_spammer', args: { message_id: '101', reason: 'One-off crypto ad' } });
    const failedBody = JSON.parse((failed.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(failedBody.account_link).toBe('<a href="tg://user?id=42">spam account</a>');
    expect(String(failedBody.confidentiality)).toContain('Do not repeat the spam message text');
  });

  it('edits chat and cross-chat user memories via append/replace/overwrite/read with uniqueness and char-limit guards', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');
    const platform = makeStubPlatform();

    const part = createPrimaryToolPartition({
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      memories: stores.memories,
      memoryLimits: { maxUserChars: 60, maxChatChars: 120 },
      stickerPacks: {
        ...makeStubStickerPacks(),
        resolvePackSticker: async (packId: string, index: number) => ({
          packId,
          title: 'Cat Pack',
          sticker: { index, documentId: `doc-${index}`, format: 'static' as const, emoji: '🐱' },
        }),
      },
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 9_000,
      blockedUserIds: new Set<string>(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    });
    const editMemoryTool = part.nested.find(t => t.name === 'edit_memory');
    expect(editMemoryTool?.description).toContain('-1001');
    expect(editMemoryTool?.description).toContain('<chatId>#<messageId>');
    expect(editMemoryTool?.description).toContain('-1001#12345');

    const exec = createToolExecutor({
      tools: [...part.direct, ...part.nested],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });
    const run = async (args: Record<string, unknown>) =>
      JSON.parse(((await exec.execute({ callId: 'mem', name: 'edit_memory', args })).content[0] as { text: string }).text) as Record<string, unknown>;

    // Validation errors for mismatched target / user_id
    expect((await run({ target: 'user', action: 'read' })).error).toContain('`user_id` is required');
    expect((await run({ target: 'chat', user_id: 'u1', action: 'read' })).error).toContain('`user_id` must be omitted');

    // Append twice and verify newline join + read
    expect(await run({ target: 'user', user_id: 'u1', action: 'append', text: '[2026-12-01] Likes tea' })).toMatchObject({
      ok: true,
      target: 'user',
      user_id: 'u1',
      chars: 22,
      max_chars: 60,
    });
    expect(await run({ target: 'user', user_id: 'u1', action: 'append', text: '[2026-12-15] Likes tea' })).toMatchObject({
      ok: true,
      chars: 45,
    });

    // Replace rejects ambiguous match (2 occurrences) and returns current_content
    const dupRes = await run({ target: 'user', user_id: 'u1', action: 'replace', old_text: 'Likes tea', new_text: 'Likes coffee' });
    expect(dupRes.error).toContain('matched 2 times');
    expect(dupRes.current_content).toBe('[2026-12-01] Likes tea\n[2026-12-15] Likes tea');

    // Replace rejects missing match and returns current_content
    const missRes = await run({ target: 'user', user_id: 'u1', action: 'replace', old_text: 'Not here', new_text: 'x' });
    expect(missRes.error).toContain('not found');
    expect(missRes.current_content).toBe('[2026-12-01] Likes tea\n[2026-12-15] Likes tea');

    // Unique replace succeeds
    expect(await run({
      target: 'user',
      user_id: 'u1',
      action: 'replace',
      old_text: '[2026-12-15] Likes tea',
      new_text: '[2026-12-15] Switched to coffee',
    })).toMatchObject({ ok: true, chars: 54 });

    // Exceeding maxUserChars rejects cleanly without mutating stored text
    const overRes = await run({ target: 'user', user_id: 'u1', action: 'append', text: '1234567890' });
    expect(overRes.error).toContain('exceeds limit (60 chars)');
    expect(overRes.current_content).toBe('[2026-12-01] Likes tea\n[2026-12-15] Switched to coffee');

    // Overwrite clears user memory cleanly
    expect(await run({ target: 'user', user_id: 'u1', action: 'overwrite', text: '' })).toMatchObject({ ok: true, chars: 0 });
    expect(await run({ target: 'user', user_id: 'u1', action: 'read' })).toMatchObject({ content: '', chars: 0, max_chars: 60 });

    // Chat memory uses its own larger limit
    expect(await run({ target: 'chat', action: 'append', text: '[2026-12-16] Group note exceeding 60 chars: aaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }))
      .toMatchObject({ ok: true, target: 'chat', max_chars: 120 });
  });

  it('supports manage_sticker_pack, list_sticker_packs, view_sticker_pack, and send_message pack stickers with recency tracking', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const sentTargets: unknown[] = [];
    const usedPacks: string[] = [];
    const platform: ChatPlatform = {
      ...makeStubPlatform(),
      sendSticker: async (_chatId, target) => {
        sentTargets.push(target);
        return { messageId: '501', date: 100 };
      },
    };

    const stickerPacks = {
      addFavorite: async (packId: string) => ({
        packId,
        title: 'Cat Pack',
        stickerCount: 20,
        animatedCount: 2,
        pageCount: 2,
        summary: 'Cute cats.',
        alreadyFavorited: false,
      }),
      removeFavorite: (packId: string) => ({ removed: packId === 'cat_pack' }),
      listFavorites: (offset: number, limit: number) => ({
        packs: [{
          packId: 'cat_pack',
          title: 'Cat Pack',
          stickerCount: 20,
          animatedCount: 2,
          pageCount: 2,
          summary: 'Cute cats.',
        }],
        total: 4,
        skipped: offset,
        shown: Math.min(limit, 1),
        omitted: Math.max(0, 4 - offset - 1),
      }),
      viewPack: async (packId: string, page: number) => ({
        packId,
        title: 'Cat Pack',
        page,
        pageCount: 2,
        stickerNumbers: [1, 2, 3],
        width: 1132,
        height: 400,
        imageWebp: Buffer.from('fake-webp').toString('base64'),
      }),
      resolvePackSticker: async (packId: string, index: number) => ({
        packId,
        title: 'Cat Pack',
        sticker: { index, documentId: `doc-${index}`, format: 'static' as const, emoji: '🐱' },
      }),
      recordPackUsed: (packId: string) => { usedPacks.push(packId); },
    };

    const part = createPrimaryToolPartition({
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      memories: stores.memories,
      stickerPacks,
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 9_000,
      blockedUserIds: new Set<string>(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    });
    const exec = createToolExecutor({
      tools: [...part.direct, ...part.nested],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });

    const added = JSON.parse(((await exec.execute({
      callId: 'sp1',
      name: 'manage_sticker_pack',
      args: { action: 'add', pack_id: 'cat_pack' },
    })).content[0] as { text: string }).text) as Record<string, unknown>;
    expect(added).toMatchObject({ ok: true, pack_id: 'cat_pack', pages: 2, summary: 'Cute cats.' });

    const listed = ((await exec.execute({
      callId: 'sp2',
      name: 'list_sticker_packs',
      args: { offset: 1, limit: 5 },
    })).content[0] as { text: string }).text;
    expect(listed).toContain('<sticker-packs total="4" skipped="1" shown="1" omitted="2">');

    const viewed = await exec.execute({
      callId: 'sp3',
      name: 'view_sticker_pack',
      args: { pack_id: 'cat_pack', page: 2 },
    });
    const viewedText = viewed.content.filter(p => p.kind === 'text').map(p => p.text).join('');
    const viewedImg = viewed.content.find(p => p.kind === 'image');
    expect(viewedText).toContain('<sticker-pack id="cat_pack" title="Cat Pack" page="2" pages="2" stickers="#1, #2, #3">');
    expect(viewedText).toContain('file-id="sticker-pack:cat_pack:p2"');
    expect(viewedImg?.kind === 'image' ? viewedImg.meta : undefined).toMatchObject({
      kind: 'sticker_pack',
      packId: 'cat_pack',
      page: 2,
      pageCount: 2,
      stickerNumbers: [1, 2, 3],
    });

    const sentPack = await exec.execute({
      callId: 'sp4',
      name: 'send_message',
      args: { sticker: 'sticker:cat_pack:7' },
    });
    expect(JSON.parse((sentPack.content[0] as { text: string }).text)).toMatchObject({ ok: true, message_id: '501' });
    expect(sentTargets[0]).toMatchObject({
      kind: 'pack',
      packId: 'cat_pack',
      sticker: { index: 7, documentId: 'doc-7' },
    });
    expect(usedPacks).toEqual(['cat_pack']);

    stores.events.persistEvent({
      receivedAtMs: 1_000,
      timestampSec: 1,
      utcOffsetMin: 0,
      payload: {
        type: 'message',
        messageId: 'm50',
        plainText: '',
        content: [],
        attachments: [{ type: 'sticker', stickerSetName: 'Cat Pack', stickerSetShortName: 'cat_pack', documentId: 'doc-7' }],
      },
    });
    await exec.execute({
      callId: 'sp5',
      name: 'send_message',
      args: { sticker: 'm50:0' },
    });
    expect(usedPacks).toEqual(['cat_pack', 'cat_pack']);

    const pngBuf = makePng(32, 32);
    vi.mocked(platform.downloadMessageMedia).mockResolvedValueOnce(pngBuf);
    const readSticker = await exec.execute({
      callId: 'sp5b',
      name: 'read_image',
      args: { file_id: 'm50:0' },
    });
    expect(platform.downloadMessageMedia).toHaveBeenCalledWith('-1001', 'm50', 0);
    expect(readSticker.content[0]).toEqual({
      kind: 'text',
      text: '<sticker pack="Cat Pack" pack-id="cat_pack"><image file-id="m50:0" size="32x32" detail="high">',
    });
    expect(readSticker.content[1]).toMatchObject({
      kind: 'image',
      meta: { kind: 'sticker', pack: 'Cat Pack', packId: 'cat_pack' },
    });

    // Multi-attachment message (e.g. rich message with multiple photos) forwards exact attachmentIndex.
    stores.events.persistEvent({
      receivedAtMs: 5_001,
      timestampSec: 5,
      utcOffsetMin: 0,
      payload: {
        type: 'message',
        messageId: 'm51',
        plainText: 'multi',
        content: [
          { type: 'attachment', index: 0 },
          { type: 'attachment', index: 1 },
        ],
        attachments: [
          { type: 'photo', width: 64, height: 64 },
          { type: 'photo', width: 32, height: 32 },
        ],
      },
    });
    vi.mocked(platform.downloadMessageMedia).mockResolvedValueOnce(pngBuf);
    const readSecond = await exec.execute({
      callId: 'sp5c',
      name: 'read_image',
      args: { file_id: 'm51:1' },
    });
    expect(platform.downloadMessageMedia).toHaveBeenLastCalledWith('-1001', 'm51', 1);
    expect(readSecond.content[0]).toEqual({
      kind: 'text',
      text: '<image file-id="m51:1" size="32x32" detail="high">',
    });

    const badCaptionRes = await exec.execute({
      callId: 'sp6',
      name: 'send_message',
      args: { sticker: 'sticker:cat_pack:7', text: 'nope' },
    });
    expect(badCaptionRes.turnControl).toBe('continue');
    expect((JSON.parse((badCaptionRes.content[0] as { text: string }).text) as { error?: string }).error)
      .toEqual(expect.any(String));
    expect(sentTargets).toHaveLength(2);
  });

  it('invokes sendGuard only on text-bearing sends and bypasses it for captionless media and stickers', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');
    const platform = makeStubPlatform();

    stores.events.persistEvent({
      receivedAtMs: 1_000,
      timestampSec: 1,
      utcOffsetMin: 0,
      payload: {
        type: 'message',
        messageId: '77',
        sender: { id: 'u1', displayName: 'Alice', isBot: false },
        content: [],
        plainText: '',
        attachments: [{ type: 'animation', mimeType: 'video/mp4', emoji: '🎬' }],
      },
    });

    const reviewedDrafts: unknown[] = [];
    let allowNext = false;
    const part = createPrimaryToolPartition({
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      memories: stores.memories,
      stickerPacks: {
        ...makeStubStickerPacks(),
        resolvePackSticker: async (packId: string, index: number) => ({
          packId,
          title: 'Cat Pack',
          sticker: { index, documentId: `doc-${index}`, format: 'static' as const, emoji: '🐱' },
        }),
      },
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 8_000,
      blockedUserIds: new Set(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
      sendGuard: {
        review: async draft => {
          reviewedDrafts.push(draft);
          if (!allowNext)
            return { allow: false, reason: 'Sounds robotic', suggestion: 'Keep it casual' };
          return { allow: true };
        },
      },
    });
    const exec = createToolExecutor({
      tools: [...part.direct, ...part.nested],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 8_000,
      logger,
    });

    // Captionless photo, pack sticker, and captionless animation all bypass sendGuard even when allowNext is false.
    const photoOnly = await exec.execute({
      callId: 'sg-photo',
      name: 'send_message',
      args: { attachments: [{ type: 'photo', path: '/tmp/cat.jpg' }] },
    });
    expect(photoOnly.turnControl).toBe('yield');
    expect(platform.sendMessage).toHaveBeenCalledTimes(1);

    const packSticker = await exec.execute({
      callId: 'sg-pack',
      name: 'send_message',
      args: { sticker: 'sticker:cat_pack:1' },
    });
    expect(packSticker.turnControl).toBe('yield');

    const animOnly = await exec.execute({
      callId: 'sg-anim-only',
      name: 'send_message',
      args: { sticker: '77:0' },
    });
    expect(animOnly.turnControl).toBe('yield');
    expect(platform.sendSticker).toHaveBeenCalledTimes(2);
    expect(reviewedDrafts).toHaveLength(0);

    // Captioned animation and plain text both pass through sendGuard.
    const blockedAnim = await exec.execute({
      callId: 'sg-anim-text',
      name: 'send_message',
      args: { sticker: '77:0', text: 'Certainly! Here is a gif.' },
    });
    expect(blockedAnim.turnControl).toBe('continue');
    expect(reviewedDrafts).toHaveLength(1);
    expect(reviewedDrafts[0]).toMatchObject({
      text: 'Certainly! Here is a gif.',
      animation: { sourceMessageId: '77' },
    });

    const blocked = await exec.execute({
      callId: 'sg1',
      name: 'send_message',
      args: { text: 'Certainly! Here is a bulleted report.' },
    });
    expect(blocked.turnControl).toBe('continue');
    expect(JSON.parse((blocked.content[0] as { text: string }).text)).toEqual({
      ok: false,
      blocked_by_guard: true,
      error: 'Sounds robotic',
      suggestion: 'Keep it casual',
      next_step: 'Either rewrite the message to address the feedback and call `send_message` again, or stay silent (or use `react`) if not worth sending.',
    });
    expect(platform.sendMessage).toHaveBeenCalledTimes(1);

    allowNext = true;
    const allowed = await exec.execute({
      callId: 'sg2',
      name: 'send_message',
      args: { text: '哈哈确实' },
    });
    expect(allowed.turnControl).toBe('yield');
    expect(JSON.parse((allowed.content[0] as { text: string }).text)).toMatchObject({ ok: true, message_id: '999' });
    expect(platform.sendMessage).toHaveBeenCalledTimes(2);
    expect(reviewedDrafts).toHaveLength(3);
  });

  it('exposes query_chat_db to both primary and subagent catalogs and returns structured rows or typed errors', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    stores.events.persistEvent({
      receivedAtMs: 1_700_000_001_000,
      timestampSec: 1_700_000_001,
      utcOffsetMin: 480,
      payload: {
        type: 'message',
        messageId: 'm42',
        sender: { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false },
        plainText: 'hello sql world',
        content: [{ type: 'text', text: 'hello sql world' }],
        attachments: [],
      },
    });
    stores.events.persistEvent({
      receivedAtMs: 1_700_000_002_000,
      timestampSec: 1_700_000_002,
      utcOffsetMin: 480,
      payload: {
        type: 'message',
        messageId: 'm43',
        sender: { id: 'u-blocked', displayName: 'Blocked', isBot: false },
        plainText: 'hidden',
        content: [{ type: 'text', text: 'hidden' }],
        attachments: [],
      },
    });

    const platform: ChatPlatform = {
      channelName: 'telegram',
      botUserId: 'bot-1',
      botUsername: 'mybot',
      start: async () => {},
      stop: async () => {},
      sendMessage: vi.fn(async () => ({ messageId: '1', date: 1 })),
      sendSticker: vi.fn(async () => ({ messageId: '2', date: 1 })),
      setMessageReaction: vi.fn(async () => {}),
      sendTypingAction: vi.fn(async () => {}),
      setTypingPolling: vi.fn(),
      downloadMessageMedia: vi.fn(async () => undefined),
      banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
    };

    const sharedDeps = {
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 8_000,
      blockedUserIds: new Set(['u-blocked']),
      lookupCustomEmoji: stores.lookupCustomEmoji,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    };

    const primaryPart = createPrimaryToolPartition({
      ...sharedDeps,
      memories: stores.memories,
      stickerPacks: makeStubStickerPacks(),
    });
    expect(primaryPart.nested.some(t => t.name === 'query_chat_db')).toBe(true);
    expect(primaryPart.nested.some(t => t.name === 'read_old_messages')).toBe(false);

    const subagentPart = createSubagentToolPartition({
      ...sharedDeps,
      allowedInternalTools: ['query_chat_db'],
      collab: makeStubCollab(),
    });
    expect(subagentPart.nested.some(t => t.name === 'query_chat_db')).toBe(true);

    const subExec = createToolExecutor({
      tools: [...subagentPart.direct, ...subagentPart.nested],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 8_000,
      logger,
    });
    const okRes = await subExec.execute({
      callId: 'q1',
      name: 'query_chat_db',
      args: { sql: 'SELECT message_id, sender_username, text FROM messages ORDER BY event_id ASC' },
    });
    expect(JSON.parse((okRes.content[0] as { text: string }).text)).toMatchObject({
      columns: ['message_id', 'sender_username', 'text'],
      rows: [['m42', 'alice', 'hello sql world']],
      row_count: 1,
      truncated: false,
    });

    const deniedRes = await subExec.execute({
      callId: 'q2',
      name: 'query_chat_db',
      args: { sql: 'SELECT * FROM sqlite_master' },
    });
    expect(JSON.parse((deniedRes.content[0] as { text: string }).text)).toMatchObject({
      kind: 'unauthorized',
    });
  });

  it('integrates Codex mixed-mode toolset with SQLite store, nested SQL/bash/image forwarding, and background cell lifecycle', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');
    const platform = makeStubPlatform();

    const png = makePng(32, 32);
    platform.getCustomEmojiInfo = vi.fn(async (ids: string[]) => ids.map(id => ({
      customEmojiId: id,
      format: 'static' as const,
      download: async () => png,
    })));

    stores.events.persistEvent({
      receivedAtMs: 1_700_000_001_000,
      timestampSec: 1_700_000_001,
      utcOffsetMin: 0,
      payload: {
        type: 'message',
        messageId: 'm100',
        sender: { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false },
        plainText: 'codemode sql hello',
        content: [{ type: 'text', text: 'codemode sql hello' }],
        attachments: [],
      },
    });

    const unobserved: UnobservedCellCompletion[] = [];
    const notifications: Array<{ cellId: string; callId: string; text: string }> = [];
    const toolset = createPrimaryToolset({
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      memories: stores.memories,
      stickerPacks: makeStubStickerPacks(),
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 9_000,
      blockedUserIds: new Set(),
      lookupCustomEmoji: () => ({ customEmojiId: 'ce-9', status: 'ready' as const, thumbnailWebp: '', width: 32, height: 32, pack: 'BlobCats' }),
      lookupMediaBlob: stores.lookupMediaBlob,
      kvStore: stores.codemodeStore('primary'),
      onNotify: ev => { notifications.push({ cellId: ev.cellId, callId: ev.callId, text: ev.text }); },
      onUnobservedCompletion: ev => { unobserved.push(ev); },
      logger,
    });
    cleanups.push(() => toolset.dispose());

    expect(toolset.tools.map(t => t.name)).toEqual(['send_message', 'react', 'exec', 'wait']);
    const execDef = toolset.tools.find(t => t.name === 'exec')!;
    expect(execDef.kind).toBe('freeform');
    expect(execDef.description).toContain('await tools.bash(...)');
    expect(execDef.description).not.toContain('exec_command');
    expect(execDef.description).toContain('read_image(');
    expect(execDef.description).toContain('Promise<CallToolResult>');
    expect(execDef.description).not.toContain('### `send_message`');
    expect(execDef.description).not.toContain('declare const tools: { send_message(');

    const executor = createToolExecutor({
      tools: toolset.tools,
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });

    // Nested SQL + bash + SQLite store() + read_image content() forwarding in one exec cell
    const run1 = await executor.execute({
      callId: 'cm1',
      name: 'exec',
      args: [
        'const q = await tools.query_chat_db({ sql: "SELECT message_id, text FROM messages" });',
        'const sh = await tools.bash({ command: "echo ok-from-bash" });',
        'store("last_msg", q.rows[0][0]);',
        'text(JSON.stringify({ rows: q.rows, sh: sh.trim() }));',
        'notify("progress-ping");',
        'const img = await tools.read_image({ file_id: "custom-emoji:ce-9" });',
        'content(img.content);',
      ].join('\n'),
    });
    expect(notifications).toEqual([{ cellId: '1', callId: 'cm1', text: 'progress-ping' }]);
    const run1Text = run1.content.filter(p => p.kind === 'text').map(p => p.text).join('\n');
    const run1Image = run1.content.find(p => p.kind === 'image');
    expect(run1Text).toContain('m100');
    expect(run1Text).toContain('codemode sql hello');
    expect(run1Text).toContain('ok-from-bash');
    expect(run1Text).toContain('<custom-emoji pack="BlobCats">');
    expect(run1Image).toMatchObject({
      kind: 'image',
      mimeType: 'image/webp',
      detail: 'high',
      meta: { kind: 'custom_emoji', pack: 'BlobCats' },
    });

    // SQLite store persists into a subsequent exec cell
    const run2 = await executor.execute({
      callId: 'cm2',
      name: 'exec',
      args: 'text(load("last_msg"));',
    });
    const run2Text = run2.content.filter(p => p.kind === 'text').map(p => p.text).join('');
    expect(run2Text).toContain('m100');

    // Backgrounded cell yields cleanly, reports activeTools, and fires unobserved completion with truncation fallback
    const bgYield = await executor.execute({
      callId: 'cm3',
      name: 'exec',
      args: '// @exec: {"yield_time_ms": 30}\nconst out = await tools.bash({ command: "sleep 0.15 && python3 -c \\"print(\'Q\' * 1200)\\"" });\ntext(out);',
    });
    const yieldText = (bgYield.content[0] as { text: string }).text;
    expect(yieldText).toContain('Script running with cell ID ');
    expect(toolset.listActiveCells()).toHaveLength(1);
    expect(toolset.listActiveCells()[0]!.activeTools).toEqual(['bash']);

    await vi.waitFor(() => expect(unobserved).toHaveLength(1), { timeout: 3_000 });
    expect(toolset.listActiveCells()).toHaveLength(0);
    const formatted = formatUnobservedCellCompletion(unobserved[0]!, stores.toolOutputs, 600);
    expect(formatted.taskType).toBe('code_exec');
    expect(formatted.outputId).toBeDefined();
    expect(stores.toolOutputs.readSlice(formatted.outputId!, 0, 2_000)?.content).toContain('Q'.repeat(1200));

    // Subagent toolset mirrors mixed mode with collaboration tools direct and allowed tools nested
    const saToolset = createSubagentToolset({
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 9_000,
      blockedUserIds: new Set(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      allowedInternalTools: ['bash'],
      kvStore: stores.codemodeStore('subagent:1:root.worker'),
      collab: makeStubCollab(),
      logger,
    });
    cleanups.push(() => saToolset.dispose());
    expect(saToolset.tools.map(t => t.name)).toEqual(['spawn_agent', 'message_agent', 'stop_agent', 'list_agents', 'exec', 'wait']);
  });

  it('exposes Telegram directory and self-message tools with proper primary/subagent boundaries and sendGuard on edits', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const listChatMembers = vi.fn(async () => ({
      totalCount: 2,
      hasMore: false,
      members: [{
        userId: '42',
        firstName: 'Alice',
        lastName: 'Chen',
        username: 'alice',
        role: 'admin' as const,
        tag: 'Mod',
        isBot: false,
        joinedAtSec: 1700000000,
        avatarPhotoId: '888',
        lastSeen: { state: 'offline' as const, wasOnlineSec: 1700001000 },
      }],
    }));
    const getUserProfile = vi.fn(async () => ({
      userId: '777',
      firstName: 'Linus',
      username: 'linus',
      isBot: false,
      about: 'Kernel',
      birthday: { day: 28, month: 12, year: 1969 },
      lastSeen: { state: 'online' as const, expiresAtSec: 1700005000 },
      currentAvatarPhotoId: '5001',
      totalPhotosCount: 2,
      photos: [
        { photoId: '5001', dateSec: 1700000200 },
        { photoId: '5000', dateSec: 1680000000, isVideo: true },
      ],
      currentChatMembership: { inChat: false },
    }));
    const getChatInfo = vi.fn(async () => ({
      chatId: '-1001',
      kind: 'supergroup' as const,
      title: 'Dev Group',
      about: 'Bio',
      memberCount: 50,
      onlineCount: 8,
      avatarPhotoId: '3001',
      groupStickerPackId: 'dev_pack',
      pinnedMessages: [{ messageId: '42', dateSec: 1700000100, senderId: '10', senderName: 'Mod', text: 'Rules' }],
      botPermissions: {
        status: 'admin' as const,
        isAdmin: true,
        canDeleteMessages: true,
        canBanUsers: true,
        canPinMessages: false,
        canInviteUsers: false,
        canChangeInfo: false,
        canManageTopics: false,
      },
    }));
    const editOwnMessage = vi.fn(async () => ({ status: 'edited' as const, messageId: '100', editedAtSec: 1700002000 }));
    const deleteOwnMessage = vi.fn(async (_chatId: string, messageId: string) => (
      messageId === '100'
        ? { status: 'deleted' as const, messageId: '100' }
        : { status: 'rejected' as const, reason: 'not_own_message' as const, message: 'Not bot message' }
    ));

    const platform: ChatPlatform = {
      ...makeStubPlatform(),
      listChatMembers,
      getUserProfile,
      getChatInfo,
      editOwnMessage,
      deleteOwnMessage,
    };

    const sendGuardReview = vi.fn(async (draft: { text: string; editingMessageId?: string }) => (
      draft.text.includes('FORBIDDEN')
        ? { allow: false as const, reason: 'Blocked phrasing', suggestion: 'Rewrite' }
        : { allow: true as const }
    ));

    const shared = {
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 9_000,
      blockedUserIds: new Set<string>(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    };

    const primaryPart = createPrimaryToolPartition({
      ...shared,
      memories: stores.memories,
      stickerPacks: makeStubStickerPacks(),
      sendGuard: { review: sendGuardReview },
    });
    expect(primaryPart.direct.map(t => t.name)).toEqual(['send_message', 'react']);
    expect(primaryPart.nested.map(t => t.name)).toEqual(expect.arrayContaining([
      'list_chat_members',
      'get_user_profile',
      'get_chat_info',
      'edit_own_message',
      'delete_own_message',
    ]));

    // Subagents can receive the 3 read-only directory tools, never edit/delete.
    const saPart = createSubagentToolPartition({
      ...shared,
      allowedInternalTools: ['list_chat_members', 'get_user_profile', 'get_chat_info'],
      collab: makeStubCollab(),
    });
    expect(saPart.nested.map(t => t.name)).toEqual([
      'list_chat_members',
      'get_user_profile',
      'get_chat_info',
      'read_tool_output',
    ]);

    const executor = createToolExecutor({
      tools: primaryPart.nested,
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 9_000,
      logger,
    });
    const parseText = (res: { content: readonly { kind: string; text?: string }[] }) =>
      JSON.parse(res.content.filter(p => p.kind === 'text').map(p => p.text).join(''));

    const membersRes = parseText(await executor.execute({ callId: 'c1', name: 'list_chat_members', args: { filter: 'admins' } }));
    expect(membersRes.members[0]).toMatchObject({
      user_id: '42',
      name: 'Alice Chen',
      role: 'admin',
      tag: 'Mod',
      last_seen: new Date(1700001000 * 1000).toISOString(),
      avatar_file_id: 'user-avatar:42:888',
    });

    const badProfileRes = parseText(await executor.execute({ callId: 'c2', name: 'get_user_profile', args: {} }));
    expect(badProfileRes.error).toContain('Provide exactly one');

    const profileRes = parseText(await executor.execute({ callId: 'c3', name: 'get_user_profile', args: { username: '@linus' } }));
    expect(profileRes).toMatchObject({
      found: true,
      user_id: '777',
      birthday: '1969-12-28',
      last_seen: 'online',
      avatar_file_id: 'user-avatar:777:5001',
      photos: [
        { file_id: 'user-avatar:777:5001', is_current: true },
        { file_id: 'user-avatar:777:5000', is_video: true },
      ],
      current_chat: { in_chat: false },
    });

    const chatInfoRes = parseText(await executor.execute({ callId: 'c4', name: 'get_chat_info', args: {} }));
    expect(chatInfoRes).toMatchObject({
      chat_id: '-1001',
      avatar_file_id: 'chat-avatar:-1001:3001',
      bot_permissions: { is_admin: true, can_delete_messages: true, can_ban_users: true },
      pinned_messages: [{ message_id: '42', text: 'Rules' }],
    });

    // edit_own_message runs sendGuard with editingMessageId and blocks rejected drafts.
    const blockedEdit = parseText(await executor.execute({
      callId: 'c5',
      name: 'edit_own_message',
      args: { message_id: '100', text: 'FORBIDDEN text' },
    }));
    expect(blockedEdit).toMatchObject({ ok: false, blocked_by_guard: true });
    expect(sendGuardReview).toHaveBeenCalledWith({ text: 'FORBIDDEN text', editingMessageId: '100' }, undefined);
    expect(editOwnMessage).not.toHaveBeenCalled();

    const okEdit = parseText(await executor.execute({
      callId: 'c6',
      name: 'edit_own_message',
      args: { message_id: '100', text: 'Fixed typo' },
    }));
    expect(okEdit).toMatchObject({ ok: true, message_id: '100' });
    expect(editOwnMessage).toHaveBeenCalledWith('-1001', '100', 'Fixed typo');

    const okDel = parseText(await executor.execute({ callId: 'c7', name: 'delete_own_message', args: { message_id: '100' } }));
    expect(okDel).toEqual({ ok: true, message_id: '100' });

    const rejectedDel = parseText(await executor.execute({ callId: 'c8', name: 'delete_own_message', args: { message_id: '200' } }));
    expect(rejectedDel).toMatchObject({ ok: false, reason: 'not_own_message' });
  });

  it('supports generate_image dynamic schema, protocol checks, generated:<id> round-trip, and unified send_message delivery', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const generatedPng = makePng(640, 320); // RGBA alpha=100 (transparent)
    const packPng = makePng(64, 64);
    const sentMessages: Array<{ text: string; attachments?: SendMessageAttachment[] }> = [];
    const sentStickers: SendStickerTarget[] = [];

    const platform: ChatPlatform = {
      ...makeStubPlatform(),
      sendMessage: vi.fn(async (_chatId, text, _replyTo, attachments) => {
        sentMessages.push({ text, ...(attachments ? { attachments } : {}) });
        return { messageId: String(900 + sentMessages.length), date: 1 };
      }),
      sendSticker: vi.fn(async (_chatId, target) => {
        sentStickers.push(target);
        return { messageId: String(1000 + sentStickers.length), date: 1 };
      }),
      downloadPackSticker: vi.fn(async () => packPng),
    };

    const stickerPacks: StickerPackControl = {
      ...makeStubStickerPacks(),
      resolvePackSticker: async (packId, index) => ({
        packId,
        title: 'Cat Pack',
        sticker: { index, documentId: `doc-${index}`, format: 'static' as const, emoji: '🐱' },
      }),
    };

    const recordedRequests: ImageGenRequest[] = [];
    const dualImageGen: ImageGenControl = {
      models: [
        { key: 'nano-banana-3', model: 'gemini-3.1-flash-image-preview', protocol: 'gemini-generate-content', description: 'Fast editor' },
        { key: 'gpt-image-2.6', model: 'gpt-image-2.6', protocol: 'openai-images', description: 'Best typography' },
      ],
      generate: async request => {
        recordedRequests.push(request);
        const key = request.modelKey ?? 'nano-banana-3';
        return {
          data: generatedPng,
          mimeType: 'image/png',
          modelKey: key,
          model: key === 'gpt-image-2.6' ? 'gpt-image-2.6' : 'gemini-3.1-flash-image-preview',
          ...(key === 'nano-banana-3' ? { text: 'Rendered cleanly.' } : { revisedPrompt: 'refined prompt' }),
        };
      },
    };

    // Dynamic schema trimming: single Gemini model omits `model` and OpenAI-only params.
    const singleGeminiPart = createPrimaryToolPartition({
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      generatedImages: stores.generatedImages,
      memories: stores.memories,
      stickerPacks,
      imageGen: { models: [dualImageGen.models[0]!], generate: dualImageGen.generate },
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 8_000,
      blockedUserIds: new Set(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    });
    const singleGenSchema = toToolSchema(singleGeminiPart.nested.find(t => t.name === 'generate_image')!);
    expect(singleGenSchema.kind).not.toBe('freeform');
    if (singleGenSchema.kind !== 'freeform') {
      const props = Object.keys((singleGenSchema.parameters as { properties: Record<string, unknown> }).properties);
      expect(props).not.toContain('model');
      expect(props).not.toContain('quality');
      expect(props).not.toContain('size');
      expect(props).toContain('image_size');
    }

    // Dual-model partition + subagent inheritance.
    const tmpFile = `/tmp/cahciua-test-sticker-${Date.now()}.png`;
    const fs = await import('node:fs/promises');
    await fs.writeFile(tmpFile, generatedPng);
    cleanups.push(async () => { await fs.rm(tmpFile, { force: true }); });

    const dualDeps = {
      chatId: '-1001',
      platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      generatedImages: stores.generatedImages,
      memories: stores.memories,
      stickerPacks,
      imageGen: dualImageGen,
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 8_000,
      blockedUserIds: new Set<string>(),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: stores.lookupMediaBlob,
      logger,
    };
    const part = createPrimaryToolPartition(dualDeps);
    const subPart = createSubagentToolPartition({
      ...dualDeps,
      allowedInternalTools: ['generate_image', 'read_image'],
      collab: makeStubCollab(),
    });
    expect(subPart.nested.map(t => t.name)).toContain('generate_image');

    const genTool = part.nested.find(t => t.name === 'generate_image')!;
    expect(genTool.description).toContain('`nano-banana-3` (gemini-generate-content, default): Fast editor');
    expect(genTool.description).toContain('`gpt-image-2.6` (openai-images): Best typography');

    const exec = createToolExecutor({
      tools: [...part.direct, ...part.nested],
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 8_000,
      logger,
    });

    // Strict protocol validation rejects mismatched options without silently dropping them.
    const badGemOpt = await exec.execute({
      callId: 'ig-bad-1',
      name: 'generate_image',
      args: { model: 'nano-banana-3', prompt: 'cat', quality: 'high' },
    });
    expect(badGemOpt.isError).toBe(true);
    expect((badGemOpt.content[0] as { text: string }).text).toContain('OpenAI image models');

    const badOaiOpt = await exec.execute({
      callId: 'ig-bad-2',
      name: 'generate_image',
      args: { model: 'gpt-image-2.6', prompt: 'cat', image_size: '2K' },
    });
    expect(badOaiOpt.isError).toBe(true);
    expect((badOaiOpt.content[0] as { text: string }).text).toContain('Gemini image models');

    const badSizeCombo = await exec.execute({
      callId: 'ig-bad-3',
      name: 'generate_image',
      args: { model: 'gpt-image-2.6', prompt: 'cat', size: '1024x1024', aspect_ratio: '1:1' },
    });
    expect(badSizeCombo.isError).toBe(true);
    expect((badSizeCombo.content[0] as { text: string }).text).toContain('Cannot specify both');

    // Generate image -> saved as generated:1 with metadata + WebP preview image.
    const genOut = await exec.execute({
      callId: 'ig-1',
      name: 'generate_image',
      args: { prompt: 'cute transparent cat sticker', background: 'transparent', image_size: '2K' },
    });
    expect(genOut.isError).toBeFalsy();
    const meta1 = JSON.parse((genOut.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(meta1).toMatchObject({
      file_id: 'generated:1',
      width: 640,
      height: 320,
      mime_type: 'image/png',
      has_alpha: true,
      model: 'nano-banana-3',
      text: 'Rendered cleanly.',
    });
    expect(genOut.content.some(p => p.kind === 'image' && p.mimeType === 'image/webp')).toBe(true);

    // Edit combining generated:1 + sticker:cat_pack:2 + workspace path.
    const editOut = await exec.execute({
      callId: 'ig-2',
      name: 'generate_image',
      args: {
        model: 'gpt-image-2.6',
        prompt: 'merge all three',
        input_images: ['generated:1', 'sticker:cat_pack:2', tmpFile],
        quality: 'high',
      },
    });
    expect(editOut.isError).toBeFalsy();
    expect(recordedRequests[1]!.inputImages).toHaveLength(3);
    expect(recordedRequests[1]!.quality).toBe('high');

    // read_image resolves generated:1 cleanly.
    const readGen = await exec.execute({
      callId: 'ig-read',
      name: 'read_image',
      args: { file_id: 'generated:1' },
    });
    expect(readGen.isError).toBeFalsy();
    expect((readGen.content[0] as { text: string }).text).toContain('file-id="generated:1"');

    // send_message delivery modes for generated:1 and local workspace path:
    // 1. Photo attachment via file_id
    await exec.execute({
      callId: 'sm-photo',
      name: 'send_message',
      args: { text: 'look!', attachments: [{ type: 'photo', file_id: 'generated:1' }] },
    });
    expect(sentMessages[0]!.attachments?.[0]).toMatchObject({
      type: 'photo',
      fileName: 'generated-1.png',
    });
    expect(sentMessages[0]!.attachments?.[0]!.buffer?.equals(generatedPng)).toBe(true);

    // 2. Lossless document attachment via file_id
    await exec.execute({
      callId: 'sm-doc',
      name: 'send_message',
      args: { attachments: [{ type: 'document', file_id: 'generated:1', file_name: 'raw.png' }] },
    });
    expect(sentMessages[1]!.attachments?.[0]).toMatchObject({
      type: 'document',
      fileName: 'raw.png',
    });

    // 3. Standalone WebP sticker via generated:1 (auto-converted to 512x256 RGBA WebP)
    await exec.execute({
      callId: 'sm-stk-gen',
      name: 'send_message',
      args: { sticker: 'generated:1' },
    });
    expect(sentStickers[0]!.kind).toBe('upload');
    if (sentStickers[0]!.kind === 'upload') {
      expect(sentStickers[0]!.width).toBe(512);
      expect(sentStickers[0]!.height).toBe(256);
      expect(await inspectImageWithAlpha(sentStickers[0]!.buffer)).toMatchObject({
        format: 'webp',
        width: 512,
        height: 256,
        hasAlpha: true,
      });
    }

    // 4. Standalone WebP sticker via workspace image path
    await exec.execute({
      callId: 'sm-stk-path',
      name: 'send_message',
      args: { sticker: tmpFile },
    });
    expect(sentStickers[1]!.kind).toBe('upload');

    // Rejects caption on converted sticker
    const badConvertedCaption = await exec.execute({
      callId: 'sm-stk-cap',
      name: 'send_message',
      args: { sticker: 'generated:1', text: 'no caption' },
    });
    expect(badConvertedCaption.turnControl).toBe('continue');
    expect(sentStickers).toHaveLength(2);

    // Codemode exec integration: tools.generate_image returns CallToolResult compatible with content(...).
    const toolset = createPrimaryToolset({
      ...dualDeps,
      kvStore: stores.codemodeStore('primary'),
    });
    cleanups.push(() => toolset.dispose());
    const outerExec = createToolExecutor({
      tools: toolset.tools,
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 8_000,
      logger,
    });
    const cmRes = await outerExec.execute({
      callId: 'cm-ig-1',
      name: 'exec',
      args: 'const r = await tools.generate_image({ prompt: "from codemode" }); content(r.content);',
    });
    expect(cmRes.isError).toBeFalsy();
    expect(cmRes.content.some(p => p.kind === 'image' && p.mimeType === 'image/webp')).toBe(true);
    expect(cmRes.content.filter(p => p.kind === 'text').map(p => p.text).join('')).toContain('"file_id":"generated:3"');
  });

  it('exposes direct forward_messages tool with validation, blocked-user guard, hide_sender, and still_working control', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    stores.events.persistEvent({
      receivedAtMs: 1_000,
      timestampSec: 1,
      utcOffsetMin: 480,
      payload: {
        type: 'message',
        messageId: '101',
        sender: { id: 'u-good', displayName: 'Alice', isBot: false },
        content: [{ type: 'text', text: 'Arc<aea>' }],
        plainText: 'Arc<aea>',
        attachments: [],
      },
    });
    stores.events.persistEvent({
      receivedAtMs: 2_000,
      timestampSec: 2,
      utcOffsetMin: 480,
      payload: {
        type: 'message',
        messageId: '102',
        sender: { id: 'u-blocked', displayName: 'Blocked', isBot: false },
        content: [{ type: 'text', text: 'spam' }],
        plainText: 'spam',
        attachments: [],
      },
    });

    const forwardCalls: Array<{ chatId: string; ids: readonly string[]; dropAuthor?: boolean }> = [];
    const forwardMessages = vi.fn(
      async (
        chatId: string,
        ids: readonly string[],
        options?: { dropAuthor?: boolean },
      ): Promise<ForwardMessagesResult> => {
        forwardCalls.push({ chatId, ids, ...(options?.dropAuthor ? { dropAuthor: true } : {}) });
        return {
          status: 'forwarded',
          messages: ids.map((_id, i) => ({ messageId: String(500 + i), date: 100 + i })),
        };
      },
    );

    const { direct } = createPrimaryToolPartition({
      chatId: '-1001',
      platform: {
        ...makeStubPlatform(),
        forwardMessages,
      },
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      memories: stores.memories,
      stickerPacks: makeStubStickerPacks(),
      runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
      toolsConfig: { banSpammer: false },
      maxToolTextBytes: 8_000,
      blockedUserIds: new Set(['u-blocked']),
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
      logger,
    });

    const exec = createToolExecutor({
      tools: direct,
      toolOutputStore: stores.toolOutputs,
      maxToolTextBytes: 8_000,
      logger,
    });

    // Rejects unknown message ID and blocked user without touching platform.
    const unknown = await exec.execute({ callId: 'f-unk', name: 'forward_messages', args: { message_ids: ['999'] } });
    expect(unknown.turnControl).toBe('continue');
    expect(unknown.content).toMatchObject([{ kind: 'text', text: expect.stringContaining('Unknown message_id') }]);

    const blocked = await exec.execute({ callId: 'f-blk', name: 'forward_messages', args: { message_ids: ['102'] } });
    expect(blocked.turnControl).toBe('continue');
    expect(blocked.content).toMatchObject([{ kind: 'text', text: expect.stringContaining('blocked user') }]);
    expect(forwardMessages).not.toHaveBeenCalled();

    // Default forward preserves author and yields turn; deduplicates repeated IDs.
    const ok = await exec.execute({ callId: 'f-ok', name: 'forward_messages', args: { message_ids: ['101', '101'] } });
    expect(ok.turnControl).toBe('yield');
    expect(forwardCalls[0]).toEqual({ chatId: '-1001', ids: ['101'] });

    // hide_sender + still_working keeps turn active.
    const copy = await exec.execute({
      callId: 'f-copy',
      name: 'forward_messages',
      args: { message_ids: ['101'], hide_sender: true, still_working: true },
    });
    expect(copy.turnControl).toBe('continue');
    expect(forwardCalls[1]).toEqual({ chatId: '-1001', ids: ['101'], dropAuthor: true });

    // Platform rejection returns continue with error detail.
    forwardMessages.mockResolvedValueOnce({
      status: 'rejected',
      reason: 'forwards_restricted',
      message: 'Forwarding messages is restricted in this chat.',
    });
    const restricted = await exec.execute({ callId: 'f-res', name: 'forward_messages', args: { message_ids: ['101'] } });
    expect(restricted.turnControl).toBe('continue');
    expect(restricted.content).toMatchObject([{ kind: 'text', text: expect.stringContaining('forwards_restricted') }]);
  });

  it('caps web_search snippets at 600 chars uniformly and sends maxLength to microsoft-grounding', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      // 1. microsoft-grounding sends maxLength: 600 and preserves concise passages.
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
        webResults: [
          { title: 'Result A', url: 'https://example.com/a', content: 'short passage', lastUpdatedAt: '2026-12-20' },
          { title: 'Result B', url: 'https://example.com/b', content: '😀'.repeat(700) },
        ],
      }), { status: 200 }));

      const msExec = createToolExecutor({
        tools: [createWebSearchTool({ provider: 'microsoft-grounding', apiKey: 'ms-key' })],
        toolOutputStore: stores.toolOutputs,
        maxToolTextBytes: 8_000,
        logger,
      });
      const msRes = await msExec.execute({ callId: 'w1', name: 'web_search', args: { query: 'test query' } });
      const [, msInit] = fetchSpy.mock.calls[0]!;
      expect(JSON.parse(String(msInit?.body))).toEqual({
        query: 'test query',
        maxResults: 5,
        maxLength: 600,
        contentFormat: 'passage',
      });
      const msText = msRes.content.filter(p => p.kind === 'text').map(p => p.text).join('');
      const msParsed = JSON.parse(msText) as { results: Array<{ title: string; snippet: string }> };
      expect(msParsed.results[0]!.snippet).toBe('short passage');
      expect(Array.from(msParsed.results[1]!.snippet)).toHaveLength(601);
      expect(msParsed.results[1]!.snippet.endsWith('…')).toBe(true);

      // 2. exa sends contents.text.maxCharacters: 600.
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
        results: [{ title: 'Exa A', url: 'https://example.com/e', text: 'x'.repeat(900) }],
      }), { status: 200 }));
      const exaExec = createToolExecutor({
        tools: [createWebSearchTool({ provider: 'exa', apiKey: 'exa-key' })],
        toolOutputStore: stores.toolOutputs,
        maxToolTextBytes: 8_000,
        logger,
      });
      const exaRes = await exaExec.execute({ callId: 'w2', name: 'web_search', args: { query: 'exa query' } });
      const [, exaInit] = fetchSpy.mock.calls[1]!;
      expect(JSON.parse(String(exaInit?.body))).toMatchObject({
        query: 'exa query',
        numResults: 5,
        contents: { text: { maxCharacters: 600 } },
      });
      const exaText = exaRes.content.filter(p => p.kind === 'text').map(p => p.text).join('');
      const exaParsed = JSON.parse(exaText) as { results: Array<{ snippet: string }> };
      expect(exaParsed.results[0]!.snippet).toBe(`${'x'.repeat(600)}…`);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
