import type { CodemodeKvSnapshot, CodemodeKvStore, JsonValue } from '@cahciua/contracts';
import { and, asc, eq } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { codemodeStore } from './schema';

const DEFAULT_MAX_KEYS = 4_096;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

const MISSING = Symbol('missing');

interface ActiveSnapshotState {
  readonly pinned: Map<string, string | typeof MISSING>;
  closed: boolean;
}

export interface CreateSqliteCodemodeStoreOptions {
  readonly maxKeys?: number;
  readonly maxTotalBytes?: number;
}

export const clearCodemodeStore = (
  db: DB,
  chatId: string,
  scopeKey: string,
): void => {
  db.delete(codemodeStore)
    .where(and(
      eq(codemodeStore.chatId, chatId),
      eq(codemodeStore.scopeKey, scopeKey),
    ))
    .run();
};

export const createSqliteCodemodeStore = (
  db: DB,
  chatId: string,
  scopeKey: string,
  options: CreateSqliteCodemodeStoreOptions = {},
): CodemodeKvStore => {
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const activeSnapshots = new Set<ActiveSnapshotState>();

  // Monotonic timestamp guarantees deterministic read/write LRU ordering even within the same millisecond.
  let lastClockMs = 0;
  const nextAccessTime = (): number => {
    const now = Date.now();
    lastClockMs = now > lastClockMs ? now : lastClockMs + 1;
    return lastClockMs;
  };

  const loadRawKey = (key: string): string | undefined => {
    const row = db
      .select({ valueJson: codemodeStore.valueJson })
      .from(codemodeStore)
      .where(and(
        eq(codemodeStore.chatId, chatId),
        eq(codemodeStore.scopeKey, scopeKey),
        eq(codemodeStore.key, key),
      ))
      .limit(1)
      .get();
    return row?.valueJson;
  };

  // Copy-on-write isolation for concurrent cells: only keys mutated/evicted while another
  // cell is running are pinned into that cell's shadow map; idle/single-cell commits pay O(0).
  const pinKeyForActiveSnapshots = (key: string): void => {
    if (activeSnapshots.size === 0) return;
    let needsPin = false;
    for (const snap of activeSnapshots) {
      if (!snap.pinned.has(key)) {
        needsPin = true;
        break;
      }
    }
    if (!needsPin) return;
    const raw = loadRawKey(key);
    const pinnedValue = raw ?? MISSING;
    for (const snap of activeSnapshots) {
      if (!snap.pinned.has(key)) snap.pinned.set(key, pinnedValue);
    }
  };

  return {
    openSnapshot(): CodemodeKvSnapshot {
      const state: ActiveSnapshotState = { pinned: new Map(), closed: false };
      activeSnapshots.add(state);
      return {
        get(key: string): JsonValue | undefined {
          if (state.closed) return undefined;
          if (state.pinned.has(key)) {
            const raw = state.pinned.get(key)!;
            return raw === MISSING ? undefined : JSON.parse(raw) as JsonValue;
          }
          const raw = loadRawKey(key);
          return raw === undefined ? undefined : JSON.parse(raw) as JsonValue;
        },
        close(): void {
          if (state.closed) return;
          state.closed = true;
          activeSnapshots.delete(state);
          state.pinned.clear();
        },
      };
    },

    commit(writes: ReadonlyMap<string, JsonValue>, accessedKeys?: ReadonlySet<string>): void {
      if (writes.size === 0 && (!accessedKeys || accessedKeys.size === 0)) return;

      const prepared: Array<{ readonly key: string; readonly valueJson: string; readonly byteSize: number }> = [];
      let batchBytes = 0;
      for (const [key, value] of writes) {
        const valueJson = JSON.stringify(value);
        const byteSize = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(valueJson, 'utf8');
        if (byteSize > maxTotalBytes) {
          throw new Error(`Stored value for key "${key}" (${byteSize} bytes) exceeds store budget (${maxTotalBytes} bytes).`);
        }
        batchBytes += byteSize;
        prepared.push({ key, valueJson, byteSize });
      }
      if (prepared.length > maxKeys || batchBytes > maxTotalBytes) {
        throw new Error(`Stored batch (${prepared.length} keys, ${batchBytes} bytes) exceeds store budget (${maxKeys} keys, ${maxTotalBytes} bytes).`);
      }

      inTransaction(db, () => {
        // Refresh read-only hits first so recently loaded entries survive write-triggered LRU eviction.
        if (accessedKeys && accessedKeys.size > 0) {
          for (const key of accessedKeys) {
            if (writes.has(key)) continue;
            db.update(codemodeStore)
              .set({ lastAccessedAt: nextAccessTime() })
              .where(and(
                eq(codemodeStore.chatId, chatId),
                eq(codemodeStore.scopeKey, scopeKey),
                eq(codemodeStore.key, key),
              ))
              .run();
          }
        }

        if (prepared.length === 0) return;

        for (const item of prepared) {
          pinKeyForActiveSnapshots(item.key);
          const ts = nextAccessTime();
          db.insert(codemodeStore)
            .values({
              chatId,
              scopeKey,
              key: item.key,
              valueJson: item.valueJson,
              byteSize: item.byteSize,
              lastAccessedAt: ts,
              updatedAt: ts,
            })
            .onConflictDoUpdate({
              target: [
                codemodeStore.chatId,
                codemodeStore.scopeKey,
                codemodeStore.key,
              ],
              set: {
                valueJson: item.valueJson,
                byteSize: item.byteSize,
                lastAccessedAt: ts,
                updatedAt: ts,
              },
            })
            .run();
        }

        // Metadata-only LRU eviction: reads only (id, key, byte_size), never loading value_json blobs.
        const existing = db
          .select({
            id: codemodeStore.id,
            key: codemodeStore.key,
            byteSize: codemodeStore.byteSize,
          })
          .from(codemodeStore)
          .where(and(
            eq(codemodeStore.chatId, chatId),
            eq(codemodeStore.scopeKey, scopeKey),
          ))
          .orderBy(asc(codemodeStore.lastAccessedAt), asc(codemodeStore.id))
          .all();

        let totalBytes = existing.reduce((sum, row) => sum + row.byteSize, 0);
        let remainingCount = existing.length;
        for (const row of existing) {
          if (remainingCount <= maxKeys && totalBytes <= maxTotalBytes) break;
          pinKeyForActiveSnapshots(row.key);
          db.delete(codemodeStore)
            .where(eq(codemodeStore.id, row.id))
            .run();
          remainingCount -= 1;
          totalBytes -= row.byteSize;
        }
      });
    },

    clear(): void {
      inTransaction(db, () => {
        if (activeSnapshots.size > 0) {
          const rows = db
            .select({ key: codemodeStore.key, valueJson: codemodeStore.valueJson })
            .from(codemodeStore)
            .where(and(
              eq(codemodeStore.chatId, chatId),
              eq(codemodeStore.scopeKey, scopeKey),
            ))
            .all();
          for (const row of rows) {
            for (const snap of activeSnapshots) {
              if (!snap.pinned.has(row.key)) snap.pinned.set(row.key, row.valueJson);
            }
          }
        }
        clearCodemodeStore(db, chatId, scopeKey);
      });
    },
  };
};
