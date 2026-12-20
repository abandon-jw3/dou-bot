import type { PassiveReuseOptions } from '../contracts.js';
import { integer, keys } from './config-validation.js';
import { FrameworkError, QQApiError } from './errors.js';
import type { NormalizedEvent } from '../qq/normalize.js';

export interface PassiveReuseSettings {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly maxRepliesPerMessage: number;
  readonly maxGroupsPerBot: number;
  readonly fallbackToActive: boolean;
}

const MAX_CLOCK_SKEW_MS = 60_000;
const PASSIVE_REJECTION_CODES = new Set([
  '22009',
  '304103',
  '40034005',
  '40034007',
  '40034012',
  '40034024',
  '40034025',
  '40034026',
  '40034027',
  '40034128',
  '40054005',
]);
const NON_PASSIVE_ERROR_CODES = new Set([
  '11244',
  '11253',
  '11254',
  '11265',
  '11293',
  '40054',
  '50056',
  '50057',
  '1100104',
  '1100301',
  '40011028',
  '40034006',
  '40034011',
  '40034100',
  '40034101',
  '40034102',
  '40034105',
  '40054002',
  '40054003',
  '40054013',
  '40054016',
]);

export function passiveReuseSettings(input: PassiveReuseOptions = {}): PassiveReuseSettings {
  keys(
    input,
    ['enabled', 'ttlMs', 'maxRepliesPerMessage', 'maxGroupsPerBot', 'fallbackToActive'],
    'outbound.passiveReuse',
  );
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean')
    throw new FrameworkError('CONFIG', 'outbound.passiveReuse.enabled must be boolean');
  if (input.fallbackToActive !== undefined && typeof input.fallbackToActive !== 'boolean')
    throw new FrameworkError('CONFIG', 'outbound.passiveReuse.fallbackToActive must be boolean');
  return Object.freeze({
    enabled: input.enabled ?? true,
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
    fallbackToActive: input.fallbackToActive ?? true,
  });
}

/** True when QQ rejected a piggybacked passive reply because its msg_id expired, was recalled, or hit reply limits. */
export function isPassiveReplyRejection(error: unknown): boolean {
  if (!(error instanceof QQApiError)) return false;
  if (error.httpStatus === 401 || error.httpStatus === 403 || error.httpStatus === 429)
    return false;
  const code = String(error.qqCode);
  if (NON_PASSIVE_ERROR_CODES.has(code)) return false;
  if (PASSIVE_REJECTION_CODES.has(code)) return true;
  return /msg_id|msg_seq|被动|回复次数|reply.*(?:limit|expired|invalid)/iu.test(error.message);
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
    while (this.groups.size >= this.settings.maxGroupsPerBot) {
      const oldest = this.groups.keys().next().value;
      if (oldest === undefined) break;
      this.groups.delete(oldest);
    }

    this.groups.set(groupId, {
      messageId,
      expiresMono: receivedMono + remaining,
      eventTimeMs,
      scope: existingScope ?? createReplyScope(),
    });
    this.onWindowOpened(groupId);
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
        if (this.groups.get(groupId) === entry) this.onWindowOpened(groupId);
        return true;
      },
      scope: entry.scope,
      invalidate: () => this.invalidate(groupId, entry.messageId),
    };
  }

  invalidate(groupId: string, messageId: string): void {
    if (this.groups.get(groupId)?.messageId === messageId) this.groups.delete(groupId);
  }

  clear(): void {
    this.groups.clear();
  }
}
