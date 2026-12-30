# 权限、回复与按钮

## 限制谁能使用

| 业务要求                   | 声明                                           |
| -------------------------- | ---------------------------------------------- |
| 只在群聊使用               | `@GroupOnly()`                                 |
| 只在私聊使用               | `@PrivateOnly()`                               |
| 固定用户名单               | `@UsersOnly(['openid'], { scene: 'private' })` |
| 仅群主                     | `@GroupRoles('owner')`                         |
| 群主或管理员               | `@GroupManagersOnly()`                         |
| 数据库权限、订阅等动态规则 | 注册 Guard，再用 `@UseGuards(GuardClass)`      |

- 场景与名单规则可用于命令、按钮、附件处理器。
- 群角色规则只用于命令或附件，角色缺失时拒绝。控制器含 `@OnButton` 时，把 `@GroupManagersOnly()` 或 `@GroupRoles(...)` 放在对应命令或附件方法上。类级或模块级角色规则覆盖到按钮会使应用创建时报 `CONFIG`。
- UsersOnly 使用事件 OpenID，可限定 scene/groupId。多个账号有不同名单时，用自定义 Guard 同时检查 `ctx.appId`。
- 方法规则保护单个入口，控制器规则保护该类入口；模块规则只覆盖自己的 controllers，不传播到导入模块。
- 规则逐层累加，不因方法声明而覆盖类规则；重复声明也会重复执行。不要在原始 On 中代替入口授权。

## 自定义权限

- Guard 注册为 Provider，可注入权限服务；UseGuards 接收令牌，不接收手动创建的实例。
- `canActivate(ctx)` 支持同步或异步返回 true、false、`{ allow: false, message: '没有权限' }`。
- false 静默拒绝，带 message 可提示；抛错属于故障，不直接回显内部异常。
- `GuardContext` 提供 appId、userId、scene、target、signal；按 kind 区分 command、button、attachment。
- Guard 不能读取已绑定的命令参数；共享查询结果使用 [上下文中间件](context.md)。
- 示例见 [命令与权限模块](../assets/minimal-module.ts)。

## 限制重复调用

```ts
@Cooldown({ scope: 'user', durationMs: 3000, message: '请稍后再试。' })
```

将它加到命令、按钮或附件方法上，一个方法最多一个。

| scope   | 共享范围                   |
| ------- | -------------------------- |
| user    | 当前会话内的同一用户       |
| session | 当前群或当前私聊           |
| command | 该处理器的全部调用者和会话 |

- 按账号隔离；命令别名共享冷却，不同处理器各自计时。
- message 省略时提示剩余时间，false 静默拒绝。
- Guard 或参数校验失败不占冷却；进入处理器后失败不自动退还。
- 冷却从进入处理器起算，不保证前次任务已结束；禁止任务重叠需业务互斥。
- 冷却重启后清空，不适合跨进程计费；大量记录时按需配置 `execution.cooldownMaxEntries`，默认 10,000。

## 发送回复和图片

- 命令和附件处理器返回消息或调用 `ctx.reply()` 时，框架使用 `msg_id` 被动回复。同一消息的回复按序发送，仍受出站并发、队列容量和字节预算约束。按钮需要事件 ID，见下文。
- 多步回复使用 `await ctx.reply(...)` 并返回 void；`ctx.send(...)` 为普通主动发送，受 QQ 权限和频控限制。
- 常用构建器：text、image、markdown、keyboard、button，均从 `dou-bot` 导入。
- 图片可用 HTTP(S) URL、有效二进制或 UploadedImage。业务渲染服务返回图片后，用 `image(...)` 构造消息。
- UploadedImage 受机器人和目标限制，不能直接跨账号或跨群复用。

## 群禁言查询与成员禁言

使用 [群管理模块](../assets/moderation-module.ts) 和 [离线测试](../assets/moderation-module.test.ts)。导入 `ModerationModule`，用 QQ 的提及功能发送 `/禁言 @成员 10m` 或 `/解禁 @成员`。示例默认禁言 10 分钟，用 `choices` 限定可选时长，用 `@Rest()` 拒绝多余正文。按业务调整选项，启用 `commands.invalidInput: 'reply'` 可自动提示缺参和无效时长。

1. 操作者由方法上的 `@GroupManagersOnly()` 校验。机器人自身还需具备目标群管理员身份。
2. 示例用 `@Arg(0, { required: true })` 接收提及标记，核对 `ctx.mentions` 后只把一名普通成员的 OpenID 传给接口。示例要求目标明确标为非机器人且角色为 member。资料不足时先核验，禁止用 QQ 号或引用索引推测目标。见 [提及与引用](attachments-identity.md#提及与引用)。
3. 等待写操作成功后直接反馈。若另需统计人数，单独查询，读失败时保留写入结果。写入超时且结果不明时先查状态，避免盲目重试。

在当前处理器用 `ctx.client`，后台用 `bots.get(appId).client`。

- `getGroupMuteState(groupId)` 返回全员规则 `globalRule` 与禁言成员列表 `members`。该接口用于[查询群禁言状态](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_restrict_chat_setting.get.html)。
- `muteGroupMember(groupId, userId, until)` 默认新增禁言。修改已有到期时间传第四参 `{ op: 'update' }`。`until` 支持毫秒数、`'30s'`、`'10m'`、`'2h'`、`'7d'`、Date 或 RFC3339 时间戳，最长 30 天。
- `unmuteGroupMember(groupId, userId)` 解除禁言。`setGroupMemberMutes(groupId, changes)` 每批处理 1～20 人，支持 add、update、del。[成员禁言接口](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_restrict_chat_setting.post.html) 只对普通成员新增或更新禁言，不能修改全员规则。
- 主动获取群名和人数见 [多机器人](multi-bot.md) 中的 `getGroupInfo`，群资料不会改变事件身份或授权。
- 用 [群设置变更事件](multi-bot.md#监听群设置变更) 监听接收范围、主动消息开关、机器人管理员权限与角色。`getGroupBotState` 可查询当前接收设置、主动开关和角色，逐项授权见[权限变更与快照](multi-bot.md#机器人管理员权限与角色)。

## 添加确认按钮

```ts
import { Command, Controller, Ctx, OnButton, Route, button, keyboard, markdown } from 'dou-bot';
import type { ButtonContext } from 'dou-bot';

@Controller()
export class ConfirmationController {
  @Command('确认')
  ask() {
    return markdown('是否确认？', {
      keyboard: keyboard([button.callback('confirm-1', '确认', 'continue')]),
    });
  }

  @OnButton(/^confirm-/)
  confirm(@Route() buttonId: string, @Ctx() ctx: ButtonContext): string | undefined {
    if (ctx.data !== 'continue' || !ctx.eventId) return;
    return `已确认（${buttonId}）。`;
  }
}
```

- 注册到模块的 controllers。示例只回显点击。真实订单或群管理操作使用有时效的一次性令牌，在服务端绑定账号、会话、操作者、操作目标与业务状态。点击时重新核验当前权限并防止重放。
- `@OnButton` 支持单个 ID、ID 数组或 `RegExp`（先匹配精确 ID；正则跨控制器按模块导入与控制器注册顺序、同一控制器内按方法名字典序匹配，避免重叠正则），可用 `@Route()` 读取实际 `buttonId`；`ctx.data` 是业务字符串，不自动解析 JSON，也不是权限凭证。
- 入站 `d.id` 是 `ctx.interactionId`，用于 ACK。顶层 `id` 是 `ctx.eventId`，被动回复时发送为 `event_id`。缺少顶层 ID 时，处理器返回消息和 `ctx.reply()` 会报 `INVALID_STATE`；需要主动发送时显式调用 `await ctx.send(...)` 并返回 void。
- Guard 拒绝、冷却提示和 `onHandlerError` 的错误回复有顶层 ID 时走被动回复，缺少时回退为主动发送。需要静默拒绝时返回 false 或配置 `message: false`。
- link 打开 HTTP(S) 或客户端/小程序识别的 scheme（拒绝 `javascript:`/`data:`/`file:` 等危险协议）；command 发送包含应用前缀的命令（支持 `enter`、`reply` 引用本消息、`modal` 手机端二次确认框、`anchor: 1 | 'image-picker'` 手机端单聊唤起选图器），不进入 OnButton。
- callback 支持 `groupId` 互斥分组（同一键盘内同组任一按钮被点击后其余变灰不可点）；按钮 `style` 支持 `'secondary'`（0 灰线框）、`'primary'`（1 蓝线框）、`2`（PC 紫色图标）、`'danger'`（3 白底红字）、`'filled'`（4 蓝底白字），以及 `unsupportTips` 降级提示；`keyboard(..., { style: { fontSize: 'small' } })` 可设为小号按钮。
- 群管理者按钮用 `permission: { type: 'managers' }`，仅发到群聊；不据此推断操作者的 Role。
- 默认自动确认只表示“收到点击”（`code = 0`）。manual 模式进入处理器后调用 `await ctx.ack(code?)`（`InteractionAckCode`：`0` 成功、`1` 操作失败、`2` 操作频繁、`3` 重复操作、`4` 没有权限、`5` 仅管理员操作）；在进入处理器前的任一阶段被拒绝或失败时（中间件、Guard、`@ContextValue`、冷却），框架都会以 `code = 0` 补偿确认。
- `ButtonContext` 有 `reply`、`send`、`ack` 与可选 `timestamp`（`GroupButtonContext` 另有顶层 `groupId`），没有 `prompt`；需要追问时用 command 按钮引导进入命令。
- 点击没有携带 `button_data` 时 `ctx.data` 为空字符串。自动 ACK 成功与后续业务结果分开判断。

### 一维按钮数组自动分行

QQ 自定义键盘限制为 **1～5 行**、每行 **1～5 个按钮**。`keyboard(btns, perRow?, options?)` 按传入顺序排列按钮；假设一维数组 `btns` 有 5 个按钮：

| 调用                     | 从上到下每行的按钮数 |
| ------------------------ | -------------------- |
| `keyboard(btns, 4)`      | 4、1                 |
| `keyboard(btns, [2, 3])` | 2、3                 |
| `keyboard(btns)`         | 每行 1 个，共 5 行   |

每个行宽都是 1～5 的整数，总行数不能超过 5 行（例如 9 个按钮需传入 `perRow` 如 `4` 或 `[2, 3]` 控制在 5 行以内）。传入行宽数组时，最后一个宽度用于所有剩余行。

## 事件观察与错误

- `2.15.0` 支持 `@OnMessage({ scene: 'group' })` 配合 `@Ctx() ctx: GroupMessageObservation` 观察普通群消息。默认跳过已匹配的指令和附件路由，显式设置 `includeCommands` 或 `includeAttachments` 可包含相应消息。`ctx.prompt` 已接收的回答不参与分发。观察器只返回 void，不执行指令中间件与守卫，不能直接回复或追问。
- 对原始事件用 `getEventInfo(ctx)` 获取分发前的地址、角色与时间快照。区分本机接收时间 `ctx.receivedAt`、平台毫秒时间 `timestamp` 和框架采用的 `effectiveAt`。成员变动只取 `memberChange`，不能将操作者当作退出成员。

- 观察指定事件用 `@On('事件名')`。全量统计或排查新事件用 `@On('*')`，参数为 `@Ctx() ctx: QQEventContext`，返回 `void`。用 `ctx.eventName` 区分事件，先检查 `ctx.raw.d` 的结构再读取。只记录必要字段。
- 从 `2.3.0` 起，只有单独的 `*` 能通配，`GROUP_*` 仍按字面匹配。旧版会把 `*` 当作普通事件名。升级时检查已有的 `@On('*')`，可用 `dou-bot/testing` 投递未注册的事件验证。
- 精确监听先执行，接着是通配监听，再进入业务处理器。避免两处重复处理同一业务。通配监听只覆盖进入分发的事件，不扩大 QQ 订阅范围，也不会重复收到被去重或被 `prompt` 接收的消息。
- 原始 On 不执行入口 Guard、中间件或冷却，也没有消息 reply；自动处理文件用 OnAttachment。
- `commands.ignoreBots` 默认开启，阻止其他机器人的消息触发命令、附件处理器与 `@OnMessage`。显式设为 false 只放开这些入口。机器人消息仍不写入 `GroupMembers`，也不开启被动回复窗口。原始 `@On` 始终可以观察事件。
- `MessageContext` 可读取 `rawContent`、`mentions`、`mentionedBot`、`faces` 和可选的 `messageType`、`reference`。指令匹配使用移除内联附件、表情标签和已确认的前导自身提及后的 `content`。需要精确原文时用 `rawContent`。
- `GuardContext` 与 `MiddlewareContext` 先按 `kind` 收窄到 command 或 attachment，`rawContent`、`mentions`、`mentionedBot`、`faces`、`reference` 均为可选字段，例如 `ctx.mentions ?? []`。这两个上下文没有顶层 `messageType`。
- 外部请求传入 `ctx.signal` 并等待完成；执行结束后不再使用旧 Context。
- 异常处理推荐在应用入口配置 `AppOptions.onHandlerError(error, context)`（`context` 提供 `phase`、`appId`、`scene`、`userId`、`groupId?`、`controller`、`method`、`route`、`replied`）：返回消息或 `{ reply?, report? }` 统一映射业务提示（`report: false`）与通用兜底文案（同时覆盖 `middleware`/`guard`/`context`/`cooldown` 阶段故障，参数解析错误由 `invalidInput` 独立控制）；回调受 `execution.errorHandlerTimeoutMs`（默认 `1000` ms，超时抛 `CONTEXT_TIMEOUT`）约束，未知异常仍交给 `onError` 或日志，不将凭证、完整响应或堆栈发到聊天中。
- 手工回复或发出追问后，处理器通常返回 void。框架在手工回复已成功或仍在发送时抑制重复的错误提示。若发送已失败且没有其他手工回复，`onHandlerError` 仍可提供兜底回复。
