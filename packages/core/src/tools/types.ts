import type { InputPart } from '@cahciua/llm';

export interface ToolResult {
  content: string | InputPart[];
  requiresFollowUp: boolean;
}

export type ToolExecutionMode = 'parallel' | 'ordered' | 'barrier';

export interface CahciuaTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  validate: (input: unknown) => { valid: true; value: unknown } | { valid: false; errors: string[] };
  execute: (input: unknown) => Promise<ToolResult> | ToolResult;
  /**
   * Optional execution ordering relative to sibling calls in the same step
   * (defaults to `'parallel'`):
   * - `'ordered'`: serialized with other ordered/barrier calls in call order.
   * - `'barrier'`: also waits for earlier parallel calls in the step to finish.
   */
  resolveExecutionMode?: (input: unknown) => ToolExecutionMode;
  /**
   * Replaces the thrown error text in the result the model sees. Use it when the
   * raw failure can carry material the model must not repeat — moderation
   * failures, for instance, are reported without the account's identities.
   * The error is still logged in full.
   */
  failureMessage?: string;
}
