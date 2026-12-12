import type {
  MessageTarget,
  QQMessagePayload,
  QQReplyFields,
  QQUploadImagePayload,
  RequestOptions,
  SendOptions,
  SendResult,
  UploadedImage,
} from '../contracts.js';
import type { ResolvedOptions } from '../core/config.js';
import { FrameworkError } from '../core/errors.js';
import { targetKey } from '../message/index.js';
import type { PreparedMessage } from '../message/index.js';
import type { HttpQQApi } from './api.js';
import type { Clock } from '../core/clock.js';

/** Encodes the snapshots owned by ManagedQQClient and sends them through QQ HTTP. */
export class DefaultQQClient {
  constructor(
    readonly api: HttpQQApi,
    private readonly options: ResolvedOptions,
    private readonly clock: Clock,
  ) {}
  /** Internal path: target/message/options are owned snapshots; preserve bytes through upload and send. */
  async sendPreparedMessage(
    target: MessageTarget,
    message: PreparedMessage,
    options: SendOptions = {},
  ): Promise<SendResult> {
    const reply: QQReplyFields = options.reply
      ? 'eventId' in options.reply && options.reply.eventId !== undefined
        ? { event_id: options.reply.eventId }
        : { msg_id: options.reply.messageId, msg_seq: options.reply.sequence }
      : {};
    let payload: QQMessagePayload;
    if (message.kind === 'text') payload = { ...reply, msg_type: 0, content: message.content };
    else if (message.kind === 'markdown')
      payload = {
        ...reply,
        msg_type: 2,
        markdown: { content: message.content },
        ...(message.keyboard === undefined ? {} : { keyboard: message.keyboard }),
      };
    else {
      const source = message.source;
      const uploaded =
        typeof source === 'string' || source instanceof Uint8Array
          ? await this.uploadPreparedImage(target, source, options)
          : source;
      if (
        uploaded.appId !== this.options.appId ||
        uploaded.apiOrigin !== this.options.api.baseUrl ||
        targetKey(uploaded.target) !== targetKey(target)
      )
        throw new FrameworkError(
          'HANDLER_CONTRACT',
          'Uploaded image belongs to a different bot, origin or target',
        );
      if (uploaded.expiresAt !== undefined && uploaded.expiresAt <= this.clock.wallTime())
        throw new FrameworkError('HANDLER_CONTRACT', 'Uploaded image has expired');
      payload = {
        ...reply,
        msg_type: 7,
        content: message.caption || ' ',
        media: { file_info: uploaded.fileInfo },
      };
    }
    return this.api.sendPrepared(
      target.scene,
      target.scene === 'group' ? target.groupId : target.userId,
      payload,
      options,
    );
  }
  /** Inputs here already belong to the SDK snapshot; do not copy image bytes a second time. */
  async uploadPreparedImage(
    target: MessageTarget,
    source: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<UploadedImage> {
    if (
      source instanceof Uint8Array &&
      (!source.length || source.length > this.options.api.maxUploadBytes)
    )
      throw new FrameworkError('RESOURCE_LIMIT', 'Image size is outside the configured limit');
    const payload: QQUploadImagePayload =
      typeof source === 'string'
        ? { file_type: 1, srv_send_msg: false, url: source }
        : {
            file_type: 1,
            srv_send_msg: false,
            file_data: Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString(
              'base64',
            ),
          };
    const started = this.clock.wallTime();
    const file = await this.api.uploadPrepared(
      target.scene,
      target.scene === 'group' ? target.groupId : target.userId,
      payload,
      options,
    );
    return Object.freeze({
      kind: 'uploaded-image',
      appId: this.options.appId,
      apiOrigin: this.options.api.baseUrl,
      target: Object.freeze({ ...target }),
      fileInfo: file.file_info,
      ...(file.file_uuid === undefined ? {} : { fileUuid: file.file_uuid }),
      ...(file.ttl === undefined ? {} : { expiresAt: started + file.ttl * 1000 }),
    });
  }
}
