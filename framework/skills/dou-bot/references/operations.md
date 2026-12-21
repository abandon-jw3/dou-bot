# 使用数据服务与运行应用

## 数据库与 ORM

`AppOptions.database` 支持两种后端：

1. **SQLite（推荐用于单机部署，基于 Node 24 内置 `node:sqlite`）**
   - 配置：`{ type: 'sqlite', path: './data/dou-bot.db' }`（也支持 `':memory:'`）；可选 `busyTimeoutMs`（默认 `5000`）、`wal`（默认 `true`）、`autoMigrate`（默认 `true`，启动时自动创建 `dou_bot_*` 框架表并自动建父目录）。
   - 设为 `autoMigrate: false` 时，需先调用 `await migrateDatabase({ type: 'sqlite', path })`。
   - 业务服务注入 `SqliteDatabase`，通过 `sqlite.raw`（原生 `DatabaseSync`）执行参数化 SQL，通过 `sqlite.transaction(db => ...)` 执行**同步**事务（禁止传入 `async` 回调，支持嵌套 `SAVEPOINT`）。不要调用 `sqlite.raw.close()`。

```ts
import { Injectable, SqliteDatabase } from 'dou-bot';

@Injectable()
export class Profiles {
  constructor(private readonly sqlite: SqliteDatabase) {}

  onModuleInit(): void {
    this.sqlite.raw.exec(
      'CREATE TABLE IF NOT EXISTS bot_profiles (app_id TEXT NOT NULL, scene TEXT NOT NULL, user_id TEXT NOT NULL, server TEXT NOT NULL, PRIMARY KEY (app_id, scene, user_id))',
    );
  }

  server(appId: string, scene: 'group' | 'private', userId: string): string | undefined {
    const row = this.sqlite.raw
      .prepare('SELECT server FROM bot_profiles WHERE app_id = ? AND scene = ? AND user_id = ?')
      .get(appId, scene, userId) as { server: string } | undefined;
    return row?.server;
  }
}
```

2. **PostgreSQL（适用于多实例共享或已有 PG 集群）**
   - 配置：`host`、`user`、`database`、`password` 必填（空密码显式传 `''`，`type?: 'postgres'` 可省略）；默认端口 5432、连接池 25、连接超时 5 秒、SQL 超时 10 秒。
   - 首次部署单独调用 `migrateDatabase(database)`。普通启动检查结构，不自动建表或迁移业务数据。
   - `database.schema` 默认 `dou_bot`，只指定框架表所在命名空间；业务表由自己的迁移管理。
   - 注入 `Database` 使用参数化 SQL；支持 node-postgres 的 ORM（如 Drizzle）可复用 `Database.pool`。不要调用 `pool.end()`，手动 `pool.connect()` 后须在 `finally` 归还。
   - `database.transaction(async client => { ... })` 内所有查询使用该 client；事务失败不自动重试，外部 HTTP 放在事务之外。

- 业务记录按 `appId`、`scene`、`userId`（群维度加 `groupId`）区分；框架保存群地址、发送归属及近 30 天群活跃成员，其余业务表、订阅与任务持久化由应用负责。
- 生产中注入与当前后端不匹配的令牌（如 SQLite 模式注入 `Database`）可能在 `AppFactory.create()` 校验依赖时就报 `DEPENDENCY`；测试夹具同时提供 `Database` 与懒加载 `:memory:` `SqliteDatabase`。

## 群活跃成员缓存（`GroupMembers`）

- 默认按账号、群和用户记录近 30 天有群消息的非机器人成员，提供 `appId`、`groupId`、`userId`、`lastActiveAt` 及可选 `username`、`displayName`（开启统一身份时另含可选 `memberNickname` 与 `nicknameUpdatedAt`）。资料未变化时默认 6 小时内抑制重复写入，`lastActiveAt` 可能早于最近一条消息。成员缓存不包含全量名单或角色，不能代替授权。
- 收到可识别的 `GROUP_MEMBER_REMOVE` 后，框架在调用业务 `@On` 前尝试移除记录。关闭同步、事件缺少群或成员 ID、数据库操作失败时，不能保证记录已删除。未开启统一身份时落库失败经 `onError` 的 `database` 阶段上报；开启统一身份后进程内立即隐藏该成员，落库失败计入 `app.snapshot().identity.degraded` 而不调用 `onError`。
- 确认账号已开通群成员事件权限。WS 默认 intents 不含退群事件，保留原有订阅并加入 `1 << 24`，例如 `transport: { type: 'ws', intents: (1 << 24) | (1 << 25) | (1 << 26) }`。Webhook 需在平台配置相应事件。
- 业务注入只读令牌 `GroupMembers`，传入群目标 `GroupTarget`（如 `ctx.target`）：
  - `list(target, { limit?, offset? })`：按最近活跃倒序分页返回有效成员；
  - `get(target, userId)`：查单个有效成员（超时或退群返回 `undefined`）；
  - `count(target)`：查有效成员数。
- 可在 `AppOptions.groupMembers` 调整 `enabled`（默认 `true`）、`ttlMs`（默认 30 天）、`refreshIntervalMs`（默认 6 小时）、`pruneIntervalMs`（默认 6 小时，`0` 关闭自动清理）、`maxCacheEntries`（默认 `50000`）。
- PostgreSQL 从旧版升级结构（如 v1/v2 升级至 v3）时，启动新版前重新运行一次 `migrateDatabase(database)` 即可平滑升级（SQLite 默认 `autoMigrate: true` 自动升级）；未满足版本要求（如 v2 开启统一身份）或身份域冲突时启动报 `DATABASE_SCHEMA`，常规连接/SQL 故障报 `DATABASE`。
- 顶层辅助函数：`inspectFrameworkSchema(snapshot)` 可在不触碰业务行和迁移的前提下根据目录快照判断框架结构状态（`'empty' | 'pending' | 'ready' | 'blocked'`）；PostgreSQL 自定义查询可用 `postgresGroupMemberProfiles(schema)` 生成只读成员资料投影 SQL（返回 `app_id`、`group_id`、`user_id`、`last_active_at`、`display_name`，由调用方过滤条件，非法 schema 名报 `CONFIG`）。

## 排查延迟与排队

| 想知道什么                     | 查看哪里                                                      |
| ------------------------------ | ------------------------------------------------------------- |
| 哪个账号可用、共享队列是否积压 | `app.snapshot()`                                              |
| 某个账号的等待、拒绝和缓存     | `app.bots.get(appId).snapshot()`                              |
| 中间件、业务或 QQ 请求哪个慢   | 开启 `diagnostics.enabled`，查看 `app.diagnostics.snapshot()` |
| 需要导出采样记录               | 启用诊断并设置正的 `traceSampleRate`，再选择回调或手动读取    |

- 先看排队、拒绝和数据库连接等待，再比较 `handler.invoke`、`context.load`、`qq.http`。
- 阶段耗时包含 I/O，不等于 CPU；P95/P99 为直方图桶上界，并行阶段不可相加。
- 诊断默认关闭。仅设置 `diagnostics: { enabled: true }` 会收集指标，追踪采样率默认为 0。本地排查可用 `diagnostics: { enabled: true, traceSampleRate: 1 }`，生产按开销调低比例。
- 用 `diagnostics.onSpans` 批量导出，或用 `app.diagnostics.takeSpans()` 取走当前缓冲区。两者共享缓冲区，避免同时消费。关注 `droppedMeasurements`、`droppedSpans`、`exportDisabled`。
- 按应用真实接口、SQL 和渲染负载调参；积压时先找瓶颈，再决定并发和队列大小。
- 日志不记录凭证、完整消息或 SQL 参数，不将用户与群列表加入观测标签。

## 部署应用

- 固定依赖和锁文件，构建后运行 JavaScript；工作目录、环境文件和启动命令使用应用自己的配置。
- PostgreSQL 或关闭自动迁移的 SQLite 在首次部署和结构升级前执行迁移。处理 SIGTERM 时等待 `app.close()`。
- 启动后检查账号状态，再验证真实收发；进程存活不等于机器人在线。
- Webhook 代理保留原始正文和签名头，公网入口使用平台接受的端口，例如 HTTPS 443。
- 重启会清空内存队列、prompt、冷却和去重；重要任务需业务持久化。
- 按本次任务已确定的环境和范围执行真实数据库、接口及 QQ 验证，方法见 [测试与排错](testing.md)。
