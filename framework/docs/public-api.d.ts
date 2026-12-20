/** Public API contract 2.5 unified identities. */
import type { RequestListener } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

export type Awaitable<T> = T | Promise<T>;

/** Opaque, invariant token. Phantom members are not runtime properties; use createContextKey. */
export interface ContextKey<T> {
  readonly __contextKey: never;
  readonly __contextType: (value: T) => T;
}
export interface ContextReader {
  get<T>(key: ContextKey<T>): Promise<T>;
}
export interface ContextWriter extends ContextReader {
  set<T>(key: ContextKey<T>, value: T): void;
  provide<T>(key: ContextKey<T>, loader: (signal: AbortSignal) => Awaitable<T>): void;
}
export interface ContextMiddleware {
  prepare(ctx: MiddlewareContext): Awaitable<void>;
}
export type MiddlewareContext = GuardContext & { readonly state: ContextWriter };
export interface ContextOptions {
  /** Timeout for each prepare invocation. Default 10000 ms. */
  prepareTimeoutMs?: number;
  /** Timeout starting at the first read of each lazy value. Default 10000 ms. */
  loadTimeoutMs?: number;
  /** Maximum registered keys per handler invocation. Default 64. */
  maxEntries?: number;
}

export type Type<T = object> = new (...args: any[]) => T;

export type AbstractType<T = object> = abstract new (...args: any[]) => T;

export type InjectionToken<T = unknown> = Type<T> | AbstractType<T> | string | symbol;

export interface ClassProvider<T = unknown> {
  provide: InjectionToken<T>;
  useClass: Type<T>;
}

export interface ValueProvider<T = unknown> {
  provide: InjectionToken<T>;
  useValue: T;
}

export interface FactoryProvider<T = unknown> {
  provide: InjectionToken<T>;
  inject?: readonly InjectionToken[];
  useFactory: (...dependencies: any[]) => Awaitable<T>;
}

export type Provider = Type | ClassProvider | ValueProvider | FactoryProvider;

export interface ModuleMetadata {
  imports?: readonly Type[];
  controllers?: readonly Type[];
  providers?: readonly Provider[];
  exports?: readonly InjectionToken[];
  /** Exported providers become visible to every module in the application. */
  global?: boolean;
  /** Applied to this module's own controllers before class/method guards; imports are independent. */
  guards?: readonly InjectionToken<CanActivate>[];
  /** Applied to this module's own controllers; imports are independent. */
  middlewares?: readonly InjectionToken<ContextMiddleware>[];
}

export interface OnModuleInit {
  onModuleInit(signal: AbortSignal): Awaitable<void>;
}

export interface OnModuleDestroy {
  onModuleDestroy(signal: AbortSignal): Awaitable<void>;
}

export interface CommandOptions {
  aliases?: readonly string[];
  description?: string;
}

export type GuardResult = boolean | { readonly allow: false; readonly message?: string };

/** QQ group message author.member_role; missing/unknown values remain undefined. */
export type GroupRole = 'member' | 'admin' | 'owner';
/** Frozen snapshot of the current sender or button operator; IDs are scene-specific OpenIDs. */
export interface UserInfo {
  readonly identityId?: number;
  readonly displayName?: string;
  readonly id: string;
  readonly username?: string;
  /** Group-specific display name, independent of username. */
  readonly memberNickname?: string;
  readonly avatar?: string;
  readonly unionOpenId?: string;
  readonly bot?: boolean;
  readonly memberRole?: GroupRole;
}
/** Frozen group identity from the current event; id is an OpenID, not a displayed group number. */
export interface GroupInfo {
  readonly identityId?: number;
  readonly id: string;
  readonly unionOpenId?: string;
}
export interface AccessOptions {
  /** Omit for the default denial hint; false denies silently. */
  message?: string | false;
}
export interface UsersOnlyOptions extends AccessOptions {
  /** Compare OpenIDs only in this scene when supplied. */
  scene?: 'group' | 'private';
  /** Restrict to one group; implies scene=group. */
  groupId?: string;
}

/** Read-only request information. Return a decision instead of sending messages from a guard. */
export type GuardContext = Omit<QQEventContext, 'client'> & {
  readonly user: UserInfo;
  readonly group?: GroupInfo;
  readonly state: ContextReader;
  readonly userId: string;
  readonly controller: Type;
  readonly method: string;
  /** Canonical command name, button ID, or attachment:<controller>.<method>. */
  readonly route: string;
} & (
    | {
        readonly scene: 'group';
        readonly group: GroupInfo;
        readonly groupId: string;
        /** Present only for group messages with a recognized author role. */
        readonly memberRole?: GroupRole;
        readonly target: Extract<BotTarget, { scene: 'group' }>;
      }
    | { readonly scene: 'private'; readonly target: Extract<BotTarget, { scene: 'private' }> }
  ) &
  (
    | {
        readonly kind: 'command';
        readonly messageId: string;
        readonly msgIdx?: string;
        readonly ark?: MessageArk;
        readonly content: string;
        readonly rawContent?: string;
        readonly attachments: readonly Attachment[];
        readonly mentions?: readonly MessageMention[];
        readonly mentionedBot?: boolean;
        readonly faces?: readonly MessageFace[];
        readonly reference?: MessageReference;
      }
    | {
        readonly kind: 'attachment';
        readonly messageId: string;
        readonly msgIdx?: string;
        readonly ark?: MessageArk;
        readonly content: string;
        readonly rawContent?: string;
        readonly attachments: readonly Attachment[];
        readonly matchedAttachments: readonly Attachment[];
        readonly mentions?: readonly MessageMention[];
        readonly mentionedBot?: boolean;
        readonly faces?: readonly MessageFace[];
        readonly reference?: MessageReference;
      }
    | {
        readonly kind: 'button';
        readonly interactionId: string;
        readonly buttonId: string;
        readonly data: string;
      }
  );

export interface CanActivate {
  canActivate(context: GuardContext): Awaitable<GuardResult>;
}

export interface CooldownOptions {
  /** Per route: user within a session, whole session, or all callers of the command/button. */
  scope: 'user' | 'session' | 'command';
  durationMs: number;
  /** Omit for a remaining-time hint; false suppresses the hint. */
  message?: string | false;
}

export interface ParameterDescription {
  name?: string;
  description?: string;
  required?: boolean;
}

/** Runtime conversion is explicit; TypeScript parameter annotations are not inspected. */
export type ArgumentOptions = ParameterDescription &
  (
    | { type?: 'string'; default?: string; choices?: readonly string[]; min?: never; max?: never }
    | {
        type: 'integer' | 'number';
        default?: number;
        choices?: readonly number[];
        min?: number;
        max?: number;
      }
    | { type: 'boolean'; default?: boolean; choices?: never; min?: never; max?: never }
  );

export type OptionOptions = ArgumentOptions & { alias?: string };

/** Pure synchronous matchers check the original token; choices and match apply together. */
export type SlotOptions = ParameterDescription & {
  default?: string;
  /** Pure synchronous conversion after text checks; defaults are normalized once at bootstrap. */
  normalize?: (text: string) => string;
} & (
    | { choices: readonly string[]; match?: (text: string) => boolean }
    | { match: (text: string) => boolean; choices?: readonly string[] }
  );

export interface RestOptions {
  name?: string;
  description?: string;
}

/** Counts apply to the selected top-level attachments of the current message. */
export interface AttachmentOptions {
  name?: string;
  description?: string;
  minCount?: number;
  maxCount?: number;
}

export interface OnAttachmentOptions {
  filename?: string | RegExp;
  extension?: string;
  kind?: AttachmentKind;
  invalidInput?: 'report' | 'reply';
}

export type AttachmentKind = 'all' | 'image' | 'video' | 'audio' | 'file';
export interface AttachmentSelectionOptions {
  kind?: AttachmentKind;
  minCount?: number;
  maxCount?: number;
}
export type AttachmentSelectionResult =
  | { readonly status: 'valid'; readonly attachments: readonly Attachment[] }
  | {
      readonly status: 'invalid';
      readonly reason: 'too-few' | 'too-many';
      readonly count: number;
      readonly limit: number;
    };

export interface RetryOptions {
  initialAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface WsTransportOptions {
  type: 'ws';
  gatewayUrl?: string;
  /** Default: (1 << 25) | (1 << 26) (GROUP_AND_C2C_EVENT | INTERACTION). Add (1 << 24) (GROUP_MEMBER_EVENT) when authorized for GROUP_MEMBER_ADD/REMOVE. */
  intents?: number;
  heartbeatSequenceField?: 's' | 'd';
  connectTimeoutMs?: number;
  closeTimeoutMs?: number;
  retry?: RetryOptions;
  listen?: never;
  host?: never;
  port?: never;
  path?: never;
  maxBodyBytes?: never;
  readTimeoutMs?: never;
  verifyTimeoutMs?: never;
  maxConcurrentRequests?: never;
  maxSignatureAgeMs?: never;
}

export interface WebhookTransportOptions {
  type: 'webhook';
  listen?: boolean;
  host?: string;
  port?: number;
  path?: string;
  maxBodyBytes?: number;
  readTimeoutMs?: number;
  /** Maximum wait for signature verification; defaults to 10 seconds. */
  verifyTimeoutMs?: number;
  /** Includes native verification jobs still running after HTTP timeout/disconnect. */
  maxConcurrentRequests?: number;
  maxSignatureAgeMs?: number;
  gatewayUrl?: never;
  intents?: never;
  heartbeatSequenceField?: never;
  connectTimeoutMs?: never;
  closeTimeoutMs?: never;
  retry?: never;
}

export type TransportOptions = WsTransportOptions | WebhookTransportOptions;

export interface QQApiOptions {
  baseUrl?: string;
  tokenEndpoint?: string;
  sandbox?: boolean;
  requestTimeoutMs?: number;
  maxUploadBytes?: number;
  maxResponseBytes?: number;
}

export interface ExecutionOptions {
  concurrency?: number;
  queueCapacity?: number;
  maxEventBytes?: number;
  queueMaxBytes?: number;
  dedupMaxEntries?: number;
  dedupTtlMs?: number;
  replyScopeMaxEntries?: number;
  replyScopeTtlMs?: number;
  maxContextOperations?: number;
  errorHandlerTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  cooldownMaxEntries?: number;
}

/** Credentials and protocol belong to one account. Business services are application-scoped. */
export interface BotOptions {
  identityDomain?: string;
  appId: string;
  secret: string;
  transport?:
    | WsTransportOptions
    | (Omit<WebhookTransportOptions, 'listen' | 'host' | 'port'> & {
        listen?: never;
        host?: never;
        port?: never;
      });
  api?: QQApiOptions;
  interactions?: { acknowledge?: 'auto' | 'manual' };
}
export interface PostgresDatabaseOptions {
  type?: 'postgres';
  host: string;
  user: string;
  password: string;
  database: string;
  port?: number;
  ssl?: boolean | { ca: string; rejectUnauthorized?: boolean };
  schema?: string;
  max?: number;
  connectionTimeoutMs?: number;
  statementTimeoutMs?: number;
  idleTimeoutMs?: number;
}
export interface SqliteDatabaseOptions {
  type: 'sqlite';
  /** SQLite database file path or ':memory:'. */
  path: string;
  /** Lock wait timeout in milliseconds. Defaults to 5000. */
  busyTimeoutMs?: number;
  /** Enable WAL journal mode for file-backed databases. Defaults to true. */
  wal?: boolean;
  /** Automatically create framework tables on open when absent. Defaults to true. */
  autoMigrate?: boolean;
}
export type DatabaseOptions = PostgresDatabaseOptions | SqliteDatabaseOptions;
export type OutboundPriority = 'high' | 'normal' | 'low';
export type PassiveReuseMode = 'prefer' | 'never' | 'only';

export interface ActiveOutboundOptions {
  /** Max active messages per minute per bot (0 disables active rate limiting). Default: 55. */
  maxPerMinute?: number;
  /** Minimum start-to-start interval in ms between active sends per bot. Default: ceil(60000 / maxPerMinute). */
  minIntervalMs?: number;
  /** Maximum queued active messages per bot. Default: 5000. */
  maxQueuePerBot?: number;
  /** Max automatic retries on QQ rate-limit errors (429 / 40054 / 22009 / 40034100). Default: 1. */
  maxRateLimitRetries?: number;
  /** Base exponential backoff in ms on rate limit (capped at 60000). Default: 5000. */
  rateLimitBackoffMs?: number;
}

export interface PassiveReuseOptions {
  /** Enable automatic passive reply window reuse for active group sends. Default: true. */
  enabled?: boolean;
  /** Maximum age in ms of a cached group msg_id (1000..3590000). Default: 3540000 (59 minutes). */
  ttlMs?: number;
  /** Maximum replies per cached msg_id (1..50). Default: 5. */
  maxRepliesPerMessage?: number;
  /** Maximum cached groups per bot. Default: 50000. */
  maxGroupsPerBot?: number;
  /** Fall back once to active queue if a piggybacked msg_id is rejected. Default: true. */
  fallbackToActive?: boolean;
}

export interface OutboundOptions {
  concurrency?: number;
  queueCapacity?: number;
  queueMaxBytes?: number;
  active?: ActiveOutboundOptions;
  passiveReuse?: PassiveReuseOptions;
}
export interface GroupMembersOptions {
  /** Defaults to true. Set false to disable automatic group member caching. */
  enabled?: boolean;
  /** Active window in milliseconds. Defaults to 30 days (2592000000 ms). */
  ttlMs?: number;
  /** Minimum interval between DB timestamp refreshes for an unchanged member. Defaults to 6 hours. */
  refreshIntervalMs?: number;
  /** Opportunistic cleanup interval for expired rows; 0 disables automatic pruning. Defaults to 6 hours. */
  pruneIntervalMs?: number;
  /** Maximum in-memory write-throttle entries. Defaults to 50000. */
  maxCacheEntries?: number;
}
export interface IdentityOptions {
  enabled?: boolean;
  domain?: string;
  lookupTimeoutMs?: number;
  maxCacheEntries?: number;
  refreshIntervalMs?: number;
}
export interface UserAddress {
  readonly appId: string;
  readonly scene: 'group' | 'private';
  readonly openid: string;
}
export abstract class IdentityService {
  /** Reset activity write throttling after an externally confirmed gap. Does not create activity. */
  abstract invalidateGroupActivity(target: GroupTarget): void;
  abstract getUser(
    appId: string,
    scene: 'group' | 'private',
    openid: string,
  ): Promise<UserInfo | undefined>;
  abstract getGroup(appId: string, openid: string): Promise<GroupInfo | undefined>;
  abstract getUserAddresses(identityId: number): Promise<readonly UserAddress[]>;
  abstract getGroupAddresses(identityId: number): Promise<readonly GroupTarget[]>;
}
export interface IdentityDiagnostics {
  readonly learned: number;
  readonly cacheHits: number;
  readonly conflicts: number;
  readonly timeouts: number;
  readonly degraded: number;
}
export interface AppOptions {
  identity?: IdentityOptions;
  database: DatabaseOptions;
  bots: readonly BotOptions[];
  commands?: { prefix?: string; invalidInput?: 'report' | 'reply'; ignoreBots?: boolean };
  execution?: ExecutionOptions;
  outbound?: OutboundOptions;
  diagnostics?: DiagnosticsOptions;
  groupMembers?: GroupMembersOptions;
  context?: ContextOptions;
  prompts?: PromptConfig;
  webhook?: { listen?: boolean; host?: string; port?: number };
  providers?: readonly Provider[];
  middlewares?: readonly InjectionToken<ContextMiddleware>[];
  logger?: Logger;
  onError?: ErrorHandler;
  onHandlerError?: HandlerErrorHandler;
}
export interface OnApplicationReady {
  onApplicationReady(signal: AbortSignal): Awaitable<void>;
}
export interface OnApplicationStopping {
  onApplicationStopping(signal: AbortSignal): Awaitable<void>;
}

export type BotStatus =
  'created' | 'starting' | 'running' | 'reconnecting' | 'stopping' | 'stopped' | 'failed';

export interface BotSnapshot {
  status: BotStatus;
  transport: 'ws' | 'webhook';
  prompts: { pending: number };
  queue: {
    pending: number;
    active: number;
    retainedBytes: number;
  };
  events: {
    accepted: number;
    duplicates: number;
    rejected: number;
    failed: number;
    /** GROUP_MEMBER_REMOVE deliveries without a usable group or member ID while tracking members. */
    skippedMemberRemovals: number;
  };
  /** Process-local capacity and cache occupancy; not a QQ platform quota. */
  capacity: {
    concurrency: number;
    queueCapacity: number;
    queueMaxBytes: number;
    dedup: { size: number; limit: number };
    replyScopes: { size: number; limit: number };
  };
  /** Each rejected event increments its first applicable reason exactly once. */
  rejections: {
    invalidEvent: number;
    queueFull: number;
    bytesFull: number;
    acknowledgmentsFull: number;
    replyScopesFull: number;
    dedupFull: number;
  };
  /** Lifetime aggregates in milliseconds. No message or user data is retained. */
  timing: {
    /** One sample per initial scheduling or prompt resumption. */
    queueWait: { count: number; totalMs: number; maxMs: number };
    /** One sample per finished started event; excludes queue and suspended prompt time. */
    processing: { count: number; totalMs: number; maxMs: number };
  };
  lastEventAt?: number;
}

export type ApplicationStatus = Exclude<BotStatus, 'reconnecting'> | 'degraded';
export interface QueueSnapshot {
  readonly active: number;
  readonly pending: number;
  readonly retainedBytes: number;
  readonly concurrency: number;
  readonly queueCapacity: number;
  readonly queueMaxBytes: number;
  readonly accepted: number;
  readonly completed: number;
  readonly failed: number;
  readonly rejected: number;
  readonly rejections: Readonly<{ queueFull: number; bytesFull: number; stopping: number }>;
  readonly queueWait: Readonly<{ count: number; totalMs: number; maxMs: number }>;
}
export interface ActiveBotQueueSnapshot {
  readonly appId: string;
  readonly active: number;
  readonly pending: number;
  readonly pendingByPriority: Readonly<Record<OutboundPriority, number>>;
  readonly waitOnly: number;
  readonly paused: boolean;
  readonly passiveWindows: number;
}
export interface ActiveOutboundSnapshot {
  readonly enabled: boolean;
  readonly maxPerMinute: number;
  readonly minIntervalMs: number;
  readonly maxQueuePerBot: number;
  readonly active: number;
  readonly pending: number;
  readonly retainedBytes: number;
  readonly sentActive: number;
  readonly sentPassiveReused: number;
  readonly passivePromotions: number;
  readonly passiveFallbacks: number;
  readonly rateLimited: number;
  readonly expired: number;
  readonly bots: readonly ActiveBotQueueSnapshot[];
}
export interface ApplicationSnapshot {
  readonly identity?: IdentityDiagnostics;
  readonly status: ApplicationStatus;
  readonly bots: readonly (BotSnapshot & { readonly appId: string })[];
  readonly inbound: {
    readonly active: number;
    readonly pending: number;
    readonly retainedBytes: number;
    readonly concurrency: number;
    readonly queueCapacity: number;
    readonly queueMaxBytes: number;
  };
  readonly outbound: QueueSnapshot;
  readonly activeOutbound: ActiveOutboundSnapshot;
  readonly database: { readonly total: number; readonly idle: number; readonly waiting: number };
}
export interface Application {
  readonly diagnostics: DiagnosticsReader;
  readonly status: ApplicationStatus;
  readonly bots: BotManager;
  start(): Promise<void>;
  close(): Promise<void>;
  get<T>(token: InjectionToken<T>, options?: { module?: Type }): T;
  webhookHandler(): RequestListener;
  snapshot(): ApplicationSnapshot;
}
export interface BotHandle {
  readonly appId: string;
  readonly status: BotStatus;
  readonly client: QQClient;
  start(): Promise<void>;
  stop(): Promise<void>;
  snapshot(): BotSnapshot;
}
export abstract class BotManager {
  abstract get(appId: string): BotHandle;
  abstract list(): readonly BotHandle[];
}
export abstract class Database {
  /** Framework-owned; do not call pool.end(). Borrowed clients must be released. */
  abstract readonly pool: Pool;
  abstract readonly schema: string;
  abstract query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
  abstract transaction<T>(run: (client: PoolClient) => Awaitable<T>): Promise<T>;
}
export abstract class SqliteDatabase {
  /** Framework-owned; do not call raw.close(). */
  abstract readonly raw: DatabaseSync;
  abstract readonly path: string;
  abstract transaction<T>(run: (db: DatabaseSync) => T): T;
}
export type BotTarget = MessageTarget & { readonly appId: string };
export type GroupTarget = Extract<BotTarget, { scene: 'group' }>;
export type SendTarget =
  BotTarget | { readonly scene: 'group'; readonly groupId: string; readonly appId?: never };
export type BroadcastTargetInput = SendTarget | { readonly target: SendTarget };
export type BroadcastMessage<T extends BroadcastTargetInput> =
  MessageInput | ((recipient: T) => MessageInput);
export type BroadcastDelivery = 'passive' | 'active';
export type BroadcastItemResult<T extends BroadcastTargetInput = BroadcastTargetInput> =
  | {
      readonly status: 'sent';
      readonly index: number;
      readonly recipient: T;
      readonly target: SendTarget;
      readonly appId: string;
      readonly delivery: BroadcastDelivery;
      readonly result: SendResult;
    }
  | {
      readonly status: 'failed' | 'expired' | 'cancelled';
      readonly index: number;
      readonly recipient: T;
      readonly target: SendTarget;
      readonly appId?: string;
      readonly error: Error;
    };
export interface BroadcastFailure {
  readonly index: number;
  readonly target: SendTarget;
  readonly appId?: string;
  readonly status: 'failed' | 'expired' | 'cancelled';
  readonly error: Error;
}
export interface BroadcastOptions<T extends BroadcastTargetInput = BroadcastTargetInput> {
  /** After queueing, check each attempt. Return false to cancel, true to keep, or a replacement within the reserved size. */
  readonly beforeSend?: (
    recipient: Readonly<T>,
    delivery: BroadcastDelivery,
    signal: AbortSignal,
    target: Readonly<BotTarget>,
  ) => Awaitable<boolean | MessageInput>;
  readonly priority?: OutboundPriority;
  readonly passive?: PassiveReuseMode;
  readonly ttlMs?: number;
  readonly signal?: AbortSignal;
  readonly onItemResult?: (result: BroadcastItemResult<T>) => Awaitable<void>;
}
export interface BroadcastResult {
  readonly total: number;
  readonly sent: number;
  readonly sentPassive: number;
  readonly sentActive: number;
  readonly failed: number;
  readonly expired: number;
  readonly cancelled: number;
  readonly failures: readonly BroadcastFailure[];
}
export abstract class MessageSender {
  abstract sendMessage(
    target: SendTarget,
    message: MessageInput,
    options?: SendOptions,
  ): Promise<SendResult>;
  abstract broadcast<T extends BroadcastTargetInput>(
    recipients: readonly T[],
    message: BroadcastMessage<T>,
    options?: BroadcastOptions<T>,
  ): Promise<BroadcastResult>;
}
/** Addresses are account-scoped OpenIDs. They do not identify a physical group across bots. */
export abstract class GroupRoutes {
  abstract list(groupId: string): Promise<readonly GroupTarget[]>;
  abstract resolve(groupId: string): Promise<GroupTarget>;
  abstract bind(target: GroupTarget): Promise<void>;
  /** Remove the explicit preference, keeping learned addresses. */
  abstract unbind(groupId: string): Promise<void>;
}
/** Cached record of a group member who sent a message within the active window. */
export interface FrameworkSchemaSnapshot {
  readonly schema: string;
  readonly version: number;
  /** Qualified schema.table names, and table.column names from this schema. */
  readonly tables: readonly string[];
  readonly columns: readonly string[];
}
export interface GroupMember {
  readonly displayName?: string;
  readonly memberNickname?: string;
  readonly nicknameUpdatedAt?: number;
  readonly appId: string;
  readonly groupId: string;
  readonly userId: string;
  readonly username?: string;
  readonly lastActiveAt: number;
}
export interface GroupMemberListOptions {
  limit?: number;
  offset?: number;
}
/** Read-only view of recently active group members scoped to one bot account and group. */
export abstract class GroupMembers {
  abstract list(
    target: GroupTarget,
    options?: GroupMemberListOptions,
  ): Promise<readonly GroupMember[]>;
  abstract get(target: GroupTarget, userId: string): Promise<GroupMember | undefined>;
  abstract count(target: GroupTarget): Promise<number>;
}

export type MessageTarget =
  | {
      readonly scene: 'group';
      readonly groupId: string;
    }
  | {
      readonly scene: 'private';
      readonly userId: string;
    };

export interface QQDispatch<T = unknown> {
  readonly op: 0;
  readonly t: string;
  readonly d: T;
  readonly id?: string;
  readonly s?: number;
}

export interface Attachment {
  readonly url: string;
  readonly filename?: string;
  readonly contentType?: string;
  readonly content?: string;
  readonly size?: number;
  readonly width?: number;
  readonly height?: number;
  readonly voiceWavUrl?: string;
  readonly asrReferText?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export type MessageMentionScope = 'single' | 'all';

export interface MessageMention {
  readonly scope: MessageMentionScope;
  readonly isYou: boolean;
  readonly id?: string;
  readonly username?: string;
  readonly bot?: boolean;
  readonly memberRole?: GroupRole;
}

export interface MessageFace {
  readonly type: number;
  readonly id: string;
  readonly text?: string;
  readonly raw: string;
}

export interface MessageArk {
  readonly name?: string;
  readonly type?: string;
  readonly prompt?: string;
  readonly fields?: Readonly<Record<string, string>>;
}

export interface MessageReference {
  /** Referenced message index from message_scene.ext (ref_msg_idx) or msg_elements[].msg_idx. */
  readonly msgIdx?: string;
  /** Display hint, not the original wire type. Falls back to summaryType for a 103 wrapper. */
  readonly messageType?: number;
  /** First numeric msg_elements[].message_type, including the 103 wrapper. */
  readonly elementType?: number;
  /** First numeric parallel_message.msg_nodes[].message_type. */
  readonly summaryType?: number;
  readonly ark?: MessageArk;
  readonly content: string;
  /** Summary text from parallel_message.msg_nodes when provided by QQ. */
  readonly summary?: string;
  readonly attachments: readonly Attachment[];
  readonly raw?: Readonly<Record<string, unknown>>;
}

export interface QQEventContext<T = unknown> {
  /** Present on normalized messages and buttons. The raw protocol object is unchanged. */
  readonly user?: UserInfo;
  readonly group?: GroupInfo;
  readonly appId: string;
  readonly eventName: string;
  readonly eventId?: string;
  readonly receivedAt: number;
  readonly raw: QQDispatch<T>;
  readonly signal: AbortSignal;
  readonly client: QQClient;
}

export interface MessageContextBase extends QQEventContext {
  readonly user: UserInfo;
  readonly group?: GroupInfo;
  readonly state: ContextReader;
  readonly messageId: string;
  /** Current message_scene.ext msg_idx, scoped to this account and conversation. */
  readonly msgIdx?: string;
  readonly ark?: MessageArk;
  readonly userId: string;
  /** Normalized content omitting QQ inline attachment/face tags and leading self mentions; rawContent and raw.d are unchanged. */
  readonly content: string;
  /** Exact wire content string before mention and rich-tag stripping ('' when absent). */
  readonly rawContent: string;
  readonly messageType?: number;
  readonly timestamp?: number;
  readonly attachments: readonly Attachment[];
  readonly mentions: readonly MessageMention[];
  /** True for GROUP_AT_MESSAGE_CREATE or GROUP_MESSAGE_CREATE with a direct (non-@all) self mention. */
  readonly mentionedBot: boolean;
  readonly faces: readonly MessageFace[];
  readonly reference?: MessageReference;
  reply(message: MessageInput): Promise<SendResult>;
  send(message: MessageInput): Promise<SendResult>;
  /** Ask and await this user's next message. Always await; replies are owned by this workflow. */
  prompt(question: MessageInput, options?: PromptOptions): Promise<PromptResult>;
}

export interface PromptOptions {
  /** Wait duration after QQ accepts the question; defaults to the application setting. */
  timeoutMs?: number;
  /** Exact, case-sensitive matches against trimmed input. [] disables cancellation words. */
  cancelWords?: readonly string[];
}
export interface PromptConfig extends PromptOptions {
  /** Includes questions being sent and continuations awaiting an execution slot. Default 1000. */
  maxPending?: number;
  /** Upper bound for a per-call timeout. Default 300000 ms. */
  maxTimeoutMs?: number;
}
/** Valid until the original command finishes; reply/prompt use this input's message reference. */
export type PromptMessage = MessageContext;
export type PromptResult =
  | { readonly status: 'received'; readonly message: PromptMessage }
  | { readonly status: 'timeout' }
  | { readonly status: 'cancelled' };

export interface GroupMessageContext extends MessageContextBase {
  readonly group: GroupInfo;
  readonly scene: 'group';
  readonly groupId: string;
  readonly memberRole?: GroupRole;
  readonly target: Extract<
    BotTarget,
    {
      scene: 'group';
    }
  >;
}

export interface PrivateMessageContext extends MessageContextBase {
  readonly scene: 'private';
  readonly target: Extract<
    BotTarget,
    {
      scene: 'private';
    }
  >;
}

export type MessageContext = GroupMessageContext | PrivateMessageContext;

export type InteractionAckCode = 0 | 1 | 2 | 3 | 4 | 5;

export interface ButtonContextBase extends QQEventContext {
  readonly user: UserInfo;
  readonly group?: GroupInfo;
  readonly state: ContextReader;
  readonly interactionId: string;
  readonly userId: string;
  readonly buttonId: string;
  readonly data: string;
  readonly timestamp?: number;
  ack(code?: InteractionAckCode): Promise<void>;
  reply(message: MessageInput): Promise<SendResult>;
  send(message: MessageInput): Promise<SendResult>;
}

export interface GroupButtonContext extends ButtonContextBase {
  readonly group: GroupInfo;
  readonly scene: 'group';
  readonly groupId: string;
  readonly target: Extract<
    BotTarget,
    {
      scene: 'group';
    }
  >;
}

export interface PrivateButtonContext extends ButtonContextBase {
  readonly scene: 'private';
  readonly target: Extract<
    BotTarget,
    {
      scene: 'private';
    }
  >;
}

export type ButtonContext = GroupButtonContext | PrivateButtonContext;

export type CommandReturn = MessageInput | void;

export interface TextMessage {
  readonly kind: 'text';
  readonly content: string;
}

export type ImageSource = string | Uint8Array | UploadedImage;

export interface ImageMessage {
  readonly kind: 'image';
  readonly source: ImageSource;
  readonly caption?: string;
}

export interface MarkdownBody {
  readonly content: string;
  readonly templateId?: never;
  readonly params?: never;
}

export interface MarkdownMessage {
  readonly kind: 'markdown';
  readonly body: MarkdownBody;
  readonly keyboard?: Keyboard;
}

export type OutgoingMessage = TextMessage | ImageMessage | MarkdownMessage;

export type MessageInput = string | OutgoingMessage;

export type ButtonPermission =
  | {
      readonly type: 'everyone';
    }
  | {
      /** QQ permission.type=1; only supported for group targets. */
      readonly type: 'managers';
    }
  | {
      readonly type: 'users';
      readonly userIds: readonly string[];
    };

export type ButtonStyle = 'secondary' | 'primary' | 'danger' | 'filled' | 0 | 1 | 2 | 3 | 4;

export interface ButtonOptions {
  readonly id?: string;
  /** Label after clicking; defaults to the original label. An explicit '' is preserved. */
  readonly visitedLabel?: string;
  readonly style?: ButtonStyle;
  readonly permission?: ButtonPermission;
  /** Toast message shown when the client version does not support this button action. */
  readonly unsupportTips?: string;
}

export interface ButtonBase {
  readonly label: string;
}

export type CallbackButtonOptions = Omit<ButtonOptions, 'id'> & {
  readonly id?: never;
  /** Mutual-exclusion group ID for callback buttons within this keyboard. */
  readonly groupId?: string;
};

export interface CommandButtonModal {
  readonly content: string;
  readonly confirmText?: string;
  readonly cancelText?: string;
}

export type CommandButtonAnchor = 1 | 'image-picker';

export interface CommandButtonOptions extends ButtonOptions {
  readonly enter?: boolean;
  readonly reply?: boolean;
  readonly modal?: CommandButtonModal;
  readonly anchor?: CommandButtonAnchor;
}

export type KeyboardButton =
  | (ButtonBase & {
      readonly type: 'link';
      readonly url: string;
      readonly options?: ButtonOptions;
    })
  | (ButtonBase & {
      readonly type: 'command';
      readonly command: string;
      readonly enter: boolean;
      readonly reply?: boolean;
      readonly modal?: CommandButtonModal;
      readonly anchor?: 1;
      readonly options?: ButtonOptions;
    })
  | (ButtonBase & {
      readonly type: 'callback';
      readonly id: string;
      readonly data: string;
      readonly options?: CallbackButtonOptions;
    });

export type KeyboardFontSize = 'small';

export interface KeyboardStyle {
  readonly fontSize?: KeyboardFontSize;
}

export interface KeyboardOptions {
  readonly style?: KeyboardStyle;
}

export interface Keyboard {
  readonly kind: 'inline';
  readonly rows: readonly (readonly KeyboardButton[])[];
  readonly style?: KeyboardStyle;
  readonly id?: never;
}

export interface UploadedImage {
  readonly kind: 'uploaded-image';
  readonly appId: string;
  readonly apiOrigin: string;
  readonly target: MessageTarget;
  readonly fileInfo: string;
  readonly fileUuid?: string;
  readonly expiresAt?: number;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ReplyReference =
  | {
      messageId: string;
      sequence: number;
      eventId?: never;
    }
  | {
      eventId: string;
      messageId?: never;
      sequence?: never;
    };

export interface SendOptions extends RequestOptions {
  reply?: ReplyReference;
  priority?: OutboundPriority;
  passive?: PassiveReuseMode;
  ttlMs?: number;
}

export type SendResult =
  | {
      readonly status: 'sent';
      readonly messageId: string;
      readonly timestamp?: number;
      readonly traceId?: string;
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly status: 'pending-audit';
      readonly auditId: string;
      readonly messageId?: string;
      readonly traceId?: string;
      readonly raw: Readonly<Record<string, unknown>>;
    };

export interface BotUser {
  readonly id: string;
  readonly username?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface ApiRequestOptions extends RequestOptions {
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
}

export interface ApiResponse<T> {
  readonly data: T;
  readonly status: number;
  readonly traceId?: string;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export abstract class QQApi {
  abstract request<T = unknown>(
    method: HttpMethod,
    path: string,
    options?: ApiRequestOptions,
  ): Promise<ApiResponse<T>>;
  abstract getSelf(options?: RequestOptions): Promise<BotUser>;
  abstract getGateway(options?: RequestOptions): Promise<{
    url: string;
  }>;
  abstract sendGroupMessage(
    groupId: string,
    payload: QQMessagePayload,
    options?: RequestOptions,
  ): Promise<SendResult>;
  abstract sendPrivateMessage(
    userId: string,
    payload: QQMessagePayload,
    options?: RequestOptions,
  ): Promise<SendResult>;
  abstract uploadGroupImage(
    groupId: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
  ): Promise<QQFileResult>;
  abstract uploadPrivateImage(
    userId: string,
    payload: QQUploadImagePayload,
    options?: RequestOptions,
  ): Promise<QQFileResult>;
  abstract deleteGroupMessage(
    groupId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void>;
  abstract deletePrivateMessage(
    userId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void>;
  abstract acknowledgeInteraction(
    interactionId: string,
    code?: InteractionAckCode,
    options?: RequestOptions,
  ): Promise<void>;
  /** Fetch group details using this account’s group OpenID. Requires QQ allowlist access. */
  abstract getGroupInfo(groupId: string, options?: RequestOptions): Promise<QQGroupInfo>;
  abstract getGroupBotState(groupId: string, options?: RequestOptions): Promise<QQGroupBotState>;
  abstract getGroupMuteState(groupId: string, options?: RequestOptions): Promise<QQGroupMuteState>;
  abstract setGroupMemberMutes(
    groupId: string,
    payload: QQSetGroupMemberMutesPayload,
    options?: RequestOptions,
  ): Promise<void>;
}

export abstract class QQClient {
  abstract readonly api: QQApi;
  abstract getSelf(options?: RequestOptions): Promise<BotUser>;
  abstract sendMessage(
    target: MessageTarget,
    message: MessageInput,
    options?: SendOptions,
  ): Promise<SendResult>;
  abstract uploadImage(
    target: MessageTarget,
    source: string | Uint8Array,
    options?: RequestOptions,
  ): Promise<UploadedImage>;
  abstract deleteMessage(
    target: MessageTarget,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void>;
  /** Fetch group details using this account’s group OpenID. Requires QQ allowlist access. */
  abstract getGroupInfo(groupId: string, options?: RequestOptions): Promise<GroupBasicInfo>;
  abstract getGroupBotState(groupId: string, options?: RequestOptions): Promise<GroupBotState>;
  abstract getGroupMuteState(groupId: string, options?: RequestOptions): Promise<GroupMuteState>;
  abstract muteGroupMember(
    groupId: string,
    userId: string,
    until: MuteExpiration,
    options?: MuteMemberOptions,
  ): Promise<void>;
  abstract unmuteGroupMember(
    groupId: string,
    userId: string,
    options?: RequestOptions,
  ): Promise<void>;
  abstract setGroupMemberMutes(
    groupId: string,
    changes: readonly GroupMemberMuteChange[],
    options?: RequestOptions,
  ): Promise<void>;
}

export interface QQMarkdownPayload {
  content: string;
  custom_template_id?: never;
  params?: never;
}

export interface QQInlineKeyboardPayload {
  rows: readonly {
    buttons: readonly {
      id?: string;
      group_id?: string;
      render_data: {
        label: string;
        visited_label?: string;
        style?: number;
      };
      action: {
        type: number;
        data: string;
        reply?: boolean;
        enter?: boolean;
        anchor?: number;
        unsupport_tips?: string;
        modal?: {
          content: string;
          confirm_text?: string;
          cancel_text?: string;
        };
        permission: {
          type: number;
          specify_user_ids?: readonly string[];
        };
      };
    }[];
  }[];
  style?: {
    font_size?: KeyboardFontSize;
  };
}

export interface QQKeyboardPayload {
  id?: never;
  content: QQInlineKeyboardPayload;
}

export type QQReplyFields =
  | {
      msg_id: string;
      msg_seq: number;
      event_id?: never;
    }
  | {
      event_id: string;
      msg_id?: never;
      msg_seq?: never;
    }
  | {
      msg_id?: never;
      msg_seq?: never;
      event_id?: never;
    };

export type QQMessagePayload = QQReplyFields &
  (
    | {
        msg_type: 0;
        content: string;
        markdown?: never;
        keyboard?: never;
        media?: never;
      }
    | {
        msg_type: 2;
        content?: never;
        markdown: QQMarkdownPayload;
        keyboard?: QQKeyboardPayload;
        media?: never;
      }
    | {
        msg_type: 7;
        content?: string;
        markdown?: never;
        keyboard?: never;
        media: {
          file_info: string;
        };
      }
  );

export type QQUploadImagePayload = {
  file_type: 1;
  srv_send_msg: false;
} & (
  | {
      url: string;
      file_data?: never;
    }
  | {
      url?: never;
      file_data: string;
    }
);

export interface QQFileResult {
  file_info: string;
  file_uuid?: string;
  ttl?: number;
}

export type QQGlobalMuteMode = 'none' | 'always' | 'schedule';

export interface QQMuteScheduleRule {
  readonly task_id: string;
  readonly start_at: string;
  readonly end_at: string;
  readonly enabled: boolean;
}

export interface QQMuteRecurringRule {
  readonly task_id: string;
  readonly weekdays: readonly number[];
  readonly start_time: string;
  readonly end_time: string;
  readonly enabled: boolean;
}

export interface QQGlobalMuteRule {
  readonly mode: QQGlobalMuteMode;
  readonly schedule_rules: readonly QQMuteScheduleRule[];
  readonly recurring_rules: readonly QQMuteRecurringRule[];
}

export interface QQMemberMuteState {
  readonly member_openid: string;
  readonly mute_expire_at: string;
  readonly username?: string;
  readonly union_openid?: string;
}

export interface QQGroupMuteState {
  readonly global_rule: QQGlobalMuteRule;
  readonly members: readonly QQMemberMuteState[];
}

export type QQMemberMuteOp = 'add' | 'update' | 'del';

export interface QQSetMemberMuteItem {
  readonly op: QQMemberMuteOp;
  readonly member_openid: string;
  readonly mute_expire_at?: string;
}

export interface QQSetGroupMemberMutesPayload {
  readonly members: readonly QQSetMemberMuteItem[];
}

export type MuteExpiration = number | string | Date;

export interface MuteMemberOptions extends RequestOptions {
  op?: 'add' | 'update';
}

export type GroupMemberMuteChange =
  | {
      readonly op?: 'add' | 'update';
      readonly userId: string;
      readonly until: MuteExpiration;
    }
  | {
      readonly op: 'del';
      readonly userId: string;
      readonly until?: never;
    };

export interface MuteScheduleRule {
  readonly taskId: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly startTimestamp: number;
  readonly endTimestamp: number;
  readonly enabled: boolean;
}

export interface MuteRecurringRule {
  readonly taskId: string;
  readonly weekdays: readonly number[];
  readonly startTime: string;
  readonly endTime: string;
  readonly enabled: boolean;
}

export interface GlobalMuteRule {
  readonly mode: QQGlobalMuteMode;
  readonly scheduleRules: readonly MuteScheduleRule[];
  readonly recurringRules: readonly MuteRecurringRule[];
}

export interface MutedGroupMember {
  readonly userId: string;
  readonly expiresAt: number;
  readonly expireAt: string;
  readonly username?: string;
  readonly unionOpenId?: string;
}

export interface GroupMuteState {
  readonly globalRule: GlobalMuteRule;
  readonly members: readonly MutedGroupMember[];
}

export type QQGroupRecvMsgSetting = 'all' | 'only_mention' | 'mention_and_context' | (string & {});

export type QQGroupBotMemberRole = 'member' | 'owner' | 'admin' | (string & {});

export type QQGroupBotPermission =
  'remove_member' | 'recall_others_message' | 'at_all_members' | (string & {});

/** Raw GROUP_JOIN_REQUEST body. */
export interface QQGroupJoinRequestEvent {
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly join_request_id: string;
  readonly member_openid: string;
  readonly username?: string;
  readonly apply_at: string;
  readonly apply_source: string;
  readonly verify_info?: {
    readonly method: string;
    readonly verify_message?: string;
    readonly review_qa_list?: readonly { readonly question: string; readonly answer: string }[];
  };
}

/** Raw GROUP_MEMBER_ADD body. */
export interface QQGroupMemberAddEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly member_openid: string;
  readonly union_openid?: string;
}

/** Raw GROUP_MEMBER_REMOVE body. QQ can send empty group identifiers. */
export type QQGroupMemberRemoveEvent = QQGroupMemberAddEvent;

/** Raw GROUP_ADD_ROBOT body. */
export interface QQGroupAddRobotEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly op_member_openid: string;
}

/** Raw GROUP_DEL_ROBOT body. */
export type QQGroupDelRobotEvent = QQGroupAddRobotEvent;

export interface QQFriendAddEvent {
  readonly timestamp: number;
  readonly openid: string;
  readonly scene: number;
  readonly scene_param?: string;
  readonly short_code?: string;
  readonly author?: { readonly union_openid?: string };
}

/** GROUP_BOT_RECV_SCOPE_CHANGE event body. The timestamp is in Unix seconds. */
export interface QQGroupBotRecvScopeChangeEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly bot_openid: string;
  readonly op_member_openid: string;
  readonly recv_msg_setting: QQGroupRecvMsgSetting;
  readonly previous_recv_msg_setting: QQGroupRecvMsgSetting;
}

/** GROUP_BOT_PROACTIVE_MSG_CHANGE event body. The timestamp is in Unix seconds. */
export interface QQGroupBotProactiveMsgChangeEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly bot_openid: string;
  readonly op_member_openid: string;
  readonly allow_proactive_msg: boolean;
  readonly previous_allow_proactive_msg: boolean;
}

/** GROUP_BOT_PERMISSION_CHANGE carries only changed permissions. Timestamp is in Unix seconds. */
export interface QQGroupBotPermissionChangeEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly bot_openid: string;
  readonly op_member_openid: string;
  readonly changes: readonly {
    readonly permission: QQGroupBotPermission;
    readonly enabled: boolean;
  }[];
}

/** GROUP_MEMBER_ROLE_CHANGE for the bot in a group. Timestamp is in Unix seconds. */
export interface QQGroupMemberRoleChangeEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly member_openid: string;
  readonly op_member_openid: string;
  readonly member_role: QQGroupBotMemberRole;
  readonly previous_member_role: QQGroupBotMemberRole;
  /** Snapshot on promotion to admin. An empty snapshot can indicate a failed lookup. */
  readonly admin_permissions?: readonly {
    readonly permission: QQGroupBotPermission;
    readonly group_authorized: boolean;
  }[];
}

/** Fields returned by GET /v2/groups/{group_openid}/info. */
export interface QQGroupInfo {
  readonly group_openid: string;
  readonly group_name: string;
  readonly group_member_num: number;
  readonly group_finger_memo?: string;
  readonly group_class_text?: string;
  readonly group_tags?: readonly string[];
  readonly union_group_openid?: string;
  readonly owner_openid?: string;
  readonly owner_union_openid?: string;
}

/** Read-only result of QQClient.getGroupInfo. GroupInfo remains the event identity. */
export interface GroupBasicInfo {
  readonly groupOpenId: string;
  readonly groupName: string;
  readonly memberCount: number;
  readonly description?: string;
  readonly category?: string;
  readonly tags?: readonly string[];
  readonly unionGroupOpenId?: string;
  readonly ownerOpenId?: string;
  readonly ownerUnionOpenId?: string;
}

export interface QQGroupBotState {
  readonly member_openid?: string;
  readonly joined_at?: string;
  readonly allow_proactive_msg: boolean;
  readonly recv_msg_setting?: QQGroupRecvMsgSetting;
  readonly member_role?: QQGroupBotMemberRole;
}

export interface GroupBotState {
  readonly memberOpenId?: string;
  readonly joinedAt?: string;
  readonly joinedTimestamp?: number;
  readonly allowProactiveMsg: boolean;
  readonly recvMsgSetting?: QQGroupRecvMsgSetting;
  readonly memberRole?: QQGroupBotMemberRole;
}

export interface Logger {
  debug(message: string, fields?: Readonly<Record<string, unknown>>): void;
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
}

export type ErrorPhase =
  | 'database'
  | 'routing'
  | 'middleware'
  | 'context'
  | 'prompt'
  | 'guard'
  | 'cooldown'
  | 'bootstrap'
  | 'transport'
  | 'protocol'
  | 'queue'
  | 'observer'
  | 'command'
  | 'attachment'
  | 'button'
  | 'interaction-ack'
  | 'send'
  | 'shutdown';

export interface ErrorContext {
  readonly phase: ErrorPhase;
  readonly appId?: string;
  readonly sourceAppId?: string;
  readonly eventName?: string;
  readonly eventId?: string;
  readonly messageId?: string;
  readonly controller?: string;
  readonly method?: string;
}

export type ErrorHandler = (error: Error, context: ErrorContext) => Awaitable<void>;

export interface HandlerErrorContext {
  readonly phase: ErrorPhase;
  readonly appId: string;
  readonly scene: 'group' | 'private';
  readonly userId: string;
  readonly groupId?: string;
  readonly controller: string;
  readonly method: string;
  readonly route: string;
  readonly replied: boolean;
}

export type HandlerErrorResult =
  MessageInput | { readonly reply?: MessageInput; readonly report?: boolean } | void;

export type HandlerErrorHandler = (
  error: Error,
  context: HandlerErrorContext,
) => Awaitable<HandlerErrorResult>;

export type FrameworkErrorCode =
  | 'DATABASE'
  | 'DATABASE_SCHEMA'
  | 'ROUTE_NOT_FOUND'
  | 'ROUTE_AMBIGUOUS'
  | 'BOT_UNAVAILABLE'
  | 'CONTEXT_TIMEOUT'
  | 'CONFIG'
  | 'DEPENDENCY'
  | 'ROUTE_CONFLICT'
  | 'PARAMETER_PARSE'
  | 'HANDLER_CONTRACT'
  | 'PROTOCOL'
  | 'TRANSPORT'
  | 'QQ_API'
  | 'QUEUE_FULL'
  | 'BROADCAST_EXPIRED'
  | 'INVALID_STATE'
  | 'RESOURCE_LIMIT'
  | 'SHUTDOWN_TIMEOUT'
  | 'CLEANUP_FAILED';

export declare function createContextKey<T>(name: string): ContextKey<T>;

export declare function UseMiddleware(
  ...middlewares: readonly InjectionToken<ContextMiddleware>[]
): ClassDecorator & MethodDecorator;

export declare function ContextValue<T>(key: ContextKey<T>): ParameterDecorator;

export declare function Module(metadata: ModuleMetadata): ClassDecorator;

export declare function Injectable(): ClassDecorator;

export declare function Inject(token: InjectionToken): ParameterDecorator;

export declare function Controller(): ClassDecorator;

export declare function UseGuards(
  ...guards: readonly InjectionToken<CanActivate>[]
): ClassDecorator & MethodDecorator;

export declare function Cooldown(options: CooldownOptions): MethodDecorator;

export declare function GroupOnly(options?: AccessOptions): ClassDecorator & MethodDecorator;

export declare function PrivateOnly(options?: AccessOptions): ClassDecorator & MethodDecorator;

export declare function UsersOnly(
  userIds: readonly string[],
  options?: UsersOnlyOptions,
): ClassDecorator & MethodDecorator;

export declare function GroupRoles(
  ...roles: readonly GroupRole[]
): ClassDecorator & MethodDecorator;

export declare function GroupManagersOnly(
  options?: AccessOptions,
): ClassDecorator & MethodDecorator;

export declare function Command(
  name: string | readonly string[],
  options?: CommandOptions,
): MethodDecorator;

export declare function On(eventName: string): MethodDecorator;

export declare function OnButton(matcher: string | RegExp | readonly string[]): MethodDecorator;

export declare function OnAttachment(options?: OnAttachmentOptions): MethodDecorator;

export declare function Ctx(): ParameterDecorator;

export declare function User(): ParameterDecorator;

export declare function UserId(): ParameterDecorator;

export declare function Group(): ParameterDecorator;

export declare function GroupId(): ParameterDecorator;

export declare function Role(): ParameterDecorator;

export declare function Route(): ParameterDecorator;

export declare function selectAttachments(
  attachments: readonly Attachment[],
  options?: AttachmentSelectionOptions,
): AttachmentSelectionResult;

export declare function Arg(index: number, options?: ArgumentOptions): ParameterDecorator;

export declare function Args(): ParameterDecorator;

export declare function Option(name: string, options?: OptionOptions): ParameterDecorator;

export declare function Slot(name: string, options: SlotOptions): ParameterDecorator;

export declare function Rest(options?: RestOptions): ParameterDecorator;

export declare function Attachments(options?: AttachmentOptions): ParameterDecorator;

export declare function Images(options?: AttachmentOptions): ParameterDecorator;

export declare class HelpModule {}

export declare function text(content: string): TextMessage;

export declare function image(source: ImageSource, options?: { caption?: string }): ImageMessage;

export declare function markdown(
  content: string,
  options?: { keyboard?: Keyboard },
): MarkdownMessage;

/** A flat list defaults to one button per row. The last specified width repeats. */
export declare function keyboard(
  buttons: readonly KeyboardButton[],
  perRow?: number | readonly number[],
  options?: KeyboardOptions,
): Keyboard;
export declare function keyboard(
  buttons: readonly KeyboardButton[],
  options?: KeyboardOptions,
): Keyboard;
export declare function keyboard(rows: Keyboard['rows'], options?: KeyboardOptions): Keyboard;

export declare const button: {
  link(label: string, url: string, options?: ButtonOptions): KeyboardButton;
  command(label: string, command: string, options?: CommandButtonOptions): KeyboardButton;
  callback(
    id: string,
    label: string,
    data?: string,
    options?: CallbackButtonOptions,
  ): KeyboardButton;
};

export declare const LOGGER: unique symbol;

export declare class FrameworkError extends Error {
  readonly code: FrameworkErrorCode;
  constructor(code: FrameworkErrorCode, message: string, options?: ErrorOptions);
}

export declare class QQApiError extends FrameworkError {
  readonly name: 'QQApiError';
  readonly httpStatus?: number;
  readonly qqCode?: number | string;
  readonly traceId?: string;
  readonly method: HttpMethod;
  readonly path: string;
  constructor(
    message: string,
    details: {
      method: HttpMethod;
      path: string;
      httpStatus?: number;
      qqCode?: number | string;
      traceId?: string;
      cause?: unknown;
    },
  );
}
export declare const AppFactory: { create(root: Type, options: AppOptions): Promise<Application> };
export declare function migrateDatabase(options: DatabaseOptions): Promise<void>;

/** Stable framework boundaries. Durations are wall time, not CPU time. */
export type DiagnosticsStage =
  | 'webhook.request'
  | 'webhook.body'
  | 'webhook.parse'
  | 'webhook.verify'
  | 'webhook.verify.wait'
  | 'ws.parse'
  | 'event.admission'
  | 'event.normalize'
  | 'event.queue'
  | 'event.run'
  | 'event.total'
  | 'event.drain'
  | 'handler.total'
  | 'handler.middleware'
  | 'handler.guard'
  | 'handler.bind'
  | 'handler.context'
  | 'handler.cooldown'
  | 'handler.invoke'
  | 'handler.observer'
  | 'context.load'
  | 'context.lookup'
  | 'reply.wait'
  | 'message.prepare'
  | 'outbound.queue'
  | 'outbound.run'
  | 'control.queue'
  | 'control.run'
  | 'qq.token.wait'
  | 'qq.token.refresh'
  | 'qq.http'
  | 'qq.http.headers'
  | 'qq.http.body'
  | 'route.learn'
  | 'route.lookup'
  | 'prompt.wait'
  | 'cache.prune';

export type DiagnosticsOutcome =
  | 'success'
  | 'error'
  | 'timeout'
  | 'cancelled'
  | 'rejected'
  | 'ignored'
  | 'duplicate'
  | 'cache-hit';

export type DiagnosticsOperation =
  'message' | 'upload' | 'interaction' | 'token' | 'gateway' | 'other';

export interface DiagnosticsOptions {
  /** Defaults to false. Existing application snapshots remain available when disabled. */
  enabled?: boolean;
  /** Probability of sampling an entire incoming event or background operation; default 0. */
  traceSampleRate?: number;
  /** Maximum distinct stage/account/handler/component combinations; default 2048. */
  maxSeries?: number;
  /** Maximum simultaneously tracked stage intervals; default 4096. */
  maxActiveSpans?: number;
  /** Maximum buffered plus currently exported sampled spans; default 2048. */
  maxPendingSpans?: number;
  /** Optional asynchronous batch consumer. Failures disable automatic export and are counted. */
  onSpans?: (spans: readonly DiagnosticsSpan[], signal: AbortSignal) => Awaitable<void>;
  /** Batch export interval; default 1000 ms. No periodic work without onSpans. */
  exportIntervalMs?: number;
  /** Maximum wait for a batch consumer; default 1000 ms. */
  exportTimeoutMs?: number;
}

export interface DiagnosticsMetric {
  readonly stage: DiagnosticsStage;
  readonly appId?: string;
  /** Registered controller/method, never command input or a user identifier. */
  readonly handler?: string;
  /** Zero-based middleware/guard position in this handler's resolved declaration order. */
  readonly component?: number;
  /** Fixed QQ API family; URLs and identifiers are never retained. */
  readonly operation?: DiagnosticsOperation;
  readonly count: number;
  readonly totalMs: number;
  readonly maxMs: number;
  readonly active: number;
  readonly oldestActiveMs: number;
  readonly outcomes: Readonly<Record<DiagnosticsOutcome, number>>;
  /** Noncumulative bins. Last bin is overflow beyond the snapshot's finite upper bounds. */
  readonly buckets: readonly number[];
  /** Approximate upper bounds; null for no samples or a quantile in the overflow bin. */
  readonly p50UpperMs: number | null;
  readonly p95UpperMs: number | null;
  readonly p99UpperMs: number | null;
}

export interface DiagnosticsSpan {
  /** Opaque local correlation identifiers, unrelated to QQ event/user/group identifiers. */
  readonly traceId: string;
  readonly spanId: number;
  readonly parentSpanId?: number;
  readonly stage: DiagnosticsStage;
  readonly appId?: string;
  readonly handler?: string;
  readonly component?: number;
  readonly operation?: DiagnosticsOperation;
  readonly startedMs: number;
  readonly durationMs: number;
  readonly outcome: DiagnosticsOutcome;
}

export interface DiagnosticsSnapshot {
  readonly enabled: boolean;
  readonly closed: boolean;
  readonly elapsedMs: number;
  readonly bucketUpperBoundsMs: readonly number[];
  readonly metrics: readonly DiagnosticsMetric[];
  readonly activeSpans: number;
  readonly bufferedSpans: number;
  readonly exportingSpans: number;
  readonly droppedMeasurements: number;
  readonly droppedSpans: number;
  readonly exportFailures: number;
  readonly exportDisabled: boolean;
}

export interface DiagnosticsReader {
  /** Cumulative metrics since application construction; does not reset counters. */
  snapshot(): DiagnosticsSnapshot;
  /** Consume queued sampled records. Records already in an export batch are excluded. */
  takeSpans(): readonly DiagnosticsSpan[];
}

export declare function inspectFrameworkSchema(
  snapshot: FrameworkSchemaSnapshot,
): 'empty' | 'pending' | 'ready' | 'blocked';
export declare function postgresGroupMemberProfiles(schema: string): string;
export declare function memberDisplayName(
  user: Pick<UserInfo, 'displayName' | 'memberNickname' | 'username'>,
): string | undefined;
