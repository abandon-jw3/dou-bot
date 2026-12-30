import type {
  Attachment,
  GroupLifecycleEvent,
  MessageArk,
  MessageFace,
  MessageMention,
  MessageMentionScope,
  MessageReference,
  MessageTarget,
  QQDispatch,
} from '../contracts.js';
import { isGroupRole } from '../core/access.js';
import { hasControlCharacters, isRecord } from '../core/utils.js';
import { systemClock } from '../core/clock.js';
import { identitySnapshot } from '../core/identity.js';
import type { IdentitySnapshot } from '../core/identity.js';

export type NormalizedEvent =
  | {
      kind: 'message';
      raw: QQDispatch;
      receivedAt: number;
      target: MessageTarget;
      userId: string;
      identity: IdentitySnapshot;
      messageId: string;
      msgIdx?: string;
      ark?: MessageArk;
      content: string;
      rawContent: string;
      messageType?: number;
      attachments: readonly Attachment[];
      mentions: readonly MessageMention[];
      mentionedBot: boolean;
      faces: readonly MessageFace[];
      reference?: MessageReference;
      timestamp?: number;
      sourceIndex: string;
    }
  | {
      kind: 'button';
      raw: QQDispatch;
      receivedAt: number;
      target: MessageTarget;
      userId: string;
      identity: IdentitySnapshot;
      interactionId: string;
      buttonId: string;
      data: string;
      timestamp?: number;
    }
  | { kind: 'event'; raw: QQDispatch; receivedAt: number; groupLifecycle?: GroupLifecycleEvent };
type NormalizeResult =
  | { status: 'ok'; event: NormalizedEvent; conflictingFields?: readonly string[] }
  | { status: 'invalid'; reason: string };
const id = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const EMPTY_ATTACHMENTS: readonly Attachment[] = Object.freeze([]);
const EMPTY_MENTIONS: readonly MessageMention[] = Object.freeze([]);
const EMPTY_FACES: readonly MessageFace[] = Object.freeze([]);
const ATTACHMENT_TAG_RE =
  /<attachmentType="[^"]*"(?:,\s*[a-zA-Z_][a-zA-Z0-9_]*=(?:"[^"]*"|\d+))*>/gu;
const FACE_TAG_RE = /<faceType=(\d+),\s*faceId="([^"]*)",\s*ext="([^"]*)">/gu;

export function isDispatch(value: unknown): value is QQDispatch {
  return (
    isRecord(value) &&
    Object.hasOwn(value, 'op') &&
    value.op === 0 &&
    Object.hasOwn(value, 't') &&
    typeof value.t === 'string' &&
    !!value.t &&
    Object.hasOwn(value, 'd')
  );
}

export function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.includes('m=')
    ? value
        .slice(0, value.indexOf('m='))
        .trim()
        .replace(/\+(\d{4}) CST/, 'GMT+$1')
    : value;
  const result = Date.parse(normalized);
  return Number.isFinite(result) ? result : undefined;
}

/** Normalize once against receipt time, never against the later handler/HTTP completion time. */
export function effectiveEventTime(value: unknown, receivedAt: number): number {
  if (typeof value !== 'string' && typeof value !== 'number') return receivedAt;
  const n = Number(value);
  const time = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : (timestamp(value) ?? receivedAt);
  return Number.isSafeInteger(time) && time > 0 && time <= receivedAt ? time : receivedAt;
}

function lifecycle(raw: QQDispatch, receivedAt: number): GroupLifecycleEvent | undefined {
  if ((raw.t !== 'GROUP_ADD_ROBOT' && raw.t !== 'GROUP_DEL_ROBOT') || !isRecord(raw.d)) return;
  for (const value of [raw.d.group_openid, raw.d.group_id]) {
    if (value == null) continue;
    if (typeof value !== 'string' || value.length > 1024 || hasControlCharacters(value)) return;
  }
  const primary = id(raw.d.group_openid)?.trim();
  const legacy = id(raw.d.group_id)?.trim();
  if (primary && legacy && primary !== legacy) return;
  const groupId = primary || legacy;
  if (!groupId) return;
  return Object.freeze({
    kind: raw.t === 'GROUP_ADD_ROBOT' ? 'join' : 'leave',
    groupId,
    at: effectiveEventTime(raw.d.timestamp, receivedAt),
  });
}

function normalizeAttachment(entry: unknown): Attachment | 'skip' | 'invalid' {
  if (!isRecord(entry) || typeof entry.url !== 'string') return 'invalid';
  if (entry.url.trim().length === 0) return 'skip';
  return Object.freeze({
    url: entry.url,
    raw: entry,
    ...(typeof entry.filename === 'string' ? { filename: entry.filename } : {}),
    ...(typeof entry.content_type === 'string' ? { contentType: entry.content_type } : {}),
    ...(typeof entry.content === 'string' && entry.content.length > 0
      ? { content: entry.content }
      : {}),
    ...(typeof entry.width === 'number' ? { width: entry.width } : {}),
    ...(typeof entry.height === 'number' ? { height: entry.height } : {}),
    ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
    ...(typeof entry.voice_wav_url === 'string' ? { voiceWavUrl: entry.voice_wav_url } : {}),
    ...(typeof entry.asr_refer_text === 'string' ? { asrReferText: entry.asr_refer_text } : {}),
  });
}

function decodeFaceText(ext: string): string | undefined {
  if (!ext) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(ext, 'base64').toString('utf8'));
    return isRecord(parsed) && typeof parsed.text === 'string' && parsed.text.length > 0
      ? parsed.text
      : undefined;
  } catch {
    return undefined;
  }
}

function parseRichContent(rawContent: string): { content: string; faces: readonly MessageFace[] } {
  if (!rawContent.includes('<faceType=') && !rawContent.includes('<attachmentType='))
    return { content: rawContent, faces: EMPTY_FACES };
  const faces: MessageFace[] = [];
  if (rawContent.includes('<faceType=')) {
    for (const match of rawContent.matchAll(FACE_TAG_RE)) {
      const type = Number(match[1]);
      if (!Number.isSafeInteger(type)) continue;
      const text = decodeFaceText(match[3] ?? '');
      faces.push(
        Object.freeze({
          type,
          id: match[2] ?? '',
          ...(text === undefined ? {} : { text }),
          raw: match[0],
        }),
      );
    }
  }
  const content = rawContent.replace(ATTACHMENT_TAG_RE, '').replace(FACE_TAG_RE, '');
  return {
    content,
    faces: faces.length > 0 ? Object.freeze(faces) : EMPTY_FACES,
  };
}

function normalizeMentions(input: unknown): readonly MessageMention[] {
  if (!Array.isArray(input) || input.length === 0) return EMPTY_MENTIONS;
  const mentions: MessageMention[] = [];
  for (const entry of input as unknown[]) {
    if (!isRecord(entry)) continue;
    const scope: MessageMentionScope = entry.scope === 'all' ? 'all' : 'single';
    const isYou = entry.is_you === true;
    const mentionId = scope === 'all' ? undefined : (id(entry.id) ?? id(entry.member_openid));
    const username =
      id(entry.username) ??
      id(entry.member_nickname) ??
      (typeof entry.username === 'string' ? entry.username : undefined);
    if (scope !== 'all' && mentionId === undefined && username === undefined) continue;
    const memberRole = isGroupRole(entry.member_role) ? entry.member_role : undefined;
    mentions.push(
      Object.freeze({
        scope,
        isYou,
        ...(mentionId === undefined ? {} : { id: mentionId }),
        ...(username === undefined ? {} : { username }),
        ...(typeof entry.bot === 'boolean' ? { bot: entry.bot } : {}),
        ...(memberRole === undefined ? {} : { memberRole }),
      }),
    );
  }
  return mentions.length > 0 ? Object.freeze(mentions) : EMPTY_MENTIONS;
}

function sceneIndex(ext: unknown, prefix: string): string | undefined {
  if (!Array.isArray(ext)) return undefined;
  for (const item of ext as unknown[])
    if (typeof item === 'string' && item.startsWith(prefix) && item.length > prefix.length)
      return item.slice(prefix.length);
  return undefined;
}

function normalizeArk(value: unknown): MessageArk | undefined {
  if (!isRecord(value)) return undefined;
  const name = id(value.ark_name);
  const type = id(value.ark_type);
  const prompt = id(value.prompt);
  const fields = isRecord(value.fields)
    ? Object.freeze(
        Object.fromEntries(
          Object.entries(value.fields).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ),
      )
    : undefined;
  if (!name && !type && !prompt && !fields) return undefined;
  return Object.freeze({
    ...(name && { name }),
    ...(type && { type }),
    ...(prompt && { prompt }),
    ...(fields && { fields }),
  });
}

function firstMessageType(items: Record<string, unknown>[]): number | undefined {
  for (const { message_type } of items)
    if (typeof message_type === 'number' && Number.isSafeInteger(message_type)) return message_type;
  return undefined;
}

function normalizeReference(
  data: Record<string, unknown>,
  refMsgIdx: string | undefined,
): MessageReference | undefined {
  const elements = Array.isArray(data.msg_elements)
    ? (data.msg_elements as unknown[]).filter(isRecord)
    : [];
  const nodes =
    isRecord(data.parallel_message) && Array.isArray(data.parallel_message.msg_nodes)
      ? (data.parallel_message.msg_nodes as unknown[]).filter(isRecord)
      : [];
  if (!refMsgIdx && elements.length === 0 && nodes.length === 0) return undefined;
  const msgIdx = refMsgIdx ?? elements.map((el) => id(el.msg_idx)).find((v) => v !== undefined);
  const elementType = firstMessageType(elements);
  const summaryType = firstMessageType(nodes);
  // QQ repeats the reply wrapper (103) on elements even for quoted text and images.
  const messageType = elementType === 103 ? summaryType : (elementType ?? summaryType);
  let ark: MessageArk | undefined;
  const contentParts: string[] = [];
  const attachments: Attachment[] = [];
  for (const el of elements) {
    ark ??= normalizeArk(el.ark_data);
    if (typeof el.content === 'string' && el.content.length > 0) contentParts.push(el.content);
    if (Array.isArray(el.attachments)) {
      for (const entry of el.attachments as unknown[]) {
        const normalized = normalizeAttachment(entry);
        if (normalized !== 'invalid' && normalized !== 'skip') attachments.push(normalized);
      }
    }
  }
  const summaryParts: string[] = [];
  for (const node of nodes) {
    if (typeof node.content === 'string' && node.content.length > 0)
      summaryParts.push(node.content);
  }
  const summary = summaryParts.length > 0 ? summaryParts.join('\n') : undefined;
  const firstElement = elements[0];
  return Object.freeze({
    ...(msgIdx === undefined ? {} : { msgIdx }),
    ...(messageType === undefined ? {} : { messageType }),
    ...(elementType === undefined ? {} : { elementType }),
    ...(summaryType === undefined ? {} : { summaryType }),
    ...(ark && { ark }),
    content: contentParts.join('\n'),
    ...(summary === undefined ? {} : { summary }),
    attachments: attachments.length > 0 ? Object.freeze(attachments) : EMPTY_ATTACHMENTS,
    ...(firstElement === undefined ? {} : { raw: firstElement }),
  });
}

function groupContent(content: string, mentions: unknown): string {
  if (!Array.isArray(mentions)) return content;
  const selfIds = new Set<string>();
  for (const mention of mentions as unknown[]) {
    if (!isRecord(mention) || mention.is_you !== true || mention.scope === 'all') continue;
    for (const value of [mention.id, mention.member_openid]) {
      const mentionId = id(value);
      if (mentionId) selfIds.add(mentionId);
    }
  }
  // Match only leading mentions proven to address this bot in this event.
  // Other users, other bots, @all, and mentions inside command arguments stay intact.
  let offset = 0;
  while (selfIds.size > 0) {
    const match = /^\s*<@!?([A-Za-z0-9_-]+)>\s*/u.exec(content.slice(offset));
    if (!match?.[1] || !selfIds.has(match[1])) break;
    offset += match[0].length;
  }
  return content.slice(offset);
}

export function normalize(raw: QQDispatch, receivedAt = systemClock.wallTime()): NormalizeResult {
  const data = raw.d;
  const invalid = (reason: string): NormalizeResult => ({ status: 'invalid', reason });
  if (['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE'].includes(raw.t)) {
    if (!isRecord(data) || !isRecord(data.author)) return invalid('Message author is missing');
    const scene = raw.t === 'C2C_MESSAGE_CREATE' ? 'private' : 'group';
    const userId =
      id(data.author.id) ??
      id(scene === 'group' ? data.author.member_openid : data.author.user_openid);
    const messageId = id(data.id);
    const groupId = id(data.group_id) ?? id(data.group_openid);
    const conflictingFields: string[] = [];
    const aliasUser = scene === 'group' ? data.author.member_openid : data.author.user_openid;
    if (id(data.author.id) && id(aliasUser) && data.author.id !== aliasUser)
      conflictingFields.push(
        scene === 'group' ? 'author.id/member_openid' : 'author.id/user_openid',
      );
    if (
      scene === 'group' &&
      id(data.group_id) &&
      id(data.group_openid) &&
      data.group_id !== data.group_openid
    )
      conflictingFields.push('group_id/group_openid');
    if (!messageId || !userId || (scene === 'group' && !groupId))
      return invalid('Message identity is missing');
    if (data.content !== undefined && typeof data.content !== 'string')
      return invalid('Invalid message content');
    const target: MessageTarget =
      scene === 'private' ? { scene, userId } : { scene, groupId: groupId ?? '' };
    const attachmentList: Attachment[] = [];
    if (data.attachments !== undefined && !Array.isArray(data.attachments))
      return invalid('Invalid attachments');
    for (const entry of (data.attachments ?? []) as unknown[]) {
      const normalized = normalizeAttachment(entry);
      if (normalized === 'invalid') return invalid('Invalid attachment');
      if (normalized !== 'skip') attachmentList.push(normalized);
    }
    const attachments =
      attachmentList.length > 0 ? Object.freeze(attachmentList) : EMPTY_ATTACHMENTS;
    const ext: unknown = isRecord(data.message_scene) ? data.message_scene.ext : undefined;
    const msgIdx = sceneIndex(ext, 'msg_idx=');
    const refMsgIdx = sceneIndex(ext, 'ref_msg_idx=');
    const ark = normalizeArk(data.ark_data);
    const time = timestamp(data.timestamp);
    const messageType =
      typeof data.message_type === 'number' && Number.isSafeInteger(data.message_type)
        ? data.message_type
        : undefined;
    const memberRole =
      scene === 'group' && isGroupRole(data.author.member_role)
        ? data.author.member_role
        : undefined;
    const memberNickname = scene === 'group' ? id(data.author.member_nickname) : undefined;
    const username =
      id(data.author.username) ??
      memberNickname ??
      (typeof data.author.username === 'string' ? data.author.username : undefined);
    const avatar = id(data.author.avatar);
    const userUnionOpenId = id(data.author.union_openid);
    const groupUnionOpenId = scene === 'group' ? id(data.union_group_openid) : undefined;
    const rawContent = typeof data.content === 'string' ? data.content : '';
    const { content: strippedContent, faces } = parseRichContent(rawContent);
    const mentions = scene === 'group' ? normalizeMentions(data.mentions) : EMPTY_MENTIONS;
    const mentionedBot =
      scene === 'group' &&
      (raw.t === 'GROUP_AT_MESSAGE_CREATE' || mentions.some((m) => m.isYou && m.scope !== 'all'));
    const reference = normalizeReference(data, refMsgIdx);
    return {
      status: 'ok',
      ...(conflictingFields.length ? { conflictingFields } : {}),
      event: {
        kind: 'message',
        raw,
        receivedAt,
        target,
        userId,
        identity: identitySnapshot(
          {
            id: userId,
            ...(username === undefined ? {} : { username }),
            ...(memberNickname && { memberNickname }),
            ...(avatar === undefined ? {} : { avatar }),
            ...(userUnionOpenId === undefined ? {} : { unionOpenId: userUnionOpenId }),
            ...(typeof data.author.bot === 'boolean' ? { bot: data.author.bot } : {}),
            ...(memberRole === undefined ? {} : { memberRole }),
          },
          target,
          groupUnionOpenId,
        ),
        messageId,
        ...(msgIdx && { msgIdx }),
        ...(ark && { ark }),
        rawContent,
        content: scene === 'group' ? groupContent(strippedContent, data.mentions) : strippedContent,
        ...(messageType === undefined ? {} : { messageType }),
        attachments,
        mentions,
        mentionedBot,
        faces,
        ...(reference === undefined ? {} : { reference }),
        ...(time === undefined ? {} : { timestamp: time }),
        sourceIndex: msgIdx ?? (typeof data.msg_seq === 'number' ? String(data.msg_seq) : ''),
      },
    };
  }
  if (raw.t === 'INTERACTION_CREATE') {
    if (!isRecord(data)) return invalid('Invalid interaction');
    const scene =
      data.chat_type === 1
        ? 'group'
        : data.chat_type === 2
          ? 'private'
          : data.chat_type === undefined && data.scene === 'group'
            ? 'group'
            : data.chat_type === undefined && data.scene === 'c2c'
              ? 'private'
              : undefined;
    if (!scene || (data.type !== undefined && data.type !== 11))
      return { status: 'ok', event: { kind: 'event', raw, receivedAt } };
    if (!isRecord(data.data) || !isRecord(data.data.resolved))
      return invalid('Invalid interaction');
    const resolved = data.data.resolved;
    const userId =
      id(scene === 'group' ? data.group_member_openid : data.user_openid) ?? id(resolved.user_id);
    const interactionId = id(data.id);
    const buttonId = id(resolved.button_id);
    const groupId = id(data.group_id) ?? id(data.group_openid);
    if (
      !userId ||
      !interactionId ||
      !buttonId ||
      (scene === 'group' && !groupId) ||
      (resolved.button_data !== undefined && typeof resolved.button_data !== 'string')
    )
      return invalid('Interaction identity is missing');
    const target: MessageTarget =
      scene === 'group' ? { scene, groupId: groupId ?? '' } : { scene, userId };
    const groupUnionOpenId = scene === 'group' ? id(data.union_group_openid) : undefined;
    const time = timestamp(data.timestamp);
    return {
      status: 'ok',
      event: {
        kind: 'button',
        raw,
        receivedAt,
        userId,
        identity: identitySnapshot({ id: userId }, target, groupUnionOpenId),
        interactionId,
        buttonId,
        target,
        data: typeof resolved.button_data === 'string' ? resolved.button_data : '',
        ...(time === undefined ? {} : { timestamp: time }),
      },
    };
  }
  const groupLifecycle = lifecycle(raw, receivedAt);
  return {
    status: 'ok',
    event: { kind: 'event', raw, receivedAt, ...(groupLifecycle ? { groupLifecycle } : {}) },
  };
}
