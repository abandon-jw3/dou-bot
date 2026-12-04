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

- 默认开启，自动记录近 30 天内发送过群消息的成员 `(appId, groupId, userId, username, lastActiveAt)`，不存储 `memberRole` 或私聊用户。
- 业务通过注入只读令牌 `GroupMembers` 查询：`list(target, { limit?, offset? })`、`get(target, userId)`、`count(target)`；查询始终按 `ttlMs` 过滤过期记录。
- 收到 QQ `GROUP_MEMBER_REMOVE` 事件时，框架在调用业务 `@On('GROUP_MEMBER_REMOVE')` 之前自动删除对应成员缓存并同步失效进程内写节流缓存；WS 模式默认 `intents` 不含退群事件，如需接收须具备开放平台权限并显式配置 `intents: (1 << 24) | (1 << 25) | (1 << 26)`（或使用 Webhook）。
- 可通过 `AppOptions.groupMembers` 调整配置（见 [完整配置](./configuration.md#群活跃成员缓存)）：`enabled`（默认 `true`）、`ttlMs`（默认 30 天）、`refreshIntervalMs`（默认 6 小时）、`pruneIntervalMs`（默认 6 小时，`0` 关闭自动清理）、`maxCacheEntries`（默认 `50000`）。
- 存量 PostgreSQL 从 `1.2.x` 升级至 `1.3.0` 时，启动新版前重新执行一次 `migrateDatabase(database)` 即可平滑升级至 v2（SQLite 默认 `autoMigrate: true` 自动完成升级）。

## 保存与关闭边界

- 框架保存 AppID、群 OpenID、显式归属及近 30 天群活跃成员；不保存 Secret、Token、角色快照、私聊用户或消息正文。
- 消息队列、去重、冷却和 prompt 仍在内存中；重启不会恢复未完成任务。
- 连接/打开失败报 `DATABASE`；结构版本不兼容报 `DATABASE_SCHEMA`。
- 连接池等待数见 [容量监测](./capacity.md)。
