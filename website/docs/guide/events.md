# 原始事件

`@On(eventName)` 按 QQ 事件名精确监听。要统计所有进入分发的事件或发现 QQ 新增的事件，可在控制器里使用 `@On('*')`。

> 从 `2.3.0` 起支持通配监听和下文的四个事件体类型。旧版仍可按事件名监听群设置变更，使用 `QQEventContext` 并先检查 `ctx.raw.d` 的结构。

## 只读消息观察 {#on-message}

从 `2.15.0` 起，可用 `@OnMessage` 观察框架已经解析过的消息。默认只处理没有命中指令或附件路由的普通聊天。启动一局游戏可以用 `@Command`，房间内多人抢答可以用下面的观察器。仅等待发起者回答时使用 [`ctx.prompt`](./prompts.md)。

```ts
import { Controller, Ctx, OnMessage, type GroupMessageObservation } from 'dou-bot';

@Controller()
export class GroupActivity {
  private messages = 0;

  @OnMessage({ scene: 'group' })
  count(@Ctx() ctx: GroupMessageObservation): void {
    if (ctx.event.ambiguous || ctx.user.bot || !ctx.content.trim()) return;
    this.messages++;
  }
}
```

需要同时看到指令的成员活动统计，可写 `@OnMessage({ scene: 'group', includeCommands: true, includeAttachments: true })`。`ctx.routeKind` 分别为 `plain`、`command` 或 `attachment`。识别路由先于参数绑定和权限校验，命中指令只代表收到输入，不代表执行成功。附件没有匹配处理器时仍属普通消息。

1. 框架先按账号、会话和消息标识去重。等待中的追问优先接收同一会话同一用户的回答，成功接收的消息不会再分发。
2. 进入分发的消息先交给精确 `@On`，再交给 `@On('*')`。消息观察器遵循 `commands.ignoreBots`，按注册顺序运行，同一控制器内按方法名排序。
3. 同一条消息的所有观察器共用一份冻结快照。无论一条消息有多少附件、命中多少个附件处理器，每个观察方法最多看到一次。命令优先于附件。
4. 观察器完成后才进入原指令或附件处理流程。观察失败会单独报告，不会吞掉原指令。没有指令或附件处理器的普通聊天不会长期占用指令回复名额。

观察器不运行命令中间件、守卫或冷却。返回 `void` 并等待异步操作完成。业务若要通过 `MessageSender` 发送消息，须自行确认权限，使用本次 `ctx.target` 和 `ctx.signal`。手工被动回复要避免和指令使用相同的回复序号。

## 事件快照 {#event-info}

用 `getEventInfo(ctx)` 读取 `@On` 的统一字段。`eventName`、`eventId` 来自 QQ 事件信封，`messageId` 与 `interactionId` 分开。`groupId`、`userId` 表示原群和成员，`operatorId` 单独标明操作者。按钮、角色和正文只在相应字段可用时出现。`ctx.raw` 继续保留原始协议。

- `timestamp` 是 QQ 提供的有效秒、毫秒或日期字符串转换出的毫秒值，无法解析时省略。`ctx.receivedAt` 是本机接收时间。`effectiveAt` 在时间缺失、无效或超前时采用接收时间，和框架入退群记录一致。
- `ambiguous` 标记互相冲突的地址。成员增减只使用没有冲突的 `memberChange`，可读取 `kind`、`groupId`、`userId` 和 `at`。字段缺失时跳过相应操作，不能用操作者或昵称推断离群成员。
- 机器人自身入退群继续读取 `ctx.groupLifecycle`。快照只提供事件证据，页面授权和业务写入仍需核实当前身份与成员关系。

## 入群申请与成员变更

从 2.4.0 起，使用 `@On('GROUP_JOIN_REQUEST')` 和 `QQEventContext<QQGroupJoinRequestEvent>` 读取入群申请。`verify_info` 可能只提供 `method`，也可能包含 `verify_message` 或 `review_qa_list`。

| QQ 事件                                | 事件体类型                                       |
| -------------------------------------- | ------------------------------------------------ |
| GROUP_MEMBER_ADD / GROUP_MEMBER_REMOVE | QQGroupMemberAddEvent / QQGroupMemberRemoveEvent |
| GROUP_ADD_ROBOT / GROUP_DEL_ROBOT      | QQGroupAddRobotEvent / QQGroupDelRobotEvent      |
| FRIEND_ADD                             | QQFriendAddEvent                                 |

2.9.0 起，机器人入群和退群时可读 `ctx.groupLifecycle`。群地址缺失或 `group_id` 与 `group_openid` 冲突时该字段为空。有效时，`kind` 为 `'join'` 或 `'leave'`，`at` 为框架记录的毫秒时间。时间缺失、无效或超前时沿用接收时间。请将这个值直接用于[核验与路由登记](./multi-bot.md#入群后学习路由)，原始 `ctx.raw` 保留不变。

群事件中的 `union_group_openid` 可能缺失或为空。开启活跃成员缓存后，退群事件缺少有效的群或成员标识时，框架保留缓存并累计 `app.bots.get(appId).snapshot().events.skippedMemberRemovals`，首次和每满 100 次告警。

## 全量监听

```ts
import { Controller, Ctx, On, type QQEventContext } from 'dou-bot';

@Controller()
export class EventLogger {
  @On('*')
  observe(@Ctx() ctx: QQEventContext): void {
    console.debug(ctx.eventName);
  }
}
```

将控制器注册到模块的 `controllers`。通配监听保留真实的 `ctx.eventName` 和 `ctx.raw`。仅单独的 `*` 有通配含义，`GROUP_*` 仍按字面匹配。

- 同一事件先执行精确监听，再执行通配监听，最后进入匹配的命令、按钮或附件处理器。每个监听方法各执行一次。
- 只观察框架分发的 QQ Dispatch（`op: 0`）。不包含心跳、验签请求、被去重的重复投递或已被 `prompt` 接收的回答。
- 注册通配监听后，普通聊天和未知事件也会进入执行队列。监听方法尽量简短，日志只记录所需字段。

## 查询群基本信息

从 2.6.0 起，可在群消息处理器中主动读取群名和人数。下例的[错误分类](../api/errors.md#qq-error-classification)从 2.12.0 起可用。传入当前机器人的群 OpenID。后台任务通过 `bots.get(appId).client` 选择账号，再传入同一账号下的 `groupId`。

```ts
import { classifyQQError, type GroupMessageContext } from 'dou-bot';

async function describeGroup(ctx: GroupMessageContext) {
  try {
    const info = await ctx.client.getGroupInfo(ctx.groupId, { timeoutMs: 3000 });
    return `${info.groupName} · ${info.memberCount} 人`;
  } catch (error) {
    if (classifyQQError(error).kind === 'forbidden') {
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

[QQ 获取群基本信息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_info.get.html) 限白名单机器人使用，文档标注 30 QPS。可按[官方调用指南](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html)为机器人设置 `api: { baseUrl: 'https://api.bot.qq.com' }`。接口复用该账号的出站队列和取消信号，并在真正发起 HTTP 请求前按账号自动执行 **40 ms 间隔的 FIFO 串行节流**（上限约 25 QPS）；排队等待计入调用方的 `timeoutMs` 预算（超时报 `TRANSPORT`）。批量查询时仍应由应用控制并发与缓存周期。

## 只读 QQ 客户端 {#readonly-qq-client}

`2.14.0` 提供 `createReadonlyQQClient` 和 `createReadonlyQQClients`。适用于需要查询 QQ 的独立脚本。无需启动应用、WebSocket、Webhook 或数据库。可以读取原账号下的群资料和机器人权限。不能发送消息、修改权限、学习路由或写入身份映射。

从 `2.16.0` 起，`client.getSelf({ timeoutMs: 3000 })` 返回与主客户端相同的 `BotUser`。可用 `username` 获取昵称。`raw` 只在服务端按需读取，管理接口只返回允许展示的字段。读取自身资料不需要群地址。

### 单账号查询

```ts
import { createReadonlyQQClient, type ReadonlyQQClientOptions } from 'dou-bot';

export async function readGroup(account: ReadonlyQQClientOptions, groupId: string) {
  const client = createReadonlyQQClient(account);
  try {
    const info = await client.getGroupInfo(groupId, { timeoutMs: 3000 });
    const state = await client.getGroupBotState(groupId, { timeoutMs: 3000 });
    return { name: info.groupName, size: info.memberCount, role: state.memberRole };
  } finally {
    await client.close();
  }
}
```

账号配置包含 `appId`、`secret`，以及可选的 `api`。仅在服务端读取凭据。客户端不公开令牌、通用 HTTP 请求或 `client.api`。每次查询都会获取当前结果，批量核验时在整个批次中复用一个客户端。

### 多账号核验

```ts
import {
  createReadonlyQQClients,
  verifyGroupIdentity,
  type GroupTarget,
  type ReadonlyQQClientOptions,
  type VerifiedGroupIdentity,
} from 'dou-bot';

export async function verifyEntries(
  accounts: readonly ReadonlyQQClientOptions[],
  entries: readonly { target: GroupTarget; changedAt: VerifiedGroupIdentity['changedAt'] }[],
) {
  const clients = createReadonlyQQClients(accounts);
  try {
    const results = [];
    for (const { target, changedAt } of entries) {
      results.push(
        await verifyGroupIdentity(target, changedAt, clients.clientFor, { timeoutMs: 5000 }),
      );
    }
    return results;
  } finally {
    await clients.close();
  }
}
```

按 `appId` 精确选择原账号，缺少账号时 `clientFor` 返回 `undefined`，不会改用其他机器人。传给 `verifyGroupIdentity` 的只读客户端与目标账号不符时会得到 `unavailable`，无法据此认定群身份有误。`changedAt` 应取自待核验的地址记录。需要提交时遵循[群身份核验与退群](./identity.md#group-lifecycle)的事务与版本约定。

- 同一账号的并发读取共享令牌获取。令牌过期时按需刷新，空闲时没有后台刷新任务。只有群资料或权限请求被明确拒绝鉴权时才在原超时预算内重试一次。令牌接口失败、限频和身份不符均不自动重试。
- 群资料与权限查询按账号、接口分别以 40 毫秒间隔发起。`timeoutMs` 覆盖等令牌、排队和 HTTP 读取。可通过 `signal` 取消单次请求，其他调用者仍能使用共享令牌。用 [`classifyQQError`](../api/errors.md#qq-error-classification) 区分失败原因。
- `close()` 可重复调用，会取消等待及在途请求。关闭后的客户端不能继续查询。脚本的数据库连接、预演审批和写入由调用方管理。

## 群资料与机器人权限同步 {#group-sync}

`2.13.0` 提供可选的 `GroupSyncModule`。在需要查询的模块里导入它，注入 `GroupSyncService`。同一应用的多个模块共享一个实例。没有导入时不会注册事件处理器，也不会启用缓存和补查。

```ts
import {
  Command,
  Controller,
  Ctx,
  GroupOnly,
  GroupSyncModule,
  GroupSyncService,
  Module,
} from 'dou-bot';
import type { GroupMessageContext } from 'dou-bot';

@Controller()
@GroupOnly()
class GroupController {
  constructor(private readonly groups: GroupSyncService) {}

  @Command('群概况')
  async show(@Ctx() ctx: GroupMessageContext) {
    const target = ctx.target;
    const page = await this.groups.loadGroupDetails(
      [{ key: 'current', sources: [target] }],
      ctx.signal,
    );
    const info = page.values.get('current');
    const state = await this.groups.permissions(target, { maxAgeMs: 3000, signal: ctx.signal });
    const role = state.stale ? '待核验' : (state.role ?? '未知');
    return [info?.groupName ?? '群名暂不可用', '机器人角色 ' + role].join(' · ');
  }
}

@Module({ imports: [GroupSyncModule], controllers: [GroupController] })
class AppModule {}
```

### 群名和人数

`loadGroupDetails` 接受一页群及其有序的原账号地址 `sources`。每项传入页内唯一的 `key`，可以带 `unionGroupOpenId` 和每个地址的成员关系版本 `changedAt`。同一机器人、群地址和版本的并发查询只发一次请求。某个页面取消等待不会打断其他页面。

- 返回的 `values` 只含群名和人数。成功缓存默认 5 分钟，普通失败保留 3 秒的空结果。入口集合、顺序、版本或统一群身份变化后重新匹配缓存。接口返回的群地址或已知统一群身份不匹配时不展示。
- 一页最多等待 5 秒，同时处理 4 项，每个 QQ 请求限时 1.8 秒。同账号群资料请求至少相隔 40 毫秒，无权限时退避 60 秒，限频时退避 10 秒。每项一轮最多尝试两个可用入口，下一轮可继续尝试其他入口。
- `waited` 为真表示本次查找经过异步等待。依赖成员资格的页面应重新核实授权、当前入口和版本。不要把展示缓存用于合档、授权或路由学习。需要新证据时用 [`verifyGroupIdentity`](./identity.md#group-lifecycle)，它独立发起实时查询。

### 按原账号同步权限

同步服务在调用时固定目标账号和群地址。调用方随后复用或修改目标对象，不会改变已排队的查询、存储回调和退群处理的目标。群资料查询也会保留本次传入的备用入口及其版本。

| 方法                                        | 用途                                                                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `readGroupState(target, signal?)`           | 只读实时查询。单独调用不写入存储。返回原始状态及请求发起时间 `checkedAt`。                                                 |
| `permissions(target, { maxAgeMs, signal })` | 返回合并事件后的展示快照。默认允许 60 秒内的核验结果，设为 0 时要求实时核验。失败或有未解决的冲突时检查 `stale`。          |
| `syncGroup(target, signal?)`                | 发起交互核验并保存，返回 `synced`、`removed`、`rate-limited`、`skipped` 或 `failed`。                                      |
| `scheduleSync(target, options?)`            | 将后台核验加入队列。`beforeQuery` 可在出队时复查业务条件。`force` 只跳过成功冷却，`after` 要求查询在给定毫秒时间之后发起。 |

同一账号和群的 `bot_state` 请求合并。只读查询遇到需要保存的查询时共享回包并保存一次。每个账号单独排队，交互查询优先，同时为到期的后台任务保留机会。若巡检复核未通过，单独等候的只读查询不会触发写入。交互等待最多 2.5 秒。后台默认每账号每 3 秒一次，同群成功后冷却 10 分钟，限频时当前账号退避 60 秒。群资料与权限接口独立退避。

模块监听下文四种设置变更以及 `GROUP_ADD_ROBOT`、`GROUP_DEL_ROBOT`。每个字段分别比较事件时间和本机接收时间。撤权和授权在同一秒冲突时先保留撤权，再用冲突后发起的核验复查。缺少的管理员权限为 `null`。入退群时清除原入口的展示缓存和在途任务。应用停止时取消排队和在途查询。

### 使用自己的存储

默认使用进程内存，最多保留 10,000 个入口的权限。需要持久化时，在应用提供者的构造函数中调用一次 `groups.useStore(store)`。实现 [`GroupSyncStore`](../api/types.md#root-GroupSyncStore) 的两个方法。

1. `read(target)` 返回当前 `state` 和由 `groupPermissionView(state, proactive, proactiveAt, stale)` 生成的 `view`。`proactiveAt` 用毫秒表示，未知时传 0。
2. `write(target, observation)` 在原入口的写锁下读取最新状态。对 `snapshot`、`patch`、`failedAt` 调用 `mergeGroupPermissions(state, observation)` 再保存。初始值为 `{ stamps: {} }`。处理 `patch` 后返回提交后的状态可以省去一次回读。主动消息事件含 `proactive`，完整核验含 `snapshot.allowProactiveMsg`，用事件时间或请求发起时间避免覆盖更新的开关。`removedAt` 表示 QQ 明确报告已离群，由应用决定停用和清理规则。

业务决定查询哪些群、何时巡检和如何处理失败。展示快照不授予真人管理权限。框架不创建业务群档，不更改订阅，也不新增数据库表。直接构造 `new GroupSyncService(bots, options)` 可为独立程序设置时间间隔和存储，需要自行接入事件并在退出时等待 `onApplicationStopping()`。

## 监听群设置变更

以下四个事件都属于 `GROUP_AND_C2C_EVENT`，WebSocket 默认已订阅。自定义 `intents` 时保留 `1 << 25`。使用 Webhook 时，先在 QQ 开放平台确认对应订阅。

### 消息接收范围与主动通知

**机器人能收到哪些群消息？** 监听 [GROUP_BOT_RECV_SCOPE_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_recv_scope_change.html)，事件体类型为 [QQGroupBotRecvScopeChangeEvent](../api/types.md#root-QQGroupBotRecvScopeChangeEvent)。`recv_msg_setting` 表示当前接收范围，取值包括 `all`、`only_mention` 和 `mention_and_context`。范围变化时保留主动通知订阅。

**机器人能否主动发消息？** 监听 [GROUP_BOT_PROACTIVE_MSG_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_proactive_msg_change.html)，事件体类型为 [QQGroupBotProactiveMsgChangeEvent](../api/types.md#root-QQGroupBotProactiveMsgChangeEvent)。`allow_proactive_msg` 为 `false` 时，应用应暂停该群的主动通知。重新开启后先核对业务订阅。

这两个事件的 `previous_*` 字段记录变更前的值。核对当前设置可调用 `await ctx.client.getGroupBotState(ctx.raw.d.group_openid)`，读取 `allowProactiveMsg` 和可选的 `recvMsgSetting`。

### 机器人管理员权限与角色

从 2.7.0 起，`getGroupBotState(groupId)` 可以读取 `memberRole` 和 `adminPermissions`。只有当前机器人仍为管理员且目标项的 `groupAuthorized` 明确为 `true` 时，才按已授权处理。未返回列表、空列表或缺少某一项表示相应状态未知。请按机器人账号和群分别保存。

**哪些权限发生了变化？** 监听 [GROUP_BOT_PERMISSION_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_permission_change.html)，使用 [QQGroupBotPermissionChangeEvent](../api/types.md#root-QQGroupBotPermissionChangeEvent)。`changes` 可能含多项。遍历数组，按 `permission` 更新每一项的 `enabled`，保留未列出的权限。

**机器人是否成为管理员？** 监听 [GROUP_MEMBER_ROLE_CHANGE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_member_role_change.html)，使用 [QQGroupMemberRoleChangeEvent](../api/types.md#root-QQGroupMemberRoleChangeEvent)。`previous_member_role` 和 `member_role` 分别是变更前后的角色。升为 `admin` 时，`admin_permissions` 快照中每项的 `group_authorized` 表示群主是否授权。快照为空可能是查询失败，此时不能推断所有权限已关闭。取消管理员后应停止使用旧授权。

例如，机器人升为管理员后，移除成员的授权仍可能是 `false`。按 [QQGroupBotPermission](../api/types.md#root-QQGroupBotPermission) 的权限名分别检查 `remove_member`（移除成员）、`recall_others_message`（撤回他人消息）和 `at_all_members`（@全体成员）。

### 识别账号、群和操作者

- `group_openid` 标识群，`op_member_openid` 标识操作者。角色变更用 `member_openid` 标识变更对象，其余三个事件用 `bot_openid` 标识机器人。
- `timestamp` 只有秒级精度。连续切换设置时，多次独立操作可能具有相同的时间戳。区分事件可查看 QQ 提供的 `ctx.eventId`（可选），不要只按时间戳去重。
- 原始事件没有 `ctx.target`。用 `ctx.appId` 和 `ctx.raw.d.group_openid` 一起标识群。应用自行保存状态、检查授权并筛选广播对象。

## 控制器示例

精确监听器记录群消息设置、机器人权限和角色的变化。通配监听器记录事件名，`@OnMessage` 负责统计消息，`/events` 显示统计结果。

<<< @/../examples/events/app.module.ts

## 观察器与命令的关系

- 同一消息可先被 On 观察，再进入命令或附件处理器。
- 返回 `void`，不会自动回复；异常单独上报，不阻断后续命令。
- 不受模块、类 Guard 保护，也不能直接添加 Guard 或 Cooldown。
- prompt 已接收的回答不会进入观察器。

## 原始数据与类型

- 通过 `@Ctx()` 注入 `QQEventContext`，可读 appId、eventName、可选 eventId、raw、receivedAt、signal、client，以及在已规范化的消息和按钮事件上提供的可选 `user`、`group`。
- `QQEventContext<T>` 中的 `T` 描述 `raw.d`，默认是 `unknown`。`@On` 按事件名匹配，泛型只提供编译期提示。根据事件修改业务状态前，先核对所需字段。
- 群普通消息为 GROUP_MESSAGE_CREATE，群 @ 消息为 GROUP_AT_MESSAGE_CREATE，私聊为 C2C_MESSAGE_CREATE。
- 注册观察器不会增加 QQ 账号的事件权限。
- 日志保留事件名、错误码和业务状态，避免记录完整正文或凭证。
