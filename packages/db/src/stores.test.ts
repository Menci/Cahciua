import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ChatDbQueryError, imageCacheKey } from '@cahciua/contracts';
import type { JsonValue } from '@cahciua/contracts';
import { createLogg } from '@guiiai/logg';
import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { createDatabase, runMigrations } from './client';
import { loadCustomEmoji, persistCustomEmoji } from './custom-emojis';
import { loadMediaBlob, persistMediaBlob } from './media-blobs';
import { createPlatformStore } from './platform-store';
import * as schema from './schema';
import { createStickerPackStore } from './sticker-packs';
import { createChatStores, createSqliteCodemodeStore } from './stores';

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

    // SubagentStore lifecycle
    const sa = stores.subagents.create({
      agentPath: '/root/worker',
      parentPath: '/root',
      depth: 1,
      configSnapshot: { backendRef: { kind: 'llm', key: 'primary' }, toolNames: ['bash', 'read_tool_output'] },
      initialTask: 'investigate',
    });
    expect(sa.agentPath).toBe('/root/worker');
    expect(sa.parentPath).toBe('/root');
    expect(sa.depth).toBe(1);
    expect(sa.retiredAt).toBeNull();
    expect(stores.subagents.loadAllLive()).toHaveLength(1);
    expect(stores.subagents.loadLive('/root/worker')?.id).toBe(sa.id);

    const initialEvents = stores.subagents.loadEventsFromId(sa.id);
    expect(initialEvents).toHaveLength(1);
    expect(initialEvents[0]!.subagentRowId).toBe(sa.id);
    expect(initialEvents[0]!.payload).toEqual({
      type: 'agent_message',
      fromAgentPath: '/root',
      messageType: 'task',
      content: 'investigate',
    });

    stores.subagents.appendEvent(sa.id, {
      type: 'agent_message',
      fromAgentPath: '/root',
      messageType: 'message',
      content: 'check logs',
    });
    expect(stores.subagents.loadEventsFromId(sa.id)).toHaveLength(2);

    const retired = stores.subagents.retireAllLive(9999);
    expect(retired).toHaveLength(1);
    expect(retired[0]!.id).toBe(sa.id);
    expect(retired[0]!.retiredAt).toBe(9999);
    expect(stores.subagents.loadAllLive()).toEqual([]);
    expect(stores.subagents.loadLive('/root/worker')).toBeNull();
    expect(stores.subagents.loadById(sa.id).retiredAt).toBe(9999);
    expect(stores.subagents.loadEventsFromId(sa.id)).toHaveLength(2);

    const sa2 = stores.subagents.create({
      agentPath: '/root/worker',
      parentPath: '/root',
      depth: 1,
      configSnapshot: { backendRef: { kind: 'llm', key: 'primary' }, toolNames: ['bash'] },
      initialTask: 'second run',
    });
    expect(sa2.id).not.toBe(sa.id);
    expect(stores.subagents.loadLive('/root/worker')?.id).toBe(sa2.id);
    expect(stores.subagents.loadEventsFromId(sa2.id)).toHaveLength(1);
    expect(stores.subagents.loadEventsFromId(sa.id)).toHaveLength(2);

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
    const db = createDatabase(':memory:', logger);
    const sqlite = db.$client;
    sqlite.pragma('foreign_keys = OFF');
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
    runSqlFile(sqlite, '0009_agent_steps.sql');
    runSqlFile(sqlite, '0010_user_tag.sql');
    runSqlFile(sqlite, '0011_drop_legacy_archive.sql');
    runSqlFile(sqlite, '0012_media_blobs.sql');
    runSqlFile(sqlite, '0013_events_query_indexes.sql');
    runSqlFile(sqlite, '0014_codemode_store.sql');
    runSqlFile(sqlite, '0015_generated_images.sql');

    sqlite.exec(`
      INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, is_self_sent, payload)
      VALUES
        (5, '-1001', 'agent_message', 4000, 4, 0, 0, '{"type":"agent_message","fromAgentId":"sa-1","messageType":"update","content":"halfway","final":false}'),
        (6, '-1001', 'agent_message', 5000, 5, 0, 0, '{"type":"agent_message","fromAgentId":"sa-1","messageType":"result","content":"finished","final":true}');
    `);

    runSqlFile(sqlite, '0016_subagent_tree.sql');
    sqlite.pragma('foreign_keys = ON');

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

    expect(stores.subagents.loadAllLive()).toEqual([]);
    const retiredSubagents = sqlite
      .prepare('SELECT id, agent_path, parent_path, depth, retired_at FROM subagents WHERE chat_id = ? ORDER BY id ASC')
      .all('-1001');
    expect(retiredSubagents).toEqual([
      { id: 1, agent_path: '/root/sa_1', parent_path: '/root', depth: 1, retired_at: 2000 },
      { id: 2, agent_path: '/root/sa_failed', parent_path: '/root', depth: 1, retired_at: 2000 },
    ]);
    const preservedSubagentEvents = stores.subagents.loadEventsFromId(1);
    expect(preservedSubagentEvents).toHaveLength(2);
    expect(preservedSubagentEvents.map(e => ({ agentPath: e.agentPath, payload: e.payload }))).toEqual([
      {
        agentPath: '/root/sa_1',
        payload: { type: 'agent_message', fromAgentPath: '/root', messageType: 'task', content: 'check' },
      },
      {
        agentPath: '/root/sa_1',
        payload: { type: 'agent_message', fromAgentPath: '/root', messageType: 'message', content: 'also check tests' },
      },
    ]);
    const migratedAgentEvents = stores.events.loadEventsFromId(5);
    expect(migratedAgentEvents.map(e => e.event.payload)).toEqual([
      { type: 'agent_message', fromAgentPath: '/root/sa_1', messageType: 'message', content: 'halfway' },
      { type: 'agent_message', fromAgentPath: '/root/sa_1', messageType: 'result', content: 'finished' },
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

  it('deduplicates binary media_blobs and migrates inline thumbnailWebp losslessly via 0012_media_blobs.sql', () => {
    const db = createDatabase(':memory:', logger);
    for (const file of [
      '0000_init.sql',
      '0001_avatars.sql',
      '0002_add_subagents.sql',
      '0003_reliability.sql',
      '0004_chat_settings.sql',
      '0005_tool_call_result_parts.sql',
      '0006_clean_room_schema.sql',
      '0007_memories.sql',
      '0008_sticker_packs.sql',
      '0009_agent_steps.sql',
      '0010_user_tag.sql',
      '0011_drop_legacy_archive.sql',
    ]) {
      runSqlFile(db.$client, file);
    }

    const bytesA = Buffer.from('webp-bytes-alpha');
    const bytesB = Buffer.from('webp-bytes-beta');
    const bytesC = Buffer.from('webp-bytes-gamma');
    const hashA = imageCacheKey(bytesA);
    const hashB = imageCacheKey(bytesB);
    const hashC = imageCacheKey(bytesC);

    const insertEvent = (id: number, type: string, payload: unknown) => {
      db.$client.prepare(
        'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, is_self_sent, payload) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
      ).run(id, '-1001', type, id * 1000, id, 0, JSON.stringify(payload));
    };

    // 12 attachments to verify numeric array ordering (index 10/11 stay after index 9) + duplicate + empty thumbnailWebp.
    const twelveAttachments = Array.from({ length: 12 }, (_, idx) => {
      if (idx === 0 || idx === 11)
        return { type: 'photo', fileName: `p-${idx}.jpg`, thumbnailWebp: bytesA.toString('base64') };
      if (idx === 2)
        return { type: 'photo', fileName: `p-${idx}.jpg`, thumbnailWebp: '' };
      if (idx === 10)
        return { type: 'sticker', fileName: `p-${idx}.webp`, thumbnailWebp: bytesB.toString('base64') };
      return { type: 'document', fileName: `d-${idx}.bin` };
    });

    insertEvent(1, 'message', {
      type: 'message',
      messageId: 'm1',
      plainText: 'album',
      content: [],
      attachments: twelveAttachments,
      linkPreviews: [
        { url: 'https://example.com/1', title: 'One', image: { width: 200, height: 100, thumbnailWebp: bytesA.toString('base64') } },
        { url: 'https://example.com/2', title: 'NoImg' },
      ],
    });
    insertEvent(2, 'message_enrich', {
      type: 'message_enrich',
      messageId: 'm1',
      linkPreviews: [
        { url: 'https://example.com/3', image: { width: 300, height: 200, thumbnailWebp: bytesB.toString('base64') } },
      ],
    });
    insertEvent(3, 'tool_call', {
      type: 'tool_call',
      callId: 'c1',
      name: 'read_image',
      args: '{}',
      result: [
        { type: 'text', text: '<image>' },
        { type: 'image', thumbnailWebp: bytesC.toString('base64'), detail: 'high' },
        { type: 'text', text: '</image>' },
      ],
    });

    db.$client.prepare(
      'INSERT INTO subagents (chat_id, subagent_id, status, config_snapshot, task, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('-1001', 'sa-1', 'active', '{}', 'inspect', 1000, 1000);
    db.$client.prepare(
      'INSERT INTO subagent_events (id, chat_id, subagent_id, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(1, '-1001', 'sa-1', JSON.stringify({
      type: 'tool_call',
      callId: 'sc1',
      name: 'read_image',
      args: '{}',
      result: [
        { type: 'image', thumbnailWebp: bytesC.toString('base64') },
      ],
    }), 2000);

    runSqlFile(db.$client, '0012_media_blobs.sql');

    // Exactly 3 deduplicated binary blobs exist with matching SHA-256 keys and exact bytes.
    const blobCount = db.$client.prepare('SELECT COUNT(*) AS n FROM media_blobs').get() as { n: number };
    expect(blobCount.n).toBe(3);
    expect(loadMediaBlob(db, hashA)?.equals(bytesA)).toBe(true);
    expect(loadMediaBlob(db, hashB)?.equals(bytesB)).toBe(true);
    expect(loadMediaBlob(db, hashC)?.equals(bytesC)).toBe(true);
    expect(loadMediaBlob(db, 'missing-hash')).toBeNull();

    // Runtime persistMediaBlob is idempotent and deduplicates against migrated rows.
    expect(persistMediaBlob(db, bytesA)).toBe(hashA);
    expect((db.$client.prepare('SELECT COUNT(*) AS n FROM media_blobs').get() as { n: number }).n).toBe(3);

    const eventRows = db.$client.prepare('SELECT id, payload FROM events ORDER BY id').all() as Array<{ id: number; payload: string }>;
    for (const row of eventRows)
      expect(row.payload).not.toContain('thumbnailWebp');

    const msg1 = JSON.parse(eventRows[0]!.payload) as {
      attachments: Array<{ fileName: string; thumbnailHash?: string }>;
      linkPreviews: Array<{ url: string; image?: { thumbnailHash?: string } }>;
    };
    expect(msg1.attachments.map(a => a.fileName)).toEqual(Array.from({ length: 12 }, (_, idx) => (
      idx === 0 || idx === 2 || idx === 11 ? `p-${idx}.jpg` : idx === 10 ? 'p-10.webp' : `d-${idx}.bin`
    )));
    expect(msg1.attachments[0]!.thumbnailHash).toBe(hashA);
    expect(msg1.attachments[2]!.thumbnailHash).toBeUndefined();
    expect(msg1.attachments[10]!.thumbnailHash).toBe(hashB);
    expect(msg1.attachments[11]!.thumbnailHash).toBe(hashA);
    expect(msg1.linkPreviews[0]!.image?.thumbnailHash).toBe(hashA);
    expect(msg1.linkPreviews[1]!.image).toBeUndefined();

    const lp2 = JSON.parse(eventRows[1]!.payload) as { linkPreviews: Array<{ image?: { thumbnailHash?: string } }> };
    expect(lp2.linkPreviews[0]!.image?.thumbnailHash).toBe(hashB);

    const tc3 = JSON.parse(eventRows[2]!.payload) as { result: Array<{ type: string; thumbnailHash?: string; detail?: string }> };
    expect(tc3.result).toEqual([
      { type: 'text', text: '<image>' },
      { type: 'image', thumbnailHash: hashC, detail: 'high' },
      { type: 'text', text: '</image>' },
    ]);

    const saRow = db.$client.prepare('SELECT payload FROM subagent_events WHERE id = 1').get() as { payload: string };
    expect(saRow.payload).not.toContain('thumbnailWebp');
    expect(JSON.parse(saRow.payload)).toMatchObject({
      result: [{ type: 'image', thumbnailHash: hashC }],
    });
  });

  it('runs isolated read-only chat SQL over messages/events views with row-level security, attack blocking, indexes, and timeout', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'chat-db-query-test-'));
    const dbFile = join(tmpDir, 'test.db');
    try {
      const db = createDatabase(dbFile, logger);
      runMigrations(db, logger);

      // Verify composite query indexes created by migration 0013
      const idxNames = (db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'").all() as Array<{ name: string }>)
        .map(r => r.name);
      expect(idxNames).toEqual(expect.arrayContaining([
        'events_chat_type_message_idx',
        'events_chat_type_sender_id_idx',
        'events_chat_type_timestamp_idx',
      ]));

      const chatA = createChatStores(db, '-1001');
      const chatB = createChatStores(db, '-1002');

      chatA.events.persistEvent({
        receivedAtMs: 1_700_000_001_000,
        timestampSec: 1_700_000_001,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm1',
          sender: { id: 'u1', displayName: 'Alice', contactName: 'Ali', username: 'alice', isBot: false, tag: 'VIP' },
          plainText: 'hello deepseek world',
          content: [{ type: 'text', text: 'hello deepseek world' }],
          attachments: [{ type: 'photo', width: 100, height: 100 }],
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 1_700_000_002_000,
        timestampSec: 1_700_000_002,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm2',
          sender: { id: 'u-blocked', displayName: 'BlockedUser', isBot: false },
          plainText: 'should never appear',
          content: [{ type: 'text', text: 'should never appear' }],
          attachments: [],
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 1_700_000_003_000,
        timestampSec: 1_700_000_003,
        utcOffsetMin: 480,
        payload: {
          type: 'edit',
          messageId: 'm1',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: 'hello deepseek world (edited)',
          content: [{ type: 'text', text: 'hello deepseek world (edited)' }],
          attachments: [],
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 1_700_000_004_000,
        timestampSec: 1_700_000_004,
        utcOffsetMin: 480,
        payload: {
          type: 'tool_call',
          callId: 'c1',
          name: 'bash',
          args: '{"command":"ls"}',
          result: [{ type: 'text', text: 'ok' }],
        },
      });
      chatB.events.persistEvent({
        receivedAtMs: 1_700_000_005_000,
        timestampSec: 1_700_000_005,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm99',
          sender: { id: 'u2', displayName: 'Bob', isBot: false },
          plainText: 'secret other chat message',
          content: [{ type: 'text', text: 'secret other chat message' }],
          attachments: [],
        },
      });

      const blocked = new Set(['u-blocked']);

      // 1. messages view projection (reflecting latest edit) + cross-chat & blocked-user isolation
      const msgRes = await chatA.events.querySql(
        'SELECT message_id, sender_name, sender_contact_name, sender_username, sender_tag, text, is_edited, is_deleted, attachment_count, sent_at FROM messages ORDER BY event_id ASC',
        { blockedUserIds: blocked },
      );
      expect(msgRes.columns).toEqual([
        'message_id', 'sender_name', 'sender_contact_name', 'sender_username',
        'sender_tag', 'text', 'is_edited', 'is_deleted', 'attachment_count', 'sent_at',
      ]);
      expect(msgRes.rows).toHaveLength(1);
      expect(msgRes.rows[0]!.slice(0, 9)).toEqual([
        'm1', 'Alice', 'Ali', 'alice', 'VIP', 'hello deepseek world (edited)', 1, 0, 1,
      ]);
      expect(msgRes.rows[0]![9]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(msgRes.truncated).toBe(false);

      // 2. events view, non-recursive CTE, and json_each over attachments_json
      const evRes = await chatA.events.querySql(
        'WITH recent AS (SELECT id, type, message_id FROM events ORDER BY id ASC) SELECT type, COUNT(*) AS c FROM recent GROUP BY type ORDER BY type',
        { blockedUserIds: blocked },
      );
      expect(evRes.rows).toEqual([['edit', 1], ['message', 1], ['tool_call', 1]]);

      const jsonRes = await chatA.events.querySql(
        "SELECT m.message_id, json_extract(a.value, '$.type') AS att_type FROM messages m, json_each(m.attachments_json) a",
        { blockedUserIds: blocked },
      );
      expect(jsonRes.rows).toEqual([['m1', 'photo']]);

      // 3. Streaming maxRows truncation
      const truncRes = await chatA.events.querySql('SELECT id FROM events ORDER BY id ASC', {
        blockedUserIds: blocked,
        maxRows: 2,
      });
      expect(truncRes.rows).toHaveLength(2);
      expect(truncRes.truncated).toBe(true);

      // 4. All security attack vectors are denied with ChatDbQueryError('unauthorized')
      const attacks = [
        'SELECT * FROM main.events LIMIT 1',
        'WITH messages AS (SELECT * FROM main.events) SELECT * FROM messages LIMIT 1',
        'WITH events AS (SELECT * FROM main.events) SELECT * FROM events LIMIT 1',
        'SELECT * FROM sqlite_master',
        'SELECT * FROM sqlite_temp_master',
        'SELECT * FROM chat_windows LIMIT 1',
        'PRAGMA table_info(events)',
        "ATTACH DATABASE ':memory:' AS x",
        'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT * FROM c LIMIT 5',
        'SELECT zeroblob(1000000000)',
        "SELECT printf('%999999999s', 'a')",
        'DELETE FROM events WHERE id = 1',
        'DELETE FROM main.events WHERE id = 1',
      ];
      for (const attack of attacks) {
        await expect(chatA.events.querySql(attack)).rejects.toMatchObject({
          name: 'ChatDbQueryError',
          kind: 'unauthorized',
        });
      }

      // 5. Invalid SQL returns ChatDbQueryError('invalid_sql')
      await expect(chatA.events.querySql('SELECT nonexistent_col FROM messages')).rejects.toMatchObject({
        name: 'ChatDbQueryError',
        kind: 'invalid_sql',
      });

      // 6. Verify :memory: databases run through the exact same isolated worker path
      const memDb = createDatabase(':memory:', logger);
      runMigrations(memDb, logger);
      const memChat = createChatStores(memDb, '-2001');
      memChat.events.persistEvent({
        receivedAtMs: 1_000,
        timestampSec: 1,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: 'mem1',
          sender: { id: 'u1', displayName: 'MemUser', isBot: false },
          plainText: 'in memory ok',
          content: [{ type: 'text', text: 'in memory ok' }],
          attachments: [],
        },
      });
      const memRes = await memChat.events.querySql('SELECT message_id, text FROM messages');
      expect(memRes.rows).toEqual([['mem1', 'in memory ok']]);
      await expect(memChat.events.querySql('SELECT * FROM main.events')).rejects.toBeInstanceOf(ChatDbQueryError);
      memDb.$client.close();

      // 7. Hard timeout terminates runaway Cartesian join cleanly
      for (let i = 10; i < 90; i++) {
        chatA.events.persistEvent({
          receivedAtMs: 1_700_000_000_000 + i * 1_000,
          timestampSec: 1_700_000_000 + i,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: `m${i}`,
            plainText: `row ${i}`,
            content: [{ type: 'text', text: `row ${i}` }],
            attachments: [],
          },
        });
      }
      await expect(chatA.events.querySql(
        'SELECT COUNT(*) FROM messages a, messages b, messages c, messages d, messages e',
        { timeoutMs: 500 },
      )).rejects.toMatchObject({
        name: 'ChatDbQueryError',
        kind: 'timeout',
      });

      db.$client.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists codemode_store across compactions, clears primary on clearWindow, enforces true read/write LRU, and isolates concurrent snapshots', () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const primaryStore = stores.codemodeStore('primary');
    const subagentStore = stores.codemodeStore('subagent:sa-1');

    const readKey = (store: ReturnType<typeof stores.codemodeStore>, key: string): JsonValue | undefined => {
      const snap = store.openSnapshot();
      try {
        return snap.get(key);
      } finally {
        snap.close();
      }
    };

    primaryStore.commit(new Map<string, JsonValue>([
      ['items', [1, 2, 3]],
      ['note', 'before-compact'],
    ]));
    subagentStore.commit(new Map<string, JsonValue>([
      ['sa_key', { ok: true }],
    ]));

    expect(readKey(primaryStore, 'items')).toEqual([1, 2, 3]);
    expect(readKey(subagentStore, 'sa_key')).toEqual({ ok: true });

    // Compaction preserves codemode_store so sliding-window verbatim store() calls remain loadable.
    stores.window.advanceWindow({
      cursorEventId: 10,
      summary: 'compacted',
      modelName: 'gpt-test',
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    expect(readKey(primaryStore, 'items')).toEqual([1, 2, 3]);
    expect(readKey(primaryStore, 'note')).toBe('before-compact');
    expect(readKey(subagentStore, 'sa_key')).toEqual({ ok: true });

    // Concurrent-cell copy-on-write snapshot isolation: snapA opened before commit sees pre-commit values.
    const snapA = primaryStore.openSnapshot();
    primaryStore.commit(new Map<string, JsonValue>([
      ['note', 'mutated'],
      ['added', 42],
    ]));
    expect(snapA.get('note')).toBe('before-compact');
    expect(snapA.get('added')).toBeUndefined();
    snapA.close();
    expect(readKey(primaryStore, 'note')).toBe('mutated');
    expect(readKey(primaryStore, 'added')).toBe(42);

    // /clear clears primary store without touching subagent scopes.
    stores.window.clearWindow(20);
    expect(readKey(primaryStore, 'items')).toBeUndefined();
    expect(readKey(primaryStore, 'note')).toBeUndefined();
    expect(readKey(subagentStore, 'sa_key')).toEqual({ ok: true });

    subagentStore.clear();
    expect(readKey(subagentStore, 'sa_key')).toBeUndefined();

    // True read/write LRU eviction: reading 'a' refreshes its recency ahead of 'b' even without writing.
    const lruStore = createSqliteCodemodeStore(db, '-1001', 'lru-test', { maxKeys: 2 });
    lruStore.commit(new Map<string, JsonValue>([['a', 1]]));
    lruStore.commit(new Map<string, JsonValue>([['b', 2]]));
    // Read-only commit touching 'a' refreshes last_accessed_at of 'a' above 'b'.
    lruStore.commit(new Map(), new Set(['a']));
    // Inserting 'c' evicts 'b' (least recently accessed), retaining 'a' and 'c'.
    lruStore.commit(new Map<string, JsonValue>([['c', 3]]));
    expect(readKey(lruStore, 'a')).toBe(1);
    expect(readKey(lruStore, 'b')).toBeUndefined();
    expect(readKey(lruStore, 'c')).toBe(3);
  });

  it('persists and chat-scopes lossless generated images in generated_images', () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const chatA = createChatStores(db, '-1001');
    const chatB = createChatStores(db, '-1002');

    const payload = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
    const saved = chatA.generatedImages.save({
      model: 'gpt-image-2.6',
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
      hasAlpha: true,
      data: payload,
    });
    expect(saved.id).toBeGreaterThan(0);
    expect(saved.byteLength).toBe(payload.byteLength);

    const loaded = chatA.generatedImages.load(saved.id);
    expect(loaded).toMatchObject({
      id: saved.id,
      model: 'gpt-image-2.6',
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
      hasAlpha: true,
      byteLength: payload.byteLength,
    });
    expect(loaded?.data.equals(payload)).toBe(true);

    // Chat isolation: another chat cannot load chat A's generated image.
    expect(chatB.generatedImages.load(saved.id)).toBeNull();
    expect(chatA.generatedImages.load(999_999)).toBeNull();
  });

  it('loads forward source snapshot with latest edited content and original sender/forwardInfo', () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const platform = createPlatformStore(db);

    platform.persistEvent({
      chatId: '-1001',
      receivedAtMs: 1_000,
      timestampSec: 1,
      utcOffsetMin: 480,
      payload: {
        type: 'message',
        messageId: '42',
        sender: { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false },
        content: [{ type: 'text', text: 'original' }],
        plainText: 'original',
        attachments: [{ type: 'photo', width: 800, height: 600, thumbnailHash: 'thumb-1' }],
        forwardInfo: { fromUserId: 'u0', senderName: 'OriginalAuthor' },
      },
    });
    platform.persistEvent({
      chatId: '-1001',
      receivedAtMs: 2_000,
      timestampSec: 2,
      utcOffsetMin: 480,
      payload: {
        type: 'edit',
        messageId: '42',
        content: [{ type: 'text', text: 'edited' }],
        plainText: 'edited',
        attachments: [{ type: 'photo', width: 800, height: 600, thumbnailHash: 'thumb-1' }],
      },
    });

    const source = platform.loadForwardSource('-1001', '42');
    expect(source).toMatchObject({
      plainText: 'edited',
      sender: { id: 'u1', displayName: 'Alice' },
      forwardInfo: { fromUserId: 'u0', senderName: 'OriginalAuthor' },
      attachments: [{ type: 'photo', thumbnailHash: 'thumb-1' }],
    });
    expect(platform.loadForwardSource('-1001', '999')).toBeUndefined();
  });
});
