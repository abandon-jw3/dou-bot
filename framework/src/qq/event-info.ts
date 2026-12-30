import type { GroupLifecycleEvent, QQDispatch, QQEventContext, QQEventInfo } from '../contracts.js';
import { isGroupRole } from '../core/access.js';
import { hasControlCharacters, isRecord } from '../core/utils.js';

const id = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);

function timestamp(value: unknown): number | undefined {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value))) {
    const n = Number(value);
    const ms = n < 1e12 ? n * 1000 : n;
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  if (typeof value !== 'string' || /^[+-]?[\d.]+$/u.test(value.trim())) return undefined;
  const normalized = value.includes('m=')
    ? value
        .slice(0, value.indexOf('m='))
        .trim()
        .replace(/\+(\d{4}) CST/, 'GMT+$1')
    : value;
  const result = Date.parse(normalized);
  return Number.isSafeInteger(result) && result > 0 ? result : undefined;
}

function address(value: unknown) {
  return typeof value === 'string' && value.length <= 1024 && !hasControlCharacters(value)
    ? value.trim() || undefined
    : undefined;
}

function conflict(preferred: string | undefined, ...aliases: unknown[]): boolean {
  return aliases.some((value) => value != null && value !== '' && address(value) !== preferred);
}

export function isMessageEvent(name: string): boolean {
  return (
    name === 'GROUP_AT_MESSAGE_CREATE' ||
    name === 'GROUP_MESSAGE_CREATE' ||
    name === 'C2C_MESSAGE_CREATE'
  );
}

export function eventInfo(raw: QQDispatch, receivedAt: number): QQEventInfo {
  const d = isRecord(raw.d) ? raw.d : {};
  const author = isRecord(d.author) ? d.author : {};
  const resolved = isRecord(d.data) && isRecord(d.data.resolved) ? d.data.resolved : {};
  const time = timestamp(d.timestamp);
  const effectiveAt = time !== undefined && time <= receivedAt ? time : receivedAt;
  const joining = raw.t === 'GROUP_MEMBER_ADD';
  const member = joining || raw.t === 'GROUP_MEMBER_REMOVE';
  const button = raw.t === 'INTERACTION_CREATE';
  const message = isMessageEvent(raw.t);
  const privateMessage =
    raw.t === 'C2C_MESSAGE_CREATE' ||
    (button && (d.chat_type === 2 || (d.chat_type === undefined && d.scene === 'c2c')));
  // Keep the exact message / button address used for dispatch. An untrusted alias
  // can be logged but must not become membership or authorization evidence.
  const readId = message || button ? id : address;
  const groupId = privateMessage ? undefined : (readId(d.group_id) ?? readId(d.group_openid));
  let userId: string | undefined;
  let ambiguous = !privateMessage && conflict(groupId, d.group_id, d.group_openid);
  if (message) {
    const alias = privateMessage ? author.user_openid : author.member_openid;
    userId = id(author.id) ?? id(alias);
    ambiguous ||= conflict(userId, author.id, alias);
  } else if (button) {
    const primary = privateMessage ? d.user_openid : d.group_member_openid;
    userId = id(primary) ?? id(resolved.user_id);
    ambiguous ||= conflict(userId, primary, resolved.user_id);
  } else if (member) {
    const aliases = joining
      ? [d.member_openid, d.group_member_openid, d.user_openid, d.openid]
      : [d.member_openid, d.group_member_openid];
    userId = aliases.map(address).find(Boolean);
    ambiguous ||= conflict(userId, ...aliases);
  } else {
    userId =
      address(author.id) ??
      address(author.member_openid) ??
      address(author.user_openid) ??
      address(d.member_openid) ??
      address(d.group_member_openid) ??
      address(d.user_openid) ??
      address(d.openid) ??
      address(resolved.user_id);
  }
  const operatorId = address(d.op_member_openid);
  const role = button || privateMessage ? undefined : message ? author.member_role : d.member_role;
  const buttonId = id(resolved.button_id);
  const buttonData = id(resolved.button_data);
  const dataId = id(d.id);
  return Object.freeze({
    eventName: raw.t,
    ...(id(raw.id) ? { eventId: raw.id! } : {}),
    effectiveAt,
    ambiguous,
    ...(time === undefined ? {} : { timestamp: time }),
    ...(privateMessage
      ? { scene: 'private' as const }
      : groupId
        ? { scene: 'group' as const, groupId }
        : {}),
    ...(userId ? { userId } : {}),
    ...(operatorId ? { operatorId } : {}),
    ...(isGroupRole(role) ? { memberRole: role } : {}),
    ...(dataId ? (button ? { interactionId: dataId } : { messageId: dataId }) : {}),
    ...(buttonId ? { buttonId } : {}),
    ...(buttonData ? { buttonData } : {}),
    ...(typeof d.content === 'string' ? { content: d.content } : {}),
    ...(member && groupId && userId && !ambiguous
      ? {
          memberChange: Object.freeze({
            kind: joining ? ('join' as const) : ('leave' as const),
            groupId,
            userId,
            at: effectiveAt,
          }),
        }
      : {}),
  });
}

/** Use the captured snapshot, including for manually constructed contexts from older clients. */
export function getEventInfo(
  ctx: Pick<QQEventContext, 'event' | 'raw' | 'receivedAt'>,
): QQEventInfo {
  return ctx.event ?? eventInfo(ctx.raw, ctx.receivedAt);
}

export function lifecycle(raw: QQDispatch, info: QQEventInfo): GroupLifecycleEvent | undefined {
  if (
    (raw.t !== 'GROUP_ADD_ROBOT' && raw.t !== 'GROUP_DEL_ROBOT') ||
    !info.groupId ||
    info.ambiguous
  )
    return;
  return Object.freeze({
    kind: raw.t === 'GROUP_ADD_ROBOT' ? 'join' : 'leave',
    groupId: info.groupId,
    at: info.effectiveAt,
  });
}
