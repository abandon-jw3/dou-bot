# 应用与配置 API

从 `dou-bot` 导入；配置默认值见 [配置指南](../guide/configuration.md)。

## AppFactory.create

```ts
AppFactory.create(root: Type, options: AppOptions): Promise<Application>
```

- 必须提供 database 和非空 bots；业务模块由所有账号共享。
- create 检查配置、模块图和路由声明；start 打开数据库、初始化共享服务，再连接账号。
- SQLite 模式默认 `autoMigrate: true` 自动初始化框架表；PostgreSQL 模式不自动建表，首次运行需先调用 `migrateDatabase`。

完整入口：

<<< @/../examples/hello/main.ts

## Application

| 成员                 | 用途                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| status               | created / starting / running / degraded / stopping / stopped / failed                                                                                                     |
| bots                 | BotManager，按 appId 读取账号                                                                                                                                             |
| start() / close()    | 启动与整体关闭，返回 `Promise<void>`                                                                                                                                      |
| get(token, options?) | start 成功后读取服务；options.module 指定模块                                                                                                                             |
| webhookHandler()     | 挂载到自有 Node HTTP 服务                                                                                                                                                 |
| snapshot()           | 应用入站、出站、主动出站调度（`activeOutbound`）、数据库、各账号、可选统一身份（`identity`）及[后台任务](../guide/lifecycle.md#background-tasks)（`backgroundTasks`）快照 |
| diagnostics          | 阶段指标与采样读取器                                                                                                                                                      |

- 关闭后不能重启同一个应用；单账号停止/恢复使用 BotHandle。
- Application 不提供默认 client；发送时明确账号或使用当前 ctx.client。

## BotManager / BotHandle

- `bots.list()` 返回只读账号列表，`bots.get(appId)` 读取一个账号。
- handle 提供 appId、status、client、snapshot()、start() 和 stop()。
- client 绑定该账号，可以缓存；停止期间调用失败，恢复后可继续使用。
- `ctx.client` 仅限当前执行，处理器结束后不可复用。

## Module 与 Provider

- ModuleMetadata 支持 imports、providers、controllers、exports、guards、middlewares、global。
- 设置 `global: true` 后，模块在根模块导入一次即可让导出项对全部模块可见；启动前已就绪的配置值或全局中间件也可直接通过 `AppOptions.providers` / `AppOptions.middlewares` 注册，异常可通过 `AppOptions.onHandlerError` 统一转为回复或上报决策。
- 支持类、useValue、useClass、异步 useFactory；详见 [模块](../guide/modules.md)。
- 内置令牌：BotManager、MessageSender、GroupRoutes、GroupMembers、IdentityService、Database（PG）、SqliteDatabase（SQLite）、LOGGER。
- QQClient、QQApi 不作为共享注入令牌；通过选定账号获取。
- 生命周期时机见 [生命周期](../guide/lifecycle.md)，完整声明见 [类型索引](./types.md)。

## HelpModule

- 从 `dou-bot` 导入的可选内置模块，需在模块元数据中显式 `imports: [HelpModule]` 才会启用，框架不会默认注册。
- 注册 `@Command('help', { description: '查看指定命令的用法' })`，接收必填位置参数 `@Arg(0, { name: '命令名', required: true })`，输出对应命令的用法、说明、别名与参数详情（未命中时返回 `未找到该命令。`）。
- 遵循常规命令路由冲突检查：若业务已注册名为 `help` 的主命令或别名，`AppFactory.create` 会报 `ROUTE_CONFLICT`。
