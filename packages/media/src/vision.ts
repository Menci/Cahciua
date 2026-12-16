import type { PromptEnvelope } from '@cahciua/contracts';

/**
 * Transport-neutral vision LLM caller injected by `@cahciua/core` so `@cahciua/media`
 * stays independent of `@cahciua/llm` and remains the sole owner of image transcoding.
 */
export interface VisionModelCaller {
  readonly model: string;
  readonly call: (params: {
    readonly system: string;
    readonly prompt: PromptEnvelope;
    readonly signal?: AbortSignal;
    readonly label: string;
  }) => Promise<string>;
}
