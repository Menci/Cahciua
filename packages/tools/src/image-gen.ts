import type { ToolDefinition } from '@cahciua/agent';
import { renderVisualXml, renderXmlParts } from '@cahciua/context';
import {
  formatFileRef,
  IMAGE_GEN_ASPECT_RATIOS,
  parseFileRef,
} from '@cahciua/contracts';
import type {
  GeminiImageSize,
  GeneratedImageStore,
  ImageGenAspectRatio,
  ImageGenBackground,
  ImageGenControl,
  ImageGenInputImage,
  ImageGenModelInfo,
  ImageGenRequest,
  OpenAiImageQuality,
} from '@cahciua/contracts';
import {
  encodeOutboundImage,
  inspectImageWithAlpha,
  resizeImageToWebp,
} from '@cahciua/media';
import * as v from 'valibot';

import {
  downloadByFileId,
  extractStaticImageBuffer,
  mimeTypeToExtension,
} from './media-tools';
import type { MediaToolsDeps } from './media-tools';
import { createWorkspaceFileReader } from './runtime-file';

const MAX_INPUT_IMAGES = 10;
const GENERATED_PREVIEW_MAX_EDGE = 1024;
const GENERATED_PREVIEW_QUALITY = 85;

const IMAGE_GEN_BACKGROUNDS = ['auto', 'transparent', 'opaque'] as const;
const OPENAI_IMAGE_SIZES = ['auto', '1024x1024', '1536x1024', '1024x1536'] as const;
const OPENAI_IMAGE_QUALITIES = ['low', 'medium', 'high', 'xhigh', 'max', 'auto'] as const;
const GEMINI_IMAGE_SIZES = ['512', '1K', '2K', '4K'] as const;

export interface GenerateImageToolDeps extends MediaToolsDeps {
  readonly generatedImages: GeneratedImageStore;
  readonly imageGen: ImageGenControl;
}

interface RawGenerateImageArgs {
  readonly model?: string;
  readonly prompt: string;
  readonly input_images?: readonly string[];
  readonly aspect_ratio?: ImageGenAspectRatio;
  readonly background?: ImageGenBackground;
  readonly size?: (typeof OPENAI_IMAGE_SIZES)[number];
  readonly quality?: OpenAiImageQuality;
  readonly image_size?: GeminiImageSize;
}

const buildDescription = (models: readonly ImageGenModelInfo[]): string => {
  const lines = [
    'Generate a new image (omit `input_images`) or edit/compose existing images (pass 1–10 `input_images`).',
    'Saves the lossless result as a chat `file-id` (`generated:<id>`) and returns JSON metadata plus a visual preview so you can inspect and iterate before delivering via `send_message` (`attachments` as `photo`/`document`, or `sticker` as a standalone 512px WebP sticker).',
    'Configured models:',
  ];
  for (let i = 0; i < models.length; i++) {
    const entry = models[i]!;
    const tag = i === 0 ? `${entry.protocol}, default` : entry.protocol;
    lines.push(
      entry.description
        ? `- \`${entry.key}\` (${tag}): ${entry.description}`
        : `- \`${entry.key}\` (${tag})`,
    );
  }
  return lines.join('\n');
};

const buildSchema = (models: readonly ImageGenModelInfo[]): v.GenericSchema => {
  const hasOpenAi = models.some(m => m.protocol === 'openai-images');
  const hasGemini = models.some(m => m.protocol === 'gemini-generate-content');
  const modelKeys = models.map(m => m.key) as [string, ...string[]];

  const entries: Record<string, v.GenericSchema> = {};

  if (models.length > 1) {
    entries.model = v.optional(v.pipe(
      v.picklist(modelKeys),
      v.description(`Image model key to invoke (default \`${models[0]!.key}\`).`),
    ));
  }

  entries.prompt = v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Detailed prompt describing the image to generate or the exact edits to apply to `input_images`.'),
  );

  entries.input_images = v.optional(v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1))),
    v.maxLength(MAX_INPUT_IMAGES),
    v.description(
      `Optional reference or source images to edit/compose (up to ${MAX_INPUT_IMAGES}). Each entry may be a context \`file-id\` (\`<msgId>:<idx>\`, \`generated:<id>\`, \`user-avatar:...\`, \`chat-avatar:...\`, \`sticker:<pack_id>:<idx>\`, \`<msgId>:lp:<idx>\`) or a workspace image file path.`,
    ),
  ));

  entries.aspect_ratio = v.optional(v.pipe(
    v.picklist(IMAGE_GEN_ASPECT_RATIOS),
    v.description('Target aspect ratio (`1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`). For OpenAI models, mapped to the matching orientation size unless `size` is set.'),
  ));

  entries.background = v.optional(v.pipe(
    v.picklist(IMAGE_GEN_BACKGROUNDS),
    v.description('Background mode (`auto`, `transparent` for RGBA stickers/cutouts, `opaque`).'),
  ));

  if (hasOpenAi) {
    entries.size = v.optional(v.pipe(
      v.picklist(OPENAI_IMAGE_SIZES),
      v.description('OpenAI models only. Explicit pixel dimensions (`1024x1024`, `1536x1024`, `1024x1536`, `auto`). Cannot be combined with `aspect_ratio`.'),
    ));
    entries.quality = v.optional(v.pipe(
      v.picklist(OPENAI_IMAGE_QUALITIES),
      v.description('OpenAI models only. Rendering quality tier (`low`, `medium`, `high`, `xhigh`, `max`, `auto`).'),
    ));
  }

  if (hasGemini) {
    entries.image_size = v.optional(v.pipe(
      v.picklist(GEMINI_IMAGE_SIZES),
      v.description('Gemini models only. Output resolution tier (`512`, `1K`, `2K`, `4K`).'),
    ));
  }

  return v.object(entries);
};

export const createGenerateImageTool = (deps: GenerateImageToolDeps): ToolDefinition => {
  const { models } = deps.imageGen;
  if (models.length === 0)
    throw new Error('createGenerateImageTool requires at least one configured image generation model.');

  const modelByKey = new Map(models.map(m => [m.key, m]));
  const readWorkspaceFile = createWorkspaceFileReader(deps.runtime);

  const resolveInputImage = async (
    entry: string,
    index: number,
    signal?: AbortSignal,
  ): Promise<ImageGenInputImage> => {
    let rawBuffer: Buffer;
    let fileName: string | undefined;

    if (parseFileRef(entry) !== null) {
      const downloaded = await downloadByFileId(deps, entry, signal);
      rawBuffer = await extractStaticImageBuffer(downloaded, signal);
      fileName = downloaded.fileName;
    } else {
      rawBuffer = await readWorkspaceFile(entry, signal);
      fileName = entry.split('/').pop();
    }

    const inspected = await inspectImageWithAlpha(rawBuffer);
    if (inspected.width <= 0 || inspected.height <= 0)
      throw new Error(`Input image "${entry}" is not a valid raster image.`);

    const normalized = await encodeOutboundImage(rawBuffer, inspected.mimeType, undefined, {
      passthroughFormats: ['png', 'jpeg', 'webp'],
      fallbackFormat: 'png',
    });
    const finalData = normalized ? normalized.data : rawBuffer;
    const finalMime = normalized ? normalized.mimeType : inspected.mimeType;
    const ext = mimeTypeToExtension(finalMime);
    const safeName = fileName && new RegExp(`\\.${ext}$`, 'i').test(fileName)
      ? fileName
      : `input-${index}.${ext}`;

    return {
      data: finalData,
      mimeType: finalMime,
      fileName: safeName,
    };
  };

  return {
    name: 'generate_image',
    description: buildDescription(models),
    schema: buildSchema(models),
    meta: {
      concurrency: 'parallel',
      recordEvent: true,
      truncateOutput: false,
    },
    execute: async (input, ctx) => {
      const args = input as RawGenerateImageArgs;
      const prompt = args.prompt.trim();
      if (prompt.length === 0)
        throw new Error('`prompt` must not be empty.');

      const selected = args.model !== undefined
        ? modelByKey.get(args.model)
        : models[0];
      if (!selected) {
        const available = models.map(m => m.key).join(', ');
        throw new Error(`Unknown image generation model "${args.model}". Available models: ${available}.`);
      }

      const inputEntries = args.input_images ?? [];

      if (args.size !== undefined && args.aspect_ratio !== undefined)
        throw new Error('Cannot specify both `size` and `aspect_ratio`; pass only one.');

      if (selected.protocol === 'openai-images') {
        if (args.image_size !== undefined) {
          throw new Error(
            `Parameter \`image_size\` is only supported by Gemini image models, not OpenAI model "${selected.key}".`,
          );
        }
      } else {
        const unsupported: string[] = [];
        if (args.size !== undefined) unsupported.push('`size`');
        if (args.quality !== undefined) unsupported.push('`quality`');
        if (unsupported.length > 0) {
          throw new Error(
            `Parameter(s) ${unsupported.join(', ')} are only supported by OpenAI image models, not Gemini model "${selected.key}".`,
          );
        }
      }

      const resolvedInputs = inputEntries.length > 0
        ? await Promise.all(inputEntries.map((entry, idx) => resolveInputImage(entry, idx, ctx.signal)))
        : undefined;

      const request: ImageGenRequest = {
        modelKey: selected.key,
        prompt,
        ...(resolvedInputs ? { inputImages: resolvedInputs } : {}),
        ...(args.aspect_ratio !== undefined ? { aspectRatio: args.aspect_ratio } : {}),
        ...(args.background !== undefined ? { background: args.background } : {}),
        ...(args.size !== undefined ? { size: args.size } : {}),
        ...(args.quality !== undefined ? { quality: args.quality } : {}),
        ...(args.image_size !== undefined ? { imageSize: args.image_size } : {}),
      };

      const generated = await deps.imageGen.generate(request, ctx.signal);
      const inspected = await inspectImageWithAlpha(generated.data, generated.mimeType);
      const saved = deps.generatedImages.save({
        model: generated.modelKey,
        mimeType: generated.mimeType,
        width: inspected.width,
        height: inspected.height,
        hasAlpha: inspected.hasAlpha,
        data: generated.data,
      });

      const fileId = formatFileRef({ kind: 'generated_image', id: saved.id });
      const preview = await resizeImageToWebp(generated.data, {
        maxEdge: GENERATED_PREVIEW_MAX_EDGE,
        quality: GENERATED_PREVIEW_QUALITY,
      });
      const sizeAttr = inspected.width > 0 && inspected.height > 0
        ? `${inspected.width}x${inspected.height}`
        : undefined;

      const metadata = {
        file_id: fileId,
        width: inspected.width,
        height: inspected.height,
        mime_type: generated.mimeType,
        bytes: generated.data.byteLength,
        has_alpha: inspected.hasAlpha,
        model: generated.modelKey,
        ...(generated.text ? { text: generated.text } : {}),
        ...(generated.revisedPrompt ? { revised_prompt: generated.revisedPrompt } : {}),
      };

      const visualEl = renderVisualXml({
        ref: {
          fileId,
          ...(sizeAttr ? { size: sizeAttr } : {}),
          detail: 'high',
        },
        status: 'image',
        data: preview.data,
        mimeType: 'image/webp',
        meta: { kind: 'photo' },
      });

      return {
        content: [
          { kind: 'text', text: JSON.stringify(metadata) },
          ...renderXmlParts(visualEl),
        ],
      };
    },
  };
};
