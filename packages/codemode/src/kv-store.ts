import type { CodemodeKeyValueSnapshot, CodemodeKeyValueStore, JsonValue } from './types';

export interface MemoryKvStoreOptions {
  readonly maxKeys?: number;
  readonly maxTotalBytes?: number;
}

const DEFAULT_MAX_KEYS = 4_096;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export const createMemoryKvStore = (
  options: MemoryKvStoreOptions = {},
): CodemodeKeyValueStore => {
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  // Ordered from least-recently-used (head) to most-recently-used (tail) across both reads and writes.
  const entries = new Map<string, { value: JsonValue; bytes: number }>();
  let totalBytes = 0;

  return {
    openSnapshot(): CodemodeKeyValueSnapshot {
      const snap = new Map<string, JsonValue>();
      for (const [k, v] of entries) snap.set(k, v.value);
      return {
        get: key => snap.get(key),
        close: () => { snap.clear(); },
      };
    },

    commit(writes: ReadonlyMap<string, JsonValue>, accessedKeys?: ReadonlySet<string>): void {
      // Pre-validate the entire batch before mutating so oversized writes leave the store untouched.
      const prepared: Array<{ readonly key: string; readonly value: JsonValue; readonly bytes: number }> = [];
      let batchBytes = 0;
      for (const [key, value] of writes) {
        const serialized = JSON.stringify(value);
        const bytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(serialized, 'utf8');
        if (bytes > maxTotalBytes) {
          throw new Error(`Stored value for key "${key}" (${bytes} bytes) exceeds store budget (${maxTotalBytes} bytes).`);
        }
        batchBytes += bytes;
        prepared.push({ key, value, bytes });
      }
      if (prepared.length > maxKeys || batchBytes > maxTotalBytes) {
        throw new Error(`Stored batch (${prepared.length} keys, ${batchBytes} bytes) exceeds store budget (${maxKeys} keys, ${maxTotalBytes} bytes).`);
      }

      // Refresh read-only keys to tail first so recently loaded entries survive write-triggered eviction.
      if (accessedKeys) {
        for (const key of accessedKeys) {
          if (writes.has(key)) continue;
          const existing = entries.get(key);
          if (!existing) continue;
          entries.delete(key);
          entries.set(key, existing);
        }
      }

      for (const { key, value, bytes } of prepared) {
        const existing = entries.get(key);
        if (existing) {
          totalBytes -= existing.bytes;
          entries.delete(key);
        }
        while (entries.size >= maxKeys || totalBytes + bytes > maxTotalBytes) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          const evicted = entries.get(oldest)!;
          totalBytes -= evicted.bytes;
          entries.delete(oldest);
        }
        entries.set(key, { value, bytes });
        totalBytes += bytes;
      }
    },

    clear(): void {
      entries.clear();
      totalBytes = 0;
    },
  };
};
