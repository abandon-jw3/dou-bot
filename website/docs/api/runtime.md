# 数据库与观测 API

## SqliteDatabase

- 当 `database.type === 'sqlite'`（或使用 `dou-bot/testing` 离线测试）时注入 `SqliteDatabase`。
- `raw` 为框架托管的 Node 24 原生 `DatabaseSync`，`path` 为文件路径或 `':memory:'`；业务不要手动调用 `raw.close()`。
- `transaction<T>(run: (db: DatabaseSync) => T): T` 执行同步事务（顶层 `BEGIN IMMEDIATE`，嵌套自动使用 `SAVEPOINT`）；传入 `async`/Promise 回调会立即回滚并抛 `HANDLER_CONTRACT`。
- 默认 `autoMigrate: true` 在启动时自动初始化或升级框架表；显式迁移调用 `migrateDatabase({ type: 'sqlite', path })`，详见 [数据库指南](../guide/database.md)。

## Database

- 当使用 PostgreSQL 模式时注入 `Database`，使用 `query<R>(sql, values?)` 执行参数化 SQL（离线测试中调用会拒绝，需业务替身）。
- `transaction(run)` 在同一连接内执行回调；失败回滚，不自动重试。
- pool 为框架管理的 node-postgres Pool；借用连接需释放，不能调用 pool.end()。
- schema 是框架表所在 schema；业务表由自己的迁移管理。
- `migrateDatabase(options)` 显式初始化或升级框架结构（同时支持 PostgreSQL 与 SQLite）；见 [数据库指南](../guide/database.md)。

## GroupMembers {#groupmembers}

| 方法                  | 返回                                    |
| --------------------- | --------------------------------------- |
| list(target, options) | Promise&lt;readonly GroupMember[]&gt;   |
| get(target, userId)   | Promise&lt;GroupMember \| undefined&gt; |
| count(target)         | Promise&lt;number&gt;                   |

- 注入只读令牌 `GroupMembers`，查询指定 `(appId, groupId)`（`GroupTarget`）下未超过 `ttlMs`（默认 30 天）的活跃发言成员。
- `list` 按 `lastActiveAt` 降序、`userId` 升序排列；`options` 支持正安全整数 `limit` 与非负安全整数 `offset`。
- 仅记录发送过群消息的成员 `(appId, groupId, userId, username?, lastActiveAt)`，不存角色或私聊用户；收到 `GROUP_MEMBER_REMOVE` 时框架在执行业务 `@On` 之前自动删除对应成员缓存。

## DiagnosticsReader

| 方法        | 返回                                             |
| ----------- | ------------------------------------------------ |
| snapshot()  | DiagnosticsSnapshot，累计阶段指标与丢弃/导出状态 |
| takeSpans() | readonly DiagnosticsSpan[]，取走当前待消费采样   |

- 从 app.diagnostics 获取，默认关闭；配置见 [性能观测](../guide/diagnostics.md)。
- metric 包含阶段、账号、处理器、计数、耗时、在途数量、结果计数与直方图。
- span 包含本地 traceId/spanId、阶段和耗时，不使用 QQ 用户或消息 ID。
- snapshot 中的桶为非累计桶；末桶代表超出上界。
- 完整字段见 [DiagnosticsOptions](./types.md#root-DiagnosticsOptions)、[DiagnosticsMetric](./types.md#root-DiagnosticsMetric)。
