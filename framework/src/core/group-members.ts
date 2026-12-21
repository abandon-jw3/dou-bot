import { memberDisplayName } from './identity.js';
import type { Observation } from '../database/identity-store.js';
import { toGroupMember } from '../database/persistence.js';
import type { GroupMemberRow, Persistence } from '../database/persistence.js';
import { GroupMembers } from '../contracts.js';
import type {
  GroupMember,
  GroupMemberListOptions,
  GroupMembersOptions,
  GroupTarget,
  QQDispatch,
} from '../contracts.js';
import type { Clock } from './clock.js';
import { boolean, integer, keys } from './config-validation.js';
import { FrameworkError } from './errors.js';
import { addressId, isAddressId } from './group-routes.js';
import { isRecord } from './utils.js';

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
  return Object.freeze({
    enabled: boolean(input.enabled, true, 'groupMembers.enabled'),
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
  return isAddressId(value) ? value : undefined;
}

/** Extract identifiers from QQ GROUP_MEMBER_REMOVE payloads without rejecting custom observers. */
export function groupMemberRemoval(
  raw: QQDispatch,
): { groupId: string; userId: string } | undefined {
  if (raw.t !== 'GROUP_MEMBER_REMOVE' || !isRecord(raw.d)) return undefined;
  const groupId = validId(raw.d.group_id) ?? validId(raw.d.group_openid);
  const userId = validId(raw.d.member_openid) ?? validId(raw.d.group_member_openid);
  if (!groupId || !userId) return undefined;
  return { groupId, userId };
}

export function assertGroupTarget(target: unknown): asserts target is GroupTarget {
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
  const limit =
    options.limit === undefined
      ? undefined
      : integer(options.limit, 1, 'groupMembers.list.limit', 1, 2147483647, 'HANDLER_CONTRACT');
  const offset =
    options.offset === undefined
      ? undefined
      : integer(options.offset, 0, 'groupMembers.list.offset', 0, 2147483647, 'HANDLER_CONTRACT');
  return {
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
  };
}

export const memberKey = (app: string, group: string, user: string) =>
  [app, group, user].join('\0');
interface SyncedEntry {
  needsRefresh?: boolean;
  member: GroupMember | undefined;
  syncedAt: number;
  activeAt: number;
  cardAt: number;
  removedAt?: number;
}

/** Order only operations touching the same addresses. A failed operation never poisons its tail. */
export class AddressWrites {
  private readonly pending = new Map<string, Promise<void>>();
  get(key: string) {
    return this.pending.get(key);
  }
  run(keys: string[], action: () => Promise<void>) {
    const before = keys.map((key) => this.pending.get(key)).filter((p) => p !== undefined);
    const work = Promise.all(before).then(action);
    const finish = () => {
      for (const key of keys) if (this.pending.get(key) === tail) this.pending.delete(key);
    };
    const tail = work.then(finish, finish);
    for (const key of keys) this.pending.set(key, tail);
    return work;
  }
  async drain() {
    await Promise.all(this.pending.values());
  }
}
export class PersistentGroupMembers extends GroupMembers {
  private readonly byGroup = new Map<string, Set<SyncedEntry>>();
  private readonly synced = new Map<string, SyncedEntry>();
  // Failed departures stay hidden until a successful retry or a newer message.
  private readonly removing = new Map<string, number>();
  private nextPruneAt: number;
  private pruning: Promise<void> | undefined;
  private pendingCutoff: number | undefined;

  constructor(
    private readonly store: Persistence,
    private readonly settings: GroupMembersSettings,
    private readonly available: () => boolean,
    private readonly reportPruneError: (error: unknown) => void,
    private readonly writes: AddressWrites,
    private readonly clock: Clock,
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

  get ttlMs() {
    return this.settings.ttlMs;
  }
  key(o: Observation) {
    return o.member ? memberKey(o.appId, o.groupId!, o.userId!) : undefined;
  }
  private forget(key: string) {
    const entry = this.synced.get(key);
    if (!entry) return;
    this.synced.delete(key);
    if (!entry.member) return;
    const group = memberKey(entry.member.appId, entry.member.groupId, '');
    const bucket = this.byGroup.get(group);
    bucket?.delete(entry);
    if (!bucket?.size) this.byGroup.delete(group);
  }
  private remember(key: string, member: GroupMember | undefined, removedAt?: number): SyncedEntry {
    this.forget(key);
    if (this.synced.size >= this.settings.maxCacheEntries)
      this.forget(this.synced.keys().next().value!);
    const entry: SyncedEntry = {
      member,
      syncedAt: this.clock.monotonic(),
      activeAt: member?.lastActiveAt ?? 0,
      cardAt: member?.nicknameUpdatedAt ?? 0,
      ...(removedAt === undefined ? {} : { removedAt }),
    };
    this.synced.set(key, entry);
    if (member) {
      const group = memberKey(member.appId, member.groupId, '');
      let bucket = this.byGroup.get(group);
      if (!bucket) {
        bucket = new Set();
        this.byGroup.set(group, bucket);
      }
      bucket.add(entry);
    }
    return entry;
  }
  cached(key: string) {
    if (this.removing.has(key)) return;
    const entry = this.synced.get(key);
    if (
      entry &&
      (this.clock.monotonic() - entry.syncedAt >=
        Math.min(6 * HOUR_MS, this.settings.refreshIntervalMs || 6 * HOUR_MS) ||
        (entry.member && entry.member.lastActiveAt < this.clock.wallTime() - this.settings.ttlMs))
    ) {
      this.forget(key);
      return;
    }
    return entry;
  }
  /** Lookups started before a write may not publish over a newer record. */
  async load(appId: string, groupId: string, userId: string) {
    const key = memberKey(appId, groupId, userId);
    if (this.removing.has(key) || this.cached(key)) return;
    const member = await this.get({ appId, scene: 'group', groupId }, userId);
    if (!this.writes.get('m' + key) && !this.removing.has(key) && !this.cached(key)) {
      // A lookup (including after restart) is not a locally observed message.
      this.remember(key, member).needsRefresh = true;
    }
  }
  resetActivity(target: GroupTarget) {
    const prefix = memberKey(target.appId, target.groupId, '');
    for (const entry of this.byGroup.get(prefix) ?? []) entry.needsRefresh = true;
  }
  pendingDeparture(o: Observation) {
    const key = this.key(o);
    return key ? this.removing.get(key) : undefined;
  }
  invalidate(o: Observation) {
    const key = this.key(o);
    if (!key || o.member !== 'remove') return;
    const current = this.synced.get(key);
    if (o.at < (current?.activeAt ?? 0) || o.at < (this.removing.get(key) ?? 0)) return;
    this.removing.set(key, o.at);
  }
  /** Last activity and the last explicit card have independent source times. */
  plan(o: Observation, knownUser = false, joinedAt?: number) {
    const key = this.key(o);
    if (!key) return;
    const entry = this.synced.get(key);
    const removed = this.removing.get(key) ?? entry?.removedAt ?? 0;
    if (o.member === 'remove') {
      if (o.at < removed) o.member = undefined;
      else if (entry?.member && o.at < entry.activeAt) {
        // A late departure must not hide newer activity that was throttled
        // only in memory. Publish it before consumers compare peer timestamps.
        if (entry.activeAt > entry.member.lastActiveAt) {
          o.member = 'observe';
          o.activityAt = entry.activeAt;
        } else o.member = undefined;
      }
      return;
    }
    if (o.at <= removed) {
      o.member = undefined;
      return;
    }
    const fresh = this.cached(key);
    if (!fresh?.member) return;
    if (o.at < fresh.cardAt) o.nickname = undefined;
    o.activityAt = Math.max(o.at, fresh.activeAt);
    // The first fresh activity after a bot rejoins must survive a restart even
    // when the card is unchanged. A missing group cache entry needs a DB read.
    if (
      fresh.needsRefresh ||
      joinedAt === undefined ||
      (fresh.member.lastActiveAt <= joinedAt && o.at > joinedAt)
    )
      return;
    if (o.nickname !== undefined && o.nickname !== (fresh.member.memberNickname ?? null)) return;
    if (!knownUser && o.username && !o.union && o.username !== fresh.member.username) return;
    if (!this.settings.refreshIntervalMs) return;
    o.member = undefined;
    // This fast path can accompany another write. Publish only once that write succeeds.
    return () => {
      fresh.activeAt = Math.max(fresh.activeAt, o.at);
      if (o.nickname !== undefined) fresh.cardAt = Math.max(fresh.cardAt, o.at);
    };
  }
  complete(key: string, row: GroupMemberRow & { removed_at: number | string | null }, at: number) {
    const pending = this.removing.get(key);
    if (pending !== undefined && at >= pending) this.removing.delete(key);
    const removed = row.removed_at == null ? undefined : Number(row.removed_at);
    const active =
      removed === undefined &&
      Number(row.last_active_at) >= this.clock.wallTime() - this.settings.ttlMs;
    const previous = this.synced.get(key);
    const entry = this.remember(key, active ? toGroupMember(row) : undefined, removed);
    if (active && previous) {
      entry.activeAt = Math.max(previous.activeAt, entry.activeAt);
      entry.cardAt = Math.max(previous.cardAt, entry.cardAt);
    }
    this.maybePrune();
  }
  needsAdmit(appId: string, groupId: string, userId: string, username?: string): boolean {
    if (!this.enabled) return false;
    const key = memberKey(appId, groupId, userId);
    return !!this.writes.get('m' + key) || this.changed(key, username);
  }
  private changed(key: string, username?: string) {
    const entry = this.cached(key);
    return (
      !entry?.member ||
      !this.settings.refreshIntervalMs ||
      (username !== undefined && entry.member.username !== username)
    );
  }
  private maybePrune(): void {
    if (this.settings.pruneIntervalMs <= 0) return;
    const nowMono = this.clock.monotonic();
    if (nowMono < this.nextPruneAt) return;
    this.nextPruneAt = nowMono + this.settings.pruneIntervalMs;
    for (const [key, entry] of this.synced) {
      if (nowMono - entry.syncedAt >= this.settings.ttlMs) this.forget(key);
    }
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    for (const [key, at] of this.removing) if (at < cutoff) this.removing.delete(key);
    this.pendingCutoff = Math.max(cutoff, this.pendingCutoff ?? cutoff);
    this.pruning ??= this.pruneDue();
  }

  private async pruneDue() {
    try {
      while (this.pendingCutoff !== undefined) {
        const cutoff = this.pendingCutoff;
        this.pendingCutoff = undefined;
        await this.store
          .pruneGroupMembers(cutoff)
          .catch((error: unknown) => this.reportPruneError(error));
      }
    } finally {
      this.pruning = undefined;
    }
  }

  // The v2-compatible driver shares the cache, ordering and pruning without accessing identity columns.
  observe(
    appId: string,
    groupId: string,
    userId: string,
    username?: string,
    lastActiveAt?: number,
  ): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    this.assertAvailable();
    addressId(appId);
    addressId(groupId);
    addressId(userId);
    const key = memberKey(appId, groupId, userId);
    const at = lastActiveAt ?? this.clock.wallTime();
    return this.writes.run(['m' + key], async () => {
      if (!this.changed(key, username)) return;
      await this.store.upsertGroupMember(appId, groupId, userId, username, at);
      const name = username ?? this.synced.get(key)?.member?.username;
      this.remember(key, {
        appId,
        groupId,
        userId,
        lastActiveAt: at,
        ...(name === undefined ? {} : { username: name }),
      });
      this.maybePrune();
    });
  }
  remove(appId: string, groupId: string, userId: string): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    this.assertAvailable();
    const key = memberKey(appId, groupId, userId);
    return this.writes.run(['m' + key], async () => {
      this.forget(key);
      await this.store.removeGroupMember(appId, groupId, userId);
    });
  }
  private display(member: GroupMember) {
    const displayName = memberDisplayName(member);
    return displayName ? Object.freeze({ ...member, displayName }) : member;
  }
  private filtering(target: GroupTarget) {
    if (!this.removing.size) return false;
    const prefix = memberKey(target.appId, target.groupId, '');
    for (const key of this.removing.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }
  private visible(target: GroupTarget, userId: string) {
    return !this.removing.has(memberKey(target.appId, target.groupId, userId));
  }
  override async list(
    target: GroupTarget,
    options?: GroupMemberListOptions,
  ): Promise<readonly GroupMember[]> {
    this.assertAvailable();
    assertGroupTarget(target);
    const { limit, offset } = resolveListOptions(options);
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    const filtering = this.filtering(target);
    const rows = await this.store.listGroupMembers(
      target.appId,
      target.groupId,
      cutoff,
      filtering ? undefined : limit,
      filtering ? undefined : offset,
    );
    const visible = rows.filter((row) => this.visible(target, row.userId));
    const page = filtering
      ? visible.slice(offset ?? 0, limit === undefined ? undefined : (offset ?? 0) + limit)
      : visible;
    return Object.freeze(page.map((m) => this.display(m)));
  }

  override async get(target: GroupTarget, userId: string): Promise<GroupMember | undefined> {
    this.assertAvailable();
    assertGroupTarget(target);
    addressId(userId);
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    if (!this.visible(target, userId)) return;
    const row = await this.store.getGroupMember(target.appId, target.groupId, userId, cutoff);
    return row && this.visible(target, userId) ? this.display(row) : undefined;
  }

  override async count(target: GroupTarget): Promise<number> {
    this.assertAvailable();
    assertGroupTarget(target);
    const cutoff = this.clock.wallTime() - this.settings.ttlMs;
    if (this.filtering(target)) return (await this.list(target)).length;
    return this.store.countGroupMembers(target.appId, target.groupId, cutoff);
  }

  drain(): Promise<void> {
    return this.pruning ?? Promise.resolve();
  }

  clear(): void {
    this.synced.clear();
    this.byGroup.clear();
    this.removing.clear();
    this.pendingCutoff = undefined;
    this.pruning = undefined;
  }
}
