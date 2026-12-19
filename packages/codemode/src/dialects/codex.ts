import { CellNotFoundError } from '../cell-manager';
import {
  normalizeCodeModeIdentifier,
  renderCodeModeSignature,
} from '../json-schema-ts';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../output-budget';
import type {
  CellManagerControl,
  CellObservation,
  CodemodeCallRequest,
  CodemodeCallResult,
  CodemodeDialect,
  CodemodeExposedTool,
  CodemodeOutputItem,
  CodemodeToolSpec,
} from '../types';

export const CODEX_EXEC_TOOL_NAME = 'exec';
export const CODEX_WAIT_TOOL_NAME = 'wait';
export const CODEX_PRAGMA_PREFIX = '// @exec:';
export const DEFAULT_CODEX_EXEC_YIELD_TIME_MS = 10_000;
export const DEFAULT_CODEX_WAIT_YIELD_TIME_MS = 10_000;

const MAX_MIXED_MODE_DECLARATION_BYTES = 64_000;

export const CODE_MODE_FREEFORM_GRAMMAR = `
start: pragma_source | plain_source
pragma_source: PRAGMA_LINE NEWLINE SOURCE
plain_source: SOURCE

PRAGMA_LINE: /[ \\t]*\\/\\/ @exec:[^\\r\\n]*/
NEWLINE: /\\r?\\n/
SOURCE: /[\\s\\S]+/
`;

// Exact MCP TypeScript preamble from openai/codex `code-mode-protocol/src/description.rs`.
export const MCP_TYPESCRIPT_PREAMBLE = `type Role = "user" | "assistant";
type MetaObject = Record<string, unknown>;
type Annotations = {
  audience?: Role[];
  priority?: number;
  lastModified?: string;
};
type Icon = {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
};
type TextResourceContents = {
  uri: string;
  mimeType?: string;
  _meta?: MetaObject;
  text: string;
};
type BlobResourceContents = {
  uri: string;
  mimeType?: string;
  _meta?: MetaObject;
  blob: string;
};
type TextContent = {
  type: "text";
  text: string;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type ImageContent = {
  type: "image";
  data: string;
  mimeType: string;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type AudioContent = {
  type: "audio";
  data: string;
  mimeType: string;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type ResourceLink = {
  icons?: Icon[];
  name: string;
  title?: string;
  uri: string;
  description?: string;
  mimeType?: string;
  annotations?: Annotations;
  size?: number;
  _meta?: MetaObject;
  type: "resource_link";
};
type EmbeddedResource = {
  type: "resource";
  resource: TextResourceContents | BlobResourceContents;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type ContentBlock =
  | TextContent
  | ImageContent
  | AudioContent
  | ResourceLink
  | EmbeddedResource;
type CallToolResult<TStructured = { [key: string]: unknown }> = {
  _meta?: MetaObject;
  content: ContentBlock[];
  isError?: boolean;
  structuredContent?: TStructured;
  [key: string]: unknown;
};`;

export interface ParsedExecSource {
  readonly code: string;
  readonly yieldTimeMs?: number;
  readonly maxOutputTokens?: number;
}

export const parseCodexExecSource = (input: string): ParsedExecSource => {
  if (input.trim().length === 0) {
    throw new Error(
      'exec expects raw JavaScript source text (non-empty). Provide JS only, optionally with first-line `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}`.',
    );
  }

  const newlineIdx = input.indexOf('\n');
  const firstLine = newlineIdx === -1 ? input : input.slice(0, newlineIdx);
  const rest = newlineIdx === -1 ? '' : input.slice(newlineIdx + 1);
  const trimmedFirst = firstLine.trimStart();

  if (!trimmedFirst.startsWith(CODEX_PRAGMA_PREFIX)) {
    return { code: input };
  }

  if (rest.trim().length === 0) {
    throw new Error('exec pragma must be followed by JavaScript source on subsequent lines');
  }

  const directive = trimmedFirst.slice(CODEX_PRAGMA_PREFIX.length).trim();
  if (directive.length === 0) {
    throw new Error(
      'exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(directive);
  } catch (err) {
    throw new Error(
      `exec pragma must be valid JSON with supported fields \`yield_time_ms\` and \`max_output_tokens\`: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      'exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`',
    );
  }

  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'yield_time_ms' && key !== 'max_output_tokens') {
      throw new Error(
        `exec pragma only supports \`yield_time_ms\` and \`max_output_tokens\`; got \`${key}\``,
      );
    }
  }

  const validateNonNegSafeInt = (val: unknown, field: string): number | undefined => {
    if (val === undefined || val === null) return undefined;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || !Number.isSafeInteger(val)) {
      throw new Error(`exec pragma field \`${field}\` must be a non-negative safe integer`);
    }
    return val;
  };

  const yieldTimeMs = validateNonNegSafeInt(obj.yield_time_ms, 'yield_time_ms');
  const maxOutputTokens = validateNonNegSafeInt(obj.max_output_tokens, 'max_output_tokens');

  return {
    code: rest,
    ...(yieldTimeMs !== undefined ? { yieldTimeMs } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
};

export interface CodexDialectOptions {
  /** 'mixed' keeps `direct-only` and `both` tools at top level; 'only' exposes only `exec` and `wait`. */
  readonly mode?: 'mixed' | 'only';
  readonly defaultExecYieldTimeMs?: number;
  readonly defaultWaitYieldTimeMs?: number;
  readonly defaultMaxOutputTokens?: number;
  readonly imageDetailVisible?: boolean;
  readonly exampleToolName?: string;
  readonly namespaceDescriptions?: ReadonlyMap<string, string>;
}

const renderToolHeading = (globalName: string, rawName: string): string =>
  globalName === rawName ? `### \`${globalName}\`` : `### \`${globalName}\` (\`${rawName}\`)`;

const selectNestedTools = (
  tools: readonly CodemodeToolSpec[],
): CodemodeToolSpec[] => {
  const byGlobalName = new Map<string, CodemodeToolSpec>();
  for (const tool of tools) {
    if (tool.name === CODEX_EXEC_TOOL_NAME || tool.name === CODEX_WAIT_TOOL_NAME) continue;
    if ((tool.exposure ?? 'codemode-only') === 'direct-only') continue;
    const globalName = normalizeCodeModeIdentifier(tool.name);
    if (!byGlobalName.has(globalName)) {
      byGlobalName.set(globalName, tool);
    }
  }
  return [...byGlobalName.values()].sort((a, b) => {
    const nsA = a.namespace ?? '';
    const nsB = b.namespace ?? '';
    if (nsA !== nsB) return nsA.localeCompare(nsB);
    return normalizeCodeModeIdentifier(a.name).localeCompare(normalizeCodeModeIdentifier(b.name));
  });
};

const pickExampleToolIdentifier = (
  nestedTools: readonly CodemodeToolSpec[],
  explicitExample?: string,
): string => {
  if (explicitExample && explicitExample.trim().length > 0) {
    return normalizeCodeModeIdentifier(explicitExample);
  }
  const hasBash = nestedTools.some(t => normalizeCodeModeIdentifier(t.name) === 'bash');
  if (hasBash) return 'bash';
  if (nestedTools.length > 0) return normalizeCodeModeIdentifier(nestedTools[0]!.name);
  return 'my_tool';
};

const buildExecDescription = (
  nestedTools: readonly CodemodeToolSpec[],
  options: {
    readonly codeModeOnly: boolean;
    readonly defaultExecYieldTimeMs: number;
    readonly defaultMaxOutputTokens: number;
    readonly imageDetailVisible: boolean;
    readonly exampleToolName?: string;
    readonly namespaceDescriptions?: ReadonlyMap<string, string>;
  },
): string => {
  const imageHelper = options.imageDetailVisible
    ? '`image(imageUrlOrItem: string | { image_url: string; detail?: "auto" | "low" | "high" | "original" | null } | ImageContent, detail?: "auto" | "low" | "high" | "original" | null)`: Appends an image item. `image_url` should be a base64-encoded `data:` URL. To forward an MCP tool image, pass an individual `ImageContent` block from `result.content`, for example `image(result.content[0])`. MCP image blocks may request detail with `_meta: { "codex/imageDetail": "original" }`. When provided, the second `detail` argument overrides any detail embedded in the first argument.'
    : '`image(imageUrlOrItem: string | { image_url: string } | ImageContent)`: Appends an image item. `image_url` should be a base64-encoded `data:` URL. To forward an MCP tool image, pass an individual `ImageContent` block from `result.content`, for example `image(result.content[0])`.';

  const exampleTool = pickExampleToolIdentifier(nestedTools, options.exampleToolName);

  const intro = [
    'Run JavaScript code to orchestrate/compose tool calls',
    '- Evaluates the provided JavaScript code in a fresh isolated JS runtime as an async module.',
    `- All nested tools are available on the global \`tools\` object, for example \`await tools.${exampleTool}(...)\`. Tool names are exposed as normalized JavaScript identifiers.`,
    '- Nested tools take a string or an object. Each tool\'s signature shows its argument and return types.',
    '- Runs raw JavaScript -- no Node, no file system, no network access, no console.',
    '- Accepts raw JavaScript source text, not JSON, quoted strings, or markdown code fences.',
    '- You may optionally start the tool input with a first-line pragma like `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}`.',
    `- \`yield_time_ms\` asks \`exec\` to yield early if the script is still running. Defaults to ${options.defaultExecYieldTimeMs} ms.`,
    `- \`max_output_tokens\` sets the token budget for direct \`exec\` results. Defaults to ${options.defaultMaxOutputTokens} tokens.`,
    '- When the JS code is fully evaluated, the runtime\'s lifetime ends and any still-running unawaited tool calls are aborted (they may have already caused partial side effects; always `await` tool calls you care about).',
  ].join('\n');

  const helpers = [
    '- Global helpers:',
    '- `exit()`: Immediately ends the current script successfully (like an early return from the top level).',
    '- `text(value: string | number | boolean | undefined | null)`: Appends a text item. Non-string values are stringified with `JSON.stringify(...)` when possible.',
    `- ${imageHelper}`,
    '- `audio(audioUrlOrItem: string | { audio_url: string } | AudioContent)`: Appends an audio item. `audio_url` should be a base64-encoded `data:` URL. To forward an MCP tool audio block, pass an individual `AudioContent` block from `result.content`, for example `audio(result.content[0])`.',
    '- `generatedImage(result: { image_url: string; output_hint?: string })`: Appends an image-generation result and its optional output hint. HTTP(S) URLs are not supported.',
    '- `content(value: ContentBlock | Iterable<ContentBlock>)`: Appends one or more MCP `ContentBlock` items.',
    '- `store(key: string, value: any)`: stores a serializable value under a string key for later `exec` calls in the same session.',
    '- `load(key: string)`: returns the stored value for a string key, or `undefined` if it is missing.',
    '- `notify(value: string | number | boolean | undefined | null)`: immediately emits an extra notification text item for the current `exec` call. Values are stringified like `text(...)`.',
    '- `setTimeout(callback: () => void, delayMs?: number)`: schedules a callback to run later and returns a timeout id. Pending timeouts do not keep `exec` alive by themselves; await an explicit promise if you need to wait for one.',
    '- `clearTimeout(timeoutId?: number)`: cancels a timeout created by `setTimeout`.',
    '- `as_settled(promises: Iterable<PromiseLike<T> | T> | Map<K, PromiseLike<T> | T>)`: async generator yielding `{ index, status: "fulfilled", value }` or `{ index, status: "rejected", reason }` in completion order.',
    '- `stream_settled(promises, emit)`: awaits `as_settled(promises)` and invokes `await emit(result)` for each settled entry.',
    '- `ALL_TOOLS`: metadata for the enabled nested tools as `{ name, description, signature }` entries.',
    '- `yield_control()`: yields the accumulated output to the model immediately while the script keeps running.',
  ].join('\n');

  const sections: string[] = [intro, helpers];

  if (!options.codeModeOnly && nestedTools.length === 0) return sections.join('\n\n');

  const sharedTypes = `Shared MCP Types:\n\`\`\`ts\n${MCP_TYPESCRIPT_PREAMBLE}\n\`\`\``;
  const omittedGuidance = 'Check `ALL_TOOLS` for the signatures and instructions of exec-only tools omitted here.';
  let remainingBytes = MAX_MIXED_MODE_DECLARATION_BYTES
    - Buffer.byteLength(omittedGuidance, 'utf8') - 2
    - Buffer.byteLength(sharedTypes, 'utf8') - 2;

  const toolSections: string[] = [];
  let currentNamespace: string | undefined;
  let omittedAny = false;

  for (const tool of nestedTools) {
    const globalName = normalizeCodeModeIdentifier(tool.name);
    const sig = renderCodeModeSignature(tool);
    const body = `${tool.description.trim()}\n\nexec tool declaration:\n\`\`\`ts\ndeclare const tools: { ${sig} };\n\`\`\``;
    const entry = `${renderToolHeading(globalName, tool.name)}\n${body}`;

    const nsName = tool.namespace;
    const nsDesc = nsName ? options.namespaceDescriptions?.get(nsName)?.trim() : undefined;
    const header = nsName && nsDesc && nsName !== currentNamespace
      ? `## ${nsName}\n${nsDesc}`
      : undefined;

    if (!options.codeModeOnly) {
      const bytes = (header ? Buffer.byteLength(header, 'utf8') + 2 : 0)
        + Buffer.byteLength(entry, 'utf8') + 2;
      if (bytes > remainingBytes) {
        omittedAny = true;
        continue;
      }
      remainingBytes -= bytes;
    }

    if (header) toolSections.push(header);
    currentNamespace = nsName;
    toolSections.push(entry);
  }

  if (omittedAny) sections.push(omittedGuidance);
  if (options.codeModeOnly || toolSections.length > 0) {
    sections.push(sharedTypes);
    sections.push(...toolSections);
  }
  return sections.join('\n\n');
};

const buildWaitDescription = (defaultWaitYieldTimeMs: number, defaultMaxOutputTokens: number): string => [
  `Waits on a yielded \`${CODEX_EXEC_TOOL_NAME}\` cell and returns new output or completion.`,
  '- Use `wait` only after `exec` returns `Script running with cell ID ...`.',
  '- `cell_id` identifies the running `exec` cell to resume.',
  `- \`yield_time_ms\` controls how long to wait for more output before yielding again. Defaults to ${defaultWaitYieldTimeMs} ms.`,
  `- \`max_tokens\` limits how much new output this wait call returns. Defaults to ${defaultMaxOutputTokens} tokens.`,
  '- `terminate: true` stops the running cell; false or omitted waits for output.',
  '- `wait` returns only the new output since the last yield, or the final completion or termination result for that cell.',
  '- If the cell is still running, `wait` may yield again with the same `cell_id`.',
  '- If the cell has already finished, `wait` returns the completed result and closes the cell.',
].join('\n');

const formatObservation = (obs: CellObservation): CodemodeCallResult => {
  const failed = obs.kind === 'completed' && obs.error !== undefined;
  const status = obs.kind === 'yielded'
    ? `Script running with cell ID ${obs.cellId}`
    : obs.kind === 'terminated'
      ? 'Script terminated'
      : failed
        ? 'Script failed'
        : 'Script completed';
  const wallSec = (Math.round((obs.durationMs / 1000) * 10) / 10).toFixed(1);
  const header: CodemodeOutputItem = {
    kind: 'text',
    text: `${status}\nWall time ${wallSec} seconds\nOutput:\n`,
  };
  return {
    items: [header, ...obs.items],
    turnControl: 'continue',
    ...(failed ? { isError: true } : {}),
  };
};

const formatScriptFailureEnvelope = (message: string): CodemodeCallResult => ({
  items: [
    { kind: 'text', text: 'Script failed\nWall time 0.0 seconds\nOutput:\n' },
    { kind: 'text', text: `Script error:\n${message}` },
  ],
  turnControl: 'continue',
  isError: true,
});

const parseWaitArgs = (
  rawArgs: string | Record<string, unknown>,
  defaults: { readonly yieldTimeMs: number; readonly maxTokens: number },
): {
  readonly cellId: string;
  readonly yieldTimeMs: number;
  readonly maxTokens: number;
  readonly terminate: boolean;
} => {
  let obj: Record<string, unknown>;
  if (typeof rawArgs === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawArgs);
    } catch (err) {
      throw new Error(`failed to parse function arguments: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('failed to parse function arguments: expected JSON object');
    }
    obj = parsed as Record<string, unknown>;
  } else {
    obj = rawArgs;
  }

  if (typeof obj.cell_id !== 'string' || obj.cell_id.trim().length === 0) {
    throw new Error('failed to parse function arguments: `cell_id` must be a non-empty string');
  }

  let yieldTimeMs = defaults.yieldTimeMs;
  if (obj.yield_time_ms !== undefined && obj.yield_time_ms !== null) {
    if (
      typeof obj.yield_time_ms !== 'number'
      || !Number.isInteger(obj.yield_time_ms)
      || obj.yield_time_ms < 0
      || !Number.isSafeInteger(obj.yield_time_ms)
    ) {
      throw new Error('failed to parse function arguments: `yield_time_ms` must be a non-negative integer');
    }
    yieldTimeMs = obj.yield_time_ms;
  }

  let maxTokens = defaults.maxTokens;
  if (obj.max_tokens !== undefined && obj.max_tokens !== null) {
    if (
      typeof obj.max_tokens !== 'number'
      || !Number.isInteger(obj.max_tokens)
      || obj.max_tokens < 0
      || !Number.isSafeInteger(obj.max_tokens)
    ) {
      throw new Error('failed to parse function arguments: `max_tokens` must be a non-negative integer');
    }
    maxTokens = obj.max_tokens;
  }

  let terminate = false;
  if (obj.terminate !== undefined && obj.terminate !== null) {
    if (typeof obj.terminate !== 'boolean') {
      throw new Error('failed to parse function arguments: `terminate` must be a boolean');
    }
    terminate = obj.terminate;
  }

  return { cellId: obj.cell_id, yieldTimeMs, maxTokens, terminate };
};

export const createCodexDialect = (options: CodexDialectOptions = {}): CodemodeDialect => {
  const mode = options.mode ?? 'mixed';
  const defaultExecYieldTimeMs = options.defaultExecYieldTimeMs ?? DEFAULT_CODEX_EXEC_YIELD_TIME_MS;
  const defaultWaitYieldTimeMs = options.defaultWaitYieldTimeMs ?? DEFAULT_CODEX_WAIT_YIELD_TIME_MS;
  const defaultMaxOutputTokens = options.defaultMaxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const imageDetailVisible = options.imageDetailVisible ?? true;

  return {
    name: 'codex',

    getNestedTools(tools: readonly CodemodeToolSpec[]): readonly CodemodeToolSpec[] {
      return selectNestedTools(tools);
    },

    getExposedTools(tools: readonly CodemodeToolSpec[]): readonly CodemodeExposedTool[] {
      const codeModeOnly = mode === 'only';
      const nestedTools = selectNestedTools(tools);

      const exposed: CodemodeExposedTool[] = [
        {
          name: CODEX_EXEC_TOOL_NAME,
          description: buildExecDescription(nestedTools, {
            codeModeOnly,
            defaultExecYieldTimeMs,
            defaultMaxOutputTokens,
            imageDetailVisible,
            ...(options.exampleToolName ? { exampleToolName: options.exampleToolName } : {}),
            ...(options.namespaceDescriptions ? { namespaceDescriptions: options.namespaceDescriptions } : {}),
          }),
          kind: 'freeform',
          format: {
            type: 'grammar',
            syntax: 'lark',
            definition: CODE_MODE_FREEFORM_GRAMMAR,
          },
        },
        {
          name: CODEX_WAIT_TOOL_NAME,
          description: buildWaitDescription(defaultWaitYieldTimeMs, defaultMaxOutputTokens),
          kind: 'function',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['cell_id'],
            properties: {
              cell_id: {
                type: 'string',
                description: 'Identifier of the running exec cell.',
              },
              yield_time_ms: {
                type: 'number',
                description: `Wait before yielding more output. Defaults to ${defaultWaitYieldTimeMs} ms.`,
              },
              max_tokens: {
                type: 'number',
                description: `Output token budget for this wait call. Defaults to ${defaultMaxOutputTokens} tokens.`,
              },
              terminate: {
                type: 'boolean',
                description: 'True stops the running exec cell; false or omitted waits for output.',
              },
            },
          },
        },
      ];

      if (!codeModeOnly) {
        for (const tool of tools) {
          const exp = tool.exposure ?? 'codemode-only';
          if (exp !== 'direct-only' && exp !== 'both') continue;
          if (tool.kind === 'freeform') {
            exposed.push({
              name: tool.name,
              description: tool.description,
              kind: 'freeform',
              ...(tool.format ? { format: tool.format } : {}),
            });
          } else {
            exposed.push({
              name: tool.name,
              description: tool.description,
              kind: 'function',
              parameters: tool.inputSchema ?? { type: 'object', properties: {} },
            });
          }
        }
      }

      return exposed;
    },

    handlesTool(name: string): boolean {
      return name === CODEX_EXEC_TOOL_NAME || name === CODEX_WAIT_TOOL_NAME;
    },

    async handleToolCall(
      call: CodemodeCallRequest,
      control: CellManagerControl,
      signal?: AbortSignal,
    ): Promise<CodemodeCallResult> {
      if (call.name === CODEX_EXEC_TOOL_NAME) {
        let rawSource: string;
        if (typeof call.args === 'string') {
          rawSource = call.args;
        } else if (typeof call.args.input === 'string') {
          rawSource = call.args.input;
        } else {
          return {
            items: [{
              kind: 'text',
              text: 'exec expects raw JavaScript source text (non-empty). Provide JS only, optionally with first-line `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}`.',
            }],
            turnControl: 'continue',
            isError: true,
          };
        }

        let parsed: ParsedExecSource;
        try {
          parsed = parseCodexExecSource(rawSource);
        } catch (err) {
          return {
            items: [{ kind: 'text', text: err instanceof Error ? err.message : String(err) }],
            turnControl: 'continue',
            isError: true,
          };
        }

        try {
          const obs = await control.executeCell({
            callId: call.callId,
            source: parsed.code,
            yieldTimeMs: parsed.yieldTimeMs ?? defaultExecYieldTimeMs,
            maxOutputTokens: parsed.maxOutputTokens ?? defaultMaxOutputTokens,
            ...(signal ? { signal } : {}),
          });
          return formatObservation(obs);
        } catch (err) {
          return formatScriptFailureEnvelope(err instanceof Error ? err.message : String(err));
        }
      }

      if (call.name === CODEX_WAIT_TOOL_NAME) {
        let parsed: ReturnType<typeof parseWaitArgs>;
        try {
          parsed = parseWaitArgs(call.args, {
            yieldTimeMs: defaultWaitYieldTimeMs,
            maxTokens: defaultMaxOutputTokens,
          });
        } catch (err) {
          return {
            items: [{ kind: 'text', text: err instanceof Error ? err.message : String(err) }],
            turnControl: 'continue',
            isError: true,
          };
        }

        try {
          const obs = await control.waitCell({
            cellId: parsed.cellId,
            yieldTimeMs: parsed.yieldTimeMs,
            maxOutputTokens: parsed.maxTokens,
            terminate: parsed.terminate,
            ...(signal ? { signal } : {}),
          });
          return formatObservation(obs);
        } catch (err) {
          if (err instanceof CellNotFoundError) {
            return formatScriptFailureEnvelope(err.message);
          }
          return formatScriptFailureEnvelope(err instanceof Error ? err.message : String(err));
        }
      }

      throw new Error(`Codex dialect does not handle tool "${call.name}"`);
    },
  };
};
