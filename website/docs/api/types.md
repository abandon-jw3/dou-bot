# 类型与接口

查询各个 API 的参数、返回值与类型。

- 业务 API 从 `dou-bot` 导入。
- 离线测试从 `dou-bot/testing` 导入。
- 用法见 [装饰器参考](./decorators.md) 和 [完整示例](../examples/hello.md)。

## dou-bot

业务开发使用的装饰器、应用、消息工具与类型。

### AbstractType {#root-AbstractType}

```ts
export type AbstractType<T = object> = abstract new (...args: any[]) => T;
```

### AccessOptions {#root-AccessOptions}

```ts
export interface AccessOptions {
  /** Omit for the default denial hint; false denies silently. */
  message?: string | false;
}
```

### ActiveBotQueueSnapshot {#root-ActiveBotQueueSnapshot}

```ts
export interface ActiveBotQueueSnapshot {
  readonly appId: string;
  readonly active: number;
  readonly pending: number;
  readonly pendingByPriority: Readonly<Record<OutboundPriority, number>>;
  readonly waitOnly: number;
  readonly paused: boolean;
  readonly passiveWindows: number;
}
```

### ActiveOutboundOptions {#root-ActiveOutboundOptions}

```ts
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
```

### ActiveOutboundSnapshot {#root-ActiveOutboundSnapshot}

```ts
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
```

### ApiRequestOptions {#root-ApiRequestOptions}

```ts
export interface ApiRequestOptions extends RequestOptions {
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
}
```

### ApiResponse {#root-ApiResponse}

```ts
export interface ApiResponse<T> {
  readonly data: T;
  readonly status: number;
  readonly traceId?: string;
}
```

### AppFactory {#root-AppFactory}

```ts
export declare const AppFactory: {
  create: (root: Type, options: AppOptions) => Promise<Application>;
};
```

### Application {#root-Application}

```ts
export interface Application {
  readonly diagnostics: DiagnosticsReader;
  readonly status: ApplicationStatus;
  readonly bots: BotManager;
  start(): Promise<void>;
  close(): Promise<void>;
  get<T>(
    token: InjectionToken<T>,
    options?: {
      module?: Type;
    },
  ): T;
  webhookHandler(): RequestListener;
  snapshot(): ApplicationSnapshot;
}
```

### ApplicationSnapshot {#root-ApplicationSnapshot}

```ts
export interface ApplicationSnapshot {
  /** Only present if the application has registered background tasks. */
  readonly backgroundTasks?: BackgroundTasksSnapshot;
  readonly identity?: IdentityDiagnostics;
  readonly status: ApplicationStatus;
  readonly bots: readonly (BotSnapshot & {
    readonly appId: string;
  })[];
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
  readonly database: {
    readonly total: number;
    readonly idle: number;
    readonly waiting: number;
  };
}
```

### ApplicationStatus {#root-ApplicationStatus}

```ts
export type ApplicationStatus = Exclude<BotStatus, 'reconnecting'> | 'degraded';
```

### AppOptions {#root-AppOptions}

```ts
export interface AppOptions {
  identity?: IdentityOptions;
  database: DatabaseOptions;
  bots: readonly BotOptions[];
  commands?: {
    prefix?: string;
    invalidInput?: 'report' | 'reply';
    ignoreBots?: boolean;
  };
  execution?: ExecutionOptions;
  outbound?: OutboundOptions;
  diagnostics?: DiagnosticsOptions;
  groupMembers?: GroupMembersOptions;
  context?: ContextOptions;
  prompts?: PromptConfig;
  webhook?: {
    listen?: boolean;
    host?: string;
    port?: number;
  };
  providers?: readonly Provider[];
  middlewares?: readonly InjectionToken<ContextMiddleware>[];
  logger?: Logger;
  onError?: ErrorHandler;
  onHandlerError?: HandlerErrorHandler;
}
```

### Arg {#root-Arg}

```ts
export declare const Arg: (index: number, options?: ArgumentOptions) => ParameterDecorator;
```

### Args {#root-Args}

```ts
export declare const Args: () => ParameterDecorator;
```

### ArgumentOptions {#root-ArgumentOptions}

```ts
export type ArgumentOptions = ParameterDescription &
  (
    | {
        type?: 'string';
        default?: string;
        choices?: readonly string[];
        min?: never;
        max?: never;
      }
    | {
        type: 'integer' | 'number';
        default?: number;
        choices?: readonly number[];
        min?: number;
        max?: number;
      }
    | {
        type: 'boolean';
        default?: boolean;
        choices?: never;
        min?: never;
        max?: never;
      }
  );
```

### Attachment {#root-Attachment}

```ts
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
```

### AttachmentKind {#root-AttachmentKind}

```ts
export type AttachmentKind = 'all' | 'image' | 'video' | 'audio' | 'file';
```

### AttachmentOptions {#root-AttachmentOptions}

```ts
export interface AttachmentOptions {
  name?: string;
  description?: string;
  minCount?: number;
  maxCount?: number;
}
```

### Attachments {#root-Attachments}

```ts
export declare const Attachments: (options?: AttachmentOptions) => ParameterDecorator;
```

### AttachmentSelectionOptions {#root-AttachmentSelectionOptions}

```ts
export interface AttachmentSelectionOptions {
  kind?: AttachmentKind;
  minCount?: number;
  maxCount?: number;
}
```

### AttachmentSelectionResult {#root-AttachmentSelectionResult}

```ts
export type AttachmentSelectionResult =
  | {
      readonly status: 'valid';
      readonly attachments: readonly Attachment[];
    }
  | {
      readonly status: 'invalid';
      readonly reason: 'too-few' | 'too-many';
      readonly count: number;
      readonly limit: number;
    };
```

### atUserTag {#root-atUserTag}

```ts
export declare function atUserTag(userId: string): string;
```

### Awaitable {#root-Awaitable}

```ts
export type Awaitable<T> = T | Promise<T>;
```

### BackgroundSchedule {#root-BackgroundSchedule}

```ts
export type BackgroundSchedule =
  | {
      readonly delayMs: number;
    }
  | {
      readonly intervalMs: number;
      readonly initialDelayMs?: number;
      /** 'delay' waits after completion. 'rate' skips missed slots on the original grid. */
      readonly cadence?: 'delay' | 'rate';
    }
  | {
      /** Next absolute Unix millisecond strictly after this bound. Return undefined to finish. */
      readonly nextAt: (after: number) => number | undefined;
    };
```

### BackgroundTask {#root-BackgroundTask}

```ts
export interface BackgroundTask {
  /** Stop future runs, signal cancellation, then wait for any current operation to settle. */
  stop(): Promise<void>;
  snapshot(): BackgroundTaskSnapshot;
}
```

### BackgroundTaskContext {#root-BackgroundTaskContext}

```ts
export interface BackgroundTaskContext {
  readonly signal: AbortSignal;
  /** Original slot, preserved across retries. */
  readonly scheduledAt: number;
  /** First attempt is 1. */
  readonly attempt: number;
}
```

### BackgroundTaskOptions {#root-BackgroundTaskOptions}

```ts
export interface BackgroundTaskOptions {
  readonly schedule: BackgroundSchedule;
  readonly run: (context: BackgroundTaskContext) => Awaitable<unknown>;
  /** Explicitly opt in only when the operation can safely be repeated. */
  readonly retry?: {
    readonly delaysMs: readonly number[];
    readonly shouldRetry: (error: unknown, context: BackgroundTaskContext) => boolean;
  };
}
```

### BackgroundTasks {#root-BackgroundTasks}

```ts
export declare abstract class BackgroundTasks {
  abstract schedule(name: string, options: BackgroundTaskOptions): BackgroundTask;
  abstract snapshot(): BackgroundTasksSnapshot;
}
```

### BackgroundTaskSnapshot {#root-BackgroundTaskSnapshot}

```ts
export interface BackgroundTaskSnapshot {
  readonly name: string;
  readonly state:
    | 'pending'
    | 'scheduled'
    | 'running'
    | 'retrying'
    | 'draining'
    | 'stopped'
    | 'completed'
    | 'failed';
  readonly runs: number;
  readonly failures: number;
  readonly retries: number;
  readonly lastStartedAt?: number;
  readonly lastFinishedAt?: number;
  readonly lastDurationMs?: number;
  readonly lastOutcome?: 'success' | 'error' | 'cancelled';
  readonly runningMs?: number;
  readonly nextRunAt?: number;
}
```

### BackgroundTasksSnapshot {#root-BackgroundTasksSnapshot}

```ts
export interface BackgroundTasksSnapshot {
  readonly running: number;
  readonly draining: number;
  readonly tasks: readonly BackgroundTaskSnapshot[];
}
```

### bindOnInit {#root-bindOnInit}

```ts
export declare function bindOnInit<T>(
  prototype: object,
  token: InjectionToken<T>,
  attach: (service: T, instance: object) => () => Awaitable<void>,
): void;
```

### BotHandle {#root-BotHandle}

```ts
export interface BotHandle {
  readonly appId: string;
  readonly status: BotStatus;
  readonly client: QQClient;
  start(): Promise<void>;
  stop(): Promise<void>;
  snapshot(): BotSnapshot;
}
```

### BotManager {#root-BotManager}

```ts
export declare abstract class BotManager {
  abstract get(appId: string): BotHandle;
  abstract list(): readonly BotHandle[];
}
```

### BotOptions {#root-BotOptions}

```ts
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
  interactions?: {
    acknowledge?: 'auto' | 'manual';
  };
}
```

### BotSnapshot {#root-BotSnapshot}

```ts
export interface BotSnapshot {
  status: BotStatus;
  transport: 'ws' | 'webhook';
  prompts: {
    pending: number;
  };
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
    dedup: {
      size: number;
      limit: number;
    };
    replyScopes: {
      size: number;
      limit: number;
    };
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
    queueWait: {
      count: number;
      totalMs: number;
      maxMs: number;
    };
    /** One sample per finished started event; excludes queue and suspended prompt time. */
    processing: {
      count: number;
      totalMs: number;
      maxMs: number;
    };
  };
  lastEventAt?: number;
}
```

### BotStatus {#root-BotStatus}

```ts
export type BotStatus =
  'created' | 'starting' | 'running' | 'reconnecting' | 'stopping' | 'stopped' | 'failed';
```

### BotTarget {#root-BotTarget}

```ts
export type BotTarget = MessageTarget & {
  readonly appId: string;
};
```

### BotUser {#root-BotUser}

```ts
export interface BotUser {
  readonly id: string;
  readonly username?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}
```

### BroadcastDelivery {#root-BroadcastDelivery}

```ts
export type BroadcastDelivery = 'passive' | 'active';
```

### BroadcastFailure {#root-BroadcastFailure}

```ts
export interface BroadcastFailure {
  readonly index: number;
  readonly target: SendTarget;
  readonly appId?: string;
  readonly status: 'failed' | 'expired' | 'cancelled';
  readonly error: Error;
}
```

### BroadcastItemResult {#root-BroadcastItemResult}

```ts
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
```

### BroadcastMessage {#root-BroadcastMessage}

```ts
export type BroadcastMessage<T extends BroadcastTargetInput> =
  MessageInput | ((recipient: T) => MessageInput);
```

### BroadcastOptions {#root-BroadcastOptions}

```ts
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
```

### BroadcastResult {#root-BroadcastResult}

```ts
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
```

### BroadcastTargetInput {#root-BroadcastTargetInput}

```ts
export type BroadcastTargetInput =
  | SendTarget
  | {
      readonly target: SendTarget;
    };
```

### button {#root-button}

```ts
export declare const button: {
  link: (label: string, url: string, options?: ButtonOptions) => KeyboardButton;
  command: (label: string, command: string, options?: CommandButtonOptions) => KeyboardButton;
  callback: (
    id: string,
    label: string,
    data?: string,
    options?: CallbackButtonOptions,
  ) => KeyboardButton;
};
```

### ButtonBase {#root-ButtonBase}

```ts
export interface ButtonBase {
  readonly label: string;
}
```

### ButtonContext {#root-ButtonContext}

```ts
export type ButtonContext = GroupButtonContext | PrivateButtonContext;
```

### ButtonContextBase {#root-ButtonContextBase}

```ts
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
```

### ButtonOptions {#root-ButtonOptions}

```ts
export interface ButtonOptions {
  readonly id?: string;
  /** Label after clicking; defaults to the original label. An explicit '' is preserved. */
  readonly visitedLabel?: string;
  readonly style?: ButtonStyle;
  readonly permission?: ButtonPermission;
  /** Toast message shown when the client version does not support this button action. */
  readonly unsupportTips?: string;
}
```

### ButtonPermission {#root-ButtonPermission}

```ts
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
```

### ButtonStyle {#root-ButtonStyle}

```ts
export type ButtonStyle = 'secondary' | 'primary' | 'danger' | 'filled' | 0 | 1 | 2 | 3 | 4;
```

### CallbackButtonOptions {#root-CallbackButtonOptions}

```ts
export type CallbackButtonOptions = Omit<ButtonOptions, 'id'> & {
  readonly id?: never;
  /** Mutual-exclusion group ID for callback buttons within this keyboard. */
  readonly groupId?: string;
};
```

### CanActivate {#root-CanActivate}

```ts
export interface CanActivate {
  canActivate(context: GuardContext): Awaitable<GuardResult>;
}
```

### classifyQQError {#root-classifyQQError}

```ts
export declare function classifyQQError(
  error: unknown,
  delivery?: BroadcastDelivery,
): QQErrorClassification;
```

### classifyQQResponse {#root-classifyQQResponse}

```ts
export declare function classifyQQResponse(
  operation: QQOperation,
  status: number,
  body: unknown,
): QQErrorClassification | undefined;
```

### ClassProvider {#root-ClassProvider}

```ts
export interface ClassProvider<T = unknown> {
  provide: InjectionToken<T>;
  useClass: Type<T>;
}
```

### Command {#root-Command}

```ts
export declare function Command(
  name: string | readonly string[],
  options?: CommandOptions,
): MethodDecorator;
```

### CommandButtonAnchor {#root-CommandButtonAnchor}

```ts
export type CommandButtonAnchor = 1 | 'image-picker';
```

### CommandButtonModal {#root-CommandButtonModal}

```ts
export interface CommandButtonModal {
  readonly content: string;
  /** Confirmation button label (up to 4 characters on mobile QQ). */
  readonly confirmText?: string;
  /** Cancel button label (up to 4 characters on mobile QQ). */
  readonly cancelText?: string;
}
```

### CommandButtonOptions {#root-CommandButtonOptions}

```ts
export interface CommandButtonOptions extends ButtonOptions {
  readonly enter?: boolean;
  readonly reply?: boolean;
  readonly modal?: CommandButtonModal;
  readonly anchor?: CommandButtonAnchor;
}
```

### commandInputTag {#root-commandInputTag}

```ts
export declare function commandInputTag(text: string, show: string): string;
```

### CommandOptionInput {#root-CommandOptionInput}

```ts
export interface CommandOptionInput {
  /** Long option name, without the leading "--". Omit the value for a flag. */
  readonly option: string;
  readonly value?: string | number | boolean;
}
```

### CommandOptions {#root-CommandOptions}

```ts
export interface CommandOptions {
  aliases?: readonly string[];
  description?: string;
}
```

### CommandReturn {#root-CommandReturn}

```ts
export type CommandReturn = MessageInput | void;
```

### commandText {#root-commandText}

```ts
export declare function commandText(
  name: string,
  ...args: readonly (string | number | null | undefined | CommandOptionInput)[]
): string;
```

### ConfirmedGroupIdentity {#root-ConfirmedGroupIdentity}

```ts
export interface ConfirmedGroupIdentity {
  readonly identityId: number;
  readonly unionOpenId: string;
  readonly changedAt: number | null;
}
```

### confirmPostgresGroup {#root-confirmPostgresGroup}

```ts
export declare function confirmPostgresGroup(
  client: ClientBase,
  options: PostgresIdentityOptions,
  proof: VerifiedGroupIdentity,
): Promise<ConfirmedGroupIdentity>;
```

### ContextKey {#root-ContextKey}

```ts
export interface ContextKey<T> {
  readonly __contextKey: never;
  readonly __contextType: (value: T) => T;
}
```

### ContextMiddleware {#root-ContextMiddleware}

```ts
export interface ContextMiddleware {
  prepare(ctx: MiddlewareContext): Awaitable<void>;
}
```

### ContextOptions {#root-ContextOptions}

```ts
export interface ContextOptions {
  /** Timeout for each prepare invocation. Default 10000 ms. */
  prepareTimeoutMs?: number;
  /** Timeout starting at the first read of each lazy value. Default 10000 ms. */
  loadTimeoutMs?: number;
  /** Maximum registered keys per handler invocation. Default 64. */
  maxEntries?: number;
}
```

### ContextReader {#root-ContextReader}

```ts
export interface ContextReader {
  get<T>(key: ContextKey<T>): Promise<T>;
}
```

### ContextValue {#root-ContextValue}

```ts
export declare function ContextValue<T>(key: ContextKey<T>): ParameterDecorator;
```

### ContextWriter {#root-ContextWriter}

```ts
export interface ContextWriter extends ContextReader {
  set<T>(key: ContextKey<T>, value: T): void;
  provide<T>(key: ContextKey<T>, loader: (signal: AbortSignal) => Awaitable<T>): void;
}
```

### Controller {#root-Controller}

```ts
export declare function Controller(): ClassDecorator;
```

### Cooldown {#root-Cooldown}

```ts
export declare function Cooldown(options: CooldownOptions): MethodDecorator;
```

### CooldownOptions {#root-CooldownOptions}

```ts
export interface CooldownOptions {
  /** Per route: user within a session, whole session, or all callers of the command/button. */
  scope: 'user' | 'session' | 'command';
  durationMs: number;
  /** Omit for a remaining-time hint; false suppresses the hint. */
  message?: string | false;
}
```

### createContextKey {#root-createContextKey}

```ts
export declare function createContextKey<T>(name: string): ContextKey<T>;
```

### createReadonlyQQClient {#root-createReadonlyQQClient}

```ts
export declare function createReadonlyQQClient(options: ReadonlyQQClientOptions): ReadonlyQQClient;
```

### createReadonlyQQClients {#root-createReadonlyQQClients}

```ts
export declare function createReadonlyQQClients(
  bots: readonly ReadonlyQQClientOptions[],
): ReadonlyQQClients;
```

### Ctx {#root-Ctx}

```ts
export declare const Ctx: () => ParameterDecorator;
```

### Database {#root-Database}

```ts
export declare abstract class Database {
  /** Framework-owned; do not call pool.end(). Borrowed clients must be released. */
  abstract readonly pool: Pool;
  abstract readonly schema: string;
  abstract query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
  abstract transaction<T>(run: (client: PoolClient) => Awaitable<T>): Promise<T>;
}
```

### DatabaseOptions {#root-DatabaseOptions}

```ts
export type DatabaseOptions = PostgresDatabaseOptions | SqliteDatabaseOptions;
```

### DiagnosticsMetric {#root-DiagnosticsMetric}

```ts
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
```

### DiagnosticsOperation {#root-DiagnosticsOperation}

```ts
export type DiagnosticsOperation =
  'message' | 'upload' | 'interaction' | 'token' | 'gateway' | 'other';
```

### DiagnosticsOptions {#root-DiagnosticsOptions}

```ts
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
```

### DiagnosticsOutcome {#root-DiagnosticsOutcome}

```ts
export type DiagnosticsOutcome =
  | 'success'
  | 'error'
  | 'timeout'
  | 'cancelled'
  | 'rejected'
  | 'ignored'
  | 'duplicate'
  | 'cache-hit';
```

### DiagnosticsReader {#root-DiagnosticsReader}

```ts
export interface DiagnosticsReader {
  /** Cumulative metrics since application construction; does not reset counters. */
  snapshot(): DiagnosticsSnapshot;
  /** Consume queued sampled records. Records already in an export batch are excluded. */
  takeSpans(): readonly DiagnosticsSpan[];
}
```

### DiagnosticsSnapshot {#root-DiagnosticsSnapshot}

```ts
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
```

### DiagnosticsSpan {#root-DiagnosticsSpan}

```ts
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
```

### DiagnosticsStage {#root-DiagnosticsStage}

```ts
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
  | 'background.run'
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
```

### encodeCommandArgument {#root-encodeCommandArgument}

```ts
export declare function encodeCommandArgument(value: string | number): string;
```

### ErrorContext {#root-ErrorContext}

```ts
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
```

### ErrorHandler {#root-ErrorHandler}

```ts
export type ErrorHandler = (error: Error, context: ErrorContext) => Awaitable<void>;
```

### ErrorPhase {#root-ErrorPhase}

```ts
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
```

### ExecutionOptions {#root-ExecutionOptions}

```ts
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
```

### FactoryProvider {#root-FactoryProvider}

```ts
export interface FactoryProvider<T = unknown> {
  provide: InjectionToken<T>;
  inject?: readonly InjectionToken[];
  useFactory: (...dependencies: any[]) => Awaitable<T>;
}
```

### FrameworkError {#root-FrameworkError}

```ts
export declare class FrameworkError extends Error {
  readonly code: FrameworkErrorCode;
  readonly name: string;
  constructor(code: FrameworkErrorCode, message: string, options?: ErrorOptions);
}
```

### FrameworkErrorCode {#root-FrameworkErrorCode}

```ts
export type FrameworkErrorCode =
  | 'IDENTITY'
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
```

### FrameworkSchemaSnapshot {#root-FrameworkSchemaSnapshot}

```ts
export interface FrameworkSchemaSnapshot {
  readonly schema: string;
  readonly version: number;
  /** Qualified schema.table names, and table.column names from this schema. */
  readonly tables: readonly string[];
  readonly columns: readonly string[];
}
```

### getEventInfo {#root-getEventInfo}

```ts
export declare function getEventInfo(
  ctx: Pick<QQEventContext, 'event' | 'raw' | 'receivedAt'>,
): QQEventInfo;
```

### GlobalMuteRule {#root-GlobalMuteRule}

```ts
export interface GlobalMuteRule {
  readonly mode: QQGlobalMuteMode;
  readonly scheduleRules: readonly MuteScheduleRule[];
  readonly recurringRules: readonly MuteRecurringRule[];
}
```

### Group {#root-Group}

```ts
export declare const Group: () => ParameterDecorator;
```

### GroupBasicInfo {#root-GroupBasicInfo}

```ts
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
```

### GroupBotState {#root-GroupBotState}

```ts
export interface GroupBotState {
  readonly memberOpenId?: string;
  readonly joinedAt?: string;
  readonly joinedTimestamp?: number;
  readonly allowProactiveMsg: boolean;
  readonly recvMsgSetting?: QQGroupRecvMsgSetting;
  readonly memberRole?: QQGroupBotMemberRole;
  /** Per-permission owner grants. Missing or empty is not proof of authorization. */
  readonly adminPermissions?: readonly {
    readonly permission: QQGroupBotPermission;
    readonly groupAuthorized: boolean;
  }[];
}
```

### GroupButtonContext {#root-GroupButtonContext}

```ts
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
```

### GroupConfirmationOptions {#root-GroupConfirmationOptions}

```ts
export interface GroupConfirmationOptions extends RequestOptions {
  /** When handling a join, pass the effective time from ctx.groupLifecycle.at. */
  readonly joinedAt?: number;
}
```

### GroupDeparture {#root-GroupDeparture}

```ts
export interface GroupDeparture {
  /** The former owner, if the address was bound when this departure was recorded. */
  readonly previousIdentityId?: number;
  readonly leftAt: number;
}
```

### GroupDetails {#root-GroupDetails}

```ts
export interface GroupDetails {
  readonly groupName: string;
  readonly memberCount: number;
}
```

### GroupDetailsRequest {#root-GroupDetailsRequest}

```ts
export interface GroupDetailsRequest {
  /** Key in the returned map. Never used on its own as a cache key. */
  readonly key: string;
  readonly unionGroupOpenId?: string | null;
  readonly sources: readonly GroupDetailsSource[];
}
```

### GroupDetailsResult {#root-GroupDetailsResult}

```ts
export interface GroupDetailsResult {
  readonly values: ReadonlyMap<string, GroupDetails>;
  /** A caller checking membership before this call can use this to decide when to recheck it. */
  readonly waited: boolean;
}
```

### GroupDetailsSource {#root-GroupDetailsSource}

```ts
export interface GroupDetailsSource {
  readonly appId: string;
  readonly groupId: string;
  /** Opaque membership revision. A changed revision skips both cached and pending results. */
  readonly changedAt?: string | number | null;
}
```

### GroupId {#root-GroupId}

```ts
export declare const GroupId: () => ParameterDecorator;
```

### GroupIdentityAddress {#root-GroupIdentityAddress}

```ts
export interface GroupIdentityAddress extends GroupTarget {
  readonly identityId: number;
  readonly unionOpenId: string;
  readonly active: boolean;
  readonly changedAt: number | null;
  readonly routeLearned: boolean;
}
```

### GroupIdentityCheck {#root-GroupIdentityCheck}

```ts
export type GroupIdentityCheck = Pick<
  GroupIdentityAddress,
  'appId' | 'groupId' | 'identityId' | 'unionOpenId'
> &
  (
    | {
        readonly binding?: 'linked' | 'unbound';
        readonly active: boolean;
        readonly changedAt: number | null;
        /** Omit if a route change is irrelevant to the operation. */
        readonly routeLearned?: boolean;
      }
    | {
        readonly binding: 'missing';
      }
  );
```

### GroupIdentityError {#root-GroupIdentityError}

```ts
export declare class GroupIdentityError extends FrameworkError {
  readonly reason: GroupIdentityFailure;
  readonly name: string;
  constructor(reason: GroupIdentityFailure, options?: ErrorOptions);
  get retryable(): boolean;
  get rejected(): boolean;
}
```

### GroupIdentityFailure {#root-GroupIdentityFailure}

```ts
export type GroupIdentityFailure =
  'missing' | 'mismatch' | 'removed' | 'forbidden' | 'unavailable' | 'stale';
```

### GroupInfo {#root-GroupInfo}

```ts
export interface GroupInfo {
  readonly identityId?: number;
  readonly id: string;
  readonly unionOpenId?: string;
}
```

### GroupLifecycleEvent {#root-GroupLifecycleEvent}

```ts
export interface GroupLifecycleEvent {
  readonly kind: 'join' | 'leave';
  readonly groupId: string;
  readonly at: number;
}
```

### GroupManagersOnly {#root-GroupManagersOnly}

```ts
export declare function GroupManagersOnly(
  options?: AccessOptions,
): ClassDecorator & MethodDecorator;
```

### GroupMember {#root-GroupMember}

```ts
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
```

### GroupMemberListOptions {#root-GroupMemberListOptions}

```ts
export interface GroupMemberListOptions {
  limit?: number;
  offset?: number;
}
```

### GroupMemberMuteChange {#root-GroupMemberMuteChange}

```ts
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
```

### GroupMembers {#root-GroupMembers}

```ts
export declare abstract class GroupMembers {
  abstract list(
    target: GroupTarget,
    options?: GroupMemberListOptions,
  ): Promise<readonly GroupMember[]>;
  abstract get(target: GroupTarget, userId: string): Promise<GroupMember | undefined>;
  abstract count(target: GroupTarget): Promise<number>;
}
```

### GroupMembersOptions {#root-GroupMembersOptions}

```ts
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
```

### GroupMessageContext {#root-GroupMessageContext}

```ts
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
```

### GroupMessageObservation {#root-GroupMessageObservation}

```ts
export type GroupMessageObservation = ObservedFields<GroupMessageContext>;
```

### GroupMuteState {#root-GroupMuteState}

```ts
export interface GroupMuteState {
  readonly globalRule: GlobalMuteRule;
  readonly members: readonly MutedGroupMember[];
}
```

### GroupOnly {#root-GroupOnly}

```ts
export declare function GroupOnly(options?: AccessOptions): ClassDecorator & MethodDecorator;
```

### GroupPermissionChange {#root-GroupPermissionChange}

```ts
export interface GroupPermissionChange {
  readonly patch: GroupPermissionPatch;
  /** Local receipt time and effective event time, in milliseconds. */
  readonly received: number;
  readonly eventAt: number;
  readonly lifecycle?: 'join' | 'leave';
}
```

### GroupPermissionObservation {#root-GroupPermissionObservation}

```ts
export type GroupPermissionObservation =
  | GroupPermissionChange
  | {
      readonly snapshot: GroupBotState;
      readonly checkedAt: Date;
    }
  | {
      readonly failedAt: number;
    };
```

### GroupPermissionPatch {#root-GroupPermissionPatch}

```ts
export interface GroupPermissionPatch {
  role?: GroupMemberRole | null;
  receive?: Receive;
  remove_member?: boolean | null;
  recall_others_message?: boolean | null;
  at_all_members?: boolean | null;
}
```

### GroupPermissionState {#root-GroupPermissionState}

```ts
export interface GroupPermissionState extends GroupPermissionPatch {
  stamps: Partial<Record<keyof GroupPermissionPatch, Stamp>>;
  checkedAt?: number;
  failedAt?: number;
  recheckAt?: number;
}
```

### groupPermissionView {#root-groupPermissionView}

```ts
export declare function groupPermissionView(
  state: GroupPermissionState,
  proactive: boolean | null,
  proactiveAt: number,
  stale: boolean,
): GroupPermissionView;
```

### GroupPermissionView {#root-GroupPermissionView}

```ts
export interface GroupPermissionView {
  role: GroupMemberRole | null;
  receive: 'all' | 'only_mention' | 'mention_and_context' | null;
  proactive: boolean | null;
  removeMember: boolean | null;
  recallOthersMessage: boolean | null;
  atAllMembers: boolean | null;
  updatedAt: string | null;
  stale: boolean;
}
```

### GroupRole {#root-GroupRole}

```ts
export type GroupRole = 'member' | 'admin' | 'owner';
```

### GroupRoles {#root-GroupRoles}

```ts
export declare function GroupRoles(
  ...roles: readonly GroupRole[]
): ClassDecorator & MethodDecorator;
```

### GroupRoutes {#root-GroupRoutes}

```ts
export declare abstract class GroupRoutes {
  abstract list(groupId: string): Promise<readonly GroupTarget[]>;
  abstract resolve(groupId: string): Promise<GroupTarget>;
  /** Learn one verified address without changing the explicit routing preference. */
  abstract learn(target: GroupTarget, expected?: GroupRouteVerification): Promise<void>;
  abstract bind(target: GroupTarget): Promise<void>;
  /** Remove the explicit preference, keeping learned addresses. */
  abstract unbind(groupId: string): Promise<void>;
}
```

### GroupRouteVerification {#root-GroupRouteVerification}

```ts
export interface GroupRouteVerification {
  readonly identityId: number;
  /** Timestamp of GROUP_ADD_ROBOT in milliseconds. */
  readonly joinedAt: number;
}
```

### GroupStateRead {#root-GroupStateRead}

```ts
export interface GroupStateRead {
  readonly state: GroupBotState;
  /** Time of request start, not receipt. */
  readonly checkedAt: Date;
}
```

### GroupStateTiming {#root-GroupStateTiming}

```ts
export interface GroupStateTiming {
  readonly minIntervalMs: number;
  readonly cooldownMs: number;
  readonly rateLimitBackoffMs: number;
}
```

### GroupSyncModule {#root-GroupSyncModule}

```ts
export declare class GroupSyncModule {}
```

### GroupSyncObservation {#root-GroupSyncObservation}

```ts
export type GroupSyncObservation =
  | GroupPermissionObservation
  | {
      readonly proactive: boolean;
      readonly received: number;
      readonly eventAt: number;
    }
  | {
      readonly removedAt: number;
    };
```

### GroupSyncOptions {#root-GroupSyncOptions}

```ts
export interface GroupSyncOptions extends Partial<GroupStateTiming> {
  readonly detailsTtlMs?: number;
  readonly store?: GroupSyncStore;
  readonly logger?: Pick<Logger, 'warn'>;
}
```

### GroupSyncOutcome {#root-GroupSyncOutcome}

```ts
export type GroupSyncOutcome = 'synced' | 'removed' | 'rate-limited' | 'skipped' | 'failed';
```

### GroupSyncSchedule {#root-GroupSyncSchedule}

```ts
export interface GroupSyncSchedule {
  /** Bypass a successful recent check, never bypass account backoff. */
  readonly force?: boolean;
  /** Only a request started strictly after this wall-clock millisecond can satisfy the check. */
  readonly after?: number;
  /** Recheck a periodic candidate immediately before sending. Interactive callers take precedence. */
  readonly beforeQuery?: () => Awaitable<boolean>;
}
```

### GroupSyncService {#root-GroupSyncService}

```ts
export declare class GroupSyncService implements OnApplicationStopping, OnModuleDestroy {
  private readonly details;
  private readonly queue;
  private store;
  private stopping?;
  constructor(bots: Pick<BotManager, 'get'>, options?: GroupSyncOptions);
  /** Bind during provider construction, before processing events. Use one source of truth. */
  useStore(store: GroupSyncStore): void;
  /** Only group name and count are cached. Identity verification always uses a fresh QQClient call. */
  loadGroupDetails(
    groups: readonly GroupDetailsRequest[],
    signal?: AbortSignal,
  ): Promise<GroupDetailsResult>;
  /** Coalesces with a sync if present. A read alone never calls the store. */
  readGroupState(target: GroupTarget, signal?: AbortSignal): Promise<GroupStateRead>;
  syncGroup(target: GroupTarget, signal?: AbortSignal): Promise<GroupSyncOutcome>;
  scheduleSync(target: GroupTarget, options?: GroupSyncSchedule): boolean;
  recordChange(
    target: GroupTarget,
    change: GroupPermissionChange,
    refresh?: boolean,
  ): Promise<void>;
  recordProactive(
    target: GroupTarget,
    proactive: boolean,
    received: number,
    eventAt: number,
  ): Promise<void>;
  permissions(
    target: GroupTarget,
    options?: {
      maxAgeMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<GroupPermissionView>;
  /** Discard in-flight work and display caches when an address changes membership. */
  invalidate(target: GroupTarget): void;
  /** Wait for currently scheduled state checks, including follow-ups. */
  drain(): Promise<void>;
  onApplicationStopping(): Promise<void>;
  onModuleDestroy(): Promise<void>;
}
```

### GroupSyncStore {#root-GroupSyncStore}

```ts
export interface GroupSyncStore {
  read(target: GroupTarget): Awaitable<{
    state: GroupPermissionState;
    view: GroupPermissionView;
  }>;
  /** Merge under a write lock. For a patch return the committed state to avoid a second read. */
  write(
    target: GroupTarget,
    observation: GroupSyncObservation,
  ): Awaitable<GroupPermissionState | void>;
}
```

### GroupTarget {#root-GroupTarget}

```ts
export type GroupTarget = Extract<
  BotTarget,
  {
    scene: 'group';
  }
>;
```

### GuardContext {#root-GuardContext}

```ts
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
        readonly target: Extract<
          BotTarget,
          {
            scene: 'group';
          }
        >;
      }
    | {
        readonly scene: 'private';
        readonly target: Extract<
          BotTarget,
          {
            scene: 'private';
          }
        >;
      }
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
```

### GuardResult {#root-GuardResult}

```ts
export type GuardResult =
  | boolean
  | {
      readonly allow: false;
      readonly message?: string;
    };
```

### HandlerErrorContext {#root-HandlerErrorContext}

```ts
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
```

### HandlerErrorHandler {#root-HandlerErrorHandler}

```ts
export type HandlerErrorHandler = (
  error: Error,
  context: HandlerErrorContext,
) => Awaitable<HandlerErrorResult>;
```

### HandlerErrorResult {#root-HandlerErrorResult}

```ts
export type HandlerErrorResult =
  | MessageInput
  | {
      readonly reply?: MessageInput;
      readonly report?: boolean;
    }
  | void;
```

### HelpModule {#root-HelpModule}

```ts
export declare class HelpModule {}
```

### HttpMethod {#root-HttpMethod}

```ts
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
```

### IdentityAddressFilter {#root-IdentityAddressFilter}

```ts
export interface IdentityAddressFilter {
  /** Omit for the configured accounts. An empty list selects none. Unknown filter fields are rejected. */
  readonly appIds?: readonly string[];
}
```

### IdentityChangedError {#root-IdentityChangedError}

```ts
export declare class IdentityChangedError extends FrameworkError {
  readonly name: string;
  constructor();
}
```

### IdentityChecks {#root-IdentityChecks}

```ts
export interface IdentityChecks {
  readonly users?: readonly UserIdentityAddress[];
  readonly groups?: readonly GroupIdentityCheck[];
}
```

### IdentityDiagnostics {#root-IdentityDiagnostics}

```ts
export interface IdentityDiagnostics {
  readonly learned: number;
  readonly cacheHits: number;
  readonly conflicts: number;
  readonly timeouts: number;
  readonly degraded: number;
}
```

### IdentityImportEntry {#root-IdentityImportEntry}

```ts
export interface IdentityImportEntry {
  readonly kind: 'group' | 'user';
  readonly scene: 'group' | 'private';
  readonly appId: string;
  readonly openid: string;
  readonly unionOpenId: string;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
}
```

### IdentityImportResult {#root-IdentityImportResult}

```ts
export interface IdentityImportResult {
  readonly claimedBots: number;
  readonly users: number;
  readonly groups: number;
  readonly userAddresses: number;
  readonly groupAddresses: number;
}
```

### IdentityOptions {#root-IdentityOptions}

```ts
export interface IdentityOptions {
  enabled?: boolean;
  domain?: string;
  lookupTimeoutMs?: number;
  maxCacheEntries?: number;
  refreshIntervalMs?: number;
}
```

### IdentityScope {#root-IdentityScope}

```ts
export interface IdentityScope {
  readonly appIds: readonly string[];
  readonly domain?: string;
}
```

### IdentityService {#root-IdentityService}

```ts
export declare abstract class IdentityService {
  /** Verify through the original bot and conditionally bind an existing active address. Does not learn a route. */
  abstract confirmGroup(
    target: GroupTarget,
    options?: GroupConfirmationOptions,
  ): Promise<ConfirmedGroupIdentity>;
  /** Record a confirmed departure in milliseconds, atomically detaching just this address. */
  abstract recordGroupDeparture(target: GroupTarget, leftAt: number): Promise<GroupDeparture>;
  /** Restore presence after a newer positive bot-state check, without assigning a group identity. */
  abstract recordGroupPresence(target: GroupTarget, checkedAt: number): Promise<boolean>;
  /** Reset activity write throttling after an externally confirmed gap. Does not create activity. */
  abstract invalidateGroupActivity(target: GroupTarget): void;
  abstract getUser(
    appId: string,
    scene: 'group' | 'private',
    openid: string,
  ): Promise<UserInfo | undefined>;
  abstract getGroup(appId: string, openid: string): Promise<GroupInfo | undefined>;
  /** One lookup per batch, with the same order and duplicates as the input. Missing entries are undefined. */
  abstract getUsers(
    addresses: readonly UserAddress[],
  ): Promise<readonly (UserIdentityAddress | undefined)[]>;
  /** Only active, verified and non-suspended addresses are returned. */
  abstract getGroups(
    targets: readonly GroupTarget[],
  ): Promise<readonly (GroupIdentityAddress | undefined)[]>;
  /** Verified addresses across configured accounts, ordered by identity, account, scene and OpenID. */
  abstract getUserAddressesByIds(
    ids: readonly number[],
    filter?: UserAddressFilter,
  ): Promise<readonly UserIdentityAddress[]>;
  abstract getGroupAddressesByIds(
    ids: readonly number[],
    filter?: IdentityAddressFilter,
  ): Promise<readonly GroupIdentityAddress[]>;
  abstract getUserAddresses(identityId: number): Promise<readonly UserAddress[]>;
  abstract getGroupAddresses(identityId: number): Promise<readonly GroupTarget[]>;
}
```

### image {#root-image}

```ts
export declare const image: (
  source: ImageSource,
  options?: {
    caption?: string;
  },
) => ImageMessage;
```

### ImageMessage {#root-ImageMessage}

```ts
export interface ImageMessage {
  readonly kind: 'image';
  readonly source: ImageSource;
  readonly caption?: string;
}
```

### Images {#root-Images}

```ts
export declare const Images: (options?: AttachmentOptions) => ParameterDecorator;
```

### ImageSource {#root-ImageSource}

```ts
export type ImageSource = string | Uint8Array | UploadedImage;
```

### importPostgresIdentities {#root-importPostgresIdentities}

```ts
export declare function importPostgresIdentities(
  client: ClientBase,
  options: PostgresIdentityOptions & {
    readonly allowInactiveGroups?: boolean;
  },
  records: readonly IdentityImportEntry[],
): Promise<IdentityImportResult>;
```

### Inject {#root-Inject}

```ts
export declare function Inject(token: InjectionToken): ParameterDecorator;
```

### Injectable {#root-Injectable}

```ts
export declare function Injectable(): ClassDecorator;
```

### InjectionToken {#root-InjectionToken}

```ts
export type InjectionToken<T = unknown> = Type<T> | AbstractType<T> | string | symbol;
```

### inspectFrameworkSchema {#root-inspectFrameworkSchema}

```ts
export declare function inspectFrameworkSchema({
  schema,
  version,
  tables,
  columns,
}: FrameworkSchemaSnapshot): 'empty' | 'pending' | 'ready' | 'blocked';
```

### InteractionAckCode {#root-InteractionAckCode}

```ts
export type InteractionAckCode = 0 | 1 | 2 | 3 | 4 | 5;
```

### isQQUnionOpenId {#root-isQQUnionOpenId}

```ts
export declare function isQQUnionOpenId(openid: string, value: unknown): value is string;
```

### isRemovedFromGroupError {#root-isRemovedFromGroupError}

```ts
export declare function isRemovedFromGroupError(error: unknown): boolean;
```

### keyboard {#root-keyboard}

```ts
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
```

### Keyboard {#root-Keyboard}

```ts
export interface Keyboard {
  readonly kind: 'inline';
  readonly rows: readonly (readonly KeyboardButton[])[];
  readonly style?: KeyboardStyle;
  readonly id?: never;
}
```

### KeyboardButton {#root-KeyboardButton}

```ts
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
```

### KeyboardFontSize {#root-KeyboardFontSize}

```ts
export type KeyboardFontSize = 'small';
```

### KeyboardOptions {#root-KeyboardOptions}

```ts
export interface KeyboardOptions {
  readonly style?: KeyboardStyle;
}
```

### KeyboardStyle {#root-KeyboardStyle}

```ts
export interface KeyboardStyle {
  readonly fontSize?: KeyboardFontSize;
}
```

### lockPostgresIdentities {#root-lockPostgresIdentities}

```ts
export declare function lockPostgresIdentities(
  client: ClientBase,
  scope: PostgresIdentityScope,
  checks: IdentityChecks,
): Promise<void>;
```

### lockPostgresIdentitySnapshot {#root-lockPostgresIdentitySnapshot}

```ts
export declare function lockPostgresIdentitySnapshot(
  client: ClientBase,
  schema: string,
  mode?: 'read' | 'write',
): Promise<void>;
```

### Logger {#root-Logger}

```ts
export interface Logger {
  debug(message: string, fields?: Readonly<Record<string, unknown>>): void;
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
}
```

### LOGGER {#root-LOGGER}

```ts
export declare const LOGGER: unique symbol;
```

### markdown {#root-markdown}

```ts
export declare const markdown: (
  content: string,
  options?: {
    keyboard?: Keyboard;
  },
) => MarkdownMessage;
```

### MarkdownBody {#root-MarkdownBody}

```ts
export interface MarkdownBody {
  readonly content: string;
  readonly templateId?: never;
  readonly params?: never;
}
```

### MarkdownMessage {#root-MarkdownMessage}

```ts
export interface MarkdownMessage {
  readonly kind: 'markdown';
  readonly body: MarkdownBody;
  readonly keyboard?: Keyboard;
}
```

### memberDisplayName {#root-memberDisplayName}

```ts
export declare function memberDisplayName(
  user: Pick<UserInfo, 'displayName' | 'memberNickname' | 'username'>,
): string | undefined;
```

### MentionCandidate {#root-MentionCandidate}

```ts
export interface MentionCandidate {
  /** Member OpenID when QQ provided both aliases. */
  readonly id: string;
  readonly isYou: boolean;
  readonly bot?: boolean;
  readonly memberRole?: GroupRole;
  readonly username?: string;
  /** Absent for a structured mention without a token in the arguments. */
  readonly argumentIndex?: number;
  readonly offset?: number;
}
```

### MentionResolution {#root-MentionResolution}

```ts
export interface MentionResolution {
  readonly candidates: readonly MentionCandidate[];
  readonly remainingArgs: readonly string[];
  /** Inconsistent aliases or conflicting structured and inline identities. */
  readonly ambiguous: boolean;
}
```

### mergeGroupPermissions {#root-mergeGroupPermissions}

```ts
export declare function mergeGroupPermissions(
  state: GroupPermissionState,
  observation: GroupPermissionObservation,
): GroupPermissionState;
```

### MessageArk {#root-MessageArk}

```ts
export interface MessageArk {
  readonly name?: string;
  readonly type?: string;
  readonly prompt?: string;
  readonly fields?: Readonly<Record<string, string>>;
}
```

### MessageContext {#root-MessageContext}

```ts
export type MessageContext = GroupMessageContext | PrivateMessageContext;
```

### MessageContextBase {#root-MessageContextBase}

```ts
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
```

### MessageFace {#root-MessageFace}

```ts
export interface MessageFace {
  readonly type: number;
  readonly id: string;
  readonly text?: string;
  readonly raw: string;
}
```

### MessageInput {#root-MessageInput}

```ts
export type MessageInput = string | OutgoingMessage;
```

### MessageMention {#root-MessageMention}

```ts
export interface MessageMention {
  readonly scope: MessageMentionScope;
  readonly isYou: boolean;
  readonly id?: string;
  /** The second address when QQ sends an id and a different member_openid. */
  readonly memberOpenId?: string;
  readonly username?: string;
  readonly bot?: boolean;
  readonly memberRole?: GroupRole;
}
```

### MessageMentionScope {#root-MessageMentionScope}

```ts
export type MessageMentionScope = 'single' | 'all';
```

### MessageObservation {#root-MessageObservation}

```ts
export type MessageObservation = GroupMessageObservation | PrivateMessageObservation;
```

### MessageReference {#root-MessageReference}

```ts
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
```

### MessageSender {#root-MessageSender}

```ts
export declare abstract class MessageSender {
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
```

### MessageTarget {#root-MessageTarget}

```ts
export type MessageTarget =
  | {
      readonly scene: 'group';
      readonly groupId: string;
    }
  | {
      readonly scene: 'private';
      readonly userId: string;
    };
```

### MiddlewareContext {#root-MiddlewareContext}

```ts
export type MiddlewareContext = GuardContext & {
  readonly state: ContextWriter;
};
```

### migrateDatabase {#root-migrateDatabase}

```ts
export declare function migrateDatabase(options: DatabaseOptions): Promise<void>;
```

### Module {#root-Module}

```ts
export declare function Module(data: ModuleMetadata): ClassDecorator;
```

### ModuleMetadata {#root-ModuleMetadata}

```ts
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
```

### MutedGroupMember {#root-MutedGroupMember}

```ts
export interface MutedGroupMember {
  readonly userId: string;
  readonly expiresAt: number;
  readonly expireAt: string;
  readonly username?: string;
  readonly unionOpenId?: string;
}
```

### MuteExpiration {#root-MuteExpiration}

```ts
export type MuteExpiration = number | string | Date;
```

### MuteMemberOptions {#root-MuteMemberOptions}

```ts
export interface MuteMemberOptions extends RequestOptions {
  /** 'add' (default) to mute a member, or 'update' to modify an active mute's expiration. */
  op?: 'add' | 'update';
}
```

### MuteRecurringRule {#root-MuteRecurringRule}

```ts
export interface MuteRecurringRule {
  readonly taskId: string;
  readonly weekdays: readonly number[];
  readonly startTime: string;
  readonly endTime: string;
  readonly enabled: boolean;
}
```

### MuteScheduleRule {#root-MuteScheduleRule}

```ts
export interface MuteScheduleRule {
  readonly taskId: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly startTimestamp: number;
  readonly endTimestamp: number;
  readonly enabled: boolean;
}
```

### needsGroupPermissionSnapshot {#root-needsGroupPermissionSnapshot}

```ts
export declare function needsGroupPermissionSnapshot(state: GroupPermissionState): boolean;
```

### On {#root-On}

```ts
export declare const On: (eventName: string) => MethodDecorator;
```

### OnApplicationReady {#root-OnApplicationReady}

```ts
export interface OnApplicationReady {
  onApplicationReady(signal: AbortSignal): Awaitable<void>;
}
```

### OnApplicationStopping {#root-OnApplicationStopping}

```ts
export interface OnApplicationStopping {
  onApplicationStopping(signal: AbortSignal): Awaitable<void>;
}
```

### OnAttachment {#root-OnAttachment}

```ts
export declare function OnAttachment(options?: OnAttachmentOptions): MethodDecorator;
```

### OnAttachmentOptions {#root-OnAttachmentOptions}

```ts
export interface OnAttachmentOptions {
  filename?: string | RegExp;
  extension?: string;
  kind?: AttachmentKind;
  invalidInput?: 'report' | 'reply';
}
```

### OnButton {#root-OnButton}

```ts
export declare function OnButton(matcher: string | RegExp | readonly string[]): MethodDecorator;
```

### OnMessage {#root-OnMessage}

```ts
export declare function OnMessage(options?: OnMessageOptions): MethodDecorator;
```

### OnMessageOptions {#root-OnMessageOptions}

```ts
export interface OnMessageOptions {
  readonly scene?: 'group' | 'private';
  /** Observe recognized commands before their middleware and guards. Default false. */
  readonly includeCommands?: boolean;
  /** Observe messages matched by attachment handlers once per message. Default false. */
  readonly includeAttachments?: boolean;
}
```

### OnModuleDestroy {#root-OnModuleDestroy}

```ts
export interface OnModuleDestroy {
  onModuleDestroy(signal: AbortSignal): Awaitable<void>;
}
```

### OnModuleInit {#root-OnModuleInit}

```ts
export interface OnModuleInit {
  onModuleInit(signal: AbortSignal): Awaitable<void>;
}
```

### Option {#root-Option}

```ts
export declare const Option: (name: string, options?: OptionOptions) => ParameterDecorator;
```

### OptionOptions {#root-OptionOptions}

```ts
export type OptionOptions = ArgumentOptions & {
  alias?: string;
};
```

### OutboundOptions {#root-OutboundOptions}

```ts
export interface OutboundOptions {
  concurrency?: number;
  queueCapacity?: number;
  queueMaxBytes?: number;
  active?: ActiveOutboundOptions;
  passiveReuse?: PassiveReuseOptions;
}
```

### OutboundPriority {#root-OutboundPriority}

```ts
export type OutboundPriority = 'high' | 'normal' | 'low';
```

### OutgoingMessage {#root-OutgoingMessage}

```ts
export type OutgoingMessage = TextMessage | ImageMessage | MarkdownMessage;
```

### ParameterDescription {#root-ParameterDescription}

```ts
export interface ParameterDescription {
  name?: string;
  description?: string;
  required?: boolean;
}
```

### PassiveReuseMode {#root-PassiveReuseMode}

```ts
export type PassiveReuseMode = 'prefer' | 'never' | 'only';
```

### PassiveReuseOptions {#root-PassiveReuseOptions}

```ts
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
```

### PostgresDatabaseOptions {#root-PostgresDatabaseOptions}

```ts
export interface PostgresDatabaseOptions {
  type?: 'postgres';
  host: string;
  user: string;
  password: string;
  database: string;
  port?: number;
  ssl?:
    | boolean
    | {
        ca: string;
        rejectUnauthorized?: boolean;
      };
  schema?: string;
  max?: number;
  connectionTimeoutMs?: number;
  statementTimeoutMs?: number;
  idleTimeoutMs?: number;
}
```

### postgresGroupMemberProfiles {#root-postgresGroupMemberProfiles}

```ts
export declare function postgresGroupMemberProfiles(schema: string): string;
```

### postgresIdentityAuditSources {#root-postgresIdentityAuditSources}

```ts
export declare function postgresIdentityAuditSources(
  options: Required<PostgresIdentityOptions>,
): PostgresIdentityAuditSources;
```

### PostgresIdentityAuditSources {#root-PostgresIdentityAuditSources}

```ts
export interface PostgresIdentityAuditSources {
  /** All account registrations. included is true, false (another domain), or null (unclaimed). */
  readonly registrations: string;
  /** Includes unclaimed accounts and invalid links. Unusable owners are returned as null. */
  readonly userAddresses: string;
  /** Lockable state for conflicts and first claims. No owner or permission is implied. */
  readonly groupStates: string;
  /** A null identity_id with unbound=false indicates a broken link. */
  readonly groupAddresses: string;
}
```

### postgresIdentityDomainSources {#root-postgresIdentityDomainSources}

```ts
export declare function postgresIdentityDomainSources(
  options: Required<PostgresIdentityOptions>,
): PostgresIdentityDomainSources;
```

### PostgresIdentityDomainSources {#root-PostgresIdentityDomainSources}

```ts
export interface PostgresIdentityDomainSources extends Omit<PostgresIdentitySources, 'parameter'> {
  /** Last activity and removal times, including removed members. */
  readonly memberActivity: string;
  /** Address rows valid for FOR SHARE/UPDATE. Includes detached addresses, excludes invalid links. */
  readonly groupStates: string;
}
```

### PostgresIdentityOptions {#root-PostgresIdentityOptions}

```ts
export interface PostgresIdentityOptions {
  readonly schema: string;
  readonly domain?: string;
}
```

### PostgresIdentityScope {#root-PostgresIdentityScope}

```ts
export type PostgresIdentityScope = IdentityScope & PostgresIdentityOptions;
```

### postgresIdentitySources {#root-postgresIdentitySources}

```ts
export declare function postgresIdentitySources(
  scope: PostgresIdentityScope,
  parameter?: number,
): PostgresIdentitySources;
```

### PostgresIdentitySources {#root-PostgresIdentitySources}

```ts
export interface PostgresIdentitySources {
  readonly parameter: string;
  readonly accounts: string;
  readonly userAddresses: string;
  readonly groupAddresses: string;
  /** One row per registered group in the selected domains. No account membership is implied. */
  readonly groupIdentities: string;
}
```

### PrivateButtonContext {#root-PrivateButtonContext}

```ts
export interface PrivateButtonContext extends ButtonContextBase {
  readonly scene: 'private';
  readonly target: Extract<
    BotTarget,
    {
      scene: 'private';
    }
  >;
}
```

### PrivateMessageContext {#root-PrivateMessageContext}

```ts
export interface PrivateMessageContext extends MessageContextBase {
  readonly scene: 'private';
  readonly target: Extract<
    BotTarget,
    {
      scene: 'private';
    }
  >;
}
```

### PrivateMessageObservation {#root-PrivateMessageObservation}

```ts
export type PrivateMessageObservation = ObservedFields<PrivateMessageContext>;
```

### PrivateOnly {#root-PrivateOnly}

```ts
export declare function PrivateOnly(options?: AccessOptions): ClassDecorator & MethodDecorator;
```

### PromptConfig {#root-PromptConfig}

```ts
export interface PromptConfig extends PromptOptions {
  /** Includes questions being sent and continuations awaiting an execution slot. Default 1000. */
  maxPending?: number;
  /** Upper bound for a per-call timeout. Default 300000 ms. */
  maxTimeoutMs?: number;
}
```

### PromptMessage {#root-PromptMessage}

```ts
export type PromptMessage = MessageContext;
```

### PromptOptions {#root-PromptOptions}

```ts
export interface PromptOptions {
  /** Wait duration after QQ accepts the question; defaults to the application setting. */
  timeoutMs?: number;
  /** Exact, case-sensitive matches against trimmed input. [] disables cancellation words. */
  cancelWords?: readonly string[];
}
```

### PromptResult {#root-PromptResult}

```ts
export type PromptResult =
  | {
      readonly status: 'received';
      readonly message: PromptMessage;
    }
  | {
      readonly status: 'timeout';
    }
  | {
      readonly status: 'cancelled';
    };
```

### Provider {#root-Provider}

```ts
export type Provider = Type | ClassProvider | ValueProvider | FactoryProvider;
```

### QQApi {#root-QQApi}

```ts
export declare abstract class QQApi {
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
```

### QQApiError {#root-QQApiError}

```ts
export declare class QQApiError extends FrameworkError {
  readonly name = 'QQApiError';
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
```

### QQApiOptions {#root-QQApiOptions}

```ts
export interface QQApiOptions {
  baseUrl?: string;
  tokenEndpoint?: string;
  sandbox?: boolean;
  requestTimeoutMs?: number;
  maxUploadBytes?: number;
  maxResponseBytes?: number;
}
```

### QQClient {#root-QQClient}

```ts
export declare abstract class QQClient {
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
```

### QQDispatch {#root-QQDispatch}

```ts
export interface QQDispatch<T = unknown> {
  readonly op: 0;
  readonly t: string;
  readonly d: T;
  readonly id?: string;
  readonly s?: number;
}
```

### QQErrorClassification {#root-QQErrorClassification}

```ts
export interface QQErrorClassification {
  readonly kind: QQErrorKind;
  readonly operation: QQOperation;
  /** Only an explicit refusal is a rejection. A timed-out write may already have taken effect. */
  readonly outcome: 'rejected' | 'unknown';
  /** Numeric QQ code, or the HTTP status if no QQ code was returned. */
  readonly code?: string;
}
```

### QQErrorKind {#root-QQErrorKind}

```ts
export type QQErrorKind =
  | 'removed'
  | 'mismatch'
  | 'incomplete'
  | 'stale'
  | 'authentication'
  | 'forbidden'
  | 'permission-uncertain'
  | 'proactive-disabled'
  | 'rate-limited'
  | 'passive-rejected'
  | 'timeout'
  | 'transport'
  | 'cancelled'
  | 'unavailable'
  | 'invalid-response'
  | 'rejected'
  | 'unknown';
```

### QQEventContext {#root-QQEventContext}

```ts
export interface QQEventContext<T = unknown> {
  /** Always populated by the dispatcher. Optional for previously constructed test contexts. */
  readonly event?: QQEventInfo;
  /** Present only for unambiguous GROUP_ADD_ROBOT and GROUP_DEL_ROBOT events. */
  readonly groupLifecycle?: GroupLifecycleEvent;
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
```

### QQEventInfo {#root-QQEventInfo}

```ts
export interface QQEventInfo {
  readonly eventName: string;
  readonly eventId?: string;
  readonly timestamp?: number;
  readonly effectiveAt: number;
  readonly scene?: 'group' | 'private';
  readonly groupId?: string;
  readonly userId?: string;
  readonly operatorId?: string;
  readonly memberRole?: GroupRole;
  readonly messageId?: string;
  readonly interactionId?: string;
  readonly buttonId?: string;
  readonly buttonData?: string;
  readonly content?: string;
  readonly ambiguous: boolean;
  /** Populated only for an unambiguous member add/remove. Never derived from the operator. */
  readonly memberChange?: Readonly<{
    kind: 'join' | 'leave';
    groupId: string;
    userId: string;
    at: number;
  }>;
}
```

### QQFileResult {#root-QQFileResult}

```ts
export interface QQFileResult {
  file_info: string;
  file_uuid?: string;
  ttl?: number;
}
```

### QQFriendAddEvent {#root-QQFriendAddEvent}

```ts
export interface QQFriendAddEvent {
  readonly timestamp: number;
  readonly openid: string;
  readonly scene: number;
  readonly scene_param?: string;
  readonly short_code?: string;
  readonly author?: {
    readonly union_openid?: string;
  };
}
```

### QQGlobalMuteMode {#root-QQGlobalMuteMode}

```ts
export type QQGlobalMuteMode = 'none' | 'always' | 'schedule';
```

### QQGlobalMuteRule {#root-QQGlobalMuteRule}

```ts
export interface QQGlobalMuteRule {
  readonly mode: QQGlobalMuteMode;
  readonly schedule_rules: readonly QQMuteScheduleRule[];
  readonly recurring_rules: readonly QQMuteRecurringRule[];
}
```

### QQGroupAddRobotEvent {#root-QQGroupAddRobotEvent}

```ts
export interface QQGroupAddRobotEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly op_member_openid: string;
}
```

### QQGroupBotMemberRole {#root-QQGroupBotMemberRole}

```ts
export type QQGroupBotMemberRole = 'member' | 'owner' | 'admin' | (string & {});
```

### QQGroupBotPermission {#root-QQGroupBotPermission}

```ts
export type QQGroupBotPermission =
  'remove_member' | 'recall_others_message' | 'at_all_members' | (string & {});
```

### QQGroupBotPermissionChangeEvent {#root-QQGroupBotPermissionChangeEvent}

```ts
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
```

### QQGroupBotProactiveMsgChangeEvent {#root-QQGroupBotProactiveMsgChangeEvent}

```ts
export interface QQGroupBotProactiveMsgChangeEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly bot_openid: string;
  readonly op_member_openid: string;
  readonly allow_proactive_msg: boolean;
  readonly previous_allow_proactive_msg: boolean;
}
```

### QQGroupBotRecvScopeChangeEvent {#root-QQGroupBotRecvScopeChangeEvent}

```ts
export interface QQGroupBotRecvScopeChangeEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly bot_openid: string;
  readonly op_member_openid: string;
  readonly recv_msg_setting: QQGroupRecvMsgSetting;
  readonly previous_recv_msg_setting: QQGroupRecvMsgSetting;
}
```

### QQGroupBotState {#root-QQGroupBotState}

```ts
export interface QQGroupBotState {
  readonly member_openid?: string;
  readonly joined_at?: string;
  readonly allow_proactive_msg: boolean;
  readonly recv_msg_setting?: QQGroupRecvMsgSetting;
  readonly member_role?: QQGroupBotMemberRole;
  readonly admin_permissions?: QQGroupMemberRoleChangeEvent['admin_permissions'];
}
```

### QQGroupDelRobotEvent {#root-QQGroupDelRobotEvent}

```ts
export type QQGroupDelRobotEvent = QQGroupAddRobotEvent;
```

### QQGroupInfo {#root-QQGroupInfo}

```ts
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
```

### QQGroupJoinRequestEvent {#root-QQGroupJoinRequestEvent}

```ts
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
    readonly review_qa_list?: readonly {
      readonly question: string;
      readonly answer: string;
    }[];
  };
}
```

### QQGroupMemberAddEvent {#root-QQGroupMemberAddEvent}

```ts
export interface QQGroupMemberAddEvent {
  readonly timestamp: number;
  readonly group_openid: string;
  readonly union_group_openid?: string;
  readonly member_openid: string;
  readonly union_openid?: string;
}
```

### QQGroupMemberRemoveEvent {#root-QQGroupMemberRemoveEvent}

```ts
export type QQGroupMemberRemoveEvent = QQGroupMemberAddEvent;
```

### QQGroupMemberRoleChangeEvent {#root-QQGroupMemberRoleChangeEvent}

```ts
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
```

### QQGroupMuteState {#root-QQGroupMuteState}

```ts
export interface QQGroupMuteState {
  readonly global_rule: QQGlobalMuteRule;
  readonly members: readonly QQMemberMuteState[];
}
```

### QQGroupRecvMsgSetting {#root-QQGroupRecvMsgSetting}

```ts
export type QQGroupRecvMsgSetting = 'all' | 'only_mention' | 'mention_and_context' | (string & {});
```

### QQInlineKeyboardPayload {#root-QQInlineKeyboardPayload}

```ts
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
```

### QQKeyboardPayload {#root-QQKeyboardPayload}

```ts
export interface QQKeyboardPayload {
  id?: never;
  content: QQInlineKeyboardPayload;
}
```

### QQMarkdownPayload {#root-QQMarkdownPayload}

```ts
export interface QQMarkdownPayload {
  content: string;
  custom_template_id?: never;
  params?: never;
}
```

### QQMemberMuteOp {#root-QQMemberMuteOp}

```ts
export type QQMemberMuteOp = 'add' | 'update' | 'del';
```

### QQMemberMuteState {#root-QQMemberMuteState}

```ts
export interface QQMemberMuteState {
  readonly member_openid: string;
  readonly mute_expire_at: string;
  readonly username?: string;
  readonly union_openid?: string;
}
```

### QQMessagePayload {#root-QQMessagePayload}

```ts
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
```

### QQMuteRecurringRule {#root-QQMuteRecurringRule}

```ts
export interface QQMuteRecurringRule {
  readonly task_id: string;
  readonly weekdays: readonly number[];
  readonly start_time: string;
  readonly end_time: string;
  readonly enabled: boolean;
}
```

### QQMuteScheduleRule {#root-QQMuteScheduleRule}

```ts
export interface QQMuteScheduleRule {
  readonly task_id: string;
  readonly start_at: string;
  readonly end_at: string;
  readonly enabled: boolean;
}
```

### QQOperation {#root-QQOperation}

```ts
export type QQOperation = keyof QQApi | 'getToken' | 'unknown';
```

### QQReplyFields {#root-QQReplyFields}

```ts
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
```

### QQSetGroupMemberMutesPayload {#root-QQSetGroupMemberMutesPayload}

```ts
export interface QQSetGroupMemberMutesPayload {
  readonly members: readonly QQSetMemberMuteItem[];
}
```

### QQSetMemberMuteItem {#root-QQSetMemberMuteItem}

```ts
export interface QQSetMemberMuteItem {
  readonly op: QQMemberMuteOp;
  readonly member_openid: string;
  readonly mute_expire_at?: string;
}
```

### QQUploadImagePayload {#root-QQUploadImagePayload}

```ts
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
```

### QueueSnapshot {#root-QueueSnapshot}

```ts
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
  readonly rejections: Readonly<{
    queueFull: number;
    bytesFull: number;
    stopping: number;
  }>;
  readonly queueWait: Readonly<{
    count: number;
    totalMs: number;
    maxMs: number;
  }>;
}
```

### ReadonlyQQClient {#root-ReadonlyQQClient}

```ts
export interface ReadonlyQQClient {
  readonly appId: string;
  readonly getSelf: QQClient['getSelf'];
  readonly getGroupInfo: QQClient['getGroupInfo'];
  readonly getGroupBotState: QQClient['getGroupBotState'];
  /** Cancel outstanding work and release the account. Safe to call repeatedly. */
  close(): Promise<void>;
}
```

### ReadonlyQQClientOptions {#root-ReadonlyQQClientOptions}

```ts
export type ReadonlyQQClientOptions = Pick<BotOptions, 'appId' | 'secret' | 'api'>;
```

### ReadonlyQQClients {#root-ReadonlyQQClients}

```ts
export interface ReadonlyQQClients {
  /** Unknown accounts and closed collections return undefined. Safe to pass as a callback. */
  readonly clientFor: (appId: string) => ReadonlyQQClient | undefined;
  close(): Promise<void>;
}
```

### recordPostgresGroupDeparture {#root-recordPostgresGroupDeparture}

```ts
export declare function recordPostgresGroupDeparture(
  client: ClientBase,
  options: PostgresIdentityOptions,
  target: GroupTarget,
  leftAt: number,
): Promise<GroupDeparture>;
```

### recordPostgresGroupPresence {#root-recordPostgresGroupPresence}

```ts
export declare function recordPostgresGroupPresence(
  client: ClientBase,
  options: PostgresIdentityOptions,
  target: GroupTarget,
  checkedAt: number,
): Promise<boolean>;
```

### ReplyReference {#root-ReplyReference}

```ts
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
```

### RequestOptions {#root-RequestOptions}

```ts
export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
```

### resolveMentions {#root-resolveMentions}

```ts
export declare function resolveMentions(
  mentions: readonly MessageMention[],
  args: readonly string[],
): MentionResolution;
```

### Rest {#root-Rest}

```ts
export declare const Rest: (options?: RestOptions) => ParameterDecorator;
```

### RestOptions {#root-RestOptions}

```ts
export interface RestOptions {
  name?: string;
  description?: string;
}
```

### RetryOptions {#root-RetryOptions}

```ts
export interface RetryOptions {
  initialAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}
```

### Role {#root-Role}

```ts
export declare const Role: () => ParameterDecorator;
```

### Route {#root-Route}

```ts
export declare const Route: () => ParameterDecorator;
```

### selectAttachments {#root-selectAttachments}

```ts
export declare function selectAttachments(
  attachments: readonly Attachment[],
  options?: AttachmentSelectionOptions,
): AttachmentSelectionResult;
```

### SendOptions {#root-SendOptions}

```ts
export interface SendOptions extends RequestOptions {
  reply?: ReplyReference;
  priority?: OutboundPriority;
  passive?: PassiveReuseMode;
  ttlMs?: number;
}
```

### SendResult {#root-SendResult}

```ts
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
```

### SendTarget {#root-SendTarget}

```ts
export type SendTarget =
  | BotTarget
  | {
      readonly scene: 'group';
      readonly groupId: string;
      readonly appId?: never;
    };
```

### Slot {#root-Slot}

```ts
export declare const Slot: (name: string, options: SlotOptions) => ParameterDecorator;
```

### SlotOptions {#root-SlotOptions}

```ts
export type SlotOptions = ParameterDescription & {
  default?: string;
  /** Pure synchronous conversion after text checks; defaults are normalized once at bootstrap. */
  normalize?: (text: string) => string;
} & (
    | {
        choices: readonly string[];
        match?: (text: string) => boolean;
      }
    | {
        match: (text: string) => boolean;
        choices?: readonly string[];
      }
  );
```

### SqliteDatabase {#root-SqliteDatabase}

```ts
export declare abstract class SqliteDatabase {
  /** Framework-owned; do not call raw.close(). */
  abstract readonly raw: DatabaseSync;
  abstract readonly path: string;
  abstract transaction<T>(run: (db: DatabaseSync) => T): T;
}
```

### SqliteDatabaseOptions {#root-SqliteDatabaseOptions}

```ts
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
```

### text {#root-text}

```ts
export declare const text: (content: string) => TextMessage;
```

### TextMessage {#root-TextMessage}

```ts
export interface TextMessage {
  readonly kind: 'text';
  readonly content: string;
}
```

### TransportOptions {#root-TransportOptions}

```ts
export type TransportOptions = WsTransportOptions | WebhookTransportOptions;
```

### Type {#root-Type}

```ts
export type Type<T = object> = new (...args: any[]) => T;
```

### UploadedImage {#root-UploadedImage}

```ts
export interface UploadedImage {
  readonly kind: 'uploaded-image';
  readonly appId: string;
  readonly apiOrigin: string;
  readonly target: MessageTarget;
  readonly fileInfo: string;
  readonly fileUuid?: string;
  readonly expiresAt?: number;
}
```

### UseGuards {#root-UseGuards}

```ts
export declare function UseGuards(
  ...guards: readonly InjectionToken<CanActivate>[]
): ClassDecorator & MethodDecorator;
```

### UseMiddleware {#root-UseMiddleware}

```ts
export declare function UseMiddleware(
  ...middlewares: readonly InjectionToken<ContextMiddleware>[]
): ClassDecorator & MethodDecorator;
```

### User {#root-User}

```ts
export declare const User: () => ParameterDecorator;
```

### UserAddress {#root-UserAddress}

```ts
export interface UserAddress {
  readonly appId: string;
  readonly scene: 'group' | 'private';
  readonly openid: string;
}
```

### UserAddressFilter {#root-UserAddressFilter}

```ts
export interface UserAddressFilter extends IdentityAddressFilter {
  readonly scene?: UserAddress['scene'];
}
```

### UserId {#root-UserId}

```ts
export declare const UserId: () => ParameterDecorator;
```

### UserIdentityAddress {#root-UserIdentityAddress}

```ts
export interface UserIdentityAddress extends UserAddress {
  readonly identityId: number;
  readonly unionOpenId: string;
  readonly username?: string;
}
```

### UserInfo {#root-UserInfo}

```ts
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
```

### UsersOnly {#root-UsersOnly}

```ts
export declare function UsersOnly(
  userIds: readonly string[],
  options?: UsersOnlyOptions,
): ClassDecorator & MethodDecorator;
```

### UsersOnlyOptions {#root-UsersOnlyOptions}

```ts
export interface UsersOnlyOptions extends AccessOptions {
  /** Compare OpenIDs only in this scene when supplied. */
  scene?: 'group' | 'private';
  /** Restrict to one group; implies scene=group. */
  groupId?: string;
}
```

### ValueProvider {#root-ValueProvider}

```ts
export interface ValueProvider<T = unknown> {
  provide: InjectionToken<T>;
  useValue: T;
}
```

### VerifiedGroupIdentity {#root-VerifiedGroupIdentity}

```ts
export interface VerifiedGroupIdentity {
  readonly target: GroupTarget;
  readonly unionOpenId: string;
  /** Exact address version before the request. 'missing' is reserved for historical imports. */
  readonly changedAt: number | null | 'missing';
}
```

### verifyGroupIdentity {#root-verifyGroupIdentity}

```ts
export declare function verifyGroupIdentity(
  target: GroupTarget,
  changedAt: VerifiedGroupIdentity['changedAt'],
  clientFor: (appId: string) => Pick<QQClient, 'getGroupInfo'> | undefined,
  options?: RequestOptions,
): Promise<VerifiedGroupIdentity>;
```

### verifySqliteIdentities {#root-verifySqliteIdentities}

```ts
export declare function verifySqliteIdentities(
  db: DatabaseSync,
  scope: IdentityScope,
  checks: IdentityChecks,
): void;
```

### WebhookTransportOptions {#root-WebhookTransportOptions}

```ts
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
```

### WsTransportOptions {#root-WsTransportOptions}

```ts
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
```

## dou-bot/testing

在本地运行模块、投递模拟事件并检查处理结果的测试工具与类型。

### createMultiTestApplication {#testing-createMultiTestApplication}

```ts
export declare function createMultiTestApplication(
  root: Type,
  options?: MultiTestOptions,
): Promise<MultiTestHarness>;
```

### createTestApplication {#testing-createTestApplication}

```ts
export declare function createTestApplication(
  root: Type,
  options?: TestOptions,
): Promise<TestHarness>;
```

### MultiTestHarness {#testing-MultiTestHarness}

```ts
export interface MultiTestHarness {
  app: ApplicationContract;
  messages: readonly RecordedBotMessage[];
  mutes: readonly RecordedBotGroupMute[];
  acknowledgments: TestHarness['acknowledgments'];
  errors: TestHarness['errors'];
  enqueue(appId: string, payload: QQDispatch): TestAdmission;
  dispatch(appId: string, payload: QQDispatch): Promise<TestAdmission['status']>;
  flush(): Promise<void>;
}
```

### MultiTestOptions {#testing-MultiTestOptions}

```ts
export interface MultiTestOptions extends Omit<AppOptions, 'database' | 'bots' | 'webhook'> {
  bots?: readonly {
    appId: string;
    identityDomain?: string;
    interactions?: {
      acknowledge?: 'auto' | 'manual';
    };
  }[];
  respond?: (request: TestRequest) => Response | Promise<Response> | undefined;
}
```

### RecordedBotGroupMute {#testing-RecordedBotGroupMute}

```ts
export interface RecordedBotGroupMute extends RecordedGroupMute {
  readonly appId: string;
}
```

### RecordedBotMessage {#testing-RecordedBotMessage}

```ts
export interface RecordedBotMessage extends RecordedMessage {
  readonly appId: string;
}
```

### RecordedGroupMute {#testing-RecordedGroupMute}

```ts
export interface RecordedGroupMute {
  groupId: string;
  members: readonly QQSetMemberMuteItem[];
}
```

### RecordedMessage {#testing-RecordedMessage}

```ts
export interface RecordedMessage {
  target: MessageTarget;
  payload: QQMessagePayload;
}
```

### TestAdmission {#testing-TestAdmission}

```ts
export type TestAdmission =
  | {
      status: 'accepted' | 'duplicate';
      done: Promise<void>;
    }
  | {
      status: 'ignored' | 'overloaded' | 'stopping' | 'failed';
    };
```

### TestApplication {#testing-TestApplication}

```ts
export interface TestApplication {
  readonly diagnostics: DiagnosticsReader;
  readonly status: BotStatus;
  readonly client: QQClient;
  start(): Promise<void>;
  close(): Promise<void>;
  get<T>(
    token: InjectionToken<T>,
    options?: {
      module?: Type;
    },
  ): T;
  webhookHandler(): RequestListener;
  snapshot(): BotSnapshot;
}
```

### TestHarness {#testing-TestHarness}

```ts
export interface TestHarness {
  app: TestApplication;
  messages: readonly RecordedMessage[];
  mutes: readonly RecordedGroupMute[];
  acknowledgments: readonly {
    interactionId: string;
    code: number;
  }[];
  errors: readonly {
    error: Error;
    context: ErrorContext;
  }[];
  enqueue(payload: QQDispatch): TestAdmission;
  dispatch(payload: QQDispatch): Promise<TestAdmission['status']>;
  flush(): Promise<void>;
}
```

### TestOptions {#testing-TestOptions}

```ts
export interface TestOptions
  extends
    Omit<AppOptions, 'database' | 'bots' | 'outbound' | 'webhook'>,
    Pick<BotOptions, 'identityDomain' | 'api' | 'interactions'> {
  appId?: string;
  respond?: (request: TestRequest) => Response | Promise<Response> | undefined;
}
```

### TestRequest {#testing-TestRequest}

```ts
export interface TestRequest {
  method: string;
  url: URL;
  body: unknown;
  headers: Headers;
}
```
