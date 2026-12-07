import type { PassiveReuseOptions } from '../contracts.js';
import { integer, keys } from './config-validation.js';
import { FrameworkError, QQApiError } from './errors.js';
import type { ReplyScope } from './event-task.js';

export interface PassiveReuseSettings {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly maxRepliesPerMessage: number;
  readonly maxGroupsPerBot: number;
  readonly fallbackToActive: boolean;
}

const MAX_CLOCK_SKEW_MS = 60_000;
const PASSIVE_REJECTION_CODES = new Set<number | string>([
  22009,
  '22009',
  304103,
  '304103',
  40034005,
  '40034005',
  40034007,
  '40034007',
  40034012,
  '40034012',
  40034024,
  '40034024',
  40034025,
  '40034025',
  40034026,
  '40034026',
  40034027,
  '40034027',
  40034128,
  '40034128',
  40054005,
  '40054005',
]);
const NON_PASSIVE_ERROR_CODES = new Set<number | string>([
  11244,
  '11244',
  11253,
  '11253',
  11254,
  '11254',
  11265,
  '11265',
  11293,
  '11293',
  40054,
  '40054',
  50056,
  '50056',
  50057,
  '50057',
  1100104,
  '1100104',
  1100301,
  '1100301',
  40011028,
  '40011028',
  40034006,
  '40034006',
  40034011,
  '40034011',
  40034100,
  '40034100',
  40034101,
  '40034101',
  40034102,
  '40034102',
  40034105,
  '40034105',
  40054002,
  '40054002',
  40054003,
  '40054003',
  40054013,
  '40054013',
  40054016,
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
  if (error.qqCode !== undefined && NON_PASSIVE_ERROR_CODES.has(error.qqCode)) return false;
  if (error.qqCode !== undefined && PASSIVE_REJECTION_CODES.has(error.qqCode)) return true;
  return /msg_id|msg_seq|被动|回复次数|reply.*(?:limit|expired|invalid)/iu.test(error.message);
}

export interface PassiveClaim {
  readonly messageId: string;
  readonly sequence: number;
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
  private readonly listeners = new Set<(groupId: string) => void>();

  constructor(readonly settings: PassiveReuseSettings) {}

  get enabled(): boolean {
    return this.settings.enabled;
  }

  get size(): number {
    return this.groups.size;
  }

  onWindowOpened(listener: (groupId: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  remember(
    groupId: string,
    messageId: string,
    receivedMono: number,
    receivedWall: number,
    eventTimestamp?: number,
    existingScope?: ReplyScope,
  ): ReplyScope {
    const existing = this.groups.get(groupId);
    if (existing?.messageId === messageId) {
      this.groups.delete(groupId);
      this.groups.set(groupId, existing);
      return existing.scope;
    }

    const scope: ReplyScope = existingScope ?? {
      sequence: 0,
      tail: Promise.resolve(),
      references: 0,
      expiresAt: Infinity,
    };
    if (!this.settings.enabled) return scope;

    const lag =
      eventTimestamp !== undefined &&
      Number.isFinite(eventTimestamp) &&
      Math.abs(receivedWall - eventTimestamp) < MAX_CLOCK_SKEW_MS
        ? Math.max(0, receivedWall - eventTimestamp)
        : 0;
    const remaining = this.settings.ttlMs - lag;
    if (remaining <= 0) return scope;

    const eventTimeMs =
      eventTimestamp !== undefined && Number.isFinite(eventTimestamp)
        ? eventTimestamp
        : receivedWall;
    // Ignore out-of-order older messages when a newer live window already exists.
    if (existing && existing.expiresMono > receivedMono && existing.eventTimeMs > eventTimeMs) {
      return scope;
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
      scope,
    });
    for (const listener of [...this.listeners]) listener(groupId);
    return scope;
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
    if (entry.scope.sequence >= cap) return undefined;
    this.groups.delete(groupId);
    this.groups.set(groupId, entry);
    const sequence = ++entry.scope.sequence;
    return {
      messageId: entry.messageId,
      sequence,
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
