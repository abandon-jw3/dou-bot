# 多机器人与主动发送

一个应用共享业务模块和数据库；每个账号独立管理连接、Token、去重、冷却和对话。

## 配置账号

在 `AppFactory.create()` 中提供 `database` 和 `bots`：

```ts
bots: [
  { appId: process.env.QQ_APP_ID!, secret: process.env.QQ_APP_SECRET! },
  { appId: process.env.QQ_APP_ID_B!, secret: process.env.QQ_APP_SECRET_B!,
    transport: { type: 'webhook' } },
],
webhook: { host: '127.0.0.1', port: 3000 },
```

- 不声明 transport 时使用 WS；账号可以混用 WS/Webhook。
- Webhook 默认路径为 `/qq/<AppID>`。
- 增删账号或更换凭证后重启应用。

## 选择发送方式

| 场景                  | 用法                                                                  |
| --------------------- | --------------------------------------------------------------------- |
| 回复收到的命令        | 返回消息或 `await ctx.reply(...)`                                     |
| 当前流程调用 QQ API   | `ctx.client`，绑定来源机器人                                          |
| 外部 WS、定时任务通知 | 注入 `MessageSender`，传入完整目标                                    |
| 批量群发 / 多目标广播 | 注入 `MessageSender`，调用 `broadcast(recipients, message, options?)` |
| 指定账号调用 API      | 注入 `BotManager`，使用 `bots.get(appId).client`                      |

- 从消息或按钮保存 `ctx.target`，它包含 `appId`、`scene` 和该账号下的 OpenID。
- 用 `@On` [监听群设置变更](./events.md#监听群设置变更)，按账号和群分别处理消息接收范围、主动消息开关、机器人权限与角色。
- **同一真实群在不同机器人下的 groupId 不能互换。** 用户 ID 也按账号和场景保存。
- 后台任务只保存地址及业务数据，不保存 Context 或 `ctx.client`。
- 主动发送仍需 QQ 权限与配额；发送失败不会自动换账号。

完整代码与离线测试见 [多机器人通知示例](../examples/multi-bot.md)。

## 只提供群 OpenID

`MessageSender.sendMessage({ scene: 'group', groupId }, message)` 会查询已保存的归属：

- 已验证的群消息、群按钮会记录该账号的群地址。
- 无候选报 `ROUTE_NOT_FOUND`，多个候选报 `ROUTE_AMBIGUOUS`。
- 注入 `GroupRoutes`，用 `bind({ appId, scene: 'group', groupId })` 指定归属。
- `unbind(groupId)` 仅移除偏好，保留已学习地址。
- 私聊发送必须指定 appId；归属记录不会获得额外的平台发送权限。

## 入群后学习路由

收到 `GROUP_ADD_ROBOT` 时，框架默认只处理入群状态。希望在首条群消息之前登记发送地址的项目，可在业务完成核验后调用 `await routes.learn({ scene: 'group', appId, groupId })`。同一地址重复登记只保留一份记录。已有的首选账号仍然生效。

以下示例要求开启统一身份，且本次入群的群地址已有可信映射。在收到接口响应之前，机器人可能已经退群或再次入群，因此同时传入本次入群的时间。

```ts
import { Controller, Ctx, GroupRoutes, IdentityService, On } from 'dou-bot';
import type { QQEventContext, QQGroupAddRobotEvent } from 'dou-bot';

@Controller()
export class JoinController {
  constructor(
    private readonly routes: GroupRoutes,
    private readonly identities: IdentityService,
  ) {}

  @On('GROUP_ADD_ROBOT')
  async joined(@Ctx() ctx: QQEventContext<QQGroupAddRobotEvent>) {
    const { group_openid: groupId, timestamp } = ctx.raw.d;
    const group = await this.identities.getGroup(ctx.appId, groupId);
    if (!group?.identityId || !group.unionOpenId) return;
    const info = await ctx.client.getGroupInfo(groupId, { signal: ctx.signal, timeoutMs: 3000 });
    if (info.groupOpenId !== groupId || info.unionGroupOpenId !== group.unionOpenId) return;
    const joinedAt = timestamp < 1e12 ? timestamp * 1000 : timestamp;
    await this.routes.learn(
      { scene: 'group', appId: ctx.appId, groupId },
      { identityId: group.identityId, joinedAt },
    );
  }
}
```

- 开启统一身份时，`learn` 只更新当前账号已登记且仍在群的地址。传入核验条件时，统一群编号与入群时间也必须匹配。地址不可用或核验条件不符会抛出 `ROUTE_NOT_FOUND`。
- 未开启统一身份时，`learn(target)` 可以登记新地址。传入核验条件会被拒绝。目标必须是已配置的机器人和该账号的群 OpenID，非法参数会抛出 `HANDLER_CONTRACT`。
- `learn` 本身不请求 QQ，不发送消息，也不会创建成员活跃记录或被动回复窗口。仍需检查[主动消息权限和业务订阅](./events.md#监听群设置变更)。

## 批量广播与发送限流

对多个目标批量发送时，使用 `MessageSender.broadcast()`，框架会结合按账号主动限流、优先级调度与群被动窗口复用并发投递并汇总结果：

```ts
const summary = await this.sender.broadcast(
  subscriptions, // SendTarget[] 或含 { target: SendTarget } 的业务对象数组
  (item) => `开播提醒：${item.title}`,
  {
    priority: 'low',
    passive: 'prefer',
    ttlMs: 120_000,
    beforeSend: async (item, delivery, signal, target) => {
      const stillEnabled = await this.store.isSubscribed(item.id, target.appId, signal);
      return stillEnabled ? true : false;
    },
    onItemResult: (entry) => {
      if (entry.status !== 'sent') console.warn('广播未送达', entry.index, entry.status);
    },
  },
);
```

### `MessageSender.broadcast()` 选项与结果

- `recipients` 可直接传 `SendTarget[]` 或含 `{ target: SendTarget }` 的对象数组；`message` 可为静态消息或 `(recipient) => MessageInput`。单条失败不中断其他目标，最终返回只读 `BroadcastResult`（`total`、`sent`、`sentPassive`、`sentActive`、`failed`、`expired`、`cancelled`、`failures`）。
- `priority` 支持 `'high' | 'normal' | 'low'`（默认 `'normal'`）。交互式被动回复拥有最高优先级，大批量广播建议设为 `'low'`，避免挤占实时命令回复。
- `ttlMs` 为单条消息排队与复核前的生存期（正整数 ms），超时报 `BROADCAST_EXPIRED`（汇总计入 `expired`）；`signal` 可取消剩余未发条目（计入 `cancelled`）；`onItemResult` 在每条结束后回调（异常会上报 `onError`，不中断其余条目）。
- `beforeSend(recipient, delivery, signal, target)` 在每条消息排队轮到真正发送前逐次执行（`delivery` 为 `'passive' | 'active'`，超时为 `min(expiresAt, now + requestTimeoutMs)`，超时报 `BROADCAST_EXPIRED`）。返回 `false` 取消该次发送（计入 `cancelled`），返回 `true` 原样发送，或返回替换消息（编码字节数不得超过原消息预留大小，否则报 `RESOURCE_LIMIT`）。
- `sendMessage()` 同样支持 `SendOptions` 中的 `priority`、`passive` 和 `ttlMs`。

### 主动限流与群被动窗口复用

- **按账号主动限流（`outbound.active`）**：未携带回复引用的主动发送按账号独立限流，默认每分钟最多 55 条、按 `Math.ceil(60000 / maxPerMinute)` 控制最小启动间隔、每账号队列上限 5000。命中 QQ 限流错误（HTTP `429` 或 `40054` / `22009` / `40034100`）时，仅暂停该账号并按指数退避（基准 `rateLimitBackoffMs` 默认 5000 ms，上限 60000 ms），默认自动重试 1 次（`maxRateLimitRetries`）。将 `maxPerMinute` 设为 `0` 可禁用主动限流。
- **群被动窗口自动复用（`outbound.passiveReuse`）**：默认开启。账号收到群内非机器人消息时缓存该群最新 `msg_id`（默认有效 59 分钟 `3540000` ms，单条最多复用 5 次，交互处理器运行期间为当次回复预留最后 1 个名额）。向群主动发送且 `passive: 'prefer'`（默认）时，有可用窗口直接走被动快车道且不消耗每分钟主动配额；排队期间若该群收到新消息，会自动把等待中的任务升级为被动发送；若被动复用被 QQ 拒绝且 `fallbackToActive: true`（默认），会自动失效该窗口并回退一次到主动队列。
- `passive: 'only'` 仅使用被动窗口（无可用窗口时，未设 `ttlMs` 立即报 `BROADCAST_EXPIRED`，设置了 `ttlMs` 则在有效期内等待新群消息唤醒）；`passive: 'never'` 强制走主动队列。
- 完整限流与复用参数见 [完整配置](./configuration.md#出站队列)，运行期指标见 [容量与运行监测](./capacity.md)。

## 单独停止与恢复

```ts
await app.bots.get(appId).stop();
await app.bots.get(appId).start();
```

- 停止一个账号不重建共享服务，其他账号继续工作。
- 部分账号不可用时 `app.status` 为 `degraded`，逐账号检查 `status`。
- 全部账号初始启动失败，或共享服务、数据库初始化失败，会导致应用启动失败。
- `app.close()` 关闭整个应用；关闭后创建新应用才能再次运行。
