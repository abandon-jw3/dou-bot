# 上下文与对话结果

上下文通过 `@Ctx()` 注入。类型名称与实际路由对应，不能混用。

## 公共事件信息

- QQEventContext 提供 appId、eventName、可选 eventId、receivedAt、raw、signal、client，以及在归一化消息与按钮事件上自动附带的可选 `user?: UserInfo` 和 `group?: GroupInfo`（原始协议对象 `raw` 保持不变）。
- 2.9.0 起，机器人入群、退群时的 `groupLifecycle?: GroupLifecycleEvent` 包含 `kind`、原账号的 `groupId` 和有效毫秒时间 `at`。有歧义或没有有效地址时省略。详见[群身份核验](../guide/identity.md#group-lifecycle)。
- `QQEventContext<T>` 的 `raw` 是 `QQDispatch<T>`，包含 `op=0`、事件名 `t`、事件体 `d` 和可选的 `id`、`s`。`T` 默认是 `unknown`，用法见[监听群设置变更](../guide/events.md#监听群设置变更)。
- 把 raw 和 attachments 作为只读数据使用。
- MessageContext、ButtonContext、GuardContext 的 target 为 BotTarget，包含 appId。保存地址时保留账号和场景。
- client 绑定来源账号与当前执行；执行结束后不能缓存复用。
- 业务自己的外部请求应 await 并传入 signal；回复当前消息时优先使用 ctx.reply，由框架处理消息引用和回复序号。
- 在原始事件、命令、按钮、中间件和守卫中，`getEventInfo(ctx)` 返回分发前已冻结的 [QQEventInfo](./types.md#root-QQEventInfo)。框架分发时也会直接提供 `ctx.event`，旧版手工构造的上下文可以通过该函数读取同样的投影。

## MessageObservation

`@OnMessage` 使用 `MessageObservation`，按 `scene` 区分 `GroupMessageObservation` 与 `PrivateMessageObservation`。可读取 `routeKind`、`target`、`event`、`signal`、`user`、`content`、`rawContent`、`mentions`、`mentionedBot`、`attachments`、`faces` 和 `reference` 等。没有 `raw`、`client`、`state`、`reply`、`send` 或 `prompt`，附件与引用也不暴露原始载荷。详见[消息观察](../guide/events.md#on-message)。

## state

- MessageContext、ButtonContext、GuardContext 提供只读的 ContextReader。
- `await ctx.state.get(KEY)` 读取本次执行的数据；没有 set/provide。上下文键通过 [createContextKey](./decorators.md#createcontextkey) 创建。
- 原始 QQEventContext 不提供 state。

## MiddlewareContext

- 保留 GuardContext 的场景、身份和路由字段，state 为 ContextWriter。
- prepare 内可以 set/provide；结束后写权限失效。
- 不提供 reply、send、ack、prompt、client，见 [上下文中间件](../guide/context.md)。

## MessageContext

- MessageContext 为 GroupMessageContext 或 PrivateMessageContext。
- 共同提供 messageId、userId、content、rawContent、可选 messageType、可选 timestamp、attachments、mentions、mentionedBot、faces、可选 reference、target，以及以下方法：

| 方法                       | 返回                        | 行为                                   |
| -------------------------- | --------------------------- | -------------------------------------- |
| reply(message)             | Promise&lt;SendResult&gt;   | 引用当前绑定消息，自动管理回复序号     |
| send(message)              | Promise&lt;SendResult&gt;   | 无引用发送，仍受平台权限限制           |
| prompt(question, options?) | Promise&lt;PromptResult&gt; | 发问并等待当前会话用户输入，必须 await |

- 通过 ctx.scene 区分 group/private。
- 群消息上下文额外包含 groupId 和可能缺失的 memberRole；groupId 是群 OpenID，不是显示用群号。
- `content` 是用于命令路由的标准化正文：会先剥离 QQ 内联 `<attachmentType=...>` 与 `<faceType=...>` 富文本标签（表情信息保留在只读 `faces` 数组中），再移除明确指向本机器人的开头提及（不包含 `@全体成员`）；原始文本完整保留在 `rawContent` 与 `raw.d.content`。
- `mentions` 结构化保留群聊 `@` 记录（`scope: 'single' | 'all'`、`isYou`、`id`、`memberOpenId`、`username`、`bot`、`memberRole`）；`mentionedBot` 在 `GROUP_AT_MESSAGE_CREATE` 下恒为 `true`（即使原始 `d.mentions` 缺失或为空），在 `GROUP_MESSAGE_CREATE` 下仅当存在单点（非 `scope: 'all'`）`is_you: true` 提及时为 `true`（`@全体成员` 不触发；私聊恒为 `false`）。
- `reference` 在收到引用回复（`ref_msg_idx`、`msg_elements` 或 `parallel_message`）时提供被引用消息的 `msgIdx`、`messageType`、`content`、`summary` 与 `attachments`（独立于当前消息的 `ctx.attachments`）。
- 从 2.4.0 起，`ctx.msgIdx` 读取当前消息索引。按账号、会话和 `reference.msgIdx` 查询已保存的原消息。回复仍用 `messageId`。
- `reference.elementType` 保留引用元素类型，`summaryType` 保留摘要类型。元素类型缺失或为 `103` 时，`reference.messageType` 取摘要类型，缺失则为 `undefined`。该值只用于展示，判断引用中是否有图片请检查 `reference.attachments`。
- `ctx.ark` 和 `ctx.reference?.ark` 分别提供当前卡片和引用中的首张卡片，包含可选的 `name`、`type`、`prompt` 和字符串字段表 `fields`。
- 附件列表自动跳过空 URL 异常条目（不整条拒收消息）并保留非空 `content` 描述（如表情包文案）；`UserInfo` 提供 `id` 及可选 `identityId`、`displayName`、`username`、`memberNickname`、`avatar`、`unionOpenId`、`bot`、`memberRole`，`GroupInfo` 提供 `id` 及可选 `identityId`、`unionOpenId`。
- 默认配置 `commands.ignoreBots: true`：来自 `author.bot === true` 的消息不会触发 `@Command` / `@OnAttachment` / `@OnMessage`（`@On` 原始观察器仍正常接收）。无论 `commands.ignoreBots` 如何配置，`author.bot === true` 的消息均无条件不写入 `GroupMembers` 活跃成员表。

## PromptResult 与选项

- PromptOptions 包含 timeoutMs、cancelWords。
- 默认来自全局 prompts 配置：60000ms、取消词“取消”，受全局 maxTimeoutMs 限制。

| status    | 可用数据               | 含义                                 |
| --------- | ---------------------- | ------------------------------------ |
| received  | message: PromptMessage | 新消息上下文，可继续 reply 或 prompt |
| timeout   | 无 message             | 期限内没有接收到输入                 |
| cancelled | 无 message             | 输入匹配取消词                       |

- PromptMessage 是 MessageContext。
- 取消与超时不自动发送提示；发送失败、重复等待、容量不足或关闭会拒绝 Promise。
- 多轮回复优先使用最新返回的 message。

见 [二次输入](../guide/prompts.md)。

## ButtonContext

- 提供 interactionId、userId、buttonId、data、可选 timestamp、scene、target，以及 `ack(code?)`、`reply(message)` 和 `send(message)`。
- ack 默认 `code = 0`（`InteractionAckCode`：`0` 成功、`1` 操作失败、`2` 操作频繁、`3` 重复操作、`4` 没有权限、`5` 仅管理员操作），返回 Promise&lt;void&gt;；`reply(message)` 使用按钮事件的 `event_id` 发送被动回复（若事件缺少 `event_id` 报 `INVALID_STATE`）；`send(message)` 主动发送。
- `@OnButton` 处理器也可直接返回字符串或消息对象，由框架自动通过 `event_id` 被动回复。
- 群按钮上下文（`GroupButtonContext`）直接提供顶层 `groupId`（与 `target.groupId` 一致）。
- ButtonContext 没有 prompt，也没有保证可用的群成员角色字段。
- data 是未解释的字符串，需要业务校验。

## GuardContext

- 提供请求与路由信息，包括 appId、eventName、raw、signal、userId、scene、target、controller、method、route。
- route 为规范命令名、按钮 ID 或 `attachment:控制器名.方法名`；命令别名不改变 route。
- kind=command 时必有 messageId、content、attachments，并提供可选类型字段 rawContent、mentions、mentionedBot、faces（运行时由归一化消息填充）以及可选的 msgIdx、ark、reference。kind=attachment 还提供本处理器的 matchedAttachments。
- kind=button 时有 interactionId、buttonId、data。
- 群上下文有 groupId，群消息可能有 memberRole。
- GuardContext 没有 reply/send/ack/client。
- canActivate 返回 true 放行，false 静默拒绝，或 `{ allow: false, message }` 拒绝并提示；不要返回 `{ allow: true }`。
- Guard 发生在参数绑定之前，因此没有解析后的 Slot 等参数。

## 上下文身份与能力总览

各类上下文均可按场景通过只读的 `ctx.user` 和 `ctx.group` 访问[统一身份快照](../guide/identity.md)：

| 上下文            | 适用阶段/处理器            | `user` / `group`                            | `state`       | 回复/发送/客户端                 |
| ----------------- | -------------------------- | ------------------------------------------- | ------------- | -------------------------------- |
| MessageContext    | `@Command`/`@OnAttachment` | 必有 `user`，群聊必有 `group`               | ContextReader | `reply`/`send`/`prompt`/`client` |
| ButtonContext     | `@OnButton`                | 必有 `user`，群聊必有 `group`               | ContextReader | `ack`/`reply`/`send`/`client`    |
| GuardContext      | Guard `canActivate`        | 必有 `user`，群聊必有 `group`               | ContextReader | 无                               |
| MiddlewareContext | 中间件 `prepare`           | 必有 `user`，群聊必有 `group`               | ContextWriter | 无                               |
| QQEventContext    | `@On` 原始事件观察器       | 归一化消息与按钮事件提供可选 `user`/`group` | 无            | 仅 `client`                      |
