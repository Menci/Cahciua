import type { ToolSchema } from '@cahciua/llm';
import { toJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';

import type { CahciuaTool, ToolExecutionMode, ToolResult } from './types';

const formatIssue = (issue: v.BaseIssue<unknown>): string => {
  const path = v.getDotPath(issue);
  return path ? `${path}: ${issue.message}` : issue.message;
};

export const createTool = <TSchema extends v.GenericSchema>(def: {
  name: string;
  description: string;
  schema: TSchema;
  execute: (input: v.InferOutput<TSchema>) => Promise<ToolResult> | ToolResult;
  executionMode?: ToolExecutionMode | ((input: v.InferOutput<TSchema>) => ToolExecutionMode);
  failureMessage?: string;
}): CahciuaTool => {
  const parameters: Record<string, unknown> = { ...toJsonSchema(def.schema) };
  delete parameters.$schema;

  const { executionMode } = def;
  const resolveExecutionMode = executionMode === undefined
    ? undefined
    : typeof executionMode === 'string'
      ? () => executionMode
      : (input: unknown): ToolExecutionMode => {
          const parsed = v.safeParse(def.schema, input);
          return parsed.success ? executionMode(parsed.output) : 'ordered';
        };

  return {
    name: def.name,
    description: def.description,
    parameters,
    validate: (input: unknown) => {
      const result = v.safeParse(def.schema, input);
      if (result.success) return { valid: true, value: result.output };
      return { valid: false, errors: result.issues.map(formatIssue) };
    },
    execute: (input: unknown) => def.execute(input as v.InferOutput<TSchema>),
    ...(resolveExecutionMode ? { resolveExecutionMode } : {}),
    ...(def.failureMessage ? { failureMessage: def.failureMessage } : {}),
  };
};

export const toToolSchema = (tool: CahciuaTool): ToolSchema => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
});
