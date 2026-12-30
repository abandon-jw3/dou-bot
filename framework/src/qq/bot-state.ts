import type { GroupBotState, QQGroupBotState } from '../contracts.js';
import { qqProtocolError } from './error-classification.js';
import { isRecord } from '../core/utils.js';

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string')
    throw qqProtocolError('getGroupBotState', `Invalid QQ group bot state ${label}`);
  return value || undefined;
}

function parsePermissions(value: unknown): QQGroupBotState['admin_permissions'] {
  if (value == null) return undefined;
  if (!Array.isArray(value))
    throw qqProtocolError('getGroupBotState', 'Invalid QQ group bot state admin_permissions');
  return Object.freeze(
    value.map((entry: unknown) => {
      if (
        !isRecord(entry) ||
        typeof entry.permission !== 'string' ||
        !entry.permission.trim() ||
        typeof entry.group_authorized !== 'boolean'
      )
        throw qqProtocolError('getGroupBotState', 'Invalid QQ group bot permission');
      return Object.freeze({
        permission: entry.permission,
        group_authorized: entry.group_authorized,
      });
    }),
  );
}

export function parseQQGroupBotState(data: unknown): QQGroupBotState {
  if (!isRecord(data) || typeof data.allow_proactive_msg !== 'boolean')
    throw qqProtocolError('getGroupBotState', 'Invalid QQ group bot state');
  const member_openid = optionalString(data.member_openid, 'member_openid');
  const joined_at = optionalString(data.joined_at, 'joined_at');
  const recv_msg_setting = optionalString(data.recv_msg_setting, 'recv_msg_setting');
  const member_role = optionalString(data.member_role, 'member_role');
  const admin_permissions = parsePermissions(data.admin_permissions);
  return Object.freeze({
    ...(member_openid === undefined ? {} : { member_openid }),
    ...(joined_at === undefined ? {} : { joined_at }),
    allow_proactive_msg: data.allow_proactive_msg,
    ...(recv_msg_setting === undefined ? {} : { recv_msg_setting }),
    ...(member_role === undefined ? {} : { member_role }),
    ...(admin_permissions === undefined ? {} : { admin_permissions }),
  });
}

export function toGroupBotState(raw: QQGroupBotState): GroupBotState {
  const parsedJoinedAt = raw.joined_at === undefined ? NaN : Date.parse(raw.joined_at);
  const adminPermissions = raw.admin_permissions?.map(({ permission, group_authorized }) =>
    Object.freeze({ permission, groupAuthorized: group_authorized }),
  );
  return Object.freeze({
    ...(raw.member_openid === undefined ? {} : { memberOpenId: raw.member_openid }),
    ...(raw.joined_at === undefined ? {} : { joinedAt: raw.joined_at }),
    ...(Number.isFinite(parsedJoinedAt) ? { joinedTimestamp: parsedJoinedAt } : {}),
    allowProactiveMsg: raw.allow_proactive_msg,
    ...(raw.recv_msg_setting === undefined ? {} : { recvMsgSetting: raw.recv_msg_setting }),
    ...(raw.member_role === undefined ? {} : { memberRole: raw.member_role }),
    ...(adminPermissions === undefined
      ? {}
      : { adminPermissions: Object.freeze(adminPermissions) }),
  });
}
