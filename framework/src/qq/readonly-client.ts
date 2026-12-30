import type { BotOptions, QQClient, RequestOptions } from '../contracts.js';
import { systemClock } from '../core/clock.js';
import { resolveQQAccount, type ResolvedQQAccount } from '../core/config.js';
import { integer, keys } from '../core/config-validation.js';
import { FrameworkError } from '../core/errors.js';
import { ErrorReporter } from '../core/logging.js';
import { HttpQQApi } from './api.js';
import { toGroupBotState } from './bot-state.js';
import { classifyQQError, markQQFailure } from './error-classification.js';
import { toGroupBasicInfo } from './group-info.js';
import { HttpRuntime } from './http.js';
import { checkGroupId } from './mute.js';
import { TokenManager } from './token.js';

export type ReadonlyQQClientOptions = Pick<BotOptions, 'appId' | 'secret' | 'api'>;

/** Account-bound reads only. No raw API, event transport, database, or message operations. */
export interface ReadonlyQQClient {
  readonly appId: string;
  readonly getSelf: QQClient['getSelf'];
  readonly getGroupInfo: QQClient['getGroupInfo'];
  readonly getGroupBotState: QQClient['getGroupBotState'];
  /** Cancel outstanding work and release the account. Safe to call repeatedly. */
  close(): Promise<void>;
}

export interface ReadonlyQQClients {
  /** Unknown accounts and closed collections return undefined. Safe to pass as a callback. */
  readonly clientFor: (appId: string) => ReadonlyQQClient | undefined;
  close(): Promise<void>;
}

function account(options: ReadonlyQQClientOptions) {
  keys(options, ['appId', 'secret', 'api'], 'read-only QQ account');
  return resolveQQAccount(options);
}

function createSession(config: ResolvedQQAccount) {
  const http = new HttpRuntime({ ...config, paceGroupState: true });
  const reporter: ErrorReporter = new ErrorReporter(() => tokens.sensitive());
  const tokens = new TokenManager(config, http, reporter);
  // Tools fetch a token on demand. No background refresh or retry timers after a read.
  tokens.suspend();
  const api = new HttpQQApi(config, http, tokens);
  return { http, reporter, tokens, api, timeout: config.api.requestTimeoutMs };
}

function open(config: ResolvedQQAccount): ReadonlyQQClient {
  let session: ReturnType<typeof createSession> | undefined = createSession(config);
  const active = new Set<Promise<unknown>>();
  let closing = Promise.resolve();

  async function read<T>(
    options: RequestOptions = {},
    request: (api: HttpQQApi, options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    if (!session) throw new FrameworkError('INVALID_STATE', 'Read-only QQ client is closed');
    const { api, http, timeout } = session;
    keys(options, ['signal', 'timeoutMs'], 'read options', 'HANDLER_CONTRACT');
    const signal = options.signal;
    const timeoutMs = integer(options.timeoutMs, timeout, 'timeoutMs');
    if (signal !== undefined && !(signal instanceof AbortSignal))
      throw new FrameworkError('HANDLER_CONTRACT', 'Invalid read signal');
    signal?.throwIfAborted();
    const deadline = http.deadline(timeoutMs);
    const run = async () => {
      const input: RequestOptions = signal ? { signal, timeoutMs } : { timeoutMs };
      try {
        return await request(api, input);
      } catch (error) {
        const failure = classifyQQError(error);
        // HttpQQApi invalidated exactly the token used by the failed GET. Never replay
        // a token rejection, a rate limit, or a group identity failure.
        if (
          failure.kind !== 'authentication' ||
          (failure.operation !== 'getSelf' &&
            failure.operation !== 'getGroupInfo' &&
            failure.operation !== 'getGroupBotState')
        )
          throw error;
        http.assertAllowed(signal);
        const remaining = Math.ceil(deadline - systemClock.monotonic());
        if (remaining <= 0)
          throw markQQFailure(
            new FrameworkError('TRANSPORT', 'QQ read timed out'),
            failure.operation,
            'timeout',
          );
        return request(api, { ...input, timeoutMs: remaining });
      }
    };
    const pending = run();
    active.add(pending);
    try {
      return await pending;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof FrameworkError) throw error;
      const failure = classifyQQError(error);
      throw markQQFailure(
        new FrameworkError('TRANSPORT', 'QQ read failed'),
        failure.operation,
        failure.kind,
        failure,
      );
    } finally {
      active.delete(pending);
    }
  }

  const client: ReadonlyQQClient = {
    appId: config.appId,
    getSelf: (options) => read(options, (api, current) => api.getSelf(current)),
    getGroupInfo: (groupId, options) =>
      read(options, async (api, current) =>
        toGroupBasicInfo(await api.getGroupInfo(checkGroupId(groupId), current)),
      ),
    getGroupBotState: (groupId, options) =>
      read(options, async (api, current) =>
        toGroupBotState(await api.getGroupBotState(checkGroupId(groupId), current)),
      ),
    close() {
      if (session) {
        // A retained public handle must not hold the transport or credentials after close.
        const { http, reporter, tokens } = session;
        session = undefined;
        tokens.close();
        http.close();
        reporter.close();
        closing = Promise.allSettled([...active, http.drain(Infinity)]).then(() => undefined);
      }
      return closing;
    },
  };
  return Object.freeze(client);
}

/** Create a lightweight client. Every group read requires fresh QQ evidence. */
export function createReadonlyQQClient(options: ReadonlyQQClientOptions): ReadonlyQQClient {
  return open(account(options));
}

/** Validate all accounts up front, opening HTTP resources only for accounts actually used. */
export function createReadonlyQQClients(
  bots: readonly ReadonlyQQClientOptions[],
): ReadonlyQQClients {
  if (!Array.isArray(bots) || !bots.length || bots.length > 1000)
    throw new FrameworkError('CONFIG', 'bots must be a nonempty list of at most 1000 accounts');
  const accounts = new Map<string, ResolvedQQAccount>();
  const clients = new Map<string, ReadonlyQQClient>();
  for (const bot of bots as readonly ReadonlyQQClientOptions[]) {
    const config = account(bot);
    if (accounts.has(config.appId)) throw new FrameworkError('CONFIG', 'Duplicate bot appId');
    accounts.set(config.appId, config);
  }
  let closing: Promise<void> | undefined;
  return Object.freeze({
    clientFor(appId: string) {
      const config = accounts.get(appId);
      if (!config) return;
      let client = clients.get(appId);
      if (!client) {
        client = open(config);
        clients.set(appId, client);
      }
      return client;
    },
    close() {
      if (!closing) {
        accounts.clear();
        closing = Promise.all(Array.from(clients.values(), (client) => client.close())).then(
          () => undefined,
        );
        clients.clear();
      }
      return closing;
    },
  });
}
