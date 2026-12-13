import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';

import { createDatabase, runMigrations } from './client';
import {
  appendPrimarySessionEntries,
  deletePrimarySessionEntriesBefore,
  loadPrimarySession,
  loadPrimarySessionEntries,
  upsertPrimarySession,
} from './persistence';
import type { ConversationEntry } from '../unified-api/types';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('primary-sessions-test');
const tempDirs: string[] = [];

const createTestDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cahciua-primary-sessions-'));
  tempDirs.push(dir);
  const db = createDatabase(join(dir, 'test.db'), logger);
  runMigrations(db, logger);
  return db;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('primary_sessions and primary_session_entries persistence', () => {
  it('migrates cleanly, upserts session metadata, round-trips Sharp images, and prunes older generations', async () => {
    const db = createTestDb();
    try {
      expect(loadPrimarySession(db, '-1001')).toBeNull();

      upsertPrimarySession(db, {
        chatId: '-1001',
        generation: 1,
        adapterKind: 'llm',
        modelName: 'gpt-5',
        systemHash: '',
        providerSessionId: null,
        compactionCursorMs: 0,
        lastFedEventId: 10,
        lastFedEventMs: 1000,
        needsSeed: false,
        updatedAt: 1001,
      });

      expect(loadPrimarySession(db, '-1001')).toMatchObject({
        generation: 1,
        adapterKind: 'llm',
        modelName: 'gpt-5',
        lastFedEventId: 10,
        needsSeed: false,
      });

      const img = sharp({
        create: { width: 2, height: 2, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
      }).png();

      const gen1Entries: Array<{ modelName: string; entry: ConversationEntry }> = [
        {
          modelName: 'input',
          entry: {
            kind: 'message',
            role: 'user',
            parts: [
              { kind: 'text', text: '<message id="1">look</message>' },
              { kind: 'image', image: img, detail: 'low' },
            ],
          },
        },
        {
          modelName: 'gpt-5',
          entry: {
            kind: 'message',
            role: 'assistant',
            parts: [{ kind: 'text', text: 'red square' }],
            reasoning: undefined,
          },
        },
      ];
      await appendPrimarySessionEntries(db, '-1001', 1, 0, gen1Entries);

      const loaded = await loadPrimarySessionEntries(db, '-1001', 1);
      expect(loaded).toHaveLength(2);
      expect(loaded[0]!.seq).toBe(0);
      expect(loaded[1]!.modelName).toBe('gpt-5');
      const userParts = loaded[0]!.entry.kind === 'message' && loaded[0]!.entry.role === 'user'
        ? loaded[0]!.entry.parts
        : [];
      expect(userParts[1]?.kind).toBe('image');
      if (userParts[1]?.kind === 'image') {
        const meta = await userParts[1].image.metadata();
        expect(meta.width).toBe(2);
        expect(meta.height).toBe(2);
      }

      // Generation 2 + pruning older generations
      upsertPrimarySession(db, {
        chatId: '-1001',
        generation: 2,
        adapterKind: 'acp:agy:agy',
        modelName: 'claude-sonnet|high',
        systemHash: 'abc123',
        providerSessionId: 'sess-42',
        compactionCursorMs: 5000,
        lastFedEventId: 25,
        lastFedEventMs: 6000,
        needsSeed: false,
        updatedAt: 6001,
      });
      await appendPrimarySessionEntries(db, '-1001', 2, 0, [{
        modelName: 'input',
        entry: { kind: 'message', role: 'user', parts: [{ kind: 'text', text: 'gen 2' }] },
      }]);
      deletePrimarySessionEntriesBefore(db, '-1001', 2);

      expect(await loadPrimarySessionEntries(db, '-1001', 1)).toEqual([]);
      expect(await loadPrimarySessionEntries(db, '-1001', 2)).toHaveLength(1);
      expect(loadPrimarySession(db, '-1001')).toMatchObject({
        generation: 2,
        adapterKind: 'acp:agy:agy',
        providerSessionId: 'sess-42',
        systemHash: 'abc123',
        compactionCursorMs: 5000,
      });
    } finally {
      db.$client.close();
    }
  });
});
