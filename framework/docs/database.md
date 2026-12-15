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
- 保存机器人 AppID、账号下的群 OpenID、显式发送归属及近 30 天群活跃成员（`appId`、`groupId`、`userId`、`username`、`lastActiveAt`）；不保存 Secret、Access Token、消息正文、角色快照、私聊用户、消息任务、冷却或执行去重。
- 生产模式下注入与当前后端不匹配的令牌（例如在 SQLite 模式下注入 `Database`）会在启动阶段报错；离线测试工具（`dou-bot/testing`）同时提供 `Database` 与懒加载的 `:memory:` `SqliteDatabase`。
