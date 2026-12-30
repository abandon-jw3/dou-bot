# 创建和组织机器人项目

## 选择起点

- 新项目可在应用目录运行 `npm install --save-exact dou-bot@2.16.1`。已有项目先核对锁文件和包声明，避免未经确认升级或降级。源码工作区中的修复要等应用安装包含该修复的构建后才会生效。
- 准备配置文件（如 `config.json` 或 `.env`），填写 QQ 凭证与数据库配置：单机推荐使用内置 SQLite（`{ type: 'sqlite', path: './data/dou-bot.db' }`，零外置依赖）；多实例共享使用 PostgreSQL 并先执行 `migrateDatabase`。
- 已有项目沿用自己的目录和脚本，只添加需要的模块。

## 编译配置

- Node 24.x；配套示例使用 Node 24.21.0、TypeScript 5.9.3、ESM。
- `package.json` 设置 `"type": "module"`；TypeScript 使用 `module: "NodeNext"`。
- 开启 `experimentalDecorators`、`emitDecoratorMetadata`、`strict`。
- 相对导入写 `.ts` 时开启 `rewriteRelativeImportExtensions`；随附 `.js` 导入由 NodeNext 解析到 TypeScript 源文件。
- 用 `tsc` 编译后运行 JavaScript；直接运行 TypeScript 不能代替装饰器编译。

## 模块与服务

| 内容                       | 放在哪里                                                        |
| -------------------------- | --------------------------------------------------------------- |
| 命令、按钮、文件接收入口   | Controller，并注册到模块的 `controllers`                        |
| 查询、渲染、文件处理等业务 | Service，并注册到 `providers`                                   |
| 跨模块共享服务             | 提供方 `exports`，使用方 `imports`；基础设施可用 `global: true` |
| 启动前已就绪的配置或全局值 | `AppOptions.providers`（或模块内 Symbol 令牌、`@Inject()`）     |
| 全路由上下文准备与异常转换 | `AppOptions.middlewares` 与 `AppOptions.onHandlerError`         |

- 注入类用值导入，接口和其他类型用 `import type`。
- 基础设施模块标记 `@Module({ global: true })` 并在根模块导入一次后，其导出项对全部业务模块可见，无需重复 `imports`。
- Provider、Guard、中间件通常是共享单例；不要在字段上保存当前用户、群或 ctx。
- 可注入 `BotManager`、`MessageSender`、`GroupRoutes`、`GroupMembers`、`IdentityService`、`SqliteDatabase`（SQLite 模式）、`Database`（PostgreSQL 模式）、`LOGGER`。
- 当前账号 API 用 `ctx.client`；后台选择账号用 `BotManager`，不直接注入 `QQClient/QQApi`。

可复制 [命令模块](../assets/minimal-module.ts) 和 [对应测试](../assets/minimal-module.test.ts)。它演示服务、配置注入、权限、参数和帮助。

## 启动与关闭

下面的 `AppModule` 是应用自己的根模块；环境变量先由应用配置层检查并加载。

```ts
import { AppFactory } from 'dou-bot';
import { AppModule } from './app.module.js';

const app = await AppFactory.create(AppModule, {
  // 单机零运维推荐使用内置 SQLite；多实例共享时改为 PostgreSQL（{ host, user, database, password }）
  database: { type: 'sqlite', path: './data/dou-bot.db' },
  bots: [{ appId: config.appId, secret: config.secret }],
  commands: { invalidInput: 'reply' },
  // 可选：注入应用级配置、全局上下文中间件和统一异常钩子
  // providers: [{ provide: AppConfig, useValue: config }],
  // middlewares: [ScopeMiddleware],
  // onHandlerError: (error) => (error instanceof BusinessError ? { reply: error.message, report: false } : { reply: '操作失败，请稍后重试。' }),
});
const close = () => {
  app.close().catch(() => {
    process.exitCode = 1;
  });
};
process.once('SIGINT', close);
process.once('SIGTERM', close);
await app.start();
```

- SQLite 模式默认 `autoMigrate: true`，首次启动会自动建表；PostgreSQL 模式首次启动前需单独调用 `migrateDatabase(database)`，见 [数据库用法](operations.md#数据库与-orm)。
- `AppFactory.create()` 解析配置、校验模块依赖与路由，可能直接拒绝。把创建和启动都纳入启动错误处理。`start()` 打开数据库、创建服务并接入 QQ。
- 核对已安装 SDK 的接口地址与 QQ [调用指南](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html) 和 [凭证接口](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html)。需要使用统一地址时，在对应机器人配置 `api.baseUrl` 为 `https://api.bot.qq.com`，`api.tokenEndpoint` 为 `https://api.bot.qq.com/app/getAppAccessToken`。保留项目已有的沙箱或可信代理配置。
- 启动后可用 `app.get(Service)` 获取服务；`app.close()` 关闭整个应用，关闭后需创建新应用才能重启。

## 接入外部服务

| 时机                    | 钩子与用途                                              |
| ----------------------- | ------------------------------------------------------- |
| 数据库就绪、QQ 尚未启动 | `onModuleInit`：初始化业务资源                          |
| 可用账号就绪            | `onApplicationReady`：连接外部 WS、启动定时器           |
| 开始停止                | `onApplicationStopping`：停止新增任务，断开业务事件来源 |
| 在途工作排空后          | `onModuleDestroy`：释放资源                             |

各钩子支持异步处理；清理逻辑应能安全处理未完全启动的资源。通过 `useValue` 传入的资源由调用者管理。

从 `2.16.0` 起可注入 `BackgroundTasks`。用 `tasks.schedule('group.scan', { schedule: { intervalMs: 60000 }, run: ({ signal }) => scan(signal) })` 登记应用级任务，默认等待上轮结束再计算间隔。按日历指定 `nextAt`，不要用多个重复的定时器。重试须按业务明确判断。通过 `app.snapshot().backgroundTasks` 查看任务状态和失败次数。应用关闭时先取消计时并通知在途任务，销毁依赖前等待排空。

自定义方法装饰器可用 `bindOnInit(prototype, ServiceToken, attach)` 按所属模块绑定外部监听。所有模块初始化后调用 `attach(service, instance)`，它同步返回解绑函数。框架在销毁服务前逆序等待解绑。由实例保存监听器和在途工作，避免跨应用共享。

## 改用 Webhook

- 账号声明 `transport: { type: 'webhook' }`；应用声明 `webhook: { host: '127.0.0.1', port: 3000 }`。
- 默认回调路径是 `/qq/<AppID>`，公网入口及平台回调地址由部署环境配置。
- 自有 HTTP 服务设置 `webhook.listen: false`，挂载 `app.webhookHandler()`；先完成 `app.start()` 再接收流量。
- 代理和 HTTP 中间件需保留 URL、签名头及未读取的原始正文。
