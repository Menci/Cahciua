import { createCellManager } from './cell-manager';
import { createCodexDialect } from './dialects/codex';
import { normalizeCodeModeIdentifier, renderCodeModeSignature } from './json-schema-ts';
import { createMemoryKvStore } from './kv-store';
import { createQuickJsNgWasmRunner } from './quickjs-runner';
import type {
  ActiveCellSummary,
  CellExecutionLimits,
  CodemodeCallRequest,
  CodemodeCallResult,
  CodemodeDialect,
  CodemodeExposedTool,
  CodemodeHostHooks,
  CodemodeKeyValueStore,
  CodemodeSession,
  CodemodeToolHost,
  CodemodeToolSpec,
  CodeRunner,
  EnabledToolCatalogEntry,
} from './types';

export interface CreateCodemodeSessionParams {
  readonly tools: readonly CodemodeToolSpec[];
  readonly host: CodemodeToolHost;
  readonly dialect?: CodemodeDialect;
  readonly runner?: CodeRunner;
  readonly kvStore?: CodemodeKeyValueStore;
  readonly hooks?: CodemodeHostHooks;
  readonly limits?: CellExecutionLimits;
  readonly maxActiveCells?: number;
}

export const createCodemodeSession = (params: CreateCodemodeSessionParams): CodemodeSession => {
  const dialect = params.dialect ?? createCodexDialect();
  const runner = params.runner ?? createQuickJsNgWasmRunner();
  const kvStore = params.kvStore ?? createMemoryKvStore();

  const exposedTools = dialect.getExposedTools(params.tools);
  const nestedTools = dialect.getNestedTools(params.tools);
  const enabledTools: EnabledToolCatalogEntry[] = nestedTools.map(t => ({
    globalName: normalizeCodeModeIdentifier(t.name),
    toolName: t.name,
    kind: t.kind ?? 'function',
    description: t.description,
    signature: renderCodeModeSignature(t),
  }));

  const cellManager = createCellManager({
    runner,
    host: params.host,
    kvStore,
    enabledTools,
    ...(params.hooks ? { hooks: params.hooks } : {}),
    ...(params.limits ? { limits: params.limits } : {}),
    ...(params.maxActiveCells !== undefined ? { maxActiveCells: params.maxActiveCells } : {}),
  });

  return {
    dialectName: dialect.name,

    getExposedTools(): readonly CodemodeExposedTool[] {
      return exposedTools;
    },

    isCodemodeTool(name: string): boolean {
      return dialect.handlesTool(name);
    },

    async handleToolCall(call: CodemodeCallRequest, signal?: AbortSignal): Promise<CodemodeCallResult> {
      if (dialect.handlesTool(call.name)) {
        return await dialect.handleToolCall(call, cellManager, signal);
      }
      throw new Error(`Tool "${call.name}" is not managed by codemode dialect "${dialect.name}"`);
    },

    listActiveCells(): readonly ActiveCellSummary[] {
      return cellManager.listActiveCells();
    },

    async terminateAllCells(): Promise<void> {
      await cellManager.terminateAllCells();
    },

    async clearStore(): Promise<void> {
      await cellManager.clearStore();
    },

    async dispose(): Promise<void> {
      await cellManager.shutdown();
    },
  };
};
