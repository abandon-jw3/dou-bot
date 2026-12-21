import type { HttpQQApi } from './api.js';
import { QQApi, QQClient } from '../contracts.js';
import type {
  ApiRequestOptions,
  BotUser,
  GroupBasicInfo,
  GroupBotState,
  GroupMemberMuteChange,
  GroupMuteState,
  HttpMethod,
  MessageInput,
  MessageTarget,
  MuteExpiration,
  MuteMemberOptions,
  QQFileResult,
  QQMessagePayload,
  QQReplyFields,
  QQUploadImagePayload,
  RequestOptions,
  SendOptions,
  SendResult,
  UploadedImage,
} from '../contracts.js';
import type { ResolvedOptions } from '../core/config.js';
import { OutboundQueue, prepareSendOptions } from '../core/outbound.js';
import type { OutboundLanePriority, PreparedSendOptions } from '../core/outbound.js';
import type { ActiveDispatchResult, ActiveOutboundScheduler } from '../core/active-scheduler.js';
import type { PassiveClaim } from '../core/passive-window.js';
import type { Clock } from '../core/clock.js';
import { errorOf, FrameworkError } from '../core/errors.js';
import {
  assertKeyboardScene,
  copyTarget,
  prepareMessage,
  snapshotImageSource,
  targetKey,
} from '../message/index.js';
import type { PreparedMessage } from '../message/index.js';
import { bounded, isRecord } from '../core/utils.js';
import type { Diagnostics } from '../diagnostics/observer.js';
import { createClientFacade } from './facade.js';
import { integer, keys } from '../core/config-validation.js';
import { toGroupBasicInfo } from './group-info.js';
import { toGroupBotState } from './bot-state.js';
import {
  checkGroupId,
  prepareGroupMemberMutes,
  toGroupMuteState,
  validateSetGroupMemberMutesPayload,
} from './mute.js';

const strBytes = (value: unknown): number =>
  typeof value === 'string' ? Buffer.byteLength(value) : 0;

function optionsSnapshot<T extends RequestOptions>(input: unknown): T {
  if (input === undefined) return {} as T;
  if (!isRecord(input))
    throw new FrameworkError('HANDLER_CONTRACT', 'Request options must be an object');
  return { ...input } as unknown as T;
}

function uploadSnapshot(payload: QQUploadImagePayload): {
  snapshot: QQUploadImagePayload;
  bytes: number;
} {
  if (!isRecord(payload)) return { snapshot: payload, bytes: 128 };
  const snapshot = { ...payload };
  const payloadBytes =
    typeof snapshot.file_data === 'string'
      ? snapshot.file_data.length
      : typeof snapshot.url === 'string'
        ? Buffer.byteLength(snapshot.url)
        : 0;
  return { snapshot, bytes: payloadBytes + 256 };
}

function jsonSnapshot<T>(value: T): { cloned: T; bytes: number } {
  const text = JSON.stringify(value);
  if (text === undefined) return { cloned: undefined as T, bytes: 0 };
  return { cloned: JSON.parse(text) as T, bytes: Buffer.byteLength(text) };
}

function withSignalScope<T>(
  parent: AbortSignal | undefined,
  child: AbortSignal,
  operation: () => Promise<T>,
  observer?: Diagnostics,
  signals?: Set<AbortSignal>,
): Promise<T> {
  const trackSignal = signals !== undefined;
  const inheritObserver = parent !== undefined && observer !== undefined;
  if (!trackSignal && !inheritObserver) return operation();
  if (trackSignal) signals.add(child);
  if (inheritObserver) observer.inherit(parent, child);
  const cleanup = () => {
    if (trackSignal) signals.delete(child);
    if (inheritObserver) observer.unbind(child);
  };
  try {
    return operation().finally(cleanup);
  } catch (error) {
    cleanup();
    throw error;
  }
}

type LaneScheduler = <T>(
  bytes: number,
  run: (signal: AbortSignal) => Promise<T>,
  options: RequestOptions,
) => Promise<T>;

class ManagedQQApi extends QQApi {
  readonly #raw: HttpQQApi;
  readonly #observe: <T>(operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly #run: LaneScheduler;
  readonly #control: LaneScheduler;
  constructor(
    raw: HttpQQApi,
    observe: <T>(operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>,
    run: LaneScheduler,
    control: LaneScheduler,
  ) {
    super();
    this.#raw = raw;
    this.#observe = observe;
    this.#run = run;
    this.#control = control;
  }
  #call<T>(
    input: RequestOptions | undefined,
    prepare: () => { bytes: number; invoke: (options: RequestOptions) => Promise<T> },
    schedule: LaneScheduler = this.#run,
  ): Promise<T> {
    return this.#observe(() => {
      const options = optionsSnapshot(input);
      const { bytes, invoke } = prepare();
      return schedule(bytes, (signal) => invoke({ ...options, signal }), options);
    }, input?.signal);
  }
  #send(
    id: string,
    payload: QQMessagePayload,
    input: RequestOptions | undefined,
    send: (id: string, payload: QQMessagePayload, options: RequestOptions) => Promise<SendResult>,
  ): Promise<SendResult> {
    return this.#call(input, () => {
      const { cloned, bytes: bodyBytes } = jsonSnapshot(payload);
      return {
        bytes: strBytes(id) + bodyBytes + 128,
        invoke: (options) => send(id, cloned, options),
      };
    });
  }
  #upload(
    id: string,
    payload: QQUploadImagePayload,
    input: RequestOptions | undefined,
    upload: (
      id: string,
      payload: QQUploadImagePayload,
      options: RequestOptions,
    ) => Promise<QQFileResult>,
  ): Promise<QQFileResult> {
    return this.#call(input, () => {
      const { snapshot, bytes } = uploadSnapshot(payload);
      return { bytes, invoke: (options) => upload(id, snapshot, options) };
    });
  }
  #delete(
    id: string,
    messageId: string,
    input: RequestOptions | undefined,
    del: (id: string, messageId: string, options: RequestOptions) => Promise<void>,
  ): Promise<void> {
    return this.#call(input, () => ({
      bytes: strBytes(id) + strBytes(messageId) + 128,
      invoke: (options) => del(id, messageId, options),
    }));
  }
  #readGroup<T>(
    groupId: string,
    input: RequestOptions | undefined,
    read: (options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    return this.#call(input, () => ({
      bytes: strBytes(groupId) + 128,
      invoke: read,
    }));
  }
  override readonly request: QQApi['request'] = <T = unknown>(
    method: HttpMethod,
    path: string,
    input?: ApiRequestOptions,
  ) =>
    this.#observe(() => {
      const options = optionsSnapshot<ApiRequestOptions>(input);
      const { signal: _signal, query, body, ...rest } = options;
      void _signal;
      const querySnap = query === undefined ? undefined : jsonSnapshot(query);
      const bodySnap = body === undefined ? undefined : jsonSnapshot(body);
      const copied: ApiRequestOptions = {
        ...rest,
        ...(querySnap?.cloned === undefined ? {} : { query: querySnap.cloned }),
        ...(bodySnap?.cloned === undefined ? {} : { body: bodySnap.cloned }),
      };
      const bytes = strBytes(path) + (querySnap?.bytes ?? 0) + (bodySnap?.bytes ?? 0) + 128;
      return this.#run(
        bytes,
        (signal) => this.#raw.request<T>(method, path, { ...copied, signal }),
        options,
      );
    }, input?.signal);
  override readonly getSelf: QQApi['getSelf'] = (input) =>
    this.#call(input, () => ({ bytes: 128, invoke: (options) => this.#raw.getSelf(options) }));
  override readonly getGateway: QQApi['getGateway'] = (input) =>
    this.#call(input, () => ({ bytes: 128, invoke: (options) => this.#raw.getGateway(options) }));
  override readonly sendGroupMessage: QQApi['sendGroupMessage'] = (groupId, payload, input) =>
    this.#send(groupId, payload, input, (id, body, options) =>
      this.#raw.sendGroupMessage(id, body, options),
    );
  override readonly sendPrivateMessage: QQApi['sendPrivateMessage'] = (userId, payload, input) =>
    this.#send(userId, payload, input, (id, body, options) =>
      this.#raw.sendPrivateMessage(id, body, options),
    );
  override readonly uploadGroupImage: QQApi['uploadGroupImage'] = (groupId, payload, input) =>
    this.#upload(groupId, payload, input, (id, body, options) =>
      this.#raw.uploadGroupImage(id, body, options),
    );
  override readonly uploadPrivateImage: QQApi['uploadPrivateImage'] = (userId, payload, input) =>
    this.#upload(userId, payload, input, (id, body, options) =>
      this.#raw.uploadPrivateImage(id, body, options),
    );
  override readonly deleteGroupMessage: QQApi['deleteGroupMessage'] = (groupId, messageId, input) =>
    this.#delete(groupId, messageId, input, (id, msgId, options) =>
      this.#raw.deleteGroupMessage(id, msgId, options),
    );
  override readonly deletePrivateMessage: QQApi['deletePrivateMessage'] = (
    userId,
    messageId,
    input,
  ) =>
    this.#delete(userId, messageId, input, (id, msgId, options) =>
      this.#raw.deletePrivateMessage(id, msgId, options),
    );
  override readonly acknowledgeInteraction: QQApi['acknowledgeInteraction'] = (
    interactionId,
    code = 0,
    input,
  ) =>
    this.#call(
      input,
      () => ({
        bytes: strBytes(interactionId) + 128,
        invoke: (options) => this.#raw.acknowledgeInteraction(interactionId, code, options),
      }),
      this.#control,
    );
  override readonly getGroupInfo: QQApi['getGroupInfo'] = (groupId, input) =>
    this.#readGroup(groupId, input, (options) => this.#raw.getGroupInfo(groupId, options));
  override readonly getGroupBotState: QQApi['getGroupBotState'] = (groupId, input) =>
    this.#readGroup(groupId, input, (options) => this.#raw.getGroupBotState(groupId, options));
  override readonly getGroupMuteState: QQApi['getGroupMuteState'] = (groupId, input) =>
    this.#readGroup(groupId, input, (options) => this.#raw.getGroupMuteState(groupId, options));
  override readonly setGroupMemberMutes: QQApi['setGroupMemberMutes'] = (groupId, payload, input) =>
    this.#call(input, () => {
      const validated = validateSetGroupMemberMutesPayload(payload);
      return {
        bytes: strBytes(groupId) + Buffer.byteLength(JSON.stringify(validated)) + 128,
        invoke: (options) => this.#raw.setPreparedGroupMemberMutes(groupId, validated, options),
      };
    });
}

/** Explicit account client. The raw HTTP API never escapes this wrapper. */
export class ManagedQQClient extends QQClient {
  override readonly api: QQApi;
  private readonly controls: OutboundQueue;
  constructor(
    private readonly rawApi: HttpQQApi,
    private readonly config: ResolvedOptions,
    private readonly queue: OutboundQueue,
    private readonly activeScheduler: ActiveOutboundScheduler,
    private readonly allowed: (signal?: AbortSignal, admitted?: boolean) => void,
    private readonly managed: Set<AbortSignal>,
    private readonly isContextSignal: (signal: AbortSignal) => boolean,
    private readonly report: (error: unknown) => void,
    private readonly clock: Clock,
    private readonly observer?: Diagnostics,
  ) {
    super();
    // Protocol acknowledgments must not wait behind user messages, but still need
    // their own bounded operation lifetime, including token refresh and shutdown.
    this.controls = new OutboundQueue(
      {
        concurrency: config.execution.concurrency,
        queueCapacity: 0,
        queueMaxBytes: config.execution.queueMaxBytes,
      },
      clock,
      observer,
      'control',
    );
    this.api = new ManagedQQApi(
      rawApi,
      (operation, signal) => this.observe(operation, signal),
      (bytes, run, options) => this.run(bytes, run, options),
      (bytes, run, options) => this.schedule(this.controls, bytes, run, options),
    );
  }
  private observe<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const contextual = signal instanceof AbortSignal && this.isContextSignal(signal);
    let result: Promise<T>;
    try {
      result = operation();
    } catch (error) {
      result = Promise.reject(errorOf(error));
    }
    result.catch((error: unknown) => {
      if (!contextual) this.report(error);
    });
    return result;
  }
  private target(input: MessageTarget): MessageTarget {
    if (
      isRecord(input) &&
      'appId' in input &&
      input.appId !== undefined &&
      input.appId !== this.config.appId
    )
      throw new FrameworkError('HANDLER_CONTRACT', 'Target belongs to a different bot');
    return copyTarget(input);
  }
  idleControls(deadline: number): Promise<void> {
    return this.controls.idle(deadline);
  }
  closeControls(): void {
    this.controls.close();
  }
  private run<T>(
    bytes: number,
    run: (signal: AbortSignal) => Promise<T>,
    options: RequestOptions,
    priority: OutboundLanePriority = 'interactive',
    admitted = false,
    broadcast = false,
  ): Promise<T> {
    return this.schedule(this.queue, bytes, run, options, priority, admitted, broadcast);
  }
  private schedule<T>(
    queue: OutboundQueue,
    bytes: number,
    run: (signal: AbortSignal) => Promise<T>,
    options: RequestOptions,
    priority: OutboundLanePriority = 'interactive',
    admitted = false,
    broadcast = false,
  ): Promise<T> {
    this.allowed(options.signal, admitted);
    return queue.run(
      this.config.appId,
      bytes,
      async (signal) => {
        this.managed.add(signal);
        try {
          return await run(signal);
        } finally {
          this.managed.delete(signal);
        }
      },
      options.signal,
      priority,
      broadcast,
    );
  }
  validateDelivery(target: MessageTarget, message: PreparedMessage) {
    if (message.kind === 'markdown') assertKeyboardScene(message.keyboard, target.scene);
    if (
      message.kind !== 'image' ||
      typeof message.source === 'string' ||
      message.source instanceof Uint8Array
    )
      return;
    const uploaded = message.source;
    if (
      uploaded.appId !== this.config.appId ||
      uploaded.apiOrigin !== this.config.api.baseUrl ||
      targetKey(uploaded.target) !== targetKey(target)
    )
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'Uploaded image belongs to a different bot, origin or target',
      );
    if (uploaded.expiresAt !== undefined && uploaded.expiresAt <= this.clock.wallTime())
      throw new FrameworkError('HANDLER_CONTRACT', 'Uploaded image has expired');
  }
  /** Internal path: target/message/options are owned snapshots; preserve bytes through upload and send. */
  private async sendRawPrepared(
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
          ? await this.uploadRawPrepared(target, source, options)
          : source;
      payload = {
        ...reply,
        msg_type: 7,
        content: message.caption || ' ',
        media: { file_info: uploaded.fileInfo },
      };
    }
    return this.rawApi.sendPrepared(
      target.scene,
      target.scene === 'group' ? target.groupId : target.userId,
      payload,
      options,
    );
  }
  /** Inputs here already belong to the SDK snapshot; enforce per-bot maxUploadBytes without re-copying. */
  private async uploadRawPrepared(
    target: MessageTarget,
    source: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<UploadedImage> {
    if (
      source instanceof Uint8Array &&
      (!source.length || source.length > this.config.api.maxUploadBytes)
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
    const file = await this.rawApi.uploadPrepared(
      target.scene,
      target.scene === 'group' ? target.groupId : target.userId,
      payload,
      options,
    );
    return Object.freeze({
      kind: 'uploaded-image',
      appId: this.config.appId,
      apiOrigin: this.config.api.baseUrl,
      target: Object.freeze({ ...target }),
      fileInfo: file.file_info,
      ...(file.file_uuid === undefined ? {} : { fileUuid: file.file_uuid }),
      ...(file.ttl === undefined ? {} : { expiresAt: started + Math.round(file.ttl * 1000) }),
    });
  }
  override getSelf(options?: RequestOptions): Promise<BotUser> {
    return this.api.getSelf(options);
  }
  override sendMessage(
    targetInput: MessageTarget,
    input: MessageInput,
    options: SendOptions = {},
  ): Promise<SendResult> {
    return this.observe(() => {
      const target = this.target(targetInput);
      const message = prepareMessage(input, this.config.api.maxUploadBytes);
      if (!isRecord(options))
        throw new FrameworkError('HANDLER_CONTRACT', 'Send options must be an object');
      return this.sendPreparedMessage(target, message, options);
    }, options?.signal);
  }
  /** The event ledger already owns this snapshot and its errors. */
  sendPreparedMessage(
    target: MessageTarget,
    message: PreparedMessage,
    options: SendOptions,
  ): Promise<SendResult> {
    return this.sendManaged(target, message, prepareSendOptions(options)).then(
      (dispatched) => dispatched.result,
    );
  }
  /** Dual-plane message dispatch shared by QQClient, EventTask, and MessageSender. */
  sendManaged(
    target: MessageTarget,
    message: PreparedMessage,
    controls: PreparedSendOptions,
    admitted = false,
  ): Promise<ActiveDispatchResult> {
    const { reply, request: requestOptions } = controls;
    const callerSignal = requestOptions.signal;
    const effectiveAdmitted =
      admitted ||
      (callerSignal !== undefined &&
        (this.isContextSignal(callerSignal) || this.managed.has(callerSignal)));
    this.allowed(callerSignal, effectiveAdmitted);
    integer(requestOptions.timeoutMs, this.config.api.requestTimeoutMs, 'request timeout');
    this.validateDelivery(target, message);

    if (reply !== undefined) {
      return this.run(
        message.bytes,
        (signal) => {
          this.validateDelivery(target, message);
          return this.sendRawPrepared(target, message, { ...requestOptions, reply, signal });
        },
        requestOptions,
        controls.lane,
        effectiveAdmitted,
      ).then((result) => ({ result, delivery: 'passive' as const }));
    }

    const expiresAt = this.clock.monotonic() + (controls.ttlMs ?? Infinity);
    const deliver = async (signal: AbortSignal, reservation: PassiveClaim | (() => void)) => {
      const now = this.clock.monotonic();
      if (now >= expiresAt)
        throw new FrameworkError('BROADCAST_EXPIRED', 'Outbound message TTL expired');
      let payload = message;
      if (controls.beforeSend) {
        signal.throwIfAborted();
        const deadline = new AbortController();
        const checkSignal = AbortSignal.any([signal, deadline.signal]);
        const address = Object.freeze({ ...target, appId: this.config.appId });
        const decision = await bounded(
          Promise.resolve(
            controls.beforeSend(
              typeof reservation === 'function' ? 'active' : 'passive',
              checkSignal,
              address,
            ),
          ),
          Math.min(expiresAt, now + this.config.api.requestTimeoutMs),
          signal,
          this.clock,
          () => {
            const error = new FrameworkError('BROADCAST_EXPIRED', 'Broadcast check timed out');
            deadline.abort(error);
            return error;
          },
        );
        signal.throwIfAborted();
        if (decision === false)
          throw new DOMException('Broadcast cancelled before delivery', 'AbortError');
        if (decision !== true) {
          payload = prepareMessage(decision, this.config.api.maxUploadBytes);
          if (payload.bytes > message.bytes)
            throw new FrameworkError('RESOURCE_LIMIT', 'Replacement exceeds reserved message size');
        }
      }
      signal.throwIfAborted();
      this.validateDelivery(target, payload);
      const reference =
        typeof reservation === 'function'
          ? undefined
          : { messageId: reservation.messageId, sequence: reservation.commit() };
      if (typeof reservation === 'function') reservation();
      return this.sendRawPrepared(target, payload, {
        ...requestOptions,
        ...(reference ? { reply: reference } : {}),
        signal,
      });
    };
    const runDelivery = (signal: AbortSignal, reservation: PassiveClaim | (() => void)) =>
      withSignalScope(
        callerSignal,
        signal,
        () =>
          this.run(
            message.bytes,
            (runSignal) => deliver(runSignal, reservation),
            { ...requestOptions, signal },
            controls.priority,
            true,
            controls.broadcast,
          ),
        this.observer,
      );
    return this.activeScheduler.enqueue({
      appId: this.config.appId,
      ...(target.scene === 'group' ? { groupId: target.groupId } : {}),
      bytes: message.bytes,
      priority: controls.priority,
      passiveMode: controls.passive,
      ...(controls.ttlMs === undefined ? {} : { ttlMs: controls.ttlMs }),
      ...(callerSignal === undefined ? {} : { signal: callerSignal }),
      sendPassive: (claim, signal) => {
        const sent = claim.scope.tail.then(() => {
          signal.throwIfAborted();
          return runDelivery(signal, claim);
        });
        claim.scope.tail = sent.then(
          () => {},
          () => {},
        );
        return sent;
      },
      sendActive: (signal, commit) => runDelivery(signal, commit),
    });
  }
  override uploadImage(
    targetInput: MessageTarget,
    sourceInput: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<UploadedImage> {
    return this.observe(() => {
      const target = this.target(targetInput);
      const checked = snapshotImageSource(sourceInput, this.config.api.maxUploadBytes);
      if (!(typeof checked.source === 'string' || checked.source instanceof Uint8Array))
        throw new FrameworkError('HANDLER_CONTRACT', 'Invalid upload');
      const source = checked.source;
      const copied = optionsSnapshot(options);
      return this.run(
        checked.bytes + 128,
        (signal) => this.uploadRawPrepared(target, source, { ...copied, signal }),
        copied,
      );
    }, options?.signal);
  }
  override deleteMessage(
    targetInput: MessageTarget,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> {
    return this.observe(() => {
      const target = this.target(targetInput);
      const copied = optionsSnapshot(options);
      const id = target.scene === 'group' ? target.groupId : target.userId;
      const bytes = Buffer.byteLength(id) + strBytes(messageId) + 128;
      return this.run(
        bytes,
        (signal) =>
          target.scene === 'group'
            ? this.rawApi.deleteGroupMessage(id, messageId, { ...copied, signal })
            : this.rawApi.deletePrivateMessage(id, messageId, { ...copied, signal }),
        copied,
      );
    }, options?.signal);
  }
  private readGroup<T>(
    groupId: string,
    options: RequestOptions | undefined,
    read: (id: string, options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    return this.observe(() => {
      const checked = checkGroupId(groupId);
      const copied = optionsSnapshot(options);
      return this.run(
        Buffer.byteLength(checked) + 128,
        (signal) => read(checked, { ...copied, signal }),
        copied,
      );
    }, options?.signal);
  }
  override getGroupInfo(groupId: string, options?: RequestOptions): Promise<GroupBasicInfo> {
    return this.readGroup(groupId, options, async (id, request) =>
      toGroupBasicInfo(await this.rawApi.getGroupInfo(id, request)),
    );
  }
  override getGroupBotState(groupId: string, options?: RequestOptions): Promise<GroupBotState> {
    return this.readGroup(groupId, options, async (id, request) =>
      toGroupBotState(await this.rawApi.getGroupBotState(id, request)),
    );
  }
  override getGroupMuteState(groupId: string, options?: RequestOptions): Promise<GroupMuteState> {
    return this.readGroup(groupId, options, async (id, request) =>
      toGroupMuteState(await this.rawApi.getGroupMuteState(id, request)),
    );
  }
  override setGroupMemberMutes(
    groupId: string,
    changes: readonly GroupMemberMuteChange[],
    options?: RequestOptions,
  ): Promise<void> {
    return this.observe(() => this.changeMutes(groupId, changes, options), options?.signal);
  }
  private changeMutes(
    groupId: string,
    changes: readonly GroupMemberMuteChange[],
    options?: RequestOptions,
  ): Promise<void> {
    const copied = optionsSnapshot(options);
    const prepared = prepareGroupMemberMutes(groupId, changes, this.clock.wallTime());
    return this.run(
      prepared.bytes,
      (signal) =>
        this.rawApi.setPreparedGroupMemberMutes(prepared.groupId, prepared.payload, {
          ...copied,
          signal,
        }),
      copied,
    );
  }
  override muteGroupMember(
    groupId: string,
    userId: string,
    until: MuteExpiration,
    options?: MuteMemberOptions,
  ): Promise<void> {
    return this.observe(() => {
      if (options !== undefined)
        keys(options, ['op', 'signal', 'timeoutMs'], 'mute options', 'HANDLER_CONTRACT');
      const op = options?.op ?? 'add';
      if (op !== 'add' && op !== 'update')
        throw new FrameworkError('HANDLER_CONTRACT', 'Mute op must be add or update');
      const { op: _op, ...rest } = options ?? {};
      void _op;
      return this.changeMutes(groupId, [{ op, userId, until }], rest);
    }, options?.signal);
  }
  override unmuteGroupMember(
    groupId: string,
    userId: string,
    options?: RequestOptions,
  ): Promise<void> {
    return this.setGroupMemberMutes(groupId, [{ op: 'del', userId }], options);
  }
}

/** Context-scoped facade: every public operation is counted, cancelled and drained with its event. */
export function scopedClient(
  client: QQClient,
  signal: AbortSignal,
  track: <T>(operation: () => Promise<T>) => Promise<T>,
  signals?: Set<AbortSignal>,
  observer?: Diagnostics,
): QQClient {
  return createClientFacade(
    () => client,
    <T, Options extends RequestOptions>(
      operation: (options?: Options) => Promise<T>,
      input?: Options,
    ) =>
      track(() => {
        signal.throwIfAborted();
        const options = optionsSnapshot<Options>(input);
        const combined = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
        const call = () => operation({ ...options, signal: combined });
        return combined === signal
          ? call()
          : withSignalScope(signal, combined, call, observer, signals);
      }),
  );
}
