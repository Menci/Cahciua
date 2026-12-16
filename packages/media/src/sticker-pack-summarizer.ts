import { plainPrompt, retryTransient } from '@cahciua/contracts';
import type { ContentPart, StickerPackSheet } from '@cahciua/contracts';
import { callLlm } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import { renderStickerPackSummarySystemPrompt } from '@cahciua/prompts';
import type { Logger } from '@guiiai/logg';
import sharp from 'sharp';

const MAX_SUMMARY_PAGES = 4;
const SUMMARY_MAX_ATTEMPTS = 2;

const selectRepresentativeSheets = (
  sheets: readonly StickerPackSheet[],
): readonly StickerPackSheet[] => {
  if (sheets.length <= MAX_SUMMARY_PAGES) return sheets;
  const picked: StickerPackSheet[] = [];
  for (let i = 0; i < MAX_SUMMARY_PAGES; i++) {
    const idx = Math.round(i * (sheets.length - 1) / (MAX_SUMMARY_PAGES - 1));
    picked.push(sheets[idx]!);
  }
  return picked;
};

export interface SummarizeStickerPackParams {
  readonly endpoint: LlmEndpoint;
  readonly packId: string;
  readonly title: string;
  readonly stickerCount: number;
  readonly animatedCount: number;
  readonly sheets: readonly StickerPackSheet[];
  readonly signal?: AbortSignal;
  readonly logger: Logger;
}

export const summarizeStickerPack = async (
  params: SummarizeStickerPackParams,
): Promise<string> => {
  const { endpoint, packId, title, stickerCount, animatedCount, sheets, signal, logger } = params;
  signal?.throwIfAborted();
  const log = logger.withContext('media');

  const system = await renderStickerPackSummarySystemPrompt({
    model: endpoint.model,
    packId,
    title,
    stickerCount,
    animatedCount,
  });

  const selected = selectRepresentativeSheets(sheets);
  const parts: ContentPart[] = [];
  for (const sheet of selected) {
    signal?.throwIfAborted();
    const png = await sharp(Buffer.from(sheet.imageWebp, 'base64'))
      .png()
      .toBuffer();
    parts.push({ kind: 'image', data: png, mimeType: 'image/png' });
  }
  parts.push({
    kind: 'text',
    text: selected.length < sheets.length
      ? `Summarize this sticker pack as a whole from these ${selected.length} representative pages (out of ${sheets.length} pages total).`
      : 'Summarize this sticker pack as a whole.',
  });

  let summary = '';
  for (let attempt = 1; attempt <= SUMMARY_MAX_ATTEMPTS; attempt++) {
    const result = await retryTransient(
      () => callLlm({
        endpoint,
        system,
        prompt: plainPrompt(parts),
        signal,
        logger,
        label: 'sticker-pack-summary',
      }),
      {
        signal,
        onRetry: ({ error, attempt: retryNum, maxRetries, delayMs }) => {
          log.withError(error).withFields({
            packId,
            attempt: retryNum,
            maxRetries,
            delayMs,
          }).warn('Transient sticker pack summarization error; retrying');
        },
      },
    );
    summary = result.text.trim();
    if (summary.length > 0) break;
    log.withFields({ packId, attempt }).warn('Sticker pack summarizer returned empty summary');
  }

  if (summary.length === 0)
    throw new Error(`Sticker pack summarizer returned empty summary for "${packId}"`);

  return summary;
};
