import type { ManagedQQClient } from '../qq/managed-client.js';
import { scopedClient } from '../qq/managed-client.js';
import type {
  BotTarget,
  ButtonContext,
  ContextKey,
  ContextReader,
  ErrorContext,
  ErrorPhase,
  InteractionAckCode,
  MessageContext,
  MessageObservation,
  Attachment,
  MessageInput,
  PromptOptions,
  PromptResult,
  QQClient,
  QQEventContext,
  SendResult,
} from '../contracts.js';
import type { ResolvedOptions } from './config.js';
import type { ErrorReporter } from './logging.js';
import type { NormalizedEvent } from '../qq/normalize.js';
import { errorOf, FrameworkError } from './errors.js';
import { prepareMessage } from '../message/index.js';
import type { PreparedMessage } from '../message/index.js';
import { systemClock } from './clock.js';
import type { ReplyScope } from './passive-window.js';
import type { Clock } from './clock.js';
import { ContextState } from './context-state.js';
import type { Diagnostics, ObservationContext } from '../diagnostics/observer.js';

function withoutRaw<T extends { readonly raw?: unknown }>({ raw, ...fields }: T) {
  void raw;
  return fields;
}

export type HandlerLocation = Pick<ErrorContext, 'controller' | 'method'>;

export interface MessageBinding {
  event: Extract<NormalizedEvent, { kind: 'message' }>;
  scope: ReplyScope;
}
type Ask = (
  actor: EventTask,
  source: MessageBinding,
  question: MessageInput,
  options: PromptOptions,
  location?: HandlerLocation,
) => Promise<PromptResult>;

export class OperationLedger {
  private sealed = false;
  private readonly operations: Promise<unknown>[] = [];
  constructor(
    private readonly maximum: number,
    private readonly report: (
      error: unknown,
      phase: ErrorPhase,
      location?: HandlerLocation,
    ) => void,
    readonly budget = { count: 0 },
  ) {}
  get open(): boolean {
    return !this.sealed;
  }
  run<T>(phase: ErrorPhase, operation: () => Promise<T>, location?: HandlerLocation): Promise<T> {
    let result: Promise<T>;
    let registered = false;
    try {
      if (this.sealed) throw new FrameworkError('INVALID_STATE', 'Event context has finished');
      if (this.budget.count >= this.maximum)
        throw new FrameworkError('RESOURCE_LIMIT', 'Too many context operations');
      this.budget.count++;
      registered = true;
      result = operation();
    } catch (error) {
      result = Promise.reject(errorOf(error));
    }
    result.catch((error: unknown) => this.report(error, phase, location));
    if (registered) this.operations.push(result);
    return result;
  }
  async sealAndDrain(): Promise<void> {
    this.sealed = true;
    await Promise.allSettled(this.operations);
    this.operations.length = 0;
  }
}

interface TaskLifecycle {
  managedSignals: Set<AbortSignal>;
  cancelPrompt(signal: AbortSignal): void;
}

export class EventTask {
  diagnosticContext: ObservationContext | undefined;
  readonly controller = new AbortController();
  readonly ledger: OperationLedger;
  failed = false;
  manualReplies = 0;
  private deferring = false;
  private readonly deferredReports: {
    error: unknown;
    phase: ErrorPhase;
    location?: HandlerLocation | undefined;
  }[] = [];
  private readonly reported = new Set<unknown>();
  private acknowledgment: { code: number; promise: Promise<void> } | undefined;
  private data?: ContextState;
  private dataSealed = false;
  private dataReader?: ContextReader;
  private scoped?: QQClient;
  private cachedTarget?: BotTarget;
  constructor(
    readonly event: NormalizedEvent,
    private readonly options: ResolvedOptions,
    private readonly client: ManagedQQClient,
    private readonly reporter: ErrorReporter,
    private readonly scope: ReplyScope | undefined,
    private readonly ask: Ask,
    private readonly lifecycle: TaskLifecycle,
    private readonly parent?: EventTask,
    private readonly clock: Clock = systemClock,
    readonly observer?: Diagnostics,
    context?: ObservationContext,
  ) {
    this.diagnosticContext = context;
    observer?.bind(this.controller.signal, context);
    this.ledger = new OperationLedger(
      options.execution.maxContextOperations,
      (error, phase, location) => this.report(error, phase, location),
      parent?.ledger.budget,
    );
  }

  /** One attachment handler owns its context operations; budgets and reply sequences stay shared. */
  invocation(): EventTask {
    const child = new EventTask(
      this.event,
      this.options,
      this.client,
      this.reporter,
      this.scope,
      this.ask,
      this.lifecycle,
      this,
      this.clock,
      this.observer,
      this.diagnosticContext,
    );
    this.lifecycle.managedSignals.add(child.controller.signal);
    const abort = () => {
      child.controller.abort(this.controller.signal.reason);
      this.lifecycle.managedSignals.delete(child.controller.signal);
      this.observer?.unbind(child.controller.signal);
      child.ledger.sealAndDrain().catch(() => {});
    };
    this.controller.signal.addEventListener('abort', abort, { once: true });
    child.detach = () => this.controller.signal.removeEventListener('abort', abort);
    if (this.controller.signal.aborted) abort();
    return child;
  }
  private detach?: () => void;
  contextData(location?: HandlerLocation): ContextState {
    if (!this.data) {
      this.data = new ContextState(this.options.context, {
        signal: this.controller.signal,
        clock: this.clock,
        managedSignals: this.lifecycle.managedSignals,
        track: (operation) => this.ledger.run('context', operation, location),
        report: (error) => this.report(error, 'context', location),
        ...(this.observer ? { observer: this.observer, context: this.diagnosticContext } : {}),
      });
      if (this.dataSealed) this.data.seal();
    }
    return this.data;
  }
  sealContextData(): void {
    this.dataSealed = true;
    this.data?.seal();
  }
  /** A stable lightweight facade; storage is allocated only when data is actually consumed. */
  contextReader(location?: HandlerLocation): ContextReader {
    return (this.dataReader ??= Object.freeze({
      get: <T>(key: ContextKey<T>) => this.contextData(location).reader.get(key),
    }));
  }
  async endInvocation(): Promise<void> {
    try {
      this.lifecycle.cancelPrompt(this.controller.signal);
      await this.ledger.sealAndDrain();
    } finally {
      this.controller.abort(new FrameworkError('INVALID_STATE', 'Attachment handler has finished'));
      this.lifecycle.managedSignals.delete(this.controller.signal);
      this.observer?.unbind(this.controller.signal);
      this.detach?.();
    }
  }

  recordManualReply<T>(promise: Promise<T>): Promise<T> {
    this.manualReplies++;
    promise.catch(() => {
      this.manualReplies--;
    });
    return promise;
  }
  deferReports(): void {
    this.deferring = true;
  }
  suppressReport(error: unknown): void {
    if (this.reported.size < this.options.execution.maxContextOperations + 2)
      this.reported.add(error);
    for (let i = this.deferredReports.length - 1; i >= 0; i--)
      if (this.deferredReports[i]?.error === error) this.deferredReports.splice(i, 1);
  }
  flushReports(): void {
    this.deferring = false;
    for (const item of this.deferredReports.splice(0))
      this.report(item.error, item.phase, item.location);
  }

  report(error: unknown, phase: ErrorPhase, location?: HandlerLocation): void {
    if (this.reported.has(error)) return;
    if (this.deferring) {
      this.deferredReports.push({ error, phase, location });
      return;
    }
    this.failed = true;
    if (this.parent) this.parent.failed = true;
    if (this.reported.size < this.options.execution.maxContextOperations + 2)
      this.reported.add(error);
    this.reporter.report(error, {
      phase,
      appId: this.options.appId,
      eventName: this.event.info.eventName,
      ...(this.event.info.eventId ? { eventId: this.event.info.eventId } : {}),
      ...(this.event.kind === 'message' ? { messageId: this.event.messageId } : {}),
      ...location,
    });
  }

  get manualAcknowledgment(): boolean {
    return this.options.acknowledge === 'manual';
  }
  get appId(): string {
    return this.options.appId;
  }
  /** Shared frozen BotTarget reused across guardContext and message/button contexts. */
  target(event: Extract<NormalizedEvent, { kind: 'message' | 'button' }>): BotTarget {
    if (event === this.event)
      return (this.cachedTarget ??= Object.freeze({ ...event.target, appId: this.options.appId }));
    return Object.freeze({ ...event.target, appId: this.options.appId });
  }
  contextBase(event: NormalizedEvent = this.event): Omit<QQEventContext, 'client'> {
    return {
      appId: this.options.appId,
      eventName: event.info.eventName,
      event: event.info,
      ...(event.info.eventId === undefined ? {} : { eventId: event.info.eventId }),
      receivedAt: event.receivedAt,
      ...(event.kind === 'event' && event.groupLifecycle
        ? { groupLifecycle: event.groupLifecycle }
        : {}),
      raw: event.raw,
      signal: this.controller.signal,
    };
  }
  private withClient<T extends object>(value: T): Readonly<T & { readonly client: QQClient }> {
    Object.defineProperty(value, 'client', {
      enumerable: true,
      get: () =>
        (this.scoped ??= scopedClient(
          this.client,
          this.controller.signal,
          (operation) => this.ledger.run('send', operation),
          this.lifecycle.managedSignals,
          this.observer,
        )),
    });
    return Object.freeze(value) as Readonly<T & { readonly client: QQClient }>;
  }
  sceneFields(event: Extract<NormalizedEvent, { kind: 'message' | 'button' }>) {
    const memberRole = event.kind === 'message' ? event.identity.user.memberRole : undefined;
    return event.target.scene === 'group'
      ? {
          scene: 'group' as const,
          group: event.identity.group!,
          groupId: event.target.groupId,
          ...(memberRole === undefined ? {} : { memberRole }),
          target: this.target(event) as Extract<BotTarget, { scene: 'group' }>,
        }
      : {
          scene: 'private' as const,
          target: this.target(event) as Extract<BotTarget, { scene: 'private' }>,
        };
  }
  messageFields(event: Extract<NormalizedEvent, { kind: 'message' }>) {
    return {
      messageId: event.messageId,
      ...(event.msgIdx && { msgIdx: event.msgIdx }),
      ...(event.ark && { ark: event.ark }),
      content: event.content,
      rawContent: event.rawContent,
      attachments: event.attachments,
      mentions: event.mentions,
      mentionedBot: event.mentionedBot,
      faces: event.faces,
      ...(event.reference === undefined ? {} : { reference: event.reference }),
    };
  }
  messageObservation(
    event: Extract<NormalizedEvent, { kind: 'message' }>,
    routeKind: MessageObservation['routeKind'],
  ): MessageObservation {
    const base = withoutRaw(this.contextBase(event));
    const { attachments, reference, ...fields } = this.messageFields(event);
    const project = (items: readonly Attachment[]) =>
      Object.freeze(items.map((item) => Object.freeze(withoutRaw(item))));
    const shared = {
      ...base,
      ...this.sceneFields(event),
      ...fields,
      event: event.info,
      userId: event.userId,
      user: event.identity.user,
      routeKind,
      attachments: project(attachments),
      ...(event.messageType === undefined ? {} : { messageType: event.messageType }),
      ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
    };
    if (!reference) return Object.freeze(shared);
    const details = withoutRaw(reference);
    return Object.freeze({
      ...shared,
      reference: Object.freeze({ ...details, attachments: project(reference.attachments) }),
    });
  }

  context(): QQEventContext {
    return this.withClient({
      ...this.contextBase(),
      ...(this.event.kind === 'event' ? {} : this.event.identity),
    });
  }

  messageContext(location?: HandlerLocation, source?: MessageBinding): MessageContext {
    const event = source?.event ?? this.event;
    if (event.kind !== 'message') throw new FrameworkError('INVALID_STATE', 'Not a message event');
    return this.withClient({
      ...this.contextBase(event),
      ...this.sceneFields(event),
      ...this.messageFields(event),
      state: this.contextReader(location),
      userId: event.userId,
      user: event.identity.user,
      ...(event.messageType === undefined ? {} : { messageType: event.messageType }),
      ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
      reply: (message: MessageInput) =>
        this.recordManualReply(this.send(message, true, location, source)),
      send: (message: MessageInput) => this.send(message, false, location, source),
      prompt: (question: MessageInput, options: PromptOptions = {}) =>
        this.ledger.run(
          'prompt',
          () => {
            const scope = source?.scope ?? this.scope;
            if (!scope) throw new FrameworkError('INVALID_STATE', 'Prompt context is unavailable');
            return this.ask(this, { event, scope }, question, options, location);
          },
          location,
        ),
    });
  }

  buttonContext(location?: HandlerLocation): ButtonContext {
    const event = this.event;
    if (event.kind !== 'button') throw new FrameworkError('INVALID_STATE', 'Not an interaction');
    return this.withClient({
      ...this.contextBase(),
      ...this.sceneFields(event),
      state: this.contextReader(location),
      interactionId: event.interactionId,
      buttonId: event.buttonId,
      data: event.data,
      userId: event.userId,
      user: event.identity.user,
      ...(event.timestamp === undefined ? {} : { timestamp: event.timestamp }),
      ack: (code?: InteractionAckCode) => this.ack(code, location),
      reply: (message: MessageInput) => this.recordManualReply(this.send(message, true, location)),
      send: (message: MessageInput) => this.send(message, false, location),
    });
  }

  ack(code: InteractionAckCode = 0, location?: HandlerLocation): Promise<void> {
    if (this.ledger.open && this.acknowledgment?.code === code) return this.acknowledgment.promise;
    return this.ledger.run(
      'interaction-ack',
      () => {
        if (this.event.kind !== 'button' || !Number.isSafeInteger(code) || code < 0 || code > 5)
          throw new FrameworkError('HANDLER_CONTRACT', 'Invalid interaction acknowledgment');
        if (this.acknowledgment)
          throw new FrameworkError('HANDLER_CONTRACT', 'Acknowledgment code is already fixed');
        const promise = this.client.api.acknowledgeInteraction(this.event.interactionId, code, {
          signal: this.controller.signal,
        });
        this.acknowledgment = { code, promise };
        return promise;
      },
      location,
    );
  }

  send(
    input: MessageInput,
    reply: boolean,
    location?: HandlerLocation,
    source?: MessageBinding,
  ): Promise<SendResult> {
    return this.ledger.run(
      'send',
      () => {
        const event = source?.event ?? this.event;
        const scope = source?.scope ?? this.scope;
        if (event.kind === 'event')
          throw new FrameworkError('INVALID_STATE', 'Event has no send target');
        const preparation = this.observer?.start('message.prepare', this.diagnosticContext);
        let message: PreparedMessage;
        try {
          message = prepareMessage(input, this.options.api.maxUploadBytes);
        } catch (error) {
          preparation?.fail(error);
          throw error;
        } finally {
          preparation?.end();
        }
        const target = event.target;
        const signal = this.controller.signal;
        if (!reply)
          return this.client.sendPreparedMessage(target, message, {
            signal,
            passive: 'never',
            priority: 'high',
          });
        if (event.kind === 'button') {
          if (!event.info.eventId)
            throw new FrameworkError(
              'INVALID_STATE',
              'Interaction has no event_id for passive reply',
            );
          return this.client.sendPreparedMessage(target, message, {
            signal,
            reply: { eventId: event.info.eventId },
          });
        }
        if (!scope)
          throw new FrameworkError('INVALID_STATE', 'Interaction IDs cannot be message references');
        scope.reserved++;
        const waiting = this.observer?.start('reply.wait', this.diagnosticContext, signal);
        const result = scope.tail.then(() => {
          scope.reserved--;
          waiting?.end();
          signal.throwIfAborted();
          this.client.validateDelivery(target, message);
          const reference = { messageId: event.messageId, sequence: ++scope.sequence };
          return this.client.sendPreparedMessage(target, message, { signal, reply: reference });
        });
        scope.tail = result.then(
          () => {},
          () => {},
        );
        return result;
      },
      location,
    );
  }
}
