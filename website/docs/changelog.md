# 更新日志

## 2.16.1 · 2026-12-31

- [群身份核验](./api/errors.md#qq-error-classification)将缺失、空白或格式无效的群地址归为资料不完整，可使用原账号重试。明确返回其他有效地址时仍拒绝核验。
- [群同步](./guide/events.md#group-sync)固定调用时的账号和群地址，防止调用方修改对象后重复查询、写错权限快照或误处理其他群的退群状态。

## 2.16.0 · 2026-12-31

- [只读 QQ 客户端](./guide/events.md#readonly-qq-client)新增 `getSelf()`，可按原账号读取机器人资料。令牌失效时在原请求时限内刷新一次。有效期格式错误归入令牌接口的响应错误。
- [`bindOnInit`](./guide/lifecycle.md#init-bindings) 支持从自定义装饰器绑定应用内的监听器。全部模块初始化后再订阅，销毁依赖前逆序等待解绑，启动失败时也会释放已绑定的监听器。
- [`BackgroundTasks`](./guide/lifecycle.md#background-tasks) 提供延迟、周期和日历调度。单个任务不会重叠，安全重试需要显式开启。关闭应用时取消后续调度并等待在途任务收尾。
- [任务诊断](./guide/diagnostics.md#task-metrics)展示运行状态、执行时间、耗时、下一次计划及失败与重试次数。数据库仍为 v3，无需迁移。

## 2.15.0 · 2026-12-31

- [`resolveMentions`](./guide/identity.md#mention-targets) 归并群成员的提及别名，保留参数位置并标记冲突。`atUserTag` 和 `commandInputTag` 生成 QQ 原生标签。
- [`commandText` 和 `encodeCommandArgument`](./guide/parameters.md#command-text) 统一键盘与正文的指令回填，区分选项和普通参数，保留名称中的空格、引号和反斜杠。
- [`@OnMessage`](./guide/events.md#on-message) 提供只读消息观察。默认跳过已匹配的指令和附件路由，追问已接收的回答不会重复分发。普通聊天不占用长期回复名额，共用一条消息的监听与指令结束后按时释放名额。
- [`getEventInfo`](./guide/events.md#event-info) 统一读取事件时间、成员变更、按钮和原始投递地址。保留 `@On` 与原始事件，数据库仍为 v3，无需迁移。

## 2.14.0 · 2026-12-30

- 新增 [`createReadonlyQQClient` 和 `createReadonlyQQClients`](./guide/events.md#readonly-qq-client)，单账号或多账号脚本可直接查询群资料和机器人权限。按需申请令牌，每次取回最新结果。关闭时取消排队与在途请求，释放账号资源。
- 群资料和权限请求按账号、接口独立限频。令牌失效时在原超时预算内重试一次。`verifyGroupIdentity` 遇到只读客户端账号错配时返回不可用错误，调用方可保留原有群档待复核。
- 仅在打开 SQLite 连接时加载 `node:sqlite`。现有应用沿用数据库结构 v3，无需迁移。

## 2.13.0 · 2026-12-30

- 新增可选的 [`GroupSyncModule`](./guide/events.md#group-sync)。群名和人数按入口版本缓存，群资料与机器人权限分开限频，多个调用者可以共用同一请求。
- `GroupSyncService` 合并主动消息、接收范围、角色和管理员授权的变更与核验结果。同秒授权与撤权冲突时优先保留撤权，随后重新核验。
- 默认使用有容量上限的内存存储。可通过 `GroupSyncStore` 在应用事务中保存权限快照。原有 QQ 客户端与身份核验接口继续可用，数据库沿用 v3，无需新增迁移。

## 2.12.0 · 2026-12-30

- 新增 [`classifyQQError` 和 `classifyQQResponse`](./api/errors.md#qq-error-classification)，按操作区分限频、离群、权限不明确、群资料不全和投递结果未确认。保留既有错误接口，数据库仍为 v3。
- 群消息的被动回复与主动发送保留各自的分类。平台码优先于文案，重定向、超时、服务端异常或无效回执不能单独触发重发或退群处理。
- 群核验异常保留原始原因。日志可按 `qqOperation` 和 `qqErrorKind` 检索，避免记录含群地址的完整请求路径。

## 2.11.0 · 2026-12-30

- `postgresIdentityDomainSources` 提供[指定共享域的历史归属、成员活动与群地址状态](./guide/identity.md#domain-identity)。线上授权和投递仍须限定原账号。需要按账号筛选时使用 `postgresIdentitySources`。
- `postgresIdentityAuditSources` 区分同域、异域和未认领账号。核查时保留已解绑的群地址，对错误映射隐藏归属。两个全域查询都拒绝未知选项。
- 通过 `lockPostgresIdentitySnapshot` 在离线迁移事务内锁定身份与成员数据。沿用数据库结构 v3，无需新增迁移。

## 2.10.0 · 2026-12-30

- 地址反查拒绝未知筛选字段和错误参数类型。PostgreSQL 身份锁定期间的并发冲突统一返回 `IdentityChangedError`，缺行复核的隔离级别不符合要求时报告 `HANDLER_CONTRACT`。
- 新增[批量身份查询](./guide/identity.md#batch-identity)。自定义 `IdentityService` 实现需补齐 `getUsers`、`getGroups`、`getUserAddressesByIds` 和 `getGroupAddressesByIds`。单个地址和编号的接口保留原返回格式。
- `postgresIdentitySources` 支持与业务查询组合。`lockPostgresIdentities` 和 `verifySqliteIdentities` 在调用方的事务内复核一批地址，遇到冲突抛出 `IdentityChangedError`。数据库沿用 v3。

## 2.9.0 · 2026-12-30

- 入群和退群使用同一份 `ctx.groupLifecycle`。可先通过原账号[核验并补齐群身份](./guide/identity.md#group-lifecycle)，再[登记投递路由](./guide/multi-bot.md#入群后学习路由)。迟到的核验和退群前的旧消息不能恢复已解除的映射。
- 提供 `GroupIdentityError` 以及 PostgreSQL 事务内登记、解绑、恢复和离线导入接口。身份表保持 v3。自定义 `IdentityService` 实现需补齐 `confirmGroup`、`recordGroupDeparture`、`recordGroupPresence`。

## 2.8.0 · 2026-12-29

- 新增 [`GroupRoutes.learn()`](./guide/multi-bot.md#入群后学习路由)。核实地址后可在首条群消息前登记路由，保留已有账号偏好。入群事件本身仍不会自动登记路由。
- 开启统一身份后，可传入 `GroupRouteVerification`，让 SQLite 和 PostgreSQL 在写入时核对在群状态、统一群编号和入群时间，拒绝迟到的核验结果。
- 现有应用无需迁移数据库。自行实现 `GroupRoutes` 的项目需要补齐 `learn` 方法。

## 2.7.1 · 2026-12-23

- 已停用的群地址在解除统一身份关联后，迟到消息和更早的入群事件不会补回旧映射。更新的入群事件可正常恢复。
- 调用 `IdentityService.invalidateGroupActivity()` 时同步清除原机器人在该群的身份缓存，下一次查询会读取已确认的群地址。

## 2.7.0 · 2026-12-23

- [查询机器人群内状态](./guide/events.md#机器人管理员权限与角色)现在保留 QQ 返回的管理员授权项。客户端使用 `adminPermissions`，底层接口使用 `admin_permissions`，保留明确关闭、空列表及未返回三种情况。无需迁移框架数据库。

## 2.6.0 · 2026-12-21

- 新增[群基本信息查询](./guide/events.md#查询群基本信息)，可按机器人读取群名、人数和可选的统一群标识。自定义实现 `QQClient` 或 `QQApi` 时，请补齐 `getGroupInfo()`。
- 广播支持在发送和重试前通过 `beforeSend` 复核实际目标，可以取消单条投递或缩减消息。外部确认机器人曾离群时，可调用 `IdentityService.invalidateGroupActivity()` 让成员的下一次发言及时写入。
- 修复未绑定 Union ID 的成员改名片时昵称丢失、跨群改名不同步，以及退群、重新发言和写库失败时的顺序问题。多轮对话的续答也会补全[统一身份](./guide/identity.md)。
- WebSocket 就绪后收到致命关闭码时，账号进入 `failed`，可以调用 `bot.start()` 重新启动。修复关闭时覆盖原始错误、启动取消后继续初始化及停机超时后仍启动停止钩子的问题。
- 限制大批量广播同时占用的发送名额，为即时回复保留容量。修复被动窗口唤醒、长时间等待、停机排空及本地校验失败仍扣减发送配额的问题。群资料查询按账号依次放行。
- 手动确认按钮时，本地无效的确认码可重新提交。[异常提示](./api/errors.md#onhandlererror)缺少按钮事件 ID 时会尝试主动发送，需要相应权限和额度。
- 日志保留经脱敏的聚合错误详情，修复令牌失效及敏感值重叠时的脱敏遗漏。离线夹具 `dispatch()` 统一通过 Promise 返回错误。
- 从 2.5.1 升级时，数据库结构仍为 v3，无需额外迁移。

## 2.6.0-rc.3 · 2026-12-21 · npm 预发布版（next）

- 广播复核使用实际投递的只读目标。取消和超时释放发送预留，复核超时会通知回调停止。
- QQ 群资料查询在 HTTP 出口按账号限频。成员过期清理会追上重叠周期。外部确认机器人曾离群时可调用 `IdentityService.invalidateGroupActivity` 让下次发言及时刷新，不改变身份映射或生成虚假成员活动。

## 2.6.0-rc.2 · 本地候选版

- 广播可在主动发送、被动窗口及重试出队时用 `beforeSend` 逐目标复核、取消或缩减消息。
- 统一身份开启时，机器人重新加入后的首次有效发言会及时保存。框架库仍为 v3。

## 2.6.0-rc.1 · 2026-12-20 · npm 预发布版

- 新增 [群基本信息查询](./guide/events.md#查询群基本信息)。群消息上下文及指定账号的客户端可查询群名、人数、资料及可选统一标识。原字段入口为 `client.api.getGroupInfo()`。
- `dou-bot/testing` 提供默认群资料，可用 `respond` 模拟实际返回和账号权限差异。数据库仍为 v3，无需迁移。
- 自行实现或继承 `QQClient`、`QQApi` 的项目需要补齐新增方法。

## 2.5.1 · 2026-12-19

- [统一身份](./guide/identity.md)忽略全零、与原地址相同或格式不一致的 Union ID。两个身份来源不一致时跳过本次采集，原始事件保持不变。
- 首次确认身份时保留事件时间较新的昵称。退群同步清除已确认同群同人在其他账号的成员资料，重新发言立即恢复活跃记录。
- [PostgreSQL 显式迁移](./guide/database.md#发言、退群与显示名)增加群成员反查索引。框架库保持 v3，已有库可在维护窗口执行 `migrateDatabase()`。

## 2.5.0 · 2026-12-17

- 新增[统一身份](./guide/identity.md)、持久群名片与按钮补全。默认关闭跨账号身份采集，显式选择共享域。
- [框架库 v3](./guide/database.md) 保留已有路由与群成员，支持关闭身份功能的 v2。
- 区分入群与发言，保护退群期间和乱序事件下的成员资料。合并群成员缓存与写入队列，减少重复写入和提交后回查，按地址隔离按钮等待。
- 提供 `memberDisplayName`、`GroupMember.displayName`、`inspectFrameworkSchema` 和 `postgresGroupMemberProfiles`。
- 更新测试应用、应用诊断和上下文类型。应用回退使用同版本关闭身份功能。

## 2.4.0

- 引用元素类型为 `103` 时，`reference.messageType` 改用摘要类型，缺少摘要类型时为 `undefined`。原始元素类型和摘要类型分别保留在 `elementType` 和 `summaryType`。判断图片请检查 `reference.attachments`。
- 消息上下文提供当前消息索引 `msgIdx`、`ark` 和 `reference.ark`。通过 `@User()` 可以独立读取群昵称 `memberNickname`。
- 补充入群申请、成员进退群、机器人进退群和好友添加事件体类型，以及群设置事件的可选联合群标识。退群标识不完整时跳过缓存删除，按账号记录告警和 `events.skippedMemberRemovals`。

## 2.3.0

- **[全量事件监听](./guide/events.md#全量监听)** 支持 `@On('*')`。精确监听先执行，通配监听随后执行，再进入业务处理器。升级时请检查已有的 `@On('*')`，避免意外记录普通聊天内容或重复处理同一事件。
- **[群设置事件类型](./guide/events.md#监听群设置变更)** 为消息接收范围、主动消息开关、机器人管理员权限和群角色变更提供只读事件体类型。继续使用 `@On` 和 `QQEventContext<T>`，通过 `ctx.raw.d` 读取原始字段。
- **[权限与角色示例](./guide/events.md#机器人管理员权限与角色)** 演示如何区分权限变更列表和管理员权限快照，处理同批多项变更、明确关闭和快照缺失。

## 2.2.1

- **QQ 接口错误**。普通请求和令牌请求同时识别 `err_code` 和 `code`，避免把 HTTP 200 中的业务失败当作写入成功。追踪 ID 可从响应头或正文 `trace_id` 获取。详见 [错误处理](./api/errors.md#qqapierror)。
- **群管理与通知示例**。禁言前核对结构化提及，拒绝歧义目标。通知示例显式选择主动发送，并说明如何按账号和群处理权限错误。
- **内部精简**。合并发送调度与队列等待逻辑，减少重复校验。公开 API 与依赖保持兼容，无需迁移数据库结构。

## 2.2.0

补全 QQ 内联按钮与自定义键盘规范，并基于大规模真实群消息数据完善消息标准化、引用回复与机器人隔离：

- **QQ 内联按钮与键盘全规格支持**：按钮 `style` 扩展至 `0～4`（`'secondary'` / `'primary'` / `2` / `'danger'` / `'filled'`），新增 `unsupportTips`；回调按钮支持 `groupId` 互斥分组；指令按钮支持 `reply`、`modal`（二次确认弹窗，按钮文案 ≤ 4 字符）与 `anchor: 1 | 'image-picker'`；链接按钮开放客户端/小程序 scheme 并拦截危险协议与控制字符；`keyboard()` 支持 `{ style: { fontSize: 'small' } }` 并严格校验 1～5 行上限。
- **交互上下文与 ACK 码完善**：`ButtonContextBase` 新增可选 `timestamp`，`GroupButtonContext` 新增顶层只读 `groupId`；新增 `InteractionAckCode = 0 | 1 | 2 | 3 | 4 | 5`，`ctx.ack()` 与 `QQApi.acknowledgeInteraction()` 同步校验 `0～5` 合法范围。
- **机器人发言默认隔离（`commands.ignoreBots`）**：新增 `commands.ignoreBots`（默认 `true`），默认阻止 `author.bot === true` 触发 `@Command` 与 `@OnAttachment` 并排除出 `GroupMembers` 活跃成员表（保留 `@On` 原始观察器完整接收）；如需放行可显式设为 `false`。
- **结构化 `mentions`、`mentionedBot`、引用回复与富文本标签处理**：
  - `MessageContext`（及消息类 `GuardContext`）新增只读 `mentions`、`mentionedBot`（区分单点 `@机器人` 与 `@全体成员` `scope: 'all'`，避免 `<@all>` 误判）、`rawContent`、`faces`（`MessageFace[]`，自动解码 `ext` 表情文案）、可选 `messageType` 与引用回复 `reference`（`MessageReference`，独立承载 `ref_msg_idx`、`msg_elements` 文本/附件与 `parallel_message` 摘要，不混入顶层 `ctx.attachments`）。
  - 标准化 `content` 自动剥离 QQ 内联 `<attachmentType=...>` 与 `<faceType=...>` 标签，避免图文或表情前置阻断命令匹配与引号分词。
- **附件与身份字段补全**：自动跳过空/空白 `url` 的异常附件（不整条拒收消息）并暴露非空 `Attachment.content` 描述（如表情包文案）；`UserInfo` 新增可选 `avatar` 与 `unionOpenId`，`GroupInfo` 新增可选 `unionOpenId`（消息与按钮事件统一支持）。

## 2.1.1

对齐 QQ 2026-11 官方错误码表与事件载荷字段：

- **修正被动回复回退错误码表**：在 `PASSIVE_REJECTION_CODES` 补齐 `40034128`（被动回复时间/次数超限）、`40034024`（`msg_id` 无效或越权）、`40054005`（同 `msg_id+msg_seq` 去重）、`304103`（消息过期）及 `40034026`/`40034027`；移除误判的内容/Markdown 错误码 `40034006`、`40034011`、`50056`、`50057`（归入非被动错误码，避免误销毁健康被动窗口并白耗主动配额），并补齐 `40054002`（机器人被禁言）、`40011028`（群已解散）、`1100104`/`1100301`/`11254`/`11265`/`40054013`/`40054016`。
- **事件字段兼容性增强**：群消息 `author.username` 为空时自动兜底读取 2026-11-16 新增的群内昵称 `author.member_nickname`；`INTERACTION_CREATE` 在缺省 `chat_type` 时支持按 `scene: 'group' | 'c2c'` 识别场景；补充 `WsTransportOptions.intents` 的 `GROUP_MEMBER_EVENT (1 << 24)` 文档说明。

## 2.1.0

新增群内机器人状态查询一等接口，并基于生产事件日志修复双平面出站与被动窗口复用的 6 项核心问题：

- **群内机器人状态查询（`getGroupBotState`）**：`QQClient` 与 `QQApi` 新增 `getGroupBotState(groupId, options?)`（封装官方 `GET /v2/groups/{group_openid}/bot_state`），返回冻结类型化 `GroupBotState` / `QQGroupBotState`（`allowProactiveMsg`、`recvMsgSetting`、`memberRole`、`memberOpenId`、`joinedAt`/`joinedTimestamp`）；`dou-bot/testing` 离线夹具内置默认响应并支持 `respond` 覆盖。
- **60 分钟群被动窗口与同群机器人发言过滤**：将 `outbound.passiveReuse.ttlMs` 默认值修正为 **59 分钟（`3_540_000` ms，上限 `3_590_000` ms）**，`maxRepliesPerMessage` 上限放宽至 `50`（默认 `5`）；写入被动窗口时自动忽略 `author.bot === true` 的其他机器人发言，避免覆盖真人成员的有效 `msg_id`。
- **调度器可靠性与性能修复**：大批量 `ttlMs` 广播过期维护优化为 `O(1)` 增量更新；修复 429 重试被字节预算/过期拒绝时的账号队列停摆；单条消息被动失败回退严格限制最多 1 次，防止二次晚晋升循环；补齐 QQ V2 频控与权限码（`40034100`/`101`/`102`/`105`、`40054003`）；单账号 `bot.stop()` 隔离停机状态，不再触发 5 秒 429 退避。

## 2.0.0

面向 20+ 多机器人高并发群发场景推出双平面出站调度架构、群被动窗口自动复用与统一广播 API：

- **双平面出站与四级优先级隔离**：快平面 `OutboundQueue` 升级为 `interactive > high > normal > low` 严格优先级分道（默认 `concurrency: 64`、`queueCapacity: 2000`、`queueMaxBytes: 64 MiB`），命令与按钮被动回复走 `interactive` 通道，与后台群发彻底隔离。
- **每机器人独立主动限流调度（`outbound.active`）**：内置每账号独立 3 级优先级调度器（默认 `maxPerMinute: 55`、启动间隔 1091ms + 60 秒滚动窗口硬保护），多账号并行发送互不阻塞；支持 `ttlMs` 过期淘汰（`BROADCAST_EXPIRED`）与按账号隔离的 429/`40054`/`22009` 指数退避重试。
- **群被动窗口自动复用与事件驱动晚晋升（`outbound.passiveReuse`）**：自动记录每账号每群最近一条消息的 290 秒 / 5 次被动回复窗口（涵盖未匹配处理的 `GROUP_MESSAGE_CREATE`），与 `ctx.reply()` 共享 `ReplyScope` 避免 `msg_seq` 冲突；排队中的主动发送或 `passive: 'only'` 广播在群内有新消息时立刻晋升为被动回复，被动失败自动单次平滑回退。
- **统一广播 API（`MessageSender.broadcast`）**：`message` 同时支持静态 `MessageInput`（单次预编译）与按接收方定制的 `(recipient) => MessageInput` 回调函数；支持 `priority`、`passive`、`ttlMs` 与逐条 `onItemResult` 回调，并在 `app.snapshot().activeOutbound` 暴露实时调度与命中统计。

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
