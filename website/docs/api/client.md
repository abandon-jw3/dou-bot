# 账号、发送与 QQ API

- 回复当前消息：返回内容或 ctx.reply；访问当前 QQ API 用 ctx.client。
- 后台通知：注入 MessageSender，传入带 appId 的 BotTarget。
- 指定账号：注入 BotManager，使用 bots.get(appId).client。
- QQClient / QQApi 不是共享 Provider；不直接构造注入它们。

## MessageSender / GroupRoutes

- `sender.sendMessage(target, message, options?)` 返回 `Promise<SendResult>`。
- `sender.broadcast<T>(recipients, message, options?)` 批量发送并返回 `Promise<BroadcastResult>`：
  - `recipients` 为只读数组，元素为 `SendTarget`（`BotTarget` 或 `{ scene: 'group', groupId }`）或包含 `target: SendTarget` 的对象（可附带业务字段）。
  - `message` 可为固定 `MessageInput` 或 `(recipient: T) => MessageInput` 工厂函数。
  - `options`（`BroadcastOptions<T>`）支持：
    - `priority`：`OutboundPriority`（`'high' | 'normal' | 'low'`，默认 `'normal'`）。
    - `passive`：`PassiveReuseMode`（`'prefer' | 'never' | 'only'`，默认 `'prefer'`，控制群发自动复用被动回复窗口）。
    - `ttlMs`：正整数毫秒有效期；排队或发送前超时将报 `BROADCAST_EXPIRED` 并计入 `expired`。
    - `signal`：`AbortSignal`，中止后未发项计入 `cancelled`。
    - `beforeSend(recipient, delivery, signal, target)`：出队后、真正发送前回调（受 `ttlMs` 与请求超时共同约束，超时报 `BROADCAST_EXPIRED`）；返回 `false` 取消该项（计入 `cancelled`），返回 `true` 原样发送，或返回字节数不超过预留大小的替换 `MessageInput`（超限报 `RESOURCE_LIMIT`）。
    - `onItemResult(result)`：每项完成时回调 `BroadcastItemResult<T>`（`status: 'sent'` 含 `delivery` 与 `result`，`failed`/`expired`/`cancelled` 含 `error`）；回调自身异常会上报错误通道，不中断整批广播。
  - 返回 `BroadcastResult`：`{ total, sent, sentPassive, sentActive, failed, expired, cancelled, failures }`，其中 `failures` 按 `index` 升序包含每条失败/过期/取消明细（`BroadcastFailure`）。单项失败不会拒绝 `broadcast()` 返回的 Promise，需检查汇总或 `onItemResult`；参数非法或应用正在关闭时拒绝 Promise。
- 私聊目标必须包含 appId；群目标可按持久化归属解析。
- `GroupRoutes.list(groupId)` 列出可用地址，`resolve(groupId)` 解析发送目标。
- [`learn(target, expected?)`](../guide/multi-bot.md#入群后学习路由) 记录已核实的地址并保留原偏好，返回 `Promise<void>`。可选的 `expected` 需要开启统一身份，并同时提供 `identityId` 和毫秒时间戳 `joinedAt`。
- `bind(target)` 记录并指定首选地址，`unbind(groupId)` 仅删除偏好。
- 无归属/归属歧义分别报 ROUTE_NOT_FOUND / ROUTE_AMBIGUOUS；账号不可用报 BOT_UNAVAILABLE。
- 同一真实群的不同账号 OpenID 不能混用，见 [多机器人](../guide/multi-bot.md)；近 30 天群活跃成员查询见 [GroupMembers](./runtime.md#groupmembers)。

## QQClient

| 方法                                              | 参数                                              | 返回                          |
| ------------------------------------------------- | ------------------------------------------------- | ----------------------------- |
| getSelf(options?)                                 | RequestOptions                                    | Promise&lt;BotUser&gt;        |
| sendMessage(target, message, options?)            | MessageTarget、MessageInput、SendOptions          | Promise&lt;SendResult&gt;     |
| uploadImage(target, source, options?)             | 目标、URL 或 Uint8Array、RequestOptions           | Promise&lt;UploadedImage&gt;  |
| deleteMessage(target, messageId, options?)        | 目标、消息 ID、RequestOptions                     | Promise&lt;void&gt;           |
| getGroupInfo(groupId, options?)                   | 群 OpenID、RequestOptions                         | Promise&lt;GroupBasicInfo&gt; |
| getGroupBotState(groupId, options?)               | 群 OpenID、RequestOptions                         | Promise&lt;GroupBotState&gt;  |
| getGroupMuteState(groupId, options?)              | 群 OpenID、RequestOptions                         | Promise&lt;GroupMuteState&gt; |
| muteGroupMember(groupId, userId, until, options?) | 群/成员 OpenID、MuteExpiration、MuteMemberOptions | Promise&lt;void&gt;           |
| unmuteGroupMember(groupId, userId, options?)      | 群/成员 OpenID、RequestOptions                    | Promise&lt;void&gt;           |
| setGroupMemberMutes(groupId, changes, options?)   | 群 OpenID、GroupMemberMuteChange[]（1～20 项）    | Promise&lt;void&gt;           |
| api                                               | 只读 QQApi                                        | 底层客户端                    |

- 使用前明确账号、目标和平台权限，主动发送仍受平台限制；`getGroupInfo` 需要开放平台白名单权限，框架底层对该接口按账号独立执行 40ms 间隔的 FIFO 节流（约 25 QPS，等待耗时计入调用方 `timeoutMs` 与 `signal`）；`getGroupBotState` 查询机器人在群内的状态（角色、入群时间、主动消息开关、收消息范围与可选的管理员权限）。`adminPermissions` 中的 `permission` 为权限名，`groupAuthorized` 表示群主是否已授权。底层 `client.api` 返回 `admin_permissions` 与 `group_authorized`。
- 群禁言接口要求机器人具备该群管理员身份，`until` 支持毫秒数、`'30s'`/`'10m'`/`'2h'`/`'7d'` 时长字面量、`Date` 或 RFC3339 时间戳（上限 30 天，仅可操作普通群成员，更新已生效禁言传 `{ op: 'update' }`）。
- 以下示例通过 `BotManager` 选择来源账号。群管理员发送 `/mute @成员 15m` 时，请使用 QQ 的提及功能。示例核对 `ctx.mentions`，仅操作可确认身份的一名普通成员。禁言成功后直接反馈，另需统计人数时单独查询 `getGroupMuteState`。

<<< @/../examples/client/app.module.ts

## QQApi 具名方法

| 方法                                                   | 参数                                        | 返回                            |
| ------------------------------------------------------ | ------------------------------------------- | ------------------------------- |
| getSelf(options?)                                      | RequestOptions                              | Promise&lt;BotUser&gt;          |
| getGateway(options?)                                   | RequestOptions                              | Promise&lt;{ url: string }&gt;  |
| sendGroupMessage(groupId, payload, options?)           | 群 OpenID、QQMessagePayload                 | Promise&lt;SendResult&gt;       |
| sendPrivateMessage(userId, payload, options?)          | 用户 OpenID、QQMessagePayload               | Promise&lt;SendResult&gt;       |
| uploadGroupImage(groupId, payload, options?)           | 群 OpenID、QQUploadImagePayload             | Promise&lt;QQFileResult&gt;     |
| uploadPrivateImage(userId, payload, options?)          | 用户 OpenID、QQUploadImagePayload           | Promise&lt;QQFileResult&gt;     |
| deleteGroupMessage(groupId, messageId, options?)       | 群 OpenID、消息 ID                          | Promise&lt;void&gt;             |
| deletePrivateMessage(userId, messageId, options?)      | 用户 OpenID、消息 ID                        | Promise&lt;void&gt;             |
| acknowledgeInteraction(interactionId, code?, options?) | 交互 ID、InteractionAckCode（0～5，默认 0） | Promise&lt;void&gt;             |
| getGroupInfo(groupId, options?)                        | 群 OpenID                                   | Promise&lt;QQGroupInfo&gt;      |
| getGroupBotState(groupId, options?)                    | 群 OpenID                                   | Promise&lt;QQGroupBotState&gt;  |
| getGroupMuteState(groupId, options?)                   | 群 OpenID                                   | Promise&lt;QQGroupMuteState&gt; |
| setGroupMemberMutes(groupId, payload, options?)        | 群 OpenID、QQSetGroupMemberMutesPayload     | Promise&lt;void&gt;             |

- 未另行说明的 options 均为 RequestOptions；`getGroupInfo` 底层与 `QQClient.getGroupInfo` 共用按账号独立的 40ms 间隔 FIFO 节流。
- 原始 QQ payload 与高层 MessageInput 不同；优先使用消息助手和 QQClient，确有协议需求时再使用具名底层端点。

## 通用 request

```ts
request<T = unknown>(method: HttpMethod, path: string, options?: ApiRequestOptions): Promise<ApiResponse<T>>
```

- HttpMethod 为 GET、POST、PUT、PATCH 或 DELETE。
- path 必须是以单个 `/` 开头的同源相对路径（不含协议、域名或 `#`）；options 支持 query、body、signal、timeoutMs。
- ApiResponse 包含 data、status 和可选 traceId；`request` 要求响应为非空 JSON（`204` 或非 JSON 文本抛 `PROTOCOL`，撤回消息与交互确认请调用上面的具名方法）。
- request 是底层 HTTP 能力，不替应用补齐任意接口的业务约束。
- 特别是手动构造按钮、消息引用或上传参数时，调用方需确保原始协议正确。
- 泛型 T 仅影响静态类型，不能代替对外部响应的校验。

## 错误与生命周期

- QQ 业务错误及 HTTP 失败以 QQApiError 提供可用的状态码、平台码和 traceId。
- 传入 signal 并 await 请求；业务自己的重试策略应避免重复副作用。
- 默认 API 调用超时为 10000ms，可被合法的每次调用 timeoutMs 覆盖。
- 字段细节可在 [公共类型声明](./types.md) 中查阅 RequestOptions、ApiRequestOptions、QQMessagePayload、QQUploadImagePayload 和 QQFileResult。
