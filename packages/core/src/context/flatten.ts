import { truncateUtf8HeadTail } from '@cahciua/contracts';
import type { ContextPiece, ContextSegment, ImageDescriber } from '@cahciua/contracts';
import type { InputPart, TranscriptItem } from '@cahciua/llm';

import {
  coalesceGroupedTextPieces,
  coalesceTextPieces,
  estimatePiecesTokens,
  estimatePieceTokens,
  formatImageDescriptionText,
  formatSummaryPiece,
  formatSummaryText,
  renderToolCallPieces,
} from './format';
import { inputPartToPiece } from './llm-parts';

interface FlattenHistorySegment {
  readonly content: readonly ContextPiece[];
  readonly cacheGroup?: number;
}

interface FlattenHistoryOptions {
  summary?: string;
  /** Inserted after `summary` and before history segments as an uncoalesced block. */
  header?: string;
  /** Drop oldest whole history segments when estimated tokens exceed this cap. */
  maxTokens?: number;
  /** Drop oldest whole history segments, then trim or drop surviving text blocks (preserving images) to fit this UTF-8 text byte cap. */
  maxBytes?: number;
  /** Appended after history as an uncoalesced block; excluded from `hasHistory`. */
  trailer?: string;
  /** Applied after segment eviction, downgrading oldest overflowing history images to text. */
  imageBudget?: {
    maxImagesAllowed: number;
    describeImage: ImageDescriber;
  };
}

interface FlattenedHistory {
  pieces: ContextPiece[];
  keptImages: number;
  hasHistory: boolean;
}

const stripSummaryPrefixFromParts = (
  parts: readonly InputPart[],
  summary: string,
): readonly InputPart[] => {
  const first = parts[0];
  return first?.kind === 'text' && first.text === formatSummaryText(summary)
    ? parts.slice(1)
    : parts;
};

export const transcriptToSegments = (
  items: readonly TranscriptItem[],
  options?: {
    /** Strip an exact leading `formatSummaryText(summary)` block from the first user message. */
    stripLeadingSummary?: string;
  },
): ContextSegment[] => {
  const toolCallIds = new Set<string>();
  const resultsByCallId = new Map<string, InputPart[]>();
  for (const item of items) {
    if (item.kind === 'tool_call')
      toolCallIds.add(item.callId);
    else if (item.kind === 'tool_result')
      resultsByCallId.set(item.callId, item.parts);
  }
  for (const callId of resultsByCallId.keys()) {
    if (!toolCallIds.has(callId))
      throw new Error(`Transcript contains orphan tool_result for callId "${callId}"`);
  }

  let strippedSummary = false;
  const segments: ContextSegment[] = [];

  for (const item of items) {
    if (item.kind === 'tool_result') continue;
    if (item.kind === 'message') {
      let parts: readonly InputPart[] = item.parts;
      if (item.role === 'user' && !strippedSummary && options?.stripLeadingSummary) {
        strippedSummary = true;
        parts = stripSummaryPrefixFromParts(parts, options.stripLeadingSummary);
      }
      if (parts.length === 0) continue;
      const pieces = parts.map(inputPartToPiece);

      const content = item.role === 'assistant'
        ? coalesceTextPieces([
            { type: 'text', text: '[Assistant]' },
            ...pieces,
            { type: 'text', text: '[/Assistant]' },
          ])
        : coalesceTextPieces(pieces);
      segments.push({ receivedAtMs: 0, content });
      continue;
    }

    const matched = resultsByCallId.get(item.callId);
    const content = renderToolCallPieces({
      name: item.name,
      args: item.args,
      ...(matched !== undefined ? { result: matched.map(inputPartToPiece) } : {}),
    });
    segments.push({ receivedAtMs: 0, content });
  }

  return segments;
};

const pieceTextBytes = (piece: ContextPiece): number =>
  piece.type === 'text' ? Buffer.byteLength(piece.text, 'utf8') : 0;

const segmentTextBytes = (seg: FlattenHistorySegment): number => {
  let bytes = 0;
  for (const piece of seg.content) {
    if (piece.type === 'text')
      bytes += Buffer.byteLength(piece.text, 'utf8') + 1;
  }
  return bytes;
};

const countPiecesImages = (pieces: readonly ContextPiece[]): number => {
  let count = 0;
  for (const piece of pieces) {
    if (piece.type === 'image') count++;
  }
  return count;
};

const enforceTextByteCap = (
  pieces: ContextPiece[],
  maxBytes: number,
  hasProtectedTail: boolean,
): ContextPiece[] => {
  const totalBytes = pieces.reduce((sum, piece) => sum + pieceTextBytes(piece), 0);
  if (totalBytes <= maxBytes) return pieces;

  const tailStart = hasProtectedTail ? pieces.length - 1 : pieces.length;
  const tailPiece = hasProtectedTail ? pieces[tailStart] : undefined;
  const tailBytes = tailPiece?.type === 'text' ? Buffer.byteLength(tailPiece.text, 'utf8') : 0;

  if (tailPiece?.type === 'text' && tailBytes > maxBytes) {
    // Hard wire cap: when the protected tail alone exceeds `maxBytes`, drop history text and cap the tail.
    const cappedTail = truncateUtf8HeadTail(tailPiece.text, maxBytes);
    return [
      ...pieces.slice(0, tailStart).filter(piece => piece.type === 'image'),
      ...(cappedTail.length > 0 ? [{ type: 'text' as const, text: cappedTail }] : []),
    ];
  }

  const historyTextSlots: Array<{ idx: number; piece: Extract<ContextPiece, { type: 'text' }> }> = [];
  for (let i = 0; i < tailStart; i++) {
    const piece = pieces[i]!;
    if (piece.type === 'text') historyTextSlots.push({ idx: i, piece });
  }

  let remainingBudget = maxBytes - tailBytes;
  const trimmed = [...pieces];
  for (let k = historyTextSlots.length - 1; k >= 0; k--) {
    const { idx, piece } = historyTextSlots[k]!;
    const bytes = Buffer.byteLength(piece.text, 'utf8');
    if (bytes <= remainingBudget) {
      remainingBudget -= bytes;
      continue;
    }
    if (remainingBudget > 0) {
      trimmed[idx] = { type: 'text', text: truncateUtf8HeadTail(piece.text, remainingBudget) };
      remainingBudget = 0;
    } else {
      trimmed[idx] = { type: 'text', text: '' };
    }
  }
  return trimmed.filter(piece => piece.type === 'image' || piece.text.length > 0);
};

/**
 * Flattens segments into prompt pieces: drops oldest whole segments first
 * (retaining at least one, keeping multimodal messages and `[Tool Call: ...]`
 * blocks atomic) to fit `maxTokens` / `maxBytes`, downgrades overflowing images
 * among surviving segments via `imageBudget`, coalesces adjacent text per
 * `cacheGroup` with `summary`/`header`/`trailer` in separate blocks, and
 * enforces a final UTF-8 text byte cap when `maxBytes` is set.
 */
export const flattenHistory = async (
  segments: readonly FlattenHistorySegment[],
  options: FlattenHistoryOptions = {},
): Promise<FlattenedHistory> => {
  const summaryPiece = formatSummaryPiece(options.summary);
  const headerPiece: ContextPiece | undefined = options.header && options.header.trim().length > 0
    ? { type: 'text', text: options.header }
    : undefined;
  const trailerPiece: ContextPiece | undefined = options.trailer && options.trailer.trim().length > 0
    ? { type: 'text', text: options.trailer }
    : undefined;

  const keptSegments = segments.filter(seg => seg.content.length > 0);
  const hasHistory = keptSegments.length > 0 || summaryPiece !== undefined || headerPiece !== undefined;
  if (!hasHistory) {
    if (!trailerPiece) return { pieces: [], keptImages: 0, hasHistory: false };
    const text = options.maxBytes !== undefined
      ? truncateUtf8HeadTail(trailerPiece.text, options.maxBytes)
      : trailerPiece.text;
    return {
      pieces: text.length > 0 ? [{ type: 'text', text }] : [],
      keptImages: 0,
      hasHistory: false,
    };
  }

  const fixedHistoryTokens = (summaryPiece ? estimatePieceTokens(summaryPiece) : 0)
    + (headerPiece ? estimatePieceTokens(headerPiece) : 0);

  if (options.maxTokens !== undefined && keptSegments.length > 1) {
    let totalTokens = fixedHistoryTokens + keptSegments.reduce((sum, seg) => sum + estimatePiecesTokens(seg.content), 0);
    while (totalTokens > options.maxTokens && keptSegments.length > 1)
      totalTokens -= estimatePiecesTokens(keptSegments.shift()!.content);
  }

  const fixedBytes = (summaryPiece ? pieceTextBytes(summaryPiece) + 1 : 0)
    + (headerPiece ? pieceTextBytes(headerPiece) + 1 : 0)
    + (trailerPiece ? pieceTextBytes(trailerPiece) + 1 : 0);

  if (options.maxBytes !== undefined && keptSegments.length > 1) {
    let totalBytes = fixedBytes + keptSegments.reduce((sum, seg) => sum + segmentTextBytes(seg), 0);
    while (totalBytes > options.maxBytes && keptSegments.length > 1)
      totalBytes -= segmentTextBytes(keptSegments.shift()!);
  }

  const grouped: Array<{ piece: ContextPiece; group: number | undefined }> = [];
  for (const seg of keptSegments) {
    for (const piece of seg.content)
      grouped.push({ piece, group: seg.cacheGroup });
  }

  const imageBudget = options.imageBudget;
  if (imageBudget) {
    const imageSlots: Array<{ idx: number; piece: Extract<ContextPiece, { type: 'image' }> }> = [];
    for (let i = 0; i < grouped.length; i++) {
      const piece = grouped[i]!.piece;
      if (piece.type === 'image') imageSlots.push({ idx: i, piece });
    }
    const downgradeCount = imageSlots.length - imageBudget.maxImagesAllowed;
    if (downgradeCount > 0) {
      const targetSlots = imageSlots.slice(0, downgradeCount);
      const descriptions = await Promise.all(targetSlots.map(async ({ piece }) =>
        await imageBudget.describeImage({
          buffer: piece.data,
          ...(piece.detail ? { detail: piece.detail } : {}),
        })));
      for (let i = 0; i < targetSlots.length; i++) {
        const { idx } = targetSlots[i]!;
        grouped[idx] = {
          piece: { type: 'text', text: formatImageDescriptionText(descriptions[i]!) },
          group: grouped[idx]!.group,
        };
      }
    }
  }

  // Coalesce adjacent text within each `cacheGroup` bucket to stay within
  // Anthropic's 20-block prompt cache lookback while keeping prior Probe
  // checkpoint buckets block-identical; keep `summary`, `header`, and `trailer`
  // in separate blocks so `summary` stays immutable and single-message requests
  // can place `cache_control` before the volatile `trailer`.
  const coalesced = coalesceGroupedTextPieces(grouped);
  let pieces: ContextPiece[] = [
    ...(summaryPiece ? [summaryPiece] : []),
    ...(headerPiece ? [headerPiece] : []),
    ...coalesced,
    ...(trailerPiece ? [trailerPiece] : []),
  ];

  if (options.maxBytes !== undefined)
    pieces = enforceTextByteCap(pieces, options.maxBytes, trailerPiece !== undefined);

  return {
    pieces,
    keptImages: countPiecesImages(pieces),
    hasHistory: true,
  };
};
