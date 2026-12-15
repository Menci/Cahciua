import type { TaskCompletedPayload } from './events';

export type BackgroundTaskCompletion = Omit<TaskCompletedPayload, 'type'>;

interface BackgroundTaskSummaryBase {
  readonly id: number;
  readonly toolName: string;
  readonly preview: string;
  readonly intention?: string;
  readonly startedAtMs: number;
  readonly timeoutMs?: number;
  readonly lines: number;
  readonly bytes: number;
}

export interface RunningBackgroundTaskSummary extends BackgroundTaskSummaryBase {
  readonly status: 'running';
}

export interface FinishedBackgroundTaskSummary extends BackgroundTaskSummaryBase {
  readonly status: 'completed' | 'failed' | 'killed' | 'timed_out';
  readonly finishedAtMs: number;
  /** SQLite `tool_outputs.id` whenever the completed output exceeded the completion excerpt. */
  readonly outputId?: number;
}

export type BackgroundTaskSummary =
  | RunningBackgroundTaskSummary
  | FinishedBackgroundTaskSummary;
