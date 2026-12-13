import { callLlm, extractAssistantText } from '@cahciua/llm';
import type { ConversationEntry, InputMessage, LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';
import sharp from 'sharp';

import { renderImageToTextSystemPrompt } from './prompts';

export const callDescriptionLlm = async (params: {
  model: LlmEndpoint;
  system: string;
  userText: string;
  images: Buffer[];
  log: Logger;
  label: string;
}): Promise<string> => {
  const entries: ConversationEntry[] = [{
    kind: 'message',
    role: 'user',
    parts: [
      { kind: 'text', text: params.userText },
      ...params.images.map(buffer => ({
        kind: 'image' as const,
        image: sharp(buffer),
        detail: 'high' as const,
      })),
    ],
  } satisfies InputMessage];

  const result = await callLlm(params.model, entries, params.system, undefined, {
    log: params.log,
    label: params.label,
    maxImagesAllowed: params.model.maxImagesAllowed,
  });

  return extractAssistantText(result.entries);
};

export const describeImage = async (params: {
  model: LlmEndpoint;
  buffer: Buffer;
  detail: 'low' | 'high';
  log: Logger;
}): Promise<string> => {
  const system = await renderImageToTextSystemPrompt({ caption: '', detail: params.detail });
  const text = await callDescriptionLlm({
    model: params.model,
    system,
    userText: 'Describe this image.',
    images: [params.buffer],
    log: params.log,
    label: 'read-image',
  });
  return text.trim();
};
