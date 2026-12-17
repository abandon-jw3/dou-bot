import type { AppOptions, BotOptions, ExecutionOptions } from '../contracts.js';
import { resolveBotOptions, resolveSharedOptions } from './config.js';
import { integer, keys } from './config-validation.js';
import { FrameworkError } from './errors.js';
import { hasControlCharacters } from './utils.js';
import { resolveDatabaseSettings } from '../database/index.js';
import { outboundSettings } from './outbound.js';
import { diagnosticsSettings } from '../diagnostics/observer.js';
import { groupMembersSettings } from './group-members.js';
export type RequiredExecution = Required<ExecutionOptions>;
export function resolveApplication(options: AppOptions) {
  keys(
    options,
    [
      'database',
      'bots',
      'commands',
      'execution',
      'outbound',
      'diagnostics',
      'groupMembers',
      'identity',
      'context',
      'prompts',
      'webhook',
      'providers',
      'middlewares',
      'logger',
      'onError',
      'onHandlerError',
    ],
    'application',
  );
  if (!Array.isArray(options.bots) || !options.bots.length || options.bots.length > 1000)
    throw new FrameworkError('CONFIG', 'bots must be a nonempty list of at most 1000 accounts');
  const database = resolveDatabaseSettings(options.database);
  const webhook = options.webhook ?? {};
  keys(webhook, ['listen', 'host', 'port'], 'webhook listener');
  if (webhook.listen !== undefined && typeof webhook.listen !== 'boolean')
    throw new FrameworkError('CONFIG', 'Invalid webhook.listen');
  if (webhook.host !== undefined && (typeof webhook.host !== 'string' || !webhook.host.trim()))
    throw new FrameworkError('CONFIG', 'Invalid webhook.host');
  const shared = resolveSharedOptions(options);
  const identity = options.identity === undefined ? {} : options.identity;
  keys(
    identity,
    ['enabled', 'domain', 'lookupTimeoutMs', 'maxCacheEntries', 'refreshIntervalMs'],
    'identity',
  );
  if (identity.enabled !== undefined && typeof identity.enabled !== 'boolean')
    throw new FrameworkError('CONFIG', 'Invalid identity.enabled');
  function validateDomain(value: unknown): asserts value is string | undefined {
    if (
      value !== undefined &&
      (typeof value !== 'string' ||
        !value.trim() ||
        value.trim() !== value ||
        value.length > 1024 ||
        hasControlCharacters(value, true))
    )
      throw new FrameworkError('CONFIG', 'Invalid identity domain');
  }
  validateDomain(identity.domain);
  const domains = new Map<string, string>();
  const appIds = new Set<string>();
  const paths = new Set<string>();
  const rawBots: readonly BotOptions[] = options.bots;
  const bots: ReturnType<typeof resolveBotOptions>[] = [];
  for (const bot of rawBots) {
    keys(bot, ['identityDomain', 'appId', 'secret', 'transport', 'api', 'interactions'], 'bot');
    if (
      typeof bot.appId !== 'string' ||
      !bot.appId.trim() ||
      bot.appId.length > 1024 ||
      hasControlCharacters(bot.appId, true)
    )
      throw new FrameworkError('CONFIG', 'Invalid bot appId');
    if (
      bot.transport?.type === 'webhook' &&
      (bot.transport.listen !== undefined ||
        bot.transport.host !== undefined ||
        bot.transport.port !== undefined)
    )
      throw new FrameworkError('CONFIG', 'Configure the shared listener in application.webhook');
    const config = resolveBotOptions(bot, shared);
    if (appIds.has(config.appId)) throw new FrameworkError('CONFIG', 'Duplicate bot appId');
    validateDomain(bot.identityDomain);
    const domain = bot.identityDomain ?? identity.domain;
    domains.set(config.appId, domain === undefined ? 'app:' + config.appId : 'domain:' + domain);
    appIds.add(config.appId);
    if (config.transport.type === 'webhook') {
      if (paths.has(config.transport.path))
        throw new FrameworkError('CONFIG', 'Duplicate Webhook path');
      paths.add(config.transport.path);
    }
    bots.push(config);
  }
  return Object.freeze({
    database,
    bots: Object.freeze(bots),
    shared,
    outbound: outboundSettings(options.outbound),
    diagnostics: diagnosticsSettings(options.diagnostics),
    identity: {
      enabled: identity.enabled ?? false,
      domains,
      lookupTimeoutMs: integer(identity.lookupTimeoutMs, 300, 'identity.lookupTimeoutMs'),
      maxCacheEntries: integer(identity.maxCacheEntries, 50000, 'identity.maxCacheEntries'),
      refreshIntervalMs: integer(
        identity.refreshIntervalMs,
        21600000,
        'identity.refreshIntervalMs',
        0,
      ),
    },
    groupMembers: groupMembersSettings(options.groupMembers),
    webhook: Object.freeze({
      listen: webhook.listen ?? true,
      host: webhook.host ?? '127.0.0.1',
      port: integer(webhook.port, 3000, 'webhook.port', 0, 65535),
    }),
  });
}
export type ApplicationSettings = ReturnType<typeof resolveApplication>;
