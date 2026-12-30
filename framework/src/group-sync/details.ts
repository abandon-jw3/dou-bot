import { setTimeout as wait } from 'node:timers/promises';
import type { BotManager, GroupBasicInfo, GroupTarget } from '../contracts.js';
import { systemClock as clock } from '../core/clock.js';
import { isAddressId } from '../core/group-routes.js';
import { bounded } from '../core/utils.js';
import { classifyQQError } from '../qq/error-classification.js';
import { availableClient } from './state-queue.js';

export interface GroupDetailsSource {
  readonly appId: string;
  readonly groupId: string;
  /** Opaque membership revision. A changed revision skips both cached and pending results. */
  readonly changedAt?: string | number | null;
}

export interface GroupDetailsRequest {
  /** Key in the returned map. Never used on its own as a cache key. */
  readonly key: string;
  readonly unionGroupOpenId?: string | null;
  readonly sources: readonly GroupDetailsSource[];
}

export interface GroupDetails {
  readonly groupName: string;
  readonly memberCount: number;
}

export interface GroupDetailsResult {
  readonly values: ReadonlyMap<string, GroupDetails>;
  /** A caller checking membership before this call can use this to decide when to recheck it. */
  readonly waited: boolean;
}

interface Entry {
  sources: readonly GroupDetailsSource[];
  attemptedAt: number;
  details?: GroupDetails;
  until: number;
  next: number;
}

interface Pending {
  source: GroupDetailsSource;
  controller: AbortController;
  result: Promise<GroupBasicInfo | undefined>;
  waiters: number;
}

const MAX_GROUPS = 1024;
const MAX_PENDING = 16;
const PAGE_TIMEOUT = 5000;
const REQUEST_TIMEOUT = 1800;
const SPACING = 40;

function matches(source: GroupDetailsSource, target: GroupTarget) {
  return source.appId === target.appId && source.groupId === target.groupId;
}

function revision({ appId, groupId, changedAt }: GroupDetailsSource) {
  return [appId, groupId, changedAt];
}

/** Strictly display-only. Never expose an owner ID or return an identity proof from this cache. */
export class GroupInfoLoader {
  private readonly cache = new Map<string, Entry>();
  private readonly pending = new Map<string, Pending>();
  private readonly nextRequest = new Map<string, number>();
  private readonly cooldown = new Map<string, number>();
  private readonly shutdown = new AbortController();

  constructor(
    private readonly bots: Pick<BotManager, 'get'>,
    private readonly ttlMs: number,
  ) {}

  async load(
    groups: readonly GroupDetailsRequest[],
    signal?: AbortSignal,
  ): Promise<GroupDetailsResult> {
    const values = new Map<string, GroupDetails>();
    const misses = [];
    const now = clock.monotonic();
    for (const { key, unionGroupOpenId = null, sources } of groups) {
      // Read each field once, including addresses supplied by class getters.
      const addresses = sources.map(({ appId, groupId, changedAt = null }) => ({
        appId,
        groupId,
        changedAt,
      }));
      const id = JSON.stringify([unionGroupOpenId, addresses]);
      const entry = this.cache.get(id);
      if (entry && entry.until > now) {
        if (entry.details) values.set(key, entry.details);
      } else if (addresses.length) {
        const group = { key, unionGroupOpenId, sources: addresses };
        misses.push({ group, id, attempted: entry?.attemptedAt ?? 0 });
      }
    }
    if (!misses.length || signal?.aborted || this.shutdown.signal.aborted)
      return { values, waited: false };

    // Prioritize entries which did not get a turn on the previous page.
    misses.sort((a, b) => a.attempted - b.attempted);
    const queue = misses.values();
    const signals = [this.shutdown.signal, AbortSignal.timeout(PAGE_TIMEOUT)];
    if (signal) signals.push(signal);
    const limit = AbortSignal.any(signals);
    const worker = async () => {
      for (const { group, id } of queue) {
        if (limit.aborted) break;
        const details = await this.lookup(group, id, limit);
        if (details && !limit.aborted) values.set(group.key, details);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, misses.length) }, worker));
    return { values, waited: true };
  }

  invalidate(target: GroupTarget) {
    for (const [id, entry] of this.cache) {
      if (entry.sources.some((source) => matches(source, target))) this.cache.delete(id);
    }
    for (const [id, active] of this.pending) {
      if (matches(active.source, target)) {
        this.pending.delete(id);
        active.controller.abort();
      }
    }
  }

  stop() {
    this.shutdown.abort();
    for (const active of this.pending.values()) active.controller.abort();
    this.pending.clear();
    this.cache.clear();
    this.cooldown.clear();
    this.nextRequest.clear();
  }

  private async lookup(group: GroupDetailsRequest, id: string, limit: AbortSignal) {
    const { sources } = group;
    const entry: Entry = this.cache.get(id) ?? {
      sources,
      attemptedAt: 0,
      until: 0,
      next: 0,
    };
    if (entry.until > clock.monotonic()) return entry.details;
    const start = entry.next;
    let attempts = 0;
    for (let offset = 0; offset < sources.length && attempts < 2 && !limit.aborted; offset++) {
      const i = (start + offset) % sources.length;
      const source = sources[i]!;
      const { appId, groupId } = source;
      if (
        !isAddressId(appId) ||
        !isAddressId(groupId) ||
        (this.cooldown.get(appId) ?? 0) > clock.monotonic()
      )
        continue;
      const active = this.request(source);
      // Saturation is not a failed QQ request. Leave this group eligible on the next page.
      if (active === null) return;
      if (!active) continue;
      this.remember(id, entry);
      active.waiters++;
      entry.attemptedAt = clock.monotonic();
      try {
        const info = await bounded(active.result, Infinity, limit);
        if (this.cache.get(id) !== entry || limit.aborted) return;
        if (!info) continue;
        if (
          info.groupOpenId !== groupId ||
          (group.unionGroupOpenId &&
            info.unionGroupOpenId &&
            group.unionGroupOpenId !== info.unionGroupOpenId)
        )
          break;
        entry.details = Object.freeze({ groupName: info.groupName, memberCount: info.memberCount });
        entry.until = clock.monotonic() + this.ttlMs;
        entry.next = i;
        return entry.details;
      } catch (error) {
        if (this.cache.get(id) !== entry || limit.aborted) return;
        attempts++;
        entry.next = (i + 1) % sources.length;
        const { kind } = classifyQQError(error);
        if (kind !== 'forbidden' && kind !== 'rate-limited') break;
      } finally {
        if (--active.waiters === 0 && limit.aborted) active.controller.abort();
      }
    }
    // Do not let two forbidden accounts permanently obscure the remaining candidates.
    this.remember(id, entry);
    delete entry.details;
    entry.until = clock.monotonic() + (attempts >= 2 && sources.length > attempts ? 0 : 3000);
  }

  private remember(id: string, entry: Entry) {
    if (this.cache.has(id)) return;
    if (this.cache.size >= MAX_GROUPS) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, entry);
  }

  private request(source: GroupDetailsSource) {
    const id = JSON.stringify(revision(source));
    const existing = this.pending.get(id);
    if (existing && !existing.controller.signal.aborted) return existing;
    if (this.pending.size >= MAX_PENDING) return null;
    if (!availableClient(this.bots, source.appId)) return;
    const controller = new AbortController();
    const result = this.fetch(source, controller.signal).finally(() => {
      if (this.pending.get(id)?.controller === controller) this.pending.delete(id);
    });
    const active = { source, controller, result, waiters: 0 };
    this.pending.set(id, active);
    return active;
  }

  private async fetch({ appId, groupId }: GroupDetailsSource, signal: AbortSignal) {
    // Take a slot only at dispatch. A waiter must recheck the account after waking up.
    while (!signal.aborted) {
      const now = clock.monotonic();
      if ((this.cooldown.get(appId) ?? 0) > now) return;
      const delay = (this.nextRequest.get(appId) ?? 0) - now;
      if (delay <= 0) {
        this.nextRequest.set(appId, now + SPACING);
        break;
      }
      await wait(Math.ceil(delay), undefined, { signal });
    }
    signal.throwIfAborted();
    const client = availableClient(this.bots, appId);
    if (!client) return;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
    try {
      return await bounded(
        client.getGroupInfo(groupId, { signal: stop, timeoutMs: REQUEST_TIMEOUT }),
        Infinity,
        stop,
      );
    } catch (error) {
      if (!signal.aborted) {
        const { kind } = classifyQQError(error);
        if (kind === 'forbidden' || kind === 'rate-limited')
          this.cooldown.set(appId, clock.monotonic() + (kind === 'forbidden' ? 60_000 : 10_000));
      }
      throw error;
    }
  }
}
