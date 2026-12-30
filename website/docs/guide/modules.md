# 模块与依赖注入

- `@Module()`：注册控制器、服务和配置。
- `@Injectable()`：标记可注入的服务。
- 构造函数：接收已经注册的依赖。

<<< @/../examples/hello/greeting.service.ts

<<< @/../examples/hello/app.module.ts

## Module 的四个基础字段

| 字段        | 作用                             |
| ----------- | -------------------------------- |
| imports     | 引入其他模块导出的服务           |
| providers   | 注册服务、配置值或工厂           |
| controllers | 注册命令、按钮、附件和事件控制器 |
| exports     | 允许其他模块使用的 Provider 令牌 |

- 模块统一权限用 `guards`，见 [Guard 指南](./guards.md#模块统一配置)。
- 执行前的数据准备用 `middlewares`，见 [上下文中间件](./context.md)。
- 基础设施模块可声明 `global: true`，在根模块 `imports` 中引入一次后，其 `exports` 对所有业务模块可见，无需重复导入。
- 应用启动前已就绪的配置对象或全局依赖可直接通过 `AppOptions.providers` 注册到根容器。

## Provider 的几种写法

以下是模块的配置片段，令牌和服务类由业务定义：

```ts
providers: [
  QueryService,
  { provide: SETTINGS, useValue: Object.freeze({ title: '我的机器人' }) },
  { provide: Storage, useClass: FileStorage },
  {
    provide: API_ENDPOINT,
    inject: [ConfigService],
    useFactory: async (config: ConfigService) => config.endpoint(),
  },
];
```

| 写法       | 用途                                   |
| ---------- | -------------------------------------- |
| 类简写     | 注册带 `@Injectable()` 的服务          |
| useValue   | 使用已有对象；资源由调用者关闭         |
| useClass   | 为令牌指定实现类                       |
| useFactory | 根据 `inject` 中的依赖创建值，支持异步 |

- Provider 默认单例，每条消息的数据放在方法局部变量中。
- 多个机器人共用这些单例；账号、用户和群数据放在方法参数中。
- 异步工厂失败会导致应用启动失败。

## 注入配置

- 接口没有运行时值，使用 `Symbol` 令牌和 `@Inject(token)`。
- `Object.freeze()` 防止对象顶层属性被改写。
- `satisfies Settings` 检查配置类型，不创建运行时实例。

## 读取已注册服务

- 模块可注入自己的 Provider、`imports` 导入模块的导出项、`global: true` 全局模块的导出项、`AppOptions.providers` 应用级依赖及内置令牌。
- `app.get(QueryService)` 读取根模块可见的服务。
- `app.get(QueryService, { module: FeatureModule })` 指定所属模块。
- 内置注入令牌：`BotManager`、`MessageSender`、`GroupRoutes`、`GroupMembers`、`IdentityService`、`BackgroundTasks`、`Database`（PostgreSQL）、`SqliteDatabase`（SQLite）、`LOGGER`。
- 发送时明确账号；不用共享 `QQClient` 或 `QQApi` 注入，见 [多机器人](./multi-bot.md)。
- 配置、模块图和路由声明在 create 时检查；服务构造、Guard/中间件实例和钩子在 start 时验证。
- app.start() 完成后再读取业务服务。
