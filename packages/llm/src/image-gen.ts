import { ProviderError } from '@cahciua/contracts';
import type { ImageGenAspectRatio, ImageGenBackground, TokenUsage } from '@cahciua/contracts';
import {
  Background,
  FinishReason,
  GoogleGenAI,
} from '@google/genai';
import type { GenerateContentConfig, ImageConfig, Part } from '@google/genai';
import OpenAI, { toFile } from 'openai';

import {
  classifyLlmError,
  createDumpingFetch,
  DEFAULT_TIMEOUT_SEC,
  logLlmResponse,
  makeTokenUsage,
  normalizeOpenAiV1BaseUrl,
} from './shared';
import type { DumpContext } from './shared';
import type {
  GeminiGenerateContentEndpoint,
  ImageGenerateCallParams,
  ImageGenerateCallResult,
  OpenAiImagesEndpoint,
} from './types';

const BLOCKED_FINISH_REASONS = new Set<string>([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.BLOCKLIST,
  FinishReason.SPII,
  FinishReason.IMAGE_SAFETY,
]);

const normalizeGeminiBaseUrl = (
  apiBaseUrl: string,
  explicitApiVersion?: string,
): { readonly baseUrl: string; readonly apiVersion?: string } => {
  const trimmed = apiBaseUrl.replace(/\/+$/, '');
  const versionMatch = /^(.*)\/(v1beta|v1)$/.exec(trimmed);
  const baseUrl = versionMatch ? versionMatch[1]! : trimmed;
  const apiVersion = explicitApiVersion ?? versionMatch?.[2];
  return {
    baseUrl,
    ...(apiVersion ? { apiVersion } : {}),
  };
};

const mimeToExtension = (mimeType: string): string => {
  const lower = mimeType.toLowerCase();
  if (lower === 'image/jpeg' || lower === 'image/jpg') return 'jpg';
  if (lower === 'image/webp') return 'webp';
  if (lower === 'image/gif') return 'gif';
  return 'png';
};

export const sniffImageMimeType = (data: Buffer, declared?: string): string => {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47)
    return 'image/png';
  if (data.length >= 3 && data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF)
    return 'image/jpeg';
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP')
    return 'image/webp';
  if (data.length >= 6 && (data.subarray(0, 6).toString('ascii') === 'GIF87a' || data.subarray(0, 6).toString('ascii') === 'GIF89a'))
    return 'image/gif';
  if (declared) {
    const lower = declared.toLowerCase();
    if (lower === 'png' || lower === 'image/png') return 'image/png';
    if (lower === 'jpeg' || lower === 'jpg' || lower === 'image/jpeg' || lower === 'image/jpg') return 'image/jpeg';
    if (lower === 'webp' || lower === 'image/webp') return 'image/webp';
  }
  return 'image/png';
};

export const aspectRatioToOpenAiSize = (
  aspectRatio: ImageGenAspectRatio,
): '1024x1024' | '1536x1024' | '1024x1536' => {
  const [wStr, hStr] = aspectRatio.split(':');
  const w = Number(wStr);
  const h = Number(hStr);
  if (w === h) return '1024x1024';
  return w > h ? '1536x1024' : '1024x1536';
};

const toGeminiBackground = (background: ImageGenBackground): Background => {
  switch (background) {
  case 'auto':
    return Background.AUTO;
  case 'transparent':
    return Background.TRANSPARENT;
  case 'opaque':
    return Background.OPAQUE;
  }
};

const callOpenAiImages = async (
  endpoint: OpenAiImagesEndpoint,
  params: ImageGenerateCallParams,
): Promise<ImageGenerateCallResult> => {
  const log = params.logger.withContext('llm:openai-images');
  const dumpCtx: DumpContext = { ...(params.dumpId ? { dumpId: params.dumpId } : {}) };
  const client = new OpenAI({
    apiKey: endpoint.apiKey,
    baseURL: normalizeOpenAiV1BaseUrl(endpoint.apiBaseUrl),
    timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1_000,
    maxRetries: 0,
    fetch: createDumpingFetch(dumpCtx),
  });

  const startedAt = Date.now();
  const size = params.size ?? (params.aspectRatio ? aspectRatioToOpenAiSize(params.aspectRatio) : undefined);
  const outputFormat = params.background === 'transparent' ? 'png' : undefined;
  const inputImages = params.inputImages ?? [];

  try {
    const response = inputImages.length > 0
      ? await client.images.edit({
        model: endpoint.model,
        prompt: params.prompt,
        image: await Promise.all(inputImages.map((img, index) =>
          toFile(
            img.data,
            img.fileName ?? `input-${index}.${mimeToExtension(img.mimeType)}`,
            { type: img.mimeType },
          ))),
        n: 1,
        ...(size ? { size: size as '1024x1024' | '1024x1536' | '1536x1024' | 'auto' } : {}),
        ...(params.quality ? { quality: params.quality } : {}),
        ...(params.background ? { background: params.background } : {}),
        ...(outputFormat ? { output_format: outputFormat } : {}),
      }, params.signal ? { signal: params.signal } : undefined)
      : await client.images.generate({
        model: endpoint.model,
        prompt: params.prompt,
        n: 1,
        ...(size ? { size: size as '1024x1024' | '1024x1536' | '1536x1024' | 'auto' } : {}),
        ...(params.quality ? { quality: params.quality } : {}),
        ...(params.background ? { background: params.background } : {}),
        ...(outputFormat ? { output_format: outputFormat } : {}),
      }, params.signal ? { signal: params.signal } : undefined);

    const first = response.data?.[0];
    if (!first?.b64_json) {
      throw new ProviderError(
        'fatal',
        `OpenAI Images model "${endpoint.model}" returned no base64 image payload.`,
      );
    }
    const data = Buffer.from(first.b64_json, 'base64');
    if (data.byteLength === 0) {
      throw new ProviderError(
        'fatal',
        `OpenAI Images model "${endpoint.model}" returned an empty image payload.`,
      );
    }

    const mimeType = sniffImageMimeType(data, response.output_format);
    const usage: TokenUsage = makeTokenUsage(
      response.usage?.input_tokens ?? 0,
      response.usage?.output_tokens ?? 0,
    );
    const resolvedModel = response.model ?? endpoint.model;

    logLlmResponse(log, {
      label: params.label,
      model: resolvedModel,
      ms: Date.now() - startedAt,
      usage,
      text: `[image:${mimeType} ${data.byteLength}B]`,
    });

    return {
      data,
      mimeType,
      model: resolvedModel,
      usage,
      ...(first.revised_prompt ? { revisedPrompt: first.revised_prompt } : {}),
    };
  } catch (error) {
    return classifyLlmError(error, params.signal, dumpCtx.lastRetryAfterMs);
  }
};

const callGeminiImageGenerate = async (
  endpoint: GeminiGenerateContentEndpoint,
  params: ImageGenerateCallParams,
): Promise<ImageGenerateCallResult> => {
  const log = params.logger.withContext('llm:gemini-image');
  const dumpCtx: DumpContext = { ...(params.dumpId ? { dumpId: params.dumpId } : {}) };
  const normalized = normalizeGeminiBaseUrl(endpoint.apiBaseUrl, endpoint.apiVersion);
  const ai = new GoogleGenAI({
    apiKey: endpoint.apiKey,
    ...(normalized.apiVersion ? { apiVersion: normalized.apiVersion } : {}),
    httpOptions: {
      baseUrl: normalized.baseUrl,
      timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1_000,
      fetch: createDumpingFetch(dumpCtx),
    },
  });

  const parts: Part[] = [];
  for (const img of params.inputImages ?? []) {
    parts.push({
      inlineData: {
        mimeType: img.mimeType,
        data: img.data.toString('base64'),
      },
    });
  }
  parts.push({ text: params.prompt });

  const imageConfig: ImageConfig = {
    ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
    ...(params.imageSize ? { imageSize: params.imageSize } : {}),
    ...(params.background ? { background: toGeminiBackground(params.background) } : {}),
  };

  const config: GenerateContentConfig = {
    responseModalities: ['TEXT', 'IMAGE'],
    ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
    ...(params.signal ? { abortSignal: params.signal } : {}),
  };

  const startedAt = Date.now();
  try {
    const response = await ai.models.generateContent({
      model: endpoint.model,
      contents: [{ role: 'user', parts }],
      config,
    });

    const promptBlockReason = response.promptFeedback?.blockReason;
    if (promptBlockReason) {
      throw new ProviderError(
        'payload_rejected',
        `Gemini image request blocked (${promptBlockReason})${response.promptFeedback?.blockReasonMessage ? `: ${response.promptFeedback.blockReasonMessage}` : ''}`,
      );
    }

    const candidate = response.candidates?.[0];
    if (candidate?.finishReason && BLOCKED_FINISH_REASONS.has(candidate.finishReason)) {
      throw new ProviderError(
        'payload_rejected',
        `Gemini image generation refused (${candidate.finishReason})${candidate.finishMessage ? `: ${candidate.finishMessage}` : ''}`,
      );
    }

    const responseParts = candidate?.content?.parts ?? [];
    const textChunks: string[] = [];
    let finalImagePart: { readonly data: string; readonly mimeType?: string } | undefined;
    let fallbackImagePart: { readonly data: string; readonly mimeType?: string } | undefined;

    for (const part of responseParts) {
      if (part.thought === true) {
        if (part.inlineData?.data) {
          fallbackImagePart = {
            data: part.inlineData.data,
            ...(part.inlineData.mimeType ? { mimeType: part.inlineData.mimeType } : {}),
          };
        }
        continue;
      }
      if (typeof part.text === 'string' && part.text.trim().length > 0)
        textChunks.push(part.text.trim());
      if (part.inlineData?.data) {
        finalImagePart = {
          data: part.inlineData.data,
          ...(part.inlineData.mimeType ? { mimeType: part.inlineData.mimeType } : {}),
        };
      }
    }

    const chosen = finalImagePart ?? fallbackImagePart;
    const text = textChunks.join('\n').trim();
    if (!chosen) {
      throw new ProviderError(
        'payload_rejected',
        text.length > 0
          ? `Gemini image model "${endpoint.model}" returned text without an image: ${text}`
          : `Gemini image model "${endpoint.model}" returned no image data (finishReason=${candidate?.finishReason ?? 'unknown'}).`,
      );
    }

    const data = Buffer.from(chosen.data, 'base64');
    if (data.byteLength === 0) {
      throw new ProviderError(
        'fatal',
        `Gemini image model "${endpoint.model}" returned an empty image payload.`,
      );
    }

    const mimeType = sniffImageMimeType(data, chosen.mimeType);
    const meta = response.usageMetadata;
    const usage: TokenUsage = makeTokenUsage(
      meta?.promptTokenCount ?? 0,
      meta?.candidatesTokenCount ?? 0,
      meta?.cachedContentTokenCount ?? 0,
    );

    logLlmResponse(log, {
      label: params.label,
      model: endpoint.model,
      ms: Date.now() - startedAt,
      usage,
      text: text.length > 0 ? `[image:${mimeType} ${data.byteLength}B] ${text}` : `[image:${mimeType} ${data.byteLength}B]`,
    });

    return {
      data,
      mimeType,
      model: endpoint.model,
      usage,
      ...(text.length > 0 ? { text } : {}),
    };
  } catch (error) {
    return classifyLlmError(error, params.signal, dumpCtx.lastRetryAfterMs);
  }
};

/** Generates or edits an image via 1st-party SDK (`openai` Images or `@google/genai` GenerateContent). */
export const generateImage = async (params: ImageGenerateCallParams): Promise<ImageGenerateCallResult> => {
  if (params.endpoint.apiFormat === 'openai-images')
    return await callOpenAiImages(params.endpoint, params);
  return await callGeminiImageGenerate(params.endpoint, params);
};
