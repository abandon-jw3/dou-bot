import type { AccountOptions, SharedOptions } from './single-options.js';
import type {
  ContextMiddleware,
  ExecutionOptions,
  InjectionToken,
  Provider,
  QQApiOptions,
  RetryOptions,
  WebhookTransportOptions,
  WsTransportOptions,
} from '../contracts.js';
import { FrameworkError } from './errors.js';
import { boolean, integer, keys } from './config-validation.js';
import { callable, hasControlCharacters, isRecord, nonempty } from './utils.js';
import { resolvePrompts } from './prompts.js';

export type ResolvedWsTransport = {
  type: 'ws';
  gatewayUrl?: string;
  intents: number;
  heartbeatSequenceField: 's' | 'd';
  connectTimeoutMs: number;
  closeTimeoutMs: number;
  retry: Required<RetryOptions>;
};
export type ResolvedWebhookTransport = {
  type: 'webhook';
  path: string;
  maxBodyBytes: number;
  readTimeoutMs: number;
  verifyTimeoutMs: number;
  maxConcurrentRequests: number;
  maxSignatureAgeMs: number;
};
export interface ResolvedQQAccount {
  readonly appId: string;
  readonly secret: string;
  readonly api: Readonly<Required<QQApiOptions>>;
}

export type ResolvedOptions<
  T extends ResolvedWsTransport | ResolvedWebhookTransport =
    ResolvedWsTransport | ResolvedWebhookTransport,
> = ReturnType<typeof resolveSharedOptions> &
  ResolvedQQAccount & {
    acknowledge: 'auto' | 'manual';
    transport: T;
  };

const executionDefaults: Required<ExecutionOptions> = {
  concurrency: 8,
  queueCapacity: 1000,
  maxEventBytes: 1048576,
  queueMaxBytes: 16777216,
  dedupMaxEntries: 10000,
  dedupTtlMs: 600000,
  replyScopeMaxEntries: 10000,
  replyScopeTtlMs: 3600000,
  maxContextOperations: 32,
  errorHandlerTimeoutMs: 1000,
  shutdownTimeoutMs: 10000,
  cooldownMaxEntries: 10000,
};

function parseEndpoint(
  value: string,
  protocols: readonly string[],
  message: string,
  originOnly = false,
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FrameworkError('CONFIG', message);
  }
  if (
    !protocols.includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    (originOnly && (url.pathname !== '/' || url.search))
  )
    throw new FrameworkError('CONFIG', message);
  return url;
}

export function resolveSharedOptions(raw: SharedOptions) {
  const executionInput = raw.execution ?? {};
  keys(executionInput, Object.keys(executionDefaults), 'execution');
  const execution = { ...executionDefaults };
  for (const key of Object.keys(executionDefaults) as (keyof ExecutionOptions)[])
    execution[key] = integer(executionInput[key], executionDefaults[key], `execution.${key}`);
  if (
    execution.dedupMaxEntries < execution.concurrency + execution.queueCapacity ||
    execution.replyScopeMaxEntries < execution.concurrency + execution.queueCapacity ||
    execution.queueMaxBytes < execution.maxEventBytes
  )
    throw new FrameworkError(
      'CONFIG',
      'Execution capacities cannot reserve all active and queued tasks',
    );
  const commands = raw.commands ?? {};
  const context = raw.context === undefined ? {} : raw.context;
  keys(context, ['prepareTimeoutMs', 'loadTimeoutMs', 'maxEntries'], 'context');
  keys(commands, ['prefix', 'invalidInput', 'ignoreBots'], 'commands');
  const invalidInput = commands.invalidInput === undefined ? 'report' : commands.invalidInput;
  if (invalidInput !== 'report' && invalidInput !== 'reply')
    throw new FrameworkError('CONFIG', 'commands.invalidInput must be report or reply');
  const ignoreBots = boolean(commands.ignoreBots, true, 'commands.ignoreBots');
  const prefix = commands.prefix === undefined ? '/' : commands.prefix;
  if (typeof prefix !== 'string')
    throw new FrameworkError('CONFIG', 'Command prefix must be a string');
  if (/\s/u.test(prefix))
    throw new FrameworkError('CONFIG', 'Command prefix cannot contain whitespace');
  if (
    raw.logger !== undefined &&
    (!isRecord(raw.logger) ||
      !['debug', 'info', 'warn', 'error'].every((key) =>
        callable(Reflect.get(raw.logger as object, key)),
      ))
  )
    throw new FrameworkError('CONFIG', 'Invalid logger');
  if (raw.onError !== undefined && !callable(raw.onError))
    throw new FrameworkError('CONFIG', 'onError must be a function');
  if (raw.onHandlerError !== undefined && !callable(raw.onHandlerError))
    throw new FrameworkError('CONFIG', 'onHandlerError must be a function');
  const rawProviders: unknown = raw.providers;
  if (rawProviders !== undefined && !Array.isArray(rawProviders))
    throw new FrameworkError('CONFIG', 'providers must be an array');
  const rawMiddlewares: unknown = raw.middlewares;
  if (rawMiddlewares !== undefined && !Array.isArray(rawMiddlewares))
    throw new FrameworkError('CONFIG', 'middlewares must be an array');
  const providers: readonly Provider[] = Object.freeze([...(raw.providers ?? [])]);
  const middlewares: readonly InjectionToken<ContextMiddleware>[] = Object.freeze([
    ...(raw.middlewares ?? []),
  ]);
  return Object.freeze({
    prefix,
    invalidInput,
    ignoreBots,
    logger: raw.logger,
    onError: raw.onError,
    onHandlerError: raw.onHandlerError,
    providers,
    middlewares,
    execution: Object.freeze(execution),
    context: Object.freeze({
      prepareTimeoutMs: integer(context.prepareTimeoutMs, 10000, 'context.prepareTimeoutMs'),
      loadTimeoutMs: integer(context.loadTimeoutMs, 10000, 'context.loadTimeoutMs'),
      maxEntries: integer(context.maxEntries, 64, 'context.maxEntries'),
    }),
    prompts: resolvePrompts(raw.prompts),
  });
}

export function resolveQQAccount(
  raw: Pick<AccountOptions, 'appId' | 'secret' | 'api'>,
): ResolvedQQAccount {
  if (
    typeof raw.appId !== 'string' ||
    !raw.appId.trim() ||
    raw.appId.length > 1024 ||
    hasControlCharacters(raw.appId, true)
  )
    throw new FrameworkError('CONFIG', 'Invalid bot appId');
  nonempty(raw.secret, 'secret');
  const api = raw.api ?? {};
  keys(
    api,
    [
      'baseUrl',
      'tokenEndpoint',
      'sandbox',
      'requestTimeoutMs',
      'maxUploadBytes',
      'maxResponseBytes',
    ],
    'api',
  );
  const sandbox = boolean(api.sandbox, false, 'sandbox');
  const baseUrl =
    api.baseUrl ?? (sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com');
  const tokenEndpoint = api.tokenEndpoint ?? 'https://bots.qq.com/app/getAppAccessToken';
  nonempty(baseUrl, 'baseUrl');
  nonempty(tokenEndpoint, 'tokenEndpoint');
  return Object.freeze({
    appId: raw.appId,
    secret: raw.secret,
    api: Object.freeze({
      sandbox,
      baseUrl: parseEndpoint(
        baseUrl,
        ['https:', 'http:'],
        'Invalid endpoint origin or credentials',
        true,
      ).origin,
      tokenEndpoint: parseEndpoint(
        tokenEndpoint,
        ['https:', 'http:'],
        'Invalid endpoint origin or credentials',
      ).href,
      requestTimeoutMs: integer(api.requestTimeoutMs, 10000, 'requestTimeoutMs'),
      maxUploadBytes: integer(api.maxUploadBytes, 10485760, 'maxUploadBytes'),
      maxResponseBytes: integer(api.maxResponseBytes, 1048576, 'maxResponseBytes'),
    }),
  });
}

export function resolveBotOptions(
  raw: AccountOptions,
  shared: ReturnType<typeof resolveSharedOptions>,
): ResolvedOptions {
  const account = resolveQQAccount(raw);
  const interactions = raw.interactions ?? {};
  keys(interactions, ['acknowledge'], 'interactions');
  const acknowledge = interactions.acknowledge ?? 'auto';
  if (acknowledge !== 'auto' && acknowledge !== 'manual')
    throw new FrameworkError('CONFIG', 'Invalid acknowledgment mode');
  const transport = raw.transport ?? { type: 'ws' };
  let resolvedTransport: ResolvedOptions['transport'];
  if (transport.type === 'ws') {
    keys(
      transport,
      [
        'type',
        'gatewayUrl',
        'intents',
        'heartbeatSequenceField',
        'connectTimeoutMs',
        'closeTimeoutMs',
        'retry',
      ],
      'ws',
    );
    const ws: WsTransportOptions = transport;
    const retry = ws.retry ?? {};
    keys(retry, ['initialAttempts', 'baseDelayMs', 'maxDelayMs'], 'retry');
    const baseDelayMs = integer(retry.baseDelayMs, 1000, 'retry.baseDelayMs');
    const maxDelayMs = integer(retry.maxDelayMs, 30000, 'retry.maxDelayMs');
    if (maxDelayMs < baseDelayMs)
      throw new FrameworkError('CONFIG', 'Maximum retry delay is less than its base delay');
    const gatewayUrl =
      ws.gatewayUrl === undefined
        ? undefined
        : parseEndpoint(ws.gatewayUrl, ['ws:', 'wss:'], 'Invalid gatewayUrl').href;
    const heartbeatSequenceField = ws.heartbeatSequenceField ?? 's';
    if (heartbeatSequenceField !== 's' && heartbeatSequenceField !== 'd')
      throw new FrameworkError('CONFIG', 'Invalid heartbeat sequence field');
    resolvedTransport = {
      type: 'ws',
      ...(gatewayUrl === undefined ? {} : { gatewayUrl }),
      intents: integer(ws.intents, (1 << 25) | (1 << 26), 'intents', 0),
      heartbeatSequenceField,
      connectTimeoutMs: integer(ws.connectTimeoutMs, 15000, 'connectTimeoutMs'),
      closeTimeoutMs: integer(ws.closeTimeoutMs, 1000, 'closeTimeoutMs'),
      retry: Object.freeze({
        initialAttempts: integer(retry.initialAttempts, 6, 'initialAttempts'),
        baseDelayMs,
        maxDelayMs,
      }),
    };
  } else if (transport.type === 'webhook') {
    keys(
      transport,
      [
        'type',
        'path',
        'maxBodyBytes',
        'readTimeoutMs',
        'verifyTimeoutMs',
        'maxConcurrentRequests',
        'maxSignatureAgeMs',
      ],
      'webhook',
    );
    const webhook: WebhookTransportOptions = transport;
    const path = webhook.path ?? `/qq/${encodeURIComponent(raw.appId)}`;
    nonempty(path, 'path');
    if (!path.startsWith('/') || path.includes('?') || path.includes('#'))
      throw new FrameworkError('CONFIG', 'Invalid Webhook path');
    resolvedTransport = {
      type: 'webhook',
      path,
      maxBodyBytes: integer(webhook.maxBodyBytes, 1048576, 'maxBodyBytes'),
      readTimeoutMs: integer(webhook.readTimeoutMs, 10000, 'readTimeoutMs'),
      verifyTimeoutMs: integer(webhook.verifyTimeoutMs, 10000, 'verifyTimeoutMs'),
      maxConcurrentRequests: integer(webhook.maxConcurrentRequests, 64, 'maxConcurrentRequests'),
      maxSignatureAgeMs: integer(webhook.maxSignatureAgeMs, 300000, 'maxSignatureAgeMs'),
    };
  } else throw new FrameworkError('CONFIG', 'Unknown transport');
  return Object.freeze({
    ...account,
    ...shared,
    acknowledge,
    transport: Object.freeze(resolvedTransport),
  });
}
