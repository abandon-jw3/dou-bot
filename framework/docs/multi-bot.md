# 多机器人应用

在同一个应用中连接多个账号，共享业务服务并明确选择发送方。

## 创建应用

- 一个应用共享 Module、Controller、Provider 和 PostgreSQL 连接池。
- 每个机器人独立保存凭证、Token、连接、去重、prompt 和回复状态。
- 启动时确定机器人列表；增删账号或更新凭证需要重启应用。

```ts
import { AppFactory } from 'dou-bot';
import { AppModule } from './app.module.js';

const app = await AppFactory.create(AppModule, {
  database: {
    host: '127.0.0.1',
    user: 'bot',
    database: 'bot',
    password: process.env.DATABASE_PASSWORD!,
  },
  bots: [
    { appId: process.env.QQ_APP_ID_A!, secret: process.env.QQ_SECRET_A! },
    {
      appId: process.env.QQ_APP_ID_B!,
      secret: process.env.QQ_SECRET_B!,
      transport: { type: 'webhook' },
    },
  ],
  webhook: { host: '127.0.0.1', port: 3000 },
});
await app.start();
```

- `create()` 校验配置和模块图；`start()` 才连接数据库、构造服务并接入 QQ。
- 首次部署先显式执行 [数据库迁移](database.md)。启动不会自动建表。
- Webhook 默认路径为 `/qq/<AppID>`。共用一个 HTTP 监听入口，逐账号校验请求头与签名。
- 自己管理 HTTP 服务时设置 `webhook.listen: false`，使用 `app.webhookHandler()`。

### Webhook 请求限制

- 在账号的 `transport` 中配置；以下为默认值。
- `maxConcurrentRequests: 64`：读取正文和验签共享请求名额；满时返回 503。
- `readTimeoutMs: 10000`：读取正文的最长等待时间，超时返回 408。
- `verifyTimeoutMs: 10000`：异步验签的最长等待时间，超时返回 503，不执行消息。
- `maxBodyBytes: 1048576`：单个正文最多 1 MiB，超限返回 413。
- 验签失败或时间戳过期返回 403。超时或断线后，仍在运行的底层验签继续占用名额，直到完成；关闭应用受统一关闭期限约束。

## 回复与主动发送

- 命令中返回消息或使用 `ctx.reply()`，自动由来源机器人回复。
- `ctx.client` 绑定来源机器人和当前执行；执行结束后不能复用。
- 外部 WS、定时任务使用注入的 `MessageSender` 或 `BotManager`。
- 群通知默认优先复用被动回复窗口。下面的示例通过 `passive: 'never'` 明确要求主动发送。两种方式都受出站队列容量限制。
- 在事件中跨账号发送时传入 `{ signal: ctx.signal }` 并等待完成；错误记录可同时提供来源 `sourceAppId` 和发送方 `appId`。

```ts
import { Injectable, MessageSender } from 'dou-bot';
import type { BotTarget } from 'dou-bot';

@Injectable()
export class Notifications {
  constructor(private readonly sender: MessageSender) {}

  async notify(target: BotTarget): Promise<void> {
    await this.sender.sendMessage(target, '有新的消息', { passive: 'never' });
  }
}
```

处理消息或按钮时，业务可保存完整的 `ctx.target`。它包含 `appId`、场景和该机器人收到的 OpenID。

**同一真实群，在不同机器人下的 groupId 可能不同。** 地址必须按 `(appId, groupId)` 保存；可选身份域可识别同一群，发送时仍须使用对应账号的 OpenID。

## 查询群基本信息

从 2.6.0-rc.1 起，可在群消息处理器中主动读取群名和人数。传入当前机器人的群 OpenID。后台任务通过 `bots.get(appId).client` 选择账号，再传入同一账号下的 `groupId`。

```ts
import { QQApiError, type GroupMessageContext } from 'dou-bot';

async function describeGroup(ctx: GroupMessageContext) {
  try {
    const info = await ctx.client.getGroupInfo(ctx.groupId, { timeoutMs: 3000 });
    return `${info.groupName} · ${info.memberCount} 人`;
  } catch (error) {
    if (error instanceof QQApiError && String(error.qqCode) === '11253') {
      return '当前机器人尚未开通群资料查询。';
    }
    throw error;
  }
}
```

`client.getGroupInfo()` 返回只读的 `GroupBasicInfo`。`client.api.getGroupInfo()` 返回使用 QQ 字段名的 `QQGroupInfo`。按需要选择其中一种，每次调用都会发送请求。

| 群资料           | GroupBasicInfo                    | QQGroupInfo                                           |
| ---------------- | --------------------------------- | ----------------------------------------------------- |
| 当前群 OpenID    | `groupOpenId`                     | `group_openid`                                        |
| 群名称           | `groupName`                       | `group_name`                                          |
| 群成员人数       | `memberCount`                     | `group_member_num`                                    |
| 简介、分类、标签 | `description`、`category`、`tags` | `group_finger_memo`、`group_class_text`、`group_tags` |
| 跨应用群标识     | `unionGroupOpenId`                | `union_group_openid`                                  |
| 群主标识         | `ownerOpenId`、`ownerUnionOpenId` | `owner_openid`、`owner_union_openid`                  |

后三行字段可能缺失。返回的群 OpenID 必须匹配请求，群名和人数必须有效，否则抛出 `FrameworkError`（`PROTOCOL`）。查询不更新身份映射、群路由或事件里的 `GroupInfo`。展示时只使用需要的字段，群主标识请留在服务端。

[QQ 获取群基本信息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_info.get.html) 限白名单机器人使用，文档标注 30 QPS。可按[官方调用指南](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html)为机器人设置 `api: { baseUrl: 'https://api.bot.qq.com' }`。接口复用该账号的出站队列和取消信号。SDK 在 HTTP 请求发起前按账号控制群资料查询间隔，应用负责控制并发、缓存和失败退避。

## 监听群设置变更

在控制器里用 `@On('事件名')` 监听，参数写作 `@Ctx() ctx: QQEventContext<T>`，返回 `void`。从 `dou-bot` 导入对应的事件体类型作为 `T`，通过 `ctx.raw.d` 读取字段。泛型只提供编译期提示，框架原样传递事件体。

以下四个事件都属于 `GROUP_AND_C2C_EVENT`（`1 << 25`），WebSocket 默认已包含。使用 Webhook 时，在 QQ 开放平台确认相应事件订阅。按 `(ctx.appId, ctx.raw.d.group_openid)` 区分账号和群。`op_member_openid` 标识操作者，`timestamp` 为 Unix 秒。同一秒可有多次变更，不能只按时间戳去重。

### 消息接收范围与主动通知

| QQ 事件                                                                                                                      | 事件体类型                          | 变更前 → 变更后                                        |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------ |
| [GROUP_BOT_RECV_SCOPE_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_recv_scope_change.html)       | `QQGroupBotRecvScopeChangeEvent`    | `previous_recv_msg_setting` → `recv_msg_setting`       |
| [GROUP_BOT_PROACTIVE_MSG_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_proactive_msg_change.html) | `QQGroupBotProactiveMsgChangeEvent` | `previous_allow_proactive_msg` → `allow_proactive_msg` |

这两个事件用 `bot_openid` 标识机器人。接收范围（`all`、`only_mention`、`mention_and_context`）只描述机器人能收到哪些消息。收到 `allow_proactive_msg: false` 时，应用应暂停该账号在该群的主动通知，保留业务订阅。重新开启后仍需核对订阅。需要核对当前值时可调用 `ctx.client.getGroupBotState(ctx.raw.d.group_openid)`。

### 机器人管理员权限与角色

- [GROUP_BOT_PERMISSION_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_permission_change.html) 使用 `QQGroupBotPermissionChangeEvent`。`bot_openid` 标识机器人。遍历 `changes`，每项的 `enabled` 是变更后的布尔值。只更新列出的权限，保留未出现的权限。
- [GROUP_MEMBER_ROLE_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_member_role_change.html) 使用 `QQGroupMemberRoleChangeEvent`。QQ 在机器人角色改变时以 `member_openid` 标识变更对象。`previous_member_role` 和 `member_role` 分别为变更前后的角色。升为管理员时可从 `admin_permissions` 快照读取各项的 `group_authorized`。快照为空可能是查询失败，不能据此判定全部权限已关闭。取消管理员后停止使用旧授权。

两种列表都用 `QQGroupBotPermission` 表示权限名，包括 `remove_member`（移除成员）、`recall_others_message`（撤回他人消息）和 `at_all_members`（@全体成员）。框架不自动保存群设置、改变广播队列或调整业务授权。

## 其他原始事件

通过 `@On('GROUP_JOIN_REQUEST')` 与 `QQEventContext<QQGroupJoinRequestEvent>` 读取入群申请。验证信息可能只有 `method`，也可能包含 `verify_message` 或 `review_qa_list`。类型参数仅提供编辑器提示，处理前仍需检查实际字段。

| QQ 事件                                | 事件体类型                                       |
| -------------------------------------- | ------------------------------------------------ |
| GROUP_MEMBER_ADD / GROUP_MEMBER_REMOVE | QQGroupMemberAddEvent / QQGroupMemberRemoveEvent |
| GROUP_ADD_ROBOT / GROUP_DEL_ROBOT      | QQGroupAddRobotEvent / QQGroupDelRobotEvent      |
| FRIEND_ADD                             | QQFriendAddEvent                                 |

上述群事件及群设置、权限、角色变更事件均声明了可选的 `union_group_openid`。QQ 可能省略这个字段或发送空字符串。

## 处理 QQ 接口失败

HTTP 失败或正文包含非零业务码时，普通 API 和令牌请求都会抛出 `QQApiError`。框架错误分类是 `error.code === 'QQ_API'`，QQ 平台码从 `error.qqCode` 读取，可能是数字或字符串。当前源码优先采用非零 `err_code`，否则检查 `code`。数值 0 和字符串 `'0'` 都表示该字段未报错。追踪标识 `error.traceId` 优先取 `X-Tps-Trace-Id` 响应头，再取正文 `trace_id`。这些字段均可能缺失。

广播要逐项检查 `onItemResult` 或结果中的 `failures`。收到 `40034105` 时先暂停对应账号和群的发送，核实权限。不要因为一次失败永久删除订阅，也不要自动重放结果不明的写请求。

本地候选版 2.6.0-rc.3 的 `beforeSend(recipient, delivery, signal, target)` 在排队结束、每次实际发送尝试前执行。复核使用已确定账号的只读目标 `target`。可异步核实资格，过期或停止时 `signal` 会取消。复核未通过不会扣除本地额度。返回 `false` 只取消当前收件人，返回 `true` 沿用消息，也可返回不超过原消息预留字节数的新消息。抛错时本次不发。检查占用出站槽位，请使用短查询，避免在回调里等待同一出站队列。已发出的请求无法撤回。

## 群归属选择

- `sendMessage({ appId, scene: 'group', groupId }, message)`：明确选择机器人。
- `sendMessage({ scene: 'group', groupId }, message)`：查询持久化归属。
- 群消息和群按钮经过验证后，框架记录该账号的群地址。普通群消息不会触发未匹配的业务处理器。
- 无记录：`ROUTE_NOT_FOUND`；多个账号候选：`ROUTE_AMBIGUOUS`。
- 使用 `GroupRoutes.bind({ appId, scene: 'group', groupId })` 设置明确归属；`unbind(groupId)` 只移除偏好，保留已学习地址。
- 选中的机器人离线、停用或不在当前配置中时，发送失败；不自动换账号。
- 私聊主动发送必须提供 `appId`。群归属不证明该机器人拥有发送权限。

## 生命周期

| 时机                     | 钩子                            |
| ------------------------ | ------------------------------- |
| 数据库就绪、账号尚未启动 | `onModuleInit(signal)`          |
| 可用账号已启动           | `onApplicationReady(signal)`    |
| 停止接纳新任务           | `onApplicationStopping(signal)` |
| 在途工作排空后           | `onModuleDestroy(signal)`       |

- 外部 WS、定时器放在 `onApplicationReady` 启动，在停止钩子中关闭。
- 部分账号失败时应用为 `degraded`，其他账号继续运行。
- 全部账号初始启动失败，或数据库/共享服务初始化失败，应用启动失败并清理资源。
- `app.bots.get(appId).stop()` 只停止该账号；`start()` 显式恢复它，不重建共享服务。
- 可以缓存该账号的 `client`；停止期间请求失败，恢复后继续使用。`ctx.client` 仍仅限当前执行。
- `app.close()` 关闭整个应用；关闭后不能重启同一个应用对象。

## 容量与交付

- 入站 `execution` 默认并发 8、等待 1000、保留数据 16 MiB；出站快平面 `outbound` 默认并发 64、等待 2000、保留数据 64 MiB，按 `interactive > high > normal > low` 优先级分道并按账号轮转。
- **双平面出站与被动窗口复用**：命令/按钮回复（`ctx.reply()` / 返回值）走快平面 `interactive` 通道，不受后台群发排队阻塞；主动群发默认开启每机器人 `55/分钟` 主动限流（`outbound.active`）与 59 分钟（`3540000` ms，上限 59 分 50 秒）/ 5 次的群被动窗口自动复用（`outbound.passiveReuse`，自动忽略 `author.bot === true` 的其他机器人发言），支持按群发事件动态晋升与单次被动失败自动回退。
- 批量群发推荐直接调用 `MessageSender.broadcast(recipients, message, options)`：`message` 支持静态 `MessageInput` 或按接收方定制的 `(recipient) => MessageInput` 函数；支持 `priority`（`high`/`normal`/`low`）、`passive`（`prefer`/`never`/`only`）、`ttlMs` 与逐条 `onItemResult` 回调。
- 已接纳工作按账号轮流执行。prompt 等待时释放入站执行名额。
- 图片上传和发送使用同一个出站名额；Token、协议确认不排在用户消息后面。
- `snapshot()` 提供应用、各账号、快平面 `outbound`、主动调度器 `activeOutbound` 与连接池状态。
- 消息任务、冷却、被动窗口和主动配额均在进程内存中（要求每个 `appId` 至多由单个进程托管）。进程重启后不恢复未完成消息，也不保证跨进程只执行一次。

## 离线测试

```ts
import { createMultiTestApplication } from 'dou-bot/testing';
const h = await createMultiTestApplication(AppModule, {
  bots: [{ appId: 'a' }, { appId: 'b' }],
});
await h.app.start();
await h.dispatch('a', {
  op: 0,
  t: 'C2C_MESSAGE_CREATE',
  d: { id: 'm', content: '/hello', author: { user_openid: 'u' } },
});
await h.app.close();
```

- 离线测试不连接 PostgreSQL 或 QQ；上线前用自己的账号检查实际收发。
- `createTestApplication` 提供单账号测试视图，`h.app.snapshot()` 返回该账号的 `BotSnapshot`。
