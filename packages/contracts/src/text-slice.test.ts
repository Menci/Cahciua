import { describe, expect, it } from 'vitest';

import { sliceUtf8Prefix, sliceUtf8Suffix, truncateUtf8HeadTail } from './text-slice';

describe('UTF-8 grapheme-safe prompt slicing', () => {
  it('truncates UTF-8 strings on grapheme cluster boundaries without splitting ZWJ emoji or combining sequences', () => {
    const family = '👨‍👩‍👧‍👦'; // 25 UTF-8 bytes as a single ZWJ grapheme cluster
    const accented = 'e\u0301'; // 3 UTF-8 bytes as a combining sequence

    expect(sliceUtf8Prefix(`a${family}b`, 25)).toBe('a');
    expect(sliceUtf8Prefix(`a${family}b`, 26)).toBe(`a${family}`);
    expect(sliceUtf8Suffix(`a${family}b`, 25)).toBe('b');
    expect(sliceUtf8Suffix(`a${family}b`, 26)).toBe(`${family}b`);

    expect(sliceUtf8Prefix(`a${accented}b`, 2)).toBe('a');
    expect(sliceUtf8Prefix(`a${accented}b`, 4)).toBe(`a${accented}`);
    expect(sliceUtf8Suffix(`a${accented}b`, 3)).toBe('b');
    expect(sliceUtf8Suffix(`a${accented}b`, 4)).toBe(`${accented}b`);

    const repeated = `${family}${accented}`.repeat(20);
    const budget = 140;
    const truncated = truncateUtf8HeadTail(repeated, budget);
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(budget);
    const [head, tail] = truncated.split(/\n\.\.\. \[truncated \d+ bytes to fit prompt budget\] \.\.\.\n/);
    expect(head).toBeDefined();
    expect(tail).toBeDefined();
    expect(head!.endsWith('\u200d')).toBe(false);
    expect(tail!.startsWith('\u200d')).toBe(false);
    expect(tail!.startsWith('\u0301')).toBe(false);
    expect(head!).toMatch(/^(?:👨‍👩‍👧‍👦|e\u0301)*$/u);
    expect(tail!).toMatch(/^(?:👨‍👩‍👧‍👦|e\u0301)*$/u);

    const tiny = truncateUtf8HeadTail(repeated, 30);
    expect(Buffer.byteLength(tiny, 'utf8')).toBeLessThanOrEqual(30);
    expect(tiny).toBe(`${family}${accented}`);
    expect(truncateUtf8HeadTail(repeated, 0)).toBe('');
  });
});
