import type {
  InboundBestEffortEnrichTarget,
  InboundEnrichmentPipeline,
  InboundRequiredEnrichTarget,
  MediaDescriber,
} from '@cahciua/contracts';
import type { LinkPreviewer } from '@cahciua/link-preview';
import type { Logger } from '@guiiai/logg';

export interface RequiredEnrichStage {
  readonly name: string;
  enrich: (target: InboundRequiredEnrichTarget, signal: AbortSignal) => Promise<void>;
}

export interface BestEffortEnrichStage {
  readonly name: string;
  enrich: (target: InboundBestEffortEnrichTarget, signal: AbortSignal) => Promise<void>;
}

export const createInboundEnrichmentPipeline = (params: {
  requiredStages: readonly RequiredEnrichStage[];
  bestEffortStages: readonly BestEffortEnrichStage[];
  logger: Logger;
  enrichAvatar: InboundEnrichmentPipeline['enrichAvatar'];
  enrichLateWebPage: InboundEnrichmentPipeline['enrichLateWebPage'];
}): InboundEnrichmentPipeline => {
  const log = params.logger.withContext('inbound-enrich');

  return {
    enrichRequired: async (target, signal) => {
      signal?.throwIfAborted();
      const stageSignal = signal ?? new AbortController().signal;
      await Promise.all(params.requiredStages.map(stage => stage.enrich(target, stageSignal)));
    },
    enrichBestEffort: async (target, signal) => {
      const stageSignal = signal ?? new AbortController().signal;
      await Promise.all(params.bestEffortStages.map(async stage => {
        try {
          await stage.enrich(target, stageSignal);
        } catch (error) {
          if (signal?.aborted) return;
          log.withError(error).withFields({
            stage: stage.name,
            chatId: target.chatId,
            messageId: target.messageId,
          }).warn('Best-effort enrichment stage failed; continuing without it');
        }
      }));
    },
    enrichAvatar: params.enrichAvatar,
    enrichLateWebPage: params.enrichLateWebPage,
  };
};

export const createMediaEnrichStage = (media: MediaDescriber): RequiredEnrichStage => ({
  name: 'media',
  enrich: async (target, signal) => {
    target.attachmentEnrichments = await media.enrichInboundMedia({
      chatId: target.chatId,
      attachments: target.attachments,
      customEmojis: target.customEmojis,
      caption: target.plainText,
      downloadMedia: target.downloadMedia,
      signal,
    });
  },
});

export const createLinkPreviewEnrichStage = (previewer: LinkPreviewer): BestEffortEnrichStage => ({
  name: 'link-preview',
  enrich: previewer.enrichTarget,
});
