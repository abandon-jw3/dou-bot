import type { HttpQQApi } from './api.js';
import type { DefaultQQClient } from './client.js';
import { QQApi, QQClient } from '../contracts.js';
import type {
  ApiRequestOptions,
  ApiResponse,
  BotUser,
  GroupBasicInfo,
  GroupBotState,
  GroupMemberMuteChange,
  GroupMuteState,
  HttpMethod,
  InteractionAckCode,
  MessageInput,
  MessageTarget,
  MuteExpiration,
  MuteMemberOptions,
  QQFileResult,
  QQGroupBotState,
  QQGroupInfo,
  QQGroupMuteState,
  QQMessagePayload,
  QQSetGroupMemberMutesPayload,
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
import { copyTarget, prepareMessage } from '../message/index.js';
import type { PreparedMessage } from '../message/index.js';
import { bounded, isRecord } from '../core/utils.js';
import type { Diagnostics } from '../diagnostics/observer.js';
import { createClientFacade } from './facade.js';
import { keys } from '../core/config-validation.js';
import { toGroupBasicInfo } from './group-info.js';
import { toGroupBotState } from './bot-state.js';
import {
  checkGroupId,
  prepareGroupMemberMutes,
  toGroupMuteState,
  validateSetGroupMemberMutesPayload,
} from './mute.js';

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

class ManagedQQApi extends QQApi {
  readonly #raw: HttpQQApi;
  readonly #observe: <T>(operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  readonly #run: <T>(
    bytes: number,
    run: (signal: AbortSignal) => Promise<T>,
    options: RequestOptions,
  ) => Promise<T>;
  readonly #control: <T>(
    bytes: number,
    run: (signal: AbortSignal) => Promise<T>,
    options: RequestOptions,
  ) => Promise<T>;
  constructor(
    raw: HttpQQApi,
    observe: <T>(operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>,
    run: <T>(
      bytes: number,
      run: (signal: AbortSignal) => Promise<T>,
      options: RequestOptions,
    ) => Promise<T>,
    control: <T>(
      bytes: number,
      run: (signal: AbortSignal) => Promise<T>,
      options: RequestOptions,
    ) => Promise<T>,
  ) {
    super();
    this.#raw = raw;
    this.#observe = observe;
    this.#run = run;
    this.#control = control;
  }
  override readonly request = <T = unknown>(
    method: HttpMethod,
    path: string,
    input?: ApiRequestOptions,
  ): Promise<ApiResponse<T>> =>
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
      const bytes =
        (typeof path === 'string' ? Buffer.byteLength(path) : 0) +
        (querySnap?.bytes ?? 0) +
        (bodySnap?.bytes ?? 0) +
        128;
      return this.#run(
        bytes,
        (signal) => this.#raw.request<T>(method, path, { ...copied, signal }),
        options,
      );
    }, input?.signal);
  override readonly getSelf = (input?: RequestOptions): Promise<BotUser> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      return this.#run(128, (signal) => this.#raw.getSelf({ ...options, signal }), options);
    }, input?.signal);
  override readonly getGateway = (input?: RequestOptions): Promise<{ url: string }> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      return this.#run(128, (signal) => this.#raw.getGateway({ ...options, signal }), options);
    }, input?.signal);
  override readonly sendGroupMessage = (
    groupId: string,
    payload: QQMessagePayload,
    input?: RequestOptions,
  ): Promise<SendResult> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const { cloned, bytes: bodyBytes } = jsonSnapshot(payload);
      const bytes =
        (typeof groupId === 'string' ? Buffer.byteLength(groupId) : 0) + bodyBytes + 128;
      return this.#run(
        bytes,
        (signal) => this.#raw.sendGroupMessage(groupId, cloned, { ...options, signal }),
        options,
      );
    }, input?.signal);
  override readonly sendPrivateMessage = (
    userId: string,
    payload: QQMessagePayload,
    input?: RequestOptions,
  ): Promise<SendResult> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const { cloned, bytes: bodyBytes } = jsonSnapshot(payload);
      const bytes = (typeof userId === 'string' ? Buffer.byteLength(userId) : 0) + bodyBytes + 128;
      return this.#run(
        bytes,
        (signal) => this.#raw.sendPrivateMessage(userId, cloned, { ...options, signal }),
        options,
      );
    }, input?.signal);
  override readonly uploadGroupImage = (
    groupId: string,
    payload: QQUploadImagePayload,
    input?: RequestOptions,
  ): Promise<QQFileResult> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const { snapshot, bytes } = uploadSnapshot(payload);
      return this.#run(
        bytes,
        (signal) => this.#raw.uploadGroupImage(groupId, snapshot, { ...options, signal }),
        options,
      );
    }, input?.signal);
  override readonly uploadPrivateImage = (
    userId: string,
    payload: QQUploadImagePayload,
    input?: RequestOptions,
  ): Promise<QQFileResult> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const { snapshot, bytes } = uploadSnapshot(payload);
      return this.#run(
        bytes,
        (signal) => this.#raw.uploadPrivateImage(userId, snapshot, { ...options, signal }),
        options,
      );
    }, input?.signal);
  override readonly deleteGroupMessage = (
    groupId: string,
    messageId: string,
    input?: RequestOptions,
  ): Promise<void> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const bytes =
        (typeof groupId === 'string' ? Buffer.byteLength(groupId) : 0) +
        (typeof messageId === 'string' ? Buffer.byteLength(messageId) : 0) +
        128;
      return this.#run(
        bytes,
        (signal) => this.#raw.deleteGroupMessage(groupId, messageId, { ...options, signal }),
        options,
      );
    }, input?.signal);
  override readonly deletePrivateMessage = (
    userId: string,
    messageId: string,
    input?: RequestOptions,
  ): Promise<void> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const bytes =
        (typeof userId === 'string' ? Buffer.byteLength(userId) : 0) +
        (typeof messageId === 'string' ? Buffer.byteLength(messageId) : 0) +
        128;
      return this.#run(
        bytes,
        (signal) => this.#raw.deletePrivateMessage(userId, messageId, { ...options, signal }),
        options,
      );
    }, input?.signal);
  override readonly acknowledgeInteraction = (
    interactionId: string,
    code: InteractionAckCode = 0,
    input?: RequestOptions,
  ): Promise<void> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const bytes =
        (typeof interactionId === 'string' ? Buffer.byteLength(interactionId) : 0) + 128;
      return this.#control(
        bytes,
        (signal) => this.#raw.acknowledgeInteraction(interactionId, code, { ...options, signal }),
        options,
      );
    }, input?.signal);
  #readGroup<T>(
    groupId: string,
    input: RequestOptions | undefined,
    read: (options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    return this.#observe(() => {
      const options = optionsSnapshot(input);
      const bytes = (typeof groupId === 'string' ? Buffer.byteLength(groupId) : 0) + 128;
      return this.#run(bytes, (signal) => read({ ...options, signal }), options);
    }, input?.signal);
  }
  override readonly getGroupInfo = (
    groupId: string,
    input?: RequestOptions,
  ): Promise<QQGroupInfo> =>
    this.#readGroup(groupId, input, (options) => this.#raw.getGroupInfo(groupId, options));
  override readonly getGroupBotState = (
    groupId: string,
    input?: RequestOptions,
  ): Promise<QQGroupBotState> =>
    this.#readGroup(groupId, input, (options) => this.#raw.getGroupBotState(groupId, options));
  override readonly getGroupMuteState = (
    groupId: string,
    input?: RequestOptions,
  ): Promise<QQGroupMuteState> =>
    this.#readGroup(groupId, input, (options) => this.#raw.getGroupMuteState(groupId, options));
  override readonly setGroupMemberMutes = (
    groupId: string,
    payload: QQSetGroupMemberMutesPayload,
    input?: RequestOptions,
  ): Promise<void> =>
    this.#observe(() => {
      const options = optionsSnapshot(input);
      const validated = validateSetGroupMemberMutesPayload(payload);
      const bodyBytes = Buffer.byteLength(JSON.stringify(validated));
      const bytes =
        (typeof groupId === 'string' ? Buffer.byteLength(groupId) : 0) + bodyBytes + 128;
      return this.#run(
        bytes,
        (signal) =>
          this.#raw.setPreparedGroupMemberMutes(groupId, validated, { ...options, signal }),
        options,
      );
    }, input?.signal);
}

/** Explicit account client. The raw client and API never escape this wrapper. */
export class ManagedQQClient extends QQClient {
  override readonly api: QQApi;
  private readonly controls: OutboundQueue;
  constructor(
    private readonly raw: DefaultQQClient,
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
      raw.api,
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
  ): Promise<T> {
    return this.schedule(this.queue, bytes, run, options, priority, admitted);
  }
  private schedule<T>(
    queue: OutboundQueue,
    bytes: number,
    run: (signal: AbortSignal) => Promise<T>,
    options: RequestOptions,
    priority: OutboundLanePriority = 'interactive',
    admitted = false,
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
    );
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

    if (reply !== undefined) {
      return this.run(
        message.bytes,
        (signal) =>
          this.raw.sendPreparedMessage(target, message, { ...requestOptions, reply, signal }),
        requestOptions,
        controls.lane,
        effectiveAdmitted,
      ).then((result) => ({ result, delivery: 'passive' as const }));
    }

    const withObserver = <T>(signal: AbortSignal, op: () => Promise<T>): Promise<T> => {
      const inherited = callerSignal !== undefined && this.observer !== undefined;
      if (inherited) this.observer.inherit(callerSignal, signal);
      try {
        return op().finally(() => {
          if (inherited) this.observer?.unbind(signal);
        });
      } catch (error) {
        if (inherited) this.observer?.unbind(signal);
        throw error;
      }
    };

    const expiresAt = this.clock.monotonic() + (controls.ttlMs ?? Infinity);
    const deliver = async (signal: AbortSignal, reservation: PassiveClaim | (() => void)) => {
      let payload = message;
      if (controls.beforeSend) {
        signal.throwIfAborted();
        const now = this.clock.monotonic();
        if (now >= expiresAt) throw new FrameworkError('BROADCAST_EXPIRED', 'Broadcast expired');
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
      const reference =
        typeof reservation === 'function'
          ? undefined
          : { messageId: reservation.messageId, sequence: reservation.commit() };
      if (typeof reservation === 'function') reservation();
      return this.raw.sendPreparedMessage(target, payload, {
        ...requestOptions,
        ...(reference ? { reply: reference } : {}),
        signal,
      });
    };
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
          return withObserver(signal, () =>
            this.run(
              message.bytes,
              (runSignal) => deliver(runSignal, claim),
              { ...requestOptions, signal },
              controls.priority,
              effectiveAdmitted,
            ),
          );
        });
        claim.scope.tail = sent.then(
          () => {},
          () => {},
        );
        return sent;
      },
      sendActive: (signal, commit) =>
        withObserver(signal, () =>
          this.run(
            message.bytes,
            (runSignal) => deliver(runSignal, commit),
            { ...requestOptions, signal },
            controls.priority,
            effectiveAdmitted,
          ),
        ),
    });
  }
  override uploadImage(
    targetInput: MessageTarget,
    sourceInput: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<UploadedImage> {
    return this.observe(() => {
      const target = this.target(targetInput);
      const checked = prepareMessage(
        { kind: 'image', source: sourceInput },
        this.config.api.maxUploadBytes,
      );
      if (
        checked.kind !== 'image' ||
        !(typeof checked.source === 'string' || checked.source instanceof Uint8Array)
      )
        throw new FrameworkError('HANDLER_CONTRACT', 'Invalid upload');
      const source = checked.source;
      const copied = optionsSnapshot(options);
      return this.run(
        checked.bytes,
        (signal) => this.raw.uploadPreparedImage(target, source, { ...copied, signal }),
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
      const bytes =
        Buffer.byteLength(id) +
        (typeof messageId === 'string' ? Buffer.byteLength(messageId) : 0) +
        128;
      return this.run(
        bytes,
        (signal) =>
          target.scene === 'group'
            ? this.raw.api.deleteGroupMessage(id, messageId, { ...copied, signal })
            : this.raw.api.deletePrivateMessage(id, messageId, { ...copied, signal }),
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
      toGroupBasicInfo(await this.raw.api.getGroupInfo(id, request)),
    );
  }
  override getGroupBotState(groupId: string, options?: RequestOptions): Promise<GroupBotState> {
    return this.readGroup(groupId, options, async (id, request) =>
      toGroupBotState(await this.raw.api.getGroupBotState(id, request)),
    );
  }
  override getGroupMuteState(groupId: string, options?: RequestOptions): Promise<GroupMuteState> {
    return this.readGroup(groupId, options, async (id, request) =>
      toGroupMuteState(await this.raw.api.getGroupMuteState(id, request)),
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
        this.raw.api.setPreparedGroupMemberMutes(prepared.groupId, prepared.payload, {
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
        const registered = combined !== signal;
        if (registered) {
          signals?.add(combined);
          observer?.inherit(signal, combined);
        }
        try {
          return operation({ ...options, signal: combined }).finally(() => {
            if (registered) {
              signals?.delete(combined);
              observer?.unbind(combined);
            }
          });
        } catch (error) {
          if (registered) {
            signals?.delete(combined);
            observer?.unbind(combined);
          }
          throw error;
        }
      }),
  );
}
