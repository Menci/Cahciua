import type {
  InboundEnrichmentPipeline,
  InboundEnrichStage,
  InboundEnrichTarget,
  MediaDescriber,
  NativeWebPageData,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { LinkPreviewer } from '../link-preview';

const combineSignal = (timeoutMs: number | undefined, parent?: AbortSignal): AbortSignal => {
  if (timeoutMs == null) return parent ?? new AbortController().signal;
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
};

export const createInboundEnrichmentPipeline = (params: {
  stages: readonly InboundEnrichStage[];
  logger: Logger;
  enrichLateWebPage?: (args: {
    chatId: string;
    messageId: string;
    page: NativeWebPageData;
  }) => ReturnType<NonNullable<InboundEnrichmentPipeline['enrichLateWebPage']>>;
}): InboundEnrichmentPipeline => {
  const log = params.logger.withContext('inbound-enrich');
  const requiredStages = params.stages.filter(stage => stage.mode === 'required');
  const bestEffortStages = params.stages.filter(stage => stage.mode === 'best-effort');

  const runStage = async (
    stage: InboundEnrichStage,
    target: InboundEnrichTarget,
    parentSignal?: AbortSignal,
  ): Promise<void> => {
    const signal = combineSignal(stage.timeoutMs, parentSignal);
    if (stage.mode === 'required') {
      await stage.enrich(target, signal);
      return;
    }
    try {
      await stage.enrich(target, signal);
    } catch (error) {
      if (parentSignal?.aborted) return;
      log.withError(error).withFields({
        stage: stage.name,
        chatId: target.chatId,
        messageId: target.messageId,
      }).warn('Best-effort enrichment stage failed; continuing without it');
    }
  };

  return {
    enrichRequired: async (target, signal) => {
      if (requiredStages.length === 0) return;
      await Promise.all(requiredStages.map(stage => runStage(stage, target, signal)));
    },
    enrichBestEffort: async (target, signal) => {
      if (bestEffortStages.length === 0) return;
      await Promise.all(bestEffortStages.map(stage => runStage(stage, target, signal)));
    },
    ...(params.enrichLateWebPage ? { enrichLateWebPage: params.enrichLateWebPage } : {}),
  };
};

export const createMediaEnrichStage = (media: MediaDescriber): InboundEnrichStage => ({
  name: 'media',
  mode: 'required',
  enrich: async target => {
    const enrichments = await media.enrichInboundMedia({
      chatId: target.chatId,
      attachments: target.attachments,
      customEmojis: target.customEmojis,
      caption: target.plainText,
      downloadMedia: target.downloadMedia,
    });
    target.attachmentEnrichments = enrichments;
  },
});

export const createLinkPreviewEnrichStage = (
  previewer: LinkPreviewer,
  timeoutMs: number,
): InboundEnrichStage => ({
  name: 'link-preview',
  mode: 'best-effort',
  timeoutMs,
  enrich: async (target, signal) => {
    await previewer.enrichTarget(target, signal);
  },
});
