import type { ControllerBinding, Container } from './container.js';
import type { HandlerMetadata, ParameterBinding } from './metadata.js';
import { readHandlers } from './metadata.js';
import { CommandInputError, errorOf, FrameworkError } from './errors.js';
import { keys } from './config-validation.js';
import { bounded, callable, isRecord } from './utils.js';
import { extractCommandHead, tokenizeCommand } from './parser.js';
import { AttachmentRoute } from './attachment-route.js';
import { CommandArguments } from './arguments.js';
import { bindIdentity } from './identity.js';
import { assertMiddleware } from './context-state.js';
import { CommandCatalog } from './help.js';
import { CooldownStore } from './cooldown.js';
import { assertGuard, guardContext, runGuard } from './guards.js';
import { createBuiltinGuard, isBuiltinGuard } from './access.js';
import { systemClock } from './clock.js';
import type { Clock } from './clock.js';
import type { EventTask, HandlerLocation } from './event-task.js';
import type {
  Attachment,
  CanActivate,
  ContextMiddleware,
  ErrorPhase,
  HandlerErrorContext,
  HandlerErrorHandler,
  InjectionToken,
  MessageInput,
  MessageObservation,
} from '../contracts.js';
import type { NormalizedEvent } from '../qq/normalize.js';
import type { Observation } from '../diagnostics/observer.js';
import { diagnosticOutcome } from '../diagnostics/observer.js';
import type { DiagnosticsOutcome } from '../diagnostics/contracts.js';

interface Route {
  binding: ControllerBinding;
  metadata: HandlerMetadata;
  arguments?: CommandArguments;
  attachment?: AttachmentRoute;
  id: number;
  guards: readonly (() => CanActivate)[];
  middlewares: readonly (() => ContextMiddleware)[];
  needsContext: boolean;
  identities: readonly Extract<ParameterBinding, { kind: 'identity' }>[];
  routes: readonly Extract<ParameterBinding, { kind: 'route' }>[];
  contextValues: readonly Extract<ParameterBinding, { kind: 'context-value' }>[];
  diagnosticName: string;
}
const location = (route: Route): HandlerLocation => ({
  controller: route.binding.type.name || '(anonymous)',
  method: route.metadata.method,
});
function isMessageInput(value: unknown): value is MessageInput {
  if (typeof value === 'string') return true;
  if (!isRecord(value)) return false;
  return value.kind === 'text' || value.kind === 'image' || value.kind === 'markdown';
}
export class Dispatcher {
  private readonly commands = new Map<string, Route>();
  private readonly buttons = new Map<string, Route>();
  private readonly buttonPatterns: { pattern: RegExp; route: Route }[] = [];
  private readonly attachments: Route[] = [];
  private readonly events = new Map<string, Route[]>();
  private readonly wildcardObservers: Route[] = [];
  private readonly messageObservers: Route[] = [];
  private readonly moduleGuardChecks: (() => CanActivate)[] = [];
  private readonly middlewareChecks: (() => ContextMiddleware)[] = [];
  private readonly clock: Clock;
  private readonly cooldowns: CooldownStore;
  private readonly ignoreBots: boolean;
  private readonly onHandlerError: HandlerErrorHandler | undefined;
  private readonly errorHandlerTimeoutMs: number;
  constructor(
    container: Container,
    private readonly prefix: string,
    private readonly invalidInput: 'report' | 'reply' = 'report',
    private readonly catalog = new CommandCatalog(prefix),
    controls: {
      clock?: Clock;
      cooldownMaxEntries?: number;
      errorHandlerTimeoutMs?: number;
      ignoreBots?: boolean;
      middlewares?: readonly InjectionToken<ContextMiddleware>[];
      onHandlerError?: HandlerErrorHandler | undefined;
    } = {},
  ) {
    this.clock = controls.clock ?? systemClock;
    this.cooldowns = new CooldownStore(controls.cooldownMaxEntries ?? 10000, this.clock);
    this.errorHandlerTimeoutMs = controls.errorHandlerTimeoutMs ?? 1000;
    this.ignoreBots = controls.ignoreBots ?? true;
    this.onHandlerError = controls.onHandlerError;
    const appMiddlewares = (controls.middlewares ?? []).map((declaration) => {
      const reference = container.reference(declaration, container.rootModule);
      this.middlewareChecks.push(reference);
      return reference;
    });
    // Validate all module declarations, even when a module currently has no command routes.
    for (const { module, guards, middlewares } of container.moduleControls()) {
      for (const declaration of guards)
        if (!isBuiltinGuard(declaration))
          this.moduleGuardChecks.push(container.reference(declaration, module));
      for (const declaration of middlewares)
        this.middlewareChecks.push(container.reference(declaration, module));
    }
    let nextId = 0;
    for (const binding of container.controllers())
      for (const metadata of readHandlers(
        binding.type,
        binding.moduleGuards,
        binding.moduleMiddlewares,
      )) {
        const route: Route = {
          binding,
          metadata,
          id: nextId++,
          diagnosticName:
            `${nextId - 1}:${binding.type.name || '(anonymous)'}.${metadata.method}`.slice(0, 256),
          needsContext: metadata.parameters.some((parameter) => parameter.kind === 'context'),
          identities: metadata.parameters.filter((parameter) => parameter.kind === 'identity'),
          routes: metadata.parameters.filter((parameter) => parameter.kind === 'route'),
          contextValues: metadata.parameters.filter(
            (parameter) => parameter.kind === 'context-value',
          ),
          middlewares:
            metadata.kind === 'event'
              ? []
              : [
                  ...appMiddlewares,
                  ...metadata.middlewares.map((declaration) => {
                    const reference = container.reference(declaration, binding.module);
                    this.middlewareChecks.push(reference);
                    return reference;
                  }),
                ],
          guards: metadata.guards.map((declaration) => {
            if (!isBuiltinGuard(declaration))
              return container.reference(declaration, binding.module);
            const guard = createBuiltinGuard(declaration);
            return () => guard;
          }),
        };
        if (metadata.kind === 'attachment') {
          route.metadata = {
            ...metadata,
            name: `attachment:${binding.type.name || '(anonymous)'}.${metadata.method}`,
          };
          route.arguments = new CommandArguments(metadata.parameters);
          route.attachment = new AttachmentRoute(metadata.attachment ?? {});
          this.attachments.push(route);
          continue;
        }
        if (metadata.kind === 'command') {
          route.arguments = new CommandArguments(metadata.parameters);
          this.catalog.add(metadata, route.arguments);
        }
        if (metadata.message) {
          this.messageObservers.push(route);
        } else if (metadata.kind === 'event') {
          if (typeof metadata.name !== 'string' || !metadata.name)
            throw new FrameworkError('ROUTE_CONFLICT', 'Invalid route name');
          if (metadata.name === '*') this.wildcardObservers.push(route);
          else this.events.set(metadata.name, [...(this.events.get(metadata.name) ?? []), route]);
        } else if (metadata.kind === 'button' && metadata.pattern) {
          this.buttonPatterns.push({ pattern: metadata.pattern, route });
        } else {
          const routes = metadata.kind === 'command' ? this.commands : this.buttons;
          const primaryNames = metadata.names ?? [metadata.name];
          const names =
            metadata.kind === 'command'
              ? [...primaryNames, ...(metadata.options.aliases ?? [])]
              : [...primaryNames];
          for (const name of names) {
            if (typeof name !== 'string' || !name || /\s/u.test(name) || routes.has(name))
              throw new FrameworkError('ROUTE_CONFLICT', `Duplicate or invalid route ${name}`);
            routes.set(name, route);
          }
        }
      }
    // Resolve exact-before-wildcard order once, without caching incoming event names.
    if (this.wildcardObservers.length)
      for (const routes of this.events.values()) routes.push(...this.wildcardObservers);
  }

  validateControls(): void {
    for (const reference of this.middlewareChecks) assertMiddleware(reference());
    for (const reference of this.moduleGuardChecks) assertGuard(reference());
    for (const route of new Set([
      ...this.commands.values(),
      ...this.buttons.values(),
      ...this.buttonPatterns.map((entry) => entry.route),
      ...this.attachments,
    ]))
      for (const reference of route.guards) assertGuard(reference());
  }
  close(): void {
    this.cooldowns.close();
  }

  private async hint(task: EventTask, route: Route, message?: string | false): Promise<void> {
    if (
      task.event.kind === 'button' &&
      task.manualAcknowledgment &&
      !task.controller.signal.aborted
    )
      task.ack(0, location(route)).catch(() => {});
    if (!message || task.controller.signal.aborted || task.manualReplies) return;
    await task.send(
      message,
      task.event.kind === 'message' || Boolean(task.event.raw.id),
      location(route),
    );
  }

  private matchButton(buttonId: string): Route | undefined {
    const exact = this.buttons.get(buttonId);
    if (exact) return exact;
    return this.buttonPatterns.find(({ pattern }) => pattern.test(buttonId))?.route;
  }

  private enterDiagnosticScope(
    task: EventTask,
    route: Route,
    spanName: 'handler.total' | 'handler.observer',
  ): { observation: Observation | undefined; restore: () => void } {
    const previous = task.diagnosticContext;
    const context = task.observer ? { ...previous, handler: route.diagnosticName } : undefined;
    const observation = task.observer?.start(spanName, context, task.controller.signal);
    if (context) {
      task.diagnosticContext = observation?.context ?? context;
      task.observer?.bind(task.controller.signal, task.diagnosticContext);
    }
    return {
      observation,
      restore: () => {
        task.diagnosticContext = previous;
        task.observer?.bind(task.controller.signal, previous);
      },
    };
  }

  private async controlled(
    task: EventTask,
    route: Route,
    matchedName: string,
    matched?: readonly Attachment[],
  ): Promise<void> {
    const handler = location(route);
    const handlerPhase: ErrorPhase =
      task.event.kind === 'button' ? 'button' : matched === undefined ? 'command' : 'attachment';
    let phase: ErrorPhase = 'middleware';
    let parsing = false;
    let invoked = false;
    let outcome: DiagnosticsOutcome = 'success';
    let observation: Observation | undefined;
    const { observation: total, restore } = this.enterDiagnosticScope(task, route, 'handler.total');
    const canonicalRoute =
      route.metadata.kind === 'command' && !route.metadata.names?.includes(matchedName)
        ? route.metadata.name
        : matchedName;
    if (this.onHandlerError) task.deferReports();
    try {
      const cooldown = route.metadata.cooldown;
      const info =
        route.middlewares.length || route.guards.length || cooldown
          ? guardContext(task, route.binding.type, route.metadata.method, canonicalRoute, matched)
          : undefined;
      if (info)
        for (let index = 0; index < route.middlewares.length; index++) {
          observation = task.observer?.start(
            'handler.middleware',
            { ...task.diagnosticContext, component: index },
            task.controller.signal,
          );
          await task.contextData(handler).prepare(route.middlewares[index]!(), info);
          observation?.end();
        }
      phase = 'guard';
      if (info)
        for (let index = 0; index < route.guards.length; index++) {
          observation = task.observer?.start(
            'handler.guard',
            { ...task.diagnosticContext, component: index },
            task.controller.signal,
          );
          const result = await runGuard(route.guards[index]!(), info);
          if (result !== true) {
            observation?.end('rejected');
            outcome = 'rejected';
            await this.hint(task, route, result === false ? undefined : result.message);
            return;
          }
          observation?.end();
        }
      task.controller.signal.throwIfAborted();
      phase = handlerPhase;
      const context = route.needsContext
        ? task.event.kind === 'button'
          ? task.buttonContext(handler)
          : task.messageContext(handler)
        : undefined;
      let parameters: unknown[];
      observation = task.observer?.start('handler.bind', task.diagnosticContext);
      if (task.event.kind === 'message') {
        parsing = true;
        if (matched !== undefined) {
          parameters = route.arguments!.bind([], context, matched, true);
        } else {
          const parsed = tokenizeCommand(task.event.content, this.prefix)!;
          parameters = route.arguments!.bind(parsed.tokens, context, task.event.attachments);
        }
        parsing = false;
      } else parameters = route.metadata.parameters.map(() => context);
      if (route.identities.length && task.event.kind !== 'event')
        bindIdentity(route.identities, parameters, task.event.identity);
      for (const parameter of route.routes) parameters[parameter.index] = canonicalRoute;
      observation?.end();
      phase = 'context';
      observation = route.contextValues.length
        ? task.observer?.start('handler.context', task.diagnosticContext, task.controller.signal)
        : undefined;
      for (const parameter of route.contextValues)
        parameters[parameter.index] = await task.contextData(handler).reader.get(parameter.key);
      observation?.end();
      task.controller.signal.throwIfAborted();
      phase = 'cooldown';
      if (cooldown && info) {
        observation = task.observer?.start('handler.cooldown', task.diagnosticContext);
        const remaining = this.cooldowns.reserve(route.id, info, cooldown);
        observation?.end(remaining > 0 ? 'rejected' : 'success');
        if (remaining > 0) {
          outcome = 'rejected';
          await this.hint(
            task,
            route,
            cooldown.message ?? `操作太频繁，请在 ${Math.ceil(remaining / 1000)} 秒后再试。`,
          );
          return;
        }
      }
      phase = handlerPhase;
      invoked = true;
      observation = task.observer?.start(
        'handler.invoke',
        task.diagnosticContext,
        task.controller.signal,
      );
      const result = await this.invoke(route, parameters);
      observation?.end();
      if (result !== undefined) {
        if (task.manualReplies)
          throw new FrameworkError(
            'HANDLER_CONTRACT',
            'Do not return another message after calling ctx.reply()',
          );
        await task.send(result as MessageInput, true, handler);
      }
    } catch (error) {
      observation?.fail(error, task.controller.signal);
      if (total) outcome = diagnosticOutcome(error, task.controller.signal);
      const isInputError = parsing && error instanceof CommandInputError;
      const isInputReply =
        isInputError &&
        (matched === undefined ? this.invalidInput : route.metadata.attachment?.invalidInput) ===
          'reply';
      let shouldReport = true;
      let errorReply: MessageInput | undefined;
      if (!isInputError && this.onHandlerError && task.event.kind !== 'event') {
        const errorContext: HandlerErrorContext = Object.freeze({
          phase,
          appId: task.appId,
          scene: task.event.target.scene,
          userId: task.event.userId,
          ...(task.event.target.scene === 'group' ? { groupId: task.event.target.groupId } : {}),
          controller: handler.controller ?? '(anonymous)',
          method: handler.method ?? '',
          route: canonicalRoute,
          replied: task.manualReplies > 0,
        });
        try {
          const decision = await bounded(
            Promise.resolve().then(() => this.onHandlerError!(errorOf(error), errorContext)),
            this.clock.monotonic() + this.errorHandlerTimeoutMs,
            task.controller.signal,
            this.clock,
            () => new FrameworkError('CONTEXT_TIMEOUT', 'onHandlerError timed out'),
          );
          if (decision !== undefined) {
            if (isMessageInput(decision)) {
              errorReply = decision;
            } else {
              keys(decision, ['reply', 'report'], 'onHandlerError result', 'HANDLER_CONTRACT');
              if (
                (decision.report !== undefined && typeof decision.report !== 'boolean') ||
                (decision.reply !== undefined && !isMessageInput(decision.reply))
              )
                throw new FrameworkError('HANDLER_CONTRACT', 'Invalid onHandlerError result');
              if (decision.report === false) {
                shouldReport = false;
                task.suppressReport(error);
              }
              if (decision.reply !== undefined) errorReply = decision.reply;
            }
          }
        } catch (handlerError) {
          task.report(handlerError, phase, handler);
        }
      }
      task.flushReports();
      if (shouldReport) task.report(error, phase, handler);
      if (errorReply !== undefined && !task.manualReplies && !task.controller.signal.aborted) {
        try {
          await task.send(
            errorReply,
            task.event.kind === 'message' || Boolean(task.event.raw.id),
            handler,
          );
        } catch (sendError) {
          task.report(sendError, phase, handler);
        }
      }
      if (isInputReply && error instanceof CommandInputError) {
        try {
          await this.hint(
            task,
            route,
            matched === undefined
              ? `${error.message}\n${this.catalog.usage(canonicalRoute)}`
              : error.message,
          );
        } catch (sendError) {
          task.report(sendError, matched === undefined ? 'command' : 'attachment', handler);
        }
      }
    } finally {
      task.flushReports();
      observation?.end();
      task.sealContextData();
      // In manual mode no handler will run to acknowledge a blocked button. ACK only receipt, not business success.
      if (
        !invoked &&
        task.event.kind === 'button' &&
        task.manualAcknowledgment &&
        !task.controller.signal.aborted
      )
        task.ack(0, handler).catch(() => {});
      total?.end(outcome);
      restore();
    }
  }

  resetBot(appId: string): void {
    this.cooldowns.resetBot(appId);
  }

  private matchCommand(content: string): { route: Route; name: string } | undefined {
    const head = extractCommandHead(content, this.prefix);
    const route = head ? this.commands.get(head.name) : undefined;
    return route && head ? { route, name: head.name } : undefined;
  }

  handles(event: NormalizedEvent): boolean | 'listener' {
    const raw = this.wildcardObservers.length > 0 || this.events.has(event.raw.t);
    if (event.kind === 'button') return raw || this.matchButton(event.buttonId) !== undefined;
    if (event.kind !== 'message') return raw;
    if (this.ignoreBots && event.identity.user.bot === true) return raw ? 'listener' : false;
    if (
      this.matchCommand(event.content) ||
      this.attachments.some((route) => route.attachment!.matches(event.attachments))
    )
      return true;
    const scene = event.target.scene;
    const observed =
      raw ||
      this.messageObservers.some(
        ({ metadata }) => !metadata.message!.scene || metadata.message!.scene === scene,
      );
    return observed ? 'listener' : false;
  }

  private async invoke(route: Route, parameters: unknown[]): Promise<unknown> {
    const instance = route.binding.instance();
    const method: unknown = Reflect.get(instance, route.metadata.method);
    if (!callable(method)) throw new FrameworkError('HANDLER_CONTRACT', 'Handler is not callable');
    return await method.apply(instance, parameters);
  }

  private async observe(
    task: EventTask,
    route: Route,
    message?: MessageObservation,
  ): Promise<void> {
    const { observation, restore } = this.enterDiagnosticScope(task, route, 'handler.observer');
    try {
      let params: unknown[] = [];
      if (route.needsContext) {
        const context = message ?? task.context();
        params = route.metadata.parameters.map(() => context);
      }
      if ((await this.invoke(route, params)) !== undefined)
        throw new FrameworkError('HANDLER_CONTRACT', 'Event observers must return void');
    } catch (error) {
      observation?.fail(error, task.controller.signal);
      task.report(error, 'observer', location(route));
    } finally {
      observation?.end();
      restore();
    }
  }

  async dispatch(task: EventTask): Promise<void> {
    for (const route of this.events.get(task.event.raw.t) ?? this.wildcardObservers) {
      await this.observe(task, route);
    }
    if (task.controller.signal.aborted) return;
    if (task.event.kind === 'button') {
      const route = this.matchButton(task.event.buttonId);
      if (route) await this.controlled(task, route, task.event.buttonId);
      return;
    }
    if (task.event.kind !== 'message') return;
    if (this.ignoreBots && task.event.identity.user.bot === true) return;
    const command = this.matchCommand(task.event.content);
    const attachments = task.event.attachments;
    const matches = command
      ? []
      : this.attachments
          .map((route) => ({ route, matched: route.attachment!.select(attachments) }))
          .filter(({ matched }) => matched.length > 0);
    const kind = command ? 'command' : matches.length ? 'attachment' : 'plain';
    let message: MessageObservation | undefined;
    for (const route of this.messageObservers) {
      const options = route.metadata.message!;
      if (
        (options.scene && options.scene !== task.event.target.scene) ||
        (command && !options.includeCommands) ||
        (matches.length && !options.includeAttachments)
      )
        continue;
      message ??= task.messageObservation(task.event, kind);
      await this.observe(task, route, message);
      if (task.controller.signal.aborted) return;
    }
    if (command) {
      await this.controlled(task, command.route, command.name);
      return;
    }
    for (const { route, matched } of matches) {
      if (task.controller.signal.aborted) break;
      const invocation = task.invocation();
      try {
        await this.controlled(invocation, route, route.metadata.name, matched);
      } finally {
        await invocation.endInvocation();
      }
    }
  }
}
