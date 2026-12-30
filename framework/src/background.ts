import type { Awaitable } from './contracts.js';

export type BackgroundSchedule =
  | { readonly delayMs: number }
  | {
      readonly intervalMs: number;
      readonly initialDelayMs?: number;
      /** 'delay' waits after completion. 'rate' skips missed slots on the original grid. */
      readonly cadence?: 'delay' | 'rate';
    }
  | {
      /** Next absolute Unix millisecond strictly after this bound. Return undefined to finish. */
      readonly nextAt: (after: number) => number | undefined;
    };

export interface BackgroundTaskContext {
  readonly signal: AbortSignal;
  /** Original slot, preserved across retries. */
  readonly scheduledAt: number;
  /** First attempt is 1. */
  readonly attempt: number;
}

export interface BackgroundTaskOptions {
  readonly schedule: BackgroundSchedule;
  readonly run: (context: BackgroundTaskContext) => Awaitable<unknown>;
  /** Explicitly opt in only when the operation can safely be repeated. */
  readonly retry?: {
    readonly delaysMs: readonly number[];
    readonly shouldRetry: (error: unknown, context: BackgroundTaskContext) => boolean;
  };
}

export interface BackgroundTaskSnapshot {
  readonly name: string;
  readonly state:
    | 'pending'
    | 'scheduled'
    | 'running'
    | 'retrying'
    | 'draining'
    | 'stopped'
    | 'completed'
    | 'failed';
  readonly runs: number;
  readonly failures: number;
  readonly retries: number;
  readonly lastStartedAt?: number;
  readonly lastFinishedAt?: number;
  readonly lastDurationMs?: number;
  readonly lastOutcome?: 'success' | 'error' | 'cancelled';
  readonly runningMs?: number;
  readonly nextRunAt?: number;
}

export interface BackgroundTasksSnapshot {
  readonly running: number;
  readonly draining: number;
  readonly tasks: readonly BackgroundTaskSnapshot[];
}

export interface BackgroundTask {
  /** Stop future runs, signal cancellation, then wait for any current operation to settle. */
  stop(): Promise<void>;
  snapshot(): BackgroundTaskSnapshot;
}

/** Per-application, in-memory jobs. Use static diagnostic names, never user or group identifiers. */
export abstract class BackgroundTasks {
  abstract schedule(name: string, options: BackgroundTaskOptions): BackgroundTask;
  abstract snapshot(): BackgroundTasksSnapshot;
}
