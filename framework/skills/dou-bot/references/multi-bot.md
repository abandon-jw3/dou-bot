# 多机器人与后台通知

## 选择谁来发送

| 发送场景                     | 用法                                                                 |
| ---------------------------- | -------------------------------------------------------------------- |
| 回复刚收到的命令、按钮或文件 | 返回消息或 `ctx.reply()`，使用来源账号。按钮被动回复需 `ctx.eventId` |
| 外部 WS、定时任务单条通知    | 注入 `MessageSender`，传入保存的完整 `BotTarget`                     |
| 定时/事件多群广播            | 注入 `MessageSender`，调用 `broadcast(recipients, message, opts)`    |
| 调用某个账号的 API           | 注入 `BotManager`，使用 `bots.get(appId).client`                     |

- `AppFactory` 的 bots 列表配置账号，可混用 WS/Webhook；业务服务在所有账号间共享。
- `ctx.client` 只用于本次执行；后台服务不保存旧 Context，也不直接注入 QQClient/QQApi。
- 处理器中调用后台发送服务时，传递 `ctx.signal` 并 await 结果。
- [通知模块](../assets/notifications-module.ts) 与 [双账号测试](../assets/notifications-module.test.ts) 演示单发、广播和逐项暂停。示例只修改传入的订阅对象。生产应用按账号与群持久化暂停状态，复核权限与订阅意愿后再恢复。

## 选择发送方式

- 被动回复使用入站消息或事件的引用，默认优先调度。出站并发耗尽时仍会等待，容量不足可报 `QUEUE_FULL` 或 `RESOURCE_LIMIT`。同一条消息上的多次回复还会串行发送。
- `MessageSender.sendMessage` 和 `broadcast` 默认使用 `passive: 'prefer'`。群内有可用窗口时先复用，窗口默认 59 分钟，每条消息默认最多 5 次。机器人发言不会建立窗口。
- 明确要发主动通知时用 `{ passive: 'never' }`，如上面的通知模块。处理器里的 `ctx.send()` 也走主动发送。只允许被动发送时选 `'only'`，没有窗口且未设置 TTL 时会立即过期，需要等待时明确传入 `ttlMs`。
- 主动发送的框架默认上限为每账号每分钟 55 次。根据账号认证、单群配额和 [QQ 群消息规则](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html) 调整 `outbound.active.maxPerMinute`，必要时另做单群限流。

## 保存通知地址

- 从消息或按钮保存完整 `ctx.target`，包括 appId、scene，以及 groupId 或 userId。
- 同一真实群在不同机器人下的 groupId 不能互换；框架不会自动合并它们。
- 私聊用户和群成员的 OpenID 也不能直接视为同一标识。
- 订阅记录按账号、场景和目标保存；用户要接收通知时，通过目标机器人与会话取得实际地址。
- 没有地址时先完成绑定流程，不用日常 QQ 号或另一个机器人的 OpenID 代替。

## 只保存了 groupId 时

- 完整 BotTarget 直接选定账号；群目标未提供 appId 时，`MessageSender` 查询已学习地址及 `GroupRoutes`。
- 无记录报 `ROUTE_NOT_FOUND`，多个候选报 `ROUTE_AMBIGUOUS`。
- 2.8.0 起，核实原机器人群地址后可以调用 `GroupRoutes.learn(target)`，只登记路由，保留已有偏好。统一身份模式只更新有效入口，可用第二个参数 `{ identityId, joinedAt }` 原子核对本次群身份和入群时间（毫秒）。过期结果会报 `ROUTE_NOT_FOUND`，不授予消息权限。
- 2.9.0 起，从 `ctx.groupLifecycle` 获取原群地址和有效入退群时间。处理入群时传 `joinedAt: change.at` 给 `IdentityService.confirmGroup` 和 `GroupRoutes.learn`。处理外部核实的退群时传请求发起时间。详见[身份接口](attachments-identity.md)。
- `GroupRoutes.bind(target)` 指定发送归属；`unbind(groupId)` 移除偏好，保留已学习地址。
- 群归属不负责转换不同机器人的 OpenID，也不保证 QQ 允许主动发送。
- 目标账号不可用报 `BOT_UNAVAILABLE`，不会自动切换账号；私聊必须提供 appId。

## 连接外部 WS 或定时器

- 在 `onApplicationReady` 建立连接或启动任务，在 `onApplicationStopping` 停止新增任务并清理。
- 业务管理断线重试、取消、去重，以及通知是否需要持久化。
- 批量广播使用 `sender.broadcast(recipients, message, { priority, passive, ttlMs, signal, onItemResult, beforeSend })`。按群定制文案时将 message 传为同步的 `(recipient) => MessageInput`。
- `beforeSend(recipient, delivery, signal, target)` 在出队后、实际发送前执行（支持异步）：返回 `false` 取消该项且不消耗主动配额，返回 `true` 保持原消息，返回新的 `MessageInput` 可在不超出初始预留字节数的前提下替换内容（超限报 `RESOURCE_LIMIT`）；回调超时（取剩余 `ttlMs` 与 `api.requestTimeoutMs` 的较小值）报 `BROADCAST_EXPIRED`。
- 单账号 stop/start 不重建共享服务；应用 degraded 时检查各账号状态。

## 独立工具只读核验

- 从 2.14.0 起可使用 `createReadonlyQQClient({ appId, secret })` 和 `createReadonlyQQClients(accounts)`。从 `2.16.0` 起支持 `getSelf()` 查询当前机器人资料，管理端只返回必要的展示字段。仅查询资料和权限时，无需启动临时应用、Webhook、WebSocket 或 SQLite。完成后在 `finally` 中 `await client.close()`。
- 多账号使用 `verifyGroupIdentity(target, changedAt, clients.clientFor, options)`。按原机器人和原入口取实时证据，账号缺失或错配时不要借用其他账号。预演和正式执行分别核实，正式写入仍在业务事务中检查地址版本与归属。

## 群资料与机器人权限同步

从 `2.16.1` 起，缺少有效群地址的资料会归为 `incomplete`，请用原账号和入群版本重试核验。只有确认地址冲突或退群才能据此停用入口。群同步服务固定调用时的地址和资料备用入口。

从 2.13.0 起，可在模块中导入 `GroupSyncModule`，注入 `GroupSyncService`。同一应用共享按机器人、群地址和接口隔离的查询、限频和退避。未导入时继续使用原有客户端和事件。

- `loadGroupDetails` 按有序入口及 `changedAt` 版本缓存群名与人数。若 `waited` 为真，页面重新核对成员资格与当前入口。群身份核验、合并和路由学习仍用 `verifyGroupIdentity` 获取新证据。
- `readGroupState` 单独调用只读，`permissions` 返回带 `stale` 标记的视图，`syncGroup` 和 `scheduleSync` 分别用于交互和后台核验。应用决定巡检范围以及是否停投、恢复和撤销授权。
- 模块自动监听入退群和以下四种权限事件。默认保存在内存。用 `useStore` 绑定应用存储时，在原入口写锁内用 `mergeGroupPermissions` 合并事件、快照或失败时间，使用 `groupPermissionView` 生成展示视图。避免重复监听同一事件并写入两次。

## 监听群设置变更

在控制器用 `@On('事件名')`，参数为 `@Ctx() ctx: QQEventContext<T>`，返回 `void`。`dou-bot` 从 `2.3.0` 起导出下列四个事件体类型。旧版可按名监听，使用 `QQEventContext` 并先检查 `ctx.raw.d` 的结构。泛型不会触发运行时校验。

以下事件都属于 `GROUP_AND_C2C_EVENT`（`1 << 25`），WS 默认包含，Webhook 需核对平台订阅。原始事件没有 `ctx.target`。状态按 `(ctx.appId, ctx.raw.d.group_openid)` 区分，`op_member_openid` 是操作者。`timestamp` 为 Unix 秒，同一秒可收到多个事件，不能只按时间戳去重。

- [GROUP_BOT_RECV_SCOPE_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_recv_scope_change.html) 用 `QQGroupBotRecvScopeChangeEvent`。读取 `previous_recv_msg_setting` 和 `recv_msg_setting`。接收范围有 `all`、`only_mention`、`mention_and_context`，不能据此更改主动通知订阅。
- [GROUP_BOT_PROACTIVE_MSG_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_proactive_msg_change.html) 用 `QQGroupBotProactiveMsgChangeEvent`。读取 `previous_allow_proactive_msg` 和 `allow_proactive_msg`。收到 `false` 时暂停该账号对该群的主动通知并保留订阅。恢复为 `true` 后先核对业务订阅。框架不会自动暂停广播。

### 机器人管理员权限与角色

- [GROUP_BOT_PERMISSION_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_permission_change.html) 用 `QQGroupBotPermissionChangeEvent`。`bot_openid` 标识机器人。遍历 `changes`，按 `permission` 逐项应用 `enabled`，保留明确的 `false`，未列出的权限保持原值。
- [GROUP_MEMBER_ROLE_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_member_role_change.html) 用 `QQGroupMemberRoleChangeEvent`。QQ 在机器人角色改变时投递，变更对象为 `member_openid`，角色从 `previous_member_role` 变为 `member_role`。升为 `admin` 时从 `admin_permissions` 快照读取 `permission` 和 `group_authorized`。快照缺失或为空时授权情况未知，不能据此授予权限或把所有权限写成关闭。取消管理员后停用旧授权。

`QQGroupBotPermission` 的已知值为 `remove_member`、`recall_others_message` 和 `at_all_members`。机器人具备某项权限不代表命令调用者获准执行该操作，仍应按[业务权限规则](runtime.md)检查调用者。

## 订阅状态与发送失败

- QQ [事件订阅清单](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/payload.html) 列出 `GROUP_MSG_RECEIVE` 和 `GROUP_MSG_REJECT`。按账号能力和实际投递处理，不能从未收到事件推断用户的通知偏好。接到关闭通知时暂停发送，重新开启后仍要核对业务订阅。
- 2.6.0 起，用 `bots.get(appId).client.getGroupInfo(groupId)` 读取群基本资料（`GroupBasicInfo`），含 `groupOpenId`、`groupName`、`memberCount` 及可选的 `description`、`category`、`tags`、`unionGroupOpenId`、`ownerOpenId`、`ownerUnionOpenId`；QQ 原字段入口为 `client.api.getGroupInfo(groupId)`。请传当前账号的群 OpenID。[官方接口](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_info.get.html) 限白名单、30 QPS（框架对 `GET /v2/groups/{group_openid}/info` 内置按账号 40 ms FIFO 节流，约 25 QPS），11253 表示当前应用无权查询。按需读取，不在每条群消息上查询。
- `bots.get(appId).client.getGroupBotState(groupId)` 返回 `allowProactiveMsg`，以及可选的 `recvMsgSetting`、`memberRole`、`memberOpenId`、`joinedAt` 等。2.7.0 起还可读取 `adminPermissions` 中的 `permission` 和 `groupAuthorized`。缺失或空数组不能作为授权依据。[该接口](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_bot_state.get.html) 标注 30 QPS 及白名单限制。查询失败时保留订阅，避免逐条广播前重复查询。
- 广播 Promise 兑现仍可能有逐项失败。检查结果的 `failed`、`expired`、`cancelled` 和 `failures`。在 `onItemResult(item)` 中，`item.status === 'sent'` 可读 `item.delivery`（active 或 passive）及 `item.result.status`。遇到 `pending-audit` 要等待审核结果。
- 失败项先区分过期、取消与发送失败。从 2.12.0 起使用 `classifyQQError(item.error)`，按 `operation` 和 `kind` 处理原入口。`removed` 与 `permission-uncertain` 分开处理，后者需要复查机器人状态。已尝试发送但 `outcome` 为 `unknown` 时避免重复发送。限频退避及被动窗口回退交给框架。
