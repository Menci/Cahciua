import { execFile } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { NonRetriableEnrichmentError } from '@cahciua/contracts';
import ffmpegPath from 'ffmpeg-static';
import { describe, expect, it } from 'vitest';

import { canExtractFrames, extractFrames } from './frame-extractor';
import type { FrameCandidate } from './frame-extractor';

const exec = promisify(execFile);

describe('canExtractFrames', () => {
  const cases: [string, FrameCandidate, boolean][] = [
    ['animation', { type: 'animation' }, true],
    ['video sticker', { type: 'sticker', isVideoSticker: true }, true],
    ['animated sticker (TGS)', { type: 'sticker', isAnimatedSticker: true }, true],
    ['animated custom emoji', { type: 'sticker', isAnimatedSticker: true }, true],
    ['static sticker', { type: 'sticker' }, false],
    ['photo', { type: 'photo' }, false],
    ['video', { type: 'video' }, false],
    ['document', { type: 'document' }, false],
  ];

  for (const [label, att, expected] of cases) {
    it(`${label} → ${expected}`, () => {
      expect(canExtractFrames(att)).toBe(expected);
    });
  }
});

describe('extractFrames', () => {
  it('TGS: ≤5 frames → keep all', async () => {
    const lottie = { v: '5.5.2', fr: 30, ip: 0, op: 3, w: 64, h: 64, layers: [] };
    const tgs = gzipSync(Buffer.from(JSON.stringify(lottie)));
    const result = await extractFrames(tgs, { type: 'sticker', isAnimatedSticker: true } as FrameCandidate);
    expect(result.frames).toHaveLength(3);
    for (const f of result.frames) expect(f.length).toBeGreaterThan(0);

    const single = await extractFrames(tgs, { type: 'sticker', isAnimatedSticker: true } as FrameCandidate, 1);
    expect(single.frames).toHaveLength(1);
    expect(single.frameTimestamps).toEqual([0]);
  });

  it('TGS: >5 frames → equidistant 5', async () => {
    const lottie = { v: '5.5.2', fr: 30, ip: 0, op: 60, w: 64, h: 64, layers: [] };
    const tgs = gzipSync(Buffer.from(JSON.stringify(lottie)));
    const result = await extractFrames(tgs, { type: 'sticker', isAnimatedSticker: true } as FrameCandidate);
    expect(result.frames).toHaveLength(5);
  });

  it('TGS: frameTimestamps present when fr > 0', async () => {
    const lottie = { v: '5.5.2', fr: 30, ip: 0, op: 60, w: 64, h: 64, layers: [] };
    const tgs = gzipSync(Buffer.from(JSON.stringify(lottie)));
    const result = await extractFrames(tgs, { type: 'sticker', isAnimatedSticker: true } as FrameCandidate);
    expect(result.frameTimestamps).toBeDefined();
    expect(result.frameTimestamps).toHaveLength(result.frames.length);
    for (const t of result.frameTimestamps!) expect(t).toBeGreaterThanOrEqual(0);
  });

  it('MP4: extracts 5 equidistant frames with timestamps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vitest-frames-'));
    try {
      const videoPath = join(dir, 'test.mp4');
      await exec(ffmpegPath!, [
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=30',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoPath,
      ]);
      const buf = await readFile(videoPath);
      const result = await extractFrames(buf, { type: 'animation', mimeType: 'video/mp4' } as FrameCandidate);
      expect(result.frames.length).toBe(5);
      for (const f of result.frames) expect(f.length).toBeGreaterThan(0);
      // Video should have frameTimestamps
      expect(result.frameTimestamps).toBeDefined();
      expect(result.frameTimestamps).toHaveLength(result.frames.length);
    } finally {
      await rm(dir, { recursive: true });
    }
  }, 30000);

  it('MP4: selects only frames that decode when container metadata overcounts them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vitest-frames-'));
    try {
      const sourcePath = join(dir, 'source.mp4');
      const trimmedPath = join(dir, 'trimmed.mp4');
      await exec(ffmpegPath!, [
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=64x64:rate=30',
        '-c:v', 'libx264', '-g', '60', '-pix_fmt', 'yuv420p', sourcePath,
      ]);
      // A stream-copied cut keeps every packet from the preceding keyframe but
      // adds an edit list that hides the leading ones, so `nb_frames` reports
      // 60 while only 45 frames decode.
      await exec(ffmpegPath!, ['-ss', '0.5', '-i', sourcePath, '-c', 'copy', trimmedPath]);
      const buf = await readFile(trimmedPath);
      const result = await extractFrames(buf, { type: 'animation', mimeType: 'video/mp4' } as FrameCandidate);
      expect(result.frames).toHaveLength(5);
      expect(result.frameTimestamps).toHaveLength(5);
      expect(result.frameTimestamps![0]).toBe(0);
      expect(result.frameTimestamps![4]).toBeCloseTo(44 / 30, 1);
    } finally {
      await rm(dir, { recursive: true });
    }
  }, 30000);

  it('rejects files exceeding 20MB and corrupt payloads with NonRetriableEnrichmentError', async () => {
    const huge = Buffer.alloc(21 * 1024 * 1024);
    await expect(extractFrames(huge, { type: 'animation' } as FrameCandidate))
      .rejects.toSatisfy(err => err instanceof NonRetriableEnrichmentError && err.message.includes('too large'));

    const corruptGif = Buffer.from('not-a-valid-gif');
    await expect(extractFrames(corruptGif, { type: 'animation', mimeType: 'image/gif' } as FrameCandidate))
      .rejects.toBeInstanceOf(NonRetriableEnrichmentError);

    const corruptTgs = gzipSync(Buffer.from('{"ip":0,"op":0,"w":0,"h":0,"fr":0}'));
    await expect(extractFrames(corruptTgs, { type: 'sticker', isAnimatedSticker: true } as FrameCandidate))
      .rejects.toBeInstanceOf(NonRetriableEnrichmentError);
  });

  it('rejects immediately when passed an already-aborted signal', async () => {
    const ac = new AbortController();
    ac.abort(new Error('cancelled before extraction'));
    const lottie = { v: '5.5.2', fr: 30, ip: 0, op: 3, w: 64, h: 64, layers: [] };
    const tgs = gzipSync(Buffer.from(JSON.stringify(lottie)));
    await expect(extractFrames(tgs, { type: 'sticker', isAnimatedSticker: true } as FrameCandidate, 5, ac.signal))
      .rejects.toThrow('cancelled before extraction');
  });
});
