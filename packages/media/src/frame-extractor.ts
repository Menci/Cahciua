/// <reference path="./types/ffprobe-static.d.ts" />
/// <reference path="./types/lottie-frame.d.ts" />

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import { NonRetriableEnrichmentError } from '@cahciua/contracts';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const FRAME_MAX_EDGE = 512;
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB
const DEFAULT_MAX_FRAMES = 5;

const getFfmpegPath = async (): Promise<string> =>
  (await import('ffmpeg-static')).default!;

const getFfprobePath = async (): Promise<string> =>
  (await import('ffprobe-static')).default.path;

const toDecodeError = (message: string, error: unknown, signal?: AbortSignal): NonRetriableEnrichmentError => {
  signal?.throwIfAborted();
  return new NonRetriableEnrichmentError(message, { cause: error });
};

const hashBuffer = (buffer: Buffer): string =>
  createHash('sha256').update(buffer).digest('hex');

export const deduplicateFramesWithTimestamps = (
  frames: readonly Buffer[],
  frameTimestamps?: readonly number[],
): { frames: Buffer[]; frameTimestamps?: number[] } => {
  const seen = new Set<string>();
  const uniqueFrames: Buffer[] = [];
  const uniqueTimestamps: number[] = [];
  const validTimestamps = frameTimestamps?.length === frames.length ? frameTimestamps : undefined;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    const hash = hashBuffer(frame);
    if (!seen.has(hash)) {
      seen.add(hash);
      uniqueFrames.push(frame);
      if (validTimestamps) uniqueTimestamps.push(validTimestamps[i]!);
    }
  }
  return {
    frames: uniqueFrames,
    ...(validTimestamps ? { frameTimestamps: uniqueTimestamps } : {}),
  };
};

export const deduplicateFrames = (frames: Buffer[]): Buffer[] =>
  deduplicateFramesWithTimestamps(frames).frames;

export interface FrameExtractionResult {
  frames: Buffer[];
  cacheKey: string;
  frameTimestamps?: number[];
}

export interface FrameCandidate {
  type: string;
  isAnimatedSticker?: boolean;
  isVideoSticker?: boolean;
  mimeType?: string;
}

export interface FrameSource extends FrameCandidate {
  type: 'animation' | 'sticker';
}

export const canExtractFrames = <T extends FrameCandidate>(att: T): att is T & FrameSource => {
  if (att.type === 'animation') return true;
  if (att.type === 'sticker' && (att.isVideoSticker || att.isAnimatedSticker))
    return true;
  return false;
};

/** Pick equidistant frame indices: ≤MAX keep all, >MAX pick MAX equidistant. */
const pickFrameIndices = (totalFrames: number, maxFrames = DEFAULT_MAX_FRAMES): number[] => {
  if (totalFrames <= 0) return [0];
  if (totalFrames <= maxFrames) return Array.from({ length: totalFrames }, (_, i) => i);
  // Equidistant: include first and last frame
  return Array.from({ length: maxFrames }, (_, i) =>
    Math.round(i * (totalFrames - 1) / (maxFrames - 1)));
};

const resizeFrame = (buffer: Buffer): Promise<Buffer> =>
  sharp(buffer)
    .resize(FRAME_MAX_EDGE, FRAME_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .png()
    .toBuffer();

// --- GIF extraction via sharp ---

const extractGifFrames = async (
  buffer: Buffer,
  maxFrames: number,
  signal?: AbortSignal,
): Promise<{ frames: Buffer[]; frameTimestamps?: number[] }> => {
  signal?.throwIfAborted();
  try {
    const meta = await sharp(buffer).metadata();
    signal?.throwIfAborted();
    const totalFrames = meta.pages ?? 1;
    const indices = pickFrameIndices(totalFrames, maxFrames);
    const frames = await Promise.all(indices.map(async idx => {
      signal?.throwIfAborted();
      const raw = await sharp(buffer, { page: idx }).png().toBuffer();
      signal?.throwIfAborted();
      return await resizeFrame(raw);
    }));
    let frameTimestamps: number[] | undefined;
    if (totalFrames > 1) {
      const delays = meta.delay;
      const cumulativeSec: number[] = [];
      let accMs = 0;
      for (let i = 0; i < totalFrames; i++) {
        cumulativeSec.push(accMs / 1000);
        const rawDelay = delays?.[i];
        accMs += rawDelay !== undefined && rawDelay > 0 ? rawDelay : 100;
      }
      frameTimestamps = indices.map(idx => cumulativeSec[idx]!);
    }
    return { frames, ...(frameTimestamps ? { frameTimestamps } : {}) };
  } catch (error) {
    throw toDecodeError('Failed to decode GIF frames', error, signal);
  }
};

// --- MP4/WEBM extraction via ffmpeg ---

// Container metadata (`nb_frames`, `r_frame_rate`) describes stored packets, not
// what the decoder emits: an edit list from a stream-copied cut hides leading
// packets, and VFR streams report a timebase-like rate. `select` numbers the
// decoded frames, so we index and timestamp exactly those, from one decode pass.
const probeDecodedFrameTimes = async (filePath: string, signal?: AbortSignal): Promise<number[]> => {
  signal?.throwIfAborted();
  const ffprobe = await getFfprobePath();
  signal?.throwIfAborted();
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(ffprobe, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'frame=best_effort_timestamp_time',
      '-of', 'csv=p=0',
      filePath,
    ], { maxBuffer: 10 * 1024 * 1024, ...(signal ? { signal } : {}) }));
  } catch (error) {
    signal?.throwIfAborted();
    if (typeof (error as { code?: unknown }).code === 'number')
      throw new NonRetriableEnrichmentError('ffprobe failed to decode video frames', { cause: error });
    throw error;
  }
  const times = stdout.split('\n').filter(line => line.trim() !== '').map(line => {
    const time = Number(line.trim().replace(/,$/, ''));
    if (!Number.isFinite(time))
      throw new NonRetriableEnrichmentError(`ffprobe returned a non-numeric frame time: ${line}`);
    return time;
  });
  if (times.length === 0) throw new NonRetriableEnrichmentError('ffprobe decoded no video frames');
  return times;
};

const extractVideoFrames = async (
  buffer: Buffer,
  maxFrames: number,
  signal?: AbortSignal,
): Promise<{ frames: Buffer[]; frameTimestamps: number[] }> => {
  signal?.throwIfAborted();
  const ffmpeg = await getFfmpegPath();
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'cahciua-frames-'));
  const inputPath = join(dir, 'input');

  try {
    await writeFile(inputPath, buffer, signal ? { signal } : undefined);
    const frameTimes = await probeDecodedFrameTimes(inputPath, signal);
    signal?.throwIfAborted();
    const indices = pickFrameIndices(frameTimes.length, maxFrames);
    const selectExpr = indices.map(n => `eq(n\\,${n})`).join('+');
    const outputPattern = join(dir, 'frame_%d.png');

    try {
      await execFileAsync(ffmpeg, [
        '-i', inputPath,
        '-vf', `select='${selectExpr}'`,
        '-vsync', 'vfr',
        outputPattern,
      ], { maxBuffer: 50 * 1024 * 1024, ...(signal ? { signal } : {}) });
    } catch (error) {
      signal?.throwIfAborted();
      if (typeof (error as { code?: unknown }).code === 'number')
        throw new NonRetriableEnrichmentError('ffmpeg failed to extract video frames', { cause: error });
      throw error;
    }

    // ffmpeg outputs 1-indexed: frame_1.png, frame_2.png, ...
    const frames: Buffer[] = [];
    for (let i = 1; i <= indices.length; i++) {
      signal?.throwIfAborted();
      try {
        const raw = await sharp(join(dir, `frame_${i}.png`)).png().toBuffer();
        signal?.throwIfAborted();
        frames.push(await resizeFrame(raw));
      } catch (error) {
        throw toDecodeError(`Failed to decode extracted video frame ${i}`, error, signal);
      }
    }

    const startTime = frameTimes[0]!;
    const frameTimestamps = indices.map(i => frameTimes[i]! - startTime);
    return { frames, frameTimestamps };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

// --- TGS (Lottie) extraction via lottie-frame ---

const extractTgsFrames = async (
  buffer: Buffer,
  maxFrames: number,
  signal?: AbortSignal,
): Promise<{ frames: Buffer[]; frameTimestamps?: number[] }> => {
  signal?.throwIfAborted();
  let lottieJson: Buffer;
  let rawParsed: unknown;
  try {
    lottieJson = gunzipSync(buffer);
    rawParsed = JSON.parse(lottieJson.toString('utf-8'));
  } catch (error) {
    throw new NonRetriableEnrichmentError('Failed to parse TGS Lottie payload', { cause: error });
  }
  if (typeof rawParsed !== 'object' || rawParsed === null || Array.isArray(rawParsed))
    throw new NonRetriableEnrichmentError('TGS Lottie payload must be a JSON object');
  const parsed = rawParsed as Record<string, unknown>;
  const numberField = (name: string): number => {
    const value = parsed[name];
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new NonRetriableEnrichmentError(`TGS field ${name} must be a finite number`);
    return value;
  };
  const inPoint = numberField('ip');
  const outPoint = numberField('op');
  // rlottie exposes valid frame indices as 0..totalFrame()-1. Lottie `op` may be
  // fractional; rounding can select `totalFrame()` itself and crash native export.
  const totalFrames = Math.max(1, Math.floor(outPoint - inPoint));
  const width = numberField('w');
  const height = numberField('h');
  const fps = numberField('fr');
  if (outPoint <= inPoint || width <= 0 || height <= 0 || fps <= 0)
    throw new NonRetriableEnrichmentError('TGS dimensions, frame range, and frame rate must be positive');

  const indices = pickFrameIndices(totalFrames, maxFrames);

  // lottie-frame is a CJS native addon
  const { exportFrame } = await import('lottie-frame');
  signal?.throwIfAborted();

  let frames: Buffer[];
  try {
    frames = await Promise.all(indices.map(async frameIdx => {
      signal?.throwIfAborted();
      // lottie-frame uses 0-based absolute frame indices (not Lottie's ip..op range)
      const png: Buffer = await exportFrame(lottieJson, {
        frame: frameIdx,
        width: Math.min(width, FRAME_MAX_EDGE),
        height: Math.min(height, FRAME_MAX_EDGE),
        quality: 80,
      });
      signal?.throwIfAborted();
      return await resizeFrame(png);
    }));
  } catch (error) {
    throw toDecodeError('Failed to render TGS frames', error, signal);
  }

  const frameTimestamps = indices.map(i => i / fps);
  return { frames, frameTimestamps };
};

export const extractFrames = async (
  buffer: Buffer,
  att: FrameCandidate,
  maxFrames = DEFAULT_MAX_FRAMES,
  signal?: AbortSignal,
): Promise<FrameExtractionResult> => {
  signal?.throwIfAborted();
  if (buffer.length > MAX_FILE_SIZE)
    throw new NonRetriableEnrichmentError(`Animation file too large: ${buffer.length} bytes (max ${MAX_FILE_SIZE})`);

  const cacheKey = hashBuffer(buffer);

  // Detect TGS by gzip magic bytes rather than relying solely on sticker flags.
  const isGzip = buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;

  let result: { frames: Buffer[]; frameTimestamps?: number[] };
  if (isGzip) {
    // TGS (gzipped Lottie JSON)
    result = await extractTgsFrames(buffer, maxFrames, signal);
  } else if (att.mimeType === 'image/gif') {
    // Native GIF (rare — Telegram usually converts to MP4)
    result = await extractGifFrames(buffer, maxFrames, signal);
  } else {
    // MP4 (animation/GIF) or WEBM (video sticker)
    result = await extractVideoFrames(buffer, maxFrames, signal);
  }

  signal?.throwIfAborted();
  if (result.frames.length === 0)
    throw new NonRetriableEnrichmentError('No frames extracted from animation');

  return { frames: result.frames, cacheKey, frameTimestamps: result.frameTimestamps };
};
