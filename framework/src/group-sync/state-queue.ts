import type {
  Awaitable,
  BotManager,
  GroupBotState,
  GroupTarget,
  Logger,
  QQClient,
} from '../contracts.js';
import { systemClock as clock, type Timer } from '../core/clock.js';
import { FrameworkError } from '../core/errors.js';
import { assertGroupTarget } from '../core/group-members.js';
import { bounded } from '../core/utils.js';
import { classifyQQError } from '../qq/error-classification.js';
import type { GroupSyncStore } from './store.js';

export type GroupSyncOutcome = 'synced' | 'removed' | 'rate-limited' | 'skipped' | 'failed';

export interface GroupStateRead {
  readonly state: GroupBotState;
  /** Time of request start, not receipt. */
  readonly checkedAt: Date;
}

export interface GroupSyncSchedule {
  /** Bypass a successful recent check, never bypass account backoff. */
  readonly force?: boolean;
  /** Only a request started strictly after this wall-clock millisecond can satisfy the check. */
  readonly after?: number;
  /** Recheck a periodic candidate immediately before sending. Interactive callers take precedence. */
  readonly beforeQuery?: () => Awaitable<boolean>;
}

export interface GroupStateTiming {
  readonly minIntervalMs: number;
  readonly cooldownMs: number;
  readonly rateLimitBackoffMs: number;
}

const MAX_QUEUE = 500;
const MAX_RECENT = 10_000;
const INTERACTIVE_SPACING = 50;
const REQUEST_TIMEOUT = 2500;

interface QueryResult {
  outcome: GroupSyncOutcome;
  read?: GroupStateRead;
  cancelled?: boolean;
}

class Query {
  waiters = 0;
  writers = 0;
  background = false;
  finished = false;
  after = 0;
  startedAt?: number;
  beforeQuery: GroupSyncSchedule['beforeQuery'];
  readonly controller = new AbortController();
  readonly result = Promise.withResolvers<QueryResult>();

  constructor(readonly target: GroupTarget) {}

  get persist() {
    return this.background || this.writers > 0;
  }

  cancel() {
    this.controller.abort();
    this.result.resolve({ outcome: 'skipped', cancelled: true });
  }
}

class Lane {
  readonly queue = new Map<string, Query>();
  readonly recent = new Map<string, number>();
  lastStart = -Infinity;
  lastBackground = -Infinity;
  lastInteractive = false;
  pausedUntil = 0;
  timer: Timer | undefined;
  active: Query | undefined;
  running: Promise<void> | undefined;

  remember(groupId: string) {
    this.recent.delete(groupId);
    if (this.recent.size >= MAX_RECENT) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(groupId, clock.monotonic());
  }

  find(groupId: string, after: number) {
    const waiting = this.queue.get(groupId);
    if (waiting) return waiting;
    const job = this.active;
    if (
      job?.target.groupId === groupId &&
      !job.finished &&
      !job.controller.signal.aborted &&
      (job.startedAt === undefined || job.startedAt > after)
    )
      return job;
  }
}

export function availableClient(
  bots: Pick<BotManager, 'get'>,
  appId: string,
): QQClient | undefined {
  try {
    const bot = bots.get(appId);
    if (bot.status === 'running' || bot.status === 'reconnecting') return bot.client;
  } catch {
    // A previously configured account may have been removed.
  }
}

/** One bot_state request per account at a time, independently of group-info traffic. */
export class StateQueue {
  private readonly lanes = new Map<string, Lane>();
  private stopped = false;

  constructor(
    private readonly bots: Pick<BotManager, 'get'>,
    private readonly timing: GroupStateTiming,
    private readonly write: GroupSyncStore['write'],
    private readonly logger?: Pick<Logger, 'warn'>,
  ) {}

  private lane(target: GroupTarget) {
    assertGroupTarget(target);
    if (this.stopped) return;
    let lane = this.lanes.get(target.appId);
    if (!lane && availableClient(this.bots, target.appId)) {
      lane = new Lane();
      this.lanes.set(target.appId, lane);
    }
    return lane;
  }

  async query(
    target: GroupTarget,
    persist: boolean,
    signal?: AbortSignal,
    after = 0,
  ): Promise<QueryResult> {
    const lane = this.lane(target);
    if (!lane || signal?.aborted) return { outcome: 'skipped' };
    const { groupId } = target;
    let job = lane.find(groupId, after);
    if (lane.pausedUntil > clock.monotonic() && (!job || lane.active !== job))
      return { outcome: 'rate-limited' };
    if (!job) {
      if (lane.queue.size >= MAX_QUEUE) return { outcome: 'skipped' };
      job = new Query(target);
      lane.queue.set(groupId, job);
    }
    job.after = Math.max(job.after, after);
    job.waiters++;
    if (persist) job.writers++;
    const deadline = clock.monotonic() + REQUEST_TIMEOUT;
    this.pump(lane);
    try {
      return await bounded(job.result.promise, deadline, signal);
    } catch {
      return { outcome: 'skipped' };
    } finally {
      job.waiters--;
      if (persist) job.writers--;
      if (!job.waiters && !job.background) {
        if (lane.queue.get(groupId) === job) {
          lane.queue.delete(groupId);
          job.cancel();
        } else if (lane.active === job) job.cancel();
        this.pump(lane);
      }
    }
  }

  schedule(target: GroupTarget, options: GroupSyncSchedule = {}): boolean {
    const lane = this.lane(target);
    if (!lane) return false;
    const { groupId } = target;
    const { after = 0, beforeQuery } = options;
    if (!Number.isSafeInteger(after) || after < 0)
      throw new FrameworkError('HANDLER_CONTRACT', 'Invalid group recheck time');
    const existing = lane.find(groupId, after);
    if (existing) {
      if (beforeQuery && !existing.background) {
        // A periodic check cannot retroactively authorize a write on an already issued read.
        if (existing.startedAt !== undefined) return false;
        existing.beforeQuery = beforeQuery;
      }
      existing.background = true;
      existing.after = Math.max(existing.after, after);
      if (!beforeQuery) existing.beforeQuery = undefined;
      return false;
    }
    const last = lane.recent.get(groupId);
    if (!options.force && last !== undefined && clock.monotonic() - last < this.timing.cooldownMs)
      return false;
    if (lane.queue.size >= MAX_QUEUE) return false;
    const job = new Query(target);
    job.background = true;
    job.after = after;
    job.beforeQuery = beforeQuery;
    lane.queue.set(groupId, job);
    this.pump(lane);
    return true;
  }

  invalidate({ appId, groupId }: GroupTarget) {
    const lane = this.lanes.get(appId);
    if (!lane) return;
    lane.recent.delete(groupId);
    lane.queue.get(groupId)?.cancel();
    lane.queue.delete(groupId);
    if (lane.active?.target.groupId === groupId) lane.active.cancel();
    this.pump(lane);
  }

  async drain() {
    while (!this.stopped) {
      const jobs = [...this.lanes.values()]
        .flatMap((lane) => [
          lane.running,
          ...Array.from(lane.queue.values(), (job) => job.result.promise),
        ])
        .filter((job) => job !== undefined);
      if (!jobs.length) return;
      await Promise.all(jobs);
    }
  }

  async stop() {
    this.stopped = true;
    const pending = [];
    for (const lane of this.lanes.values()) {
      lane.timer?.cancel();
      for (const job of lane.queue.values()) job.cancel();
      lane.queue.clear();
      lane.active?.cancel();
      if (lane.running) pending.push(lane.running);
    }
    await Promise.all(pending);
    this.lanes.clear();
  }

  private pump(lane: Lane) {
    if (this.stopped || lane.active) return;
    lane.timer?.cancel();
    lane.timer = undefined;
    if (!lane.queue.size) return;
    const now = clock.monotonic();
    const wall = clock.wallTime();
    const spacing = Math.min(this.timing.minIntervalMs, INTERACTIVE_SPACING);
    const ready = Math.max(lane.pausedUntil, lane.lastStart + spacing);
    const backgroundReady = Math.max(ready, lane.lastBackground + this.timing.minIntervalMs);
    let next = Infinity;
    let interactive: Query | undefined;
    let background: Query | undefined;
    for (const job of lane.queue.values()) {
      const delay = Math.max((job.waiters ? ready : backgroundReady) - now, job.after + 1 - wall);
      if (delay > 0) next = Math.min(next, delay);
      else if (job.waiters) interactive ??= job;
      else background ??= job;
      if (interactive && background) break;
    }
    // A due background job gives way to at most one interactive request.
    const job = background && (!interactive || lane.lastInteractive) ? background : interactive;
    if (!job) {
      lane.timer = clock.timeout(() => this.pump(lane), Math.min(2147483647, Math.ceil(next)));
      return;
    }
    lane.queue.delete(job.target.groupId);
    lane.active = job;
    job.finished = false;
    lane.running = this.run(lane, job)
      .catch((): QueryResult => {
        this.logger?.warn('Group state storage or eligibility check failed');
        return { outcome: 'failed' };
      })
      .then((result) => {
        lane.active = undefined;
        lane.running = undefined;
        if (result) job.result.resolve(result);
        this.pump(lane);
      });
  }

  private async run(lane: Lane, job: Query): Promise<QueryResult | undefined> {
    const {
      target,
      controller: { signal },
    } = job;
    try {
      const { beforeQuery } = job;
      if (beforeQuery) {
        // Only a caller requesting persistence may override an ineligible periodic check.
        const due = !job.writers && (await beforeQuery());
        if (!due && job.beforeQuery) {
          job.background = false;
          if (!job.waiters) return { outcome: 'skipped' };
        }
      }
      if (signal.aborted) return { outcome: 'skipped' };
      // A new conflict can arrive while the application checks eligibility.
      if (clock.wallTime() <= job.after) {
        lane.queue.set(target.groupId, job);
        return;
      }
      const client = availableClient(this.bots, target.appId);
      if (!client) return { outcome: 'skipped' };
      const started = clock.wallTime();
      job.startedAt = started;
      lane.lastStart = clock.monotonic();
      lane.lastInteractive = job.waiters > 0;
      if (!job.waiters) lane.lastBackground = lane.lastStart;
      let state: GroupBotState;
      try {
        state = await bounded(
          client.getGroupBotState(target.groupId, { signal, timeoutMs: REQUEST_TIMEOUT }),
          lane.lastStart + REQUEST_TIMEOUT,
          signal,
        );
      } catch (error) {
        if (signal.aborted) return { outcome: 'skipped' };
        const { kind } = classifyQQError(error);
        if (kind === 'rate-limited') {
          lane.pausedUntil = clock.monotonic() + this.timing.rateLimitBackoffMs;
          this.logger?.warn('QQ rate limited the group state query');
        }
        if (job.persist && kind === 'removed') {
          await this.write(target, { removedAt: started });
          if (!signal.aborted) lane.remember(target.groupId);
          return { outcome: 'removed' };
        }
        if (job.persist) await this.write(target, { failedAt: started });
        if (kind !== 'rate-limited') this.logger?.warn('Group state query failed');
        return { outcome: kind === 'rate-limited' ? 'rate-limited' : 'failed' };
      }
      if (signal.aborted) return { outcome: 'skipped' };
      const checkedAt = new Date(started);
      if (job.persist) {
        await this.write(target, { snapshot: state, checkedAt });
        if (!signal.aborted) lane.remember(target.groupId);
      }
      return { outcome: 'synced', read: { state, checkedAt } };
    } finally {
      // Close admission before resolving the async function, not in a later Promise callback.
      job.finished = true;
    }
  }
}
