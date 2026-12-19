export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
export type JsonArray = readonly JsonValue[];

export type JsonSchema = Readonly<Record<string, unknown>>;

export type CustomToolFormatSpec =
  | { readonly type: 'text' }
  | {
    readonly type: 'grammar';
    readonly syntax: 'lark' | 'regex' | (string & {});
    readonly definition: string;
  };

export type CodemodeToolExposure = 'codemode-only' | 'both' | 'direct-only';

export type CodemodeImageDetail = 'auto' | 'low' | 'high' | 'original';

export interface CodemodeToolSpec {
  readonly name: string;
  readonly namespace?: string;
  readonly description: string;
  readonly kind?: 'function' | 'freeform';
  readonly format?: CustomToolFormatSpec;
  readonly inputSchema?: JsonSchema;
  readonly outputSchema?: JsonSchema;
  readonly exposure?: CodemodeToolExposure;
}

export interface CodemodeMediaBlob {
  readonly kind: 'image' | 'audio';
  readonly mimeType: string;
  readonly data: Buffer;
  readonly detail?: CodemodeImageDetail;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export type CodemodeTurnControl = 'continue' | 'yield' | 'terminate';

export interface CodemodeToolResult {
  readonly value: unknown;
  /** Optional opaque handle -> binary media map so JS can forward media without copying huge base64 strings. */
  readonly media?: ReadonlyMap<string, CodemodeMediaBlob>;
  readonly turnControl?: CodemodeTurnControl;
  readonly isError?: boolean;
}

export interface CodemodeNestedToolCall {
  readonly cellId: string;
  readonly nestedCallId: string;
  readonly name: string;
  readonly args: unknown;
  readonly signal: AbortSignal;
}

export interface CodemodeToolHost {
  invokeTool: (call: CodemodeNestedToolCall) => Promise<CodemodeToolResult>;
}

/** Point-in-time isolated read view opened for a single code cell. */
export interface CodemodeKeyValueSnapshot {
  readonly get: (key: string) => JsonValue | undefined;
  readonly close: () => void;
}

export interface CodemodeKeyValueStore {
  readonly openSnapshot: () => Promise<CodemodeKeyValueSnapshot> | CodemodeKeyValueSnapshot;
  /**
   * Atomically refreshes LRU recency for `accessedKeys` (keys read via `load()`)
   * and commits `writes` (`store()`), evicting least-recently-used entries when
   * key count or total byte budgets are exceeded.
   */
  readonly commit: (
    writes: ReadonlyMap<string, JsonValue>,
    accessedKeys?: ReadonlySet<string>,
  ) => Promise<void> | void;
  readonly clear: () => Promise<void> | void;
}

export type CodemodeOutputItem =
  | { readonly kind: 'text'; readonly text: string }
  | {
    readonly kind: 'image';
    readonly data: Buffer;
    readonly mimeType: string;
    readonly detail?: CodemodeImageDetail;
    readonly meta?: Readonly<Record<string, unknown>>;
  }
  | {
    readonly kind: 'audio';
    readonly data: Buffer;
    readonly mimeType: string;
  };

export interface ActiveCellSummary {
  readonly cellId: string;
  readonly startedAtMs: number;
  readonly preview: string;
  readonly activeTools: readonly string[];
}

export interface UnobservedCellCompletion {
  readonly cellId: string;
  readonly status: 'completed' | 'failed' | 'terminated';
  readonly durationMs: number;
  readonly preview: string;
  readonly output: readonly CodemodeOutputItem[];
  readonly error?: string;
}

export interface CodemodeNotificationEvent {
  readonly cellId: string;
  readonly callId: string;
  readonly text: string;
  readonly signal: AbortSignal;
}

export interface CodemodeHostHooks {
  readonly onNotify?: (event: CodemodeNotificationEvent) => Promise<void> | void;
  readonly estimateTokens?: (text: string) => number;
  readonly onUnobservedCompletion?: (event: UnobservedCellCompletion) => Promise<void> | void;
}

export interface CodemodeExposedTool {
  readonly name: string;
  readonly description: string;
  readonly kind: 'function' | 'freeform';
  readonly parameters?: JsonSchema;
  readonly format?: CustomToolFormatSpec;
}

export interface CodemodeCallRequest {
  readonly callId: string;
  readonly name: string;
  /** Raw freeform string for freeform tools, or raw JSON string / parsed object for function tools. */
  readonly args: string | Record<string, unknown>;
}

export interface CodemodeCallResult {
  readonly items: readonly CodemodeOutputItem[];
  readonly turnControl: CodemodeTurnControl;
  readonly isError?: boolean;
}

export interface CellExecutionLimits {
  readonly maxHeapBytes?: number;
  readonly maxCpuMs?: number;
  readonly maxStackBytes?: number;
  readonly maxWallMs?: number;
}

export interface EnabledToolCatalogEntry {
  readonly globalName: string;
  readonly toolName: string;
  readonly kind: 'function' | 'freeform';
  readonly description: string;
  readonly signature: string;
}

export interface CellCompletionPayload {
  readonly status: 'completed' | 'failed' | 'terminated';
  readonly error?: string;
  readonly storeWrites: ReadonlyMap<string, JsonValue>;
  /** Keys successfully read from the cell's snapshot via `load()` for true read/write LRU tracking. */
  readonly accessedKeys: ReadonlySet<string>;
  readonly explicitExit: boolean;
  readonly abortedUnawaitedTools: readonly string[];
  readonly unhandledRejections: readonly { readonly toolName: string; readonly message: string }[];
}

export interface CellRuntimeBridge {
  readonly invokeTool: (toolName: string, args: unknown) => Promise<CodemodeToolResult>;
  readonly emitItem: (item: CodemodeOutputItem) => void;
  readonly emitNotify: (text: string) => void;
  readonly requestYield: () => void;
}

export interface SpawnCellParams {
  readonly cellId: string;
  readonly source: string;
  readonly tools: readonly EnabledToolCatalogEntry[];
  readonly storeSnapshot: CodemodeKeyValueSnapshot;
  readonly limits: CellExecutionLimits;
  readonly bridge: CellRuntimeBridge;
}

export interface RunningCellHandle {
  readonly done: Promise<CellCompletionPayload>;
  readonly terminate: () => void;
  readonly getActiveTools: () => readonly string[];
}

export interface CodeRunner {
  spawnCell: (params: SpawnCellParams) => Promise<RunningCellHandle>;
}

export interface CellExecuteOptions {
  readonly callId?: string;
  readonly source: string;
  readonly yieldTimeMs: number;
  readonly maxOutputTokens: number;
  readonly signal?: AbortSignal;
}

export interface CellWaitOptions {
  readonly cellId: string;
  readonly yieldTimeMs: number;
  readonly maxOutputTokens: number;
  readonly terminate?: boolean;
  readonly signal?: AbortSignal;
}

export type CellObservation =
  | {
    readonly kind: 'completed';
    readonly cellId: string;
    readonly durationMs: number;
    readonly items: readonly CodemodeOutputItem[];
    readonly error?: string;
  }
  | {
    readonly kind: 'terminated';
    readonly cellId: string;
    readonly durationMs: number;
    readonly items: readonly CodemodeOutputItem[];
  }
  | {
    readonly kind: 'yielded';
    readonly cellId: string;
    readonly durationMs: number;
    readonly items: readonly CodemodeOutputItem[];
  };

export interface CellManagerControl {
  readonly executeCell: (options: CellExecuteOptions) => Promise<CellObservation>;
  readonly waitCell: (options: CellWaitOptions) => Promise<CellObservation>;
  readonly terminateAllCells: () => Promise<void>;
  readonly shutdown: () => Promise<void>;
  readonly listActiveCells: () => readonly ActiveCellSummary[];
  readonly clearStore: () => Promise<void>;
}

export interface CodemodeDialect {
  readonly name: string;
  readonly getExposedTools: (tools: readonly CodemodeToolSpec[]) => readonly CodemodeExposedTool[];
  readonly getNestedTools: (tools: readonly CodemodeToolSpec[]) => readonly CodemodeToolSpec[];
  readonly handlesTool: (name: string) => boolean;
  readonly handleToolCall: (
    call: CodemodeCallRequest,
    control: CellManagerControl,
    signal?: AbortSignal,
  ) => Promise<CodemodeCallResult>;
}

export interface CodemodeSession {
  readonly dialectName: string;
  readonly getExposedTools: () => readonly CodemodeExposedTool[];
  readonly isCodemodeTool: (name: string) => boolean;
  readonly handleToolCall: (call: CodemodeCallRequest, signal?: AbortSignal) => Promise<CodemodeCallResult>;
  readonly listActiveCells: () => readonly ActiveCellSummary[];
  readonly terminateAllCells: () => Promise<void>;
  readonly clearStore: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}
