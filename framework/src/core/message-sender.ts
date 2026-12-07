import { MessageSender } from '../contracts.js';
import type {
  BroadcastFailure,
  BroadcastItemResult,
  BroadcastMessage,
  BroadcastOptions,
  BroadcastResult,
  BroadcastTargetInput,
  GroupRoutes,
  MessageInput,
  SendOptions,
  SendResult,
  SendTarget,
} from '../contracts.js';
import type { BotRuntime } from './bot-runtime.js';
import { parseSendControls } from './outbound.js';
import type { OutboundLanePriority, OutboundQueue, ParsedSendControls } from './outbound.js';
import type { ActiveDispatchResult } from './active-scheduler.js';
import { addressId } from './group-routes.js';
import { keys } from './config-validation.js';
import { bounded, isRecord } from './utils.js';
import { errorOf, FrameworkError } from './errors.js';
import { copyReply, prepareMessage } from '../message/index.js';
import type { PreparedMessage } from '../message/index.js';
import type { Clock } from './clock.js';
import { systemClock } from './clock.js';
import type { Diagnostics } from '../diagnostics/observer.js';

function validateSendTarget(input: unknown): SendTarget {
  if (!isRecord(input)) throw new FrameworkError('HANDLER_CONTRACT', 'Invalid send target');
  const copied = { ...input } as SendTarget;
  if (copied.scene === 'group') addressId(copied.groupId);
  else if (copied.scene === 'private') addressId(copied.userId);
  else throw new FrameworkError('HANDLER_CONTRACT', 'Unknown target scene');
  if (copied.appId !== undefined) addressId(copied.appId);
  else if (copied.scene !== 'group')
    throw new FrameworkError('HANDLER_CONTRACT', 'Private sending requires appId');
  return copied;
}

function extractBroadcastTarget(recipient: unknown): SendTarget {
  if (!isRecord(recipient))
    throw new FrameworkError(
      'HANDLER_CONTRACT',
      'Broadcast recipient must be a send target or { target } object',
    );
  const candidate = 'target' in recipient ? recipient.target : recipient;
  return validateSendTarget(candidate);
}

function classifyBroadcastError(
  error: Error,
  signal?: AbortSignal,
): 'failed' | 'expired' | 'cancelled' {
  if (error instanceof FrameworkError && error.code === 'BROADCAST_EXPIRED') return 'expired';
  if (
    signal?.aborted ||
    error.name === 'AbortError' ||
    (error instanceof FrameworkError && error.code === 'INVALID_STATE')
  )
    return 'cancelled';
  return 'failed';
}

export class Sender extends MessageSender {
  private readonly unresolved = Symbol('unresolved route');
  private readonly pendingLookups = new Set<Promise<void>>();
  private readonly lookupWaiters = new Set<() => void>();

  constructor(
    private readonly routes: GroupRoutes,
    private readonly queue: OutboundQueue,
    private readonly runtime: (appId: string) => BotRuntime,
    private readonly available: (managed: boolean) => boolean,
    private readonly report: (error: unknown, appId?: string, sourceAppId?: string) => void,
    private readonly sourceAccount: (signal?: AbortSignal) => string | undefined,
    private readonly maxUpload: number,
    private readonly clock: Clock = systemClock,
    private readonly observer?: Diagnostics,
  ) {
    super();
  }

  get hasPendingLookups(): boolean {
    return this.pendingLookups.size > 0;
  }

  private notifyLookups(): void {
    for (const check of [...this.lookupWaiters]) check();
  }

  async idle(deadline = Infinity): Promise<void> {
    if (!this.pendingLookups.size) return;
    let check!: () => void;
    const wait = new Promise<void>((resolve) => {
      check = () => {
        if (!this.pendingLookups.size) resolve();
      };
      this.lookupWaiters.add(check);
      check();
    });
    try {
      await bounded(wait, deadline, undefined, this.clock);
    } finally {
      this.lookupWaiters.delete(check);
    }
  }

  private dispatchPrepared(
    target: SendTarget,
    message: PreparedMessage,
    send: SendOptions,
    controls: ParsedSendControls,
    admitted: boolean,
    onResolvedAppId?: (appId: string) => void,
  ): Promise<ActiveDispatchResult & { readonly appId: string }> {
    if (target.appId !== undefined) {
      const appId = target.appId;
      onResolvedAppId?.(appId);
      return this.runtime(appId)
        .sendManaged(target, message, send, admitted)
        .then((dispatched) => ({ ...dispatched, appId }));
    }

    const groupId = target.groupId;
    const lookupPriority: OutboundLanePriority = controls.hasExplicitPriority
      ? controls.priority
      : send.reply !== undefined
        ? 'interactive'
        : 'normal';

    let release!: () => void;
    const handoff = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pendingLookups.add(handoff);
    const finishHandoff = () => {
      this.pendingLookups.delete(handoff);
      release();
      this.notifyLookups();
    };

    // Route lookups occupy a bounded Fast-Plane job and release the slot before active scheduling.
    const lookup = this.queue.run(
      this.unresolved,
      message.bytes,
      async (signal) => {
        const obs = this.observer?.start('route.lookup', this.observer.context(signal), signal);
        try {
          const resolved = await bounded(
            this.routes.resolve(groupId),
            Infinity,
            signal,
            this.clock,
          );
          signal.throwIfAborted();
          if (!resolved.appId) throw new FrameworkError('ROUTE_NOT_FOUND', 'No bot address');
          return resolved;
        } catch (error) {
          obs?.fail(error, signal);
          throw error;
        } finally {
          obs?.end();
        }
      },
      send.signal,
      lookupPriority,
    );

    return lookup.then(
      (address) => {
        try {
          onResolvedAppId?.(address.appId);
          return this.runtime(address.appId)
            .sendManaged(address, message, send, true)
            .then((dispatched) => ({ ...dispatched, appId: address.appId }));
        } finally {
          finishHandoff();
        }
      },
      (error: unknown) => {
        finishHandoff();
        throw error;
      },
    );
  }

  override sendMessage(
    target: SendTarget,
    input: MessageInput,
    options: SendOptions = {},
  ): Promise<SendResult> {
    let operation: Promise<SendResult>;
    let destination: string | undefined;
    let source: string | undefined;
    try {
      if (!isRecord(target) || !isRecord(options))
        throw new FrameworkError('HANDLER_CONTRACT', 'Invalid send target or options');
      source = this.sourceAccount(
        options.signal instanceof AbortSignal ? options.signal : undefined,
      );
      if (!this.available(source !== undefined))
        throw new FrameworkError('INVALID_STATE', 'Application does not accept background sends');
      const copied = validateSendTarget(target);
      destination = copied.appId;
      const controls = parseSendControls(options);
      const message = prepareMessage(input, this.maxUpload);
      const reply = copyReply(options.reply);
      const { reply: _reply, ...rest } = options;
      void _reply;
      const send: SendOptions = {
        ...rest,
        ...(reply === undefined ? {} : { reply }),
      };
      operation = this.dispatchPrepared(
        copied,
        message,
        send,
        controls,
        source !== undefined,
        (appId) => {
          destination = appId;
        },
      ).then((dispatched) => dispatched.result);
    } catch (error) {
      operation = Promise.reject(errorOf(error));
    }
    operation.catch((error: unknown) => this.report(error, destination, source));
    return operation;
  }

  override broadcast<T extends BroadcastTargetInput>(
    recipients: readonly T[],
    message: BroadcastMessage<T>,
    options: BroadcastOptions<T> = {},
  ): Promise<BroadcastResult> {
    let source: string | undefined;
    try {
      if (!Array.isArray(recipients))
        throw new FrameworkError('HANDLER_CONTRACT', 'Broadcast recipients must be an array');
      const items: readonly T[] = recipients;
      for (let i = 0; i < items.length; i++) {
        if (!(i in items))
          throw new FrameworkError(
            'HANDLER_CONTRACT',
            'Broadcast recipients must be a dense array',
          );
      }
      const rawOptions: unknown = options;
      if (!isRecord(rawOptions))
        throw new FrameworkError('HANDLER_CONTRACT', 'Broadcast options must be an object');
      const { signal, onItemResult } = options;
      keys(
        rawOptions,
        ['priority', 'passive', 'ttlMs', 'signal', 'onItemResult'],
        'broadcast options',
        'HANDLER_CONTRACT',
      );
      if (signal !== undefined && !(signal instanceof AbortSignal))
        throw new FrameworkError('HANDLER_CONTRACT', 'Broadcast signal must be an AbortSignal');
      if (onItemResult !== undefined && typeof onItemResult !== 'function')
        throw new FrameworkError('HANDLER_CONTRACT', 'Broadcast onItemResult must be a function');

      source = this.sourceAccount(signal);
      if (!this.available(source !== undefined))
        throw new FrameworkError('INVALID_STATE', 'Application does not accept background sends');

      const controls = parseSendControls(options);
      const builder = typeof message === 'function' ? message : undefined;
      const staticPrepared =
        typeof message === 'function' ? undefined : prepareMessage(message, this.maxUpload);
      const targets = items.map((recipient) => extractBroadcastTarget(recipient));
      const total = items.length;

      if (total === 0) {
        return Promise.resolve(
          Object.freeze({
            total: 0,
            sent: 0,
            sentPassive: 0,
            sentActive: 0,
            failed: 0,
            expired: 0,
            cancelled: 0,
            failures: Object.freeze([]),
          }),
        );
      }

      const sendOptions: SendOptions = {
        priority: controls.priority,
        passive: controls.passive,
        ...(controls.ttlMs === undefined ? {} : { ttlMs: controls.ttlMs }),
        ...(signal === undefined ? {} : { signal }),
      };
      const admitted = source !== undefined;
      const reportSource = source;

      let sent = 0;
      let sentPassive = 0;
      let sentActive = 0;
      let failed = 0;
      let expired = 0;
      let cancelled = 0;
      const failures: BroadcastFailure[] = [];

      const invokeCallback = async (
        itemResult: BroadcastItemResult<T>,
        appId?: string,
      ): Promise<void> => {
        if (!onItemResult) return;
        try {
          await onItemResult(itemResult);
        } catch (callbackError) {
          this.report(callbackError, appId, reportSource);
        }
      };

      const tasks = items.map(async (recipient, index) => {
        const target = targets[index]!;
        let resolvedAppId: string | undefined = target.appId;
        try {
          signal?.throwIfAborted();
          const prepared = staticPrepared ?? prepareMessage(builder!(recipient), this.maxUpload);
          const dispatched = await this.dispatchPrepared(
            target,
            prepared,
            sendOptions,
            controls,
            admitted,
            (appId) => {
              resolvedAppId = appId;
            },
          );
          sent++;
          if (dispatched.delivery === 'passive') sentPassive++;
          else sentActive++;
          await invokeCallback(
            Object.freeze({
              status: 'sent' as const,
              index,
              recipient,
              target,
              appId: dispatched.appId,
              delivery: dispatched.delivery,
              result: dispatched.result,
            }),
            dispatched.appId,
          );
        } catch (rawError) {
          const error = errorOf(rawError);
          const status = classifyBroadcastError(error, signal);
          if (status === 'expired') expired++;
          else if (status === 'cancelled') cancelled++;
          else failed++;
          failures.push(
            Object.freeze({
              index,
              target,
              ...(resolvedAppId === undefined ? {} : { appId: resolvedAppId }),
              status,
              error,
            }),
          );
          await invokeCallback(
            Object.freeze({
              status,
              index,
              recipient,
              target,
              ...(resolvedAppId === undefined ? {} : { appId: resolvedAppId }),
              error,
            }),
            resolvedAppId,
          );
        }
      });

      return Promise.all(tasks).then(() => {
        failures.sort((a, b) => a.index - b.index);
        return Object.freeze({
          total,
          sent,
          sentPassive,
          sentActive,
          failed,
          expired,
          cancelled,
          failures: Object.freeze(failures),
        });
      });
    } catch (error) {
      return Promise.reject(errorOf(error));
    }
  }
}
