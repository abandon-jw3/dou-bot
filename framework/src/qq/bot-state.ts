import type { GroupBotState, QQGroupBotState } from '../contracts.js';
import { FrameworkError } from '../core/errors.js';
import { isRecord } from '../core/utils.js';

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw new FrameworkError('PROTOCOL', `Invalid QQ group bot state ${label}`);
  return value || undefined;
}

export function parseQQGroupBotState(data: unknown): QQGroupBotState {
  if (!isRecord(data) || typeof data.allow_proactive_msg !== 'boolean')
    throw new FrameworkError('PROTOCOL', 'Invalid QQ group bot state');
  const member_openid = optionalString(data.member_openid, 'member_openid');
  const joined_at = optionalString(data.joined_at, 'joined_at');
  const recv_msg_setting = optionalString(data.recv_msg_setting, 'recv_msg_setting');
  const member_role = optionalString(data.member_role, 'member_role');
  return Object.freeze({
    ...(member_openid === undefined ? {} : { member_openid }),
    ...(joined_at === undefined ? {} : { joined_at }),
    allow_proactive_msg: data.allow_proactive_msg,
    ...(recv_msg_setting === undefined ? {} : { recv_msg_setting }),
    ...(member_role === undefined ? {} : { member_role }),
  });
}

export function toGroupBotState(raw: QQGroupBotState): GroupBotState {
  const parsedJoinedAt = raw.joined_at === undefined ? NaN : Date.parse(raw.joined_at);
  return Object.freeze({
    ...(raw.member_openid === undefined ? {} : { memberOpenId: raw.member_openid }),
    ...(raw.joined_at === undefined ? {} : { joinedAt: raw.joined_at }),
    ...(Number.isFinite(parsedJoinedAt) ? { joinedTimestamp: parsedJoinedAt } : {}),
    allowProactiveMsg: raw.allow_proactive_msg,
    ...(raw.recv_msg_setting === undefined ? {} : { recvMsgSetting: raw.recv_msg_setting }),
    ...(raw.member_role === undefined ? {} : { memberRole: raw.member_role }),
  });
}
