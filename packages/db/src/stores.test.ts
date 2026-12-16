import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLogg } from '@guiiai/logg';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { createDatabase, runMigrations } from './client';
import { loadCustomEmoji, persistCustomEmoji } from './custom-emojis';
import * as schema from './schema';
import { createStickerPackStore } from './sticker-packs';
import { createChatStores } from './stores';

const logger = createLogg('db-test');

const drizzleDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'drizzle');

const runSqlFile = (sqlite: Database.Database, file: string): void => {
  const sql = readFileSync(resolve(drizzleDir, file), 'utf8');
  for (const stmt of sql.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) sqlite.exec(trimmed);
  }
};

describe('@cahciua/db stores and migrations', () => {
  it('supports ChatWindowStore, AgentSessionStore cascade, ProbeStore, SubagentStore, and customEmojis', () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    // ChatWindowStore lifecycle
    expect(stores.window.load()).toMatchObject({
      chatId: '-1001',
      windowEpochId: 1,
      cursorEventId: 0,
      summary: null,
      lastProcessedEventId: 0,
      offline: false,
    });

    stores.window.advanceLastProcessedEventId(10);
    stores.window.advanceLastProcessedEventId(5); // monotonic — must not move backward
    expect(stores.window.load().lastProcessedEventId).toBe(10);

    const afterCompact = stores.window.advanceWindow({
      cursorEventId: 8,
      summary: 'prior summary',
      modelName: 'gpt-test',
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0 },
    });
    expect(afterCompact).toMatchObject({
      windowEpochId: 2,
      cursorEventId: 8,
      summary: 'prior summary',
      lastProcessedEventId: 10,
    });
    const compactionRow = db.select().from(schema.compactions).all()[0];
    expect(compactionRow?.modelName).toBe('gpt-test');

    stores.window.setOffline();
    expect(stores.window.load().offline).toBe(true);
    stores.window.setOnline(25);
    expect(stores.window.load()).toMatchObject({ offline: false, lastProcessedEventId: 25 });

    const afterClear = stores.window.clearWindow(40);
    expect(afterClear).toMatchObject({
      windowEpochId: 3,
      cursorEventId: 40,
      summary: null,
      lastProcessedEventId: 39,
    });

    // AgentSessionStore + chunk cascade delete
    const primary = stores.session('primary');
    const sess1 = primary.replace({
      backendKind: 'llm:anthropic-messages',
      modelName: 'claude-test',
      systemHash: 'h1',
      turnState: { status: 'running', pendingTools: [{ callId: 'c1', name: 'bash', args: '{}' }] },
    });
    primary.appendChunks(sess1.id, ['chunk-1', 'chunk-2']);
    expect(primary.loadChunks(sess1.id)).toEqual(['chunk-1', 'chunk-2']);
    expect(primary.load()?.turnState).toEqual({
      status: 'running',
      pendingTools: [{ callId: 'c1', name: 'bash', args: '{}' }],
    });

    primary.update(sess1.id, { lastFedCursor: 50, stepCount: 2, turnState: { status: 'idle' } });
    expect(primary.load()).toMatchObject({ lastFedCursor: 50, stepCount: 2, turnState: { status: 'idle' } });

    primary.recordStep({
      backendKind: 'llm:anthropic-messages',
      modelName: 'claude-test',
      requestedAtMs: 1000,
      durationMs: 250,
      fedUpToCursor: 50,
      text: 'hello',
      reasoning: 'thinking',
      toolCalls: [{ callId: 'c1', name: 'bash', args: '{}' }],
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      createdAt: 1250,
    });

    const sess2 = primary.replace({
      backendKind: 'llm:responses',
      modelName: 'gpt-test',
      systemHash: 'h2',
      backendState: '{"previousResponseId":"r1","syncedHistoryCount":0}',
    });
    expect(primary.loadChunks(sess1.id)).toEqual([]);
    expect(primary.load()?.id).toBe(sess2.id);
    // Durable step audit rows survive session replace/clear.
    const stepRows = db.select().from(schema.agentSteps).all();
    expect(stepRows).toHaveLength(1);
    expect(stepRows[0]).toMatchObject({
      chatId: '-1001',
      role: 'primary',
      backendKind: 'llm:anthropic-messages',
      modelName: 'claude-test',
      durationMs: 250,
      fedUpToCursor: 50,
      reasoning: 'thinking',
    });

    // ProbeStore + loadMaxFrozenEventId
    stores.probe.persistLog({
      windowEpochId: 3,
      requestedAtMs: 1000,
      fedUpToEventId: 42,
      decision: 'no_action',
      reason: 'quiet',
      modelName: 'probe-m',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      createdAt: 1000,
    });
    stores.probe.persistLog({
      windowEpochId: 3,
      requestedAtMs: 2000,
      fedUpToEventId: 60,
      decision: 'act',
      modelName: 'probe-m',
      inputTokens: 12,
      outputTokens: 6,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      createdAt: 2000,
    });
    expect(stores.probe.loadCheckpoints(3)).toEqual([42, 60]);

    // SubagentStore atomic create + events
    expect(stores.subagents.nextSubagentId()).toBe('sa-1');
    const sa = stores.subagents.create({
      subagentId: 'sa-1',
      configSnapshot: { backendRef: { kind: 'llm', key: 'primary' }, toolNames: ['bash', 'read_tool_output'] },
      task: 'investigate',
    });
    expect(sa.status).toBe('active');
    expect(stores.subagents.nextSubagentId()).toBe('sa-2');

    const initialEvents = stores.subagents.loadEventsFromId('sa-1');
    expect(initialEvents).toHaveLength(1);
    expect(initialEvents[0]!.payload).toEqual({ type: 'start' });

    stores.subagents.appendEvent('sa-1', { type: 'instruction', message: 'check logs' });
    expect(stores.subagents.loadEventsFromId('sa-1')).toHaveLength(2);

    // Custom emoji ready & error cache
    persistCustomEmoji(db, {
      customEmojiId: 'ce-1',
      status: 'ready',
      thumbnailWebp: 'd2VicA==',
      width: 100,
      height: 100,
      pack: 'CatPack',
      durationSec: 1.5,
      frameTimestamps: [0, 0.5, 1.0, 1.5],
    });
    expect(loadCustomEmoji(db, 'ce-1')).toEqual({
      customEmojiId: 'ce-1',
      status: 'ready',
      thumbnailWebp: 'd2VicA==',
      width: 100,
      height: 100,
      pack: 'CatPack',
      durationSec: 1.5,
      frameTimestamps: [0, 0.5, 1.0, 1.5],
    });

    persistCustomEmoji(db, {
      customEmojiId: 'ce-missing',
      status: 'error',
      pack: 'GonePack',
      error: 'sticker not found',
    });
    expect(loadCustomEmoji(db, 'ce-missing')).toEqual({
      customEmojiId: 'ce-missing',
      status: 'error',
      pack: 'GonePack',
      error: 'sticker not found',
    });
  });

  it('migrates a populated 0005 database losslessly through 0006_clean_room_schema.sql', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    for (const file of [
      '0000_init.sql',
      '0001_avatars.sql',
      '0002_add_subagents.sql',
      '0003_reliability.sql',
      '0004_chat_settings.sql',
      '0005_tool_call_result_parts.sql',
    ]) {
      runSqlFile(sqlite, file);
    }

    // Populate legacy rows across every migrated table
    sqlite.exec(`
      INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_id, sender_id, is_self_sent, payload)
      VALUES
        (1, '-1001', 'message', 1000, 1, 0, 'm1', 'u1', 0, '{"type":"message","messageId":"m1","content":[],"plainText":"hi","attachments":[]}'),
        (2, '-1001', 'message', 2000, 2, 0, 'm2', 'u1', 0, '{"type":"message","messageId":"m2","content":[],"plainText":"yo","attachments":[]}'),
        (3, '-1001', 'message', 3200, 3, 0, 'm3', 'u1', 0, '{"type":"message","messageId":"m3","content":[],"plainText":"after","attachments":[]}'),
        (4, '-2002', 'message', 1000, 1, 0, 'p1', 'u1', 0, '{"type":"message","messageId":"p1","content":[],"plainText":"probe only","attachments":[]}');

      INSERT INTO chat_settings (chat_id, offline, last_processed_event_id, updated_at)
      VALUES ('-1001', 1, 1, 5000);

      INSERT INTO agent_sessions (id, chat_id, role, adapter_kind, model_name, system_hash, cursor_ms, seed_summary, last_fed_event_id, last_input_tokens, interrupted, needs_seed, active, created_at, updated_at)
      VALUES
        (1, '-1001', 'primary', 'llm', 'old-m', 'h', 0, NULL, 2, 500, 0, 0, 0, 1000, 2500),
        (2, '-1001', 'primary', 'llm', 'old-m', 'h', 2000, 'older summary', 0, 0, 0, 1, 1, 3000, 4000),
        (3, '-1001', 'subagent:sa-1', 'llm', 'old-m', 'h', 0, 'sa summary', 10, 100, 0, 0, 1, 1000, 1800);

      INSERT INTO compactions (id, chat_id, from_session_id, to_session_id, old_cursor_ms, new_cursor_ms, summary, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
      VALUES (1, '-1001', 1, 2, 0, 2000, 'older summary', 300, 50, 100, 0, 3000);

      INSERT INTO probe_logs (id, chat_id, requested_at, fed_up_to_event_id, decision, reason, model_name, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
      VALUES
        (1, '-1001', 1500, 1, 'no_action', 'skip', 'p', 10, 2, 0, 0, 1500),
        (2, '-1001', 2500, 2, 'send_message', 'reply', 'p', 12, 3, 0, 0, 2500),
        (3, '-1001', 3500, 3, 'no_action', 'quiet', 'p', 11, 2, 0, 0, 3500),
        (4, '-2002', 1200, 4, 'no_action', 'skip', 'p', 10, 2, 0, 0, 1200);

      INSERT INTO subagents (id, chat_id, subagent_id, status, preset, backend, config_snapshot, task, error_message, compacted_up_to_message_id, created_at, updated_at)
      VALUES
        (1, '-1001', 'sa-1', 'running', NULL, 'primary', '{"backendRef":{"kind":"llm","modelKey":"primary"},"toolNames":["bash"]}', 'check', NULL, 10, 1000, 2000),
        (2, '-1001', 'sa-failed', 'failed', NULL, 'primary', '{"backendRef":{"kind":"llm","modelKey":"primary"},"toolNames":["bash"]}', 'broken', NULL, NULL, 1000, 2000);

      INSERT INTO subagent_messages (id, chat_id, subagent_id, message_type, content, created_at, delivered_at)
      VALUES
        (10, '-1001', 'sa-1', 'task', 'check', 1000, 1000),
        (20, '-1001', 'sa-1', 'instruction', 'also check tests', 1500, NULL);

      INSERT INTO media_descriptions (hash, alt_text, sticker_set_name, created_at)
      VALUES ('abc', 'a cat', 'CatPack', 1000);
    `);

    runSqlFile(sqlite, '0006_clean_room_schema.sql');
    runSqlFile(sqlite, '0007_memories.sql');
    runSqlFile(sqlite, '0008_sticker_packs.sql');

    const db = drizzle(sqlite, { schema });
    const stores = createChatStores(db, '-1001');

    expect(stores.window.load()).toMatchObject({
      chatId: '-1001',
      windowEpochId: 2,
      cursorEventId: 2,
      summary: 'older summary',
      lastProcessedEventId: 3,
      offline: true,
    });
    expect(createChatStores(db, '-2002').window.load()).toMatchObject({
      chatId: '-2002',
      windowEpochId: 1,
      cursorEventId: 0,
      lastProcessedEventId: 4,
    });
    expect(stores.session('primary').load()).toBeNull();
    expect(stores.probe.loadCheckpoints(2)).toEqual([3]);

    const migratedProbes = sqlite.prepare('SELECT id, decision, window_epoch_id FROM probe_logs WHERE chat_id = ? ORDER BY id ASC').all('-1001');
    expect(migratedProbes).toEqual([
      { id: 1, decision: 'no_action', window_epoch_id: 1 },
      { id: 2, decision: 'act', window_epoch_id: 1 },
      { id: 3, decision: 'no_action', window_epoch_id: 2 },
    ]);

    const sa = stores.subagents.load('sa-1');
    expect(sa).toMatchObject({
      status: 'active',
      windowSummary: 'sa summary',
      cursorEventId: 11,
      lastProcessedEventId: 10,
      configSnapshot: {
        backendRef: { kind: 'llm', key: 'primary' },
        toolNames: ['bash'],
      },
    });
    const saFailed = stores.subagents.load('sa-failed');
    expect(saFailed?.status).toBe('failed');
    if (saFailed?.status === 'failed') expect(saFailed.errorMessage).toBe('unknown error');
    const saEvents = stores.subagents.loadEventsFromId('sa-1');
    expect(saEvents.map(e => ({ id: e.id, payload: e.payload }))).toEqual([
      { id: 10, payload: { type: 'start' } },
      { id: 20, payload: { type: 'instruction', message: 'also check tests' } },
    ]);

    const desc = sqlite.prepare('SELECT hash, alt_text FROM media_descriptions WHERE hash = ?').get('abc');
    expect(desc).toEqual({ hash: 'abc', alt_text: 'a cat' });
  });

  it('persists immutable user/chat memory revisions, stamps cross-chat messages, and scopes chat memory by event frontier', () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const chatA = createChatStores(db, '-1001');
    const chatB = createChatStores(db, '-1002');

    const alice = { id: 'u-alice', displayName: 'Alice', username: 'alice', isBot: false };
    const { id: b1 } = chatB.events.persistEvent({
      receivedAtMs: 1_000,
      timestampSec: 1,
      utcOffsetMin: 480,
      payload: { type: 'message', messageId: 'b1', sender: alice, plainText: 'hi', content: [{ type: 'text', text: 'hi' }], attachments: [] },
    });

    // Update Alice's user memory from Chat A; repeated identical save is a no-op.
    const rev1 = chatA.memories.saveUser('u-alice', '[2026-12-16] Writes Rust');
    expect(rev1.changed).toBe(true);
    const noop = chatA.memories.saveUser('u-alice', '[2026-12-16] Writes Rust');
    expect(noop).toEqual({ revisionId: rev1.revisionId, changed: false });
    expect(chatB.memories.readUser('u-alice')).toBe('[2026-12-16] Writes Rust');
    expect(chatB.memories.lookupUserRevision(rev1.revisionId)).toBe('[2026-12-16] Writes Rust');

    // Alice's next message in Chat B automatically receives memoryRevisionId = rev1 without mutating b1.
    const { id: b2 } = chatB.events.persistEvent({
      receivedAtMs: 2_000,
      timestampSec: 2,
      utcOffsetMin: 480,
      payload: { type: 'message', messageId: 'b2', sender: alice, plainText: 'back', content: [{ type: 'text', text: 'back' }], attachments: [] },
    });
    const bEvents = chatB.events.loadEventsFromId(0);
    expect(bEvents.find(e => e.id === b1)?.event.payload).toMatchObject({ sender: { id: 'u-alice' } });
    expect((bEvents.find(e => e.id === b1)?.event.payload as { sender?: { memoryRevisionId?: number } }).sender?.memoryRevisionId).toBeUndefined();
    expect((bEvents.find(e => e.id === b2)?.event.payload as { sender?: { memoryRevisionId?: number } }).sender?.memoryRevisionId).toBe(rev1.revisionId);

    // Chat memory revision recorded after event a1 is invisible at cursor <= a1+1 and visible after tool_call is evicted.
    const { id: a1 } = chatA.events.persistEvent({
      receivedAtMs: 3_000,
      timestampSec: 3,
      utcOffsetMin: 480,
      payload: { type: 'message', messageId: 'a1', sender: alice, plainText: 'remember rule', content: [{ type: 'text', text: 'remember rule' }], attachments: [] },
    });
    const chatRev = chatA.memories.saveChat('[2026-12-16] Friday game night');
    expect(chatRev.changed).toBe(true);
    const { id: aTool } = chatA.events.persistEvent({
      receivedAtMs: 3_100,
      timestampSec: 3,
      utcOffsetMin: 480,
      payload: { type: 'tool_call', callId: 'c1', name: 'edit_memory', args: '{}' },
    });
    expect(chatA.memories.loadChatBeforeEventId(0)).toBeUndefined();
    expect(chatA.memories.loadChatBeforeEventId(a1)).toBeUndefined();
    expect(chatA.memories.loadChatBeforeEventId(aTool)).toBeUndefined();
    expect(chatA.memories.loadChatBeforeEventId(aTool + 1)).toBe('[2026-12-16] Friday game night');
    // Chat B remains isolated from Chat A's group memory.
    expect(chatB.memories.readChat()).toBe('');
  });

  it('persists sticker packs and paginated sheets with recency ordering and frozen window snapshots', () => {
    vi.useFakeTimers();
    try {
      const db = createDatabase(':memory:', logger);
      runMigrations(db, logger);
      const packStore = createStickerPackStore(db);
      const chat = createChatStores(db, '-1001');

      const savePack = (packId: string, nowMs: number, favorite = true) => {
        vi.setSystemTime(nowMs);
        return packStore.saveSynced({
          packId,
          title: `Title ${packId}`,
          remoteHash: 100,
          thumbVersion: 1,
          stickers: [{ index: 1, documentId: `doc-${packId}`, format: 'static', emoji: '🐱' }],
          animatedCount: 0,
          summary: `Summary for ${packId}`,
          sheets: [{ page: 1, width: 1132, height: 360, stickerNumbers: [1], imageWebp: 'AQID' }],
          favorite,
        });
      };

      savePack('pack_a', 1_000);
      savePack('pack_b', 2_000);
      savePack('pack_c', 3_000);
      savePack('group_only', 4_000, false);

      const p1 = packStore.listFavoritesPage({ offset: 0, limit: 2 });
      expect(p1).toMatchObject({ total: 3, skipped: 0, shown: 2, omitted: 1 });
      expect(p1.packs.map(p => p.packId)).toEqual(['pack_c', 'pack_b']);

      const p2 = packStore.listFavoritesPage({ offset: 2, limit: 2 });
      expect(p2).toMatchObject({ total: 3, skipped: 2, shown: 1, omitted: 0 });
      expect(p2.packs.map(p => p.packId)).toEqual(['pack_a']);

      const frozen = chat.window.ensureStickerPacksSnapshot(() => ({
        favorites: p1,
      }));
      expect(frozen.favorites.packs.map(p => p.packId)).toEqual(['pack_c', 'pack_b']);

      vi.setSystemTime(9_000);
      expect(packStore.markUsed('pack_a')).toBe(true);
      vi.setSystemTime(9_500);
      expect(packStore.markUsed('group_only')).toBe(false);
      expect(packStore.listFavoritesPage({ offset: 0, limit: 3 }).packs.map(p => p.packId))
        .toEqual(['pack_a', 'pack_c', 'pack_b']);

      const stillFrozen = chat.window.ensureStickerPacksSnapshot(() => ({
        favorites: { packs: [], total: 0, skipped: 0, shown: 0, omitted: 0 },
      }));
      expect(stillFrozen.favorites.packs.map(p => p.packId)).toEqual(['pack_c', 'pack_b']);

      chat.window.advanceWindow({
        cursorEventId: 10,
        summary: 'compacted',
        modelName: 'gpt-test',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
      expect(chat.window.load().stickerPacksSnapshot).toBeNull();
      expect(packStore.loadSheet('pack_a', 1)).toEqual({
        page: 1,
        width: 1132,
        height: 360,
        stickerNumbers: [1],
        imageWebp: 'AQID',
      });
      expect(() => packStore.saveSynced({
        packId: 'empty_pack',
        title: 'Empty',
        remoteHash: 1,
        stickers: [],
        animatedCount: 0,
        summary: 'none',
        sheets: [],
      })).toThrow();
      expect(() => packStore.listFavoritesPage({ offset: -1, limit: 5 })).toThrow(RangeError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('migrates legacy ChatUser rank fields to tag across all nested event payload paths in 0010_user_tag.sql', () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);

    const insertRaw = (id: number, type: string, payload: unknown) => {
      db.$client.prepare(
        'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, is_self_sent, payload) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
      ).run(id, '-1001', type, id * 1000, id, 480, JSON.stringify(payload));
    };

    insertRaw(1, 'message', {
      type: 'message',
      messageId: '1',
      sender: { id: 'u1', displayName: 'Alice', isBot: false, rank: '群主', role: 'creator' },
      content: [],
      plainText: 'hi',
      attachments: [],
      forwardInfo: { sender: { id: 'u2', displayName: 'Bob', isBot: false, rank: '转发者' } },
      externalReply: { origin: { sender: { id: 'u3', displayName: 'Carol', isBot: false, rank: '外群' } } },
      initialReactions: [
        { reaction: { kind: 'emoji', emoji: '👍' }, actor: { id: 'u4', displayName: 'Dave', isBot: false, rank: '点赞人' } },
        { reaction: { kind: 'emoji', emoji: '🔥' }, count: 2 },
      ],
    });
    insertRaw(2, 'edit', {
      type: 'edit',
      messageId: '1',
      sender: { id: 'u1', displayName: 'Alice', isBot: false, rank: '编辑者' },
      content: [],
      plainText: 'edited',
      attachments: [],
    });
    insertRaw(3, 'chat_profile', {
      type: 'chat_profile',
      origin: 'live',
      actor: { id: 'u1', displayName: 'Alice', isBot: false, rank: '操作者' },
      profile: {
        title: 'Group',
        pinnedMessage: {
          messageId: '1',
          sender: { id: 'u5', displayName: 'Eve', isBot: false, rank: '置顶作者' },
          plainText: 'pinned',
        },
      },
    });
    insertRaw(4, 'service', {
      type: 'service',
      actor: { id: 'u1', displayName: 'Alice', isBot: false, rank: '邀请人' },
      action: {
        action: 'members_joined',
        members: [
          { id: 'u6', displayName: 'Frank', isBot: false },
          { id: 'u7', displayName: 'Grace', isBot: false, rank: '新人' },
        ],
      },
    });
    insertRaw(5, 'service', {
      type: 'service',
      action: {
        action: 'member_left',
        member: { id: 'u8', displayName: 'Heidi', isBot: false, rank: '老成员' },
      },
    });
    insertRaw(6, 'reaction', {
      type: 'reaction',
      messageId: '1',
      added: [
        { reaction: { kind: 'emoji', emoji: '❤️' }, actor: { id: 'u9', displayName: 'Ivan', isBot: false, rank: '加反应' } },
        { reaction: { kind: 'emoji', emoji: '🎉' }, actor: { id: 'u10', displayName: 'Judy', isBot: false } },
      ],
      removed: [
        { reaction: { kind: 'emoji', emoji: '👎' }, actor: { id: 'u11', displayName: 'Ken', isBot: false, rank: '删反应' } },
      ],
    });

    runSqlFile(db.$client, '0010_user_tag.sql');
    // Re-running must be a lossless no-op.
    runSqlFile(db.$client, '0010_user_tag.sql');

    const rows = db.$client.prepare('SELECT id, payload FROM events ORDER BY id').all() as Array<{ id: number; payload: string }>;
    for (const row of rows) {
      expect(row.payload).not.toContain('"rank"');
    }

    const byId = new Map(rows.map(r => [r.id, JSON.parse(r.payload) as Record<string, unknown>]));
    expect(byId.get(1)).toMatchObject({
      sender: { id: 'u1', tag: '群主', role: 'creator' },
      forwardInfo: { sender: { id: 'u2', tag: '转发者' } },
      externalReply: { origin: { sender: { id: 'u3', tag: '外群' } } },
      initialReactions: [
        { reaction: { kind: 'emoji', emoji: '👍' }, actor: { id: 'u4', tag: '点赞人' } },
        { reaction: { kind: 'emoji', emoji: '🔥' }, count: 2 },
      ],
    });
    expect(byId.get(2)).toMatchObject({ sender: { id: 'u1', tag: '编辑者' } });
    expect(byId.get(3)).toMatchObject({
      actor: { id: 'u1', tag: '操作者' },
      profile: { pinnedMessage: { sender: { id: 'u5', tag: '置顶作者' } } },
    });
    expect(byId.get(4)).toMatchObject({
      actor: { id: 'u1', tag: '邀请人' },
      action: {
        action: 'members_joined',
        members: [
          { id: 'u6', displayName: 'Frank', isBot: false },
          { id: 'u7', displayName: 'Grace', isBot: false, tag: '新人' },
        ],
      },
    });
    expect(byId.get(5)).toMatchObject({
      action: { action: 'member_left', member: { id: 'u8', tag: '老成员' } },
    });
    expect(byId.get(6)).toMatchObject({
      added: [
        { actor: { id: 'u9', tag: '加反应' } },
        { actor: { id: 'u10', displayName: 'Judy' } },
      ],
      removed: [{ actor: { id: 'u11', tag: '删反应' } }],
    });
  });
});
