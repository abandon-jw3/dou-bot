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

## 框架结构检查与报表辅助

从 `dou-bot` 导入，供外部迁移工具和 PostgreSQL 报表查询使用：

- `inspectFrameworkSchema(snapshot: FrameworkSchemaSnapshot): 'empty' | 'pending' | 'ready' | 'blocked'`：仅根据元数据快照（`{ schema, version, tables, columns }`，其中 `tables` 为 `<schema>.<table>`、`columns` 为 `<table>.<column>`）判断框架库状态，不改动表数据也不执行迁移。空库返回 `'empty'`，可升级的 v1/v2 返回 `'pending'`，符合当前 v3 结构返回 `'ready'`，未知版本或缺列/冲突返回 `'blocked'`。
- `postgresGroupMemberProfiles(schema: string): string`：校验 PostgreSQL schema 名称（非法时抛 `CONFIG`）并返回只读 SQL `SELECT` 投影（自动过滤 `removed_at IS NULL` 并合并统一身份昵称），包含 `app_id`、`group_id`、`user_id`、`last_active_at` 与 `display_name`。作为子查询使用时由调用方按 `app_id`、`group_id`、`last_active_at` 过滤活跃范围。

## GroupMembers {#groupmembers}

| 方法                   | 返回                                    |
| ---------------------- | --------------------------------------- |
| list(target, options?) | Promise&lt;readonly GroupMember[]&gt;   |
| get(target, userId)    | Promise&lt;GroupMember \| undefined&gt; |
| count(target)          | Promise&lt;number&gt;                   |

- 注入只读令牌 `GroupMembers`，查询指定 `(appId, groupId)`（`GroupTarget`）下未超过 `ttlMs`（默认 30 天）的活跃发言成员。
- `list` 按 `lastActiveAt` 降序、`userId` 升序排列；`options` 可选，支持整数 `limit`（`1～2147483647`）与整数 `offset`（`0～2147483647`）。
- 仅记录发送过群消息的非机器人成员 `(appId, groupId, userId, username?, memberNickname?, nicknameUpdatedAt?, displayName?, lastActiveAt)`，其中 `displayName` 按 `memberDisplayName` 规则派生（优先群名片，其次 QQ 昵称），不存角色或私聊用户。
- 收到 `GROUP_MEMBER_REMOVE` 时，框架在执行业务 `@On` 之前自动删除对应成员缓存；启用统一身份（`identity.enabled: true`）后，还会写入 `removed_at` 墓碑防止乱序覆盖，并在同一身份域内已确认同群同人的其他机器人账号下同步移除该成员记录。

## IdentityService {#identityservice}

通过内置服务 `IdentityService` 查询[统一身份](../guide/identity.md)。2.9.0 增加[群身份核验与退群](../guide/identity.md#group-lifecycle)和 PostgreSQL 事务接口。

2.11.0 增加 [PostgreSQL 全域查询、历史核查与离线快照锁](../guide/identity.md#domain-identity)。`postgresIdentityDomainSources` 和 `postgresIdentityAuditSources` 只接受 `schema` 和 `domain`，要求显式指定共享域。仅离线事务使用 `lockPostgresIdentitySnapshot`。

2.10.0 增加[批量查询、跨账号反查和事务复核](../guide/identity.md#batch-identity)。批量接口直接查询存储，不向 QQ 发请求。SQLite 使用当前连接的事务快照。

| 方法                                   | 返回                                                          | 行为                                                                                   |
| -------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| getUser(appId, scene, openid)          | Promise&lt;UserInfo \| undefined&gt;                          | 查询已确认的统一用户快照；关闭统一身份或未确认时返回 `undefined`                       |
| getGroup(appId, openid)                | Promise&lt;GroupInfo \| undefined&gt;                         | 查询已确认且未停用的统一群快照；关闭统一身份或未确认时返回 `undefined`                 |
| getUserAddresses(identityId)           | Promise&lt;readonly UserAddress[]&gt;                         | 返回同域下当前应用已登记的用户地址（`appId`、`scene`、`openid`）；关闭时返回 `[]`      |
| getGroupAddresses(identityId)          | Promise&lt;readonly GroupTarget[]&gt;                         | 返回同域下当前应用仍活跃且未挂起的群地址；关闭时返回 `[]`                              |
| getUsers(addresses)                    | Promise&lt;readonly (UserIdentityAddress \| undefined)[]&gt;  | 按原账号、场景、用户地址逐项匹配                                                       |
| getGroups(targets)                     | Promise&lt;readonly (GroupIdentityAddress \| undefined)[]&gt; | 按原账号和群地址逐项匹配，排除非活跃和挂起的入口                                       |
| getUserAddressesByIds(ids, filter?)    | Promise&lt;readonly UserIdentityAddress[]&gt;                 | 按内部编号反查，可选 `appIds`、`scene`                                                 |
| getGroupAddressesByIds(ids, filter?)   | Promise&lt;readonly GroupIdentityAddress[]&gt;                | 按内部编号反查活跃群地址，可选 `appIds`                                                |
| confirmGroup(target, options?)         | Promise&lt;ConfirmedGroupIdentity&gt;                         | 原账号查询群资料，按入群版本登记映射                                                   |
| recordGroupDeparture(target, leftAt)   | Promise&lt;GroupDeparture&gt;                                 | 仅解绑和停用原入口，返回可选的原身份编号                                               |
| recordGroupPresence(target, checkedAt) | Promise&lt;boolean&gt;                                        | 新的在群证据是否恢复了已停用且未绑定的地址                                             |
| invalidateGroupActivity(target)        | void                                                          | 在外部确认活跃记录存在空洞后重置该群活动写节流缓存（仅开启统一身份时生效，不写新记录） |

- `memberDisplayName(user: Pick<UserInfo, 'displayName' | 'memberNickname' | 'username'>): string | undefined`：返回展示用名称；若已存在 `displayName`（含显式清空得到的 `''`）则直接返回，否则依次取非空 `memberNickname`、`username`，均缺失时返回 `undefined`，兼容开启与关闭统一身份的场景。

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
