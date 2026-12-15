import type {
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  PromptEnvelope,
  TokenUsage,
  UpdateAgentSessionPatch,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { RetryPolicy } from './retry';
import type { SessionLedger } from './session-ledger';
import type { ToolExecutor } from './tool-executor';
import type { ExecutedToolCall } from './tool-types';
import type { AgentHistory, AgentPhase, ContextSource } from './types';

/** Shared per-turn runtime surface passed from `agent.ts` to host-step and remote-turn executors. */
export interface TurnRuntime {
  readonly role: AgentSessionRole;
  readonly systemPrompt: string;
  readonly retry?: RetryPolicy;
  readonly ledger: SessionLedger;
  readonly sessionStore: AgentSessionStore;
  readonly toolExecutor: ToolExecutor;
  readonly history: AgentHistory;
  readonly context: ContextSource;
  readonly log: Logger;
  readonly signal?: AbortSignal;
  readonly getEventVersion: () => number;
  readonly registerRemoteSteerTrigger: (trigger: () => void) => () => void;
  readonly setPhase: (next: AgentPhase) => void;
  readonly recordToolStart: (callId: string, name: string) => void;
  readonly recordToolEnd: (executed: ExecutedToolCall) => void;
  readonly addUsage: (usage: TokenUsage) => void;
  readonly consumeCompletionReminder: () => string | null;
  readonly resetSession: () => Promise<void>;
  readonly clearAndAdvanceCursor: (fedCursor: number) => Promise<void>;
  readonly commitIdleAndCursor: (rowId: number, patch: UpdateAgentSessionPatch, fedCursor: number) => void;
}

export interface TurnAttemptInput {
  readonly row: AgentSessionRecord;
  readonly initialPrompt: PromptEnvelope;
  readonly initialNextCursor: number;
  readonly initialNextImages: number;
  readonly seenEventVersion: number;
}

export type TurnAttemptOutcome =
  | { readonly status: 'completed'; readonly lastFedCursor: number; readonly terminated: boolean }
  | { readonly status: 'aborted' }
  | { readonly status: 'reseed'; readonly sessionNotFound?: true };
