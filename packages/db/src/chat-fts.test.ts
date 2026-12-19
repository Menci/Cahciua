import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChatDbQueryError } from '@cahciua/contracts';
import { createLogg } from '@guiiai/logg';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { resolveChatFtsDbPath, warmChatFts } from './chat-fts';
import { createDatabase, runMigrations } from './client';
import { buildFts5MatchExpr, renderFtsSnippet } from './fts-query';
import { rewriteFtsSearchSql } from './fts-sql-rewrite';
import { createChatStores } from './stores';

const logger = createLogg('db-fts-test');

describe('FTS query compiler & SQL rewriter', () => {
  it('compiles CJK phrases, mixed queries, boolean ops, prefix, and NEAR', () => {
    expect(buildFts5MatchExpr('牛来')).toBe('"牛 来"');
    expect(buildFts5MatchExpr('牛来 deepseek')).toBe('"牛 来" "deepseek"');
    expect(buildFts5MatchExpr('DeepSeek模型')).toBe('"DeepSeek 模 型"');
    expect(buildFts5MatchExpr('(牛来 OR 菜花) NOT 拆家')).toBe('("牛 来" OR "菜 花") NOT "拆 家"');
    expect(buildFts5MatchExpr('deep*')).toBe('"deep"*');
    expect(buildFts5MatchExpr('"SQLite 全文检索"')).toBe('"SQLite 全 文 检 索"');
    expect(buildFts5MatchExpr('NEAR(牛来 deepseek, 5)')).toBe('NEAR("牛 来" "deepseek", 5)');
  });

  it('rejects empty, unbalanced, or malformed FTS queries', () => {
    const badQueries = [
      '',
      '   ',
      '---',
      'NOT deepseek',
      'deepseek OR',
      '(deepseek',
      'deepseek)',
      '"unclosed',
      'NEAR(onlyone)',
      'NEAR(a b, abc)',
    ];
    for (const q of badQueries) {
      expect(() => buildFts5MatchExpr(q), `query: ${q}`).toThrow(ChatDbQueryError);
    }
  });

  it('rewrites valid 2-arg fts_search calls and ignores strings/comments', () => {
    const sql = [
      "-- fts_search('ignored', 'messages')",
      "SELECT 'fts_search(\"ignored\", \"events\")', m.text",
      "FROM fts_search('牛来 deepseek', 'messages') s",
      'JOIN messages m ON m.event_id = s.event_id',
      "/* fts_search('also ignored', 'events') */",
    ].join('\n');
    const res = rewriteFtsSearchSql(sql);
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0]!.scope).toBe('messages');
    expect(res.calls[0]!.matchExpr).toBe('"牛 来" "deepseek"');
    expect(res.rewrittenSql).toContain(`FROM temp.${res.calls[0]!.tempTableName} s`);
    expect(res.rewrittenSql).toContain("'fts_search(\"ignored\", \"events\")'");
  });

  it('rejects missing scope, invalid scope, non-literals, and non-table-source positions', () => {
    const invalidSqls = [
      "SELECT * FROM fts_search('牛来') s",
      "SELECT * FROM fts_search('牛来', 'messages', 10) s",
      "SELECT * FROM fts_search('牛来', 'other') s",
      "SELECT * FROM fts_search(col, 'messages') s",
      "SELECT fts_search('牛来', 'messages') FROM messages",
      "SELECT event_id, fts_search('牛来', 'messages') FROM messages",
      "SELECT * FROM messages WHERE event_id IN (fts_search('牛来', 'messages'))",
    ];
    for (const sql of invalidSqls) {
      expect(() => rewriteFtsSearchSql(sql), `sql: ${sql}`).toThrow(ChatDbQueryError);
    }
  });

  it('highlights excerpts cleanly with renderFtsSnippet while ignoring NOT terms', () => {
    const longText = `${'前文内容'.repeat(30)}配个 SQLite 全文检索插件${'后文内容'.repeat(30)}`;
    const snip = renderFtsSnippet(longText, '全文检索 NOT SQLite', 40);
    expect(snip).toContain('[全文检索]');
    expect(snip).not.toContain('[SQLite]');
    expect(snip!.startsWith('…')).toBe(true);
    expect(snip!.endsWith('…')).toBe(true);
    expect(renderFtsSnippet(null, '全文检索')).toBeNull();
  });
});

describe('per-chat FTS5 search, edit/delete state, and security isolation', () => {
  it('supports CJK/English FTS over messages & events, edit/delete sync, link previews, and query-time blocking', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cahciua-fts-e2e-'));
    const dbPath = join(tmpDir, 'test.db');
    try {
      const db = createDatabase(dbPath, logger);
      runMigrations(db, logger);
      const chatA = createChatStores(db, '-1001');
      const chatB = createChatStores(db, '-1002');

      // Adjacent vs non-adjacent CJK phrase verification
      chatA.events.persistEvent({
        receivedAtMs: 1_000,
        timestampSec: 1_700_000_001,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm1',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: '头牛来了，DeepSeek 真强',
          content: [{ type: 'text', text: '头牛来了，DeepSeek 真强' }],
          attachments: [{ type: 'document', fileName: 'quarterly-report.pdf' }],
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 2_000,
        timestampSec: 1_700_000_002,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm2',
          sender: { id: 'u2', displayName: 'Bob', isBot: false },
          plainText: '我来放牛，DeepSeek 也行',
          content: [{ type: 'text', text: '我来放牛，DeepSeek 也行' }],
          attachments: [],
        },
      });
      // Edit + delete lifecycle on m3
      chatA.events.persistEvent({
        receivedAtMs: 3_000,
        timestampSec: 1_700_000_003,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm3',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: '初版草案配个检索',
          content: [{ type: 'text', text: '初版草案配个检索' }],
          attachments: [],
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 4_000,
        timestampSec: 1_700_000_004,
        utcOffsetMin: 480,
        payload: {
          type: 'edit',
          messageId: 'm3',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: '配个 SQLite 全文检索，那个什么什么 5',
          content: [{ type: 'text', text: '配个 SQLite 全文检索，那个什么什么 5' }],
          attachments: [],
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 5_000,
        timestampSec: 1_700_000_005,
        utcOffsetMin: 480,
        payload: {
          type: 'delete',
          messageIds: ['m3'],
        },
      });
      // Link preview enrichment on m4 (both inline and message_enrich)
      chatA.events.persistEvent({
        receivedAtMs: 6_000,
        timestampSec: 1_700_000_006,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm4',
          sender: { id: 'u-blocked', displayName: 'Blocked', isBot: false },
          plainText: '看看这个视频',
          content: [{ type: 'text', text: '看看这个视频' }],
          attachments: [],
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 7_000,
        timestampSec: 1_700_000_007,
        utcOffsetMin: 480,
        payload: {
          type: 'message_enrich',
          messageId: 'm4',
          linkPreviews: [{
            url: 'https://bilibili.com/video/BV1test',
            siteName: '哔哩哔哩',
            title: '重音合唱测试曲',
            description: '合成歌声教程',
          }],
        },
      });
      // Non-message events for events scope FTS
      chatA.events.persistEvent({
        receivedAtMs: 8_000,
        timestampSec: 1_700_000_008,
        utcOffsetMin: 480,
        payload: {
          type: 'task_completed',
          taskId: 1,
          taskType: 'shell_execute',
          intention: 'Benchmark generator unfold in Node',
          finalSummary: 'median 184ms across 100 runs',
        },
      });
      chatA.events.persistEvent({
        receivedAtMs: 9_000,
        timestampSec: 1_700_000_009,
        utcOffsetMin: 480,
        payload: {
          type: 'tool_call',
          callId: 'call-1',
          name: 'web_search',
          args: '{"query":"sqlite fts5"}',
          result: [{ type: 'text', text: 'FTS5 documentation summary' }],
        },
      });
      // Other chat message (must never leak)
      chatB.events.persistEvent({
        receivedAtMs: 10_000,
        timestampSec: 1_700_000_010,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'b1',
          sender: { id: 'u9', displayName: 'Other', isBot: false },
          plainText: '别群的牛来秘密',
          content: [{ type: 'text', text: '别群的牛来秘密' }],
          attachments: [],
        },
      });

      // Warmup succeeds and is idempotent on repeat
      warmChatFts(db, ['-1001', '-1002'], logger);
      warmChatFts(db, ['-1001', '-1002'], logger);

      // 1. CJK exact adjacent phrase: 牛来 matches m1 ("头牛来了"), NOT m2 ("我来放牛"), NOT chatB
      const niuRes = await chatA.events.querySql(
        "SELECT m.message_id, m.text, s.rank FROM fts_search('牛来', 'messages') s JOIN messages m ON m.event_id = s.event_id ORDER BY s.rank",
      );
      expect(niuRes.rows.map(r => r[0])).toEqual(['m1']);

      // 2. Attachment filename searchable in messages scope
      const fileRes = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('quarterly report', 'messages') s JOIN messages m ON m.event_id = s.event_id",
      );
      expect(fileRes.rows).toEqual([['m1']]);

      // 3. Edit updated messages_fts & message_state; delete preserved text with is_deleted = 1
      const editedRes = await chatA.events.querySql(
        "SELECT m.message_id, m.text, m.is_edited, m.is_deleted, fts_snippet(m.text, '全文检索', 80) FROM fts_search('全文检索', 'messages') s JOIN messages m ON m.event_id = s.event_id",
      );
      expect(editedRes.rows).toHaveLength(1);
      expect(editedRes.rows[0]!.slice(0, 4)).toEqual([
        'm3',
        '配个 SQLite 全文检索，那个什么什么 5',
        1,
        1,
      ]);
      expect(editedRes.rows[0]![4]).toContain('[全文检索]');

      // Pre-edit wording is gone from `messages` scope, but still discoverable in `events` scope!
      const preEditMsg = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('初版草案', 'messages') s JOIN messages m ON m.event_id = s.event_id",
      );
      expect(preEditMsg.rows).toEqual([]);
      const preEditEv = await chatA.events.querySql(
        "SELECT e.type, e.message_id FROM fts_search('初版草案', 'events') s JOIN events e ON e.id = s.event_id",
      );
      expect(preEditEv.rows).toEqual([['message', 'm3']]);

      // 4. Non-message events searchable via 'events' scope
      const taskRes = await chatA.events.querySql(
        "SELECT e.type FROM fts_search('Benchmark generator', 'events') s JOIN events e ON e.id = s.event_id",
      );
      expect(taskRes.rows).toEqual([['task_completed']]);
      const toolRes = await chatA.events.querySql(
        "SELECT e.type FROM fts_search('documentation summary', 'events') s JOIN events e ON e.id = s.event_id",
      );
      expect(toolRes.rows).toEqual([['tool_call']]);

      // 5. Query-time blockedUserIds toggling without reindexing (including hyphenated ID 'u-blocked' and message_enrich preview text!)
      const blockedRes = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('重音合唱', 'messages') s JOIN messages m ON m.event_id = s.event_id",
        { blockedUserIds: new Set(['u-blocked']) },
      );
      expect(blockedRes.rows).toEqual([]);

      const unblockedRes = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('重音合唱', 'messages') s JOIN messages m ON m.event_id = s.event_id",
        { blockedUserIds: new Set() },
      );
      expect(unblockedRes.rows).toEqual([['m4']]);

      // Blocking u1 immediately hides u1 from both messages and events scopes without reindexing
      const newlyBlocked = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('DeepSeek', 'messages') s JOIN messages m ON m.event_id = s.event_id",
        { blockedUserIds: new Set(['u1']) },
      );
      expect(newlyBlocked.rows).toEqual([['m2']]);

      const blockedEvents = await chatA.events.querySql(
        "SELECT e.type FROM fts_search('初版草案 OR Benchmark', 'events') s JOIN events e ON e.id = s.event_id ORDER BY e.id",
        { blockedUserIds: new Set(['u1']) },
      );
      expect(blockedEvents.rows).toEqual([['task_completed']]);

      // 6. Unfrozen echo update invalidation re-indexes updated link previews cleanly
      chatA.events.persistEvent({
        receivedAtMs: 11_000,
        timestampSec: 1_700_000_011,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm-self',
          sender: { id: 'u-bot', displayName: 'Bot', isBot: true },
          plainText: '发一条自带链接的消息',
          content: [{ type: 'text', text: '发一条自带链接的消息' }],
          attachments: [],
          isSelfSent: true,
        },
      });
      // Trigger sync while unfrozen
      const beforeEcho = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('回声补齐标题', 'messages') s JOIN messages m ON m.event_id = s.event_id",
      );
      expect(beforeEcho.rows).toEqual([]);
      // Authoritative echo arrives while still unfrozen, merging link preview in place
      chatA.events.persistEvent({
        receivedAtMs: 12_000,
        timestampSec: 1_700_000_012,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: 'm-self',
          sender: { id: 'u-bot', displayName: 'Bot', isBot: true },
          plainText: '发一条自带链接的消息',
          content: [{ type: 'text', text: '发一条自带链接的消息' }],
          attachments: [],
          linkPreviews: [{ url: 'https://example.com/a', title: '回声补齐标题' }],
          isSelfSent: false,
        },
      });
      const afterEcho = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('回声补齐标题', 'messages') s JOIN messages m ON m.event_id = s.event_id",
      );
      expect(afterEcho.rows).toEqual([['m-self']]);

      // 7. Direct access to fts_src internal tables, shadow tables, and cross-chat counts is denied
      const ftsAttacks = [
        'SELECT * FROM fts_src.messages_fts',
        'SELECT * FROM fts_src.events_fts',
        'SELECT * FROM fts_src.messages_fts_idx',
        'SELECT * FROM fts_src.message_state',
        'SELECT count(*) FROM fts_src.message_state',
        'SELECT * FROM fts_src.fts_meta',
        'SELECT count(*) FROM main.events',
        'SELECT (SELECT count(*) FROM main.events) FROM messages',
      ];
      for (const attack of ftsAttacks) {
        await expect(chatA.events.querySql(attack)).rejects.toMatchObject({
          name: 'ChatDbQueryError',
          kind: 'unauthorized',
        });
      }

      // 8. Deleting or bumping schema_version on derived FTS file auto-rebuilds cleanly
      const ftsFilePath = resolveChatFtsDbPath(dbPath, '-1001')!;
      expect(existsSync(ftsFilePath)).toBe(true);
      const rawFts = new Database(ftsFilePath);
      rawFts.prepare("UPDATE fts_meta SET value = '0' WHERE key = 'schema_version'").run();
      rawFts.close();

      const rebuiltRes = await chatA.events.querySql(
        "SELECT m.message_id FROM fts_search('牛来', 'messages') s JOIN messages m ON m.event_id = s.event_id",
      );
      expect(rebuiltRes.rows).toEqual([['m1']]);

      db.$client.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports fts_search and edit/delete flags on :memory: databases too', async () => {
    const memDb = createDatabase(':memory:', logger);
    runMigrations(memDb, logger);
    const chat = createChatStores(memDb, '-5001');

    chat.events.persistEvent({
      receivedAtMs: 1_000,
      timestampSec: 1_700_000_001,
      utcOffsetMin: 0,
      payload: {
        type: 'message',
        messageId: 'm1',
        sender: { id: 'u1', displayName: 'Alice', isBot: false },
        plainText: '内存库里的菜花贴纸',
        content: [{ type: 'text', text: '内存库里的菜花贴纸' }],
        attachments: [],
      },
    });
    chat.events.persistEvent({
      receivedAtMs: 2_000,
      timestampSec: 1_700_000_002,
      utcOffsetMin: 0,
      payload: { type: 'delete', messageIds: ['m1'] },
    });

    const res = await chat.events.querySql(
      "SELECT m.message_id, m.is_deleted, fts_snippet(m.text, '菜花') FROM fts_search('菜花', 'messages') s JOIN messages m ON m.event_id = s.event_id",
    );
    expect(res.rows).toEqual([['m1', 1, '内存库里的[菜花]贴纸']]);
    memDb.$client.close();
  });

  it('preserves parent better-sqlite3 WAL/SHM locks across concurrent read-only queries and subsequent writes', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cahciua-wal-lock-'));
    try {
      const dbPath = join(tmpDir, 'wal.db');
      const db = createDatabase(dbPath, logger);
      runMigrations(db, logger);
      const chat = createChatStores(db, '-9001');

      chat.events.persistEvent({
        receivedAtMs: 1_000,
        timestampSec: 1_700_000_001,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: 'w1',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: 'before concurrent queries',
          content: [{ type: 'text', text: 'before concurrent queries' }],
          attachments: [],
        },
      });
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      // Concurrent child-process queries must never drop the parent process's POSIX fcntl WAL locks.
      const [q1, q2] = await Promise.all([
        chat.events.querySql('SELECT message_id FROM messages'),
        chat.events.querySql("SELECT m.message_id FROM fts_search('concurrent', 'messages') s JOIN messages m ON m.event_id = s.event_id"),
      ]);
      expect(q1.rows).toEqual([['w1']]);
      expect(q2.rows).toEqual([['w1']]);
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      // Subsequent writes on the parent connection must remain visible to new child queries and external readers.
      chat.events.persistEvent({
        receivedAtMs: 2_000,
        timestampSec: 1_700_000_002,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: 'w2',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: 'after concurrent queries',
          content: [{ type: 'text', text: 'after concurrent queries' }],
          attachments: [],
        },
      });

      const q3 = await chat.events.querySql('SELECT message_id FROM messages ORDER BY event_id ASC');
      expect(q3.rows).toEqual([['w1'], ['w2']]);
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      db.$client.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
