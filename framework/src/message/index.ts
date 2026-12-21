import type {
  ButtonOptions,
  CallbackButtonOptions,
  CommandButtonModal,
  CommandButtonOptions,
  ImageMessage,
  ImageSource,
  Keyboard,
  KeyboardButton,
  KeyboardOptions,
  KeyboardStyle,
  MarkdownMessage,
  MessageInput,
  MessageTarget,
  QQKeyboardPayload,
  ReplyReference,
  TextMessage,
  UploadedImage,
} from '../contracts.js';
import { keys } from '../core/config-validation.js';
import { FrameworkError } from '../core/errors.js';
import { hasControlCharacters, isRecord } from '../core/utils.js';

function bad(message: string): never {
  throw new FrameworkError('HANDLER_CONTRACT', message);
}
function string(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()))
    bad(`${label} must be a string${allowEmpty ? '' : ' with content'}`);
  return value;
}
export function httpUrl(value: unknown): string {
  const input = string(value, 'URL');
  if (hasControlCharacters(input)) bad('URL cannot contain control characters');
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return bad('Invalid URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
    bad('URL must be HTTP(S) without credentials');
  return input;
}
const FORBIDDEN_LINK_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:', 'file:', 'blob:']);
export function linkUrl(value: unknown): string {
  const input = string(value, 'button URL');
  if (hasControlCharacters(input, true)) bad('Button URL cannot contain control characters');
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return bad('Invalid button URL or scheme');
  }
  const protocol = parsed.protocol.toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*:$/u.test(protocol) || FORBIDDEN_LINK_SCHEMES.has(protocol))
    bad('Unsupported button URL scheme');
  if ((protocol === 'http:' || protocol === 'https:') && (parsed.username || parsed.password))
    bad('URL must be HTTP(S) without credentials');
  return input;
}
function normalizeKeyboardStyle(styleInput: unknown): KeyboardStyle | undefined {
  if (styleInput === undefined) return undefined;
  keys(styleInput, ['fontSize'], 'keyboard style', 'HANDLER_CONTRACT');
  if (styleInput.fontSize === undefined) return undefined;
  if (styleInput.fontSize !== 'small') bad('Keyboard fontSize must be small');
  return { fontSize: 'small' };
}
function normalizeKeyboardOptions(optionsInput: unknown): KeyboardStyle | undefined {
  if (optionsInput === undefined) return undefined;
  keys(optionsInput, ['style'], 'keyboard options', 'HANDLER_CONTRACT');
  return normalizeKeyboardStyle(optionsInput.style);
}
function normalizeModal(modalInput: unknown): CommandButtonModal {
  keys(modalInput, ['content', 'confirmText', 'cancelText'], 'button modal', 'HANDLER_CONTRACT');
  const content = string(modalInput.content, 'modal content');
  const checkShort = (value: unknown, label: string): string | undefined => {
    if (value === undefined) return undefined;
    const textValue = string(value, label);
    if ([...textValue].length > 4) bad(`${label} supports at most 4 characters`);
    return textValue;
  };
  const confirmText = checkShort(modalInput.confirmText, 'modal confirmText');
  const cancelText = checkShort(modalInput.cancelText, 'modal cancelText');
  return {
    content,
    ...(confirmText === undefined ? {} : { confirmText }),
    ...(cancelText === undefined ? {} : { cancelText }),
  };
}
function encodeButtonStyle(style: unknown): number {
  if (style === undefined || style === 'secondary' || style === 0) return 0;
  if (style === 'primary' || style === 1) return 1;
  if (style === 2) return 2;
  if (style === 'danger' || style === 3) return 3;
  if (style === 'filled' || style === 4) return 4;
  return bad('Invalid button style');
}
export type PreparedMessage =
  | { readonly kind: 'text'; readonly content: string; readonly bytes: number }
  | {
      readonly kind: 'image';
      readonly source: ImageSource;
      readonly caption?: string;
      readonly bytes: number;
    }
  | {
      readonly kind: 'markdown';
      readonly content: string;
      readonly keyboard?: QQKeyboardPayload;
      readonly bytes: number;
    };

export function copyTarget(target: MessageTarget): MessageTarget {
  if (!isRecord(target)) bad('Invalid message target');
  if (target.scene === 'group')
    return { scene: 'group', groupId: string(target.groupId, 'groupId') };
  if (target.scene === 'private')
    return { scene: 'private', userId: string(target.userId, 'userId') };
  return bad('Unknown target scene');
}
export function copyReply(reply: unknown): ReplyReference | undefined {
  if (reply === undefined) return undefined;
  keys(reply, ['messageId', 'sequence', 'eventId'], 'reply reference', 'HANDLER_CONTRACT');
  const hasMessage = reply.messageId !== undefined || reply.sequence !== undefined;
  const hasEvent = reply.eventId !== undefined;
  if (hasMessage === hasEvent) bad('Invalid reply reference');
  if (hasEvent) {
    if (typeof reply.eventId !== 'string' || !reply.eventId) bad('Invalid reply reference');
    return { eventId: reply.eventId };
  }
  if (
    typeof reply.messageId !== 'string' ||
    !reply.messageId ||
    typeof reply.sequence !== 'number' ||
    !Number.isSafeInteger(reply.sequence) ||
    reply.sequence <= 0
  )
    bad('Invalid reply reference');
  return { messageId: reply.messageId, sequence: reply.sequence };
}
export const targetKey = (target: MessageTarget): string =>
  `${target.scene}\0${target.scene === 'group' ? target.groupId : target.userId}`;
export const text = (content: string): TextMessage => ({ kind: 'text', content });
export const image = (source: ImageSource, options: { caption?: string } = {}): ImageMessage => ({
  kind: 'image',
  source,
  ...options,
});
export const markdown = (
  content: string,
  options: { keyboard?: Keyboard } = {},
): MarkdownMessage => ({ kind: 'markdown', body: { content }, ...options });
/** Lay out buttons in order. The last width repeats; the default is one button per row. */
export function keyboard(
  buttons: readonly KeyboardButton[],
  perRow?: number | readonly number[],
  options?: KeyboardOptions,
): Keyboard;
export function keyboard(buttons: readonly KeyboardButton[], options?: KeyboardOptions): Keyboard;
export function keyboard(rows: Keyboard['rows'], options?: KeyboardOptions): Keyboard;
export function keyboard(
  buttons: readonly KeyboardButton[] | Keyboard['rows'],
  second?: number | readonly number[] | KeyboardOptions,
  third?: KeyboardOptions,
): Keyboard {
  if (!Array.isArray(buttons)) bad('Keyboard requires an array of buttons or rows');
  const secondIsOptions = isRecord(second) && !Array.isArray(second);
  if (Array.isArray(buttons[0]) || (!buttons.length && (second === undefined || secondIsOptions))) {
    if ((second !== undefined && !secondIsOptions) || third !== undefined)
      bad('Specify row widths only for a flat button list');
    const style = normalizeKeyboardOptions(second);
    return {
      kind: 'inline',
      rows: buttons as Keyboard['rows'],
      ...(style === undefined ? {} : { style }),
    };
  }
  if (secondIsOptions && third !== undefined) bad('Unexpected keyboard options argument');
  const perRow = secondIsOptions ? undefined : second;
  const style = normalizeKeyboardOptions(secondIsOptions ? second : third);
  if (perRow !== undefined && typeof perRow !== 'number' && !Array.isArray(perRow))
    bad('Keyboard row widths must be a number or an array');
  const widths: readonly number[] = typeof perRow === 'number' ? [perRow] : (perRow ?? [1]);
  if (!widths.length) bad('Keyboard requires at least one row width');
  for (const width of widths) {
    if (!Number.isInteger(width) || width < 1 || width > 5)
      bad('A keyboard row width must be an integer from 1 to 5');
  }
  const flat = buttons as readonly KeyboardButton[];
  const rows: KeyboardButton[][] = [];
  for (let offset = 0; offset < flat.length;) {
    const width = widths[Math.min(rows.length, widths.length - 1)]!;
    rows.push(flat.slice(offset, offset + width));
    offset += width;
  }
  return { kind: 'inline', rows, ...(style === undefined ? {} : { style }) };
}
export const button = {
  link: (label: string, url: string, options?: ButtonOptions): KeyboardButton => ({
    type: 'link',
    label,
    url,
    ...(options === undefined ? {} : { options }),
  }),
  command: (label: string, command: string, options?: CommandButtonOptions): KeyboardButton => {
    if (options !== undefined && !isRecord(options)) bad('Invalid button options');
    const enter = options === undefined || options.enter === undefined ? false : options.enter;
    if (typeof enter !== 'boolean') bad('Button enter must be boolean');
    if (options?.reply !== undefined && typeof options.reply !== 'boolean')
      bad('Button reply must be boolean');
    const reply = options?.reply;
    let anchor: 1 | undefined;
    if (options?.anchor !== undefined) {
      if (options.anchor !== 1 && options.anchor !== 'image-picker')
        bad('Button anchor must be 1 or image-picker');
      anchor = 1;
    }
    const modal = options?.modal === undefined ? undefined : normalizeModal(options.modal);
    const { enter: _enter, reply: _reply, modal: _modal, anchor: _anchor, ...rest } = options ?? {};
    void _enter;
    void _reply;
    void _modal;
    void _anchor;
    return {
      type: 'command',
      label,
      command,
      enter,
      ...(reply === undefined ? {} : { reply }),
      ...(modal === undefined ? {} : { modal }),
      ...(anchor === undefined ? {} : { anchor }),
      ...(options === undefined ? {} : { options: rest }),
    };
  },
  callback: (
    id: string,
    label: string,
    data = '',
    options?: CallbackButtonOptions,
  ): KeyboardButton => ({
    type: 'callback',
    id,
    label,
    data,
    ...(options === undefined ? {} : { options }),
  }),
};

export function encodeKeyboard(value: Keyboard): QQKeyboardPayload {
  keys(value, ['kind', 'rows', 'style', 'id'], 'keyboard', 'HANDLER_CONTRACT');
  if (value.id !== undefined) bad('Template keyboards are not supported');
  if (
    value.kind !== 'inline' ||
    !Array.isArray(value.rows) ||
    value.rows.length === 0 ||
    value.rows.length > 5
  )
    bad('Keyboard requires 1–5 rows');
  const keyboardStyle = normalizeKeyboardStyle(value.style);
  const seen = new Set<string>();
  return {
    content: {
      rows: Array.from(value.rows, (row) => {
        if (!Array.isArray(row) || row.length === 0 || row.length > 5)
          bad('A keyboard row requires 1–5 buttons');
        return {
          buttons: Array.from(row, (item: KeyboardButton) => {
            if (!isRecord(item)) bad('Invalid button');
            if (item.type === 'link')
              keys(item, ['type', 'label', 'url', 'options'], 'button', 'HANDLER_CONTRACT');
            else if (item.type === 'callback')
              keys(item, ['type', 'id', 'label', 'data', 'options'], 'button', 'HANDLER_CONTRACT');
            else if (item.type === 'command')
              keys(
                item,
                ['type', 'label', 'command', 'enter', 'reply', 'modal', 'anchor', 'options'],
                'button',
                'HANDLER_CONTRACT',
              );
            else return bad('Invalid button type');
            const label = string(item.label, 'button label');
            const options = item.options ?? {};
            keys(
              options,
              item.type === 'callback'
                ? ['id', 'groupId', 'visitedLabel', 'style', 'permission', 'unsupportTips']
                : ['id', 'visitedLabel', 'style', 'permission', 'unsupportTips'],
              'button options',
              'HANDLER_CONTRACT',
            );
            const id =
              item.type === 'callback'
                ? string(item.id, 'callback id')
                : options.id === undefined
                  ? undefined
                  : string(options.id, 'button id');
            if (item.type === 'callback' && options.id !== undefined)
              bad('Callback options cannot override its id');
            if (id !== undefined) {
              if (seen.has(id)) bad(`Duplicate keyboard button id ${id}`);
              seen.add(id);
            }
            const groupId =
              item.type === 'callback' && options.groupId !== undefined
                ? string(options.groupId, 'button groupId')
                : undefined;
            const style = encodeButtonStyle(options.style);
            const unsupportTips =
              options.unsupportTips === undefined
                ? ''
                : string(options.unsupportTips, 'unsupportTips', true);
            const permission = options.permission ?? { type: 'everyone' };
            if (
              !isRecord(permission) ||
              (permission.type !== 'everyone' &&
                permission.type !== 'users' &&
                permission.type !== 'managers')
            )
              bad('Invalid button permission');
            keys(
              permission,
              permission.type === 'users' ? ['type', 'userIds'] : ['type'],
              'button permission',
              'HANDLER_CONTRACT',
            );
            let userIds: string[] | undefined;
            if (permission.type === 'users') {
              if (!Array.isArray(permission.userIds) || !permission.userIds.length)
                bad('Button permission requires user ids');
              userIds = Array.from(permission.userIds, (uid: unknown) =>
                string(uid, 'permission userId'),
              );
            }
            let type: number;
            let data: string;
            let commandFields:
              | {
                  enter: boolean;
                  reply?: boolean;
                  anchor?: number;
                  modal?: { content: string; confirm_text?: string; cancel_text?: string };
                }
              | undefined;
            if (item.type === 'link') {
              type = 0;
              data = linkUrl(item.url);
            } else if (item.type === 'callback') {
              type = 1;
              data = string(item.data, 'callback data', true);
            } else {
              type = 2;
              data = string(item.command, 'button command');
              if (typeof item.enter !== 'boolean') bad('Button enter must be boolean');
              if (item.reply !== undefined && typeof item.reply !== 'boolean')
                bad('Button reply must be boolean');
              if (item.anchor !== undefined && item.anchor !== 1) bad('Button anchor must be 1');
              const modal = item.modal === undefined ? undefined : normalizeModal(item.modal);
              commandFields = {
                enter: item.enter,
                ...(item.reply === undefined ? {} : { reply: item.reply }),
                ...(item.anchor === undefined ? {} : { anchor: item.anchor }),
                ...(modal === undefined
                  ? {}
                  : {
                      modal: {
                        content: modal.content,
                        ...(modal.confirmText === undefined
                          ? {}
                          : { confirm_text: modal.confirmText }),
                        ...(modal.cancelText === undefined
                          ? {}
                          : { cancel_text: modal.cancelText }),
                      },
                    }),
              };
            }
            return {
              ...(id === undefined ? {} : { id }),
              ...(groupId === undefined ? {} : { group_id: groupId }),
              render_data: {
                label,
                visited_label:
                  options.visitedLabel === undefined
                    ? label
                    : string(options.visitedLabel, 'visitedLabel', true),
                style,
              },
              action: {
                type,
                data,
                ...(commandFields ?? {}),
                unsupport_tips: unsupportTips,
                permission: {
                  type: permission.type === 'everyone' ? 2 : permission.type === 'managers' ? 1 : 0,
                  ...(userIds ? { specify_user_ids: userIds } : {}),
                },
              },
            };
          }),
        };
      }),
      ...(keyboardStyle?.fontSize === undefined
        ? {}
        : { style: { font_size: keyboardStyle.fontSize } }),
    },
  };
}

/** Called after keyboard validation, before any QQ request. */
export function assertKeyboardScene(
  keyboard: QQKeyboardPayload | undefined,
  scene: 'group' | 'private',
): void {
  if (
    scene === 'private' &&
    keyboard?.content.rows.some((row) =>
      row.buttons.some((button) => button.action.permission.type === 1),
    )
  )
    bad('Manager-only buttons require a group target');
}

export function snapshotImageSource(
  sourceInput: unknown,
  maxUploadBytes: number,
): { source: ImageSource; bytes: number } {
  if (typeof sourceInput === 'string') {
    const url = httpUrl(sourceInput);
    return { source: url, bytes: Buffer.byteLength(url) };
  }
  if (sourceInput instanceof Uint8Array) {
    if (!sourceInput.length || sourceInput.length > maxUploadBytes)
      throw new FrameworkError('RESOURCE_LIMIT', 'Image size is outside the configured limit');
    const copy = new Uint8Array(sourceInput);
    return { source: copy, bytes: copy.byteLength };
  }
  if (isRecord(sourceInput) && sourceInput.kind === 'uploaded-image') {
    if (
      sourceInput.expiresAt !== undefined &&
      (!Number.isFinite(sourceInput.expiresAt) || typeof sourceInput.expiresAt !== 'number')
    )
      bad('Invalid media expiry');
    const fileInfo = string(sourceInput.fileInfo, 'fileInfo');
    const source: UploadedImage = {
      kind: 'uploaded-image',
      appId: string(sourceInput.appId, 'media appId'),
      apiOrigin: string(sourceInput.apiOrigin, 'media API origin'),
      target: copyTarget(sourceInput.target as MessageTarget),
      fileInfo,
      ...(sourceInput.fileUuid === undefined
        ? {}
        : { fileUuid: string(sourceInput.fileUuid, 'fileUuid') }),
      ...(sourceInput.expiresAt === undefined ? {} : { expiresAt: sourceInput.expiresAt }),
    };
    return { source, bytes: Buffer.byteLength(fileInfo) + 128 };
  }
  return bad('Invalid image source');
}

/** Validate, snapshot and encode once at the boundary; also computes queue byte budget without extra serialization. */
export function prepareMessage(input: MessageInput, maxUploadBytes = 10485760): PreparedMessage {
  if (typeof input === 'string') {
    const content = string(input, 'text');
    return { kind: 'text', content, bytes: Buffer.byteLength(content) + 128 };
  }
  if (!isRecord(input)) bad('Handler must return a message or undefined');
  if (input.kind === 'text') {
    const content = string(input.content, 'text');
    return { kind: 'text', content, bytes: Buffer.byteLength(content) + 128 };
  }
  if (input.kind === 'image') {
    const { source, bytes } = snapshotImageSource(input.source, maxUploadBytes);
    const caption =
      input.caption === undefined ? undefined : string(input.caption, 'caption', true);
    return {
      kind: 'image',
      source,
      ...(caption === undefined ? {} : { caption }),
      bytes: bytes + (caption === undefined ? 0 : Buffer.byteLength(caption)) + 128,
    };
  }
  if (input.kind === 'markdown') {
    if (!isRecord(input.body)) bad('Invalid Markdown body');
    const body = input.body;
    if (body.templateId !== undefined || body.params !== undefined)
      bad('Template Markdown is not supported');
    const content = string(body.content, 'Markdown content');
    const encoded = input.keyboard === undefined ? undefined : encodeKeyboard(input.keyboard);
    return {
      kind: 'markdown',
      content,
      ...(encoded === undefined ? {} : { keyboard: encoded }),
      bytes:
        Buffer.byteLength(content) +
        (encoded === undefined ? 0 : Buffer.byteLength(JSON.stringify(encoded))) +
        128,
    };
  }
  return bad('Unknown message kind');
}
