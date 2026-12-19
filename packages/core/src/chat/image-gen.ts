import { retryProviderCall } from '@cahciua/agent';
import type {
  ImageGenControl,
  ImageGenModelInfo,
  ImageGenRequest,
  ImageGenResult,
} from '@cahciua/contracts';
import { generateImage } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type { ResolvedImageGenModel } from '../config/config';

export interface CreateImageGenControlParams {
  readonly chatId: string;
  readonly models: readonly ResolvedImageGenModel[];
  readonly logger: Logger;
}

/**
 * Per-chat image generation controller bridging `@cahciua/tools`' `generate_image`
 * to `@cahciua/llm`'s 1st-party SDK clients with bounded transient retries.
 */
export const createImageGenControl = (
  params: CreateImageGenControlParams,
): ImageGenControl => {
  const { chatId, models, logger } = params;
  const log = logger.withContext('image-gen');
  const byKey = new Map(models.map(entry => [entry.key, entry]));

  const modelInfos: readonly ImageGenModelInfo[] = models.map(({ key, endpoint }) => ({
    key,
    model: endpoint.model,
    protocol: endpoint.apiFormat,
    ...(endpoint.description ? { description: endpoint.description } : {}),
  }));

  const generate = async (
    request: ImageGenRequest,
    signal?: AbortSignal,
  ): Promise<ImageGenResult> => {
    const selected = request.modelKey !== undefined
      ? byKey.get(request.modelKey)
      : models[0];
    if (!selected) {
      const available = models.map(m => m.key).join(', ');
      throw new Error(`Unknown image generation model "${request.modelKey}". Available models: ${available}.`);
    }

    const dumpId = `${chatId}-image-gen-${Date.now()}`;
    const result = await retryProviderCall(
      () => generateImage({
        endpoint: selected.endpoint,
        prompt: request.prompt,
        ...(request.inputImages ? { inputImages: request.inputImages } : {}),
        ...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio } : {}),
        ...(request.background !== undefined ? { background: request.background } : {}),
        ...(request.size !== undefined ? { size: request.size } : {}),
        ...(request.quality !== undefined ? { quality: request.quality } : {}),
        ...(request.imageSize !== undefined ? { imageSize: request.imageSize } : {}),
        ...(signal ? { signal } : {}),
        logger,
        label: `image-gen:${selected.key}`,
        dumpId,
      }),
      { signal, logger: log, label: `image-gen:${selected.key}` },
    );

    return {
      data: result.data,
      mimeType: result.mimeType,
      modelKey: selected.key,
      model: result.model,
      ...(result.text ? { text: result.text } : {}),
      ...(result.revisedPrompt ? { revisedPrompt: result.revisedPrompt } : {}),
    };
  };

  return {
    models: modelInfos,
    generate,
  };
};
