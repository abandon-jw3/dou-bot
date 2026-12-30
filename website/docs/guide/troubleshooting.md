# 错误与排查

按错误阶段排查，结合日志、`onError`、`onHandlerError` 和 `app.snapshot()` 查看原因。

| 现象                         | 优先检查                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 启动即 CONFIG                | 必填配置、字段名、互斥的 transport 字段、资源容量关系                                                                          |
| DEPENDENCY                   | 服务是否 Injectable、是否注册、imports/exports/global、接口是否有 Inject 令牌、数据库后端令牌是否匹配                          |
| ROUTE_CONFLICT               | 命令名或别名重复，是否和 HelpModule 的 help 冲突                                                                               |
| 有连接但命令无响应           | 前缀、Controller 注册、`commands.invalidInput`（默认 `report` 不回输入提示）、Guard 是否静默拒绝、平台投递权限                 |
| 群里不 @ 无响应              | 先 @机器人重试，再确认该账号是否有普通群消息投递权限                                                                           |
| Slot / 选项输入报错          | 词表是否包含该词、是否重复或歧义、必填是否缺失；启用结构化参数后裸 `-x`/`--opt` 会按未知选项报错（普通文本加引号或放 `--` 后） |
| 管理员命令拒绝               | 当前事件有没有 member_role，是否为精确的 admin/owner；不要用 QQ 号推测角色                                                     |
| 按钮点击已确认却没有业务消息 | ACK 仅表示收到；检查回调 ID、data、Guard；被动回复检查事件是否有 `event_id`，主动 `ctx.send` 检查平台普通发送权限              |
| prompt 看似卡住              | 是否 await、同用户是否已有等待、QQ 是否投递回答、测试是否错误地先 await dispatch                                               |
| Webhook 验签失败             | Secret、`X-Bot-Appid` 请求头、原始请求体与 `Content-Encoding`、签名头、URL、时间偏差和代理行为                                 |
| 关闭超时                     | 销毁钩子、业务外部请求和未配合 signal 的异步任务                                                                               |

- HANDLER_CONTRACT：检查是否在 `ctx.reply()` / `ctx.prompt()` 后又返回了消息值、`@On` 是否返回了非 `undefined`、`@Slot` 的 `match`/`normalize` 是否抛错或返回非同步值、`SqliteDatabase.transaction` 是否传入了 `async` 回调，或是否在私聊发送了 `managers` 权限按钮。
- onHandlerError：仅拦截 `@Command`、`@OnButton`、`@OnAttachment` 在中间件、Guard、非输入绑定契约、`@ContextValue`、冷却和业务执行阶段的异常；不拦截 `PARAMETER_PARSE` 输入错误（由 `invalidInput` 控制）与 `@On` 原始观察器，且已调用 `reply()`/`prompt()` 后不再自动发送兜底回复。
- DATABASE_SCHEMA：PostgreSQL（或 `autoMigrate: false` 的 SQLite）首次运行或从旧版 v1 / v2 升级时需先显式执行 `migrateDatabase` 升级至 v3；在未升级的 v2 库上开启 `identity.enabled: true`、v3 缺列，或账号的 `identityDomain` / `identity.domain` 与库中已登记的 `bots.identity_domain` 冲突也会报此错误。
- DATABASE：检查连接、文件目录权限、SQL 超时与连接池等待。
- GroupMembers 未自动移除退群成员：确认开放平台已开通成员事件权限，且 WS 已显式配置 `intents: (1 << 24) | (1 << 25) | (1 << 26)`（或使用 Webhook）。
- ROUTE_NOT_FOUND / ROUTE_AMBIGUOUS：保存完整 BotTarget 或显式绑定群归属。
- BOT_UNAVAILABLE / degraded：查看目标账号状态；不要换用另一机器人的 OpenID。
- 持续排队：检查入站、出站、数据库及 [阶段耗时](./diagnostics.md)。

## 装饰器编译问题

- 开启 `experimentalDecorators`、`emitDecoratorMetadata`。
- 用 tsc 编译后运行，确保生成所需元数据。
- 构造注入的类使用值导入，接口配置使用 `@Inject(token)`。

## 请求失败时记录什么

- QQ 接口失败可用[操作与错误分类](../api/errors.md#qq-error-classification)排查。记录分类、状态码和必要的 traceId，避免记录含地址或参数的原始路径。
- ErrorContext：记录 phase 和处理器位置。
- 重试前判断是否可能重复操作；`pending-audit` 表示等待审核。

## 如何反馈

在 [项目 Issues](https://github.com/abandon-jw3/dou-bot/issues) 提供：

- SDK、Node.js、TypeScript 版本及接入方式。
- 最小复现代码、预期结果、实际结果和错误阶段。
- 去除 AppSecret、access_token 和真实身份数据的日志。
