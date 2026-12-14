import { callLlm } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import { renderImageToTextSystemPrompt } from './prompts';

export const callDescriptionLlm = async (params: {
  model: LlmEndpoint;
  system: string;
  userText: string;
  images: Buffer[];
  log: Logger;
  label: string;
  signal?: AbortSignal;
}): Promise<string> => {
  params.signal?.throwIfAborted();
  const result = await callLlm({
    endpoint: params.model,
    system: params.system,
    userParts: [
      { kind: 'text', text: params.userText },
      ...params.images.map(data => ({
        kind: 'image' as const,
        data,
        mimeType: 'image/png',
        detail: 'high' as const,
      })),
    ],
    ...(params.signal ? { signal: params.signal } : {}),
    log: params.log,
    label: params.label,
  });

  return result.text;
};

export const describeImage = async (params: {
  model: LlmEndpoint;
  buffer: Buffer;
  detail: 'low' | 'high';
  log: Logger;
  signal?: AbortSignal;
}): Promise<string> => {
  params.signal?.throwIfAborted();
  const system = await renderImageToTextSystemPrompt({ caption: '', detail: params.detail });
  params.signal?.throwIfAborted();
  const text = await callDescriptionLlm({
    model: params.model,
    system,
    userText: 'Describe this image.',
    images: [params.buffer],
    log: params.log,
    label: 'read-image',
    ...(params.signal ? { signal: params.signal } : {}),
  });
  return text.trim();
};
