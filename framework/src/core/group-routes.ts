import { GroupRoutes } from '../contracts.js';
import type { GroupTarget } from '../contracts.js';
import type { Persistence } from '../database/persistence.js';
import { FrameworkError } from './errors.js';
import { hasControlCharacters } from './utils.js';

export function isAddressId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Boolean(value.trim()) &&
    value.length <= 1024 &&
    !hasControlCharacters(value)
  );
}

export function addressId(value: unknown): asserts value is string {
  if (!isAddressId(value))
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid account or OpenID');
}

const routeKey = (appId: string, groupId: string): string => `${appId}\0${groupId}`;

export class PersistentGroupRoutes extends GroupRoutes {
  private readonly departures = new Map<string, number>();
  private readonly failedDepartures = new Map<string, number>();
  // Never revive stale persisted routes by evicting an unconfirmed departure.
  // On sustained storage failure, quarantine automatic routing for that account.
  private readonly unavailable = new Set<string>();
  suspend(appId: string, groupId: string, at: number) {
    const key = routeKey(appId, groupId);
    if (at >= (this.departures.get(key) ?? 0)) this.departures.set(key, at);
  }
  failedDeparture(appId: string, groupId: string, at: number) {
    const key = routeKey(appId, groupId);
    if (this.departures.get(key) !== at) return;
    this.departures.delete(key);
    if (this.failedDepartures.has(key) || this.failedDepartures.size < this.maxEntries) {
      this.failedDepartures.set(key, Math.max(at, this.failedDepartures.get(key) ?? 0));
    } else if (!this.unavailable.has(appId)) {
      this.unavailable.add(appId);
      this.onOverflow?.(appId);
    }
  }
  confirm(appId: string, groupId: string, at: number) {
    const key = routeKey(appId, groupId);
    if (at >= (this.departures.get(key) ?? Infinity)) this.departures.delete(key);
    if (at >= (this.failedDepartures.get(key) ?? Infinity)) this.failedDepartures.delete(key);
  }
  suspended(appId: string, groupId: string) {
    const key = routeKey(appId, groupId);
    return (
      this.unavailable.has(appId) || this.departures.has(key) || this.failedDepartures.has(key)
    );
  }
  private readonly observed = new Map<string, { promise: Promise<void>; ready: boolean }>();
  constructor(
    private readonly store: Persistence,
    private readonly configured: ReadonlySet<string>,
    private readonly available: () => boolean,
    private readonly maxEntries: number,
    private readonly onOverflow?: (appId: string) => void,
  ) {
    super();
  }
  private assertAvailable(): void {
    if (!this.available())
      throw new FrameworkError('INVALID_STATE', 'Group routes are not available');
  }
  private touch(key: string): { promise: Promise<void>; ready: boolean } | undefined {
    const entry = this.observed.get(key);
    if (entry) {
      this.observed.delete(key);
      this.observed.set(key, entry);
    }
    return entry;
  }
  hasObserved(appId: string, groupId: string): boolean {
    return this.touch(routeKey(appId, groupId)) !== undefined;
  }
  hasLearned(appId: string, groupId: string): boolean {
    return this.touch(routeKey(appId, groupId))?.ready === true;
  }
  async observe(appId: string, groupId: string): Promise<void> {
    this.assertAvailable();
    addressId(appId);
    addressId(groupId);
    const key = routeKey(appId, groupId);
    const previous = this.touch(key);
    if (previous) return previous.promise;
    // Only successful writes are cached. Lookup/selection always consults persistence.
    const write = this.store.observe(appId, groupId);
    if (this.observed.size >= this.maxEntries)
      this.observed.delete(this.observed.keys().next().value!);
    const entry = { promise: write, ready: false };
    this.observed.set(key, entry);
    try {
      await write;
      entry.ready = true;
    } catch (error) {
      if (this.observed.get(key) === entry) this.observed.delete(key);
      throw error;
    }
  }
  override async list(groupId: string): Promise<readonly GroupTarget[]> {
    this.assertAvailable();
    addressId(groupId);
    return (await this.store.candidates(groupId))
      .filter((app) => !this.suspended(app, groupId))
      .map((appId) => ({
        scene: 'group' as const,
        appId,
        groupId,
      }));
  }
  override async resolve(groupId: string): Promise<GroupTarget> {
    this.assertAvailable();
    addressId(groupId);
    const { explicit: bound, candidates: all } = await this.store.lookup(groupId);
    const candidates = all.filter((app) => !this.suspended(app, groupId));
    if (bound !== undefined && !this.suspended(bound, groupId))
      return { scene: 'group', appId: bound, groupId };
    if (!candidates.length)
      throw new FrameworkError('ROUTE_NOT_FOUND', 'No recorded bot address for this group OpenID');
    if (candidates.length !== 1)
      throw new FrameworkError(
        'ROUTE_AMBIGUOUS',
        'Group OpenID has multiple recorded accounts; specify appId or bind a route',
      );
    return { scene: 'group', appId: candidates[0]!, groupId };
  }
  override async bind(target: GroupTarget): Promise<void> {
    this.assertAvailable();
    addressId(target.appId);
    addressId(target.groupId);
    if (target.scene !== 'group' || !this.configured.has(target.appId))
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'Binding requires a configured bot and group address',
      );
    await this.store.bind(target.appId, target.groupId);
  }
  override async unbind(groupId: string): Promise<void> {
    this.assertAvailable();
    addressId(groupId);
    await this.store.unbind(groupId);
  }
  clear(): void {
    this.departures.clear();
    this.failedDepartures.clear();
    this.unavailable.clear();
    this.observed.clear();
  }
}
