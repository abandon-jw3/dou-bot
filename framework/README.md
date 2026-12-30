# dou-bot

一个轻量化的 TypeScript 机器人框架，面向 QQ 官方群聊和私聊，支持 WebSocket 与 Webhook。

**2.16.1** 缺少有效群地址时，群身份核验允许使用原账号重试。群资料和权限同步固定调用时的地址，避免排队期间修改目标导致重复请求或写错群。无需迁移数据库。

**2.16.0** 提供只读客户端 `getSelf()`、应用内的监听器绑定和后台任务调度。注入 `BackgroundTasks` 注册任务，从 `app.snapshot().backgroundTasks` 查看执行、失败、重试和停机排空状态。未注册任务时不创建计时器。数据库沿用 v3。

**2.15.0** 提供消息提及解析、QQ 原生标签构造、指令回填编码、`@OnMessage` 消息观察和事件快照。原有 `@On` 与原始载荷继续可用，数据库沿用 v3。

**2.14.0** 新增 `createReadonlyQQClient` 和 `createReadonlyQQClients`。脚本可按原账号核验群资料和机器人权限，无需创建应用、连接消息通道或开启数据库。详见[只读 QQ 客户端](https://abandon-jw3.github.io/dou-bot/guide/events.html#readonly-qq-client)。

**2.13.0** 新增可选的 `GroupSyncModule`，同一应用内按机器人和群合并查询，分接口限频，处理群资料缓存、权限快照与事件顺序。默认使用内存，可接入业务事务，无需迁移数据库。详见[群资料与机器人权限同步](https://abandon-jw3.github.io/dou-bot/guide/events.html#group-sync)。

**2.12.0** 提供 `classifyQQError` 和 `classifyQQResponse`，按 QQ 操作区分限频、离群、权限、资料不完整和发送结果未确认。保留 `QQApiError` 和 `GroupIdentityError`，无需数据库迁移。详见 [QQ 接口错误分类](https://abandon-jw3.github.io/dou-bot/api/errors.html#qq-error-classification)。

**2.11.0** 支持 [PostgreSQL 同域历史查询、成员活动与退群记录、映射核查和离线快照锁](https://abandon-jw3.github.io/dou-bot/guide/identity.html#domain-identity)。数据库沿用 v3。在线授权和投递仍需核对原账号及入口。

**2.10.0** 支持按原地址批量查询统一用户和群、按统一编号跨机器人反查地址，以及在调用方的 PostgreSQL 或 SQLite 事务内复核身份。数据库沿用 v3。用法与升级要求见[批量查询与事务复核](https://abandon-jw3.github.io/dou-bot/guide/identity.html#batch-identity)。自定义 `IdentityService` 实现需补齐四个批量查询方法。

**2.9.0** 通过 `ctx.groupLifecycle` 提供与存储一致的入群、退群时间。`IdentityService` 支持原账号群资料核验、解除原入口绑定和恢复在群状态。应用可以在自己的 PostgreSQL 事务中使用相同的写入规则。框架数据库沿用 v3。详见[群身份核验与退群](https://abandon-jw3.github.io/dou-bot/guide/identity.html#group-lifecycle)。

**2.8.0** 新增 `GroupRoutes.learn(target, expected?)`。业务核验入群后可以登记当前账号的群地址，无需等到第一条群消息，也不会改变已指定的发送账号。统一身份模式可同时核对群身份和本次入群时间，详见[多机器人指南](https://abandon-jw3.github.io/dou-bot/guide/multi-bot.html#入群后学习路由)。

**2.7.1** 防止迟到事件重新关联已退群并解绑的地址。外部核实群身份后，可调用 `IdentityService.invalidateGroupActivity()` 清除该入口的群身份缓存。

**2.7.0** 的 `getGroupBotState()` 增加可选的 `adminPermissions`，用于核对群主授权的移除成员、撤回他人消息和 @全体成员权限。权限快照缺失或为空时应重新查询。

从 2.5.1 升级无需额外迁移数据库。自行实现 `QQClient` 或 `QQApi` 的项目请补齐 `getGroupInfo()`。按钮事件缺少 `event_id` 时，`onHandlerError` 返回的提示将尝试主动发送，受主动消息权限和额度限制。

## 功能

| 功能         | 用法                                                                                                                                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 多机器人     | 一个应用共享业务服务，每账号独立连接与主动限流（默认 55/分钟）、群被动窗口自动复用及 `MessageSender.broadcast()`；[指南](https://abandon-jw3.github.io/dou-bot/guide/multi-bot.html)                                                                     |
| 命令与参数   | Arg、Slot（先于 Arg）、Option、Rest、Route、多命令名与自动帮助；[指南](https://abandon-jw3.github.io/dou-bot/guide/parameters.html)                                                                                                                      |
| 原始事件     | `@On('事件名')` 监听指定事件，`@On('*')` [监听所有进入分发的事件](#监听原始事件)                                                                                                                                                                         |
| 按钮回调     | `@OnButton(string \| RegExp \| string[])`，直接返回消息或 `ctx.reply()` 被动回复（`event_id`）                                                                                                                                                           |
| 图片与文件   | 同条图片、追问收附件、自动处理上传；[指南](https://abandon-jw3.github.io/dou-bot/guide/attachments.html)                                                                                                                                                 |
| 消息按钮     | `keyboard(btns, 4)` 每行最多 4 个；`keyboard(btns, [2, 3])` 首行 2 个、后续每行最多 3 个                                                                                                                                                                 |
| 用户与群信息 | User、UserId、Group、GroupId、Role；[指南](https://abandon-jw3.github.io/dou-bot/guide/identity.html)                                                                                                                                                    |
| 权限与冷却   | 内置限制、自定义 Guard、调用频率；[指南](https://abandon-jw3.github.io/dou-bot/guide/access.html)                                                                                                                                                        |
| 群管理与状态 | [查询群资料](https://abandon-jw3.github.io/dou-bot/guide/events.html#查询群基本信息)、[监听群设置变更](https://abandon-jw3.github.io/dou-bot/guide/events.html#监听群设置变更)、查询机器人在群状态（`getGroupBotState`）与禁言状态、单人或批量禁言与解禁 |
| 多轮对话     | 等待下一条输入，支持超时与取消；[指南](https://abandon-jw3.github.io/dou-bot/guide/prompts.html)                                                                                                                                                         |
| 上下文与模块 | 全局模块、`AppOptions.providers/middlewares/onHandlerError`；[指南](https://abandon-jw3.github.io/dou-bot/guide/context.html)                                                                                                                            |
| 数据库       | SQLite（内置）与 PostgreSQL、群地址路由、近 30 天群活跃成员（`GroupMembers`）；[指南](https://abandon-jw3.github.io/dou-bot/guide/database.html)                                                                                                         |
| 运行监测     | 有界队列、取消、排空和容量快照；[指南](https://abandon-jw3.github.io/dou-bot/guide/capacity.html)                                                                                                                                                        |
| 阶段性能     | 可选耗时指标、采样执行链和有界导出；[指南](https://abandon-jw3.github.io/dou-bot/guide/diagnostics.html)                                                                                                                                                 |

## 运行第一个机器人

准备 Node.js **24.21.0**、QQ AppID 和 AppSecret，以及数据库（单机部署可用内置 SQLite，多实例共享使用 PostgreSQL）。在新的 ESM TypeScript 项目中安装 SDK：

```sh
mkdir my-qq-bot && cd my-qq-bot
npm init -y
npm install --save-exact dou-bot@2.16.1
```

在项目根目录创建 `.env`，填写 QQ 与数据库配置（使用 SQLite 时可省略 PostgreSQL 项，直接传入 `database: { type: 'sqlite', path: './data/dou-bot.db' }`）：

```dotenv
QQ_APP_ID=your-qq-app-id
QQ_APP_SECRET=your-qq-app-secret
DATABASE_HOST=127.0.0.1
DATABASE_PORT=5432
DATABASE_USER=bot
DATABASE_NAME=bot
DATABASE_PASSWORD=your-database-password
```

- PostgreSQL 首次运行或升级框架表前需先调用 `migrateDatabase(database)`，普通启动不自动迁移；SQLite 默认 `autoMigrate: true`，启动时自动初始化并迁移框架表。
- 私聊发送 `/hello 小明`，机器人回复“你好，小明！”。群聊先 @机器人。
- 生产环境用 `npm run build`、`npm start`。SDK 最低支持 Node 24.0.0，推荐 24.21.0。

## 添加指令

创建控制器 `src/bot.controller.ts`：

```ts
import { Arg, Command, Controller } from 'dou-bot';

@Controller()
export class BotController {
  @Command('hello')
  hello(@Arg(0) name = '朋友'): string {
    return `你好，${name}！`;
  }
}
```

- Command 注册指令；Arg 读取参数；返回字符串自动回复。
- 新增控制器时，在 AppModule 的 controllers 中注册。
- 业务组织与完整入口见 [快速开始](https://abandon-jw3.github.io/dou-bot/guide/quick-start.html)。

## 监听原始事件

在已注册的控制器中添加以下方法，从 `dou-bot` 导入 `On`、`Ctx` 和类型 `QQEventContext`。

```ts
@On('*')
observe(@Ctx() ctx: QQEventContext): void {
  console.debug(ctx.eventName);
}
```

框架先调用精确监听器，再调用通配监听器，然后执行匹配的业务处理器。只有单独的 `*` 具有通配含义。`ctx.raw.d` 默认为 `unknown`，读取前需检查结构。通配监听不会扩大 QQ 订阅范围，也不会再次收到已去重的事件或被 `prompt` 接收的回答。

## 主动发送与账号选择

- 处理消息时返回内容或调用 `ctx.reply()`，由来源机器人回复。
- 外部 WS、定时任务使用 `MessageSender` 或 `BotManager`。
- 保存完整的 `ctx.target`，包含 `appId`、场景和 OpenID。
- 同一真实群在不同机器人下的 groupId 不同，不能互换使用。
- 具体调用方式见 [多机器人指南](https://abandon-jw3.github.io/dou-bot/guide/multi-bot.html)。

## Webhook

在 `AppFactory.create()` 中为账号配置 `transport: { type: 'webhook' }`，并在应用级 `webhook` 中设置共享监听地址（框架不自动读取环境变量）：

```ts
const app = await AppFactory.create(AppModule, {
  database,
  bots: [
    {
      appId: process.env.QQ_APP_ID!,
      secret: process.env.QQ_APP_SECRET!,
      transport: { type: 'webhook' },
    },
  ],
  webhook: { host: '127.0.0.1', port: 3000 },
});
```

- 默认回调路径为 `/qq/<AppID>`，公网 HTTPS 由部署环境提供。
- 自有 HTTP 服务使用 `webhook: { listen: false }` 和 `app.webhookHandler()`。
- 代理需保留原始请求体与签名头；先完成 `app.start()` 再接入流量。

## 离线测试

```ts
import { createMultiTestApplication } from 'dou-bot/testing';
import { AppModule } from './app.module.ts';

const h = await createMultiTestApplication(AppModule, { bots: [{ appId: 'demo' }] });
await h.app.start();
try {
  await h.dispatch('demo', {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'm', content: '/hello 小明', author: { user_openid: 'u' } },
  });
  console.log(h.messages);
} finally {
  await h.app.close();
}
```

- 测试入口模拟 QQ 网络和框架持久化；业务 SQL、外部请求由自己的测试依赖替换。
- 账号、群地址与绑定、近 30 天群活跃成员（`GroupMembers`）及开启统一身份后的跨账号映射持久化到 SQLite 或 PostgreSQL；消息任务、去重、冷却和 prompt 仍在内存中。
- 重要业务自行保证持久化与幂等，异步操作配合取消信号。

完整指南、API 参考与可运行示例见 [在线用户文档](https://abandon-jw3.github.io/dou-bot/)。

SDK 和技能采用 [MIT](LICENSE)，上游声明见 [NOTICE](NOTICE)。
