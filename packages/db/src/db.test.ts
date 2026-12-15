import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  appendAgentSessionEntries,
  createAgentSessionRecord,
  loadActiveAgentSession,
  loadAgentSessionEntries,
} from './agent-sessions';
import { loadAvatar, persistAvatar } from './avatars';
import { createDatabase, runMigrations } from './client';
import { loadLatestCompaction } from './compactions';
import {
  loadEvents,
  loadEventsByMessageIds,
  loadLatestChatProfile,
  loadLatestEventContent,
  persistEvent,
} from './events';
import { loadMediaDescription, persistMediaDescription } from './media';
import { persistMessage } from './messages';
import { migrateV2ToV3 } from './migrate-v3';
import { findModerationAuthor, loadModerationMessageIds } from './moderation';
import { createPlatformStore } from './platform-store';
import { loadLatestProcessedEventId, loadProbeCheckpoints, persistProbeLog } from './probe-logs';
import { messages, users } from './schema';
import {
  createAgentSessionStore,
  createChatSettingsStore,
  createCompactionStore,
  createEventStore,
  createProbeStore,
  createSubagentStore,
  createToolOutputStore,
} from './stores';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('db-test');
const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'cahciua-db-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('@cahciua/db v3 schema & persistence', () => {
  it('archives old agent_sessions on new session creation, round-trips JSON entries synchronously, merges isSelfSent echoes, and supports moderation queries', () => {
    const dir = makeTempDir();
    const db = createDatabase(join(dir, 'v3.db'), logger);
    try {
      runMigrations(db, logger);

      const s1 = createAgentSessionRecord(db, {
        chatId: '-1001',
        role: 'primary',
        adapterKind: 'llm:openai-responses',
        modelName: 'gpt-5',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 10,
        lastInputTokens: 45_000,
        interrupted: false,
        needsSeed: false,
      });

      appendAgentSessionEntries(db, s1.id, [{
        modelName: 'input',
        entry: { role: 'user', content: [{ type: 'input_text', text: 'pic' }] },
      }]);
      appendAgentSessionEntries(db, s1.id, [{
        modelName: 'gpt-5',
        entry: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'nice' }] },
      }]);
      const loadedEntries = loadAgentSessionEntries(db, s1.id);
      expect(loadedEntries).toEqual([
        {
          modelName: 'input',
          entry: { role: 'user', content: [{ type: 'input_text', text: 'pic' }] },
        },
        {
          modelName: 'gpt-5',
          entry: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'nice' }] },
        },
      ]);

      const s2 = createAgentSessionRecord(db, {
        chatId: '-1001',
        role: 'primary',
        adapterKind: 'llm:openai-responses',
        modelName: 'gpt-5',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 2000,
        seedSummary: 'summary',
        lastFedEventId: 0,
        lastInputTokens: 0,
        interrupted: false,
        needsSeed: true,
      });
      expect(s2.id).toBeGreaterThan(s1.id);
      expect(loadActiveAgentSession(db, '-1001')?.id).toBe(s2.id);
      expect(loadActiveAgentSession(db, '-1001')?.lastInputTokens).toBe(0);

      const synth = persistEvent(db, {
        chatId: '-1001',
        receivedAtMs: 1000,
        timestampSec: 1,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '77',
          sender: { id: 'bot1', displayName: 'Bot', isBot: true },
          content: [{ type: 'text', text: 'draft' }],
          plainText: 'draft',
          attachments: [],
          isSelfSent: true,
        },
      });
      const echo = persistEvent(db, {
        chatId: '-1001',
        receivedAtMs: 2500,
        timestampSec: 2,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '77',
          sender: { id: 'bot1', displayName: 'Bot', isBot: true },
          content: [{ type: 'text', text: 'authoritative' }],
          plainText: 'authoritative',
          attachments: [],
        },
      });
      expect(echo).toEqual({ id: synth.id, deduplicatedEcho: true });

      // Reverse-order echo race: userbot echo arrives before synthetic self-sent RPC resolves.
      persistMessage(db, { chatId: '-1001', messageId: '78', date: 3, text: 'echo authoritative', raw: { ok: true } });
      const echoFirst = persistEvent(db, {
        chatId: '-1001',
        receivedAtMs: 2600,
        timestampSec: 3,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '78',
          sender: { id: 'bot1', displayName: 'Bot', isBot: true },
          content: [{ type: 'text', text: 'echo authoritative' }],
          plainText: 'echo authoritative',
          attachments: [],
        },
      });
      persistMessage(db, { chatId: '-1001', messageId: '78', date: 3, text: 'synthetic stub', raw: { ok: false } }, { synthetic: true });
      const synthSecond = persistEvent(db, {
        chatId: '-1001',
        receivedAtMs: 2605,
        timestampSec: 3,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '78',
          sender: { id: 'bot1', displayName: 'Bot', isBot: true },
          content: [{ type: 'text', text: 'synthetic stub' }],
          plainText: 'synthetic stub',
          attachments: [],
          isSelfSent: true,
        },
      });
      expect(synthSecond).toEqual({ id: echoFirst.id, deduplicatedEcho: true });
      const ev78 = loadEventsByMessageIds(db, '-1001', ['78']);
      expect(ev78).toHaveLength(1);
      expect(ev78[0]!.event.payload).toMatchObject({ type: 'message', isSelfSent: true, plainText: 'echo authoritative' });
      const msg78 = db.select().from(messages).all().find(m => m.messageId === '78');
      expect(msg78?.text).toBe('echo authoritative');

      persistEvent(db, {
        chatId: '-1001',
        receivedAtMs: 3000,
        timestampSec: 3,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '88',
          sender: { id: 'spammer', displayName: 'Spam', isBot: false },
          content: [{ type: 'text', text: 'buy' }],
          plainText: 'buy',
          attachments: [],
        },
      });
      expect(findModerationAuthor(db, '-1001', '88')).toEqual({ userId: 'spammer' });
      expect(loadModerationMessageIds(db, '-1001', 'spammer')).toEqual(['88']);

      persistProbeLog(db, {
        chatId: '-1001',
        requestedAtMs: 3100,
        fedUpToEventId: 2,
        decision: 'any',
        reason: 'cleanup',
        modelName: 'probe-m',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: 3100,
      });
      expect(loadProbeCheckpoints(db, '-1001', 0)).toEqual([2]);

      persistMediaDescription(db, { hash: 'm1', altText: 'initial' });
      persistMediaDescription(db, { hash: 'm1', altText: 'updated', stickerSetName: 'pack' });
      expect(loadMediaDescription(db, 'm1')).toEqual({ hash: 'm1', altText: 'updated', stickerSetName: 'pack' });

      expect(loadAvatar(db, '987654321')).toBeNull();
      persistAvatar(db, { photoId: '987654321', thumbnailWebp: 'd2VicDE=', width: 640, height: 640 });
      persistAvatar(db, { photoId: '987654321', thumbnailWebp: 'b3ZlcndyaXRl', width: 320, height: 320 });
      expect(loadAvatar(db, '987654321')).toEqual({
        photoId: '987654321',
        thumbnailWebp: 'd2VicDE=',
        width: 640,
        height: 640,
      });
    } finally {
      db.$client.close();
    }
  });

  it('losslessly migrates a legacy v2 SQLite database via migrateV2ToV3', () => {
    const dir = makeTempDir();
    const oldPath = join(dir, 'old-v2.db');
    const newPath = join(dir, 'new-v3.db');

    const oldDb = new Database(oldPath);
    oldDb.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT, username TEXT, is_bot INTEGER NOT NULL, is_premium INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE messages (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, sender_id TEXT, date INTEGER NOT NULL, edit_date INTEGER, text TEXT, entities TEXT, reply_to_message_id INTEGER, reply_to_top_id INTEGER, reply_quote TEXT, external_reply TEXT, forward_info TEXT, media_group_id TEXT, via_bot_id TEXT, attachments TEXT, deleted_at INTEGER, created_at INTEGER NOT NULL);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, type TEXT NOT NULL, received_at INTEGER NOT NULL, timestamp INTEGER NOT NULL, utc_offset_min INTEGER NOT NULL DEFAULT 480, message_id TEXT, sender_id TEXT, text TEXT, message_ids TEXT, sender TEXT, content TEXT, attachments TEXT, reply_to_message_id TEXT, reply_quote_content TEXT, external_reply TEXT, forward_info TEXT, is_self_sent INTEGER, service_action TEXT, runtime_data TEXT);
      CREATE TABLE turn_responses_v2 (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, requested_at INTEGER NOT NULL, entries TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, model_name TEXT NOT NULL DEFAULT '');
      CREATE TABLE probe_responses_v2 (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, requested_at INTEGER NOT NULL, entries TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, model_name TEXT NOT NULL DEFAULT '', is_activated INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE compactions (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, old_cursor_ms INTEGER NOT NULL, new_cursor_ms INTEGER NOT NULL, summary TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE image_alt_texts (id INTEGER PRIMARY KEY AUTOINCREMENT, image_hash TEXT NOT NULL, alt_text TEXT NOT NULL, alt_text_tokens INTEGER NOT NULL, sticker_set_name TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE background_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, type_name TEXT NOT NULL, intention TEXT, timeout_ms INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0, params TEXT NOT NULL, checkpoint TEXT, started_ms INTEGER NOT NULL, last_updated_ms INTEGER NOT NULL, final_summary TEXT, full_output_path TEXT);
      CREATE TABLE primary_sessions (chat_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 1, adapter_kind TEXT NOT NULL, model_name TEXT NOT NULL DEFAULT '', system_hash TEXT NOT NULL DEFAULT '', provider_session_id TEXT, compaction_cursor_ms INTEGER, last_fed_event_id INTEGER NOT NULL DEFAULT 0, last_fed_event_ms INTEGER NOT NULL DEFAULT 0, needs_seed INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
      CREATE TABLE primary_session_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, generation INTEGER NOT NULL, seq INTEGER NOT NULL, model_name TEXT NOT NULL DEFAULT '', entry TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);

    oldDb.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?)').run('u1', 'Alice', null, 'alice', 0, 0, 1700000000);
    oldDb.prepare('INSERT INTO messages (chat_id, message_id, sender_id, date, text, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('-1001', 10, 'u1', 1700000010, 'hi bold', 1700000010);
    oldDb.prepare('INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_id, sender_id, text, sender, content, attachments) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      5,
      '-1001',
      'message',
      1500,
      1700000010,
      480,
      '10',
      'u1',
      'hi bold',
      JSON.stringify({ id: 'u1', displayName: 'Alice', username: 'alice', isBot: false }),
      JSON.stringify([{ type: 'text', text: 'hi ' }, { type: 'bold', children: [{ type: 'text', text: 'bold' }] }]),
      JSON.stringify([{ type: 'animation', animationHash: 'inline-anim', altText: 'inline alt' }]),
    );
    // Legacy delete event storing numeric message_ids.
    oldDb.prepare('INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_ids) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      8, '-1001', 'delete', 1700, 1700000020, 480, '[10]',
    );
    // Legacy v2 runtime event (pre-rename task_completed).
    oldDb.prepare('INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, runtime_data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      9,
      '-1001',
      'runtime',
      1750,
      1700000025,
      480,
      JSON.stringify({
        kind: 'task_completed',
        taskId: 42,
        taskType: 'shell_execute',
        intention: 'run build',
        finalSummary: 'Exited with code 0.',
        hasFullOutput: true,
      }),
    );
    oldDb.prepare('INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_id, sender_id, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      12, '-1002', 'message', 1800, 1700000030, 480, '20', 'u1', 'acp ping',
    );
    const trJson = JSON.stringify({
      _: [
        {
          kind: 'message',
          role: 'assistant',
          parts: [
            { kind: 'toolCall', callId: 'c1', name: 'bash', args: '{"command":"ls"}' },
            { kind: 'toolCall', callId: 'c2', name: 'send_message', args: '{"text":"hi"}' },
            { kind: 'toolCall', callId: 'c3', name: 'view_image', args: '{"id":"1"}' },
          ],
        },
        { kind: 'toolResult', callId: 'c1', payload: 'ok.txt', requiresFollowUp: false },
        { kind: 'toolResult', callId: 'c2', payload: '{"ok":true}', requiresFollowUp: false },
        {
          kind: 'toolResult',
          callId: 'c3',
          payload: [
            { kind: 'text', text: 'screenshot' },
            { kind: 'image', image: { base64: 'AA==', format: 'png' }, detail: 'low' },
          ],
          requiresFollowUp: false,
        },
      ],
      meta: { '/3/payload/1/image': 'sharp' },
    });
    oldDb.prepare('INSERT INTO turn_responses_v2 (chat_id, requested_at, entries, input_tokens, output_tokens, model_name) VALUES (?, ?, ?, ?, ?, ?)').run(
      '-1001', 1600, trJson, 1200, 50, 'gpt-5',
    );
    oldDb.prepare('INSERT INTO turn_responses_v2 (chat_id, requested_at, entries, input_tokens, output_tokens, model_name) VALUES (?, ?, ?, ?, ?, ?)').run(
      '-1002', 1850, JSON.stringify({ _: [], meta: {} }), 900, 20, 'acp-model',
    );
    const probeJson = JSON.stringify({
      _: [{
        kind: 'message',
        role: 'assistant',
        parts: [{ kind: 'toolCall', callId: 'p1', name: 'decide', args: '{"should_act":"any","reason":"check"}' }],
      }],
      meta: {},
    });
    oldDb.prepare('INSERT INTO probe_responses_v2 (chat_id, requested_at, entries, input_tokens, output_tokens, model_name, is_activated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      '-1001', 1550, probeJson, 100, 10, 'probe-m', 1, 1550,
    );
    oldDb.prepare('INSERT INTO compactions (chat_id, old_cursor_ms, new_cursor_ms, summary, created_at) VALUES (?, ?, ?, ?, ?)').run(
      '-1001', 0, 1200, 'earlier summary', 1200,
    );
    oldDb.prepare('INSERT INTO image_alt_texts (image_hash, alt_text, alt_text_tokens, sticker_set_name, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'hash1', 'a cat', 5, null, 1000,
    );
    oldDb.prepare('INSERT INTO background_tasks (session_id, type_name, timeout_ms, params, started_ms, last_updated_ms) VALUES (?, ?, ?, ?, ?, ?)').run(
      '-1001', 'legacy-job', 60_000, '{}', 1000, 1000,
    );
    oldDb.prepare('INSERT INTO primary_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      '-1001', 2, 'llm', 'gpt-5', '', null, 1200, 5, 1500, 0, 1700,
    );
    oldDb.prepare('INSERT INTO primary_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      '-1002', 1, 'acp:agy', 'claude', 'sys-h', 'acp-sess-1', 0, 12, 1800, 0, 1900,
    );
    const entryJson = JSON.stringify({
      _: { kind: 'message', role: 'user', parts: [{ kind: 'text', text: 'seed entry' }] },
      meta: {},
    });
    oldDb.prepare('INSERT INTO primary_session_entries (chat_id, generation, seq, model_name, entry, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      '-1001', 2, 0, 'input', entryJson, 1700,
    );
    oldDb.close();

    const stats = migrateV2ToV3(oldPath, newPath, logger);
    expect(stats).toEqual({
      users: 1,
      messages: 1,
      events: 4,
      toolCallEvents: 2, // bash + view_image migrated; send_message skipped
      compactions: 1,
      probeLogs: 1,
      mediaDescriptions: 2,
      agentSessions: 2,
    });

    const migrated = createDatabase(newPath, logger);
    try {
      const migratedUser = migrated.select().from(users).get()!;
      expect(Math.floor(migratedUser.updatedAt.getTime() / 1000)).toBe(1700000000);
      const migratedMsg = migrated.select().from(messages).get()!;
      expect(Math.floor(migratedMsg.createdAt.getTime() / 1000)).toBe(1700000010);

      // Events and reconstructed tool_call events share monotonically ascending (received_at, id).
      const evs = loadEvents(migrated, '-1001');
      expect(evs.map(e => e.id)).toEqual([1, 2, 3, 4, 5]);
      expect(evs[0]!.event.payload).toMatchObject({
        type: 'message',
        content: [{ type: 'text', text: 'hi ' }, { type: 'bold', children: [{ type: 'text', text: 'bold' }] }],
        plainText: 'hi bold',
      });
      expect(evs[0]!.event.payload.type === 'message' && evs[0]!.event.payload.attachments[0]).toEqual({
        type: 'animation',
        animationHash: 'inline-anim',
      });
      expect(evs[1]!.event.payload).toMatchObject({ type: 'tool_call', name: 'bash', result: [{ type: 'text', text: 'ok.txt' }] });
      expect(evs[2]!.event.payload).toMatchObject({ type: 'tool_call', name: 'view_image', result: [{ type: 'text', text: 'screenshot\n[image]' }] });
      expect(evs[3]!.event.payload).toEqual({ type: 'delete', messageIds: ['10'] });
      expect(evs[4]!.event.payload).toEqual({
        type: 'task_completed',
        taskId: 42,
        taskType: 'shell_execute',
        intention: 'run build',
        finalSummary: 'Exited with code 0.',
        hasFullOutput: true,
      });
      expect(loadEventsByMessageIds(migrated, '-1001', ['10'])).toHaveLength(2);

      const llmSess = loadActiveAgentSession(migrated, '-1001');
      expect(llmSess).toMatchObject({
        adapterKind: 'llm',
        cursorMs: 1200,
        seedSummary: 'earlier summary',
        lastFedEventId: 0,
        lastInputTokens: 0,
        interrupted: false,
        needsSeed: true,
      });
      expect(loadAgentSessionEntries(migrated, llmSess!.id)).toEqual([]);

      const acpEvs = loadEvents(migrated, '-1002');
      expect(acpEvs).toHaveLength(1);
      const acpSess = loadActiveAgentSession(migrated, '-1002');
      expect(acpSess).toMatchObject({
        adapterKind: 'acp:agy',
        providerSessionId: 'acp-sess-1',
        lastFedEventId: acpEvs[0]!.id,
        lastInputTokens: 900,
        interrupted: false,
        needsSeed: false,
      });

      expect(loadProbeCheckpoints(migrated, '-1001', 0)).toEqual([1]);
      expect(loadLatestProcessedEventId(migrated, '-1001')).toBe(1);
      expect(loadLatestCompaction(migrated, '-1001')?.summary).toBe('earlier summary');
      expect(loadMediaDescription(migrated, 'hash1')).toEqual({ hash: 'hash1', altText: 'a cat' });
      expect(loadMediaDescription(migrated, 'inline-anim')).toEqual({ hash: 'inline-anim', altText: 'inline alt' });
    } finally {
      migrated.$client.close();
    }
  });

  it('scopes EventStore, AgentSessionStore, ProbeStore, and CompactionStore cleanly per chat', () => {
    const dir = makeTempDir();
    const db = createDatabase(join(dir, 'stores.db'), logger);
    try {
      runMigrations(db, logger);

      // --- EventStore ---
      const chatAEvents = createEventStore(db, '-1001');
      const chatBEvents = createEventStore(db, '-1002');

      expect(() => chatAEvents.persistEvent({
        chatId: '-1002',
        receivedAtMs: 100,
        timestampSec: 1,
        utcOffsetMin: 0,
        payload: { type: 'delete', messageIds: ['1'] },
      })).toThrow('does not match EventStore chatId');

      const msg1 = chatAEvents.persistEvent({
        chatId: '-1001',
        receivedAtMs: 1000,
        timestampSec: 1,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '10',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          content: [{ type: 'text', text: 'hello' }],
          plainText: 'hello',
          attachments: [{ type: 'photo', fileName: 'pic.jpg' }],
        },
      });
      chatAEvents.persistEvent({
        chatId: '-1001',
        receivedAtMs: 1500,
        timestampSec: 2,
        utcOffsetMin: 480,
        payload: {
          type: 'edit',
          messageId: '10',
          content: [{ type: 'text', text: 'hello edited' }],
          plainText: 'hello edited',
          attachments: [{ type: 'document', fileName: 'doc.pdf' }],
        },
      });
      chatAEvents.persistEvent({
        chatId: '-1001',
        receivedAtMs: 2000,
        timestampSec: 3,
        utcOffsetMin: 480,
        payload: {
          type: 'chat_profile',
          profile: { title: 'Lounge', avatarPhotoId: 'p1' },
          origin: 'sync',
        },
      });
      chatAEvents.persistEvent({
        chatId: '-1001',
        receivedAtMs: 3000,
        timestampSec: 4,
        utcOffsetMin: 480,
        payload: {
          type: 'chat_profile',
          actor: { id: 'u1', displayName: 'Alice', isBot: false },
          profile: {
            title: 'Dev Lounge',
            avatarPhotoId: 'p1',
            pinnedMessage: { messageId: '10', plainText: 'hello edited', timestampSec: 1 },
          },
          origin: 'live',
        },
      });
      chatBEvents.persistEvent({
        chatId: '-1002',
        receivedAtMs: 1200,
        timestampSec: 1,
        utcOffsetMin: 480,
        payload: {
          type: 'chat_profile',
          profile: { title: 'Other Chat' },
          origin: 'sync',
        },
      });

      expect(msg1.deduplicatedEcho).toBe(false);
      expect(chatAEvents.loadEvents()).toHaveLength(4);
      expect(chatAEvents.loadEvents(1500)).toHaveLength(3);
      expect(chatAEvents.loadEventsByMessageIds(['10'])).toHaveLength(2);
      expect(chatAEvents.loadMessageSnapshot('10')).toEqual({
        sender: { id: 'u1', displayName: 'Alice', isBot: false },
        content: [{ type: 'text', text: 'hello edited' }],
        plainText: 'hello edited',
      });
      const platformStore = createPlatformStore(db);
      expect(platformStore.loadPinnedMessage('-1001', '10')).toEqual({
        messageId: '10',
        sender: { id: 'u1', displayName: 'Alice', isBot: false },
        plainText: 'hello edited',
        timestampSec: 1,
      });
      expect(loadLatestEventContent(db, '-1001', '10')).toEqual({
        content: [{ type: 'text', text: 'hello edited' }],
        attachments: [{ type: 'document', fileName: 'doc.pdf' }],
      });
      expect(chatAEvents.loadMessageAttachments('10')).toEqual([{ type: 'document', fileName: 'doc.pdf' }]);
      expect(chatAEvents.loadMessageAttachments('999')).toBeUndefined();
      expect(chatAEvents.loadChatProfileBefore(0)).toBeUndefined();
      expect(chatAEvents.loadChatProfileBefore(2000)).toBeUndefined();
      expect(chatAEvents.loadChatProfileBefore(2500)).toEqual({ title: 'Lounge', avatarPhotoId: 'p1' });
      expect(chatAEvents.loadChatProfileBefore(3500)).toEqual({
        title: 'Dev Lounge',
        avatarPhotoId: 'p1',
        pinnedMessage: { messageId: '10', plainText: 'hello edited', timestampSec: 1 },
      });
      expect(platformStore.loadLatestChatProfile('-1001')).toEqual({
        title: 'Dev Lounge',
        avatarPhotoId: 'p1',
        pinnedMessage: { messageId: '10', plainText: 'hello edited', timestampSec: 1 },
      });
      // Inserting an older receivedAtMs row later (higher id) must not override the chronologically latest profile.
      chatAEvents.persistEvent({
        chatId: '-1001',
        receivedAtMs: 1800,
        timestampSec: 2,
        utcOffsetMin: 480,
        payload: {
          type: 'chat_profile',
          profile: { title: 'Backfilled Earlier' },
          origin: 'sync',
        },
      });
      expect(platformStore.loadLatestChatProfile('-1001')).toEqual({
        title: 'Dev Lounge',
        avatarPhotoId: 'p1',
        pinnedMessage: { messageId: '10', plainText: 'hello edited', timestampSec: 1 },
      });
      expect(platformStore.loadLatestChatProfile('-1002')).toEqual({ title: 'Other Chat' });

      expect(chatAEvents.messageExists('10')).toBe(false);
      persistMessage(db, { chatId: '-1001', messageId: '10', date: 1, text: 'hello', raw: {} });
      expect(chatAEvents.messageExists('10')).toBe(true);
      expect(chatBEvents.messageExists('10')).toBe(false);

      // --- AgentSessionStore ---
      const primarySessions = createAgentSessionStore(db, '-1001');
      const helperSessions = createAgentSessionStore(db, '-1001', 'helper');
      const otherChatSessions = createAgentSessionStore(db, '-1002');

      expect(primarySessions.loadActive()).toBeNull();
      const s1 = primarySessions.create({
        adapterKind: 'llm',
        modelName: 'gpt-5',
        systemHash: 'h1',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 2,
        lastInputTokens: 100,
        interrupted: false,
        needsSeed: false,
      });
      expect(s1.chatId).toBe('-1001');
      expect(s1.role).toBe('primary');
      expect(helperSessions.loadActive()).toBeNull();
      expect(otherChatSessions.loadActive()).toBeNull();

      primarySessions.update(s1.id, {
        lastFedEventId: 5,
        lastInputTokens: 250,
        interrupted: true,
        activationAction: 'send_message',
      });
      expect(primarySessions.loadActive()).toMatchObject({
        id: s1.id,
        lastFedEventId: 5,
        lastInputTokens: 250,
        interrupted: true,
        activationAction: 'send_message',
      });

      // inTransaction rolls back all nested session/entry writes atomically on failure.
      expect(() => primarySessions.inTransaction(() => {
        const created = primarySessions.create({
          adapterKind: 'llm',
          modelName: 'gpt-5',
          systemHash: 'h-abort',
          providerSessionId: null,
          cursorMs: 0,
          seedSummary: null,
          lastFedEventId: 0,
          lastInputTokens: 0,
          interrupted: false,
          needsSeed: true,
        });
        primarySessions.appendEntries(created.id, [{ modelName: 'input', entry: { role: 'user', content: [] } }]);
        throw new Error('abort tx');
      })).toThrow('abort tx');
      expect(primarySessions.loadActive()?.id).toBe(s1.id);

      primarySessions.appendEntries(s1.id, [{
        modelName: 'input',
        entry: { role: 'user', content: 'hi' },
      }]);
      expect(primarySessions.loadEntries(s1.id)).toEqual([{
        modelName: 'input',
        entry: { role: 'user', content: 'hi' },
      }]);

      const h1 = helperSessions.create({
        adapterKind: 'acp',
        modelName: 'claude',
        systemHash: 'h2',
        providerSessionId: 'p-1',
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 1,
        lastInputTokens: 0,
        interrupted: false,
        needsSeed: true,
      });
      expect(h1.role).toBe('helper');
      expect(primarySessions.loadActive()?.id).toBe(s1.id);

      // --- ProbeStore ---
      const chatAProbe = createProbeStore(db, '-1001');
      const chatBProbe = createProbeStore(db, '-1002');

      // Chat B has no session or probe logs yet -> 0.
      expect(chatBProbe.loadLatestProcessedEventId()).toBe(0);
      // Chat A has agent_sessions.lastFedEventId = 5 > no probe logs.
      expect(chatAProbe.loadLatestProcessedEventId()).toBe(5);

      chatAProbe.persistLog({
        requestedAtMs: 1000,
        fedUpToEventId: 3,
        decision: 'send_message',
        reason: 'direct question',
        modelName: 'probe-m',
        inputTokens: 20,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: 1000,
      });
      // Session max (5) still exceeds probe max (3).
      expect(chatAProbe.loadLatestProcessedEventId()).toBe(5);

      chatAProbe.persistLog({
        requestedAtMs: 2000,
        fedUpToEventId: 9,
        decision: 'no_action',
        reason: 'idle',
        modelName: 'probe-m',
        inputTokens: 25,
        outputTokens: 5,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        createdAt: 2000,
      });
      // Probe max (9) now exceeds session max (5).
      expect(chatAProbe.loadLatestProcessedEventId()).toBe(9);
      expect(chatAProbe.loadCheckpoints(0)).toEqual([3, 9]);
      expect(chatAProbe.loadCheckpoints(1500)).toEqual([9]);

      // --- CompactionStore ---
      const chatACompactions = createCompactionStore(db, '-1001');
      const chatBCompactions = createCompactionStore(db, '-1002');

      expect(chatACompactions.loadLatest()).toBeNull();
      const c1Id = chatACompactions.persist({
        fromSessionId: s1.id,
        toSessionId: s1.id + 1,
        oldCursorMs: 0,
        newCursorMs: 1000,
        summary: 'first summary',
        inputTokens: 500,
        outputTokens: 80,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        createdAt: 1100,
      });
      const c2Id = chatACompactions.persist({
        fromSessionId: s1.id + 1,
        toSessionId: s1.id + 2,
        oldCursorMs: 1000,
        newCursorMs: 2000,
        summary: 'second summary',
        inputTokens: 600,
        outputTokens: 90,
        cacheReadTokens: 200,
        cacheWriteTokens: 50,
        createdAt: 2100,
      });
      expect(c2Id).toBeGreaterThan(c1Id);
      expect(chatACompactions.loadLatest()).toEqual({
        id: c2Id,
        chatId: '-1001',
        fromSessionId: s1.id + 1,
        toSessionId: s1.id + 2,
        oldCursorMs: 1000,
        newCursorMs: 2000,
        summary: 'second summary',
        inputTokens: 600,
        outputTokens: 90,
        cacheReadTokens: 200,
        cacheWriteTokens: 50,
        createdAt: 2100,
      });
      expect(chatBCompactions.loadLatest()).toBeNull();
    } finally {
      db.$client.close();
    }
  });

  it('migrates all legacy v2 ContentNode variants, reply quotes, external replies, and edits into RichTextNode[]', () => {
    const dir = makeTempDir();
    const oldPath = join(dir, 'old-rich.db');
    const newPath = join(dir, 'new-rich.db');

    const oldDb = new Database(oldPath);
    oldDb.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, type TEXT NOT NULL, received_at INTEGER NOT NULL, timestamp INTEGER NOT NULL, utc_offset_min INTEGER NOT NULL DEFAULT 480, message_id TEXT, sender_id TEXT, text TEXT, message_ids TEXT, sender TEXT, content TEXT, attachments TEXT, reply_to_message_id TEXT, reply_quote_content TEXT, external_reply TEXT, forward_info TEXT, is_self_sent INTEGER, service_action TEXT, runtime_data TEXT);
    `);

    const richLegacyNodes = [
      { type: 'text', text: 'plain <xml> & ' },
      { type: 'code', text: 'a < b' },
      { type: 'pre', text: 'const x = 1;', language: 'ts' },
      { type: 'pre', text: 'raw block' },
      {
        type: 'bold',
        children: [
          { type: 'italic', children: [{ type: 'text', text: 'bi' }] },
          { type: 'underline', children: [{ type: 'text', text: 'u' }] },
          { type: 'strikethrough', children: [{ type: 'text', text: 's' }] },
          { type: 'spoiler', children: [{ type: 'text', text: 'sp' }] },
        ],
      },
      { type: 'blockquote', children: [{ type: 'text', text: 'quoted' }] },
      { type: 'link', url: 'https://example.com/?a=1&b=2', children: [{ type: 'text', text: 'site' }] },
      { type: 'mention', userId: '42', children: [{ type: 'text', text: 'Bob' }] },
      { type: 'mention', children: [{ type: 'text', text: '@bob' }] },
      { type: 'custom_emoji', customEmojiId: '999', stickerSetName: 'cats', children: [{ type: 'text', text: '🐱' }] },
      { type: 'custom_emoji', customEmojiId: '1000', children: [{ type: 'text', text: '🎉' }] },
      { type: 'contact', displayName: 'Jane Doe', phoneNumber: '+15550100', userId: '77', vcard: 'BEGIN:VCARD' },
    ];

    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_id, sender_id, text, content, reply_to_message_id, reply_quote_content, external_reply) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      1,
      '-1001',
      'message',
      1000,
      1700000001,
      480,
      '101',
      'u1',
      null,
      JSON.stringify(richLegacyNodes),
      '100',
      JSON.stringify([{ type: 'italic', children: [{ type: 'text', text: 'reply quote' }] }]),
      JSON.stringify({
        origin: { senderName: 'External Channel' },
        quoteContent: [{ type: 'bold', children: [{ type: 'text', text: 'ext quote' }] }],
        mediaType: 'photo',
      }),
    );

    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_id, text, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      2,
      '-1001',
      'edit',
      2000,
      1700000002,
      480,
      '101',
      'edited text only',
      null,
    );

    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_id, text, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      3,
      '-1001',
      'message',
      3000,
      1700000003,
      480,
      '102',
      '',
      null,
    );
    oldDb.close();

    migrateV2ToV3(oldPath, newPath, logger);

    const migrated = createDatabase(newPath, logger);
    try {
      const evs = loadEvents(migrated, '-1001');
      expect(evs).toHaveLength(3);

      expect(evs[0]!.event.payload).toEqual({
        type: 'message',
        messageId: '101',
        content: [
          { type: 'text', text: 'plain <xml> & ' },
          { type: 'code', text: 'a < b' },
          { type: 'pre', text: 'const x = 1;', lang: 'ts' },
          { type: 'pre', text: 'raw block' },
          {
            type: 'bold',
            children: [
              { type: 'italic', children: [{ type: 'text', text: 'bi' }] },
              { type: 'underline', children: [{ type: 'text', text: 'u' }] },
              { type: 'strike', children: [{ type: 'text', text: 's' }] },
              { type: 'spoiler', children: [{ type: 'text', text: 'sp' }] },
            ],
          },
          { type: 'blockquote', children: [{ type: 'text', text: 'quoted' }] },
          { type: 'link', href: 'https://example.com/?a=1&b=2', children: [{ type: 'text', text: 'site' }] },
          { type: 'link', href: 'tg://user?id=42', children: [{ type: 'text', text: 'Bob' }] },
          { type: 'text', text: '@bob' },
          { type: 'custom_emoji', id: '999', pack: 'cats', fallback: '🐱' },
          { type: 'custom_emoji', id: '1000', fallback: '🎉' },
          { type: 'contact', name: 'Jane Doe', phone: '+15550100', uid: '77', vcard: 'BEGIN:VCARD' },
        ],
        plainText: 'plain <xml> & a < bconst x = 1;raw blockbiusspquotedsiteBob@bob🐱🎉Jane Doe +15550100 BEGIN:VCARD',
        attachments: [],
        replyToMessageId: '100',
        replyQuote: [{ type: 'italic', children: [{ type: 'text', text: 'reply quote' }] }],
        externalReply: {
          origin: { senderName: 'External Channel' },
          quote: [{ type: 'bold', children: [{ type: 'text', text: 'ext quote' }] }],
          mediaType: 'photo',
        },
      });

      expect(evs[1]!.event.payload).toEqual({
        type: 'edit',
        messageId: '101',
        content: [{ type: 'text', text: 'edited text only' }],
        plainText: 'edited text only',
        attachments: [],
      });

      expect(evs[2]!.event.payload).toEqual({
        type: 'message',
        messageId: '102',
        content: [],
        plainText: '',
        attachments: [],
      });
    } finally {
      migrated.$client.close();
    }
  });

  it('converts legacy v2 chat_renamed/message_pinned/chat_photo service rows into cumulative chat_profile events in migrateV2ToV3', () => {
    const dir = makeTempDir();
    const oldPath = join(dir, 'old-chat-profile.db');
    const newPath = join(dir, 'new-chat-profile.db');

    const oldDb = new Database(oldPath);
    oldDb.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, type TEXT NOT NULL, received_at INTEGER NOT NULL, timestamp INTEGER NOT NULL, utc_offset_min INTEGER NOT NULL DEFAULT 480, message_id TEXT, sender_id TEXT, text TEXT, message_ids TEXT, sender TEXT, content TEXT, attachments TEXT, reply_to_message_id TEXT, reply_quote_content TEXT, external_reply TEXT, forward_info TEXT, is_self_sent INTEGER, service_action TEXT, runtime_data TEXT);
    `);

    const alice = { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false };
    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, message_id, sender_id, text, sender) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(1, '-1001', 'message', 1000, 1700000010, 480, '42', 'u1', 'Read the rules', JSON.stringify(alice));
    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, sender_id, sender, service_action) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(2, '-1001', 'service', 2000, 1700000020, 480, 'u1', JSON.stringify(alice), JSON.stringify({ action: 'chat_renamed', newTitle: 'Lounge' }));
    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, sender_id, sender, service_action) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(3, '-1001', 'service', 3000, 1700000030, 480, 'u1', JSON.stringify(alice), JSON.stringify({ action: 'message_pinned', messageId: '42' }));
    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, sender_id, sender, service_action) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(4, '-1001', 'service', 4000, 1700000040, 480, 'u1', JSON.stringify(alice), JSON.stringify({ action: 'chat_photo_changed' }));
    oldDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, sender_id, sender, service_action) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(5, '-1001', 'service', 5000, 1700000050, 480, 'u1', JSON.stringify(alice), JSON.stringify({ action: 'members_joined', members: [alice] }));
    oldDb.close();

    migrateV2ToV3(oldPath, newPath, logger);

    const migrated = createDatabase(newPath, logger);
    try {
      const evs = loadEvents(migrated, '-1001');
      expect(evs).toHaveLength(5);
      expect(evs[1]!.event.payload).toEqual({
        type: 'chat_profile',
        actor: alice,
        profile: { title: 'Lounge' },
        origin: 'live',
      });
      expect(evs[2]!.event.payload).toEqual({
        type: 'chat_profile',
        actor: alice,
        profile: {
          title: 'Lounge',
          pinnedMessage: {
            messageId: '42',
            sender: alice,
            plainText: 'Read the rules',
            timestampSec: 1700000010,
          },
        },
        origin: 'live',
      });
      expect(evs[3]!.event.payload).toEqual({
        type: 'chat_profile',
        actor: alice,
        profile: {
          title: 'Lounge',
          pinnedMessage: {
            messageId: '42',
            sender: alice,
            plainText: 'Read the rules',
            timestampSec: 1700000010,
          },
        },
        origin: 'live',
      });
      expect(evs[4]!.event.payload).toEqual({
        type: 'service',
        actor: alice,
        action: { action: 'members_joined', members: [alice] },
      });
    } finally {
      migrated.$client.close();
    }

    const corruptOldPath = join(dir, 'corrupt-service.db');
    const corruptNewPath = join(dir, 'corrupt-service-v3.db');
    const corruptDb = new Database(corruptOldPath);
    corruptDb.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, type TEXT NOT NULL, received_at INTEGER NOT NULL, timestamp INTEGER NOT NULL, utc_offset_min INTEGER NOT NULL DEFAULT 480, message_id TEXT, sender_id TEXT, text TEXT, message_ids TEXT, sender TEXT, content TEXT, attachments TEXT, reply_to_message_id TEXT, reply_quote_content TEXT, external_reply TEXT, forward_info TEXT, is_self_sent INTEGER, service_action TEXT, runtime_data TEXT);
    `);
    corruptDb.prepare(
      'INSERT INTO events (id, chat_id, type, received_at, timestamp, utc_offset_min, service_action) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(1, '-1001', 'service', 1000, 1700000010, 480, JSON.stringify({ action: 'bogus_action' }));
    corruptDb.close();
    expect(() => migrateV2ToV3(corruptOldPath, corruptNewPath, logger)).toThrow('Unknown legacy service_action "bogus_action"');
  });

  it('migrates existing v3 service chat_renamed/message_pinned rows to chat_profile in 0001_avatars migration', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'existing-v3.db');
    const db = createDatabase(dbPath, logger);
    try {
      const initSql = readFileSync(resolve(__dirname, '../drizzle/0000_init.sql'), 'utf-8');
      for (const stmt of initSql.split('--> statement-breakpoint')) {
        if (stmt.trim()) db.$client.exec(stmt);
      }
      db.$client.exec(`
        CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric);
      `);
      db.$client.prepare('INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)').run(
        '0000_init',
        1797156880046,
      );

      const alice = { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false };
      const insertEvent = db.$client.prepare(
        'INSERT INTO events (chat_id, type, received_at, timestamp, utc_offset_min, message_id, sender_id, is_self_sent, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      insertEvent.run(
        '-1001', 'message', 1000, 1700000010, 480, '42', 'u1', 0,
        JSON.stringify({ type: 'message', messageId: '42', sender: alice, content: [{ type: 'text', text: 'Rules' }], plainText: 'Rules', attachments: [] }),
      );
      // Out-of-order insertion: chat_renamed at received_at=2500 inserted before pin at received_at=2000.
      insertEvent.run(
        '-1001', 'service', 2500, 1700000025, 480, null, 'u1', 0,
        JSON.stringify({ type: 'service', actor: alice, action: { action: 'chat_renamed', newTitle: 'Lounge' } }),
      );
      insertEvent.run(
        '-1001', 'service', 2000, 1700000020, 480, null, null, 0,
        JSON.stringify({ type: 'service', action: { action: 'message_pinned', messageId: '42' } }),
      );
      // Post-pin edit of message 42 must NOT retroactively alter earlier pin snapshots.
      insertEvent.run(
        '-1001', 'edit', 3000, 1700000030, 480, '42', 'u1', 0,
        JSON.stringify({ type: 'edit', messageId: '42', sender: alice, content: [{ type: 'text', text: 'Rules v2' }], plainText: 'Rules v2', attachments: [] }),
      );
      // Edit-only pinned message (no original message row) must fall back to edit timestamp.
      insertEvent.run(
        '-1001', 'edit', 3500, 1700000035, 480, '99', 'u1', 0,
        JSON.stringify({ type: 'edit', messageId: '99', sender: alice, content: [{ type: 'text', text: 'Edited only' }], plainText: 'Edited only', attachments: [] }),
      );
      insertEvent.run(
        '-1001', 'service', 3600, 1700000036, 480, null, null, 0,
        JSON.stringify({ type: 'service', action: { action: 'message_pinned', messageId: '99' } }),
      );
      insertEvent.run(
        '-1001', 'service', 4000, 1700000040, 480, null, 'u1', 0,
        JSON.stringify({ type: 'service', actor: alice, action: { action: 'members_joined', members: [alice] } }),
      );

      runMigrations(db, logger);

      const evs = loadEvents(db, '-1001');
      expect(evs).toHaveLength(7);
      // received_at=2000 (pin 42) comes before received_at=2500 (rename to Lounge) -> no title yet, original 'Rules' text.
      expect(evs[1]!.event.payload).toEqual({
        type: 'chat_profile',
        profile: {
          pinnedMessage: {
            messageId: '42',
            sender: alice,
            plainText: 'Rules',
            timestampSec: 1700000010,
          },
        },
        origin: 'live',
      });
      // received_at=2500 (rename to Lounge) carries forward pin 42 snapshotted at pin time (ignoring t=3000 edit).
      expect(evs[2]!.event.payload).toEqual({
        type: 'chat_profile',
        actor: alice,
        profile: {
          title: 'Lounge',
          pinnedMessage: {
            messageId: '42',
            sender: alice,
            plainText: 'Rules',
            timestampSec: 1700000010,
          },
        },
        origin: 'live',
      });
      // received_at=3600 (pin 99, edit-only) falls back to edit timestampSec.
      expect(evs[5]!.event.payload).toEqual({
        type: 'chat_profile',
        profile: {
          title: 'Lounge',
          pinnedMessage: {
            messageId: '99',
            sender: alice,
            plainText: 'Edited only',
            timestampSec: 1700000035,
          },
        },
        origin: 'live',
      });
      expect(evs[6]!.event.payload).toEqual({
        type: 'service',
        actor: alice,
        action: { action: 'members_joined', members: [alice] },
      });
      expect(loadLatestChatProfile(db, '-1001')).toEqual({
        title: 'Lounge',
        pinnedMessage: {
          messageId: '99',
          sender: alice,
          plainText: 'Edited only',
          timestampSec: 1700000035,
        },
      });
    } finally {
      db.$client.close();
    }
  });

  it('persists subagents with config snapshots, inbox messages, running queries, and isolates primary processed event watermark from subagent roles', () => {
    const dir = makeTempDir();
    const db = createDatabase(join(dir, 'subagents.db'), logger);
    try {
      runMigrations(db, logger);

      const chatA = createSubagentStore(db, '-1001');
      const chatB = createSubagentStore(db, '-1002');
      const chatAEvents = createEventStore(db, '-1001');

      expect(chatA.loadIds()).toEqual([]);

      const sa1 = chatA.create({
        subagentId: 'sa-1',
        status: 'running',
        preset: 'research',
        backend: 'llm:gpt-5',
        configSnapshot: {
          backendRef: { kind: 'llm', modelKey: 'primary' },
          toolNames: ['web_search', 'web_fetch'],
        },
        task: 'Inspect release notes',
        context: 'v5.8',
        expectedOutput: 'bullets',
      });
      chatA.create({
        subagentId: 'sa-2',
        status: 'idle',
        preset: null,
        backend: 'acp:agy/claude-sonnet',
        configSnapshot: {
          backendRef: { kind: 'acp', acpKey: 'agy' },
          toolNames: ['bash'],
        },
        task: 'Idle task',
        context: null,
        expectedOutput: null,
      });
      const sa3 = chatA.create({
        subagentId: 'sa-3',
        status: 'killed',
        preset: null,
        backend: 'llm:gpt-5',
        configSnapshot: {
          backendRef: { kind: 'llm', modelKey: 'primary' },
          toolNames: [],
        },
        task: 'Killed task',
        context: null,
        expectedOutput: null,
      });
      chatA.update(sa3.subagentId, { finalizedAt: sa3.createdAt + 50 });

      chatB.create({
        subagentId: 'sa-1',
        status: 'running',
        preset: null,
        backend: 'llm:gpt-5',
        configSnapshot: {
          backendRef: { kind: 'llm', modelKey: 'primary' },
          toolNames: ['bash'],
        },
        task: 'Other chat task',
        context: null,
        expectedOutput: null,
      });

      expect(chatA.loadIds()).toEqual(['sa-1', 'sa-2', 'sa-3']);
      expect(chatB.loadIds()).toEqual(['sa-1']);
      expect(chatA.loadRunning().map(s => s.subagentId)).toEqual(['sa-1']);
      expect(chatA.loadActive().map(s => s.subagentId)).toEqual(['sa-1', 'sa-2']);
      expect(chatA.loadRecent(10).map(s => ({ id: s.subagentId, status: s.status }))).toEqual([
        { id: 'sa-1', status: 'running' },
        { id: 'sa-2', status: 'idle' },
        { id: 'sa-3', status: 'killed' },
      ]);
      expect(chatA.load(sa1.subagentId)?.configSnapshot).toEqual({
        backendRef: { kind: 'llm', modelKey: 'primary' },
        toolNames: ['web_search', 'web_fetch'],
      });

      const primaryStore = createAgentSessionStore(db, '-1001', 'primary');
      const subagentSessionStore = createAgentSessionStore(db, '-1001', 'subagent:sa-1');
      primaryStore.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'primary',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 4,
        lastInputTokens: 100,
        interrupted: false,
        needsSeed: false,
      });
      subagentSessionStore.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'gpt-5',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 999,
        lastInputTokens: 50,
        interrupted: false,
        needsSeed: false,
      });
      expect(loadLatestProcessedEventId(db, '-1001')).toBe(4);

      const m1 = chatA.insertMessage({
        subagentId: sa1.subagentId,
        messageType: 'task',
        content: 'Inspect release notes',
      });
      const m2 = chatA.insertMessage({
        subagentId: sa1.subagentId,
        messageType: 'instruction',
        content: 'Focus on breaking changes',
      });

      expect(chatA.loadLatestDeliveredMessageId('sa-1')).toBe(0);
      expect(chatA.loadPendingMessages('sa-1').map(m => m.id)).toEqual([m1.id, m2.id]);
      chatA.markMessagesDeliveredUpTo('sa-1', m1.id);
      expect(chatA.loadLatestDeliveredMessageId('sa-1')).toBe(m1.id);
      expect(chatA.loadMessages('sa-1', m1.id).map(m => m.id)).toEqual([m2.id]);
      expect(chatA.loadPendingMessages('sa-1').map(m => m.id)).toEqual([m2.id]);
      chatB.markMessagesDeliveredUpTo('sa-1', m2.id);
      expect(chatA.loadPendingMessages('sa-1').map(m => m.id)).toEqual([m2.id]);
      expect(chatA.loadMessages('sa-1').map(m => ({ id: m.id, deliveredAt: m.deliveredAt }))).toEqual([
        { id: m1.id, deliveredAt: expect.any(Number) },
        { id: m2.id, deliveredAt: null },
      ]);

      expect(chatA.load('sa-1')?.compactedUpToMessageId).toBeNull();
      chatA.update('sa-1', { compactedUpToMessageId: m1.id });
      expect(chatA.load('sa-1')?.compactedUpToMessageId).toBe(m1.id);

      const ev = chatAEvents.persistEvent({
        chatId: '-1001',
        receivedAtMs: 5000,
        timestampSec: 5,
        utcOffsetMin: 0,
        payload: {
          type: 'agent_message',
          fromAgentId: 'sa-1',
          messageType: 'result',
          content: 'All done',
          final: true,
        },
      });
      expect(ev.deduplicatedEcho).toBe(false);
      expect(chatAEvents.loadEvents()).toHaveLength(1);
      expect(chatAEvents.loadEvents()[0]!.event.payload).toEqual({
        type: 'agent_message',
        fromAgentId: 'sa-1',
        messageType: 'result',
        content: 'All done',
        final: true,
      });
    } finally {
      db.$client.close();
    }
  });

  it('upgrades an existing 0000_init-only v3 database cleanly via runMigrations', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'existing-v3.db');
    const sqlite = new Database(dbPath);
    try {
      const initSql = readFileSync(resolve(__dirname, '../drizzle/0000_init.sql'), 'utf-8');
      for (const stmt of initSql.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) sqlite.exec(trimmed);
      }
      // Seed Drizzle's migration ledger with 0000_init's `when` timestamp from `../drizzle/meta/_journal.json`;
      // Drizzle's SQLite migrator checks `created_at` alone to skip applied migrations.
      sqlite.exec(`
        CREATE TABLE "__drizzle_migrations" (
          id SERIAL PRIMARY KEY,
          hash text NOT NULL,
          created_at numeric
        );
      `);
      sqlite.prepare('INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)').run(
        '0000_init_hash',
        1797156880046,
      );
      sqlite.prepare(
        'INSERT INTO events (chat_id, type, received_at, timestamp, utc_offset_min, payload) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('-1001', 'delete', 1000, 1, 0, JSON.stringify({ type: 'delete', messageIds: ['1'] }));
    } finally {
      sqlite.close();
    }

    const db = createDatabase(dbPath, logger);
    try {
      runMigrations(db, logger);
      expect(loadEvents(db, '-1001')).toHaveLength(1);

      const store = createSubagentStore(db, '-1001');
      const created = store.create({
        subagentId: 'sa-1',
        status: 'idle',
        preset: null,
        backend: 'llm:gpt-5',
        configSnapshot: {
          backendRef: { kind: 'llm', modelKey: 'primary' },
          toolNames: ['bash'],
        },
        task: 'Upgraded DB test',
        context: null,
        expectedOutput: null,
      });
      store.update(created.subagentId, { compactedUpToMessageId: 42 });
      expect(store.load(created.subagentId)).toMatchObject({
        task: 'Upgraded DB test',
        compactedUpToMessageId: 42,
      });

      const sessionStore = createAgentSessionStore(db, '-1001');
      const upgradedSession = sessionStore.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'gpt-5',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 1,
        lastInputTokens: 10,
        interrupted: true,
        activationAction: 'any',
        needsSeed: false,
      });
      expect(sessionStore.loadActive()).toMatchObject({
        id: upgradedSession.id,
        activationAction: 'any',
        activeImageCount: 0,
      });

      const settingsStore = createChatSettingsStore(db, '-1001');
      expect(settingsStore.isOffline()).toBe(false);
      expect(settingsStore.loadLastProcessedEventId()).toBe(0);
      settingsStore.setOffline(true);
      expect(settingsStore.isOffline()).toBe(true);
      settingsStore.advanceLastProcessedEventId(42);
      expect(settingsStore.loadLastProcessedEventId()).toBe(42);
      expect(settingsStore.isOffline()).toBe(true);
      settingsStore.advanceLastProcessedEventId(10);
      expect(settingsStore.loadLastProcessedEventId()).toBe(42);
      settingsStore.setOffline(false);
      expect(settingsStore.isOffline()).toBe(false);
      expect(settingsStore.loadLastProcessedEventId()).toBe(42);

      const msgEv = persistEvent(db, {
        chatId: '-1001',
        receivedAtMs: 2000,
        timestampSec: 2,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '77',
          content: [{ type: 'text', text: 'hello' }],
          plainText: 'hello',
          attachments: [],
        },
      });
      const reactEv = persistEvent(db, {
        chatId: '-1001',
        receivedAtMs: 2100,
        timestampSec: 2,
        utcOffsetMin: 0,
        payload: {
          type: 'reaction',
          messageId: '77',
          added: [{ reaction: { kind: 'emoji', emoji: '👍' }, count: 1 }],
          removed: [],
        },
      });
      expect(loadEventsByMessageIds(db, '-1001', ['77']).map(e => e.id)).toEqual([msgEv.id, reactEv.id]);
    } finally {
      db.$client.close();
    }
  });

  it('configures WAL/busy_timeout/synchronous pragmas, persists activeImageCount, supports loadLatestEventId/loadEventsAfterId, and paginates tool_outputs on grapheme boundaries', () => {
    const dir = makeTempDir();
    const db = createDatabase(join(dir, 'reliability.db'), logger);
    try {
      runMigrations(db, logger);

      expect(db.$client.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.$client.pragma('busy_timeout', { simple: true })).toBe(5000);
      expect(db.$client.pragma('synchronous', { simple: true })).toBe(1);
      expect(db.$client.pragma('foreign_keys', { simple: true })).toBe(1);

      const eventsA = createEventStore(db, '-2001');
      const eventsB = createEventStore(db, '-2002');
      expect(eventsA.loadLatestEventId()).toBe(0);

      const e1 = eventsA.persistEvent({
        chatId: '-2001',
        receivedAtMs: 1000,
        timestampSec: 1,
        utcOffsetMin: 0,
        payload: { type: 'delete', messageIds: ['1'] },
      });
      const e2 = eventsB.persistEvent({
        chatId: '-2002',
        receivedAtMs: 1100,
        timestampSec: 2,
        utcOffsetMin: 0,
        payload: { type: 'delete', messageIds: ['2'] },
      });
      const e3 = eventsA.persistEvent({
        chatId: '-2001',
        receivedAtMs: 1200,
        timestampSec: 3,
        utcOffsetMin: 0,
        payload: { type: 'delete', messageIds: ['3'] },
      });

      expect(eventsA.loadLatestEventId()).toBe(e3.id);
      expect(eventsB.loadLatestEventId()).toBe(e2.id);
      expect(eventsA.loadEventsAfterId(e1.id).map(e => e.id)).toEqual([e3.id]);
      expect(eventsA.loadEventsAfterId(e3.id)).toEqual([]);

      const sessionStore = createAgentSessionStore(db, '-2001');
      const sess = sessionStore.create({
        adapterKind: 'acp:agy:agy',
        modelName: 'claude',
        systemHash: 'h1',
        providerSessionId: 'p1',
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: e3.id,
        lastInputTokens: 100,
        activeImageCount: 3,
        interrupted: false,
        needsSeed: false,
      });
      expect(sess.activeImageCount).toBe(3);
      expect(sessionStore.loadActive()?.activeImageCount).toBe(3);
      sessionStore.update(sess.id, { activeImageCount: 5 });
      expect(sessionStore.loadActive()?.activeImageCount).toBe(5);

      const outputsA = createToolOutputStore(db, '-2001');
      const outputsB = createToolOutputStore(db, '-2002');

      const family = '👨‍👩‍👧‍👦';
      const accented = 'e\u0301';
      const content = `a${family}${accented}🔥\nline2\n`;
      const saved = outputsA.save('bash', content);
      expect(saved).toEqual({
        id: expect.any(Number),
        byteLength: Buffer.byteLength(content, 'utf8'),
        totalLines: 2,
      });

      expect(outputsB.readSlice(saved.id, 0, 100)).toBeNull();

      const reassembled: string[] = [];
      let offset = 0;
      while (true) {
        const slice = outputsA.readSlice(saved.id, offset, 2);
        expect(slice).not.toBeNull();
        expect(slice!.toolName).toBe('bash');
        expect(slice!.byteLength).toBe(saved.byteLength);
        expect(slice!.offset).toBe(offset);
        reassembled.push(slice!.content);
        offset = slice!.nextOffset;
        if (!slice!.hasMore) break;
      }
      expect(reassembled.join('')).toBe(content);
      const single = outputsA.readSlice(saved.id, 1, 1);
      expect(single?.content).toBe(family);
      expect(single?.nextOffset).toBe(2);
      expect(single?.hasMore).toBe(true);

      const pastEnd = outputsA.readSlice(saved.id, 999, 10);
      expect(pastEnd).toMatchObject({ content: '', hasMore: false, offset: pastEnd!.totalChars, nextOffset: pastEnd!.totalChars });
    } finally {
      db.$client.close();
    }
  });

  it('preserves frozen isSelfSent rows on userbot echo (emitting message_enrich for new linkPreviews), supports point-in-time loadMessageSnapshot, and filters window-advancing compactions', () => {
    const dir = makeTempDir();
    const db = createDatabase(join(dir, 'kv-cache.db'), logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1009';
      const eventStore = createEventStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const subagentSessionStore = createAgentSessionStore(db, chatId, 'subagent:sa-1');

      const orig = eventStore.persistEvent({
        chatId,
        receivedAtMs: 1_000,
        timestampSec: 1,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '10',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          content: [{ type: 'text', text: 'v1 original' }],
          plainText: 'v1 original',
          attachments: [],
        },
      });
      const reply = eventStore.persistEvent({
        chatId,
        receivedAtMs: 2_000,
        timestampSec: 2,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '11',
          sender: { id: 'u2', displayName: 'Bob', isBot: false },
          content: [{ type: 'text', text: 'replying to v1' }],
          plainText: 'replying to v1',
          attachments: [],
          replyToMessageId: '10',
        },
      });
      eventStore.persistEvent({
        chatId,
        receivedAtMs: 3_000,
        timestampSec: 3,
        utcOffsetMin: 0,
        payload: {
          type: 'edit',
          messageId: '10',
          content: [{ type: 'text', text: 'v2 edited later' }],
          plainText: 'v2 edited later',
          attachments: [],
        },
      });

      expect(eventStore.loadMessageSnapshot('10', reply.id)).toEqual({
        sender: { id: 'u1', displayName: 'Alice', isBot: false },
        content: [{ type: 'text', text: 'v1 original' }],
        plainText: 'v1 original',
      });
      expect(eventStore.loadMessageSnapshot('10', orig.id)).toBeUndefined();

      // Active subagent lastFedEventId uses subagent_messages.id and must not freeze chat events.
      subagentSessionStore.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'sub-m',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 999_999,
        lastInputTokens: 50,
        interrupted: false,
        needsSeed: false,
      });
      const unfrozenSynth = eventStore.persistEvent({
        chatId,
        receivedAtMs: 3_500,
        timestampSec: 3,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '19',
          sender: { id: 'bot1', displayName: 'Bot', isBot: true },
          content: [{ type: 'text', text: 'synthetic pre-echo' }],
          plainText: 'synthetic pre-echo',
          attachments: [],
          isSelfSent: true,
        },
      });
      eventStore.persistEvent({
        chatId,
        receivedAtMs: 3_600,
        timestampSec: 4,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '19',
          sender: { id: 'bot1', displayName: 'Bot Authoritative', isBot: true },
          content: [{ type: 'text', text: 'authoritative echo' }],
          plainText: 'authoritative echo',
          attachments: [],
        },
      });
      expect(eventStore.loadEventsByMessageIds(['19'])[0]!.event.payload).toMatchObject({
        type: 'message',
        plainText: 'authoritative echo',
        isSelfSent: true,
      });
      expect(eventStore.loadEventsByMessageIds(['19'])[0]!.id).toBe(unfrozenSynth.id);

      const synth = eventStore.persistEvent({
        chatId,
        receivedAtMs: 4_000,
        timestampSec: 4,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '20',
          sender: { id: 'bot1', displayName: 'Bot', isBot: true },
          content: [{ type: 'bold', children: [{ type: 'text', text: 'synthetic bold' }] }],
          plainText: 'synthetic bold',
          attachments: [],
          isSelfSent: true,
        },
      });
      const laterFrozen = eventStore.persistEvent({
        chatId,
        receivedAtMs: 4_500,
        timestampSec: 5,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '21',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          content: [{ type: 'text', text: 'later frozen message' }],
          plainText: 'later frozen message',
          attachments: [],
        },
      });
      probeStore.persistLog({
        requestedAtMs: 4_600,
        fedUpToEventId: laterFrozen.id,
        decision: 'no_action',
        modelName: 'probe-m',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: 4_600,
      });

      const frozenEcho = eventStore.persistEvent({
        chatId,
        receivedAtMs: 4_200,
        timestampSec: 5,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '20',
          sender: { id: 'bot1', displayName: 'Bot Updated', isBot: true },
          content: [{ type: 'text', text: 'mutated echo text' }],
          plainText: 'mutated echo text',
          attachments: [],
          linkPreviews: [{ url: 'https://example.com/a', title: 'Example A' }],
        },
      });
      expect(frozenEcho).toEqual({ id: synth.id, deduplicatedEcho: true });

      const rowsFor20 = eventStore.loadEventsByMessageIds(['20']);
      expect(rowsFor20).toHaveLength(2);
      expect(rowsFor20[0]!.event.timestampSec).toBe(4);
      expect(rowsFor20[0]!.event.utcOffsetMin).toBe(0);
      expect(rowsFor20[0]!.event.payload).toMatchObject({
        type: 'message',
        plainText: 'synthetic bold',
        isSelfSent: true,
      });
      expect(rowsFor20[1]!.event.receivedAtMs).toBeGreaterThanOrEqual(4_500);
      expect(rowsFor20[1]!.event.payload).toEqual({
        type: 'message_enrich',
        messageId: '20',
        linkPreviews: [{ url: 'https://example.com/a', title: 'Example A' }],
      });
      expect(eventStore.loadEvents().at(-1)!.id).toBe(rowsFor20[1]!.id);

      eventStore.persistEvent({
        chatId,
        receivedAtMs: 4_300,
        timestampSec: 5,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '20',
          sender: { id: 'bot1', displayName: 'Bot Updated', isBot: true },
          content: [{ type: 'text', text: 'mutated echo text' }],
          plainText: 'mutated echo text',
          attachments: [],
          linkPreviews: [{ url: 'https://example.com/a', title: 'Example A' }],
        },
      });
      expect(eventStore.loadEventsByMessageIds(['20'])).toHaveLength(2);

      expect(compactionStore.loadLatestWindowAdvance()).toBeNull();
      const advanceId = compactionStore.persist({
        oldCursorMs: 0,
        newCursorMs: 1_000,
        summary: 'advanced window',
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: 5_000,
      });
      const resetId = compactionStore.persist({
        oldCursorMs: 1_000,
        newCursorMs: 1_000,
        summary: 'advanced window',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: 6_000,
      });
      expect(compactionStore.loadLatest()?.id).toBe(resetId);
      expect(compactionStore.loadLatestWindowAdvance()?.id).toBe(advanceId);
      expect(compactionStore.loadLatestWindowAdvance()?.createdAt).toBe(5_000);
    } finally {
      db.$client.close();
    }
  });

  it('0005_tool_call_result_parts migration upgrades string tool_call results into ToolCallResultPart[]', () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const rawInsert = db.$client.prepare(`
        INSERT INTO events (chat_id, type, received_at, timestamp, utc_offset_min, is_self_sent, payload)
        VALUES (?, 'tool_call', ?, ?, 480, 0, ?)
      `);
      rawInsert.run('-1009', 1000, 1, JSON.stringify({
        type: 'tool_call',
        callId: 'c1',
        name: 'read_old_messages',
        args: '{"message_ids":["1"]}',
        result: '<message id="1"><b>hi</b></message>',
      }));
      rawInsert.run('-1009', 2000, 2, JSON.stringify({
        type: 'tool_call',
        callId: 'c2',
        name: 'bash',
        args: '{"command":"ls"}',
      }));
      rawInsert.run('-1009', 3000, 3, JSON.stringify({
        type: 'tool_call',
        callId: 'c3',
        name: 'read_image',
        args: '{"file_id":"1:0"}',
        result: [{ type: 'image', thumbnailWebp: 'AQID' }],
      }));

      const migrationSql = readFileSync(
        resolve(import.meta.dirname, '../drizzle/0005_tool_call_result_parts.sql'),
        'utf8',
      );
      db.$client.exec(migrationSql);

      const evs = loadEvents(db, '-1009');
      expect(evs.map(e => e.event.payload)).toEqual([
        {
          type: 'tool_call',
          callId: 'c1',
          name: 'read_old_messages',
          args: '{"message_ids":["1"]}',
          result: [{ type: 'text', text: '<message id="1"><b>hi</b></message>' }],
        },
        {
          type: 'tool_call',
          callId: 'c2',
          name: 'bash',
          args: '{"command":"ls"}',
        },
        {
          type: 'tool_call',
          callId: 'c3',
          name: 'read_image',
          args: '{"file_id":"1:0"}',
          result: [{ type: 'image', thumbnailWebp: 'AQID' }],
        },
      ]);
    } finally {
      db.$client.close();
    }
  });
});
