import quickJsNgReleaseSync from '@jitl/quickjs-ng-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSWASMModule,
} from 'quickjs-emscripten-core';

import type {
  CellCompletionPayload,
  CodemodeImageDetail,
  CodemodeMediaBlob,
  CodemodeOutputItem,
  CodeRunner,
  JsonValue,
  RunningCellHandle,
  SpawnCellParams,
} from './types';

export interface QuickJsRunnerOptions {
  readonly defaultMaxHeapBytes?: number;
  readonly defaultMaxCpuMs?: number;
  readonly defaultMaxStackBytes?: number;
}

const DEFAULT_MAX_HEAP_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CPU_MS = 5_000;
const DEFAULT_MAX_STACK_BYTES = 1024 * 1024;
const DEFAULT_IMAGE_DETAIL: CodemodeImageDetail = 'high';
const MIN_WAV_CLIP_MS = 25;
const VALID_IMAGE_DETAILS = new Set<CodemodeImageDetail>(['auto', 'low', 'high', 'original']);

let cachedModulePromise: Promise<QuickJSWASMModule> | null = null;
const loadQuickJsModule = (): Promise<QuickJSWASMModule> => {
  cachedModulePromise ??= newQuickJSWASMModuleFromVariant(quickJsNgReleaseSync);
  return cachedModulePromise;
};

const DATA_URL_RE = /^data:([^;,]*)(?:;[^;,]*)*;base64,([A-Za-z0-9+/=\s]+)$/i;

const decodeDataUrl = (
  url: string,
  expectedCategory: 'image' | 'audio',
): { readonly mimeType: string; readonly data: Buffer } => {
  const match = DATA_URL_RE.exec(url.trim());
  if (!match) {
    throw new TypeError(`Expected a base64-encoded data: URL (${expectedCategory}/*); HTTP(S) URLs are not supported.`);
  }
  const rawMime = match[1]!.trim().toLowerCase();
  const mimeType = rawMime.length > 0 ? rawMime : 'application/octet-stream';
  if (mimeType !== 'application/octet-stream' && !mimeType.startsWith(`${expectedCategory}/`)) {
    throw new TypeError(`Expected a ${expectedCategory}/* data: URL, got "${mimeType}".`);
  }
  const payload = match[2]!.replace(/\s+/g, '');
  if (payload.length === 0) {
    throw new TypeError(`${expectedCategory} data: URL has empty base64 payload.`);
  }
  return { mimeType, data: Buffer.from(payload, 'base64') };
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const parseExplicitDetail = (raw: unknown): CodemodeImageDetail | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new TypeError(`Invalid image detail "${String(raw)}". Expected "auto", "low", "high", or "original".`);
  }
  const normalized = raw.toLowerCase() as CodemodeImageDetail;
  if (!VALID_IMAGE_DETAILS.has(normalized)) {
    throw new TypeError(`Invalid image detail "${raw}". Expected "auto", "low", "high", or "original".`);
  }
  return normalized;
};

const parseMetaDetailLenient = (meta: unknown): CodemodeImageDetail | undefined => {
  if (!isPlainRecord(meta)) return undefined;
  const raw = meta['codex/imageDetail'];
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.toLowerCase() as CodemodeImageDetail;
  return VALID_IMAGE_DETAILS.has(normalized) ? normalized : undefined;
};

const extractMcpMimeType = (obj: Record<string, unknown>): string => {
  const raw = typeof obj.mimeType === 'string' && obj.mimeType.trim().length > 0
    ? obj.mimeType.trim()
    : (typeof obj.mime_type === 'string' && obj.mime_type.trim().length > 0 ? obj.mime_type.trim() : '');
  return raw.length > 0 ? raw : 'application/octet-stream';
};

const decodeMcpBinaryPayload = (
  rawData: string,
  fallbackMime: string,
  expectedCategory: 'image' | 'audio',
  mediaRegistry: ReadonlyMap<string, CodemodeMediaBlob>,
): { readonly mimeType: string; readonly data: Buffer; readonly blob?: CodemodeMediaBlob } => {
  const trimmed = rawData.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`${expectedCategory} expected MCP ${expectedCategory} data`);
  }
  const media = mediaRegistry.get(trimmed);
  if (media?.kind === expectedCategory) {
    return { mimeType: media.mimeType, data: media.data, blob: media };
  }
  if (/^data:/i.test(trimmed)) {
    const decoded = decodeDataUrl(trimmed, expectedCategory);
    return { mimeType: decoded.mimeType, data: decoded.data };
  }
  return { mimeType: fallbackMime, data: Buffer.from(trimmed, 'base64') };
};

// Inspect PCM RIFF/WAVE headers to detect clips shorter than 25 ms (matching Codex `runtime/audio.rs`).
const getWavDurationMs = (data: Buffer, mimeType: string): number | null => {
  const isWavHeader = data.byteLength >= 12
    && data.subarray(0, 4).toString('ascii') === 'RIFF'
    && data.subarray(8, 12).toString('ascii') === 'WAVE';
  if (!isWavHeader && !mimeType.toLowerCase().includes('wav')) return null;
  if (!isWavHeader) return null;

  let offset = 12;
  let byteRate = 0;
  let dataSize = -1;
  while (offset + 8 <= data.byteLength) {
    const chunkId = data.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = data.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= data.byteLength) {
      byteRate = data.readUInt32LE(bodyStart + 8);
    } else if (chunkId === 'data') {
      dataSize = Math.min(chunkSize, Math.max(0, data.byteLength - bodyStart));
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  if (byteRate <= 0 || dataSize < 0) return null;
  return (dataSize / byteRate) * 1000;
};

const normalizeImageInput = (
  value: unknown,
  detailOverride: unknown,
  mediaRegistry: ReadonlyMap<string, CodemodeMediaBlob>,
): Extract<CodemodeOutputItem, { kind: 'image' }> => {
  const override = parseExplicitDetail(detailOverride);

  if (typeof value === 'string') {
    const media = mediaRegistry.get(value);
    if (media?.kind === 'image') {
      return {
        kind: 'image',
        data: media.data,
        mimeType: media.mimeType,
        detail: override ?? media.detail ?? DEFAULT_IMAGE_DETAIL,
        ...(media.meta ? { meta: media.meta } : {}),
      };
    }
    const decoded = decodeDataUrl(value, 'image');
    return {
      kind: 'image',
      data: decoded.data,
      mimeType: decoded.mimeType,
      detail: override ?? DEFAULT_IMAGE_DETAIL,
    };
  }

  if (isPlainRecord(value)) {
    if ('image_url' in value) {
      if (typeof value.image_url !== 'string') {
        throw new TypeError('image() expected `image_url` to be a base64 data: URL string.');
      }
      // Second-argument detail override takes precedence even if embedded detail is invalid.
      const finalDetail = override ?? parseExplicitDetail(value.detail) ?? DEFAULT_IMAGE_DETAIL;
      const media = mediaRegistry.get(value.image_url);
      if (media?.kind === 'image') {
        return {
          kind: 'image',
          data: media.data,
          mimeType: media.mimeType,
          detail: finalDetail,
          ...(media.meta ? { meta: media.meta } : {}),
        };
      }
      const decoded = decodeDataUrl(value.image_url, 'image');
      return {
        kind: 'image',
        data: decoded.data,
        mimeType: decoded.mimeType,
        detail: finalDetail,
      };
    }

    if (value.type === 'image' && typeof value.data === 'string') {
      const metaDetail = parseMetaDetailLenient(value._meta);
      const decoded = decodeMcpBinaryPayload(value.data, extractMcpMimeType(value), 'image', mediaRegistry);
      const finalDetail = override ?? metaDetail ?? decoded.blob?.detail ?? DEFAULT_IMAGE_DETAIL;
      return {
        kind: 'image',
        data: decoded.data,
        mimeType: decoded.mimeType,
        detail: finalDetail,
        ...(decoded.blob?.meta ? { meta: decoded.blob.meta } : {}),
      };
    }
  }

  throw new TypeError('image() expects a base64 data: URL string, { image_url, detail? }, or an MCP ImageContent block.');
};

const normalizeAudioInput = (
  value: unknown,
  mediaRegistry: ReadonlyMap<string, CodemodeMediaBlob>,
): CodemodeOutputItem => {
  let mimeType: string;
  let data: Buffer;

  if (typeof value === 'string') {
    const media = mediaRegistry.get(value);
    if (media?.kind === 'audio') {
      mimeType = media.mimeType;
      data = media.data;
    } else {
      const decoded = decodeDataUrl(value, 'audio');
      mimeType = decoded.mimeType;
      data = decoded.data;
    }
  } else if (isPlainRecord(value) && 'audio_url' in value) {
    if (typeof value.audio_url !== 'string') {
      throw new TypeError('audio() expected `audio_url` to be a base64 data: URL string.');
    }
    const media = mediaRegistry.get(value.audio_url);
    if (media?.kind === 'audio') {
      mimeType = media.mimeType;
      data = media.data;
    } else {
      const decoded = decodeDataUrl(value.audio_url, 'audio');
      mimeType = decoded.mimeType;
      data = decoded.data;
    }
  } else if (isPlainRecord(value) && value.type === 'audio' && typeof value.data === 'string') {
    const decoded = decodeMcpBinaryPayload(value.data, extractMcpMimeType(value), 'audio', mediaRegistry);
    mimeType = decoded.mimeType;
    data = decoded.data;
  } else {
    throw new TypeError('audio() expects a base64 data: URL string, { audio_url }, or an MCP AudioContent block.');
  }

  const wavMs = getWavDurationMs(data, mimeType);
  if (wavMs !== null && wavMs < MIN_WAV_CLIP_MS) {
    return {
      kind: 'text',
      text: 'Audio output omitted because the clip is shorter than 25 ms; use a longer clip.',
    };
  }
  return { kind: 'audio', data, mimeType };
};

const normalizeContentBlock = (
  value: unknown,
  mediaRegistry: ReadonlyMap<string, CodemodeMediaBlob>,
): CodemodeOutputItem => {
  if (!isPlainRecord(value) || typeof value.type !== 'string') {
    throw new TypeError('content expects one MCP ContentBlock');
  }
  if (value.type === 'text') {
    if (typeof value.text !== 'string') {
      throw new TypeError('content expects one MCP ContentBlock');
    }
    if (isPlainRecord(value._meta) && value._meta['codex/encryptedContent'] === true) {
      throw new TypeError('content cannot emit encrypted MCP text');
    }
    return { kind: 'text', text: value.text };
  }
  if (value.type === 'image') {
    return normalizeImageInput(value, undefined, mediaRegistry);
  }
  if (value.type === 'audio') {
    return normalizeAudioInput(value, mediaRegistry);
  }
  if (value.type === 'resource_link') {
    if (typeof value.name !== 'string' || typeof value.uri !== 'string') {
      throw new TypeError('content expects one MCP ContentBlock');
    }
    return { kind: 'text', text: JSON.stringify(value) };
  }
  if (value.type === 'resource') {
    const res = value.resource;
    if (
      !isPlainRecord(res)
      || typeof res.uri !== 'string'
      || (typeof res.text !== 'string' && typeof res.blob !== 'string')
    ) {
      throw new TypeError('content expects one MCP ContentBlock');
    }
    return { kind: 'text', text: JSON.stringify(value) };
  }
  throw new TypeError('content expects one MCP ContentBlock');
};

const formatGuestError = (dumped: unknown): string => {
  if (dumped instanceof Error) return dumped.stack && dumped.stack.length > 0 ? dumped.stack : dumped.message;
  if (isPlainRecord(dumped)) {
    const name = typeof dumped.name === 'string' ? dumped.name : 'Error';
    const message = typeof dumped.message === 'string' ? dumped.message : '';
    const stack = typeof dumped.stack === 'string' ? dumped.stack.trim() : '';
    const header = message ? `${name}: ${message}` : name;
    return stack ? `${header}\n${stack}` : header;
  }
  if (typeof dumped === 'string') return dumped;
  try {
    return JSON.stringify(dumped);
  } catch {
    return String(dumped);
  }
};

// Bootstrap evaluated inside QuickJS before guest module code runs:
// - Removes disallowed globals (`console`, `Atomics`, `SharedArrayBuffer`, `WebAssembly`).
// - Captures immutable native JSON/coercion intrinsics so guest tampering cannot break runtime bridging.
// - Performs all JS property reads, ToString/ToNumber coercions, and JSON serialization inside QuickJS
//   so circular references, BigInt, Dates, valueOf(), and throwing getters match V8/Codex semantics.
// - Implements uncatchable `exit()` via host interrupt flag + tight loop, `ToolPromise` subclass for
//   accurate unhandled rejection tracking across `await`, and Codex `as_settled`/`stream_settled`/`content`.
const GUEST_BOOTSTRAP_JS = `
(() => {
  for (const disallowed of ['console', 'Atomics', 'SharedArrayBuffer', 'WebAssembly']) {
    try { delete globalThis[disallowed]; } catch {}
  }

  const nativeJsonParse = JSON.parse;
  const nativeJsonStringify = JSON.stringify;
  const nativeString = String;
  const nativeNumber = Number;
  const nativeIsArray = Array.isArray;
  const nativeMathTrunc = Math.trunc;
  const nativeReflectApply = Reflect.apply;
  const iteratorKey = Symbol.iterator;

  const __registerNativeParse = globalThis.__hostRegisterNativeParse;
  const __rawExit = globalThis.__hostExit;
  const __rawText = globalThis.__hostText;
  const __rawImage = globalThis.__hostImage;
  const __rawAudio = globalThis.__hostAudio;
  const __rawGeneratedImage = globalThis.__hostGeneratedImage;
  const __rawContent = globalThis.__hostContent;
  const __rawNotify = globalThis.__hostNotify;
  const __rawStore = globalThis.__hostStore;
  const __rawLoad = globalThis.__hostLoad;
  const __rawYieldControl = globalThis.__hostYieldControl;
  const __rawSetTimeout = globalThis.__hostSetTimeout;
  const __rawClearTimeout = globalThis.__hostClearTimeout;
  const __rawInvokeTool = globalThis.__hostInvokeTool;
  const __rawRecordUnhandled = globalThis.__hostRecordUnhandled;
  const __rawClearUnhandled = globalThis.__hostClearUnhandled;
  const __toolCatalog = globalThis.__hostToolCatalog;

  for (const internalKey of [
    '__hostRegisterNativeParse',
    '__hostExit',
    '__hostText',
    '__hostImage',
    '__hostAudio',
    '__hostGeneratedImage',
    '__hostContent',
    '__hostNotify',
    '__hostStore',
    '__hostLoad',
    '__hostYieldControl',
    '__hostSetTimeout',
    '__hostClearTimeout',
    '__hostInvokeTool',
    '__hostRecordUnhandled',
    '__hostClearUnhandled',
    '__hostToolCatalog',
  ]) {
    delete globalThis[internalKey];
  }

  __registerNativeParse(nativeJsonParse);

  const toKeyString = (value) => '' + value;

  const serializeTextValue = (value) => {
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return '' + value;
    }
    if (typeof value === 'symbol' || typeof value === 'function') {
      return nativeString(value);
    }
    const json = nativeJsonStringify(value);
    return json === undefined ? nativeString(value) : json;
  };

  const serializeDetailOverride = (detail) => {
    if (detail === undefined) return '';
    if (detail !== null && typeof detail !== 'string') {
      throw new TypeError('Invalid image detail "' + nativeString(detail) + '". Expected "auto", "low", "high", or "original".');
    }
    return nativeJsonStringify(detail);
  };

  // Eagerly evaluate own/inherited getters into plain JSON before crossing the host boundary
  // so throwing getters propagate their exact error and side-effecting exit() getters halt cleanly.
  const snapshotImageArg = (value, hasExplicitDetailOverride) => {
    if (typeof value === 'string') return nativeJsonStringify(value);
    if (value !== null && typeof value === 'object' && !nativeIsArray(value)) {
      const snap = {};
      const imgUrl = value.image_url;
      if (imgUrl !== undefined) {
        if (typeof imgUrl !== 'string') {
          throw new TypeError('image() expected \`image_url\` to be a base64 data: URL string.');
        }
        snap.image_url = imgUrl;
        const embDetail = value.detail;
        if (!hasExplicitDetailOverride && embDetail !== undefined && embDetail !== null && typeof embDetail !== 'string') {
          throw new TypeError('Invalid image detail "' + nativeString(embDetail) + '". Expected "auto", "low", "high", or "original".');
        }
        if (embDetail !== undefined) snap.detail = embDetail;
      } else {
        if ('type' in value) snap.type = value.type;
        if ('data' in value) snap.data = value.data;
        if ('mimeType' in value) snap.mimeType = value.mimeType;
        if ('mime_type' in value) snap.mime_type = value.mime_type;
        if ('_meta' in value) snap._meta = value._meta;
      }
      return nativeJsonStringify(snap);
    }
    const encoded = nativeJsonStringify(value);
    return encoded === undefined ? '' : encoded;
  };

  const snapshotAudioArg = (value) => {
    if (typeof value === 'string') return nativeJsonStringify(value);
    if (value !== null && typeof value === 'object' && !nativeIsArray(value)) {
      const snap = {};
      const audioUrl = value.audio_url;
      if (audioUrl !== undefined) {
        if (typeof audioUrl !== 'string') {
          throw new TypeError('audio() expected \`audio_url\` to be a base64 data: URL string.');
        }
        snap.audio_url = audioUrl;
      } else {
        if ('type' in value) snap.type = value.type;
        if ('data' in value) snap.data = value.data;
        if ('mimeType' in value) snap.mimeType = value.mimeType;
        if ('mime_type' in value) snap.mime_type = value.mime_type;
      }
      return nativeJsonStringify(snap);
    }
    const encoded = nativeJsonStringify(value);
    return encoded === undefined ? '' : encoded;
  };

  const snapshotContentBlock = (value) => {
    if (value === null || typeof value !== 'object' || nativeIsArray(value)) {
      throw new TypeError('content expects one MCP ContentBlock');
    }
    const type = value.type;
    if (type === 'image') return snapshotImageArg(value, false);
    if (type === 'audio') return snapshotAudioArg(value);
    const encoded = nativeJsonStringify(value);
    return encoded === undefined ? '' : encoded;
  };

  globalThis.exit = function exit() {
    __rawExit();
    // Immediately hit QuickJS interrupt handler on the first backward jump (uncatchable).
    for (;;) {}
  };

  globalThis.text = function text(value) {
    const serialized = serializeTextValue(value);
    __rawText(serialized);
  };

  globalThis.notify = function notify(value) {
    const serialized = serializeTextValue(value);
    __rawNotify(serialized);
  };

  globalThis.image = function image(value, detail) {
    const detailJson = serializeDetailOverride(detail);
    const snapJson = snapshotImageArg(value, detail !== undefined && detail !== null);
    __rawImage(snapJson, detailJson);
  };

  globalThis.audio = function audio(value) {
    const snapJson = snapshotAudioArg(value);
    __rawAudio(snapJson);
  };

  globalThis.generatedImage = function generatedImage(value) {
    if (value === null || typeof value !== 'object' || nativeIsArray(value)) {
      throw new TypeError('generatedImage expects an image generation result object');
    }
    const hint = value.output_hint;
    if (hint !== undefined && typeof hint !== 'string') {
      throw new TypeError('generatedImage output_hint must be a string when provided');
    }
    const snapJson = snapshotImageArg(value, false);
    __rawGeneratedImage(snapJson, hint === undefined ? '' : nativeJsonStringify(hint));
  };

  globalThis.content = function content(value) {
    const iterate = typeof value === 'string' ? undefined : value?.[iteratorKey];
    if (typeof iterate !== 'function') {
      __rawContent(snapshotContentBlock(value));
      return;
    }
    const blocks = { [iteratorKey]: () => nativeReflectApply(iterate, value, []) };
    for (const block of blocks) {
      __rawContent(snapshotContentBlock(block));
    }
  };

  globalThis.store = function store(key, value) {
    const k = toKeyString(key);
    const serialized = nativeJsonStringify(value);
    if (serialized === undefined) {
      throw new TypeError('Unable to store ' + nativeJsonStringify(k) + '. Only plain serializable objects can be stored.');
    }
    __rawStore(k, serialized);
  };

  globalThis.load = function load(key) {
    const k = toKeyString(key);
    return __rawLoad(k);
  };

  globalThis.yield_control = function yield_control() {
    __rawYieldControl();
  };

  globalThis.setTimeout = function setTimeout(callback, delayMs) {
    if (typeof callback !== 'function') {
      throw new TypeError('setTimeout requires a callback function');
    }
    const numericDelay = delayMs === undefined ? 0 : nativeNumber(delayMs);
    return __rawSetTimeout(callback, numericDelay);
  };

  globalThis.clearTimeout = function clearTimeout(timeoutId) {
    if (timeoutId === undefined || timeoutId === null) return;
    const numericId = nativeNumber(timeoutId);
    if (!Number.isFinite(numericId)) return;
    __rawClearTimeout(nativeMathTrunc(numericId));
  };

  function as_settled(promises) {
    let ready = [];
    let pending = 0;
    let wake;
    let closed = false;

    function settle(result) {
      pending--;
      if (closed) return;
      ready.push(result);
      if (wake) {
        const resolve = wake;
        wake = undefined;
        resolve();
      }
    }

    const keyed = promises instanceof Map;
    let position = 0;
    try {
      for (const entry of promises) {
        const [index, promise] = keyed ? entry : [position++, entry];
        pending++;
        Promise.resolve(promise).then(
          (value) => settle({ index, status: 'fulfilled', value }),
          (reason) => settle({ index, status: 'rejected', reason }),
        );
      }
    } catch (error) {
      closed = true;
      throw error;
    }

    return (async function* () {
      try {
        while (pending > 0 || ready.length > 0) {
          if (ready.length === 0) {
            await new Promise((resolve) => { wake = resolve; });
          }
          const batch = ready;
          ready = [];
          yield* batch;
        }
      } finally {
        closed = true;
        ready = [];
      }
    })();
  }

  async function stream_settled(promises, emit) {
    if (typeof emit !== 'function') {
      throw new TypeError('stream_settled requires a callback');
    }
    for await (const result of as_settled(promises)) {
      await emit(result);
    }
  }

  Object.assign(globalThis, { as_settled, stream_settled });

  // Subclassing Promise forces ECMA-262 PromiseResolve (used by await) to invoke .then,
  // ensuring try { await tools.x(); } catch {} marks the rejection handled with zero false positives.
  class ToolPromise extends Promise {}

  let rejectionSeq = 0;
  function wrapTrackedPromise(inner, rootState) {
    const wrapped = new ToolPromise((res, rej) => inner.then(res, rej));
    const origThen = wrapped.then.bind(wrapped);
    Object.defineProperty(wrapped, 'then', {
      configurable: true,
      value(onFulfilled, onRejected) {
        if (typeof onRejected === 'function') {
          rootState.handled = true;
          if (rootState.recorded) {
            rootState.recorded = false;
            __rawClearUnhandled(rootState.id);
          }
        }
        const derived = origThen(onFulfilled, onRejected);
        return wrapTrackedPromise(derived, rootState);
      },
    });
    return wrapped;
  }

  // Mutable per-cell globals with standard prototypes (matching Codex catalog_globals_preserve_mutations).
  globalThis.ALL_TOOLS = __toolCatalog.map((t) => ({
    name: t.globalName,
    description: t.description,
    signature: t.signature,
  }));

  const toolsObj = {};
  for (const entry of __toolCatalog) {
    const globalName = entry.globalName;
    const toolName = entry.toolName;
    const kind = entry.kind;
    toolsObj[globalName] = function invokeNestedTool(args) {
      let argsJson;
      if (args === undefined) {
        argsJson = kind === 'freeform' ? undefined : '{}';
      } else {
        // Serialization errors (circular refs, throwing getters) propagate synchronously like Codex.
        argsJson = nativeJsonStringify(args);
      }

      const rejectKindMismatch = (msg) => {
        const rootState = { id: ++rejectionSeq, handled: false, recorded: false };
        const rejected = Promise.reject(msg).then(
          (val) => val,
          (err) => {
            if (!rootState.handled) {
              rootState.recorded = true;
              __rawRecordUnhandled(rootState.id, globalName, String(err));
            }
            throw err;
          },
        );
        return wrapTrackedPromise(rejected, rootState);
      };

      if (kind === 'freeform') {
        if (argsJson === undefined || argsJson[0] !== '"') {
          return rejectKindMismatch('Tool ' + globalName + ' expects a string input');
        }
      } else {
        if (argsJson === undefined || argsJson[0] !== '{') {
          return rejectKindMismatch('Tool ' + globalName + ' expects a JSON object for arguments');
        }
      }

      const rootState = { id: ++rejectionSeq, handled: false, recorded: false };
      const raw = __rawInvokeTool(toolName, argsJson);
      const observed = raw.then(
        (val) => val,
        (err) => {
          if (!rootState.handled) {
            rootState.recorded = true;
            const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
            __rawRecordUnhandled(rootState.id, globalName, msg);
          }
          throw err;
        },
      );
      return wrapTrackedPromise(observed, rootState);
    };
  }
  globalThis.tools = toolsObj;
})();
`;

export const createQuickJsNgWasmRunner = (
  options: QuickJsRunnerOptions = {},
): CodeRunner => {
  const defaultMaxHeapBytes = options.defaultMaxHeapBytes ?? DEFAULT_MAX_HEAP_BYTES;
  const defaultMaxCpuMs = options.defaultMaxCpuMs ?? DEFAULT_MAX_CPU_MS;
  const defaultMaxStackBytes = options.defaultMaxStackBytes ?? DEFAULT_MAX_STACK_BYTES;

  return {
    async spawnCell(params: SpawnCellParams): Promise<RunningCellHandle> {
      const QuickJS = await loadQuickJsModule();
      const rt: QuickJSRuntime = QuickJS.newRuntime();
      const maxHeapBytes = params.limits.maxHeapBytes ?? defaultMaxHeapBytes;
      const maxCpuMs = params.limits.maxCpuMs ?? defaultMaxCpuMs;
      const maxStackBytes = params.limits.maxStackBytes ?? defaultMaxStackBytes;

      rt.setMemoryLimit(maxHeapBytes);
      rt.setMaxStackSize(maxStackBytes);
      rt.setModuleLoader(name => ({ error: new Error(`Unsupported import in exec: ${name}`) }));

      let cpuSliceStartedAt = Date.now();
      let cpuExceeded = false;
      let terminated = false;
      let exitRequested = false;

      rt.setInterruptHandler(() => {
        if (terminated || exitRequested) return true;
        if (Date.now() - cpuSliceStartedAt > maxCpuMs) {
          cpuExceeded = true;
          return true;
        }
        return false;
      });

      const ctx: QuickJSContext = rt.newContext();

      const MISSING = Symbol('missing');
      const loadedSnapshotCache = new Map<string, JsonValue | typeof MISSING>();
      const accessedKeys = new Set<string>();
      const storeWrites = new Map<string, JsonValue>();
      const mediaRegistry = new Map<string, CodemodeMediaBlob>();
      const pendingDeferreds = new Map<number, {
        readonly toolName: string;
        readonly deferred: QuickJSDeferredPromise;
      }>();
      const timers = new Map<number, {
        readonly timer: ReturnType<typeof setTimeout>;
        readonly fnHandle: QuickJSHandle;
      }>();
      const unhandledRejections = new Map<number, { readonly toolName: string; readonly message: string }>();

      let nativeParseHandle: QuickJSHandle | null = null;
      let mainPromiseHandle: QuickJSHandle | null = null;
      let nextToolSeq = 1;
      let nextTimerId = 1;
      let disposed = false;
      let resolveDone!: (payload: CellCompletionPayload) => void;
      const done = new Promise<CellCompletionPayload>(resolve => {
        resolveDone = resolve;
      });

      const parseJsonIntoQuickJs = (serialized: string): QuickJSHandle => {
        const strHandle = ctx.newString(serialized);
        const parseFn = nativeParseHandle;
        if (!parseFn) {
          strHandle.dispose();
          throw new Error('Native JSON.parse handle not initialized');
        }
        const res = ctx.callFunction(parseFn, ctx.undefined, strHandle);
        strHandle.dispose();
        if (res.error) {
          const errText = formatGuestError(ctx.dump(res.error));
          res.error.dispose();
          throw new Error(`Failed to materialize value into QuickJS: ${errText}`);
        }
        return res.value;
      };

      const materializeIntoQuickJs = (value: unknown): QuickJSHandle => {
        if (value === undefined) return ctx.undefined;
        const serialized = JSON.stringify(value);
        if (serialized === undefined) return ctx.undefined;
        return parseJsonIntoQuickJs(serialized);
      };

      const cleanupAndFinish = (payload: CellCompletionPayload): void => {
        if (disposed) return;
        disposed = true;
        for (const entry of timers.values()) {
          clearTimeout(entry.timer);
          entry.fnHandle.dispose();
        }
        timers.clear();
        for (const entry of pendingDeferreds.values()) {
          entry.deferred.dispose();
        }
        pendingDeferreds.clear();
        if (mainPromiseHandle) {
          mainPromiseHandle.dispose();
          mainPromiseHandle = null;
        }
        if (nativeParseHandle) {
          nativeParseHandle.dispose();
          nativeParseHandle = null;
        }
        rt.removeInterruptHandler();
        rt.removeModuleLoader();
        ctx.dispose();
        rt.dispose();
        resolveDone(payload);
      };

      const handleGuestFailure = (errHandle: QuickJSHandle): void => {
        const errText = exitRequested || terminated ? undefined : formatGuestError(ctx.dump(errHandle));
        errHandle.dispose();

        if (terminated) {
          cleanupAndFinish({
            status: 'terminated',
            storeWrites: new Map(),
            accessedKeys: new Set(),
            explicitExit: false,
            abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
            unhandledRejections: [],
          });
          return;
        }

        if (exitRequested) {
          cleanupAndFinish({
            status: 'completed',
            storeWrites,
            accessedKeys,
            explicitExit: true,
            abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
            unhandledRejections: [...unhandledRejections.values()],
          });
          return;
        }

        cleanupAndFinish({
          status: 'failed',
          error: cpuExceeded
            ? `Script exceeded CPU time limit (${maxCpuMs}ms).`
            : (errText ?? ''),
          // Codex commits `store()` writes made prior to runtime errors; only termination discards them.
          storeWrites,
          accessedKeys,
          explicitExit: false,
          abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
          unhandledRejections: [...unhandledRejections.values()],
        });
      };

      const checkMainCompletion = (): void => {
        if (disposed) return;

        if (terminated) {
          cleanupAndFinish({
            status: 'terminated',
            storeWrites: new Map(),
            accessedKeys: new Set(),
            explicitExit: false,
            abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
            unhandledRejections: [],
          });
          return;
        }

        if (exitRequested) {
          cleanupAndFinish({
            status: 'completed',
            storeWrites,
            accessedKeys,
            explicitExit: true,
            abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
            unhandledRejections: [...unhandledRejections.values()],
          });
          return;
        }

        if (!mainPromiseHandle) {
          cleanupAndFinish({
            status: 'completed',
            storeWrites,
            accessedKeys,
            explicitExit: false,
            abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
            unhandledRejections: [...unhandledRejections.values()],
          });
          return;
        }

        const state = ctx.getPromiseState(mainPromiseHandle);
        if (state.type === 'pending') return;

        if (state.type === 'fulfilled') {
          // For synchronous modules without top-level await, QuickJS-NG returns a non-Promise
          // handle where `state.notAPromise === true` and `state.value === mainPromiseHandle`.
          if (!state.notAPromise && state.value !== mainPromiseHandle) {
            state.value.dispose();
          }
          cleanupAndFinish({
            status: 'completed',
            storeWrites,
            accessedKeys,
            explicitExit: false,
            abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
            unhandledRejections: [...unhandledRejections.values()],
          });
          return;
        }

        handleGuestFailure(state.error);
      };

      const pumpPendingJobs = (): void => {
        if (disposed) return;
        cpuSliceStartedAt = Date.now();
        const jobs = rt.executePendingJobs();
        if (jobs.error) {
          handleGuestFailure(jobs.error);
          return;
        }
        checkMainCompletion();
      };

      const registerHostFn = (
        name: string,
        fn: (...args: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle } | undefined,
      ): void => {
        const handle = ctx.newFunction(name, (...args) => fn(...args));
        ctx.setProp(ctx.global, name, handle);
        handle.dispose();
      };

      const throwGuestTypeError = (message: string): { error: QuickJSHandle } => ({
        error: ctx.newError({ name: 'TypeError', message }),
      });

      const readStringHandle = (handle: QuickJSHandle | undefined): string =>
        handle ? ctx.getString(handle) : '';

      registerHostFn('__hostRegisterNativeParse', fnHandle => {
        if (fnHandle) nativeParseHandle = fnHandle.dup();
        return ctx.undefined;
      });

      registerHostFn('__hostExit', () => {
        exitRequested = true;
        return ctx.undefined;
      });

      registerHostFn('__hostText', serializedArg => {
        if (exitRequested || terminated) return ctx.undefined;
        params.bridge.emitItem({ kind: 'text', text: readStringHandle(serializedArg) });
        return ctx.undefined;
      });

      registerHostFn('__hostNotify', serializedArg => {
        if (exitRequested || terminated) return ctx.undefined;
        const text = readStringHandle(serializedArg);
        if (text.trim().length === 0) {
          return throwGuestTypeError('notify expects non-empty text');
        }
        params.bridge.emitNotify(text);
        return ctx.undefined;
      });

      registerHostFn('__hostImage', (snapArg, detailArg) => {
        if (exitRequested || terminated) return ctx.undefined;
        try {
          const snapStr = readStringHandle(snapArg);
          const detailStr = readStringHandle(detailArg);
          const val: unknown = snapStr.length > 0 ? JSON.parse(snapStr) : undefined;
          const detail: unknown = detailStr.length > 0 ? JSON.parse(detailStr) : undefined;
          params.bridge.emitItem(normalizeImageInput(val, detail, mediaRegistry));
          return ctx.undefined;
        } catch (err) {
          return throwGuestTypeError(err instanceof Error ? err.message : String(err));
        }
      });

      registerHostFn('__hostAudio', snapArg => {
        if (exitRequested || terminated) return ctx.undefined;
        try {
          const snapStr = readStringHandle(snapArg);
          const val: unknown = snapStr.length > 0 ? JSON.parse(snapStr) : undefined;
          params.bridge.emitItem(normalizeAudioInput(val, mediaRegistry));
          return ctx.undefined;
        } catch (err) {
          return throwGuestTypeError(err instanceof Error ? err.message : String(err));
        }
      });

      registerHostFn('__hostGeneratedImage', (snapArg, hintArg) => {
        if (exitRequested || terminated) return ctx.undefined;
        try {
          const snapStr = readStringHandle(snapArg);
          const hintStr = readStringHandle(hintArg);
          const val: unknown = snapStr.length > 0 ? JSON.parse(snapStr) : undefined;
          const hint: unknown = hintStr.length > 0 ? JSON.parse(hintStr) : undefined;
          const img = normalizeImageInput(val, undefined, mediaRegistry);
          params.bridge.emitItem(img);
          if (typeof hint === 'string') {
            params.bridge.emitItem({ kind: 'text', text: hint });
          }
          return ctx.undefined;
        } catch (err) {
          return throwGuestTypeError(err instanceof Error ? err.message : String(err));
        }
      });

      registerHostFn('__hostContent', snapArg => {
        if (exitRequested || terminated) return ctx.undefined;
        try {
          const snapStr = readStringHandle(snapArg);
          const val: unknown = snapStr.length > 0 ? JSON.parse(snapStr) : undefined;
          params.bridge.emitItem(normalizeContentBlock(val, mediaRegistry));
          return ctx.undefined;
        } catch (err) {
          return throwGuestTypeError(err instanceof Error ? err.message : String(err));
        }
      });

      registerHostFn('__hostStore', (keyArg, jsonArg) => {
        if (exitRequested || terminated) return ctx.undefined;
        const key = readStringHandle(keyArg);
        const parsed = JSON.parse(readStringHandle(jsonArg)) as JsonValue;
        storeWrites.set(key, parsed);
        return ctx.undefined;
      });

      registerHostFn('__hostLoad', keyArg => {
        if (exitRequested || terminated) return ctx.undefined;
        const key = readStringHandle(keyArg);
        let value: JsonValue | undefined;
        if (storeWrites.has(key)) {
          value = storeWrites.get(key);
        } else if (loadedSnapshotCache.has(key)) {
          const cached = loadedSnapshotCache.get(key)!;
          if (cached === MISSING) return ctx.undefined;
          value = cached;
        } else {
          const loaded = params.storeSnapshot.get(key);
          if (loaded === undefined) {
            loadedSnapshotCache.set(key, MISSING);
            return ctx.undefined;
          }
          loadedSnapshotCache.set(key, loaded);
          accessedKeys.add(key);
          value = loaded;
        }
        try {
          return materializeIntoQuickJs(value);
        } catch (err) {
          return throwGuestTypeError(err instanceof Error ? err.message : String(err));
        }
      });

      registerHostFn('__hostYieldControl', () => {
        if (!exitRequested && !terminated) params.bridge.requestYield();
        return ctx.undefined;
      });

      registerHostFn('__hostRecordUnhandled', (idArg, toolArg, msgArg) => {
        const id = idArg ? ctx.getNumber(idArg) : 0;
        const toolName = readStringHandle(toolArg) || 'unknown';
        const message = readStringHandle(msgArg) || 'Unhandled rejection';
        unhandledRejections.set(id, { toolName, message });
        return ctx.undefined;
      });

      registerHostFn('__hostClearUnhandled', idArg => {
        const id = idArg ? ctx.getNumber(idArg) : 0;
        unhandledRejections.delete(id);
        return ctx.undefined;
      });

      registerHostFn('__hostSetTimeout', (cbArg, delayArg) => {
        if (exitRequested || terminated || !cbArg) return ctx.newNumber(0);
        const rawDelay = delayArg ? ctx.getNumber(delayArg) : 0;
        const delayMs = Number.isFinite(rawDelay) ? Math.max(0, Math.min(Math.trunc(rawDelay), 2_147_483_647)) : 0;
        const timerId = nextTimerId++;
        const fnHandle = cbArg.dup();
        const timer = setTimeout(() => {
          const entry = timers.get(timerId);
          if (!entry || disposed || terminated || exitRequested) return;
          timers.delete(timerId);
          cpuSliceStartedAt = Date.now();
          const callRes = ctx.callFunction(entry.fnHandle, ctx.undefined);
          entry.fnHandle.dispose();
          if (callRes.error) {
            handleGuestFailure(callRes.error);
            return;
          }
          callRes.value.dispose();
          pumpPendingJobs();
        }, delayMs);
        timers.set(timerId, { timer, fnHandle });
        return ctx.newNumber(timerId);
      });

      registerHostFn('__hostClearTimeout', idArg => {
        if (exitRequested || terminated || !idArg) return ctx.undefined;
        const id = Math.trunc(ctx.getNumber(idArg));
        const entry = timers.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          entry.fnHandle.dispose();
          timers.delete(id);
        }
        return ctx.undefined;
      });

      registerHostFn('__hostInvokeTool', (nameArg, argsJsonArg) => {
        if (exitRequested || terminated) return ctx.undefined;
        const toolName = readStringHandle(nameArg);
        const argsJson = readStringHandle(argsJsonArg);
        let toolArgs: unknown;
        try {
          toolArgs = argsJson.length > 0 ? JSON.parse(argsJson) : {};
        } catch (err) {
          return throwGuestTypeError(`Invalid arguments for tool ${toolName}: ${err instanceof Error ? err.message : String(err)}`);
        }
        const deferred = ctx.newPromise();
        const seq = nextToolSeq++;
        pendingDeferreds.set(seq, { toolName, deferred });

        void params.bridge.invokeTool(toolName, toolArgs).then(
          toolRes => {
            if (disposed || !pendingDeferreds.has(seq)) return;
            pendingDeferreds.delete(seq);
            if (toolRes.media) {
              for (const [handle, blob] of toolRes.media) mediaRegistry.set(handle, blob);
            }
            try {
              const handle = materializeIntoQuickJs(toolRes.value);
              deferred.resolve(handle);
              handle.dispose();
            } catch (err) {
              const errHandle = ctx.newString(err instanceof Error ? err.message : String(err));
              deferred.reject(errHandle);
              errHandle.dispose();
            }
            deferred.dispose();
            pumpPendingJobs();
          },
          err => {
            if (disposed || !pendingDeferreds.has(seq)) return;
            pendingDeferreds.delete(seq);
            const msg = err instanceof Error ? err.message : String(err);
            const errHandle = ctx.newString(msg);
            deferred.reject(errHandle);
            errHandle.dispose();
            deferred.dispose();
            pumpPendingJobs();
          },
        );

        return deferred.handle;
      });

      // Deduplicate tool catalog entries by globalName before passing into bootstrap.
      const dedupedCatalog = [...new Map(params.tools.map(t => [t.globalName, t])).values()];
      const catalogJson = ctx.newString(JSON.stringify(dedupedCatalog));
      const jsonGlobal = ctx.getProp(ctx.global, 'JSON');
      const parseFn = ctx.getProp(jsonGlobal, 'parse');
      const catalogRes = ctx.callFunction(parseFn, jsonGlobal, catalogJson);
      catalogJson.dispose();
      parseFn.dispose();
      jsonGlobal.dispose();
      if (catalogRes.error) {
        const errText = formatGuestError(ctx.dump(catalogRes.error));
        catalogRes.error.dispose();
        cleanupAndFinish({
          status: 'failed',
          error: `Codemode catalog init failed: ${errText}`,
          storeWrites: new Map(),
          accessedKeys: new Set(),
          explicitExit: false,
          abortedUnawaitedTools: [],
          unhandledRejections: [],
        });
        return { done, terminate: () => { terminated = true; }, getActiveTools: () => [] };
      }
      ctx.setProp(ctx.global, '__hostToolCatalog', catalogRes.value);
      catalogRes.value.dispose();

      cpuSliceStartedAt = Date.now();
      const bootRes = ctx.evalCode(GUEST_BOOTSTRAP_JS, 'codemode_bootstrap.js');
      if (bootRes.error) {
        const errText = formatGuestError(ctx.dump(bootRes.error));
        bootRes.error.dispose();
        cleanupAndFinish({
          status: 'failed',
          error: `Codemode bootstrap failed: ${errText}`,
          storeWrites: new Map(),
          accessedKeys: new Set(),
          explicitExit: false,
          abortedUnawaitedTools: [],
          unhandledRejections: [],
        });
        return { done, terminate: () => { terminated = true; }, getActiveTools: () => [] };
      }
      bootRes.value.dispose();

      // Evaluate guest module with top-level await support.
      cpuSliceStartedAt = Date.now();
      const evalRes = ctx.evalCode(params.source, 'exec_main.mjs', { type: 'module' });
      if (evalRes.error) {
        handleGuestFailure(evalRes.error);
      } else {
        mainPromiseHandle = evalRes.value;
        pumpPendingJobs();
      }

      return {
        done,
        terminate: () => {
          if (disposed) return;
          terminated = true;
          cleanupAndFinish({
            status: 'terminated',
            storeWrites: new Map(),
            accessedKeys: new Set(),
            explicitExit: false,
            abortedUnawaitedTools: [...pendingDeferreds.values()].map(e => e.toolName),
            unhandledRejections: [],
          });
        },
        getActiveTools: () => [...pendingDeferreds.values()].map(e => e.toolName),
      };
    },
  };
};
