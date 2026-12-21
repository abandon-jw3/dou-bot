import { conflictingRemoval, type PersistentIdentity } from './identity-service.js';
import type { BotSnapshot, BotStatus } from '../contracts.js';
import type { ResolvedOptions, ResolvedWebhookTransport, ResolvedWsTransport } from './config.js';
import type { Dispatcher } from './dispatcher.js';
import { Execution } from './execution.js';
import type { ExecutionPool } from './execution-pool.js';
import type { OutboundQueue } from './outbound.js';
import type { ActiveOutboundScheduler } from './active-scheduler.js';
import { PassiveWindowStore } from './passive-window.js';
import type { PassiveReuseSettings } from './passive-window.js';
import type { PersistentGroupRoutes } from './group-routes.js';
import { groupMemberRemoval, memberKey } from './group-members.js';
import type { PersistentGroupMembers } from './group-members.js';
import { FrameworkError } from './errors.js';
import { ErrorReporter } from './logging.js';
import { bounded } from './utils.js';
import type { Clock } from './clock.js';
import { HttpRuntime } from '../qq/http.js';
import type { FetchPort } from '../qq/http.js';
import { TokenManager } from '../qq/token.js';
import { HttpQQApi } from '../qq/api.js';
import { ManagedQQClient } from '../qq/managed-client.js';
import type { NormalizedEvent } from '../qq/normalize.js';
import { WebhookTransport } from '../transport/webhook.js';
import { WsTransport } from '../transport/ws.js';
import type { SocketFactory } from '../transport/ws.js';
import type { Transport } from '../transport/types.js';
import type { Diagnostics } from '../diagnostics/observer.js';

export interface AccountPorts {
  fetch?: FetchPort;
  transport?: () => Transport;
  random?: () => number;
  socketFactory?: SocketFactory;
}
export class BotRuntime {
  status: BotStatus = 'created';
  readonly client: ManagedQQClient;
  readonly rawApi: HttpQQApi;
  readonly execution: Execution;
  readonly passiveWindow: PassiveWindowStore;
  readonly transport: Transport;
  private readonly http: HttpRuntime;
  readonly tokens: TokenManager;
  private readonly reporter: ErrorReporter;
  private readonly startup = new AbortController();
  private skippedMemberRemovals = 0;
  private readonly sendingSignals = new Set<AbortSignal>();
  private starting?: Promise<void>;
  private closing?: Promise<void>;
  constructor(
    readonly config: ResolvedOptions,
    private readonly dispatcher: Dispatcher,
    routes: PersistentGroupRoutes,
    members: PersistentGroupMembers,
    identities: PersistentIdentity,
    private readonly outgoing: OutboundQueue,
    private readonly activeOutbound: ActiveOutboundScheduler,
    passiveReuse: PassiveReuseSettings,
    incoming: ExecutionPool,
    private readonly clock: Clock,
    private readonly changed: () => void,
    ports: AccountPorts,
    sensitive: () => readonly string[],
    applicationAccepting: () => boolean,
    private readonly drainOutbound: (deadline: number, appId?: string) => Promise<void>,
    observer?: Diagnostics,
  ) {
    this.reporter = new ErrorReporter(
      sensitive,
      config.onError,
      config.execution.errorHandlerTimeoutMs,
      config.logger,
      clock,
    );
    activeOutbound.activateAccount(config.appId);
    this.passiveWindow = new PassiveWindowStore(passiveReuse, (groupId) =>
      activeOutbound.promoteGroup(config.appId, groupId),
    );
    this.http = new HttpRuntime(config, ports.fetch, clock, observer);
    this.tokens = new TokenManager(config, this.http, this.reporter, clock, observer);
    this.rawApi = new HttpQQApi(config, this.http, this.tokens, clock);
    const isManagedSignal = (signal: AbortSignal | undefined): boolean =>
      signal !== undefined &&
      (this.execution.managedSignals.has(signal) || this.sendingSignals.has(signal));
    // Only accepted removals suppress throttling. A refused event must not change the cache.
    const pendingRemovals = new Map<string, Promise<void>>();
    const memberObservation = (event: NormalizedEvent) =>
      !identities.enabled &&
      event.kind === 'message' &&
      event.target.scene === 'group' &&
      event.identity.user.bot !== true &&
      members.needsAdmit(
        config.appId,
        event.target.groupId,
        event.userId,
        event.identity.user.username,
      )
        ? {
            groupId: event.target.groupId,
            userId: event.userId,
            username: event.identity.user.username,
            receivedAt: event.receivedAt,
          }
        : undefined;
    this.client = new ManagedQQClient(
      this.rawApi,
      config,
      outgoing,
      activeOutbound,
      (signal, admitted = false) => {
        signal?.throwIfAborted();
        const managed = admitted || isManagedSignal(signal);
        if (!applicationAccepting() && !managed)
          throw new FrameworkError(
            'INVALID_STATE',
            'Application is not accepting background sends',
          );
        if (
          this.status !== 'running' &&
          this.status !== 'reconnecting' &&
          !(this.status === 'stopping' && managed)
        )
          throw new FrameworkError('BOT_UNAVAILABLE', 'Sending bot is not running');
      },
      this.sendingSignals,
      (signal) => this.execution.managedSignals.has(signal),
      (error) => this.reporter.report(error, { phase: 'send', appId: config.appId }),
      clock,
      observer,
    );
    this.execution = new Execution(
      config,
      this.client,
      this.reporter,
      (task) => {
        if (task.controller.signal.aborted) return Promise.resolve();
        const event = task.event;
        const groupTargetId =
          event.kind !== 'event' && event.target.scene === 'group'
            ? event.target.groupId
            : undefined;
        const needRoute =
          groupTargetId !== undefined && !routes.hasLearned(config.appId, groupTargetId);
        const memberMessage = memberObservation(event);
        const removal =
          !identities.enabled && event.kind === 'event' && members.enabled
            ? groupMemberRemoval(event.raw)
            : undefined;
        // Private/raw events with nothing to persist need no storage work or extra async boundary.
        if (!identities.enabled && !needRoute && !memberMessage && !removal)
          return dispatcher.dispatch(task);
        const jobs: Promise<void>[] = [];
        const deadline =
          identities.enabled && event.kind === 'button'
            ? clock.monotonic() + identities.lookupTimeoutMs
            : Infinity;
        const runMemberJob = (work: Promise<void>) =>
          bounded(work, Infinity, task.controller.signal, clock).catch((error: unknown) => {
            task.report(error, 'database');
          });
        if (identities.enabled) jobs.push(identities.prepare(config.appId, event, deadline));
        if (needRoute) {
          let routeTimeout: FrameworkError | undefined;
          const learning = observer?.start(
            'route.learn',
            task.diagnosticContext,
            task.controller.signal,
          );
          jobs.push(
            bounded(
              routes.observe(config.appId, groupTargetId),
              deadline,
              task.controller.signal,
              clock,
              () => {
                routeTimeout = new FrameworkError('DATABASE', 'Group route learning timed out');
                return routeTimeout;
              },
            )
              .catch((error: unknown) => {
                learning?.fail(error, task.controller.signal);
                if (routeTimeout && error === routeTimeout) identities.recordTimeout();
                else task.report(error, 'routing');
              })
              .then(() => {
                learning?.end();
              }),
          );
        }
        if (memberMessage) {
          jobs.push(
            runMemberJob(
              members.observe(
                config.appId,
                memberMessage.groupId,
                memberMessage.userId,
                memberMessage.username,
                memberMessage.receivedAt,
              ),
            ),
          );
        }
        if (removal) {
          jobs.push(runMemberJob(members.remove(config.appId, removal.groupId, removal.userId)));
        }
        const pending = jobs.length === 1 ? jobs[0]! : Promise.all(jobs);
        return pending.then(() =>
          task.controller.signal.aborted ? undefined : dispatcher.dispatch(task),
        );
      },
      (event) => {
        if (event.kind === 'event' && members.enabled && event.raw.t === 'GROUP_MEMBER_REMOVE') {
          if (
            groupMemberRemoval(event.raw) &&
            !(identities.enabled && conflictingRemoval(event.raw.d))
          )
            return dispatcher.handles(event) ? true : 'observe';
          // Count even without a raw listener. Never infer a group from a member ID.
          this.skippedMemberRemovals++;
          if (this.skippedMemberRemovals === 1 || this.skippedMemberRemovals % 100 === 0)
            this.reporter.logger.warn(
              'Skipped GROUP_MEMBER_REMOVE cache update: invalid group or member ID',
              {
                appId: config.appId,
                skippedMemberRemovals: this.skippedMemberRemovals,
              },
            );
        }
        if (dispatcher.handles(event)) return true;
        if (
          pendingRemovals.size &&
          event.kind === 'message' &&
          event.target.scene === 'group' &&
          pendingRemovals.has(memberKey(config.appId, event.target.groupId, event.userId))
        )
          return 'observe';
        if (
          event.kind !== 'event' &&
          event.target.scene === 'group' &&
          !routes.hasObserved(config.appId, event.target.groupId)
        )
          return 'observe';
        if (identities.enabled && identities.needsObservation(config.appId, event))
          return 'observe';
        if (memberObservation(event)) return 'observe';
        return false;
      },
      clock,
      incoming,
      this.passiveWindow,
      (event, done) => {
        if (!members.enabled || event.kind !== 'event' || event.raw.t !== 'GROUP_MEMBER_REMOVE')
          return;
        const target = groupMemberRemoval(event.raw);
        if (!target || (identities.enabled && conflictingRemoval(event.raw.d))) return;
        const key = memberKey(config.appId, target.groupId, target.userId);
        pendingRemovals.set(key, done);
        done
          .then(() => {
            if (pendingRemovals.get(key) === done) pendingRemovals.delete(key);
          })
          .catch(() => {});
      },
      identities.enabled ? (event) => identities.prepare(config.appId, event, Infinity) : undefined,
      observer,
    );
    this.http.managed = isManagedSignal;
    this.transport =
      ports.transport?.() ??
      (config.transport.type === 'webhook'
        ? new WebhookTransport(
            config as ResolvedOptions<ResolvedWebhookTransport>,
            this.execution,
            this.reporter,
            clock,
          )
        : new WsTransport(
            config as ResolvedOptions<ResolvedWsTransport>,
            this.rawApi,
            this.tokens,
            this.execution,
            this.reporter,
            (status) => {
              if (
                this.status === 'running' ||
                this.status === 'reconnecting' ||
                (this.status === 'starting' && status === 'failed')
              ) {
                this.status = status;
                changed();
                if (status === 'failed') {
                  this.stop(this.clock.monotonic() + config.execution.shutdownTimeoutMs).catch(
                    (error: unknown) =>
                      this.reporter.report(error, { phase: 'shutdown', appId: config.appId }),
                  );
                }
              }
            },
            ports.random,
            clock,
            ports.socketFactory,
          ));
  }
  snapshot(): BotSnapshot {
    return {
      status: this.status,
      transport: this.config.transport.type,
      queue: this.execution.snapshot(),
      prompts: this.execution.promptSnapshot(),
      events: { ...this.execution.events, skippedMemberRemovals: this.skippedMemberRemovals },
      ...this.execution.metrics(),
      ...(this.execution.lastEventAt === undefined
        ? {}
        : { lastEventAt: this.execution.lastEventAt }),
    };
  }
  start(): Promise<void> {
    if (this.starting) return this.starting;
    this.status = 'starting';
    this.starting = Promise.resolve().then(() => this.begin());
    return this.starting;
  }
  private async begin(): Promise<void> {
    try {
      await bounded(this.tokens.getToken(), Infinity, this.startup.signal, this.clock);
      this.startup.signal.throwIfAborted();
      this.execution.start();
      await bounded(this.transport.start(), Infinity, this.startup.signal, this.clock);
      this.startup.signal.throwIfAborted();
      this.status = 'running';
      this.changed();
    } catch (error) {
      if (!this.startup.signal.aborted) {
        this.status = 'failed';
        this.reporter.report(error, { phase: 'bootstrap', appId: this.config.appId });
        await this.stop(this.clock.monotonic() + this.config.execution.shutdownTimeoutMs).catch(
          (cleanup: unknown) =>
            this.reporter.report(cleanup, { phase: 'shutdown', appId: this.config.appId }),
        );
      }
      throw error;
    }
  }
  async fail(error: unknown, deadline: number): Promise<void> {
    if (this.status === 'failed') {
      await this.stop(deadline).catch(() => {});
      return;
    }
    this.status = 'failed';
    this.reporter.report(error, { phase: 'transport', appId: this.config.appId });
    try {
      await this.stop(deadline);
    } catch (cleanup) {
      this.reporter.report(cleanup, { phase: 'shutdown', appId: this.config.appId });
    }
  }
  stopAccepting(): void {
    if (this.status !== 'failed' && this.status !== 'stopped') this.status = 'stopping';
    this.execution.stopAccepting();
    this.activeOutbound.drainAccount(this.config.appId);
    this.outgoing.cancelWaitingBroadcasts(this.config.appId);
    this.tokens.suspend();
    this.http.beginDrain();
  }
  stop(deadline: number, drainApplication = false): Promise<void> {
    if (this.closing) return this.closing;
    const failed = this.status === 'failed';
    this.stopAccepting();
    this.closing = Promise.resolve().then(() => this.cleanup(deadline, failed, drainApplication));
    this.startup.abort(new FrameworkError('INVALID_STATE', 'Bot is stopping'));
    this.changed();
    return this.closing;
  }
  private async cleanup(
    deadline: number,
    failed: boolean,
    drainApplication: boolean,
  ): Promise<void> {
    const errors: unknown[] = [];
    const settle = async (operation: () => Promise<void>) => {
      try {
        await bounded(Promise.resolve().then(operation), deadline, undefined, this.clock);
      } catch (error) {
        errors.push(error);
      }
    };
    const transport = settle(() => this.transport.stop(deadline));
    await settle(() => this.execution.idle(deadline));
    const scopeAccount = drainApplication ? undefined : this.config.appId;
    await settle(() => this.drainOutbound(deadline, scopeAccount));
    await settle(() => this.client.idleControls(deadline));
    await settle(() => this.http.drain(deadline));
    await transport;
    this.execution.abort();
    this.activeOutbound.abortAccount(this.config.appId);
    this.outgoing.abortAccount(this.config.appId);
    this.passiveWindow.clear();
    this.client.closeControls();
    this.tokens.close();
    this.http.close();
    this.dispatcher.resetBot(this.config.appId);
    this.reporter.close();
    this.status = failed ? 'failed' : 'stopped';
    this.changed();
    if (errors.length)
      throw new FrameworkError(
        errors.some((e) => e instanceof FrameworkError && e.code === 'SHUTDOWN_TIMEOUT')
          ? 'SHUTDOWN_TIMEOUT'
          : 'CLEANUP_FAILED',
        'Bot cleanup failed',
        { cause: new AggregateError(errors) },
      );
  }
}
