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
- 生产中注入与当前后端不匹配的令牌（如 SQLite 模式注入 `Database`）会在启动时报 `DEPENDENCY`；测试夹具同时提供 `Database` 与懒加载 `:memory:` `SqliteDatabase`。

## 群活跃成员缓存（`GroupMembers`）

- 默认开启，自动记录近 30 天内发送过群消息的成员 `(appId, groupId, userId, username, lastActiveAt)`（不存 `memberRole` 或私聊用户）。收到 QQ `GROUP_MEMBER_REMOVE` 事件时框架会先删除对应缓存再触发业务 `@On('GROUP_MEMBER_REMOVE')`（在 `@On` 内查询该成员已为 `undefined`）；注意需在开放平台开通群成员事件权限，且 WS 模式默认 `intents` 为 `(1 << 25) | (1 << 26)`，须显式配置 `transport: { type: 'ws', intents: (1 << 24) | (1 << 25) | (1 << 26) }`（或使用 Webhook）才会收到退群事件。
- 业务注入只读令牌 `GroupMembers`，传入群目标 `GroupTarget`（如 `ctx.target`）：
  - `list(target, { limit?, offset? })`：按最近活跃倒序分页返回有效成员；
  - `get(target, userId)`：查单个有效成员（超时或退群返回 `undefined`）；
  - `count(target)`：查有效成员数。
- 可在 `AppOptions.groupMembers` 调整 `enabled`（默认 `true`）、`ttlMs`（默认 30 天）、`refreshIntervalMs`（默认 6 小时）、`pruneIntervalMs`（默认 6 小时，`0` 关闭自动清理）、`maxCacheEntries`（默认 `50000`）。
- PostgreSQL 从旧版 `1.2.x` 升级至 `1.3.0` 时，启动新版前重新运行一次 `migrateDatabase(database)` 即可从 v1 平滑升级到 v2（SQLite 默认 `autoMigrate: true` 自动升级）。

## 排查延迟与排队

| 想知道什么                     | 查看哪里                                                                |
| ------------------------------ | ----------------------------------------------------------------------- |
| 哪个账号可用、共享队列是否积压 | `app.snapshot()`                                                        |
| 某个账号的等待、拒绝和缓存     | `app.bots.get(appId).snapshot()`                                        |
| 中间件、业务或 QQ 请求哪个慢   | 开启 `diagnostics.enabled`，查看 `app.diagnostics.snapshot()`           |
| 需要导出采样记录               | 配置 `diagnostics.onSpans`，或用 `app.diagnostics.takeSpans()` 取走采样 |

- 先看排队、拒绝和数据库连接等待，再比较 `handler.invoke`、`context.load`、`qq.http`。
- 阶段耗时包含 I/O，不等于 CPU；P95/P99 为直方图桶上界，并行阶段不可相加。
- 诊断默认关闭。启用导出时关注 `droppedMeasurements`、`droppedSpans`、`exportDisabled`。
- 按应用真实接口、SQL 和渲染负载调参；积压时先找瓶颈，再决定并发和队列大小。
- 日志不记录凭证、完整消息或 SQL 参数，不将用户与群列表加入观测标签。

## 部署应用

- 固定依赖和锁文件，构建后运行 JavaScript；工作目录、环境文件和启动命令使用应用自己的配置。
- 首次部署先执行迁移；停止时处理 SIGTERM 并等待 `app.close()`。
- 启动后检查账号状态，再验证真实收发；进程存活不等于机器人在线。
- Webhook 代理保留原始正文和签名头，公网入口使用平台接受的端口，例如 HTTPS 443。
- 重启会清空内存队列、prompt、冷却和去重；重要任务需业务持久化。
- 按本次任务已确定的环境和范围执行真实数据库、接口及 QQ 验证，方法见 [测试与排错](testing.md)。
