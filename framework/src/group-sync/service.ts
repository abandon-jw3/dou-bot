import type {
  BotManager,
  GroupTarget,
  Logger,
  OnApplicationStopping,
  OnModuleDestroy,
} from '../contracts.js';
import { systemClock as clock } from '../core/clock.js';
import { integer } from '../core/config-validation.js';
import { FrameworkError } from '../core/errors.js';
import { assertGroupTarget } from '../core/group-members.js';
import { GroupInfoLoader, type GroupDetailsRequest, type GroupDetailsResult } from './details.js';
import {
  needsGroupPermissionSnapshot,
  type GroupPermissionChange,
  type GroupPermissionView,
} from './permissions.js';
import {
  StateQueue,
  type GroupStateRead,
  type GroupStateTiming,
  type GroupSyncOutcome,
  type GroupSyncSchedule,
} from './state-queue.js';
import { MemoryGroupSyncStore, type GroupSyncStore } from './store.js';

export interface GroupSyncOptions extends Partial<GroupStateTiming> {
  readonly detailsTtlMs?: number;
  readonly store?: GroupSyncStore;
  readonly logger?: Pick<Logger, 'warn'>;
}

// The caller may reuse a mutable target while the store or QQ request is pending.
function snapshotTarget(target: GroupTarget): GroupTarget {
  assertGroupTarget(target);
  return Object.freeze({ scene: 'group', appId: target.appId, groupId: target.groupId });
}

/** Opt-in, per-application group metadata and bot permission synchronization. */
export class GroupSyncService implements OnApplicationStopping, OnModuleDestroy {
  private readonly details: GroupInfoLoader;
  private readonly queue: StateQueue;
  private store: GroupSyncStore;
  private stopping?: Promise<void>;

  constructor(bots: Pick<BotManager, 'get'>, options: GroupSyncOptions = {}) {
    this.store = options.store ?? new MemoryGroupSyncStore();
    this.details = new GroupInfoLoader(
      bots,
      integer(options.detailsTtlMs, 300_000, 'detailsTtlMs', 0),
    );
    this.queue = new StateQueue(
      bots,
      {
        minIntervalMs: integer(options.minIntervalMs, 3000, 'minIntervalMs'),
        cooldownMs: integer(options.cooldownMs, 600_000, 'cooldownMs', 0),
        rateLimitBackoffMs: integer(options.rateLimitBackoffMs, 60_000, 'rateLimitBackoffMs'),
      },
      (target, observation) => {
        if ('removedAt' in observation) this.details.invalidate(target);
        return this.store.write(target, observation);
      },
      options.logger,
    );
  }

  /** Bind during provider construction, before processing events. Use one source of truth. */
  useStore(store: GroupSyncStore): void {
    if (!(this.store instanceof MemoryGroupSyncStore))
      throw new FrameworkError('CONFIG', 'Group sync store is already configured');
    this.store = store;
  }

  /** Only group name and count are cached. Identity verification always uses a fresh QQClient call. */
  loadGroupDetails(
    groups: readonly GroupDetailsRequest[],
    signal?: AbortSignal,
  ): Promise<GroupDetailsResult> {
    return this.details.load(groups, signal);
  }

  /** Coalesces with a sync if present. A read alone never calls the store. */
  async readGroupState(target: GroupTarget, signal?: AbortSignal): Promise<GroupStateRead> {
    const { read } = await this.queue.query(snapshotTarget(target), false, signal);
    if (!read) {
      signal?.throwIfAborted();
      throw new FrameworkError('INVALID_STATE', 'Group bot state is unavailable');
    }
    return read;
  }

  async syncGroup(target: GroupTarget, signal?: AbortSignal): Promise<GroupSyncOutcome> {
    return (await this.queue.query(snapshotTarget(target), true, signal)).outcome;
  }

  scheduleSync(target: GroupTarget, options?: GroupSyncSchedule): boolean {
    return this.queue.schedule(snapshotTarget(target), options);
  }

  async recordChange(
    target: GroupTarget,
    change: GroupPermissionChange,
    refresh = true,
  ): Promise<void> {
    target = snapshotTarget(target);
    if (this.stopping) return;
    if (change.lifecycle) this.invalidate(target);
    const saved = await this.store.write(target, change);
    if (!refresh || change.lifecycle === 'leave' || this.stopping) return;
    const state = saved ?? (await this.store.read(target)).state;
    if (needsGroupPermissionSnapshot(state)) {
      this.queue.schedule(target, {
        force: true,
        after: Math.max(change.received, state.recheckAt ?? 0),
      });
    }
  }

  async recordProactive(
    target: GroupTarget,
    proactive: boolean,
    received: number,
    eventAt: number,
  ): Promise<void> {
    target = snapshotTarget(target);
    if (!this.stopping) await this.store.write(target, { proactive, received, eventAt });
  }

  async permissions(
    target: GroupTarget,
    options: { maxAgeMs?: number; signal?: AbortSignal } = {},
  ): Promise<GroupPermissionView> {
    target = snapshotTarget(target);
    const maxAge = integer(options.maxAgeMs, 60_000, 'maxAgeMs', 0);
    const { state, view } = await this.store.read(target);
    const { signal } = options;
    if (this.stopping || signal?.aborted) return { ...view, stale: true };
    const requestedAt = clock.wallTime();
    const age = requestedAt - (state.checkedAt ?? 0);
    if (state.recheckAt === undefined && age >= 0 && age < maxAge) return view;
    const { outcome, cancelled } = await this.queue.query(target, true, signal, state.recheckAt);
    // A superseded membership must not be marked as a failed check on the next membership.
    if (cancelled || this.stopping || signal?.aborted) return { ...view, stale: true };
    let current = await this.store.read(target);
    // A queue timeout/backoff may precede any actual HTTP call. Keep stale status until a newer check.
    if (
      outcome !== 'synced' &&
      !current.view.stale &&
      (current.state.checkedAt ?? 0) <= requestedAt &&
      !this.stopping &&
      !signal?.aborted
    ) {
      await this.store.write(target, { failedAt: requestedAt });
      current = await this.store.read(target);
    }
    if (current.state.recheckAt !== undefined)
      this.queue.schedule(target, { force: true, after: current.state.recheckAt });
    const unverified = outcome !== 'synced' && (current.state.checkedAt ?? 0) <= requestedAt;
    return this.stopping || signal?.aborted || unverified
      ? { ...current.view, stale: true }
      : current.view;
  }

  /** Discard in-flight work and display caches when an address changes membership. */
  invalidate(target: GroupTarget): void {
    assertGroupTarget(target);
    this.details.invalidate(target);
    this.queue.invalidate(target);
  }

  /** Wait for currently scheduled state checks, including follow-ups. */
  drain(): Promise<void> {
    return this.queue.drain();
  }

  onApplicationStopping(): Promise<void> {
    this.details.stop();
    return (this.stopping ??= this.queue.stop());
  }

  onModuleDestroy(): Promise<void> {
    return this.onApplicationStopping();
  }
}
