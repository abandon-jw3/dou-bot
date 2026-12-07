import type {
  ActiveBotQueueSnapshot,
  ActiveOutboundOptions,
  ActiveOutboundSnapshot,
  BroadcastDelivery,
  OutboundPriority,
  PassiveReuseMode,
  SendResult,
} from '../contracts.js';
import type { Clock, Timer } from './clock.js';
import { systemClock } from './clock.js';
import { integer, keys } from './config-validation.js';
import { errorOf, FrameworkError, QQApiError } from './errors.js';
import { isPassiveReplyRejection } from './passive-window.js';
import type { PassiveClaim } from './passive-window.js';
import { bounded } from './utils.js';

export interface ActiveOutboundSettings {
  readonly maxPerMinute: number;
  readonly minIntervalMs: number;
  readonly maxQueuePerBot: number;
  readonly maxRateLimitRetries: number;
  readonly rateLimitBackoffMs: number;
}

export interface ActiveDispatchResult {
  readonly result: SendResult;
  readonly delivery: BroadcastDelivery;
}

export interface ActiveJobSpec {
  readonly appId: string;
  readonly groupId?: string;
  readonly bytes: number;
  readonly priority: OutboundPriority;
  readonly passiveMode: PassiveReuseMode;
  readonly ttlMs?: number;
  readonly signal?: AbortSignal;
  readonly sendPassive: (claim: PassiveClaim, signal: AbortSignal) => Promise<SendResult>;
  readonly sendActive: (signal: AbortSignal) => Promise<SendResult>;
}

const PRIORITIES: readonly OutboundPriority[] = ['high', 'normal', 'low'];
const PRIORITY_RANK: Readonly<Record<OutboundPriority, number>> = {
  high: 0,
  normal: 1,
  low: 2,
};
const MINUTE_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;
const RATE_LIMIT_CODES = new Set<number | string>([
  40054,
  '40054',
  22009,
  '22009',
  40034100,
  '40034100',
]);

export function activeOutboundSettings(input: ActiveOutboundOptions = {}): ActiveOutboundSettings {
  keys(
    input,
    [
      'maxPerMinute',
      'minIntervalMs',
      'maxQueuePerBot',
      'maxRateLimitRetries',
      'rateLimitBackoffMs',
    ],
    'outbound.active',
  );
  const maxPerMinute = integer(input.maxPerMinute, 55, 'outbound.active.maxPerMinute', 0, 600);
  const defaultMinInterval = maxPerMinute > 0 ? Math.ceil(MINUTE_MS / maxPerMinute) : 0;
  const minIntervalMs = integer(
    input.minIntervalMs,
    defaultMinInterval,
    'outbound.active.minIntervalMs',
    0,
    MINUTE_MS,
  );
  return Object.freeze({
    maxPerMinute,
    minIntervalMs,
    maxQueuePerBot: integer(input.maxQueuePerBot, 5000, 'outbound.active.maxQueuePerBot', 1),
    maxRateLimitRetries: integer(
      input.maxRateLimitRetries,
      1,
      'outbound.active.maxRateLimitRetries',
      0,
      5,
    ),
    rateLimitBackoffMs: integer(
      input.rateLimitBackoffMs,
      5000,
      'outbound.active.rateLimitBackoffMs',
      100,
      MAX_BACKOFF_MS,
    ),
  });
}

export function isRateLimitError(error: unknown): boolean {
  if (!(error instanceof QQApiError)) return false;
  return (
    error.httpStatus === 429 || (error.qqCode !== undefined && RATE_LIMIT_CODES.has(error.qqCode))
  );
}

interface PriorityQueue {
  first: ActiveJob | undefined;
  last: ActiveJob | undefined;
  size: number;
}

interface ActiveJob {
  readonly appId: string;
  readonly groupId: string | undefined;
  readonly bytes: number;
  readonly priority: OutboundPriority;
  readonly passiveMode: PassiveReuseMode;
  readonly expiresAt: number;
  readonly signal: AbortSignal | undefined;
  readonly sendPassive: (claim: PassiveClaim, signal: AbortSignal) => Promise<SendResult>;
  readonly sendActive: (signal: AbortSignal) => Promise<SendResult>;
  readonly controller: AbortController;
  readonly resolve: (value: ActiveDispatchResult) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
  rateLimitRetries: number;
  passiveFallbacks: number;
  queued: boolean;
  waitOnly: boolean;
  inFlight: boolean;
  settled: boolean;
  previous: ActiveJob | undefined;
  next: ActiveJob | undefined;
}

function emptyQueue(): PriorityQueue {
  return { first: undefined, last: undefined, size: 0 };
}

interface BotLane {
  readonly appId: string;
  readonly queues: Record<OutboundPriority, PriorityQueue>;
  readonly waitOnlyJobs: Set<ActiveJob>;
  readonly pendingByGroup: Map<string, Set<ActiveJob>>;
  readonly inFlightJobs: Set<ActiveJob>;
  readonly sentStarts: number[];
  activeRunning: boolean;
  stopping: boolean;
  lastStartAt: number;
  pausedUntil: number;
  consecutiveRateLimits: number;
  paceTimer: Timer | undefined;
  expiryTimer: Timer | undefined;
  expiryScheduledAt: number;
}

/**
 * Per-bot active message rate limiter (60/min QQ cap) + 3-tier priority scheduler
 * with event-driven late passive promotion and isolated per-bot 429 backoff.
 */
export class ActiveOutboundScheduler {
  private readonly lanes = new Map<string, BotLane>();
  private readonly idleWaiters = new Set<() => void>();
  private retainedBytes = 0;
  private draining = false;
  private closed = false;
  private readonly counters = {
    sentActive: 0,
    sentPassiveReused: 0,
    passivePromotions: 0,
    passiveFallbacks: 0,
    rateLimited: 0,
    expired: 0,
  };

  constructor(
    readonly settings: ActiveOutboundSettings,
    private readonly maxBytes: number,
    private readonly fallbackToActive: boolean,
    private readonly claimPassive: (appId: string, groupId: string) => PassiveClaim | undefined,
    private readonly clock: Clock = systemClock,
  ) {}

  get enabled(): boolean {
    return this.settings.maxPerMinute > 0;
  }

  private lane(appId: string): BotLane {
    let existing = this.lanes.get(appId);
    if (!existing) {
      existing = {
        appId,
        queues: { high: emptyQueue(), normal: emptyQueue(), low: emptyQueue() },
        waitOnlyJobs: new Set(),
        pendingByGroup: new Map(),
        inFlightJobs: new Set(),
        sentStarts: [],
        activeRunning: false,
        stopping: false,
        lastStartAt: -Infinity,
        pausedUntil: 0,
        consecutiveRateLimits: 0,
        paceTimer: undefined,
        expiryTimer: undefined,
        expiryScheduledAt: Infinity,
      };
      this.lanes.set(appId, existing);
    }
    return existing;
  }

  private lanePendingCount(lane: BotLane): number {
    return lane.queues.high.size + lane.queues.normal.size + lane.queues.low.size;
  }

  private createJob(spec: ActiveJobSpec): {
    job: ActiveJob;
    promise: Promise<ActiveDispatchResult>;
  } {
    let resolve!: (value: ActiveDispatchResult) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<ActiveDispatchResult>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const controller = new AbortController();
    const expiresAt = spec.ttlMs === undefined ? Infinity : this.clock.monotonic() + spec.ttlMs;
    const job: ActiveJob = {
      appId: spec.appId,
      groupId: spec.groupId,
      bytes: spec.bytes,
      priority: spec.priority,
      passiveMode: spec.passiveMode,
      expiresAt,
      signal: spec.signal,
      sendPassive: spec.sendPassive,
      sendActive: spec.sendActive,
      controller,
      resolve,
      reject,
      onAbort: () => {
        controller.abort(spec.signal?.reason);
        if (!job.inFlight) this.cancelQueuedJob(job, errorOf(spec.signal?.reason));
      },
      rateLimitRetries: 0,
      passiveFallbacks: 0,
      queued: false,
      waitOnly: false,
      inFlight: false,
      settled: false,
      previous: undefined,
      next: undefined,
    };
    spec.signal?.addEventListener('abort', job.onAbort, { once: true });
    promise.catch(() => {});
    return { job, promise };
  }

  enqueue(spec: ActiveJobSpec): Promise<ActiveDispatchResult> {
    if (this.closed) {
      return Promise.reject(
        new FrameworkError('INVALID_STATE', 'Application is not accepting sends'),
      );
    }
    if (spec.signal?.aborted) {
      return Promise.reject(errorOf(spec.signal.reason));
    }

    const { job, promise } = this.createJob(spec);
    const now = this.clock.monotonic();

    // 1. Immediate passive fast-path before touching the active rate-limited lane.
    if (job.passiveMode !== 'never' && job.groupId !== undefined) {
      const claim = this.claimPassive(job.appId, job.groupId);
      if (claim) {
        this.runPassive(this.lane(job.appId), job, claim);
        return promise;
      }
    }

    // 2. Passive-only mode: either expire immediately (no TTL) or park in wait-only group index.
    if (job.passiveMode === 'only') {
      if (!Number.isFinite(job.expiresAt) || now >= job.expiresAt) {
        this.counters.expired++;
        this.settleJob(
          job,
          false,
          new FrameworkError('BROADCAST_EXPIRED', 'No active passive reply window available'),
        );
        return promise;
      }
      const lane = this.lane(job.appId);
      const totalQueued = this.lanePendingCount(lane) + lane.waitOnlyJobs.size;
      if (totalQueued >= this.settings.maxQueuePerBot) {
        this.settleJob(
          job,
          false,
          new FrameworkError('QUEUE_FULL', 'Bot active outbound queue is full'),
        );
        return promise;
      }
      if (this.retainedBytes + job.bytes > this.maxBytes) {
        this.settleJob(
          job,
          false,
          new FrameworkError('RESOURCE_LIMIT', 'Outbound byte budget exceeded'),
        );
        return promise;
      }
      this.retainedBytes += job.bytes;
      job.waitOnly = true;
      lane.waitOnlyJobs.add(job);
      this.indexGroupJob(lane, job);
      this.scheduleExpiryAt(lane, job.expiresAt);
      return promise;
    }

    // 3. When active pacing is disabled (maxPerMinute === 0), run immediately via Fast Plane.
    if (!this.enabled) {
      this.runUnpacedActive(this.lane(job.appId), job);
      return promise;
    }

    // 4. Enqueue into per-bot paced priority lane.
    this.enqueueActive(this.lane(job.appId), job, false);
    return promise;
  }

  /** Called synchronously when PassiveWindowStore caches a fresh group message for (appId, groupId). */
  promoteGroup(appId: string, groupId: string): void {
    if (this.closed) return;
    const lane = this.lanes.get(appId);
    const bucket = lane?.pendingByGroup.get(groupId);
    if (!lane || !bucket || !bucket.size) return;

    const now = this.clock.monotonic();
    const candidates = [...bucket].sort(
      (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority],
    );
    for (const job of candidates) {
      if (job.settled || job.inFlight) continue;
      if (now >= job.expiresAt) {
        this.expireQueuedJob(lane, job);
        continue;
      }
      const claim = this.claimPassive(appId, groupId);
      if (!claim) break;
      this.unlinkQueuedJob(lane, job);
      this.counters.passivePromotions++;
      this.runPassive(lane, job, claim);
    }
    this.refreshLaneTimers(lane);
  }

  private enqueueActive(lane: BotLane, job: ActiveJob, toFront: boolean): void {
    if (job.settled) return;
    if (this.closed) {
      this.settleJob(job, false, new FrameworkError('INVALID_STATE', 'Application is stopping'));
      return;
    }
    if (job.signal?.aborted) {
      this.settleJob(job, false, errorOf(job.signal.reason));
      return;
    }
    const now = this.clock.monotonic();
    if (now >= job.expiresAt) {
      this.counters.expired++;
      this.settleJob(
        job,
        false,
        new FrameworkError('BROADCAST_EXPIRED', 'Outbound message TTL expired'),
      );
      return;
    }
    const totalQueued = this.lanePendingCount(lane) + lane.waitOnlyJobs.size;
    if (!toFront && totalQueued >= this.settings.maxQueuePerBot) {
      this.settleJob(
        job,
        false,
        new FrameworkError('QUEUE_FULL', 'Bot active outbound queue is full'),
      );
      return;
    }
    if (this.retainedBytes + job.bytes > this.maxBytes) {
      this.settleJob(
        job,
        false,
        new FrameworkError('RESOURCE_LIMIT', 'Outbound byte budget exceeded'),
      );
      return;
    }
    this.retainedBytes += job.bytes;
    this.pushQueue(lane.queues[job.priority], job, toFront);
    job.queued = true;
    if (job.passiveMode === 'prefer' && job.passiveFallbacks === 0 && job.groupId !== undefined) {
      this.indexGroupJob(lane, job);
    }
    this.scheduleExpiryAt(lane, job.expiresAt);
    this.scheduleLane(lane);
  }

  private pushQueue(queue: PriorityQueue, job: ActiveJob, toFront: boolean): void {
    if (toFront) {
      job.previous = undefined;
      job.next = queue.first;
      if (queue.first) queue.first.previous = job;
      else queue.last = job;
      queue.first = job;
    } else {
      job.next = undefined;
      job.previous = queue.last;
      if (queue.last) queue.last.next = job;
      else queue.first = job;
      queue.last = job;
    }
    queue.size++;
  }

  private unlinkFromPriorityQueue(queue: PriorityQueue, job: ActiveJob): void {
    if (job.previous) job.previous.next = job.next;
    else queue.first = job.next;
    if (job.next) job.next.previous = job.previous;
    else queue.last = job.previous;
    job.previous = undefined;
    job.next = undefined;
    queue.size--;
  }

  private indexGroupJob(lane: BotLane, job: ActiveJob): void {
    if (job.groupId === undefined) return;
    let set = lane.pendingByGroup.get(job.groupId);
    if (!set) {
      set = new Set();
      lane.pendingByGroup.set(job.groupId, set);
    }
    set.add(job);
  }

  private unindexGroupJob(lane: BotLane, job: ActiveJob): void {
    if (job.groupId === undefined) return;
    const set = lane.pendingByGroup.get(job.groupId);
    if (!set) return;
    set.delete(job);
    if (!set.size) lane.pendingByGroup.delete(job.groupId);
  }

  private unlinkQueuedJob(lane: BotLane, job: ActiveJob): void {
    if (job.queued) {
      this.unlinkFromPriorityQueue(lane.queues[job.priority], job);
      job.queued = false;
      this.retainedBytes -= job.bytes;
    } else if (job.waitOnly) {
      lane.waitOnlyJobs.delete(job);
      job.waitOnly = false;
      this.retainedBytes -= job.bytes;
    }
    this.unindexGroupJob(lane, job);
  }

  private popNextJob(lane: BotLane): ActiveJob | undefined {
    const now = this.clock.monotonic();
    for (const priority of PRIORITIES) {
      const queue = lane.queues[priority];
      while (queue.first) {
        const job = queue.first;
        this.unlinkQueuedJob(lane, job);
        if (job.settled) continue;
        if (now >= job.expiresAt) {
          this.counters.expired++;
          this.settleJob(
            job,
            false,
            new FrameworkError('BROADCAST_EXPIRED', 'Outbound message TTL expired'),
          );
          continue;
        }
        return job;
      }
    }
    return undefined;
  }

  private nextReadyAt(lane: BotLane, now: number): number {
    while (lane.sentStarts.length && lane.sentStarts[0]! <= now - MINUTE_MS) {
      lane.sentStarts.shift();
    }
    let readyAt = Math.max(now, lane.pausedUntil);
    if (lane.lastStartAt > -Infinity && this.settings.minIntervalMs > 0) {
      readyAt = Math.max(readyAt, lane.lastStartAt + this.settings.minIntervalMs);
    }
    if (lane.sentStarts.length >= this.settings.maxPerMinute) {
      readyAt = Math.max(readyAt, lane.sentStarts[0]! + MINUTE_MS);
    }
    return readyAt;
  }

  private scheduleLane(lane: BotLane): void {
    if (this.closed || lane.activeRunning) return;
    if (!this.lanePendingCount(lane)) {
      lane.paceTimer?.cancel();
      lane.paceTimer = undefined;
      return;
    }
    const now = this.clock.monotonic();
    const readyAt = this.nextReadyAt(lane, now);
    if (readyAt > now) {
      lane.paceTimer?.cancel();
      lane.paceTimer = this.clock.timeout(
        () => {
          lane.paceTimer = undefined;
          this.scheduleLane(lane);
        },
        Math.max(1, readyAt - now),
      );
      return;
    }
    lane.paceTimer?.cancel();
    lane.paceTimer = undefined;

    while (!this.closed && !lane.activeRunning) {
      const job = this.popNextJob(lane);
      if (!job) {
        this.refreshLaneTimers(lane);
        return;
      }
      // Just-in-time passive window check: upgrade to passive without consuming an active token.
      if (job.passiveMode === 'prefer' && job.passiveFallbacks === 0 && job.groupId !== undefined) {
        const claim = this.claimPassive(lane.appId, job.groupId);
        if (claim) {
          this.counters.passivePromotions++;
          this.runPassive(lane, job, claim);
          continue;
        }
      }
      this.runPacedActive(lane, job);
      return;
    }
  }

  private runPassive(lane: BotLane, job: ActiveJob, claim: PassiveClaim): void {
    job.inFlight = true;
    lane.inFlightJobs.add(job);
    let pending: Promise<SendResult>;
    try {
      job.controller.signal.throwIfAborted();
      pending = Promise.resolve(job.sendPassive(claim, job.controller.signal));
    } catch (error) {
      pending = Promise.reject(errorOf(error));
    }
    pending.then(
      (result) => {
        lane.inFlightJobs.delete(job);
        job.inFlight = false;
        this.counters.sentPassiveReused++;
        this.settleJob(job, true, { result, delivery: 'passive' });
        this.notifyIdle();
      },
      (error: unknown) => {
        lane.inFlightJobs.delete(job);
        job.inFlight = false;
        if (isPassiveReplyRejection(error)) {
          claim.invalidate();
          this.counters.passiveFallbacks++;
          job.passiveFallbacks++;
          if (
            job.passiveMode === 'prefer' &&
            this.fallbackToActive &&
            job.passiveFallbacks === 1 &&
            !this.draining &&
            !lane.stopping &&
            !this.closed &&
            !job.signal?.aborted &&
            this.clock.monotonic() < job.expiresAt
          ) {
            if (!this.enabled) {
              this.runUnpacedActive(lane, job);
            } else {
              this.enqueueActive(lane, job, false);
            }
            this.notifyIdle();
            return;
          }
        }
        this.settleJob(job, false, error);
        this.notifyIdle();
      },
    );
  }

  private runUnpacedActive(lane: BotLane, job: ActiveJob): void {
    job.inFlight = true;
    lane.inFlightJobs.add(job);
    let pending: Promise<SendResult>;
    try {
      job.controller.signal.throwIfAborted();
      pending = Promise.resolve(job.sendActive(job.controller.signal));
    } catch (error) {
      pending = Promise.reject(errorOf(error));
    }
    pending.then(
      (result) => {
        lane.inFlightJobs.delete(job);
        job.inFlight = false;
        this.counters.sentActive++;
        this.settleJob(job, true, { result, delivery: 'active' });
        this.notifyIdle();
      },
      (error: unknown) => {
        lane.inFlightJobs.delete(job);
        job.inFlight = false;
        this.settleJob(job, false, error);
        this.notifyIdle();
      },
    );
  }

  private runPacedActive(lane: BotLane, job: ActiveJob): void {
    const started = this.clock.monotonic();
    lane.lastStartAt = started;
    lane.sentStarts.push(started);
    lane.activeRunning = true;
    job.inFlight = true;
    lane.inFlightJobs.add(job);
    let pending: Promise<SendResult>;
    try {
      job.controller.signal.throwIfAborted();
      pending = Promise.resolve(job.sendActive(job.controller.signal));
    } catch (error) {
      pending = Promise.reject(errorOf(error));
    }
    pending.then(
      (result) => {
        lane.inFlightJobs.delete(job);
        job.inFlight = false;
        lane.activeRunning = false;
        lane.consecutiveRateLimits = 0;
        this.counters.sentActive++;
        this.settleJob(job, true, { result, delivery: 'active' });
        this.scheduleLane(lane);
        this.refreshLaneTimers(lane);
        this.notifyIdle();
      },
      (error: unknown) => {
        lane.inFlightJobs.delete(job);
        job.inFlight = false;
        lane.activeRunning = false;
        if (isRateLimitError(error)) {
          this.counters.rateLimited++;
          lane.consecutiveRateLimits++;
          const backoff = Math.min(
            MAX_BACKOFF_MS,
            this.settings.rateLimitBackoffMs * 2 ** Math.min(lane.consecutiveRateLimits - 1, 4),
          );
          lane.pausedUntil = Math.max(lane.pausedUntil, this.clock.monotonic() + backoff);
          if (
            job.rateLimitRetries < this.settings.maxRateLimitRetries &&
            !this.draining &&
            !lane.stopping &&
            !this.closed &&
            !job.signal?.aborted &&
            this.clock.monotonic() < job.expiresAt
          ) {
            job.rateLimitRetries++;
            this.enqueueActive(lane, job, true);
            if (!job.queued) {
              this.scheduleLane(lane);
              this.refreshLaneTimers(lane);
            }
            this.notifyIdle();
            return;
          }
        }
        this.settleJob(job, false, error);
        this.scheduleLane(lane);
        this.refreshLaneTimers(lane);
        this.notifyIdle();
      },
    );
  }

  private cancelQueuedJob(job: ActiveJob, reason: Error): void {
    if (job.settled || job.inFlight) return;
    const lane = this.lanes.get(job.appId);
    if (lane) {
      this.unlinkQueuedJob(lane, job);
      this.refreshLaneTimers(lane);
    }
    this.settleJob(job, false, reason);
    this.notifyIdle();
  }

  private expireQueuedJob(lane: BotLane, job: ActiveJob): void {
    if (job.settled || job.inFlight) return;
    this.unlinkQueuedJob(lane, job);
    this.counters.expired++;
    this.settleJob(
      job,
      false,
      new FrameworkError('BROADCAST_EXPIRED', 'Outbound message TTL expired'),
    );
  }

  private sweepExpired(lane: BotLane): void {
    lane.expiryTimer = undefined;
    lane.expiryScheduledAt = Infinity;
    const now = this.clock.monotonic();
    let earliest = Infinity;
    for (const priority of PRIORITIES) {
      let current = lane.queues[priority].first;
      while (current) {
        const next = current.next;
        if (now >= current.expiresAt) this.expireQueuedJob(lane, current);
        else if (current.expiresAt < earliest) earliest = current.expiresAt;
        current = next;
      }
    }
    for (const job of [...lane.waitOnlyJobs]) {
      if (now >= job.expiresAt) this.expireQueuedJob(lane, job);
      else if (job.expiresAt < earliest) earliest = job.expiresAt;
    }
    this.scheduleExpiryAt(lane, earliest);
    this.refreshLaneTimers(lane);
    this.notifyIdle();
  }

  private scheduleExpiryAt(lane: BotLane, expiresAt: number): void {
    if (!Number.isFinite(expiresAt)) return;
    if (lane.expiryTimer && lane.expiryScheduledAt <= expiresAt) return;
    lane.expiryTimer?.cancel();
    lane.expiryScheduledAt = expiresAt;
    const delay = Math.max(1, expiresAt - this.clock.monotonic());
    lane.expiryTimer = this.clock.timeout(() => this.sweepExpired(lane), delay);
  }

  private refreshLaneTimers(lane: BotLane): void {
    const pending = this.lanePendingCount(lane);
    if (!pending) {
      lane.paceTimer?.cancel();
      lane.paceTimer = undefined;
    }
    if (!pending && !lane.waitOnlyJobs.size) {
      lane.expiryTimer?.cancel();
      lane.expiryTimer = undefined;
      lane.expiryScheduledAt = Infinity;
    }
  }

  private settleJob(job: ActiveJob, ok: boolean, value: unknown): void {
    if (job.settled) return;
    job.settled = true;
    job.signal?.removeEventListener('abort', job.onAbort);
    if (ok) job.resolve(value as ActiveDispatchResult);
    else job.reject(errorOf(value));
  }

  /** Mark an account active again (e.g., when a stopped BotHandle is restarted). */
  activateAccount(appId: string): void {
    const lane = this.lanes.get(appId);
    if (lane) lane.stopping = false;
  }

  /** Drain a single account: mark it stopping so in-flight requests do not retry/fallback, and cancel queued sends. */
  drainAccount(appId: string, reason?: Error): void {
    const lane = this.lanes.get(appId);
    if (lane) lane.stopping = true;
    this.cancelQueued(appId, reason);
  }

  /** Enter shutdown drain: immediately cancel queued sends while allowing in-flight sends to finish. */
  beginDrain(): void {
    this.draining = true;
    this.cancelQueued();
  }

  /** Immediately cancel all not-yet-started queued sends (used during shutdown/bot stop). */
  cancelQueued(appId?: string, reason?: Error): void {
    const error =
      reason ??
      new FrameworkError(
        'INVALID_STATE',
        appId === undefined ? 'Application is stopping' : 'Sending account stopped',
      );
    const targets = appId === undefined ? [...this.lanes.values()] : [this.lanes.get(appId)];
    for (const lane of targets) {
      if (!lane) continue;
      lane.paceTimer?.cancel();
      lane.paceTimer = undefined;
      lane.expiryTimer?.cancel();
      lane.expiryTimer = undefined;
      lane.expiryScheduledAt = Infinity;
      for (const priority of PRIORITIES) {
        while (lane.queues[priority].first) {
          const job = lane.queues[priority].first;
          this.unlinkQueuedJob(lane, job);
          this.settleJob(job, false, error);
        }
      }
      for (const job of [...lane.waitOnlyJobs]) {
        this.unlinkQueuedJob(lane, job);
        this.settleJob(job, false, error);
      }
    }
    this.notifyIdle();
  }

  abortAccount(appId: string): void {
    const error = new FrameworkError('INVALID_STATE', 'Sending account stopped');
    this.cancelQueued(appId, error);
    const lane = this.lanes.get(appId);
    if (!lane) return;
    for (const job of [...lane.inFlightJobs]) job.controller.abort(error);
  }

  hasActiveWork(appId?: string): boolean {
    if (appId !== undefined) {
      const lane = this.lanes.get(appId);
      return lane !== undefined && (lane.inFlightJobs.size > 0 || this.lanePendingCount(lane) > 0);
    }
    for (const lane of this.lanes.values()) {
      if (lane.inFlightJobs.size > 0 || this.lanePendingCount(lane) > 0) return true;
    }
    return false;
  }

  private notifyIdle(): void {
    for (const check of [...this.idleWaiters]) check();
  }

  async idle(deadline = Infinity, appId?: string): Promise<void> {
    if (!this.hasActiveWork(appId)) return;
    let check!: () => void;
    const wait = new Promise<void>((resolve) => {
      check = () => {
        if (!this.hasActiveWork(appId)) resolve();
      };
      this.idleWaiters.add(check);
      check();
    });
    try {
      await bounded(wait, deadline, undefined, this.clock);
    } finally {
      this.idleWaiters.delete(check);
    }
  }

  close(): void {
    this.draining = true;
    this.closed = true;
    const error = new FrameworkError('INVALID_STATE', 'Application is stopping');
    this.cancelQueued(undefined, error);
    for (const lane of this.lanes.values()) {
      for (const job of [...lane.inFlightJobs]) job.controller.abort(error);
    }
  }

  snapshot(
    appIds: readonly string[],
    passiveWindowSize: (appId: string) => number,
  ): ActiveOutboundSnapshot {
    const now = this.clock.monotonic();
    let totalActive = 0;
    let totalPending = 0;
    const bots: ActiveBotQueueSnapshot[] = appIds.map((appId) => {
      const lane = this.lanes.get(appId);
      const active = lane?.inFlightJobs.size ?? 0;
      const high = lane?.queues.high.size ?? 0;
      const normal = lane?.queues.normal.size ?? 0;
      const low = lane?.queues.low.size ?? 0;
      const waitOnly = lane?.waitOnlyJobs.size ?? 0;
      const pending = high + normal + low + waitOnly;
      totalActive += active;
      totalPending += pending;
      return Object.freeze({
        appId,
        active,
        pending,
        pendingByPriority: Object.freeze({ high, normal, low }),
        waitOnly,
        paused: lane !== undefined && lane.pausedUntil > now,
        passiveWindows: passiveWindowSize(appId),
      });
    });
    return Object.freeze({
      enabled: this.enabled,
      maxPerMinute: this.settings.maxPerMinute,
      minIntervalMs: this.settings.minIntervalMs,
      maxQueuePerBot: this.settings.maxQueuePerBot,
      active: totalActive,
      pending: totalPending,
      retainedBytes: this.retainedBytes,
      ...this.counters,
      bots: Object.freeze(bots),
    });
  }
}
