import { BackgroundTasks } from '../background.js';
import { ApplicationTasks } from './background-tasks.js';
import { Manager, Handle } from './bot-manager.js';
import { Sender } from './message-sender.js';
import { createServer } from 'node:http';
import type { RequestListener, Server } from 'node:http';
import {
  BotManager,
  Database,
  GroupMembers,
  IdentityService,
  GroupRoutes,
  MessageSender,
  SqliteDatabase,
} from '../contracts.js';
import type {
  Application as ApplicationContract,
  ApplicationSnapshot,
  ApplicationStatus,
  AppOptions,
  InjectionToken,
  Type,
} from '../contracts.js';
import { resolveApplication } from './runtime-config.js';
import type { ApplicationSettings } from './runtime-config.js';
import type { ResolvedOptions, ResolvedWebhookTransport } from './config.js';
import { ErrorReporter, LOGGER } from './logging.js';
import { Container } from './container.js';
import { Dispatcher } from './dispatcher.js';
import { COMMAND_CATALOG, CommandCatalog } from './help.js';
import { errorOf, FrameworkError } from './errors.js';
import { bounded } from './utils.js';
import { systemClock } from './clock.js';
import type { Clock } from './clock.js';
import { createPersistence } from '../database/index.js';
import type { Persistence } from '../database/postgres.js';
import { PersistentGroupRoutes } from './group-routes.js';
import { PersistentIdentity } from './identity-service.js';
import { AddressWrites, PersistentGroupMembers } from './group-members.js';
import { ExecutionPool } from './execution-pool.js';
import { OutboundQueue } from './outbound.js';
import { ActiveOutboundScheduler } from './active-scheduler.js';
import { BotRuntime } from './bot-runtime.js';
import type { AccountPorts } from './bot-runtime.js';
import { Diagnostics, disabledDiagnostics } from '../diagnostics/observer.js';
import type { DiagnosticsReader } from '../diagnostics/contracts.js';

/** Private ports are used by local protocol tests, never part of the public declaration graph. */
export interface RuntimePorts extends AccountPorts {
  clock?: Clock;
  accounts?: (appId: string) => AccountPorts;
  persistence?: Persistence;
}
export class Application implements ApplicationContract {
  readonly diagnostics: DiagnosticsReader;
  private readonly observer: Diagnostics | undefined;
  private readonly diagnosticsState = { closed: false };
  private state: ApplicationStatus = 'created';
  readonly bots: BotManager;
  private readonly tasks: ApplicationTasks;
  private readonly container: Container;
  private readonly dispatcher: Dispatcher;
  private readonly config: ApplicationSettings;
  private readonly incoming: ExecutionPool;
  private readonly outgoing: OutboundQueue;
  private readonly activeOutbound: ActiveOutboundScheduler;
  readonly store: Persistence;
  private readonly routes: PersistentGroupRoutes;
  private readonly identities: PersistentIdentity;
  private readonly members: PersistentGroupMembers;
  private readonly handles = new Map<string, Handle>();
  private readonly reporter: ErrorReporter;
  private readonly clock: Clock;
  private readonly startup = new AbortController();
  private server: Server | undefined;
  private listenerStart: Promise<void> | undefined;
  private startPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private initialized?: Promise<void>;
  private hooks?: Promise<void>;
  private databaseReady = false;
  private constructor(root: Type, options: AppOptions, ports: RuntimePorts) {
    this.clock = ports.clock ?? systemClock;
    this.config = resolveApplication(options);
    const appIds = new Set(this.config.bots.map((bot) => bot.appId));
    this.observer = this.config.diagnostics.enabled
      ? new Diagnostics(this.config.diagnostics, this.clock, undefined, appIds)
      : undefined;
    this.diagnostics = this.observer?.reader ?? disabledDiagnostics(this.diagnosticsState);
    const shared = this.config.shared;
    const sensitive = () => [
      ...(this.config.database.type === 'postgres' ? [this.config.database.password] : []),
      ...this.config.bots.map((config) => config.secret),
      ...[...this.handles.values()].flatMap((handle) => handle.runtime.tokens.sensitive()),
    ];
    this.reporter = new ErrorReporter(
      sensitive,
      shared.onError,
      shared.execution.errorHandlerTimeoutMs,
      shared.logger,
      this.clock,
    );
    this.tasks = new ApplicationTasks(this.clock, this.reporter.logger, this.observer);
    this.store =
      ports.persistence ??
      createPersistence(
        this.config.database,
        (error) => this.reporter.report(error, { phase: 'database' }),
        this.clock,
      );
    const persistenceOpen = () =>
      this.databaseReady && this.state !== 'stopped' && this.state !== 'failed';
    this.routes = new PersistentGroupRoutes(
      this.store,
      appIds,
      persistenceOpen,
      this.config.groupMembers.maxCacheEntries,
      (appId) =>
        this.reporter.logger.error(
          'Unconfirmed group departures exceeded the cache limit. Automatic routing is suspended for this bot until application restart.',
          { appId },
        ),
    );
    const writes = new AddressWrites();
    this.members = new PersistentGroupMembers(
      this.store,
      this.config.groupMembers,
      persistenceOpen,
      (error) => this.reporter.report(error, { phase: 'database' }),
      writes,
      this.clock,
    );
    this.identities = new PersistentIdentity(
      this.config.identity,
      this.store,
      this.members,
      writes,
      this.routes,
      this.clock,
      () => this.reporter.logger.warn('Identity mapping conflict. Existing addresses retained.'),
      (appId) => this.runtime(appId).client,
    );
    this.incoming = new ExecutionPool(shared.execution);
    this.outgoing = new OutboundQueue(
      this.config.outbound,
      this.clock,
      this.observer,
      'outbound',
      this.config.outbound.active.maxQueuePerBot * appIds.size,
    );
    this.activeOutbound = new ActiveOutboundScheduler(
      this.config.outbound.active,
      this.config.outbound.queueMaxBytes,
      this.config.outbound.passiveReuse.fallbackToActive,
      (appId, groupId) =>
        this.handles.get(appId)?.runtime.passiveWindow.claim(groupId, this.clock.monotonic()),
      this.clock,
    );
    this.bots = new Manager(this.handles);
    const sender = new Sender(
      this.routes,
      this.outgoing,
      (appId) => this.runtime(appId).client,
      (managed) =>
        this.state === 'running' ||
        this.state === 'degraded' ||
        (this.state === 'stopping' && managed),
      (error, appId, sourceAppId) =>
        this.reporter.report(error, {
          phase: 'send',
          ...(appId === undefined ? {} : { appId }),
          ...(sourceAppId === undefined ? {} : { sourceAppId }),
        }),
      (signal) => {
        if (signal === undefined) return undefined;
        for (const handle of this.handles.values())
          if (handle.runtime.execution.managedSignals.has(signal)) return handle.appId;
        return undefined;
      },
      Math.max(...this.config.bots.map((bot) => bot.api.maxUploadBytes)),
      this.clock,
      this.observer,
    );
    const drainOutbound = async (deadline: number, appId?: string): Promise<void> => {
      while (true) {
        if (appId === undefined) await sender.idle(deadline);
        await this.activeOutbound.idle(deadline, appId);
        await this.outgoing.idle(deadline, appId);
        if (
          (appId !== undefined || !sender.hasPendingLookups) &&
          !this.activeOutbound.hasActiveWork(appId) &&
          !this.outgoing.hasPending(appId)
        ) {
          return;
        }
      }
    };
    const catalog = new CommandCatalog(shared.prefix);
    const builtins = new Map<InjectionToken, unknown>([
      [BotManager, this.bots],
      [BackgroundTasks, this.tasks],
      [MessageSender, sender],
      [GroupRoutes, this.routes],
      [GroupMembers, this.members],
      [IdentityService, this.identities],
      [LOGGER, this.reporter.logger],
      [COMMAND_CATALOG, catalog],
    ]);
    if (this.store.database) builtins.set(Database, this.store.database);
    if (this.store.sqlite) builtins.set(SqliteDatabase, this.store.sqlite);
    this.container = new Container(root, builtins, this.clock, shared.providers);
    this.dispatcher = new Dispatcher(this.container, shared.prefix, shared.invalidInput, catalog, {
      clock: this.clock,
      cooldownMaxEntries: shared.execution.cooldownMaxEntries,
      errorHandlerTimeoutMs: shared.execution.errorHandlerTimeoutMs,
      ignoreBots: shared.ignoreBots,
      middlewares: shared.middlewares,
      ...(shared.onHandlerError === undefined ? {} : { onHandlerError: shared.onHandlerError }),
    });
    for (const config of this.config.bots)
      this.handles.set(
        config.appId,
        new Handle(
          config.appId,
          () =>
            new BotRuntime(
              config,
              this.dispatcher,
              this.routes,
              this.members,
              this.identities,
              this.outgoing,
              this.activeOutbound,
              this.config.outbound.passiveReuse,
              this.incoming,
              this.clock,
              () => this.refreshStatus(),
              ports.accounts?.(config.appId) ?? ports,
              sensitive,
              () => this.state === 'running' || this.state === 'degraded',
              drainOutbound,
              this.observer,
            ),
          () => this.resumeBot(config.appId),
          () => this.deadline(),
          this.startup.signal,
        ),
      );
  }
  static create(root: Type, options: AppOptions, ports: RuntimePorts = {}): Promise<Application> {
    try {
      return Promise.resolve(new Application(root, options, ports));
    } catch (error) {
      return Promise.reject(errorOf(error));
    }
  }
  get status(): ApplicationStatus {
    return this.state;
  }
  get<T>(token: InjectionToken<T>, options?: { module?: Type }): T {
    return this.container.get(token, options?.module);
  }
  /** Internal access for protocol fixtures; public clients use app.bots.get(appId). */
  runtime(appId: string): BotRuntime {
    const handle = this.handles.get(appId);
    if (!handle) throw new FrameworkError('BOT_UNAVAILABLE', 'Unknown bot');
    return handle.runtime;
  }
  private async resumeBot(appId: string): Promise<void> {
    if (this.state !== 'running' && this.state !== 'degraded')
      throw new FrameworkError('INVALID_STATE', 'Application is not running');
    const handle = this.handles.get(appId)!;
    await handle.begin();
    if (handle.runtime.config.transport.type === 'webhook' && this.config.webhook.listen) {
      try {
        await this.listen();
      } catch (error) {
        await handle.runtime.fail(error, this.deadline());
        throw error;
      }
    }
    this.refreshStatus();
  }
  private deadline(): number {
    return this.clock.monotonic() + this.config.shared.execution.shutdownTimeoutMs;
  }
  private refreshStatus(): void {
    if (this.state !== 'running' && this.state !== 'degraded') return;
    this.state = [...this.handles.values()].every((handle) => handle.status === 'running')
      ? 'running'
      : 'degraded';
  }
  async initialize(): Promise<void> {
    this.initialized ??= (async () => {
      this.startup.signal.throwIfAborted();
      await this.store.open(this.identities.enabled);
      this.startup.signal.throwIfAborted();
      this.databaseReady = true;
      await this.store.registerBots(this.config.bots.map((bot) => bot.appId));
      this.startup.signal.throwIfAborted();
      await this.identities.verify();
      this.startup.signal.throwIfAborted();
      await this.container.initialize();
      this.dispatcher.validateControls();
    })();
    return this.initialized;
  }
  start(): Promise<void> {
    if (['stopping', 'stopped', 'failed'].includes(this.state))
      return Promise.reject(new FrameworkError('INVALID_STATE', 'Application cannot be restarted'));
    if (this.startPromise) return this.startPromise;
    this.state = 'starting';
    this.startPromise = Promise.resolve().then(() => this.begin());
    return this.startPromise;
  }
  private async begin(): Promise<void> {
    try {
      this.startup.signal.throwIfAborted();
      await bounded(this.initialize(), Infinity, this.startup.signal, this.clock);
      this.hooks = Promise.resolve().then(() =>
        this.container.callApplicationHooks('onModuleInit', this.startup.signal),
      );
      await bounded(this.hooks, Infinity, this.startup.signal, this.clock);
      const starts = await Promise.allSettled(
        [...this.handles.values()].map((handle) => handle.begin()),
      );
      this.startup.signal.throwIfAborted();
      if (starts.every((result) => result.status === 'rejected'))
        throw new FrameworkError('BOT_UNAVAILABLE', 'All configured bots failed to start', {
          cause: new AggregateError(
            starts.filter((r) => r.status === 'rejected').map((r) => r.reason as unknown),
          ),
        });
      if (
        this.config.bots.some((bot) => bot.transport.type === 'webhook') &&
        this.config.webhook.listen
      ) {
        try {
          await this.listen();
        } catch (error) {
          if (this.startup.signal.aborted) throw error;
          await Promise.all(
            [...this.handles.values()]
              .filter((handle) => handle.runtime.config.transport.type === 'webhook')
              .map((handle) => handle.runtime.fail(error, this.deadline())),
          );
          if (
            ![...this.handles.values()].some(
              (handle) => handle.status === 'running' || handle.status === 'reconnecting',
            )
          )
            throw error;
        }
      }
      this.startup.signal.throwIfAborted();
      this.state = 'running';
      this.refreshStatus();
      this.hooks = Promise.resolve().then(() =>
        this.container.callApplicationHooks('onApplicationReady', this.startup.signal),
      );
      await bounded(this.hooks, Infinity, this.startup.signal, this.clock);
      this.startup.signal.throwIfAborted();
      this.tasks.start();
    } catch (error) {
      if (this.startup.signal.aborted)
        throw new FrameworkError('INVALID_STATE', 'Application stopped during startup');
      this.state = 'failed';
      this.reporter.report(error, { phase: 'bootstrap' });
      await this.close().catch((cleanup: unknown) =>
        this.reporter.report(cleanup, { phase: 'shutdown' }),
      );
      throw error;
    }
  }
  webhookHandler(): RequestListener {
    if (!this.config.bots.some((bot) => bot.transport.type === 'webhook'))
      throw new FrameworkError('INVALID_STATE', 'No Webhook bots configured');
    const routes = new Map(
      this.config.bots
        .filter(
          (bot): bot is ResolvedOptions<ResolvedWebhookTransport> =>
            bot.transport.type === 'webhook',
        )
        .map((bot) => [bot.transport.path, bot.appId]),
    );
    return (request, response) => {
      const appId = routes.get(request.url?.split('?')[0] ?? '');
      const handler =
        appId === undefined ? undefined : this.handles.get(appId)?.runtime.transport.handler;
      if (!handler) {
        response.writeHead(404, { connection: 'close' });
        response.end();
        return;
      }
      if (this.state !== 'running' && this.state !== 'degraded') {
        response.writeHead(503, { connection: 'close' });
        response.end();
        return;
      }
      handler(request, response);
    };
  }
  private listen(): Promise<void> {
    if (this.server?.listening) return Promise.resolve();
    this.listenerStart ??= Promise.resolve()
      .then(() => this.openListener())
      .finally(() => {
        this.listenerStart = undefined;
      });
    return this.listenerStart;
  }
  private async openListener(): Promise<void> {
    this.startup.signal.throwIfAborted();
    const server = createServer(this.webhookHandler());
    this.server = server;
    try {
      await bounded(
        new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.config.webhook.port, this.config.webhook.host, () => {
            server.off('error', reject);
            if (this.startup.signal.aborted) {
              server.close(() => {});
              reject(errorOf(this.startup.signal.reason));
            } else resolve();
          });
        }),
        Infinity,
        this.startup.signal,
        this.clock,
      );
    } catch (error) {
      server.closeAllConnections();
      server.close(() => {});
      if (this.server === server) this.server = undefined;
      throw error;
    }
    server.on('error', (error) =>
      this.reporter.report(
        new FrameworkError('TRANSPORT', 'Shared Webhook listener failed', { cause: error }),
        {
          phase: 'transport',
        },
      ),
    );
  }
  snapshot(): ApplicationSnapshot {
    return Object.freeze({
      status: this.state,
      bots: Object.freeze(
        [...this.handles.values()].map((handle) =>
          Object.freeze({ appId: handle.appId, ...handle.snapshot() }),
        ),
      ),
      inbound: Object.freeze(this.incoming.snapshot()),
      outbound: this.outgoing.snapshot(),
      activeOutbound: this.activeOutbound.snapshot(
        this.config.bots.map((bot) => bot.appId),
        (appId) => this.handles.get(appId)?.runtime.passiveWindow.size ?? 0,
      ),
      database: this.store.snapshot(),
      ...(this.tasks.size ? { backgroundTasks: this.tasks.snapshot() } : {}),
      ...(this.identities.enabled ? { identity: this.identities.snapshot() } : {}),
    });
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const failed = this.state === 'failed';
    const deadline = this.deadline();
    if (!failed) this.state = 'stopping';
    this.closePromise = Promise.resolve().then(() => this.cleanup(deadline, failed, pendingTasks));
    this.activeOutbound.beginDrain();
    this.outgoing.cancelWaitingBroadcasts();
    for (const handle of this.handles.values()) handle.runtime.stopAccepting();
    const pendingTasks = this.tasks.stop();
    this.startup.abort(new FrameworkError('INVALID_STATE', 'Application is stopping'));
    return this.closePromise;
  }
  private async cleanup(
    deadline: number,
    failed: boolean,
    pendingTasks: Promise<void>,
  ): Promise<void> {
    const errors: unknown[] = [];
    const settle = async (operation: () => Promise<void>) => {
      try {
        await bounded(Promise.resolve().then(operation), deadline, undefined, this.clock);
      } catch (error) {
        errors.push(error);
      }
    };
    const controller = new AbortController();
    const expire = () =>
      controller.abort(new FrameworkError('SHUTDOWN_TIMEOUT', 'Shutdown deadline exceeded'));
    if (this.initialized) await settle(() => this.initialized!.catch(() => {}));
    if (this.hooks) await settle(() => this.hooks!.catch(() => {}));
    const remaining = deadline - this.clock.monotonic();
    if (remaining <= 0) {
      expire();
      errors.push(controller.signal.reason);
    } else {
      const timer = this.clock.timeout(expire, remaining);
      await settle(() => {
        if (this.clock.monotonic() >= deadline) expire();
        controller.signal.throwIfAborted();
        return this.container.callApplicationHooks('onApplicationStopping', controller.signal);
      });
      timer.cancel();
      if (this.clock.monotonic() >= deadline) expire();
    }
    // A task may need a stopping hook to close its input. Drain it before destroying dependencies.
    if (this.tasks.size) await settle(() => pendingTasks);
    const server = this.server;
    const listener = server
      ? settle(
          () =>
            new Promise<void>((resolve, reject) => {
              server.close((error) =>
                error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
                  ? reject(error)
                  : resolve(),
              );
              server.closeIdleConnections();
            }),
        )
      : Promise.resolve();
    const stopped = await Promise.allSettled(
      [...this.handles.values()].map((handle) => handle.runtime.stop(deadline, true)),
    );
    for (const result of stopped) if (result.status === 'rejected') errors.push(result.reason);
    this.activeOutbound.close();
    this.outgoing.close();
    this.dispatcher.close();
    await listener;
    server?.closeAllConnections();
    await this.container.destroy(deadline).catch((error: unknown) => errors.push(error));
    await settle(() => this.identities.drain());
    await settle(() => this.members.drain());
    this.identities.close();
    this.routes.clear();
    this.members.clear();
    this.databaseReady = false;
    await this.store.close(deadline).catch((error: unknown) => errors.push(error));
    if (this.observer) await this.observer.close(deadline);
    this.diagnosticsState.closed = true;
    this.reporter.close();
    this.state = failed ? 'failed' : 'stopped';
    if (errors.length)
      throw new FrameworkError(
        errors.some((e) => e instanceof FrameworkError && e.code === 'SHUTDOWN_TIMEOUT')
          ? 'SHUTDOWN_TIMEOUT'
          : 'CLEANUP_FAILED',
        'Application cleanup did not finish cleanly',
        { cause: new AggregateError(errors) },
      );
  }
}
