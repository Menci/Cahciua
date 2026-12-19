export type ImageGenProtocol = 'openai-images' | 'gemini-generate-content';

export type ImageGenBackground = 'auto' | 'transparent' | 'opaque';

export type OpenAiImageQuality = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto';

export type GeminiImageSize = '512' | '1K' | '2K' | '4K';

export const IMAGE_GEN_ASPECT_RATIOS = [
  '1:1',
  '2:3',
  '3:2',
  '3:4',
  '4:3',
  '4:5',
  '5:4',
  '9:16',
  '16:9',
  '21:9',
] as const;

export type ImageGenAspectRatio = (typeof IMAGE_GEN_ASPECT_RATIOS)[number];

export interface ImageGenModelInfo {
  readonly key: string;
  readonly model: string;
  readonly protocol: ImageGenProtocol;
  readonly description?: string;
}

export interface ImageGenInputImage {
  readonly data: Buffer;
  readonly mimeType: string;
  readonly fileName?: string;
}

export interface ImageGenRequest {
  readonly modelKey?: string;
  readonly prompt: string;
  readonly inputImages?: readonly ImageGenInputImage[];
  readonly aspectRatio?: ImageGenAspectRatio;
  readonly background?: ImageGenBackground;
  /** OpenAI Images explicit dimensions (e.g. `'1024x1024'`, `'1536x1024'`, `'1024x1536'`, `'auto'`). */
  readonly size?: string;
  /** OpenAI Images quality tier. */
  readonly quality?: OpenAiImageQuality;
  /** Gemini GenerateContent output resolution tier (`'512' | '1K' | '2K' | '4K'`). */
  readonly imageSize?: GeminiImageSize;
}

export interface ImageGenResult {
  readonly data: Buffer;
  readonly mimeType: string;
  readonly modelKey: string;
  readonly model: string;
  readonly text?: string;
  readonly revisedPrompt?: string;
}

/** Platform-agnostic image generation and editing contract consumed by `@cahciua/tools`. */
export interface ImageGenControl {
  /** Ordered configured models; `models[0]` is the default when `modelKey` is omitted. */
  readonly models: readonly ImageGenModelInfo[];
  readonly generate: (request: ImageGenRequest, signal?: AbortSignal) => Promise<ImageGenResult>;
}
