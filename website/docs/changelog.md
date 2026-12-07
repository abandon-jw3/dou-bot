# 更新日志

## 1.4.0

新增官方群禁言查询与成员禁言能力，同时补齐双层客户端、有状态离线测试夹具、文档与技能参考：

- **群禁言查询与成员禁言（`QQClient` / `QQApi`）**：`QQClient` 新增 `getGroupMuteState`、`muteGroupMember`、`unmuteGroupMember` 与批量 `setGroupMemberMutes`（`until` 支持毫秒整数、`'30s'`/`'10m'`/`'2h'`/`'7d'` 时长字面量、`Date` 或 RFC3339 时间戳，入队前同步校验 ≤30 天与 ≤20 人上限）；`QQApi` 同步新增 1:1 底层协议方法 `getGroupMuteState` 与 `setGroupMemberMutes`。
- **有状态离线禁言模拟（`dou-bot/testing`）**：`TestHarness` 与 `MultiTestHarness` 新增 `mutes` 操作记录，并默认内置按账号与群隔离的有状态内存禁言列表，无需外置网络即可完整验证 `add` / `update` / `del` 与查询闭环（仍支持 `respond` 自定义覆盖）。

## 1.3.2

全面加固传输层安全、错误处理契约、SQLite 性能与依赖安全：

- **传输层与客户端契约加固**：Webhook 在读取请求体前先校验签名头与时间戳、限制未签名 challenge 读取上限并在 `JSON.parse` 前完成 Ed25519 验签；WebSocket 改用链式心跳定时器、区分致命关闭码与条件令牌失效；HTTP 401/11244 自动按当前令牌条件失效；消息按钮/键盘收紧字段白名单校验并深拷贝 `reply` 选项。
- **调度、异常处理与附件只读**：按钮被动提示支持带 `raw.id` 的交互事件；`onHandlerError` 彻底隔离解析期 `CommandInputError`、新增超时限制与返回值契约校验、精准支持 `report: false` 抑制，且手动回复失败时正确回滚计数；附件路由与分条筛选结果返回冻结对象。
- **持久化与性能**：SQLite 预编译并缓存全部高频 `StatementSync`；`GroupMembers` 过期清理改为后台非阻塞并在 `app.close()` 中排空，退群事件与互动事件统一优先识别 `group_id`；`GroupRoutes` 缓存改为 LRU 刷新，`CooldownStore` 支持 O(1) 早退。
- **依赖安全升级**：升级运行时依赖 `ws` 至 `8.23.1` 修复高危 DoS 漏洞，同时清理开发依赖安全告警并通过 `npm audit`。

## 1.3.1

精简 `HelpModule` 帮助输出并释放中文命令名占用：

- **强制指定命令名**：`/help <命令名>` 必须传入目标命令名，移除无参调用时列出全部命令导致群内刷屏的行为；未匹配到命令时直接返回 `未找到该命令。`。
- **移除 `帮助` 别名**：`HelpModule` 仅注册 `help`，不再占用 `帮助`，业务控制器可直接注册 `@Command('帮助')`。
- **精简 `@Slot` 用法提示**：用法行中移除 `·无序` 后缀，统一显示 `<参数名>` / `[参数名]`（详情行仍保留匹配说明）。

## 1.3.0

新增内置群活跃成员缓存（`GroupMembers`）与退群自动删除能力，默认开启并同时适配 SQLite、PostgreSQL 与离线测试：

- **默认群活跃成员缓存**：自动记录近 30 天内发送过群消息的成员 `(appId, groupId, userId, username, lastActiveAt)`，不存 `memberRole` 或私聊用户；进程内有界 LRU 写节流，查询直读持久化层以保证多实例一致。
- **纯只读 `GroupMembers` 依赖注入令牌**：业务服务可注入 `GroupMembers`，通过 `list(target, { limit?, offset? })`、`get(target, userId)`、`count(target)` 查询有效成员，并支持 `AppOptions.groupMembers` 调整开关、TTL、刷新/清理间隔与缓存上限。
- **退群自动删除与平滑迁移**：框架层自动处理 `GROUP_MEMBER_REMOVE` 事件删除对应成员缓存并失效写节流（不阻断业务 `@On('GROUP_MEMBER_REMOVE')`）；数据库结构升级至 `v2`，支持存量 `v1`（SQLite 自动迁移、PostgreSQL 运行 `migrateDatabase`）平滑升级。

## 1.2.0

新增基于 Node 24 内置 `node:sqlite` 的单机持久化后端，与 PostgreSQL 双引擎并存且 100% 向后兼容：

- **SQLite 后端**：`AppOptions.database` 支持 `{ type: 'sqlite', path, busyTimeoutMs?, wal?, autoMigrate? }`（兼容文件库与 `:memory:`），自动创建父目录、始终开启外键约束、文件库默认启用 WAL，并默认自动幂等初始化 `dou_bot_*` 框架表。
- **`SqliteDatabase` 依赖注入令牌**：业务服务可注入 `SqliteDatabase` 获取框架托管的原生 `DatabaseSync`（`.raw`）与同步事务封装（`.transaction()`，支持嵌套 `SAVEPOINT` 并拒绝 `async` 回调）。
- **统一迁移与离线测试支持**：`migrateDatabase()` 同时支持 PostgreSQL 与 SQLite；`dou-bot/testing` 懒加载提供独立 `:memory:` `SqliteDatabase`，无需外置数据库即可完整测试业务 SQL。

## 1.1.0

面向大型多模块机器人应用的开发体验与架构精简升级：

- **按钮被动回复与模式路由**：`ButtonContext.reply()` 与 `@OnButton` 返回值支持基于 `event_id` 的被动回复；`@OnButton` 支持 `string | RegExp | readonly string[]`；`@Command` 支持 `string | readonly string[]`；新增 `@Route()` 注入当前命中的规范命令名或按钮 ID。
- **全局异常钩子**：`AppOptions.onHandlerError` 统一拦截命令、按钮和附件处理器异常，可按错误类型决定用户回复文案与是否上报。
- **参数绑定顺序优化**：`@Slot()` 先于 `@Arg()` 与 `@Rest()` 匹配，剩余位置参数可直接按 `@Arg(0)` 取值。
- **全局模块与应用级扩展**：新增 `@Module({ global: true })`、`AppOptions.providers` 与 `AppOptions.middlewares`，消除基础设施模块重复导入和静态配置单件。

## 1.0.0

首个正式版本，提供面向 QQ 官方群聊和私聊的轻量 TypeScript 机器人框架：

- **模块与依赖注入**：`@Module`、`@Controller`、`@Injectable`、`@Inject` 与应用生命周期钩子。
- **多机器人与双接入**：`AppFactory` 创建共享业务应用，支持单/多账号分别使用 WebSocket 或 Webhook，提供 `BotManager`、`MessageSender`、`GroupRoutes` 与共享 PostgreSQL 连接池及显式迁移 `migrateDatabase`。
- **命令与参数**：位置参数 `@Arg`、无序槽位 `@Slot`（支持同步 `normalize`）、长短选项 `@Option`、`@Rest`、完整分词 `@Args`、自定义前缀与自动帮助 `HelpModule`。默认忽略未声明消费的普通余参。
- **附件与身份**：`@Images` / `@Attachments` 同条附件校验、`selectAttachments` 分条筛选、`@OnAttachment` 自动路由；`@User`、`@UserId`、`@Group`、`@GroupId`、`@Role` 注入冻结身份快照。
- **权限、中间件与多轮对话**：模块/类/方法三级 Guard 与内置限制装饰器、调用冷却 `@Cooldown`、上下文中间件 `@UseMiddleware` / `@ContextValue`、`ctx.prompt()` 多轮输入。
- **消息与按钮**：文字、图片、原始 Markdown 与内联键盘按钮，支持 `keyboard(btns, 4)` / `keyboard(btns, [2, 3])` 自动分行布局。
- **可靠性与观测**：入站/出站有界并发与字节预算、异步 Webhook Ed25519 验签与挑战签名、优雅停机排空、`app.snapshot()` 容量快照与可选阶段性能观测 `app.diagnostics`。
- **离线测试**：`dou-bot/testing` 提供单账号与多账号离线测试夹具。

## 使用前了解

- 运行环境要求 Node.js `>=24.0.0 <25`（推荐 24.21.0），持久化支持内置 SQLite 或 PostgreSQL。
- 消息和按钮权限取决于 QQ 账号配置；角色缺失时拒绝受角色限制的操作。
- 群地址、显式归属与近 30 天群活跃成员持久化到数据库；消息任务、对话、冷却和去重保存在内存中，不跨进程重启保留，关键业务需自行保证持久化与幂等。
