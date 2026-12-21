import type {
  Awaitable,
  BotTarget,
  BroadcastDelivery,
  MessageInput,
  OutboundOptions,
  OutboundPriority,
  PassiveReuseMode,
  QueueSnapshot,
  ReplyReference,
  RequestOptions,
  SendOptions,
} from '../contracts.js';
import { copyReply } from '../message/index.js';
import { errorOf, FrameworkError } from './errors.js';
import { bounded, waitUntilIdle } from './utils.js';
import { emptyLinkedQueue, pushLinked, unlinkLinked } from './linked-queue.js';
import type { LinkedQueue } from './linked-queue.js';
import { systemClock } from './clock.js';
import type { Clock } from './clock.js';
import type { Diagnostics, Observation } from '../diagnostics/observer.js';
import { integer, keys } from './config-validation.js';
import { activeOutboundSettings } from './active-scheduler.js';
import type { ActiveOutboundSettings } from './active-scheduler.js';
import { passiveReuseSettings } from './passive-window.js';
import type { PassiveReuseSettings } from './passive-window.js';

export type OutboundLanePriority = 'interactive' | OutboundPriority;

export interface ResolvedOutboundSettings {
  readonly concurrency: number;
  readonly queueCapacity: number;
  readonly queueMaxBytes: number;
  readonly active: ActiveOutboundSettings;
  readonly passiveReuse: PassiveReuseSettings;
}

export interface PreparedSendOptions {
  readonly broadcast?: boolean;
  readonly beforeSend?: (
    delivery: BroadcastDelivery,
    signal: AbortSignal,
    target: Readonly<BotTarget>,
  ) => Awaitable<boolean | MessageInput>;
  readonly priority: OutboundPriority;
  readonly lane: OutboundLanePriority;
  readonly reply: ReplyReference | undefined;
  readonly request: RequestOptions;
  readonly passive: PassiveReuseMode;
  readonly ttlMs?: number;
}

export function prepareSendOptions(options: SendOptions): PreparedSendOptions {
  const { priority, passive, ttlMs, signal, timeoutMs } = options;
  if (priority !== undefined && priority !== 'high' && priority !== 'normal' && priority !== 'low')
    throw new FrameworkError('HANDLER_CONTRACT', 'Send priority must be high, normal, or low');
  if (passive !== undefined && passive !== 'prefer' && passive !== 'never' && passive !== 'only')
    throw new FrameworkError(
      'HANDLER_CONTRACT',
      'Send passive mode must be prefer, never, or only',
    );
  if (
    ttlMs !== undefined &&
    (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1)
  )
    throw new FrameworkError('HANDLER_CONTRACT', 'Send ttlMs must be a positive integer');
  const reply = copyReply(options.reply);
  return {
    priority: priority ?? 'normal',
    lane: priority ?? (reply ? 'interactive' : 'normal'),
    reply,
    request: {
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
    passive: passive ?? 'prefer',
    ...(ttlMs === undefined ? {} : { ttlMs }),
  };
}

const LANE_INDEX: Readonly<Record<OutboundLanePriority, number>> = {
  interactive: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export function outboundSettings(input: OutboundOptions = {}): ResolvedOutboundSettings {
  keys(
    input,
    ['concurrency', 'queueCapacity', 'queueMaxBytes', 'active', 'passiveReuse'],
    'outbound',
  );
  const { active, passiveReuse } = input as OutboundOptions;
  return Object.freeze({
    concurrency: integer(input.concurrency, 64, 'outbound.concurrency'),
    queueCapacity: integer(input.queueCapacity, 2000, 'outbound.queueCapacity'),
    queueMaxBytes: integer(input.queueMaxBytes, 67_108_864, 'outbound.queueMaxBytes'),
    active: activeOutboundSettings(active),
    passiveReuse: passiveReuseSettings(passiveReuse),
  });
}

interface Job {
  account: string | symbol;
  lane: number;
  enqueuedAt: number;
  start(): void;
  cancel(): void;
  running: boolean;
  finished: boolean;
  previous: Job | undefined;
  next: Job | undefined;
}

/**
 * Fast-plane outbound queue with 4 strict priority lanes (interactive > high > normal > low)
 * and O(1) round-robin fairness across accounts inside each lane.
 */
export class OutboundQueue {
  private readonly lanes: readonly Map<string | symbol, LinkedQueue<Job>>[] = [
    new Map(),
    new Map(),
    new Map(),
    new Map(),
  ];
  private readonly lastAccounts: (string | symbol | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  // Broadcast lookups and deliveries share a bounded staging queue. Only its
  // running jobs compete for fast-plane capacity, leaving room for direct replies.
  private readonly broadcasts?: OutboundQueue;
  private readonly jobs = new Set<Job>();
  private readonly accountJobs = new Map<string | symbol, number>();
  private readonly changed = new Set<() => void>();
  private active = 0;
  private pending = 0;
  private bytes = 0;
  private pumping = false;
  private closed = false;
  private readonly counts = { accepted: 0, completed: 0, failed: 0, rejected: 0 };
  private readonly rejections = { queueFull: 0, bytesFull: 0, stopping: 0 };
  private readonly queueWait = { count: 0, totalMs: 0, maxMs: 0 };

  constructor(
    private readonly settings: Pick<
      ResolvedOutboundSettings,
      'concurrency' | 'queueCapacity' | 'queueMaxBytes'
    >,
    private readonly clock: Clock = systemClock,
    private readonly observer?: Diagnostics,
    private readonly channel: 'outbound' | 'control' = 'outbound',
    broadcastCapacity?: number,
  ) {
    if (broadcastCapacity !== undefined) {
      this.broadcasts = new OutboundQueue(
        {
          concurrency: Math.max(1, settings.concurrency - 1),
          queueCapacity: broadcastCapacity,
          queueMaxBytes: settings.queueMaxBytes,
        },
        clock,
      );
    }
  }

  cancelWaitingBroadcasts(account?: string): void {
    if (!this.broadcasts) return;
    for (const job of this.broadcasts.jobs)
      if (!job.running && (account === undefined || job.account === account)) job.cancel();
  }

  run<T>(
    account: string | symbol,
    bytes: number,
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    priority: OutboundLanePriority = 'interactive',
    broadcast = false,
  ): Promise<T> {
    if (broadcast && this.broadcasts)
      return this.broadcasts.run(
        account,
        bytes,
        (admitted) => {
          this.observer?.inherit(signal, admitted);
          // run() snapshots the parent diagnostic context synchronously.
          const work = this.run(account, bytes, operation, admitted, priority);
          this.observer?.unbind(admitted);
          return work;
        },
        signal,
        priority,
      );
    let result: Promise<T>;
    const laneIndex = LANE_INDEX[priority];
    const context = this.observer
      ? {
          ...(this.observer.context(signal) ?? this.observer.root()),
        }
      : undefined;
    if (context) {
      if (typeof account === 'string') context.appId = account;
      else delete context.appId;
    }
    const waiting = this.observer?.start(`${this.channel}.queue`, context, signal);
    let running: Observation | undefined;
    try {
      signal?.throwIfAborted();
      const reason = this.closed
        ? 'stopping'
        : this.active + this.pending >= this.settings.concurrency + this.settings.queueCapacity
          ? 'queueFull'
          : this.bytes + bytes > this.settings.queueMaxBytes
            ? 'bytesFull'
            : undefined;
      if (reason) {
        waiting?.end(reason === 'stopping' ? 'cancelled' : 'rejected');
        this.counts.rejected++;
        this.rejections[reason]++;
        throw new FrameworkError(
          reason === 'stopping'
            ? 'INVALID_STATE'
            : reason === 'queueFull'
              ? 'QUEUE_FULL'
              : 'RESOURCE_LIMIT',
          `Outbound admission rejected: ${reason}`,
        );
      }
      const controller = new AbortController();
      this.observer?.bind(controller.signal, waiting?.context ?? context);
      const cancel = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      result = promise;
      const finish = (ok: boolean, value: unknown) => {
        if (job.finished) return;
        job.finished = true;
        if (ok) {
          waiting?.end();
          running?.end();
        } else {
          waiting?.fail(value, controller.signal);
          running?.fail(value, controller.signal);
        }
        this.observer?.unbind(controller.signal);
        signal?.removeEventListener('abort', cancel);
        controller.signal.removeEventListener('abort', aborted);
        if (job.running) this.active--;
        else {
          this.pending--;
          this.unlink(job);
        }
        this.bytes -= bytes;
        this.jobs.delete(job);
        const remaining = (this.accountJobs.get(account) ?? 1) - 1;
        if (remaining) this.accountJobs.set(account, remaining);
        else this.accountJobs.delete(account);
        if (ok) {
          this.counts.completed++;
          resolve(value as T);
        } else {
          this.counts.failed++;
          reject(value);
        }
        this.pump();
        for (const changed of [...this.changed]) changed();
      };
      const aborted = () => {
        if (!job.running) finish(false, controller.signal.reason);
      };
      const job: Job = {
        account,
        lane: laneIndex,
        running: false,
        finished: false,
        previous: undefined,
        next: undefined,
        enqueuedAt: this.clock.monotonic(),
        cancel: () =>
          controller.abort(new FrameworkError('INVALID_STATE', 'Sending account stopped')),
        start: () => {
          waiting?.end();
          running = this.observer?.start(`${this.channel}.run`, context, controller.signal);
          this.observer?.bind(controller.signal, running?.context ?? context);
          job.running = true;
          this.active++;
          this.pending--;
          const duration = this.clock.monotonic() - job.enqueuedAt;
          this.queueWait.count++;
          this.queueWait.totalMs += duration;
          this.queueWait.maxMs = Math.max(this.queueWait.maxMs, duration);
          bounded(
            Promise.resolve().then(() => {
              controller.signal.throwIfAborted();
              return operation(controller.signal);
            }),
            Infinity,
            controller.signal,
            this.clock,
          ).then(
            (value) => finish(true, value),
            (error: unknown) => finish(false, error),
          );
        },
      };
      this.jobs.add(job);
      this.accountJobs.set(account, (this.accountJobs.get(account) ?? 0) + 1);
      this.pending++;
      this.bytes += bytes;
      this.counts.accepted++;
      const waitingMap = this.lanes[laneIndex]!;
      const list = waitingMap.get(account) ?? emptyLinkedQueue<Job>();
      pushLinked(list, job);
      waitingMap.set(account, list);
      controller.signal.addEventListener('abort', aborted, { once: true });
      this.pump();
    } catch (error) {
      waiting?.fail(error, signal);
      running?.fail(error, signal);
      result = Promise.reject(errorOf(error));
    }
    // Background callers may intentionally fire and forget; resource tracking still owns completion.
    result.catch(() => {});
    return result;
  }

  /** Unlink immediately on cancellation: neither closures nor image snapshots remain in a pending array. */
  private unlink(job: Job): void {
    const waitingMap = this.lanes[job.lane]!;
    const list = waitingMap.get(job.account)!;
    unlinkLinked(list, job);
    if (!list.first) waitingMap.delete(job.account);
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && this.active < this.settings.concurrency && this.pending) {
        let pickedLane = -1;
        for (let i = 0; i < this.lanes.length; i++) {
          if (this.lanes[i]!.size > 0) {
            pickedLane = i;
            break;
          }
        }
        if (pickedLane < 0) break;
        const waitingMap = this.lanes[pickedLane]!;
        const accounts = waitingMap.keys();
        let account = accounts.next().value;
        if (account === this.lastAccounts[pickedLane] && waitingMap.size > 1)
          account = accounts.next().value;
        if (account === undefined) break;
        const list = waitingMap.get(account)!;
        const job = list.first!;
        this.unlink(job);
        // Rotate a nonempty account to the end without scanning every account or shifting its jobs.
        if (list.first) {
          waitingMap.delete(account);
          waitingMap.set(account, list);
        }
        this.lastAccounts[pickedLane] = account;
        job.start();
      }
    } finally {
      this.pumping = false;
    }
  }

  abortAccount(account: string): void {
    this.broadcasts?.abortAccount(account);
    for (const job of [...this.jobs]) if (job.account === account) job.cancel();
  }

  hasPending(account?: string): boolean {
    return account === undefined ? this.jobs.size > 0 : this.accountJobs.has(account);
  }

  idle(deadline = Infinity, account?: string): Promise<void> {
    return waitUntilIdle(this.changed, () => !this.hasPending(account), deadline, this.clock);
  }

  close(): void {
    this.closed = true;
    this.broadcasts?.close();
    for (const job of [...this.jobs]) job.cancel();
  }

  snapshot(): QueueSnapshot {
    return Object.freeze({
      active: this.active,
      pending: this.pending,
      retainedBytes: this.bytes,
      concurrency: this.settings.concurrency,
      queueCapacity: this.settings.queueCapacity,
      queueMaxBytes: this.settings.queueMaxBytes,
      ...this.counts,
      rejections: Object.freeze({ ...this.rejections }),
      queueWait: Object.freeze({ ...this.queueWait }),
    });
  }
}
