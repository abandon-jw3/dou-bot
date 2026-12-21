import type {
  FrameworkErrorCode,
  GroupMemberMuteChange,
  GroupMuteState,
  MuteRecurringRule,
  MuteScheduleRule,
  MutedGroupMember,
  QQGlobalMuteMode,
  QQGroupMuteState,
  QQMemberMuteState,
  QQMuteRecurringRule,
  QQMuteScheduleRule,
  QQSetGroupMemberMutesPayload,
  QQSetMemberMuteItem,
} from '../contracts.js';
import { everyDense, keys } from '../core/config-validation.js';
import { FrameworkError } from '../core/errors.js';
import { hasControlCharacters, isRecord } from '../core/utils.js';

const MAX_MUTE_MEMBERS = 20;
const MAX_MUTE_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

const RFC3339_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/iu;
const DURATION_PATTERN = /^(\d+)(ms|s|m|h|d)$/iu;
const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function validOpenId(value: unknown, label: string, code: FrameworkErrorCode): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.trim() !== value ||
    value === '.' ||
    value === '..' ||
    hasControlCharacters(value)
  )
    throw new FrameworkError(code, `Invalid ${label}`);
  return value;
}

function parseRfc3339(
  value: unknown,
  label: string,
  code: FrameworkErrorCode,
): { text: string; timestamp: number } {
  if (typeof value !== 'string' || !RFC3339_PATTERN.test(value))
    throw new FrameworkError(code, `Invalid ${label} RFC3339 timestamp`);
  const parsed = Date.parse(value);
  const date = new Date(value.slice(0, 10) + 'T00:00:00Z');
  if (
    !Number.isFinite(parsed) ||
    date.getUTCDate() !== Number(value.slice(8, 10)) ||
    Number(value.slice(11, 13)) > 23
  )
    throw new FrameworkError(code, `Invalid ${label} RFC3339 timestamp`);
  return { text: value, timestamp: parsed };
}

function formatBoundedRfc3339(targetMs: number, nowMs: number): string {
  const minSec = Math.floor(nowMs / 1000) + 1;
  const maxSec = Math.floor((nowMs + MAX_MUTE_DURATION_MS) / 1000);
  const sec = Math.min(maxSec, Math.max(minSec, Math.floor(targetMs / 1000)));
  return new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
}

export function resolveMuteExpireAt(until: unknown, nowMs: number): string {
  if (typeof until === 'number') {
    if (!Number.isSafeInteger(until) || until < 1 || until > MAX_MUTE_DURATION_MS)
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'Mute duration must be an integer between 1ms and 30 days',
      );
    return formatBoundedRfc3339(nowMs + until, nowMs);
  }
  if (until instanceof Date) {
    const targetMs = until.getTime();
    const delta = targetMs - nowMs;
    if (!Number.isFinite(targetMs) || delta <= 0 || delta > MAX_MUTE_DURATION_MS)
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'Mute expiration Date must be in the future within 30 days',
      );
    return formatBoundedRfc3339(targetMs, nowMs);
  }
  if (typeof until === 'string') {
    const trimmed = until.trim();
    const duration = DURATION_PATTERN.exec(trimmed);
    if (duration) {
      const unit = DURATION_UNITS[duration[2]!.toLowerCase()]!;
      const ms = Number(duration[1]) * unit;
      if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_MUTE_DURATION_MS)
        throw new FrameworkError(
          'HANDLER_CONTRACT',
          'Mute duration must be between 1ms and 30 days',
        );
      return formatBoundedRfc3339(nowMs + ms, nowMs);
    }
    const { timestamp: targetMs } = parseRfc3339(trimmed, 'mute expiration', 'HANDLER_CONTRACT');
    const delta = targetMs - nowMs;
    if (delta <= 0 || delta > MAX_MUTE_DURATION_MS)
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'Mute expiration timestamp must be in the future within 30 days',
      );
    return trimmed;
  }
  throw new FrameworkError('HANDLER_CONTRACT', 'Invalid mute expiration');
}

function assertMuteBatch(
  items: unknown,
  message: string,
): asserts items is readonly Record<string, unknown>[] {
  if (
    !Array.isArray(items) ||
    items.length < 1 ||
    items.length > MAX_MUTE_MEMBERS ||
    !everyDense(items, isRecord)
  )
    throw new FrameworkError('HANDLER_CONTRACT', message);
}

function assertMuteOp(value: unknown, message: string): 'add' | 'update' | 'del' {
  if (value !== 'add' && value !== 'update' && value !== 'del')
    throw new FrameworkError('HANDLER_CONTRACT', message);
  return value;
}

interface PreparedGroupMemberMutes {
  readonly groupId: string;
  readonly payload: QQSetGroupMemberMutesPayload;
  readonly bytes: number;
}

export function prepareGroupMemberMutes(
  groupIdInput: string,
  changes: readonly GroupMemberMuteChange[],
  nowMs: number,
): PreparedGroupMemberMutes {
  const groupId = validOpenId(groupIdInput, 'groupId', 'HANDLER_CONTRACT');
  assertMuteBatch(
    changes,
    `Group mute changes must be a dense array of 1 to ${MAX_MUTE_MEMBERS} items`,
  );
  let bytes = Buffer.byteLength(groupId) + 128;
  const members: QQSetMemberMuteItem[] = changes.map((change) => {
    keys(change, ['op', 'userId', 'until'], 'mute change', 'HANDLER_CONTRACT');
    const rawOp = assertMuteOp(
      change.op === undefined ? 'add' : change.op,
      'Invalid mute operation',
    );
    const member_openid = validOpenId(change.userId, 'userId', 'HANDLER_CONTRACT');
    bytes += Buffer.byteLength(member_openid) + 48;
    if (rawOp === 'del') {
      if (change.until !== undefined)
        throw new FrameworkError('HANDLER_CONTRACT', 'Unmute change cannot specify until');
      return { op: rawOp, member_openid, mute_expire_at: '' };
    }
    if (change.until === undefined)
      throw new FrameworkError('HANDLER_CONTRACT', 'Mute change requires until');
    const mute_expire_at = resolveMuteExpireAt(change.until, nowMs);
    bytes += Buffer.byteLength(mute_expire_at);
    return { op: rawOp, member_openid, mute_expire_at };
  });
  return { groupId, payload: { members }, bytes };
}

export function validateSetGroupMemberMutesPayload(
  payload: QQSetGroupMemberMutesPayload,
): QQSetGroupMemberMutesPayload {
  keys(payload, ['members'], 'mute payload', 'HANDLER_CONTRACT');
  const rawMembers: unknown = payload.members;
  assertMuteBatch(rawMembers, `QQ mute payload requires 1 to ${MAX_MUTE_MEMBERS} member entries`);
  const members: QQSetMemberMuteItem[] = rawMembers.map((item) => {
    keys(item, ['op', 'member_openid', 'mute_expire_at'], 'mute member', 'HANDLER_CONTRACT');
    const op = assertMuteOp(item.op, 'Invalid QQ mute op');
    const member_openid = validOpenId(item.member_openid, 'member_openid', 'HANDLER_CONTRACT');
    if (op === 'del') {
      if (item.mute_expire_at === undefined) return { op, member_openid };
      if (item.mute_expire_at === '') return { op, member_openid, mute_expire_at: '' };
      const { text } = parseRfc3339(item.mute_expire_at, 'mute_expire_at', 'HANDLER_CONTRACT');
      return { op, member_openid, mute_expire_at: text };
    }
    const { text: mute_expire_at } = parseRfc3339(
      item.mute_expire_at,
      'mute_expire_at',
      'HANDLER_CONTRACT',
    );
    return { op, member_openid, mute_expire_at };
  });
  return { members };
}

export function parseQQGroupMuteState(data: unknown): QQGroupMuteState {
  if (!isRecord(data) || !isRecord(data.global_rule))
    throw new FrameworkError('PROTOCOL', 'Invalid QQ group mute state');
  const rule = data.global_rule;
  if (rule.mode !== 'none' && rule.mode !== 'always' && rule.mode !== 'schedule')
    throw new FrameworkError('PROTOCOL', 'Invalid QQ global mute mode');
  const mode: QQGlobalMuteMode = rule.mode;
  const rawSchedules: unknown = rule.schedule_rules ?? [];
  const rawRecurring: unknown = rule.recurring_rules ?? [];
  const rawMembers: unknown = data.members ?? [];
  if (!Array.isArray(rawSchedules) || !Array.isArray(rawRecurring) || !Array.isArray(rawMembers))
    throw new FrameworkError('PROTOCOL', 'Invalid QQ group mute lists');

  const schedule_rules: QQMuteScheduleRule[] = rawSchedules.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.task_id !== 'string' || typeof entry.enabled !== 'boolean')
      throw new FrameworkError('PROTOCOL', 'Invalid QQ mute schedule rule');
    const { text: start_at } = parseRfc3339(entry.start_at, 'schedule start_at', 'PROTOCOL');
    const { text: end_at } = parseRfc3339(entry.end_at, 'schedule end_at', 'PROTOCOL');
    return {
      task_id: entry.task_id,
      start_at,
      end_at,
      enabled: entry.enabled,
    };
  });

  const recurring_rules: QQMuteRecurringRule[] = rawRecurring.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.task_id !== 'string' ||
      !Array.isArray(entry.weekdays) ||
      !entry.weekdays.every(
        (day: unknown): day is number =>
          typeof day === 'number' && Number.isSafeInteger(day) && day >= 1 && day <= 7,
      ) ||
      typeof entry.start_time !== 'string' ||
      typeof entry.end_time !== 'string' ||
      typeof entry.enabled !== 'boolean'
    )
      throw new FrameworkError('PROTOCOL', 'Invalid QQ mute recurring rule');
    return {
      task_id: entry.task_id,
      weekdays: Object.freeze([...entry.weekdays]),
      start_time: entry.start_time,
      end_time: entry.end_time,
      enabled: entry.enabled,
    };
  });

  const members: QQMemberMuteState[] = rawMembers.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.member_openid !== 'string' ||
      !entry.member_openid ||
      (entry.username != null && typeof entry.username !== 'string') ||
      (entry.union_openid != null && typeof entry.union_openid !== 'string')
    )
      throw new FrameworkError('PROTOCOL', 'Invalid QQ muted member record');
    const { text: mute_expire_at } = parseRfc3339(
      entry.mute_expire_at,
      'mute_expire_at',
      'PROTOCOL',
    );
    return {
      member_openid: entry.member_openid,
      mute_expire_at,
      ...(entry.username == null ? {} : { username: entry.username }),
      ...(entry.union_openid == null ? {} : { union_openid: entry.union_openid }),
    };
  });

  return {
    global_rule: { mode, schedule_rules, recurring_rules },
    members,
  };
}

export function toGroupMuteState(raw: QQGroupMuteState): GroupMuteState {
  const scheduleRules: MuteScheduleRule[] = raw.global_rule.schedule_rules.map((item) =>
    Object.freeze({
      taskId: item.task_id,
      startAt: item.start_at,
      endAt: item.end_at,
      startTimestamp: Date.parse(item.start_at),
      endTimestamp: Date.parse(item.end_at),
      enabled: item.enabled,
    }),
  );
  const recurringRules: MuteRecurringRule[] = raw.global_rule.recurring_rules.map((item) =>
    Object.freeze({
      taskId: item.task_id,
      weekdays: item.weekdays,
      startTime: item.start_time,
      endTime: item.end_time,
      enabled: item.enabled,
    }),
  );
  const members: MutedGroupMember[] = raw.members.map((item) =>
    Object.freeze({
      userId: item.member_openid,
      expiresAt: Date.parse(item.mute_expire_at),
      expireAt: item.mute_expire_at,
      ...(item.username ? { username: item.username } : {}),
      ...(item.union_openid ? { unionOpenId: item.union_openid } : {}),
    }),
  );
  return Object.freeze({
    globalRule: Object.freeze({
      mode: raw.global_rule.mode,
      scheduleRules: Object.freeze(scheduleRules),
      recurringRules: Object.freeze(recurringRules),
    }),
    members: Object.freeze(members),
  });
}

export function checkGroupId(value: string): string {
  return validOpenId(value, 'groupId', 'HANDLER_CONTRACT');
}
