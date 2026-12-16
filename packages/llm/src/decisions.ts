import { flattenPromptEnvelope, ProviderError } from '@cahciua/contracts';
import type {
  ContentPart,
  DecisionAnswer,
  DecisionQuestion,
  PromptEnvelope,
  TokenUsage,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import { image, noul, TypeSafeClient, withAssets } from '@typesafe-ai/sdk';
import type { NoulQuestion, SystemOneResult, TextWithAssets } from '@typesafe-ai/sdk';
import OpenAI from 'openai';
import type {
  Decision,
  DecisionCreateParams,
  DecisionInputImage,
  DecisionInputText,
} from 'openai/resources/decisions';

import {
  classifyLlmError,
  createDumpingFetch,
  DEFAULT_TIMEOUT_SEC,
  makeTokenUsage,
  normalizeOpenAiV1BaseUrl,
  normalizeRootBaseUrl,
  toDataUrl,
} from './shared';
import type { DumpContext } from './shared';
import type {
  DecisionCallParams,
  DecisionCallResult,
  OpenAiDecisionsEndpoint,
  SystemOneEndpoint,
} from './types';

const formatAnswersSummary = (answers: ReadonlyMap<string, DecisionAnswer>): string => {
  const parts: string[] = [];
  for (const [name, ans] of answers) {
    if (ans.type === 'predicate')
      parts.push(`${name}=${ans.probability.toFixed(2)}`);
    else
      parts.push(`${name}=REFUSAL`);
  }
  return parts.join(' ');
};

const logDecisionResponse = (
  log: Logger,
  info: {
    readonly label: string;
    readonly model: string;
    readonly ms: number;
    readonly usage: TokenUsage;
    readonly answers: ReadonlyMap<string, DecisionAnswer>;
  },
): void => {
  log.withFields({
    label: info.label,
    model: info.model,
    ms: info.ms,
    in: info.usage.inputTokens,
    out: info.usage.outputTokens,
    ...(info.usage.cacheReadTokens > 0 ? { cacheRead: info.usage.cacheReadTokens } : {}),
    ...(info.usage.cacheWriteTokens > 0 ? { cacheWrite: info.usage.cacheWriteTokens } : {}),
    answers: formatAnswersSummary(info.answers),
  }).log('Decision response');
};

// --- OpenAI Decisions API (`POST /v1/decisions` via `openai` SDK) ---

type OpenAiDecisionUserPart = DecisionInputText | DecisionInputImage;

const buildOpenAiDecisionParts = (parts: readonly ContentPart[]): OpenAiDecisionUserPart[] => {
  const out: OpenAiDecisionUserPart[] = [];
  let textBuf = '';

  const flushText = (): void => {
    if (textBuf.length > 0) {
      out.push({ type: 'input_text', text: textBuf });
      textBuf = '';
    }
  };

  for (const part of parts) {
    if (part.kind === 'text') {
      textBuf += part.text;
    } else {
      flushText();
      out.push({
        type: 'input_image',
        image_url: toDataUrl(part.data, part.mimeType),
      });
    }
  }
  flushText();
  return out;
};

const serializeOpenAiDecisionQuestion = (
  q: DecisionQuestion,
): DecisionCreateParams.QuestionParamPredicate => {
  // OpenAI Decisions predicate questions do not accept a separate `criteria` field.
  const instructions = q.criteria
    ? `${q.instructions}\n\nCriteria:\n- Yes: ${q.criteria.yes}\n- No: ${q.criteria.no}`
    : q.instructions;
  return { type: 'predicate', name: q.name, instructions };
};

const parseOpenAiDecisionAnswers = (
  rawAnswers: Decision['answers'],
  expectedNames: readonly string[],
): Map<string, DecisionAnswer> => {
  if (!Array.isArray(rawAnswers))
    throw new ProviderError('transient', 'OpenAI Decisions response missing `answers` array');

  const out = new Map<string, DecisionAnswer>();
  for (const item of rawAnswers) {
    if (typeof item.name !== 'string' || item.name.length === 0)
      throw new ProviderError('transient', `Malformed OpenAI Decisions answer item missing name: ${JSON.stringify(item)}`);

    const { name } = item;
    if (item.type === 'refusal') {
      const extra = item as { refusal?: unknown; reason?: unknown };
      const reason = typeof extra.refusal === 'string'
        ? extra.refusal
        : (typeof extra.reason === 'string' ? extra.reason : undefined);
      out.set(name, { type: 'refusal', name, ...(reason !== undefined ? { reason } : {}) });
      continue;
    }

    if (item.type === 'predicate') {
      if (typeof item.probability !== 'number' || !Number.isFinite(item.probability))
        throw new ProviderError('transient', `OpenAI Decisions predicate "${name}" missing numeric probability`);
      out.set(name, { type: 'predicate', name, probability: item.probability });
      continue;
    }

    throw new ProviderError('transient', `Unsupported OpenAI Decisions answer type "${item.type}" for "${name}"`);
  }

  for (const name of expectedNames) {
    if (!out.has(name))
      throw new ProviderError('transient', `OpenAI Decisions response omitted answer for question "${name}"`);
  }
  return out;
};

const parseOpenAiDecisionUsage = (usage: Decision['usage'] | undefined): TokenUsage => {
  if (!usage) return makeTokenUsage(0, 0);
  return makeTokenUsage(
    usage.input_tokens ?? 0,
    usage.output_tokens ?? 0,
    usage.input_tokens_details?.cached_tokens ?? 0,
    usage.input_tokens_details?.cache_write_tokens ?? 0,
  );
};

const TEXT_ONLY_DEVELOPER_STRIDE_CHARS = 32_768;

const groupHasImage = (group: readonly ContentPart[]): boolean =>
  group.some(part => part.kind === 'image');

const groupText = (group: readonly ContentPart[]): string =>
  group.map(part => (part.kind === 'text' ? part.text : '')).join('');

// OpenAI `/v1/decisions` caches only `role: 'developer'` as an exact-match whole-section
// entry (neither `user` nor growing prefixes inside `developer` hit cache) and rejects
// `input_image` in `developer`. Partition `stableGroups` along clean group boundaries:
// - Multimodal: freeze all leading text-only groups before the first image group into
//   `developer`; upstream strided `'batch'` image budgeting holds that boundary byte-identical
//   across turns until the next batch rollover while preserving all inline images in `user`.
// - Text-only: freeze leading groups up to the highest stride-aligned char boundary so
//   per-message growth in `user` does not bust the exact-match `developer` cache every turn.
const partitionOpenAiDecisionPrompt = (
  prompt: PromptEnvelope,
): { readonly developerPrefix: string; readonly userParts: ContentPart[] } => {
  const { stableGroups } = prompt;
  const volatileTail = prompt.volatileTail ?? [];

  const firstImageGroupIdx = stableGroups.findIndex(groupHasImage);
  let devGroupCount = 0;

  if (firstImageGroupIdx >= 0) {
    devGroupCount = firstImageGroupIdx;
  } else if (stableGroups.length > 0) {
    const groupLengths = stableGroups.map(group =>
      group.reduce((sum, part) => sum + (part.kind === 'text' ? part.text.length : 0), 0));
    const totalChars = groupLengths.reduce((sum, len) => sum + len, 0);
    const targetFrozenChars = Math.floor(totalChars / TEXT_ONLY_DEVELOPER_STRIDE_CHARS) * TEXT_ONLY_DEVELOPER_STRIDE_CHARS;

    if (targetFrozenChars > 0) {
      let acc = 0;
      for (const len of groupLengths) {
        if (acc + len > targetFrozenChars) break;
        acc += len;
        devGroupCount += 1;
      }
      // If group 0 alone exceeds the first stride boundary (e.g. a freshly compacted
      // seed group), freeze group 0 once a subsequent group exists.
      if (devGroupCount === 0 && stableGroups.length >= 2)
        devGroupCount = 1;
    }

    if (devGroupCount === stableGroups.length && volatileTail.length === 0)
      devGroupCount = Math.max(0, devGroupCount - 1);
  }

  const developerPrefix = stableGroups.slice(0, devGroupCount).map(groupText).join('\n');
  const userParts: ContentPart[] = [];
  for (let i = devGroupCount; i < stableGroups.length; i++) {
    if (userParts.length > 0)
      userParts.push({ kind: 'text', text: '\n' });
    userParts.push(...stableGroups[i]!);
  }
  if (volatileTail.length > 0) {
    if (userParts.length > 0)
      userParts.push({ kind: 'text', text: '\n\n' });
    userParts.push(...volatileTail);
  }

  return { developerPrefix, userParts };
};

const callOpenAiDecisions = async (
  endpoint: OpenAiDecisionsEndpoint,
  params: DecisionCallParams,
): Promise<DecisionCallResult> => {
  const log = params.logger.withContext('llm:decisions');
  const startMs = Date.now();
  const dumpCtx: DumpContext = { dumpId: params.dumpId };
  const client = new OpenAI({
    apiKey: endpoint.apiKey,
    baseURL: normalizeOpenAiV1BaseUrl(endpoint.apiBaseUrl),
    maxRetries: 0,
    timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000,
    fetch: createDumpingFetch(dumpCtx),
  });

  const { developerPrefix, userParts } = partitionOpenAiDecisionPrompt(params.prompt);
  const input: Array<
    DecisionCreateParams.DecisionInputDeveloperMessage | DecisionCreateParams.DecisionInputUserMessage
  > = [];

  const systemTrimmed = params.system.trim();
  const devContent = developerPrefix.length > 0
    ? (systemTrimmed.length > 0 ? `${params.system}\n\n${developerPrefix}` : developerPrefix)
    : (systemTrimmed.length > 0 ? params.system : '');

  if (devContent.length > 0)
    input.push({ role: 'developer', content: devContent });

  const builtUserParts = buildOpenAiDecisionParts(userParts);
  input.push({
    role: 'user',
    content: builtUserParts.length > 0 ? builtUserParts : [{ type: 'input_text', text: '' }],
  });

  const request: DecisionCreateParams = {
    model: endpoint.model,
    input,
    questions: params.questions.map(serializeOpenAiDecisionQuestion),
    ...(endpoint.enablePromptCacheKey !== false && params.promptCacheKey
      ? { prompt_cache_key: params.promptCacheKey }
      : {}),
  };

  log.withFields({ label: params.label, model: endpoint.model, questions: params.questions.length })
    .debug('Calling OpenAI Decisions');

  let response: Decision;
  try {
    response = await client.decisions.create(request, { signal: params.signal });
  } catch (error) {
    return classifyLlmError(error, params.signal);
  }

  const answers = parseOpenAiDecisionAnswers(
    response.answers,
    params.questions.map(q => q.name),
  );
  const usage = parseOpenAiDecisionUsage(response.usage);
  const resolvedModel = typeof response.model === 'string' && response.model.length > 0
    ? response.model
    : endpoint.model;

  logDecisionResponse(log, {
    label: params.label,
    model: resolvedModel,
    ms: Date.now() - startMs,
    usage,
    answers,
  });

  return { model: resolvedModel, answers, usage };
};

// --- TypeSafe System One API (`POST /v1/systemone` via `@typesafe-ai/sdk`) ---

const buildSystemOneState = (
  system: string,
  prompt: PromptEnvelope,
): { readonly state: string | TextWithAssets; readonly imageCount: number } => {
  const flat = flattenPromptEnvelope(prompt);
  const segments: Array<string | ReturnType<typeof image>> = [];
  if (system.trim().length > 0) {
    segments.push(system);
    segments.push('\n\n');
  }
  let imageCount = 0;

  for (const part of flat) {
    if (part.kind === 'text') {
      segments.push(part.text);
    } else {
      segments.push(image(part.data));
      imageCount += 1;
    }
  }

  if (imageCount === 0)
    return { state: segments.join(''), imageCount: 0 };
  return { state: withAssets.join(segments, ''), imageCount };
};

const callSystemOne = async (
  endpoint: SystemOneEndpoint,
  params: DecisionCallParams,
): Promise<DecisionCallResult> => {
  const log = params.logger.withContext('llm:systemone');
  const startMs = Date.now();
  const dumpCtx: DumpContext = { dumpId: params.dumpId };
  const client = new TypeSafeClient({
    apiKey: endpoint.apiKey,
    baseURL: normalizeRootBaseUrl(endpoint.apiBaseUrl),
    timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000,
    retry: { maxRetries: 0 },
    logLevel: 'off',
    // Disable zstd request compression so gateways and transparent request dumps receive plain payloads.
    compression: false,
    fetch: createDumpingFetch(dumpCtx),
  });

  const { state, imageCount } = buildSystemOneState(params.system, params.prompt);
  const questions: Record<string, NoulQuestion> = Object.fromEntries(
    params.questions.map(q => [
      q.name,
      noul(
        q.instructions,
        q.criteria ? { true: q.criteria.yes, false: q.criteria.no } : undefined,
      ),
    ]),
  );

  const headers: Record<string, string> = {};
  if (imageCount > 0) headers['TypeSafe-Danger-Zone-Images'] = 'true';
  if (endpoint.enableLongContext) headers['TypeSafe-Danger-Zone-Long-Context'] = 'true';

  log.withFields({
    label: params.label,
    model: endpoint.model,
    questions: params.questions.length,
    ...(imageCount > 0 ? { images: imageCount } : {}),
  }).debug('Calling System One');

  let response: SystemOneResult<Record<string, NoulQuestion>>;
  try {
    response = await client.systemOne(
      { model: endpoint.model, state, questions },
      {
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        signal: params.signal,
      },
    );
  } catch (error) {
    return classifyLlmError(error, params.signal);
  }

  const answers = new Map<string, DecisionAnswer>();
  for (const q of params.questions) {
    const item = response.answers?.[q.name];
    if (item?.type !== 'noul' || typeof item.noul !== 'number' || !Number.isFinite(item.noul))
      throw new ProviderError('transient', `System One response missing or invalid noul answer for "${q.name}"`);
    answers.set(q.name, { type: 'predicate', name: q.name, probability: item.noul });
  }

  const usage = makeTokenUsage(
    response.usage?.input_tokens ?? 0,
    response.usage?.output_tokens ?? 0,
  );
  const resolvedModel = typeof response.model === 'string' && response.model.length > 0
    ? response.model
    : endpoint.model;

  logDecisionResponse(log, {
    label: params.label,
    model: resolvedModel,
    ms: Date.now() - startMs,
    usage,
    answers,
  });

  return { model: resolvedModel, answers, usage };
};

export const callDecisionsRaw = (params: DecisionCallParams): Promise<DecisionCallResult> => {
  switch (params.endpoint.apiFormat) {
  case 'decisions':
    return callOpenAiDecisions(params.endpoint, params);
  case 'systemone':
    return callSystemOne(params.endpoint, params);
  }
};
