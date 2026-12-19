import type {
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  HostToolNotification,
  PromptEnvelope,
  RetryPolicy,
  TokenUsage,
  ToolCall,
  UpdateAgentSessionPatch,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { SessionLedger } from './session-ledger';
import type { ToolExecutor } from './tool-executor';
import type { ExecutedToolCall } from './tool-types';
import type { AgentHistory, AgentPhase } from './types';

export interface ModelStepRecordInput {
  readonly requestedAtMs: number;
  readonly completedAtMs: number;
  readonly fedUpToCursor: number;
  readonly text: string;
  readonly reasoning?: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage?: TokenUsage;
}

export type SteerDeltaResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'reseed' }
  | { readonly kind: 'steered'; readonly prompt: PromptEnvelope; readonly cursor: number; readonly addedImages: number };

/** Shared per-turn runtime surface passed from `agent.ts` to host-step and remote-turn executors. */
export interface TurnRuntime {
  readonly role: AgentSessionRole;
  readonly systemPrompt: string;
  readonly retry?: RetryPolicy;
  readonly ledger: SessionLedger;
  readonly sessionStore: AgentSessionStore;
  readonly toolExecutor: ToolExecutor;
  readonly history: AgentHistory;
  readonly log: Logger;
  readonly signal?: AbortSignal;
  readonly getEventVersion: () => number;
  readonly hasPendingToolNotifications: () => boolean;
  readonly drainToolNotifications: () => HostToolNotification[];
  readonly requeueToolNotifications: (notifications: readonly HostToolNotification[]) => void;
  readonly registerRemoteSteerTrigger: (trigger: () => void) => () => void;
  readonly setPhase: (next: AgentPhase) => void;
  readonly recordToolStart: (callId: string, name: string) => void;
  readonly recordToolCompletion: (
    rowId: number,
    pendingTools: Map<string, ToolCall>,
    executed: ExecutedToolCall,
    counts: { readonly activeImageCount: number; readonly stepCount: number },
  ) => void;
  readonly recordModelStep: (step: ModelStepRecordInput) => void;
  readonly appendAssistantText: (text: string) => void;
  readonly prepareSteerDelta: (params: {
    readonly currentFedCursor: number;
    readonly currentImages: number;
    readonly signal?: AbortSignal;
  }) => Promise<SteerDeltaResult>;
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
