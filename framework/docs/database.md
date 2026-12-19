# 数据库（PostgreSQL 与 SQLite）

框架支持 **PostgreSQL**（多实例/生产高并发）和 Node 24 内置 **SQLite**（单机零运维，基于 `node:sqlite`）两种持久化后端，用于保存账号下的群地址与发送归属，并向业务服务提供共享连接。

## 选择数据库后端

| 场景                                   | 配置方式                                                              | 业务注入 Token   |
| -------------------------------------- | --------------------------------------------------------------------- | ---------------- |
| 单机 / Docker 单实例、零外部数据库运维 | `database: { type: 'sqlite', path: './data/dou-bot.db' }`             | `SqliteDatabase` |
| 多实例共享路由、已有 PostgreSQL 集群   | `database: { host, user, password, database }`（`type?: 'postgres'`） | `Database`       |

## SQLite 配置与使用（内置 `node:sqlite`）

- 必填：`type: 'sqlite'`、`path`（文件路径或 `':memory:'`）。
- 默认：`busyTimeoutMs: 5000`、`wal: true`（文件库自动开启 WAL 模式；外键约束在所有模式下始终开启）、`autoMigrate: true`（启动时自动幂等初始化 `dou_bot_*` 框架表；文件所在目录不存在会自动创建）。
- 如需严格显式迁移，可设置 `autoMigrate: false` 并在启动前调用 `await migrateDatabase({ type: 'sqlite', path })`。
- 若数据库中的 `dou_bot_schema_version` 与当前框架版本不兼容，无论 `autoMigrate` 真假都会报 `DATABASE_SCHEMA` 拒绝启动。

```ts
import { Injectable, SqliteDatabase } from 'dou-bot';

@Injectable()
export class Profiles {
  constructor(private readonly sqlite: SqliteDatabase) {}

  onModuleInit(): void {
    this.sqlite.raw.exec(`
      CREATE TABLE IF NOT EXISTS bot_profiles (
        app_id TEXT NOT NULL,
        scene TEXT NOT NULL,
        user_id TEXT NOT NULL,
        server TEXT NOT NULL,
        PRIMARY KEY (app_id, scene, user_id)
      )
    `);
  }

  server(appId: string, scene: 'group' | 'private', userId: string): string | undefined {
    const row = this.sqlite.raw
      .prepare('SELECT server FROM bot_profiles WHERE app_id = ? AND scene = ? AND user_id = ?')
      .get(appId, scene, userId) as { server: string } | undefined;
    return row?.server;
  }

  save(appId: string, scene: 'group' | 'private', userId: string, server: string): void {
    this.sqlite.transaction((db) => {
      db.prepare(
        `INSERT INTO bot_profiles (app_id, scene, user_id, server) VALUES (?, ?, ?, ?)
         ON CONFLICT (app_id, scene, user_id) DO UPDATE SET server = excluded.server`,
      ).run(appId, scene, userId, server);
    });
  }
}
```

- `sqlite.raw` 为 Node 原生 `DatabaseSync`，由框架负责关闭，业务不要调用 `sqlite.raw.close()`。
- `sqlite.transaction(db => ...)` 为同步事务（顶层 `BEGIN IMMEDIATE`，嵌套使用 `SAVEPOINT`），禁止传入 `async` 回调，否则立即回滚并抛出 `HANDLER_CONTRACT`。
- SQLite 面向单进程部署，不适合多实例横向扩展共享同一份文件。

## PostgreSQL 配置与迁移

- 必填：`host`、`user`、`database`、`password`。空密码需要明确传入 `''`（`type?: 'postgres'` 可省略）。
- 默认：端口 5432、连接池 25、连接超时 5 秒、SQL 超时 10 秒、空闲连接超时 30 秒。
- SSL 默认关闭；远程连接可配置 `ssl: true`，或提供 CA 配置。
- 框架默认使用独立 `dou_bot` schema，可通过 `schema` 修改。
- 配置不会自动读取其他 PostgreSQL 环境变量。

```ts
import { migrateDatabase } from 'dou-bot';
await migrateDatabase({
  host: '127.0.0.1',
  user: 'bot',
  database: 'bot',
  password: process.env.DATABASE_PASSWORD!,
});
```

迁移需单独执行。操作使用事务和数据库锁，可重复运行；不兼容的结构版本会拒绝启动。

```ts
import { Database, Injectable } from 'dou-bot';

@Injectable()
export class Profiles {
  constructor(private readonly database: Database) {}

  async server(
    appId: string,
    scene: 'group' | 'private',
    userId: string,
  ): Promise<string | undefined> {
    const result = await this.database.query<{ server: string }>(
      'SELECT server FROM bot_profiles WHERE app_id = $1 AND scene = $2 AND user_id = $3',
      [appId, scene, userId],
    );
    return result.rows[0]?.server;
  }
}
```

- 多条 SQL 的事务使用 `db.transaction(async client => { ... })`；同一事务使用同一个 client。
- 可以把 `db.pool` 交给支持 node-postgres 的 ORM，例如 Drizzle。手动 `pool.connect()` 后必须归还连接；不要调用 `pool.end()`。
- 默认连接池上限按应用计，不按机器人数量倍增。

## 群活跃成员缓存（`GroupMembers`）

- 默认开启，自动记录近 30 天内发送过群消息的成员 `(appId, groupId, userId, username, lastActiveAt)`，不存储 `memberRole` 或私聊用户。
- 业务通过注入只读令牌 `GroupMembers` 查询：`list(target, { limit?, offset? })`、`get(target, userId)`、`count(target)`；查询始终过滤超过 `ttlMs` 的记录。
- 收到 QQ `GROUP_MEMBER_REMOVE` 事件时，框架在调用业务 `@On('GROUP_MEMBER_REMOVE')` 之前自动删除对应成员缓存并同步失效进程内写节流缓存；WS 模式默认 `intents` 不含退群事件，如需接收须具备开放平台权限并显式配置 `intents: (1 << 24) | (1 << 25) | (1 << 26)`（或使用 Webhook）。
- 可通过 `AppOptions.groupMembers` 调整 `enabled`（默认 `true`）、`ttlMs`（默认 30 天）、`refreshIntervalMs`（默认 6 小时）、`pruneIntervalMs`（默认 6 小时，`0` 关闭自动清理）、`maxCacheEntries`（默认 `50000`）。

- 群或成员标识无效时保留缓存，原始事件仍可监听。启用成员缓存时，`app.bots.get(appId).snapshot().events.skippedMemberRemovals` 统计本次账号运行期间跳过的次数。首次及每满 100 次输出一次告警。

## 错误与保存范围

- `DATABASE_SCHEMA`：结构缺失、不完整或版本不支持。
- `DATABASE`：连接、认证、文件权限或查询失败。
- 基础数据包括机器人账号、路由、绑定与活跃群成员。启用统一身份后还会保存已确认的群聊和私聊地址及 QQ 昵称。凭据、角色和消息正文不进入身份表。
- 生产模式下注入与当前后端不匹配的令牌（例如在 SQLite 模式下注入 `Database`）会在启动阶段报错；离线测试工具（`dou-bot/testing`）同时提供 `Database` 与懒加载的 `:memory:` `SqliteDatabase`。

## 框架库 v3 迁移

2.5.1 的 `migrateDatabase()` 将空库、v1 和 v2 显式升级到 v3，可重复执行。PostgreSQL 使用事务和迁移锁，运行时不会迁移。SQLite 默认自动迁移，关闭 `autoMigrate` 后与 PostgreSQL 一样检查版本。v2 只允许关闭统一身份后启动，v1、未知版本及缺列的 v3 均拒绝启动。

升级前备份数据库和账号配置。v3 在 `bots` 登记域，以 `users`、`user_addresses`、`groups` 及扩展的 `group_addresses` 保存长期映射。原路由和 `group_bindings` 继续有效，单独观察群成员不会产生可发送路由。`group_members` 增加名片、更新时间和退群时间。旧 username 仅用于对应群。退群后清空展示资料，按 TTL 清理防止乱序的记录。

回退应用行为时用 2.5.1 关闭 `identity.enabled` 并保留 v3。旧 2.4.0 只接受 v2。需要回退库时先保留升级后写入，单独验证备份，再由运维决定恢复方案。

### 发言、退群与显示名

- 2.5.1 的 PostgreSQL 显式迁移会为 `group_members(app_id, user_id, group_id)` 增加成员反查索引。已有 v3 库也可重新执行 `migrateDatabase()` 安装，结构版本保持 v3。应用启动时不建索引。大表建索引期间会阻塞写入，请安排维护窗口。
- 实时采集跳过全零和与地址相同的 Union ID，32 位十六进制 QQ 地址只接受同格式的 Union ID。消息的两个身份来源不一致时不据此建档或更新资料。后续可靠事件仍可补齐。已有映射不会自动改绑，原始事件保持不变。
- 首次取得 Union ID 时，按事件时间选取地址缓存与当前消息中较新的 QQ 昵称，再与统一用户资料比较。群名片仍按账号、群和成员地址分别保存。
- 启用身份和活跃成员记录时，退群会同步失效同一身份域内已确认同群同人的成员资料。缺少任一映射时只处理本地址。第一次重新发言立即持久化，迟到的退群事件会保留时间更新的发言。不同群、身份域及私聊地址互不影响。
- `GROUP_MEMBER_ADD` 可以建立身份映射。只有群消息才计入近 30 天的发言记录，重新入群需重新发言才恢复活跃资格。按钮不会更新活跃时间。
- `memberDisplayName(ctx.user)` 同时支持已补全快照和关闭统一身份时的当前事件。`GroupMembers.get/list` 也提供 `displayName`。明确清空群名片且没有可用账号昵称时，消息快照的展示名为空字符串。资料缺失时可为 `undefined`。同步网页会话时应保留两者的区别。
- 同内容的观察会更新进程内的顺序判断，仍按刷新间隔节流。用户昵称、群名片和发言时间独立比较。提交后使用事务返回的记录更新缓存。退群在写入期间立即隐藏相关资料或路由，失败时维持隐藏状态，后续发言会先补记尚未成功的成员退出。
- `inspectFrameworkSchema({schema, version, tables, columns})` 对外部管理工具返回 `empty`、`pending`、`ready` 或 `blocked`。传入带 schema 前缀的表名，以及当前 schema 内的 `表名.列名`。PostgreSQL 报表可把 `postgresGroupMemberProfiles(schema)` 作为子查询，按 app_id、group_id 和 last_active_at 限定活跃范围后读取 display_name。
