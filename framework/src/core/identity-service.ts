import { IdentityService } from '../contracts.js';
import type {
  UserAddress,
  UserIdentityAddress,
  GroupIdentityAddress,
  UserAddressFilter,
  IdentityAddressFilter,
  UserInfo,
  GroupInfo,
  GroupTarget,
  GroupConfirmationOptions,
  ConfirmedGroupIdentity,
  GroupDeparture,
  QQClient,
} from '../contracts.js';
import { effectiveEventTime, type NormalizedEvent } from '../qq/normalize.js';
import type { ApplicationSettings } from './runtime-config.js';
import type { Clock } from './clock.js';
import type { Persistence } from '../database/persistence.js';
import { IdentityStore, IdentityConflict } from '../database/identity-store.js';
import type { Observation, UserRecord, GroupRecord } from '../database/identity-store.js';
import { assertGroupTarget, memberKey } from './group-members.js';
import type { PersistentGroupMembers, AddressWrites } from './group-members.js';
import type { PersistentGroupRoutes } from './group-routes.js';
import { addressId } from './group-routes.js';
import { keys } from './config-validation.js';
import { assertIdentityList, assertUserAddress } from './identity-domain.js';
import { FrameworkError, GroupIdentityError } from './errors.js';
import { GroupLifecycleStore } from '../database/group-lifecycle.js';
import { assertChangeTime, isQQUnionOpenId, verifyGroupIdentity } from '../qq/group-identity.js';
import { memberDisplayName } from './identity.js';
import { bounded, isRecord, hasControlCharacters } from './utils.js';

const groupEvents = new Set([
  'GROUP_ADD_ROBOT',
  'GROUP_DEL_ROBOT',
  'GROUP_MEMBER_ADD',
  'GROUP_MEMBER_REMOVE',
  'GROUP_BOT_RECV_SCOPE_CHANGE',
  'GROUP_BOT_PROACTIVE_MSG_CHANGE',
  'GROUP_BOT_PERMISSION_CHANGE',
  'GROUP_MEMBER_ROLE_CHANGE',
]);
function text(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024 || hasControlCharacters(value)) return;
  return value.trim() || undefined;
}
// QQ uses hex IDs. Keep opaque addresses supported for other transports and fixtures.
const qqId = /^[0-9a-f]{32}$/iu;
function unionId(openid: string | undefined, value: unknown) {
  const union = text(value);
  if (!openid || !union || /^0+$/u.test(openid) || /^0+$/u.test(union) || union === openid) return;
  if (qqId.test(openid) && !isQQUnionOpenId(openid, union)) return;
  return union;
}

function disagree(a: unknown, b: unknown) {
  const left = text(a);
  const right = text(b);
  return !!left && !!right && left !== right;
}
function internal(value: number | string) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new RangeError('Invalid internal identity ID');
  return id;
}
function identityIds(ids: readonly number[]) {
  assertIdentityList(ids);
  const result = new Set<number>();
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id < 1) throw new RangeError('Invalid internal identity ID');
    result.add(id);
  }
  return [...result];
}
export function conflictingRemoval(data: unknown) {
  return (
    isRecord(data) &&
    (disagree(data.group_id, data.group_openid) ||
      disagree(data.member_openid, data.group_member_openid))
  );
}
function observation(
  appId: string,
  domain: string,
  e: NormalizedEvent,
  members: boolean,
): Observation | undefined {
  if (e.kind === 'button' || !isRecord(e.raw.d)) return;
  const { t, d } = e.raw;
  if (e.kind === 'event' && !groupEvents.has(t)) return;
  const lifecycle = e.kind === 'event' ? e.groupLifecycle : undefined;
  if ((t === 'GROUP_ADD_ROBOT' || t === 'GROUP_DEL_ROBOT') && !lifecycle) return;
  const author = e.kind === 'message' && isRecord(d.author) ? d.author : undefined;
  const member = t === 'GROUP_MEMBER_ADD' || t === 'GROUP_MEMBER_REMOVE';
  const scene = e.kind === 'message' ? e.target.scene : 'group';
  if (!lifecycle && scene === 'group' && disagree(d.group_id, d.group_openid)) return;
  if (member && disagree(d.member_openid, d.group_member_openid)) return;
  if (
    author &&
    (disagree(author.id, scene === 'group' ? author.member_openid : author.user_openid) ||
      disagree(author.union_openid, d.union_openid))
  )
    return;
  const groupId =
    e.kind === 'message'
      ? e.target.scene === 'group'
        ? text(e.target.groupId)
        : undefined
      : (lifecycle?.groupId ?? text(d.group_id) ?? text(d.group_openid));
  if (scene === 'group' && !groupId) return;
  const userId = member
    ? (text(d.member_openid) ?? text(d.group_member_openid))
    : e.kind === 'message' && !author?.bot
      ? text(e.userId)
      : undefined;
  return {
    appId,
    domain,
    scene,
    groupId,
    userId,
    at: lifecycle?.at ?? effectiveEventTime(d.timestamp, e.receivedAt),
    groupUnion: unionId(groupId, d.union_group_openid),
    active: lifecycle ? lifecycle.kind === 'join' : undefined,
    union: unionId(userId, text(author?.union_openid) ?? d.union_openid),
    username: userId ? text(author?.username) : undefined,
    nickname:
      groupId && userId && typeof author?.member_nickname === 'string'
        ? (text(author.member_nickname) ?? null)
        : undefined,
    member:
      members && groupId && userId && t !== 'GROUP_MEMBER_ADD'
        ? t === 'GROUP_MEMBER_REMOVE'
          ? 'remove'
          : 'observe'
        : undefined,
  };
}

type Entry<T> = { value: T; expires: number };
class Cache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  constructor(
    private readonly clock: Clock,
    private readonly capacity: number,
    private readonly ttl: number,
  ) {}
  clear() {
    this.entries.clear();
  }
  delete(key: string) {
    this.entries.delete(key);
  }
  get(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expires <= this.clock.monotonic()) {
      this.entries.delete(key);
      return;
    }
    return entry;
  }
  set(key: string, value: T) {
    this.entries.delete(key);
    if (this.entries.size >= this.capacity) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { value, expires: this.clock.monotonic() + this.ttl });
  }
}
interface Profile {
  name: string | undefined;
  at: number;
}
interface Address {
  id?: number;
  union?: string;
  local?: Profile;
}
interface GroupAddress {
  id?: number;
  union?: string;
  active: boolean;
  changedAt: number;
}
const userKey = (a: UserAddress) => [a.appId, a.scene, a.openid].join('\0');
const groupKey = (appId: string, groupId: string) => appId + '\0' + groupId;
function groupAddress(row: GroupRecord | undefined): GroupAddress {
  return {
    changedAt: Number(row?.state_changed_at ?? 0),
    active: row ? Boolean(row.active) : true,
    ...(row?.identity_id != null && row.union_group_openid
      ? { id: internal(row.identity_id), union: row.union_group_openid }
      : {}),
  };
}

export class PersistentIdentity extends IdentityService {
  private closed = false;
  private readonly db: IdentityStore;
  private readonly lifecycle: GroupLifecycleStore;
  private readonly addresses: Cache<Address>;
  private readonly profiles: Cache<Profile>;
  private readonly groups: Cache<GroupAddress>;
  private readonly reads = new Set<Promise<unknown>>();
  private readonly stats = { learned: 0, cacheHits: 0, conflicts: 0, timeouts: 0, degraded: 0 };
  constructor(
    private readonly settings: ApplicationSettings['identity'],
    store: Persistence,
    private readonly members: PersistentGroupMembers,
    private readonly writes: AddressWrites,
    private readonly routes: PersistentGroupRoutes,
    private readonly clock: Clock,
    private readonly warn: () => void,
    private readonly clientFor: (appId: string) => QQClient,
  ) {
    super();
    this.db = new IdentityStore(store);
    this.lifecycle = new GroupLifecycleStore(store);
    const ttl = Math.min(21600000, settings.refreshIntervalMs || 21600000);
    this.addresses = new Cache(clock, settings.maxCacheEntries, ttl);
    this.profiles = new Cache(clock, settings.maxCacheEntries, ttl);
    this.groups = new Cache(clock, settings.maxCacheEntries, ttl);
  }
  get enabled() {
    return this.settings.enabled;
  }
  get lookupTimeoutMs() {
    return this.settings.lookupTimeoutMs;
  }
  recordTimeout() {
    this.stats.timeouts++;
  }
  snapshot() {
    return Object.freeze({ ...this.stats });
  }
  close() {
    this.closed = true;
    this.addresses.clear();
    this.profiles.clear();
    this.groups.clear();
  }
  private assertOpen() {
    if (this.closed) throw new FrameworkError('INVALID_STATE', 'Identity service is closed');
  }
  async verify() {
    if (this.enabled) await this.db.verify(this.settings.domains);
  }
  async drain() {
    await Promise.allSettled([this.writes.drain(), ...this.reads]);
  }

  private remember(key: string, row: UserRecord | undefined, local?: Profile) {
    if (!row) {
      this.addresses.set(key, local ? { local } : {});
      return;
    }
    const id = internal(row.identity_id);
    const profile = { name: row.username ?? undefined, at: Number(row.username_updated_at) };
    const previous = this.profiles.get(String(id));
    if (!previous || profile.at >= previous.value.at) this.profiles.set(String(id), profile);
    this.addresses.set(key, { id, union: row.union_openid });
  }
  private profile(address: Address | undefined) {
    return address?.id ? this.profiles.get(String(address.id))?.value : address?.local;
  }

  private keys(o: Observation) {
    const keys: string[] = [];
    const m = this.members.key(o);
    if (m) keys.push('m' + m);
    if (o.groupId) {
      const key = groupKey(o.appId, o.groupId);
      const known = this.groups.get(key)?.value;
      if (o.active !== undefined || (!known?.id && o.groupUnion) || this.writes.get('g' + key))
        keys.push('g' + key);
    }
    if (o.userId) {
      const key = userKey({ appId: o.appId, scene: o.scene, openid: o.userId });
      const known = this.addresses.get(key)?.value;
      if (
        !known ||
        (o.union !== undefined && o.union !== known.union) ||
        (o.username !== undefined && this.profile(known)?.name !== o.username) ||
        this.writes.get('u' + key)
      )
        keys.push('u' + key);
    }
    return keys;
  }

  // Advance observation times even on the fast path. The synchronization deadline never slides.
  private plan(o: Observation) {
    const g = o.groupId ? this.groups.get(groupKey(o.appId, o.groupId))?.value : undefined;
    const a = o.userId
      ? this.addresses.get(userKey({ appId: o.appId, scene: o.scene, openid: o.userId }))?.value
      : undefined;
    const profile = this.profile(a);
    if (
      (a?.union && o.union && a.union !== o.union) ||
      (g?.union && o.groupUnion && g.union !== o.groupUnion)
    )
      throw new IdentityConflict();
    const refresh = !this.settings.refreshIntervalMs;
    const changes = { ...o };
    if (g && o.active === undefined && !refresh && (!o.groupUnion || g.union === o.groupUnion))
      changes.groupUnion = undefined;
    changes.readGroup = !!o.groupId && !g && !o.groupUnion && o.active === undefined;
    if (a && !refresh && a.union === o.union) changes.union = undefined;
    changes.readUser = !!o.userId && (!a || (!!a.id && !profile)) && !changes.union;
    let unchangedLocal = false;
    if (changes.union && a?.local) {
      if (a.local.name && (!changes.username || a.local.at > o.at)) {
        changes.username = a.local.name;
        changes.usernameAt = a.local.at;
      }
    } else if (profile && changes.username) {
      if (o.at < profile.at) changes.username = undefined;
      else if (changes.username === profile.name && !refresh) {
        // A local name can still differ in another group's member row.
        unchangedLocal = !a?.id && o.member === 'observe';
        if (!unchangedLocal) changes.username = undefined;
      }
    }
    const advance = this.members.plan(changes, !!a?.id, g?.active ? g.changedAt : undefined);
    if (unchangedLocal && !changes.member) changes.username = undefined;
    if (
      changes.union ||
      changes.groupUnion ||
      changes.member ||
      changes.active !== undefined ||
      changes.readGroup ||
      changes.readUser ||
      changes.username
    )
      return { changes, advance };
    advance?.();
    if (profile && o.username === profile.name) profile.at = Math.max(profile.at, o.at);
  }
  needsObservation(appId: string, e: NormalizedEvent) {
    const o = observation(appId, this.settings.domains.get(appId)!, e, this.members.enabled);
    if (!o) return false;
    if (this.keys(o).some((k) => this.writes.get(k) !== undefined)) return true;
    try {
      return !!this.plan(o);
    } catch {
      return true;
    }
  }
  private async persist(o: Observation, change: Observation) {
    const { appId, groupId, userId, scene } = o;
    const saved = await this.db.save(change, this.members.ttlMs);
    this.stats.learned++;
    if (userId) {
      const key = userKey({ appId, scene, openid: userId });
      const previous = this.addresses.get(key)?.value;
      const profile = this.profile(previous);
      if (saved.user || change.readUser || change.username || change.union) {
        const at = change.usernameAt ?? o.at;
        const local =
          change.username && at >= (previous?.local?.at ?? 0)
            ? { name: change.username, at }
            : previous?.local;
        this.remember(key, saved.user, local);
      }
      if (profile && o.username === profile.name) profile.at = Math.max(profile.at, o.at);
    }
    if (groupId && (saved.group || change.readGroup)) {
      const key = groupKey(appId, groupId);
      const current = groupAddress(saved.group);
      const previous = this.groups.get(key)?.value;
      if (!previous || (current.changedAt >= previous.changedAt && (current.id || !previous.id)))
        this.groups.set(key, current);
      if (change.active !== undefined) this.routes.confirm(appId, groupId, current.changedAt);
    }
    const m = this.members.key(change);
    if (m && saved.member) this.members.complete(m, saved.member, o.at);
  }
  private async write(o: Observation) {
    const strip = (overrides?: Pick<Observation, 'member' | 'at'>): Observation => ({
      ...o,
      ...overrides,
      union: undefined,
      groupUnion: undefined,
      username: undefined,
      nickname: undefined,
    });
    // An interrupted removal must clear durable state before the next message can revive membership.
    const pending = this.members.pendingDeparture(o);
    if (o.member === 'observe' && pending !== undefined && o.at > pending) {
      const revoke = strip({ member: 'remove', at: pending });
      await this.persist(revoke, revoke);
    }
    try {
      const plan = this.plan(o);
      if (plan) {
        await this.persist(o, plan.changes);
        plan.advance?.();
      } else this.stats.cacheHits++;
    } catch (error) {
      if (!(error instanceof IdentityConflict)) throw error;
      this.stats.conflicts++;
      this.warn();
      // The platform address can revoke a membership even when the supplied mapping is rejected.
      if (o.member === 'remove' || o.active === false) {
        const revoke = strip();
        this.members.plan(revoke);
        if (revoke.member || revoke.active === false) await this.persist(revoke, revoke);
        return;
      }
      throw error;
    }
  }
  private enqueue(o: Observation) {
    this.members.invalidate(o);
    if (
      o.groupId &&
      o.active === false &&
      o.at >= (this.groups.get(groupKey(o.appId, o.groupId))?.value.changedAt ?? 0)
    )
      this.routes.suspend(o.appId, o.groupId, o.at);
    return this.writes.run(this.keys(o), () => this.write(o));
  }
  private async removePeers(o: Observation) {
    // Resolve from committed bindings only. Release the source queue before
    // taking peer queues so simultaneous removals cannot wait on each other.
    const peers = await this.db.memberPeers(o);
    const writes = await Promise.allSettled(
      peers.map(({ app_id, group_id, openid }) =>
        this.enqueue({
          ...o,
          appId: app_id,
          groupId: group_id,
          userId: openid,
          groupUnion: undefined,
          union: undefined,
        }),
      ),
    );
    if (writes.some((result) => result.status === 'rejected')) this.stats.degraded++;
  }
  private async readUser(a: UserAddress) {
    const key = userKey(a);
    const old = this.addresses.get(key);
    if (old && (!old.value.id || this.profile(old.value))) {
      this.stats.cacheHits++;
      return;
    }
    const row = await this.db.user(a, this.settings.domains.get(a.appId)!);
    if (this.addresses.get(key) === old) this.remember(key, row);
  }
  private async readGroup(appId: string, groupId: string) {
    const key = groupKey(appId, groupId);
    if (this.groups.get(key)) {
      this.stats.cacheHits++;
      return;
    }
    const row = await this.db.group(appId, groupId, this.settings.domains.get(appId)!);
    if (!this.groups.get(key)) this.groups.set(key, groupAddress(row));
  }
  private async lookup(a: UserAddress, groupId: string | undefined, deadline: number) {
    const jobs: Promise<void>[] = [];
    const after = async (key: string, read: () => Promise<void>) => {
      const writing = this.writes.get(key);
      if (writing) await writing;
      await read();
    };
    jobs.push(after('u' + userKey(a), () => this.readUser(a)));
    if (groupId) {
      const g = groupKey(a.appId, groupId);
      if (!this.routes.suspended(a.appId, groupId))
        jobs.push(after('g' + g, () => this.readGroup(a.appId, groupId)));
      if (this.members.enabled)
        jobs.push(
          after('m' + memberKey(a.appId, groupId, a.openid), () =>
            this.members.load(a.appId, groupId, a.openid),
          ),
        );
    }
    const work = Promise.allSettled(jobs).then((results) => {
      if (results.some((r) => r.status === 'rejected')) this.stats.degraded++;
    });
    this.reads.add(work);
    const done = () => this.reads.delete(work);
    work.then(done, done);
    try {
      await bounded(work, deadline, undefined, this.clock);
    } catch {
      this.stats.timeouts++;
    }
  }
  private user(a: UserAddress): UserInfo {
    const address = this.addresses.get(userKey(a))?.value;
    const name = this.profile(address)?.name;
    return Object.freeze({
      id: a.openid,
      ...(address?.id && address.union
        ? { identityId: address.id, unionOpenId: address.union }
        : {}),
      ...(name ? { username: name, displayName: name } : {}),
    });
  }
  private group(appId: string, id: string): GroupInfo {
    const g = this.groups.get(groupKey(appId, id))?.value;
    return Object.freeze({
      id,
      ...(g?.active && g.id && g.union && !this.routes.suspended(appId, id)
        ? { identityId: g.id, unionOpenId: g.union }
        : {}),
    });
  }
  async prepare(appId: string, event: NormalizedEvent, deadline: number) {
    const o = observation(appId, this.settings.domains.get(appId)!, event, this.members.enabled);
    let rejected = false;
    if (o) {
      try {
        await this.enqueue(o);
        if (o.member === 'remove') await this.removePeers(o);
      } catch (error) {
        rejected = true;
        if (o.active === false && o.groupId) this.routes.failedDeparture(o.appId, o.groupId, o.at);
        if (!(error instanceof IdentityConflict)) this.stats.degraded++;
      }
    }
    if (event.kind === 'event') return;
    const a = { appId, scene: event.target.scene, openid: event.userId };
    const groupId = event.target.scene === 'group' ? event.target.groupId : undefined;
    const original = event.identity.user;
    if (event.kind === 'button' || rejected || (!o && !original.bot))
      await this.lookup(
        a,
        groupId,
        Math.min(deadline, this.clock.monotonic() + this.lookupTimeoutMs),
      );
    const user: UserInfo = original.bot ? { id: original.id } : this.user(a);
    const member =
      groupId && this.members.enabled
        ? this.members.cached(memberKey(appId, groupId, event.userId))?.member
        : undefined;
    // Bot and contradictory alias payloads are never identity observations.
    // Keep their event-only labels without teaching them to other addresses.
    const eventOnly =
      original.bot || (!o && event.kind === 'message' && !user.identityId && !member);
    const nickname = eventOnly
      ? original.memberNickname
      : this.members.enabled
        ? member?.memberNickname
        : rejected
          ? undefined
          : o?.nickname;
    const username = eventOnly ? original.username : (user.username ?? member?.username);
    const displayName = memberDisplayName({
      ...(nickname ? { memberNickname: nickname } : {}),
      ...(username ? { username } : {}),
    });
    const cleared = !rejected && o?.nickname === null && !displayName;
    event.identity = Object.freeze({
      user: Object.freeze({
        ...user,
        ...(eventOnly && username ? { username } : {}),
        ...(original.avatar ? { avatar: original.avatar } : {}),
        ...(original.bot === undefined ? {} : { bot: original.bot }),
        ...(original.memberRole === undefined ? {} : { memberRole: original.memberRole }),
        ...(nickname ? { memberNickname: nickname } : {}),
        ...(displayName || cleared ? { displayName: displayName ?? '' } : {}),
      }),
      ...(groupId ? { group: this.group(appId, groupId) } : {}),
    });
  }
  private groupDomain(target: GroupTarget) {
    this.assertOpen();
    assertGroupTarget(target);
    const domain = this.settings.domains.get(target.appId);
    if (!this.enabled || !domain)
      throw new FrameworkError(
        'INVALID_STATE',
        'Group identity requires an enabled, configured account',
      );
    return domain;
  }

  override async confirmGroup(
    target: GroupTarget,
    options: GroupConfirmationOptions = {},
  ): Promise<ConfirmedGroupIdentity> {
    const domain = this.groupDomain(target);
    const { appId, groupId } = target;
    const { joinedAt, ...request } = options;
    if (joinedAt !== undefined) assertChangeTime(joinedAt);
    request.signal?.throwIfAborted();
    const key = 'g' + groupKey(appId, groupId);
    await this.writes.get(key);
    const row = await this.db.group(appId, groupId, domain);
    const current = groupAddress(row);
    if (
      !row ||
      !current.active ||
      this.routes.suspended(appId, groupId) ||
      (joinedAt !== undefined && current.changedAt !== joinedAt)
    )
      throw new GroupIdentityError('stale');
    // Do not keep a transaction or the address queue open during QQ I/O.
    const proof = await verifyGroupIdentity(
      { scene: 'group', appId, groupId },
      current.changedAt || null,
      this.clientFor,
      request,
    );
    return this.writes.run([key], async () => {
      this.assertOpen();
      request.signal?.throwIfAborted();
      if (this.routes.suspended(appId, groupId)) throw new GroupIdentityError('stale');
      const saved = await this.lifecycle.confirm(domain, proof);
      this.invalidateGroupActivity(proof.target);
      return saved;
    });
  }

  override async recordGroupDeparture(
    target: GroupTarget,
    leftAt: number,
  ): Promise<GroupDeparture> {
    const domain = this.groupDomain(target);
    assertChangeTime(leftAt);
    const address = { scene: 'group' as const, appId: target.appId, groupId: target.groupId };
    return this.writes.run(['g' + groupKey(address.appId, address.groupId)], async () => {
      this.assertOpen();
      const result = await this.lifecycle.depart(domain, address, leftAt);
      this.invalidateGroupActivity(address);
      return result;
    });
  }

  override async recordGroupPresence(target: GroupTarget, checkedAt: number): Promise<boolean> {
    const domain = this.groupDomain(target);
    assertChangeTime(checkedAt);
    const address = { scene: 'group' as const, appId: target.appId, groupId: target.groupId };
    return this.writes.run(['g' + groupKey(address.appId, address.groupId)], async () => {
      this.assertOpen();
      if (this.routes.suspended(address.appId, address.groupId)) return false;
      const restored = await this.lifecycle.restore(domain, address, checkedAt);
      if (restored) this.invalidateGroupActivity(address);
      return restored;
    });
  }

  override invalidateGroupActivity(target: GroupTarget) {
    this.assertOpen();
    assertGroupTarget(target);
    if (this.enabled && this.settings.domains.has(target.appId)) {
      // External lifecycle checks may also have changed the durable address.
      this.groups.delete(groupKey(target.appId, target.groupId));
      this.members.resetActivity(target);
    }
  }
  override async getUser(appId: string, scene: UserAddress['scene'], openid: string) {
    this.assertOpen();
    if (!this.enabled || !this.settings.domains.has(appId)) return;
    const a = { appId, scene, openid };
    await this.readUser(a);
    const user = this.user(a);
    return user.identityId ? user : undefined;
  }
  override async getGroup(appId: string, openid: string) {
    this.assertOpen();
    if (!this.enabled || !this.settings.domains.has(appId)) return;
    await this.readGroup(appId, openid);
    const group = this.group(appId, openid);
    return group.identityId ? group : undefined;
  }
  private accounts(filter: IdentityAddressFilter, kind: 'user' | 'group') {
    keys(
      filter,
      kind === 'user' ? ['appIds', 'scene'] : ['appIds'],
      'identity address filter',
      'HANDLER_CONTRACT',
    );
    // Collections and class instances can have no enumerable keys and look like an empty filter.
    const prototype: unknown = Object.getPrototypeOf(filter);
    if (prototype !== Object.prototype && prototype !== null)
      throw new FrameworkError('HANDLER_CONTRACT', 'Expected a plain identity address filter');
    if (!Object.hasOwn(filter, 'appIds')) return this.settings.domains;
    const { appIds } = filter;
    assertIdentityList(appIds);
    const result = new Map<string, string>();
    for (const appId of appIds) {
      addressId(appId);
      const domain = this.settings.domains.get(appId);
      if (domain) result.set(appId, domain);
    }
    return result;
  }
  private async userBatch(
    selection: { ids: readonly number[] } | { addresses: readonly UserAddress[] },
    filter: UserAddressFilter = {},
  ): Promise<readonly UserIdentityAddress[]> {
    const domains = this.accounts(filter, 'user');
    if (Object.hasOwn(filter, 'scene') && filter.scene !== 'group' && filter.scene !== 'private')
      throw new FrameworkError('HANDLER_CONTRACT', 'Invalid user address scene');
    if (
      !this.enabled ||
      !domains.size ||
      !('ids' in selection ? selection.ids : selection.addresses).length
    )
      return Object.freeze([]);
    const rows = await this.db.users(domains, selection, filter.scene);
    return Object.freeze(
      rows.map((r) =>
        Object.freeze({
          appId: r.app_id,
          scene: r.scene,
          openid: r.openid,
          identityId: internal(r.identity_id),
          unionOpenId: r.union_openid,
          ...(r.username ? { username: r.username } : {}),
        }),
      ),
    );
  }
  private async groupBatch(
    selection: { ids: readonly number[] } | { addresses: readonly GroupTarget[] },
    filter: IdentityAddressFilter = {},
  ): Promise<readonly GroupIdentityAddress[]> {
    const domains = this.accounts(filter, 'group');
    if (
      !this.enabled ||
      !domains.size ||
      !('ids' in selection ? selection.ids : selection.addresses).length
    )
      return Object.freeze([]);
    const rows = await this.db.groups(domains, selection);
    return Object.freeze(
      rows
        .filter((r) => !this.routes.suspended(r.app_id, r.group_id))
        .map((r) =>
          Object.freeze({
            appId: r.app_id,
            scene: 'group' as const,
            groupId: r.group_id,
            identityId: internal(r.identity_id),
            unionOpenId: r.union_group_openid,
            active: true,
            changedAt: r.state_changed_at === null ? null : Number(r.state_changed_at),
            routeLearned: !!r.route_learned,
          }),
        ),
    );
  }
  override async getUsers(addresses: readonly UserAddress[]) {
    this.assertOpen();
    assertIdentityList(addresses);
    const keys = Array.from(addresses, (a) => {
      assertUserAddress(a);
      return userKey(a);
    });
    const rows = await this.userBatch({ addresses });
    const found = new Map(rows.map((row) => [userKey(row), row]));
    return Object.freeze(keys.map((key) => found.get(key)));
  }
  override async getGroups(targets: readonly GroupTarget[]) {
    this.assertOpen();
    assertIdentityList(targets);
    const keys = Array.from(targets, (t) => {
      assertGroupTarget(t);
      return groupKey(t.appId, t.groupId);
    });
    const rows = await this.groupBatch({ addresses: targets });
    const found = new Map(rows.map((row) => [groupKey(row.appId, row.groupId), row]));
    return Object.freeze(keys.map((key) => found.get(key)));
  }
  override async getUserAddressesByIds(ids: readonly number[], filter?: UserAddressFilter) {
    this.assertOpen();
    return this.userBatch({ ids: identityIds(ids) }, filter);
  }
  override async getGroupAddressesByIds(ids: readonly number[], filter?: IdentityAddressFilter) {
    this.assertOpen();
    return this.groupBatch({ ids: identityIds(ids) }, filter);
  }
  override async getUserAddresses(id: number) {
    const rows = await this.getUserAddressesByIds([id]);
    return Object.freeze(
      rows.map(({ appId, scene, openid }) => Object.freeze({ appId, scene, openid })),
    );
  }
  override async getGroupAddresses(id: number) {
    const rows = await this.getGroupAddressesByIds([id]);
    return Object.freeze(
      rows.map(({ appId, scene, groupId }) => Object.freeze({ appId, scene, groupId })),
    );
  }
}
