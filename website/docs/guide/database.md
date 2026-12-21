# 数据库（SQLite 与 PostgreSQL）

框架用于保存账号下的群地址、发送归属与近 30 天群活跃成员，并向业务服务提供共享数据库连接。从 **1.2.0** 起支持两种后端：

- **SQLite（推荐单机部署）**：基于 Node 24 内置 `node:sqlite`，单文件零外置依赖，业务注入 `SqliteDatabase`。
- **PostgreSQL（适用于多实例共享）**：共享连接池，业务注入 `Database`。

## SQLite 配置与使用

单机或 Docker 单实例部署只需指定数据库文件路径（或 `':memory:'`）：

```ts
const app = await AppFactory.create(AppModule, {
  database: { type: 'sqlite', path: './data/dou-bot.db' },
  bots: [{ appId, secret }],
});
```

| 字段          | 默认值 / 要求                                                 |
| ------------- | ------------------------------------------------------------- |
| type          | 必填，固定 `'sqlite'`                                         |
| path          | 必填，数据库文件路径或 `':memory:'`（自动创建父目录）         |
| busyTimeoutMs | 5000（锁等待毫秒数）                                          |
| wal           | true（文件库自动启用 WAL 模式；外键约束在所有模式下始终开启） |
| autoMigrate   | true（启动时自动幂等初始化 `dou_bot_*` 框架表）               |

- 如需严格显式迁移，设置 `autoMigrate: false` 并在启动前调用 `await migrateDatabase({ type: 'sqlite', path })`。
- 业务服务注入 `SqliteDatabase`，通过 `sqlite.raw`（原生 `DatabaseSync`）执行参数化 SQL，使用 `sqlite.transaction(db => ...)` 执行**同步**事务（支持嵌套 `SAVEPOINT`，禁止 `async` 回调）。不要手动调用 `sqlite.raw.close()`。
- 离线测试（`dou-bot/testing`）会自动为注入 `SqliteDatabase` 的服务提供独立的 `:memory:` 实例，并在 `app.close()` 时回收。

## PostgreSQL 首次初始化

- 准备数据库及具备建表权限的账号，在本地环境中配置连接参数。
- 执行 `migrateDatabase(database)`；[快速开始](./quick-start.md) 的入口提供 `--init-database`。
- 正常启动只检查结构，不自动建表；缺少结构时报 `DATABASE_SCHEMA`。
- 默认 schema 为 `dou_bot`，可通过 `database.schema` 指定。
- 迁移使用事务和数据库锁，可重复运行；备份与权限仍由部署环境管理。

### PostgreSQL 连接选项

| 字段                           | 默认值 / 要求                          |
| ------------------------------ | -------------------------------------- |
| type                           | 可选，`'postgres'`（缺省即走 PG）      |
| host、user、database、password | 必填；空密码明确传 `''`                |
| port                           | 5432                                   |
| schema                         | `'dou_bot'`（框架表所在 schema）       |
| max                            | 25，整个应用共用                       |
| connectionTimeoutMs            | 5000                                   |
| statementTimeoutMs             | 10000                                  |
| idleTimeoutMs                  | 30000                                  |
| ssl                            | false；远程连接按环境配置 `true` 或 CA |

框架不自动读取 PostgreSQL 环境变量；在应用入口把配置传给它。

### 查询业务数据（PostgreSQL）

服务注入 `Database`，使用参数化 SQL。以下业务表需由自己的迁移创建：

```sql
CREATE TABLE bot_profiles (
  app_id text NOT NULL,
  scene text NOT NULL,
  user_id text NOT NULL,
  server text NOT NULL,
  PRIMARY KEY (app_id, scene, user_id)
);
```

<<< @/../examples/database/profiles.service.ts

- 将服务注册到模块的 providers；调用时传入 `ctx.appId`、`ctx.scene` 和 `ctx.userId`。
- 主键包含账号和场景；不要自动合并不同场景的身份。
- 事务使用 `db.transaction(async client => { ... })`，同一事务始终使用传入的 client。
- 失败会拒绝 Promise，不自动重试事务；网络请求尽量放在事务之外。
- `db.pool` 可交给支持 node-postgres 的 ORM。手动借用连接需归还，不调用 `pool.end()`。

## 群活跃成员缓存（`GroupMembers`）

- 默认开启，自动记录近 30 天内发送过群消息的成员，查询返回 `GroupMember`（含 `appId`、`groupId`、`userId`、`lastActiveAt` 及可选 `username`、`displayName`，v3 启用统一身份后还包含 `memberNickname`、`nicknameUpdatedAt`），不存储 `memberRole` 或私聊用户。
- 业务通过注入只读令牌 `GroupMembers` 查询：`list(target, { limit?, offset? })`、`get(target, userId)`、`count(target)`；查询始终按 `ttlMs` 过滤过期记录。
- 收到 QQ `GROUP_MEMBER_REMOVE` 事件时，框架在调用业务 `@On('GROUP_MEMBER_REMOVE')` 之前自动删除对应成员缓存并同步失效进程内写节流缓存；WS 模式默认 `intents` 不含退群事件，如需接收须具备开放平台权限并显式配置 `intents: (1 << 24) | (1 << 25) | (1 << 26)`（或使用 Webhook）。
- 可通过 `AppOptions.groupMembers` 调整配置（见 [完整配置](./configuration.md#群活跃成员缓存)）：`enabled`（默认 `true`）、`ttlMs`（默认 30 天）、`refreshIntervalMs`（默认 6 小时）、`pruneIntervalMs`（默认 6 小时，`0` 关闭自动清理）、`maxCacheEntries`（默认 `50000`）。
- 存量 PostgreSQL 从旧版（v1 / v2）升级到当前版本时，启动前重新执行一次 `migrateDatabase(database)` 即可平滑升级至 v3（SQLite 默认 `autoMigrate: true` 自动完成升级，详见下方 [框架库 v3 迁移](#框架库-v3-迁移)）。

## 保存与关闭边界

- 基础数据包括机器人账号、路由、绑定与活跃群成员。启用统一身份后还会保存已确认的群聊和私聊地址及 QQ 昵称。凭据、角色和消息正文不进入身份表。
- 消息队列、去重、冷却和 prompt 仍在内存中；重启不会恢复未完成任务。
- 连接/打开失败报 `DATABASE`；未迁移、结构版本不兼容（含在 v2 库上开启 `identity.enabled: true`）、v3 缺列，或账号的 `identityDomain` / `identity.domain` 与库中已登记的 `bots.identity_domain` 冲突时均报 `DATABASE_SCHEMA`。
- 连接池等待数见 [容量监测](./capacity.md)。

## 框架库 v3 迁移

2.6.0 的 `migrateDatabase()` 将空库、v1 和 v2 显式升级到 v3，可重复执行。PostgreSQL 使用事务和迁移锁，运行时不会迁移。SQLite 默认自动迁移，关闭 `autoMigrate` 后与 PostgreSQL 一样检查版本。v2 只允许关闭统一身份后启动，v1、未知版本及缺列的 v3 均拒绝启动。

升级前备份数据库和账号配置。v3 在 `bots` 登记域，以 `users`、`user_addresses`、`groups` 及扩展的 `group_addresses` 保存长期映射。原路由和 `group_bindings` 继续有效，单独观察群成员不会产生可发送路由。`group_members` 增加名片、更新时间和退群时间。旧 username 仅用于对应群。退群后清空展示资料，按 TTL 清理防止乱序的记录。

回退应用行为时用 2.6.0 关闭 `identity.enabled` 并保留 v3。旧 2.4.0 只接受 v2。需要回退库时先保留升级后写入，单独验证备份，再由运维决定恢复方案。

### 发言、退群与显示名

- 2.5.1 的 PostgreSQL 显式迁移会为 `group_members(app_id, user_id, group_id)` 增加成员反查索引。已有 v3 库也可重新执行 `migrateDatabase()` 安装，结构版本保持 v3。应用启动时不建索引。大表建索引期间会阻塞写入，请安排维护窗口。
- 实时采集跳过全零和与地址相同的 Union ID，32 位十六进制 QQ 地址只接受同格式的 Union ID。消息的两个身份来源不一致时不据此建档或更新资料。后续可靠事件仍可补齐。已有映射不会自动改绑，原始事件保持不变。
- 首次取得 Union ID 时，按事件时间选取地址缓存与当前消息中较新的 QQ 昵称，再与统一用户资料比较。群名片仍按账号、群和成员地址分别保存。
- 启用身份和活跃成员记录时，退群会同步失效同一身份域内已确认同群同人的成员资料。缺少任一映射时只处理本地址。第一次重新发言立即持久化，迟到的退群事件会保留时间更新的发言。不同群、身份域及私聊地址互不影响。
- `GROUP_MEMBER_ADD` 可以建立身份映射。只有群消息才计入近 30 天的发言记录，重新入群需重新发言才恢复活跃资格。按钮不会更新活跃时间。
- `memberDisplayName(ctx.user)` 同时支持已补全快照和关闭统一身份时的当前事件。`GroupMembers.get/list` 也提供 `displayName`。明确清空群名片且没有可用账号昵称时，消息快照的展示名为空字符串。资料缺失时可为 `undefined`。同步网页会话时应保留两者的区别。
- 同内容的观察会更新进程内的顺序判断，仍按刷新间隔节流。用户昵称、群名片和发言时间独立比较。提交后使用事务返回的记录更新缓存。退群在写入期间立即隐藏相关资料或路由，失败时维持隐藏状态，后续发言会先补记尚未成功的成员退出。
- 若机器人离群后重新加群且由外部确认了活跃间隔，可调用 `IdentityService.invalidateGroupActivity(target)` 重置该群的进程内活跃写入节流缓存（仅在开启统一身份且账号已登记时生效，本身不创建活跃记录）。
- `inspectFrameworkSchema({schema, version, tables, columns})` 对外部管理工具返回 `empty`、`pending`、`ready` 或 `blocked`。传入带 schema 前缀的表名，以及当前 schema 内的 `表名.列名`。PostgreSQL 报表可把 `postgresGroupMemberProfiles(schema)` 作为子查询，按 app_id、group_id 和 last_active_at 限定活跃范围后读取 display_name。
