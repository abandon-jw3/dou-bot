import type { PassiveReuseOptions } from '../contracts.js';
import { boolean, integer, keys } from './config-validation.js';
import type { NormalizedEvent } from '../qq/normalize.js';

export interface PassiveReuseSettings {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly maxRepliesPerMessage: number;
  readonly maxGroupsPerBot: number;
  readonly fallbackToActive: boolean;
}

const MAX_CLOCK_SKEW_MS = 60_000;
export function passiveReuseSettings(input: PassiveReuseOptions = {}): PassiveReuseSettings {
  keys(
    input,
    ['enabled', 'ttlMs', 'maxRepliesPerMessage', 'maxGroupsPerBot', 'fallbackToActive'],
    'outbound.passiveReuse',
  );
  return Object.freeze({
    enabled: boolean(input.enabled, true, 'outbound.passiveReuse.enabled'),
    ttlMs: integer(input.ttlMs, 3_540_000, 'outbound.passiveReuse.ttlMs', 1000, 3_590_000),
    maxRepliesPerMessage: integer(
      input.maxRepliesPerMessage,
      5,
      'outbound.passiveReuse.maxRepliesPerMessage',
      1,
      50,
    ),
    maxGroupsPerBot: integer(
      input.maxGroupsPerBot,
      50_000,
      'outbound.passiveReuse.maxGroupsPerBot',
      1,
      1_000_000,
    ),
    fallbackToActive: boolean(
      input.fallbackToActive,
      true,
      'outbound.passiveReuse.fallbackToActive',
    ),
  });
}

export interface ReplyScope {
  sequence: number;
  reserved: number;
  tail: Promise<void>;
  references: number;
  expiresAt: number;
}
export function createReplyScope(): ReplyScope {
  return { sequence: 0, reserved: 0, tail: Promise.resolve(), references: 0, expiresAt: Infinity };
}

export interface PassiveClaim {
  readonly messageId: string;
  commit(): number;
  release(): boolean;
  readonly scope: ReplyScope;
  invalidate(): void;
}

interface Entry {
  readonly messageId: string;
  readonly expiresMono: number;
  readonly eventTimeMs: number;
  readonly scope: ReplyScope;
}

/**
 * Per-bot bounded LRU tracking the latest passive-eligible group message per group.
 * Shares ReplyScope with Execution so ctx.reply() and piggybacked broadcasts never collide on msg_seq.
 */
export class PassiveWindowStore {
  private readonly groups = new Map<string, Entry>();

  constructor(
    private readonly settings: PassiveReuseSettings,
    private readonly onWindowOpened: (groupId: string) => void,
  ) {}

  get size(): number {
    return this.groups.size;
  }

  remember(event: NormalizedEvent, receivedMono: number, existingScope?: ReplyScope): void {
    if (
      !this.settings.enabled ||
      event.kind !== 'message' ||
      event.target.scene !== 'group' ||
      event.identity.user.bot === true
    )
      return;
    const { messageId, receivedAt: receivedWall, timestamp: eventTimestamp } = event;
    const { groupId } = event.target;
    const existing = this.groups.get(groupId);
    if (existing?.messageId === messageId) {
      this.groups.delete(groupId);
      this.groups.set(groupId, existing);
      return;
    }

    const lag =
      eventTimestamp !== undefined &&
      Number.isFinite(eventTimestamp) &&
      Math.abs(receivedWall - eventTimestamp) < MAX_CLOCK_SKEW_MS
        ? Math.max(0, receivedWall - eventTimestamp)
        : 0;
    const remaining = this.settings.ttlMs - lag;
    if (remaining <= 0) return;

    const eventTimeMs =
      eventTimestamp !== undefined && Number.isFinite(eventTimestamp)
        ? eventTimestamp
        : receivedWall;
    // Ignore out-of-order older messages when a newer live window already exists.
    if (existing && existing.expiresMono > receivedMono && existing.eventTimeMs > eventTimeMs) {
      return;
    }

    if (existing) this.groups.delete(groupId);
    if (this.groups.size >= this.settings.maxGroupsPerBot)
      this.groups.delete(this.groups.keys().next().value!);

    this.groups.set(groupId, {
      messageId,
      expiresMono: receivedMono + remaining,
      eventTimeMs,
      scope: existingScope ?? createReplyScope(),
    });
    if (!existingScope?.references) this.onWindowOpened(groupId);
  }

  released(event: NormalizedEvent, scope: ReplyScope): void {
    if (event.kind !== 'message' || event.target.scene !== 'group') return;
    const { groupId } = event.target;
    if (this.groups.get(groupId)?.scope === scope) this.onWindowOpened(groupId);
  }

  getScope(groupId: string, messageId: string): ReplyScope | undefined {
    const entry = this.groups.get(groupId);
    return entry?.messageId === messageId ? entry.scope : undefined;
  }

  claim(groupId: string, nowMono: number): PassiveClaim | undefined {
    if (!this.settings.enabled) return undefined;
    const entry = this.groups.get(groupId);
    if (!entry) return undefined;
    if (nowMono >= entry.expiresMono) {
      this.groups.delete(groupId);
      return undefined;
    }
    // Reserve the final slot while an interactive handler is actively executing on this message.
    const cap =
      entry.scope.references > 0
        ? Math.max(0, this.settings.maxRepliesPerMessage - 1)
        : this.settings.maxRepliesPerMessage;
    if (entry.scope.sequence + entry.scope.reserved >= cap) return undefined;
    this.groups.delete(groupId);
    this.groups.set(groupId, entry);
    entry.scope.reserved++;
    let pending = true;
    return {
      messageId: entry.messageId,
      commit: () => {
        if (!pending) throw new Error('Reply reservation already settled');
        pending = false;
        entry.scope.reserved--;
        return ++entry.scope.sequence;
      },
      release: () => {
        if (!pending) return false;
        pending = false;
        entry.scope.reserved--;
        if (!entry.scope.references && this.groups.get(groupId) === entry)
          this.onWindowOpened(groupId);
        return true;
      },
      scope: entry.scope,
      invalidate: () => {
        if (this.groups.get(groupId)?.messageId === entry.messageId) this.groups.delete(groupId);
      },
    };
  }

  clear(): void {
    this.groups.clear();
  }
}
