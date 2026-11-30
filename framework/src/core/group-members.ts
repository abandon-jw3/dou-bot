import { GroupMembers } from '../contracts.js';
import type {
  GroupMember,
  GroupMemberListOptions,
  GroupMembersOptions,
  GroupTarget,
  QQDispatch,
} from '../contracts.js';
import type { Persistence } from '../database/postgres.js';
import type { Clock } from './clock.js';
import { systemClock } from './clock.js';
import { integer, keys } from './config-validation.js';
import { FrameworkError } from './errors.js';
import { addressId } from './group-routes.js';
import { hasControlCharacters, isRecord } from './utils.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_TTL_MS = 365 * DAY_MS;

export interface GroupMembersSettings {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly refreshIntervalMs: number;
  readonly pruneIntervalMs: number;
  readonly maxCacheEntries: number;
}

export function groupMembersSettings(input: GroupMembersOptions = {}): GroupMembersSettings {
  keys(
    input,
    ['enabled', 'ttlMs', 'refreshIntervalMs', 'pruneIntervalMs', 'maxCacheEntries'],
    'groupMembers',
  );
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean')
    throw new FrameworkError('CONFIG', 'groupMembers.enabled must be boolean');
  return Object.freeze({
    enabled: input.enabled ?? true,
    ttlMs: integer(input.ttlMs, 30 * DAY_MS, 'groupMembers.ttlMs', 1, MAX_TTL_MS),
    refreshIntervalMs: integer(
      input.refreshIntervalMs,
      6 * HOUR_MS,
      'groupMembers.refreshIntervalMs',
      0,
      MAX_TTL_MS,
    ),
    pruneIntervalMs: integer(
      input.pruneIntervalMs,
      6 * HOUR_MS,
      'groupMembers.pruneIntervalMs',
      0,
      2147483647,
    ),
    maxCacheEntries: integer(
      input.maxCacheEntries,
      50000,
      'groupMembers.maxCacheEntries',
      1,
      2147483647,
    ),
  });
}

function validId(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 1024 ||
    hasControlCharacters(value)
  )
    return undefined;
  return value;
}

/** Extract identifiers from QQ GROUP_MEMBER_REMOVE payloads without rejecting custom observers. */
export function groupMemberRemoval(
  raw: QQDispatch,
): { groupId: string; userId: string } | undefined {
  if (raw.t !== 'GROUP_MEMBER_REMOVE' || !isRecord(raw.d)) return undefined;
  const groupId = validId(raw.d.group_openid) ?? validId(raw.d.group_id);
  const userId = validId(raw.d.member_openid);
  if (!groupId || !userId) return undefined;
  return { groupId, userId };
}

function assertGroupTarget(target: unknown): asserts target is GroupTarget {
  if (!isRecord(target) || target.scene !== 'group')
    throw new FrameworkError('HANDLER_CONTRACT', 'Group member queries require a group target');
  addressId(target.appId);
  addressId(target.groupId);
}

function resolveListOptions(options?: GroupMemberListOptions): {
  limit?: number;
  offset?: number;
} {
  if (options === undefined) return {};
  keys(options, ['limit', 'offset'], 'groupMembers.list', 'HANDLER_CONTRACT');
  let limit: number | undefined;
  let offset: number | undefined;
  if (options.limit !== undefined) {
    if (
      typeof options.limit !== 'number' ||
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 2147483647
    )
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'groupMembers.list.limit must be an integer in [1, 2147483647]',
      );
    limit = options.limit;
  }
  if (options.offset !== undefined) {
    if (
      typeof options.offset !== 'number' ||
      !Number.isSafeInteger(options.offset) ||
      options.offset < 0 ||
      options.offset > 2147483647
    )
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'groupMembers.list.offset must be an integer in [0, 2147483647]',
      );
    offset = options.offset;
  }
  return {
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
  };
}

interface SyncedEntry {
  username?: string;
  syncedAt: number;
}
interface KeyChain {
  tail: Promise<void>;
  generation: number;
  observing?: { username?: string; promise: Promise<void> };
}

export class PersistentGroupMembers extends GroupMembers {
  private readonly synced = new Map<string, SyncedEntry>();
  private readonly chains = new Map<string, KeyChain>();
  private nextPruneAt: number;
  private pruning: Promise<void> | undefined;

  constructor(
    private readonly store: Persistence,
    private readonly settings: GroupMembersSettings,
    private readonly available: () => boolean,
    private readonly reportPruneError: (error: unknown) => void,
    private readonly clock: Clock = systemClock,
  ) {
    super();
    this.nextPruneAt =
      settings.pruneIntervalMs > 0 ? clock.monotonic() + settings.pruneIntervalMs : Infinity;
  }

  get enabled(): boolean {
    return this.settings.enabled;
  }

  private assertAvailable(): void {
    if (!this.available())
      throw new FrameworkError('INVALID_STATE', 'Group members are not available');
  }

  private isFresh(key: string, username: string | undefined): boolean {
    const entry = this.synced.get(key);
    if (!entry) return false;
    if (username !== undefined && entry.username !== username) return false;
    return this.clock.monotonic() - entry.syncedAt < this.settings.refreshIntervalMs;
  }

  /** Used at admission time so unchanged, recently synced chat messages stay ignored. */
  needsAdmit(appId: string, groupId: string, userId: string, username?: string): boolean {
    if (!this.settings.enabled) return false;
    const key = `${appId}\0${groupId}\0${userId}`;
    const chain = this.chains.get(key);
    if (chain) {
      if (
        this.settings.refreshIntervalMs > 0 &&
        chain.observing &&
        (username === undefined || chain.observing.username === username)
      )
        return false;
      return true;
    }
    return !this.isFresh(key, username);
  }

  /** Used before handler dispatch so handlers see in-flight updates or removals. */
  needsSync(appId: string, groupId: string, userId: string, username?: string): boolean {
    if (!this.settings.enabled) return false;
    const key = `${appId}\0${groupId}\0${userId}`;
    if (this.chains.has(key)) return true;
    return !this.isFresh(key, username);
  }

  private remember(key: string, username: string | undefined, syncedAt: number): void {
    const previous = this.synced.get(key);
    if (previous !== undefined) this.synced.delete(key);
    else if (this.synced.size >= this.settings.maxCacheEntries) {
      const oldest = this.synced.keys().next().value;
      if (oldest !== undefined) this.synced.delete(oldest);
    }
    const resolved = username !== undefined ? username : previous?.username;
    this.synced.set(key, {
      ...(resolved === undefined ? {} : { username: resolved }),
      syncedAt,
    });
  }

  private maybePrune(): Promise<void> {
    if (this.settings.pruneIntervalMs <= 0) return Promise.resolve();
    const nowMono = this.clock.monotonic();
    if (nowMono < this.nextPruneAt || this.pruning) return Promise.resolve();
    this.nextPruneAt = nowMono + this.settings.pruneIntervalMs;
    for (const [key, entry] of this.synced) {
      if (nowMono - entry.syncedAt >= this.settings.ttlMs) this.synced.delete(key);
    }
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    const task = this.store
      .pruneGroupMembers(cutoff)
      .then(
        () => {},
        (error: unknown) => this.reportPruneError(error),
      )
      .finally(() => {
        if (this.pruning === task) this.pruning = undefined;
      });
    this.pruning = task;
    return task;
  }

  observe(
    appId: string,
    groupId: string,
    userId: string,
    username?: string,
    lastActiveAt?: number,
  ): Promise<void> {
    if (!this.settings.enabled) return Promise.resolve();
    this.assertAvailable();
    addressId(appId);
    addressId(groupId);
    addressId(userId);
    const key = `${appId}\0${groupId}\0${userId}`;
    const existing = this.chains.get(key);
    if (
      this.settings.refreshIntervalMs > 0 &&
      existing?.observing &&
      (username === undefined || existing.observing.username === username)
    )
      return existing.observing.promise;

    const observedWall = lastActiveAt ?? this.clock.wallTime();
    const observedMono = this.clock.monotonic();
    const chain: KeyChain = existing ?? { tail: Promise.resolve(), generation: 0 };
    const generation = ++chain.generation;
    this.chains.set(key, chain);

    const run = chain.tail.then(async () => {
      await this.store.upsertGroupMember(appId, groupId, userId, username, observedWall);
      if (chain.generation === generation) this.remember(key, username, observedMono);
      await this.maybePrune();
    });
    const cleanup = (): void => {
      if (chain.observing?.promise === run) delete chain.observing;
      if (this.chains.get(key) === chain && chain.tail === settled) this.chains.delete(key);
    };
    const settled = run.then(cleanup, cleanup);
    chain.tail = settled;
    chain.observing = {
      ...(username === undefined ? {} : { username }),
      promise: run,
    };
    return run;
  }

  /** Framework-internal removal triggered by QQ GROUP_MEMBER_REMOVE events. */
  remove(appId: string, groupId: string, userId: string): Promise<void> {
    if (!this.settings.enabled) return Promise.resolve();
    this.assertAvailable();
    addressId(appId);
    addressId(groupId);
    addressId(userId);
    const key = `${appId}\0${groupId}\0${userId}`;
    this.synced.delete(key);
    const chain: KeyChain = this.chains.get(key) ?? { tail: Promise.resolve(), generation: 0 };
    chain.generation++;
    delete chain.observing;
    this.chains.set(key, chain);

    const run = chain.tail.then(async () => {
      await this.store.removeGroupMember(appId, groupId, userId);
    });
    const cleanup = (): void => {
      if (this.chains.get(key) === chain && chain.tail === settled) this.chains.delete(key);
    };
    const settled = run.then(cleanup, cleanup);
    chain.tail = settled;
    return run;
  }

  override async list(
    target: GroupTarget,
    options?: GroupMemberListOptions,
  ): Promise<readonly GroupMember[]> {
    this.assertAvailable();
    assertGroupTarget(target);
    const { limit, offset } = resolveListOptions(options);
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    return this.store.listGroupMembers(target.appId, target.groupId, cutoff, limit, offset);
  }

  override async get(target: GroupTarget, userId: string): Promise<GroupMember | undefined> {
    this.assertAvailable();
    assertGroupTarget(target);
    addressId(userId);
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    return this.store.getGroupMember(target.appId, target.groupId, userId, cutoff);
  }

  override async count(target: GroupTarget): Promise<number> {
    this.assertAvailable();
    assertGroupTarget(target);
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    return this.store.countGroupMembers(target.appId, target.groupId, cutoff);
  }

  clear(): void {
    this.synced.clear();
    this.chains.clear();
    this.pruning = undefined;
  }
}
