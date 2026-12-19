/** Live summary of a running background code cell shown in status views and volatile prompt tails. */
export interface RunningCodeCellSummary {
  readonly cellId: string;
  readonly startedAtMs: number;
  readonly preview: string;
  readonly activeTools: readonly string[];
}
