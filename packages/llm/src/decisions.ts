import { flattenPromptEnvelope } from '@cahciua/contracts';
import type {
  ContentPart,
  DecisionAnswer,
  DecisionQuestion,
  DecisionScoreProbability,
  ModelImagesConfig,
  PromptEnvelope,
  TokenUsage,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { encodeOutboundImage } from './image-encode';
import {
  classifyLlmError,
  createDumpingFetch,
  DEFAULT_TIMEOUT_SEC,
  HttpApiError,
  makeTokenUsage,
  normalizeOpenAiBaseUrl,
  toDataUrl,
} from './shared';
import type {
  DecisionCallParams,
  DecisionCallResult,
  OpenAiDecisionsEndpoint,
  SystemOneEndpoint,
} from './types';

const DECISION_IMAGE_FALLBACK = {
  passthroughFormats: ['png', 'jpeg'] as const,
  // Decisions endpoints enforce tight JSON body limits (~5 MB); JPEG keeps multi-image payloads ~6x smaller than lossless PNG.
  fallbackFormat: 'jpeg' as const,
  fallbackQuality: 85,
};

const encodeDecisionImage = async (
  data: Buffer,
  mimeType: string,
  images?: ModelImagesConfig,
): Promise<{ readonly format: 'png' | 'jpeg'; readonly mimeType: 'image/png' | 'image/jpeg'; readonly data: Buffer }> => {
  const encoded = await encodeOutboundImage(data, mimeType, images, DECISION_IMAGE_FALLBACK);
  if (!encoded || (encoded.format !== 'png' && encoded.format !== 'jpeg'))
    throw new Error(`Decisions endpoints require png or jpeg images, got "${encoded?.format ?? mimeType}"`);
  return {
    format: encoded.format,
    mimeType: encoded.mimeType as 'image/png' | 'image/jpeg',
    data: encoded.data,
  };
};

const resolveDecisionUrl = (apiBaseUrl: string, apiFormat: 'decisions' | 'systemone'): string => {
  const base = normalizeOpenAiBaseUrl(apiBaseUrl);
  return base.endsWith('/v1') ? `${base}/${apiFormat}` : `${base}/v1/${apiFormat}`;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseErrorBody = (rawText: string, status: number, headers: Headers): HttpApiError => {
  let message = rawText.trim() || `HTTP ${status}`;
  let code: string | undefined;
  let param: string | undefined;
  let type: string | undefined;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (isPlainObject(parsed)) {
      const errObj = isPlainObject(parsed.error) ? parsed.error : undefined;
      if (errObj) {
        if (typeof errObj.message === 'string' && errObj.message.length > 0) message = errObj.message;
        if (typeof errObj.code === 'string') code = errObj.code;
        if (typeof errObj.param === 'string') param = errObj.param;
        if (typeof errObj.type === 'string') type = errObj.type;
      } else if (typeof parsed.message === 'string' && parsed.message.length > 0) {
        message = parsed.message;
      } else if (typeof parsed.detail === 'string' && parsed.detail.length > 0) {
        message = parsed.detail;
      } else if (Array.isArray(parsed.detail)) {
        message = JSON.stringify(parsed.detail);
      }
    }
  } catch {
    // Non-JSON error body; retain trimmed raw text.
  }
  return new HttpApiError(status, message, { code, param, type, headers });
};

const parseUsage = (raw: unknown): TokenUsage => {
  if (!isPlainObject(raw)) return makeTokenUsage(0, 0);
  const inputTokens = typeof raw.input_tokens === 'number'
    ? raw.input_tokens
    : (typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : 0);
  const outputTokens = typeof raw.output_tokens === 'number'
    ? raw.output_tokens
    : (typeof raw.completion_tokens === 'number' ? raw.completion_tokens : 0);
  const details = isPlainObject(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
  const cacheReadTokens = typeof details?.cached_tokens === 'number' ? details.cached_tokens : 0;
  const cacheWriteTokens = typeof details?.cache_write_tokens === 'number' ? details.cache_write_tokens : 0;
  return makeTokenUsage(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens);
};

const formatAnswersSummary = (answers: ReadonlyMap<string, DecisionAnswer>): string => {
  const parts: string[] = [];
  for (const [name, ans] of answers) {
    switch (ans.type) {
    case 'predicate':
      parts.push(`${name}=${ans.probability.toFixed(2)}`);
      break;
    case 'choice': {
      const topProb = ans.probabilities[ans.choice];
      parts.push(topProb !== undefined ? `${name}=${ans.choice}(${topProb.toFixed(2)})` : `${name}=${ans.choice}`);
      break;
    }
    case 'score':
      parts.push(`${name}=${ans.score.toFixed(2)}`);
      break;
    case 'refusal':
      parts.push(`${name}=REFUSAL`);
      break;
    }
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

const postDecisionJson = async (params: {
  readonly url: string;
  readonly apiKey: string;
  readonly body: unknown;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly timeoutSec?: number;
  readonly signal?: AbortSignal;
  readonly dumpId?: string;
}): Promise<unknown> => {
  const timeoutMs = (params.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutSignal])
    : timeoutSignal;

  const dumpingFetch = createDumpingFetch({ dumpId: params.dumpId });
  let response: Response;
  try {
    response = await dumpingFetch(params.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        'Content-Type': 'application/json',
        ...params.extraHeaders,
      },
      body: JSON.stringify(params.body),
      signal: requestSignal,
    });
  } catch (error) {
    throw classifyLlmError(error, params.signal);
  }

  const rawText = await response.text();
  if (!response.ok)
    throw classifyLlmError(parseErrorBody(rawText, response.status, response.headers), params.signal);

  try {
    return JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Decision endpoint returned invalid JSON: ${rawText.slice(0, 200)}`, { cause: error });
  }
};

// --- OpenAI Decisions API (`POST /v1/decisions`) ---

type OpenAiDecisionInputPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string };

const buildOpenAiDecisionParts = async (
  parts: readonly ContentPart[],
  images?: ModelImagesConfig,
): Promise<OpenAiDecisionInputPart[]> => {
  const out: OpenAiDecisionInputPart[] = [];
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
      const encoded = await encodeDecisionImage(part.data, part.mimeType, images);
      out.push({
        type: 'input_image',
        image_url: toDataUrl(encoded.data, encoded.mimeType),
      });
    }
  }
  flushText();
  return out;
};

const serializeOpenAiDecisionQuestion = (q: DecisionQuestion): Record<string, unknown> => {
  switch (q.type) {
  case 'predicate': {
    // OpenAI Decisions predicate questions do not accept a separate `criteria` field.
    const instructions = q.criteria
      ? `${q.instructions}\n\nCriteria:\n- Yes: ${q.criteria.yes}\n- No: ${q.criteria.no}`
      : q.instructions;
    return { type: 'predicate', name: q.name, instructions };
  }
  case 'choice':
    return {
      type: 'choice',
      name: q.name,
      instructions: q.instructions,
      choices: q.choices.map(c => ({ value: c.value, description: c.description })),
    };
  case 'score':
    return {
      type: 'score',
      name: q.name,
      instructions: q.instructions,
      levels: q.levels.map(l => ({ label: l.label, description: l.description })),
    };
  }
};

const parseOpenAiDecisionAnswers = (
  rawAnswers: unknown,
  questionsByName: ReadonlyMap<string, DecisionQuestion>,
): Map<string, DecisionAnswer> => {
  if (!Array.isArray(rawAnswers))
    throw new Error('OpenAI Decisions response missing `answers` array');

  const out = new Map<string, DecisionAnswer>();
  for (const item of rawAnswers) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || typeof item.type !== 'string')
      throw new Error(`Malformed OpenAI Decisions answer item: ${JSON.stringify(item)}`);

    const { name, type } = item;
    if (type === 'refusal') {
      out.set(name, {
        type: 'refusal',
        name,
        ...(typeof item.refusal === 'string'
          ? { reason: item.refusal }
          : (typeof item.reason === 'string' ? { reason: item.reason } : {})),
      });
      continue;
    }

    if (type === 'predicate') {
      if (typeof item.probability !== 'number' || !Number.isFinite(item.probability))
        throw new Error(`OpenAI Decisions predicate "${name}" missing numeric probability`);
      out.set(name, { type: 'predicate', name, probability: item.probability });
      continue;
    }

    if (type === 'choice') {
      if (typeof item.choice !== 'string')
        throw new Error(`OpenAI Decisions choice "${name}" missing string choice`);
      const probabilities: Record<string, number> = {};
      if (Array.isArray(item.probabilities)) {
        for (const entry of item.probabilities) {
          if (isPlainObject(entry) && typeof entry.value === 'string' && typeof entry.probability === 'number')
            probabilities[entry.value] = entry.probability;
        }
      } else if (isPlainObject(item.probabilities)) {
        for (const [k, v] of Object.entries(item.probabilities)) {
          if (typeof v === 'number') probabilities[k] = v;
        }
      }
      const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? item.confidence
        : null;
      out.set(name, { type: 'choice', name, choice: item.choice, confidence, probabilities });
      continue;
    }

    if (type === 'score') {
      if (typeof item.score !== 'number' || !Number.isFinite(item.score))
        throw new Error(`OpenAI Decisions score "${name}" missing numeric score`);
      const question = questionsByName.get(name);
      const probabilities: DecisionScoreProbability[] = [];
      if (Array.isArray(item.probabilities)) {
        for (const entry of item.probabilities) {
          if (isPlainObject(entry) && typeof entry.value === 'number' && typeof entry.probability === 'number') {
            const label = typeof entry.label === 'string'
              ? entry.label
              : (question?.type === 'score' ? (question.levels[entry.value]?.label ?? String(entry.value)) : String(entry.value));
            probabilities.push({ value: entry.value, label, probability: entry.probability });
          }
        }
      }
      const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? item.confidence
        : null;
      out.set(name, { type: 'score', name, score: item.score, confidence, probabilities });
      continue;
    }

    throw new Error(`Unsupported OpenAI Decisions answer type "${type}" for "${name}"`);
  }

  for (const name of questionsByName.keys()) {
    if (!out.has(name))
      throw new Error(`OpenAI Decisions response omitted answer for question "${name}"`);
  }
  return out;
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
  const { developerPrefix, userParts } = partitionOpenAiDecisionPrompt(params.prompt);
  const input: Array<{ role: 'developer' | 'user'; content: string | OpenAiDecisionInputPart[] }> = [];

  const systemTrimmed = params.system.trim();
  const devContent = developerPrefix.length > 0
    ? (systemTrimmed.length > 0 ? `${params.system}\n\n${developerPrefix}` : developerPrefix)
    : (systemTrimmed.length > 0 ? params.system : '');

  if (devContent.length > 0)
    input.push({ role: 'developer', content: devContent });

  const builtUserParts = await buildOpenAiDecisionParts(userParts, endpoint.images);
  input.push({
    role: 'user',
    content: builtUserParts.length > 0 ? builtUserParts : [{ type: 'input_text', text: '' }],
  });

  const body: Record<string, unknown> = {
    model: endpoint.model,
    input,
    questions: params.questions.map(serializeOpenAiDecisionQuestion),
  };
  if (endpoint.enablePromptCacheKey !== false && params.promptCacheKey)
    body.prompt_cache_key = params.promptCacheKey;

  log.withFields({ label: params.label, model: endpoint.model, questions: params.questions.length })
    .debug('Calling OpenAI Decisions');

  const raw = await postDecisionJson({
    url: resolveDecisionUrl(endpoint.apiBaseUrl, 'decisions'),
    apiKey: endpoint.apiKey,
    body,
    timeoutSec: endpoint.timeoutSec,
    signal: params.signal,
    dumpId: params.dumpId,
  });

  if (!isPlainObject(raw))
    throw new Error('OpenAI Decisions response must be a JSON object');

  const questionsByName = new Map(params.questions.map(q => [q.name, q]));
  const answers = parseOpenAiDecisionAnswers(raw.answers, questionsByName);
  const usage = parseUsage(raw.usage);
  const resolvedModel = typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : endpoint.model;

  logDecisionResponse(log, {
    label: params.label,
    model: resolvedModel,
    ms: Date.now() - startMs,
    usage,
    answers,
  });

  return { model: resolvedModel, answers, usage };
};

// --- TypeSafe System One API (`POST /v1/systemone`) ---

interface SystemOneAsset {
  readonly type: 'image';
  readonly format: 'png' | 'jpeg';
  readonly data_base64: string;
}

const buildSystemOneState = async (
  system: string,
  prompt: PromptEnvelope,
  images?: ModelImagesConfig,
): Promise<{ state: string; assets: Record<string, SystemOneAsset> }> => {
  const flat = flattenPromptEnvelope(prompt);
  const chunks: string[] = [];
  if (system.trim().length > 0) {
    chunks.push(system);
    chunks.push('\n\n');
  }
  const assets: Record<string, SystemOneAsset> = {};
  let imageSeq = 0;

  for (const part of flat) {
    if (part.kind === 'text') {
      chunks.push(part.text);
    } else {
      const placeholder = `__cahciua_img_${imageSeq++}__`;
      const encoded = await encodeDecisionImage(part.data, part.mimeType, images);
      assets[placeholder] = {
        type: 'image',
        format: encoded.format,
        data_base64: encoded.data.toString('base64'),
      };
      chunks.push(placeholder);
    }
  }

  return { state: chunks.join(''), assets };
};

const serializeSystemOneQuestion = (q: DecisionQuestion): Record<string, unknown> => {
  switch (q.type) {
  case 'predicate':
    return {
      type: 'noul',
      instructions: q.instructions,
      ...(q.criteria ? { criteria: { yes: q.criteria.yes, no: q.criteria.no } } : {}),
    };
  case 'choice':
    return {
      type: 'choice',
      instructions: q.instructions,
      criteria: Object.fromEntries(q.choices.map(c => [c.value, c.description])),
    };
  case 'score':
    return {
      type: 'score',
      instructions: q.instructions,
      criteria: q.levels.map(l => `${l.label}: ${l.description}`),
    };
  }
};

const parseSystemOneAnswers = (
  rawAnswers: unknown,
  questionsByName: ReadonlyMap<string, DecisionQuestion>,
): Map<string, DecisionAnswer> => {
  if (!isPlainObject(rawAnswers))
    throw new Error('System One response missing `answers` object');

  const out = new Map<string, DecisionAnswer>();
  for (const [name, question] of questionsByName) {
    const item = rawAnswers[name];
    if (!isPlainObject(item) || typeof item.type !== 'string')
      throw new Error(`System One response missing or malformed answer for "${name}"`);

    if (item.type === 'noul') {
      if (typeof item.noul !== 'number' || !Number.isFinite(item.noul))
        throw new Error(`System One noul answer "${name}" missing numeric score`);
      out.set(name, { type: 'predicate', name, probability: item.noul });
      continue;
    }

    if (item.type === 'choice') {
      if (typeof item.choice !== 'string')
        throw new Error(`System One choice answer "${name}" missing string choice`);
      const probabilities: Record<string, number> = {};
      const probObj = isPlainObject(item.probabilities)
        ? item.probabilities
        : (isPlainObject(item.choices) ? item.choices : undefined);
      if (probObj) {
        for (const [k, v] of Object.entries(probObj)) {
          if (typeof v === 'number') probabilities[k] = v;
        }
      }
      const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? item.confidence
        : null;
      out.set(name, { type: 'choice', name, choice: item.choice, confidence, probabilities });
      continue;
    }

    if (item.type === 'score') {
      if (typeof item.score !== 'number' || !Number.isFinite(item.score))
        throw new Error(`System One score answer "${name}" missing numeric score`);
      const probabilities: DecisionScoreProbability[] = [];
      const probObj = isPlainObject(item.probabilities)
        ? item.probabilities
        : (isPlainObject(item.levels) ? item.levels : undefined);
      if (probObj) {
        for (const [k, v] of Object.entries(probObj)) {
          const idx = Number(k);
          if (Number.isInteger(idx) && typeof v === 'number') {
            const label = question.type === 'score'
              ? (question.levels[idx]?.label ?? k)
              : k;
            probabilities.push({ value: idx, label, probability: v });
          }
        }
        probabilities.sort((a, b) => a.value - b.value);
      }
      const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? item.confidence
        : null;
      out.set(name, { type: 'score', name, score: item.score, confidence, probabilities });
      continue;
    }

    throw new Error(`Unsupported System One answer type "${item.type}" for "${name}"`);
  }
  return out;
};

const callSystemOne = async (
  endpoint: SystemOneEndpoint,
  params: DecisionCallParams,
): Promise<DecisionCallResult> => {
  const log = params.logger.withContext('llm:systemone');
  const startMs = Date.now();
  const { state, assets } = await buildSystemOneState(params.system, params.prompt, endpoint.images);
  const hasAssets = Object.keys(assets).length > 0;

  const body: Record<string, unknown> = {
    model: endpoint.model,
    state,
    questions: Object.fromEntries(params.questions.map(q => [q.name, serializeSystemOneQuestion(q)])),
    ...(hasAssets ? { assets } : {}),
  };

  const extraHeaders: Record<string, string> = {};
  if (hasAssets) extraHeaders['TypeSafe-Danger-Zone-Images'] = 'true';
  if (endpoint.enableLongContext) extraHeaders['TypeSafe-Danger-Zone-Long-Context'] = 'true';

  log.withFields({
    label: params.label,
    model: endpoint.model,
    questions: params.questions.length,
    ...(hasAssets ? { images: Object.keys(assets).length } : {}),
  }).debug('Calling System One');

  const raw = await postDecisionJson({
    url: resolveDecisionUrl(endpoint.apiBaseUrl, 'systemone'),
    apiKey: endpoint.apiKey,
    body,
    extraHeaders,
    timeoutSec: endpoint.timeoutSec,
    signal: params.signal,
    dumpId: params.dumpId,
  });

  if (!isPlainObject(raw))
    throw new Error('System One response must be a JSON object');

  const questionsByName = new Map(params.questions.map(q => [q.name, q]));
  const answers = parseSystemOneAnswers(raw.answers, questionsByName);
  const usage = parseUsage(raw.usage);
  const resolvedModel = typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : endpoint.model;

  logDecisionResponse(log, {
    label: params.label,
    model: resolvedModel,
    ms: Date.now() - startMs,
    usage,
    answers,
  });

  return { model: resolvedModel, answers, usage };
};

/** Evaluates structured typed decision questions against a prompt envelope via OpenAI Decisions or TypeSafe System One. */
export const callDecisions = (params: DecisionCallParams): Promise<DecisionCallResult> => {
  if (params.questions.length === 0)
    throw new Error('callDecisions requires at least one question');
  switch (params.endpoint.apiFormat) {
  case 'decisions':
    return callOpenAiDecisions(params.endpoint, params);
  case 'systemone':
    return callSystemOne(params.endpoint, params);
  }
};
