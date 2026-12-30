import type { GroupBasicInfo, QQGroupInfo } from '../contracts.js';
import { FrameworkError } from '../core/errors.js';
import { hasControlCharacters, isRecord } from '../core/utils.js';

export class InvalidGroupIdentity extends FrameworkError {}

function invalid(field: string): never {
  if (field === 'group_openid' || field === 'union_group_openid')
    throw new InvalidGroupIdentity('PROTOCOL', 'Invalid QQ group info ' + field);
  throw new FrameworkError('PROTOCOL', 'Invalid QQ group info ' + field);
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return invalid(field);
  return value;
}

function optionalId(value: unknown, field: string): string | undefined {
  const id = optionalText(value, field);
  if (!id) return undefined;
  if (id.trim() !== id || hasControlCharacters(id)) return invalid(field);
  return id;
}

function groupTags(value: unknown): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return invalid('group_tags');
  const tags: string[] = [];
  for (const tag of value as readonly unknown[]) {
    if (typeof tag !== 'string') return invalid('group_tags');
    tags.push(tag);
  }
  return Object.freeze(tags);
}

export function parseQQGroupInfo(data: unknown, requestedId: string): QQGroupInfo {
  if (!isRecord(data)) return invalid('response');
  if (data.group_openid !== requestedId) return invalid('group_openid');
  const { group_name, group_member_num } = data;
  if (typeof group_name !== 'string' || !group_name.trim()) return invalid('group_name');
  if (
    typeof group_member_num !== 'number' ||
    !Number.isSafeInteger(group_member_num) ||
    group_member_num < 0
  )
    return invalid('group_member_num');

  const group_finger_memo = optionalText(data.group_finger_memo, 'group_finger_memo');
  const group_class_text = optionalText(data.group_class_text, 'group_class_text');
  const group_tags = groupTags(data.group_tags);
  const union_group_openid = optionalId(data.union_group_openid, 'union_group_openid');
  const owner_openid = optionalId(data.owner_openid, 'owner_openid');
  const owner_union_openid = optionalId(data.owner_union_openid, 'owner_union_openid');
  return Object.freeze({
    group_openid: requestedId,
    group_name,
    group_member_num,
    ...(group_finger_memo === undefined ? {} : { group_finger_memo }),
    ...(group_class_text === undefined ? {} : { group_class_text }),
    ...(group_tags === undefined ? {} : { group_tags }),
    ...(union_group_openid === undefined ? {} : { union_group_openid }),
    ...(owner_openid === undefined ? {} : { owner_openid }),
    ...(owner_union_openid === undefined ? {} : { owner_union_openid }),
  });
}

export function toGroupBasicInfo(raw: QQGroupInfo): GroupBasicInfo {
  return Object.freeze({
    groupOpenId: raw.group_openid,
    groupName: raw.group_name,
    memberCount: raw.group_member_num,
    ...(raw.group_finger_memo === undefined ? {} : { description: raw.group_finger_memo }),
    ...(raw.group_class_text === undefined ? {} : { category: raw.group_class_text }),
    ...(raw.group_tags === undefined ? {} : { tags: raw.group_tags }),
    ...(raw.union_group_openid === undefined ? {} : { unionGroupOpenId: raw.union_group_openid }),
    ...(raw.owner_openid === undefined ? {} : { ownerOpenId: raw.owner_openid }),
    ...(raw.owner_union_openid === undefined ? {} : { ownerUnionOpenId: raw.owner_union_openid }),
  });
}
