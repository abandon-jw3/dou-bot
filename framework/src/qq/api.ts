import { QQApi } from '../contracts.js';
import type {
  ApiRequestOptions,
  ApiResponse,
  BotUser,
  HttpMethod,
  InteractionAckCode,
  QQFileResult,
  QQGroupBotState,
  QQGroupMuteState,
  QQMessagePayload,
  QQSetGroupMemberMutesPayload,
  QQUploadImagePayload,
  RequestOptions,
  SendResult,
} from '../contracts.js';
import type { ResolvedOptions } from '../core/config.js';
import { FrameworkError, QQApiError } from '../core/errors.js';
import { everyDense, keys } from '../core/config-validation.js';
import { bounded, hasControlCharacters, isRecord } from '../core/utils.js';
import { systemClock } from '../core/clock.js';
import type { Clock } from '../core/clock.js';
import type { TokenManager } from './token.js';
import type { HttpRuntime } from './http.js';
import { lifetimeSeconds } from './lifetime.js';
import { parseQQGroupBotState } from './bot-state.js';
import { parseQQGroupMuteState, validateSetGroupMemberMutesPayload } from './mute.js';
import { assertKeyboardScene, linkUrl } from '../message/index.js';

function segment(value: string): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value === '.' ||
    value === '..' ||
    hasControlCharacters(value)
  )
    throw new FrameworkError('CONFIG', 'Invalid QQ path identifier');
  return encodeURIComponent(value);
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function safeNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function validateKeyboard(payload: unknown): void {
  const bad = (): never => {
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid QQ keyboard payload');
  };
  if (!isRecord(payload) || payload.id !== undefined) return bad();
  keys(payload, ['content', 'id'], 'keyboard', 'HANDLER_CONTRACT');
  if (!isRecord(payload.content)) return bad();
  keys(payload.content, ['rows', 'style'], 'keyboard content', 'HANDLER_CONTRACT');
  if (
    !Array.isArray(payload.content.rows) ||
    !payload.content.rows.length ||
    payload.content.rows.length > 5
  )
    return bad();
  if (payload.content.style !== undefined) {
    if (!isRecord(payload.content.style)) return bad();
    keys(payload.content.style, ['font_size'], 'keyboard style', 'HANDLER_CONTRACT');
    if (
      payload.content.style.font_size !== undefined &&
      payload.content.style.font_size !== 'small'
    )
      return bad();
  }
  const ids = new Set<string>();
  for (const row of payload.content.rows as unknown[]) {
    if (!isRecord(row)) return bad();
    keys(row, ['buttons'], 'keyboard row', 'HANDLER_CONTRACT');
    if (!Array.isArray(row.buttons) || !row.buttons.length || row.buttons.length > 5) return bad();
    for (const button of row.buttons as unknown[]) {
      if (!isRecord(button) || !isRecord(button.render_data) || !isRecord(button.action))
        return bad();
      keys(
        button,
        ['id', 'group_id', 'render_data', 'action'],
        'keyboard button',
        'HANDLER_CONTRACT',
      );
      if (button.id !== undefined) {
        if (!hasText(button.id) || ids.has(button.id)) return bad();
        ids.add(button.id);
      }
      const render = button.render_data;
      const action = button.action;
      keys(render, ['label', 'visited_label', 'style'], 'button render_data', 'HANDLER_CONTRACT');
      keys(
        action,
        ['type', 'data', 'reply', 'enter', 'anchor', 'unsupport_tips', 'modal', 'permission'],
        'button action',
        'HANDLER_CONTRACT',
      );
      if (
        !hasText(render.label) ||
        (render.visited_label !== undefined && typeof render.visited_label !== 'string') ||
        (render.style !== undefined &&
          (!safeNumber(render.style) || (render.style as number) > 4)) ||
        (action.type !== 0 && action.type !== 1 && action.type !== 2) ||
        typeof action.data !== 'string' ||
        (action.type === 1 && !hasText(button.id)) ||
        (button.group_id !== undefined && (action.type !== 1 || !hasText(button.group_id))) ||
        (action.unsupport_tips !== undefined && typeof action.unsupport_tips !== 'string') ||
        !isRecord(action.permission)
      )
        return bad();
      if (action.type === 0) linkUrl(action.data);
      if (action.type === 2 && !hasText(action.data)) return bad();
      if (action.type !== 2) {
        if (
          action.enter !== undefined ||
          action.reply !== undefined ||
          action.anchor !== undefined ||
          action.modal !== undefined
        )
          return bad();
      } else {
        if (
          (action.enter !== undefined && typeof action.enter !== 'boolean') ||
          (action.reply !== undefined && typeof action.reply !== 'boolean') ||
          (action.anchor !== undefined && (!safeNumber(action.anchor) || action.anchor === 0))
        )
          return bad();
        if (action.modal !== undefined) {
          if (!isRecord(action.modal)) return bad();
          keys(
            action.modal,
            ['content', 'confirm_text', 'cancel_text'],
            'button modal',
            'HANDLER_CONTRACT',
          );
          if (
            !hasText(action.modal.content) ||
            (action.modal.confirm_text !== undefined &&
              (!hasText(action.modal.confirm_text) || [...action.modal.confirm_text].length > 4)) ||
            (action.modal.cancel_text !== undefined &&
              (!hasText(action.modal.cancel_text) || [...action.modal.cancel_text].length > 4))
          )
            return bad();
        }
      }
      keys(
        action.permission,
        ['type', 'specify_user_ids'],
        'button permission',
        'HANDLER_CONTRACT',
      );
      if (
        action.permission.type !== 0 &&
        action.permission.type !== 1 &&
        action.permission.type !== 2
      )
        return bad();
      const users: unknown = action.permission.specify_user_ids;
      if (
        (users !== undefined && (!Array.isArray(users) || !everyDense(users, hasText))) ||
        (action.permission.type === 0 && (!Array.isArray(users) || !users.length))
      )
        return bad();
    }
  }
}
export function validateMessagePayload(payload: QQMessagePayload): void {
  if (!isRecord(payload) || ![0, 2, 7].includes(payload.msg_type))
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid QQ message type');
  const messageReference = payload.msg_id !== undefined;
  if (
    (messageReference &&
      (typeof payload.msg_id !== 'string' ||
        !payload.msg_id ||
        !Number.isSafeInteger(payload.msg_seq) ||
        (payload.msg_seq ?? 0) <= 0)) ||
    (!messageReference && payload.msg_seq !== undefined) ||
    (messageReference && payload.event_id !== undefined) ||
    (payload.event_id !== undefined && (typeof payload.event_id !== 'string' || !payload.event_id))
  )
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid reply reference');
  if (
    payload.msg_type === 0 &&
    (typeof payload.content !== 'string' ||
      !payload.content.trim() ||
      payload.markdown !== undefined ||
      payload.media !== undefined ||
      payload.keyboard !== undefined)
  )
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid text payload');
  if (
    payload.msg_type === 7 &&
    (!isRecord(payload.media) ||
      typeof payload.media.file_info !== 'string' ||
      !payload.media.file_info ||
      (payload.content !== undefined && typeof payload.content !== 'string') ||
      payload.markdown !== undefined ||
      payload.keyboard !== undefined)
  )
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid media payload');
  if (payload.msg_type === 2) {
    const markdown = payload.markdown;
    if (
      !isRecord(markdown) ||
      payload.content !== undefined ||
      payload.media !== undefined ||
      !hasText(markdown.content) ||
      markdown.custom_template_id !== undefined ||
      markdown.params !== undefined
    )
      throw new FrameworkError('HANDLER_CONTRACT', 'Invalid Markdown payload');
    if (payload.keyboard !== undefined) validateKeyboard(payload.keyboard);
  }
}

export class HttpQQApi extends QQApi {
  constructor(
    private readonly config: ResolvedOptions,
    private readonly http: HttpRuntime,
    private readonly tokens: TokenManager,
    private readonly clock: Clock = systemClock,
  ) {
    super();
  }
  override async request<T = unknown>(
    method: HttpMethod,
    path: string,
    options: ApiRequestOptions = {},
  ): Promise<ApiResponse<T>> {
    return (await this.perform(method, path, options, false)) as ApiResponse<T>;
  }
  private async perform(
    method: HttpMethod,
    path: string,
    options: ApiRequestOptions,
    textResponse: boolean,
  ): Promise<ApiResponse<unknown>> {
    if (!isRecord(options))
      throw new FrameworkError('HANDLER_CONTRACT', 'QQ request options must be an object');
    // The caller may reuse its options while token acquisition is pending.
    options = { ...options };
    this.http.assertAllowed(options.signal);
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('\\') ||
      path.includes('#') ||
      hasControlCharacters(path, true)
    )
      throw new FrameworkError('CONFIG', 'QQ API path must be an origin-relative path');
    const url = new URL(path, this.config.api.baseUrl);
    if (url.origin !== this.config.api.baseUrl)
      throw new FrameworkError('CONFIG', 'QQ API origin changed');
    for (const [key, value] of Object.entries(options.query ?? {}))
      if (value !== undefined) url.searchParams.set(key, String(value));
    const serialized = options.body === undefined ? undefined : JSON.stringify(options.body);
    const deadline = this.http.deadline(options.timeoutMs);
    let token: string;
    const waiting = this.http.observer?.start(
      'qq.token.wait',
      {
        ...(this.http.observer.context(options.signal) ??
          this.http.observer.root(this.config.appId)),
        appId: this.config.appId,
      },
      options.signal,
    );
    try {
      token = await bounded(
        this.tokens.getToken(),
        deadline,
        options.signal,
        this.clock,
        () =>
          new FrameworkError('TRANSPORT', 'QQ HTTP request timed out while waiting for a token'),
      );
    } catch (error) {
      waiting?.fail(error, options.signal);
      throw error;
    } finally {
      waiting?.end();
    }
    this.http.assertAllowed(options.signal);
    const { response, text } = await this.http.request(
      url.href,
      {
        method,
        headers: {
          Authorization: `QQBot ${token}`,
          'X-Union-Appid': this.config.appId,
          ...(serialized === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(serialized === undefined ? {} : { body: serialized }),
      },
      options,
      false,
      deadline,
    );
    const traceId = response.headers.get('x-tps-trace-id') ?? undefined;
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    const code = isRecord(data) ? data.code : undefined;
    if (!response.ok || (code !== undefined && code !== 0 && code !== '0')) {
      if (response.status === 401 || code === 11244 || code === '11244')
        this.tokens.invalidate(token);
      let message =
        isRecord(data) && typeof data.message === 'string'
          ? data.message
          : `QQ HTTP ${response.status}`;
      const sensitiveValues = [...this.tokens.sensitive(), token];
      const redact = (value: string) => {
        for (const sensitive of sensitiveValues)
          if (sensitive) value = value.split(sensitive).join('[redacted]');
        return value;
      };
      for (const sensitive of sensitiveValues)
        if (sensitive) message = message.split(sensitive).join('[redacted]');
      throw new QQApiError(message, {
        method,
        path,
        httpStatus: response.status,
        ...(typeof code === 'number' || typeof code === 'string'
          ? { qqCode: typeof code === 'string' ? redact(code) : code }
          : {}),
        ...(traceId === undefined ? {} : { traceId: redact(traceId) }),
      });
    }
    if (!textResponse && (data === undefined || typeof data === 'string'))
      throw new FrameworkError('PROTOCOL', 'QQ endpoint returned non-JSON data');
    return { data, status: response.status, ...(traceId === undefined ? {} : { traceId }) };
  }
  override async getSelf(options?: RequestOptions): Promise<BotUser> {
    const { data } = await this.request('GET', '/users/@me', options);
    if (!isRecord(data) || typeof data.id !== 'string' || !data.id)
      throw new FrameworkError('PROTOCOL', 'Missing QQ bot identity');
    return {
      id: data.id,
      ...(typeof data.username === 'string' ? { username: data.username } : {}),
      raw: data,
    };
  }
  override async getGateway(options?: RequestOptions): Promise<{ url: string }> {
    const { data } = await this.request('GET', '/gateway', options);
    if (!isRecord(data) || typeof data.url !== 'string')
      throw new FrameworkError('PROTOCOL', 'Missing QQ gateway URL');
    let url: URL;
    try {
      url = new URL(data.url);
    } catch {
      throw new FrameworkError('PROTOCOL', 'Invalid QQ gateway URL');
    }
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash)
      throw new FrameworkError('PROTOCOL', 'Invalid QQ gateway URL');
    return { url: url.href };
  }
  private async send(
    path: string,
    payload: QQMessagePayload,
    scene: 'group' | 'private',
    options?: RequestOptions,
    trusted = false,
  ): Promise<SendResult> {
    if (!trusted) validateMessagePayload(payload);
    assertKeyboardScene(payload.keyboard, scene);
    const { data, traceId } = await this.request('POST', path, { ...options, body: payload });
    if (!isRecord(data)) throw new FrameworkError('PROTOCOL', 'Invalid QQ send response');
    const tracing = traceId === undefined ? {} : { traceId };
    if (typeof data.audit_id === 'string' && data.audit_id)
      return {
        status: 'pending-audit',
        auditId: data.audit_id,
        ...(typeof data.id === 'string' ? { messageId: data.id } : {}),
        ...tracing,
        raw: data,
      };
    if (typeof data.id !== 'string' || !data.id)
      throw new FrameworkError('PROTOCOL', 'Missing message or audit id');
    const timestamp = typeof data.timestamp === 'string' ? Date.parse(data.timestamp) : NaN;
    return {
      status: 'sent',
      messageId: data.id,
      ...(Number.isFinite(timestamp) ? { timestamp } : {}),
      ...tracing,
      raw: data,
    };
  }
  /** Internal path for DefaultQQClient: payload was compiled from a validated PreparedMessage. */
  sendPrepared(
    scene: 'group' | 'private',
    id: string,
    payload: QQMessagePayload,
    options?: RequestOptions,
  ): Promise<SendResult> {
    return this.send(
      scene === 'group'
        ? `/v2/groups/${segment(id)}/messages`
        : `/v2/users/${segment(id)}/messages`,
      payload,
      scene,
      options,
      true,
    );
  }
  override sendGroupMessage(
    id: string,
    payload: QQMessagePayload,
    options?: RequestOptions,
  ): Promise<SendResult> {
    return this.send(`/v2/groups/${segment(id)}/messages`, payload, 'group', options);
  }
  override sendPrivateMessage(
    id: string,
    payload: QQMessagePayload,
    options?: RequestOptions,
  ): Promise<SendResult> {
    return this.send(`/v2/users/${segment(id)}/messages`, payload, 'private', options);
  }
  private async upload(
    path: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
    trusted = false,
  ): Promise<QQFileResult> {
    if (!trusted) {
      if (
        !isRecord(payload) ||
        payload.file_type !== 1 ||
        payload.srv_send_msg !== false ||
        (payload.url === undefined) === (payload.file_data === undefined)
      )
        throw new FrameworkError('HANDLER_CONTRACT', 'Invalid image upload request');
      if (payload.url !== undefined) {
        let url: URL;
        try {
          url = new URL(payload.url);
        } catch {
          throw new FrameworkError('HANDLER_CONTRACT', 'Invalid image upload URL');
        }
        if (
          !hasText(payload.url) ||
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new FrameworkError('HANDLER_CONTRACT', 'Invalid image upload URL');
      } else {
        if (typeof payload.file_data !== 'string' || !payload.file_data)
          throw new FrameworkError('HANDLER_CONTRACT', 'Invalid base64 image data');
        if (payload.file_data.length > Math.ceil(this.config.api.maxUploadBytes / 3) * 4)
          throw new FrameworkError('RESOURCE_LIMIT', 'Image size is outside the configured limit');
        if (
          payload.file_data.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/u.test(payload.file_data)
        )
          throw new FrameworkError('HANDLER_CONTRACT', 'Invalid base64 image data');
        if (Buffer.byteLength(payload.file_data, 'base64') > this.config.api.maxUploadBytes)
          throw new FrameworkError('RESOURCE_LIMIT', 'Image size is outside the configured limit');
      }
    }
    const { data } = await this.request('POST', path, { ...options, body: payload });
    if (!isRecord(data) || typeof data.file_info !== 'string' || !data.file_info)
      throw new FrameworkError('PROTOCOL', 'Missing uploaded image info');
    const ttl = data.ttl === undefined ? undefined : lifetimeSeconds(data.ttl);
    return {
      file_info: data.file_info,
      ...(typeof data.file_uuid === 'string' ? { file_uuid: data.file_uuid } : {}),
      ...(ttl === undefined ? {} : { ttl }),
    };
  }
  /** Internal path for DefaultQQClient: URL or base64 was just produced from validated input. */
  uploadPrepared(
    scene: 'group' | 'private',
    id: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
  ): Promise<QQFileResult> {
    return this.upload(
      scene === 'group' ? `/v2/groups/${segment(id)}/files` : `/v2/users/${segment(id)}/files`,
      payload,
      options,
      true,
    );
  }
  override uploadGroupImage(
    id: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
  ): Promise<QQFileResult> {
    return this.upload(`/v2/groups/${segment(id)}/files`, payload, options);
  }
  override uploadPrivateImage(
    id: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
  ): Promise<QQFileResult> {
    return this.upload(`/v2/users/${segment(id)}/files`, payload, options);
  }
  override async deleteGroupMessage(
    id: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> {
    await this.perform(
      'DELETE',
      `/v2/groups/${segment(id)}/messages/${segment(messageId)}`,
      options ?? {},
      true,
    );
  }
  override async deletePrivateMessage(
    id: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> {
    await this.perform(
      'DELETE',
      `/v2/users/${segment(id)}/messages/${segment(messageId)}`,
      options ?? {},
      true,
    );
  }
  override async acknowledgeInteraction(
    id: string,
    code: InteractionAckCode = 0,
    options?: RequestOptions,
  ): Promise<void> {
    if (!Number.isSafeInteger(code) || code < 0 || code > 5)
      throw new FrameworkError('HANDLER_CONTRACT', 'Invalid interaction code');
    await this.perform('PUT', `/interactions/${segment(id)}`, { ...options, body: { code } }, true);
  }
  override async getGroupBotState(
    groupId: string,
    options?: RequestOptions,
  ): Promise<QQGroupBotState> {
    const { data } = await this.request('GET', `/v2/groups/${segment(groupId)}/bot_state`, options);
    return parseQQGroupBotState(data);
  }
  override async getGroupMuteState(
    groupId: string,
    options?: RequestOptions,
  ): Promise<QQGroupMuteState> {
    const { data } = await this.request(
      'GET',
      `/v2/groups/${segment(groupId)}/restrict_chat_setting`,
      options,
    );
    return parseQQGroupMuteState(data);
  }
  async setPreparedGroupMemberMutes(
    groupId: string,
    payload: QQSetGroupMemberMutesPayload,
    options?: RequestOptions,
  ): Promise<void> {
    await this.perform(
      'POST',
      `/v2/groups/${segment(groupId)}/restrict_chat_setting`,
      { ...options, body: payload },
      true,
    );
  }
  override setGroupMemberMutes(
    groupId: string,
    payload: QQSetGroupMemberMutesPayload,
    options?: RequestOptions,
  ): Promise<void> {
    const validated = validateSetGroupMemberMutesPayload(payload);
    return this.setPreparedGroupMemberMutes(groupId, validated, options);
  }
}
