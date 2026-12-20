import { MessageSender } from '../contracts.js';
import type {
  BotTarget,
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
import type { ManagedQQClient } from '../qq/managed-client.js';
import { prepareSendOptions } from './outbound.js';
import type { OutboundQueue, PreparedSendOptions } from './outbound.js';
import type { ActiveDispatchResult } from './active-scheduler.js';
import { addressId } from './group-routes.js';
import { keys } from './config-validation.js';
import { bounded, waitUntilIdle, isRecord } from './utils.js';
import { errorOf, FrameworkError } from './errors.js';
import { prepareMessage } from '../message/index.js';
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
  return Object.freeze(copied);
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
  private pendingLookups = 0;
  private readonly lookupWaiters = new Set<() => void>();

  constructor(
    private readonly routes: GroupRoutes,
    private readonly queue: OutboundQueue,
    private readonly client: (appId: string) => ManagedQQClient,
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
    return this.pendingLookups > 0;
  }

  idle(deadline = Infinity): Promise<void> {
    return waitUntilIdle(this.lookupWaiters, () => !this.hasPendingLookups, deadline, this.clock);
  }

  private dispatchPrepared(
    target: SendTarget,
    message: PreparedMessage,
    send: PreparedSendOptions,
    admitted: boolean,
    onResolvedAppId: (appId: string) => void,
  ): Promise<ActiveDispatchResult & { readonly appId: string }> {
    const dispatch = (address: BotTarget, accepted: boolean) => {
      const { appId } = address;
      onResolvedAppId(appId);
      return this.client(appId)
        .sendManaged(Object.freeze({ ...address }), message, send, accepted)
        .then((dispatched) => ({ ...dispatched, appId }));
    };
    if (target.appId !== undefined) return dispatch(target, admitted);

    const groupId = target.groupId;
    this.pendingLookups++;
    const finishHandoff = () => {
      if (--this.pendingLookups === 0) {
        for (const check of this.lookupWaiters) check();
      }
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
      send.request.signal,
      send.lane,
    );

    return lookup.then(
      (address) => {
        try {
          return dispatch(address, true);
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
      const send = prepareSendOptions(options);
      const message = prepareMessage(input, this.maxUpload);
      operation = this.dispatchPrepared(copied, message, send, source !== undefined, (appId) => {
        destination = appId;
      }).then((dispatched) => dispatched.result);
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
      keys(
        rawOptions,
        ['priority', 'passive', 'ttlMs', 'signal', 'onItemResult', 'beforeSend'],
        'broadcast options',
        'HANDLER_CONTRACT',
      );
      const { onItemResult, beforeSend, ...delivery } = options;
      if (beforeSend !== undefined && typeof beforeSend !== 'function')
        throw new FrameworkError('HANDLER_CONTRACT', 'beforeSend must be a function');
      const { signal } = delivery;
      if (signal !== undefined && !(signal instanceof AbortSignal))
        throw new FrameworkError('HANDLER_CONTRACT', 'Broadcast signal must be an AbortSignal');
      if (onItemResult !== undefined && typeof onItemResult !== 'function')
        throw new FrameworkError('HANDLER_CONTRACT', 'Broadcast onItemResult must be a function');

      const source = this.sourceAccount(signal);
      if (!this.available(source !== undefined))
        throw new FrameworkError('INVALID_STATE', 'Application does not accept background sends');

      const sendOptions = prepareSendOptions(delivery);
      const builder = typeof message === 'function' ? message : undefined;
      const staticPrepared =
        typeof message === 'function' ? undefined : prepareMessage(message, this.maxUpload);
      const targets = items.map((recipient) => extractBroadcastTarget(recipient));
      const total = items.length;

      const admitted = source !== undefined;
      let sent = 0;
      let sentPassive = 0;
      let sentActive = 0;
      let failed = 0;
      let expired = 0;
      let cancelled = 0;
      const failures: BroadcastFailure[] = [];
      const summary = (): BroadcastResult => {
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
      };
      if (total === 0) return Promise.resolve(summary());

      const invokeCallback = async (
        itemResult: BroadcastItemResult<T>,
        appId?: string,
      ): Promise<void> => {
        if (!onItemResult) return;
        try {
          await onItemResult(itemResult);
        } catch (callbackError) {
          this.report(callbackError, appId, source);
        }
      };

      const tasks = items.map(async (recipient, index) => {
        const target = targets[index]!;
        const nested = 'target' in recipient;
        const snapshot = beforeSend ? { ...recipient } : undefined;
        let resolvedAppId: string | undefined = target.appId;
        try {
          signal?.throwIfAborted();
          const prepared = staticPrepared ?? prepareMessage(builder!(recipient), this.maxUpload);
          const dispatched = await this.dispatchPrepared(
            target,
            prepared,
            beforeSend
              ? {
                  ...sendOptions,
                  beforeSend: (mode, current, resolved) => {
                    const entry = Object.freeze(
                      nested ? { ...snapshot, target: resolved } : { ...snapshot, ...resolved },
                    ) as Readonly<T>;
                    return beforeSend(entry, mode, current, resolved);
                  },
                }
              : sendOptions,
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

      return Promise.all(tasks).then(summary);
    } catch (error) {
      return Promise.reject(errorOf(error));
    }
  }
}
