import { createDatabase, createToolOutputStore, runMigrations } from '@cahciua/db';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { createTool } from './create-tool';
import { createReadToolOutputTool, MAX_READ_TOOL_OUTPUT_BYTES, MAX_READ_TOOL_OUTPUT_CHARS } from './read-tool-output';
import { filterSubagentInternalTools } from './subagent-tools';
import { wrapToolWithOutputTruncation } from './tool-output-truncation';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('tool-output-truncation-test');

describe('Unified SQLite tool-output truncation and read_tool_output', () => {
  it('stores oversized string outputs in SQLite within the UTF-8 byte budget on grapheme boundaries and paginates them losslessly via read_tool_output', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createToolOutputStore(db, '-1001');

      const family = '👨‍👩‍👧‍👦';
      const payload = `START_${family.repeat(80)}_MID_${'line\n'.repeat(10)}_END`;
      const rawTool = createTool({
        name: 'web_fetch',
        description: 'fetch page',
        schema: v.object({}),
        execute: async () => ({ content: payload, requiresFollowUp: true }),
      });

      const wrapped = wrapToolWithOutputTruncation(rawTool, store, 300);
      const res = await wrapped.execute({});
      expect(typeof res.content).toBe('string');
      const text = res.content as string;
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(300);
      expect(text).toContain('START_');
      expect(text).toContain('_END');
      expect(text).toContain('output_id=1');
      expect(text.split('\n\n')[0]).toMatch(/^START_(?:👨‍👩‍👧‍👦)+$/u);

      // Default budget keeps even CJK-heavy truncated outputs strictly under AGY's 10,163-byte ceiling.
      const defaultWrapped = wrapToolWithOutputTruncation(
        createTool({
          name: 'bash',
          description: 'cjk',
          schema: v.object({}),
          execute: () => ({ content: '汉'.repeat(5_000), requiresFollowUp: true }),
        }),
        store,
      );
      const defaultRes = defaultWrapped.execute({}) as { content: string };
      expect(Buffer.byteLength(defaultRes.content, 'utf8')).toBeLessThanOrEqual(9_000);
      expect(defaultRes.content).toContain('output_id=2');

      const reader = createReadToolOutputTool(store);
      // Wrapping read_tool_output is a no-op so paginated slices never recursively re-truncate.
      expect(wrapToolWithOutputTruncation(reader, store, 10)).toBe(reader);

      const page = await reader.execute({ output_id: 1 });
      expect(page.requiresFollowUp).toBe(true);
      const parsed = JSON.parse(page.content as string) as {
        output_id: number;
        tool_name: string;
        offset: number;
        next_offset: number;
        total_chars: number;
        byte_length: number;
        has_more: boolean;
        content: string;
      };
      expect(parsed).toMatchObject({
        output_id: 1,
        tool_name: 'web_fetch',
        offset: 0,
        next_offset: parsed.total_chars,
        byte_length: Buffer.byteLength(payload, 'utf8'),
        has_more: false,
        content: payload,
      });

      // CJK page is bounded by MAX_READ_TOOL_OUTPUT_BYTES even when limit exceeds it in characters.
      const cjkRawPage = (await reader.execute({
        output_id: 2,
        offset: 0,
        limit: MAX_READ_TOOL_OUTPUT_CHARS * 5,
      })).content as string;
      expect(Buffer.byteLength(cjkRawPage, 'utf8')).toBeLessThanOrEqual(9_000);
      const cjkParsed = JSON.parse(cjkRawPage) as { content: string; has_more: boolean; next_offset: number };
      expect(Buffer.byteLength(cjkParsed.content, 'utf8')).toBeLessThanOrEqual(MAX_READ_TOOL_OUTPUT_BYTES);
      expect(cjkParsed.has_more).toBe(true);
      expect(cjkParsed.next_offset).toBe(Math.floor(MAX_READ_TOOL_OUTPUT_BYTES / 3));

      const hugePayload = 'x'.repeat(MAX_READ_TOOL_OUTPUT_CHARS + 500);
      const hugeSaved = store.save('bash', hugePayload);
      const clampedRaw = (await reader.execute({
        output_id: hugeSaved.id,
        offset: 0,
        limit: MAX_READ_TOOL_OUTPUT_CHARS * 5,
      })).content as string;
      expect(Buffer.byteLength(clampedRaw, 'utf8')).toBeLessThanOrEqual(9_000);
      const clampedPage = JSON.parse(clampedRaw) as { content: string; has_more: boolean; next_offset: number };
      expect(clampedPage.content).toHaveLength(MAX_READ_TOOL_OUTPUT_CHARS);
      expect(clampedPage.has_more).toBe(true);
      expect(clampedPage.next_offset).toBe(MAX_READ_TOOL_OUTPUT_CHARS);

      const missing = JSON.parse((await reader.execute({ output_id: 999 })).content as string) as { error: unknown };
      expect(typeof missing.error).toBe('string');
    } finally {
      db.$client.close();
    }
  });

  it('truncates combined text parts inside InputPart[] within the byte budget while keeping image parts intact and preserves read_tool_output for subagents', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createToolOutputStore(db, '-1001');
      const imgBytes = Buffer.from('fake-webp');

      const mixedTool = createTool({
        name: 'read_image',
        description: 'mixed',
        schema: v.object({}),
        execute: () => ({
          content: [
            { kind: 'text', text: `HEAD_${'a'.repeat(180)}` },
            { kind: 'text', text: `${'b'.repeat(180)}_TAIL` },
            { kind: 'image', data: imgBytes, mimeType: 'image/webp', detail: 'high' },
          ],
          requiresFollowUp: true,
        }),
      });

      const wrapped = wrapToolWithOutputTruncation(mixedTool, store, 260);
      const res = wrapped.execute({});
      expect(res).not.toBeInstanceOf(Promise);
      const syncRes = res as { content: Array<{ kind: string; text?: string; data?: Buffer }>; requiresFollowUp: boolean };
      expect(syncRes.content).toHaveLength(2);
      expect(syncRes.content[0]!.kind).toBe('text');
      expect(Buffer.byteLength(syncRes.content[0]!.text!, 'utf8')).toBeLessThanOrEqual(260);
      expect(syncRes.content[0]!.text).toContain('output_id=1');
      expect(syncRes.content[1]).toEqual({ kind: 'image', data: imgBytes, mimeType: 'image/webp', detail: 'high' });

      const reader = createReadToolOutputTool(store);
      const filtered = filterSubagentInternalTools([mixedTool, reader], ['read_image']);
      expect(filtered.map(t => t.name)).toEqual(['read_image', 'read_tool_output']);
    } finally {
      db.$client.close();
    }
  });
});
