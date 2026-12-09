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
- 群角色规则只用于命令或附件处理器；角色缺失时拒绝。按钮没有足够的角色信息，不能直接使用这两个角色装饰器。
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

- 命令、附件和按钮处理器返回字符串或 MessageInput，自动发送被动回复（命令/附件使用 `msg_id`，按钮使用 `event_id`）。
- 多步回复使用 `await ctx.reply(...)` 并返回 void；`ctx.send(...)` 为普通主动发送，受 QQ 权限和频控限制。
- 常用构建器：text、image、markdown、keyboard、button，均从 `dou-bot` 导入。
- 图片可用 HTTP(S) URL、有效二进制或 UploadedImage。业务渲染服务返回图片后，用 `image(...)` 构造消息。
- UploadedImage 受机器人和目标限制，不能直接跨账号或跨群复用。

## 群禁言查询与成员禁言

```ts
import { Arg, Command, Controller, Ctx, GroupManagersOnly, GroupOnly } from 'dou-bot';
import type { GroupMessageContext } from 'dou-bot';

@Controller()
@GroupOnly()
@GroupManagersOnly()
export class ModerationController {
  @Command('禁言')
  async mute(
    @Ctx() ctx: GroupMessageContext,
    @Arg(0) userId: string,
    @Arg(1) duration = '10m',
  ): Promise<string> {
    await ctx.client.muteGroupMember(ctx.groupId, userId, duration);
    const state = await ctx.client.getGroupMuteState(ctx.groupId);
    return `已禁言，当前禁言人数：${state.members.length}`;
  }

  @Command('解禁')
  async unmute(@Ctx() ctx: GroupMessageContext, @Arg(0) userId: string): Promise<string> {
    await ctx.client.unmuteGroupMember(ctx.groupId, userId);
    return '已解除禁言。';
  }
}
```

- 机器人需具备目标群**管理员**身份；通过 `ctx.client` 或 `bots.get(appId).client` 调用：
  - `await client.getGroupBotState(groupId, options?)`：查询机器人在群内的状态（`allowProactiveMsg` 是否允许主动消息、`recvMsgSetting` 收消息设置、`memberRole` 群内身份、`memberOpenId` 与 `joinedAt`/`joinedTimestamp`；官方限频 30 QPM/机器人）。
  - `await client.getGroupMuteState(groupId, options?)`：查询全员禁言规则（`globalRule`）与当前禁言中的成员列表（`members`）。
  - `await client.muteGroupMember(groupId, userId, until, { op?: 'add' | 'update', ... })`：禁言普通群成员（`until` 支持毫秒数、`'30s'`/`'10m'`/`'2h'`/`'7d'` 时长字面量、`Date` 或 RFC3339 时间戳，最长 30 天；默认 `op: 'add'`，修改已生效禁言的到期时间传 `op: 'update'`）。
  - `await client.unmuteGroupMember(groupId, userId, options?)`：立即解除成员禁言。
  - `await client.setGroupMemberMutes(groupId, changes, options?)`：单次批量处理 1～20 名成员的 `add` / `update` / `del`。
- 官方 POST 接口仅支持操作普通群成员（不能禁言群主、管理员或机器人，也不支持修改全员禁言 `globalRule`）。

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
    if (ctx.data !== 'continue') return;
    return `已确认（${buttonId}）。`;
  }
}
```

- 注册到模块的 controllers。真实订单或管理操作还需检查操作者、当前业务状态和授权。
- `@OnButton` 支持单个 ID、ID 数组或 `RegExp`（先匹配精确 ID；正则跨控制器按模块导入与控制器注册顺序、同一控制器内按方法名字典序匹配，避免重叠正则），可用 `@Route()` 读取实际 `buttonId`；`ctx.data` 是业务字符串，不自动解析 JSON，也不是权限凭证。
- 按钮处理器直接返回消息、调用 `ctx.reply()`、`onHandlerError` 返回 `reply`，以及按钮上的 Guard 拒绝 `message` 与 `@Cooldown` 提示，在事件携带 `event_id` 时均通过 `event_id` 发送被动回复（直接返回或调用 `ctx.reply()` 时缺少 `event_id` 报 `INVALID_STATE`）；需要主动发送时使用 `ctx.send()` 并返回 `void`。
- link 打开 HTTP(S) 或客户端/小程序识别的 scheme（拒绝 `javascript:`/`data:`/`file:` 等危险协议）；command 发送包含应用前缀的命令（支持 `enter`、`reply` 引用本消息、`modal` 手机端二次确认框、`anchor: 1 | 'image-picker'` 手机端单聊唤起选图器），不进入 OnButton。
- callback 支持 `groupId` 互斥分组（同一键盘内同组任一按钮被点击后其余变灰不可点）；按钮 `style` 支持 `'secondary'`（0 灰线框）、`'primary'`（1 蓝线框）、`2`（PC 紫色图标）、`'danger'`（3 白底红字）、`'filled'`（4 蓝底白字），以及 `unsupportTips` 降级提示；`keyboard(..., { style: { fontSize: 'small' } })` 可设为小号按钮。
- 群管理者按钮用 `permission: { type: 'managers' }`，仅发到群聊；不据此推断操作者的 Role。
- 默认自动确认只表示“收到点击”（`code = 0`）。manual 模式进入处理器后调用 `await ctx.ack(code?)`（`InteractionAckCode`：`0` 成功、`1` 操作失败、`2` 操作频繁、`3` 重复操作、`4` 没有权限、`5` 仅管理员操作）；Guard/冷却拒绝时框架会补偿确认。
- `ButtonContext` 有 `reply`、`send`、`ack` 与可选 `timestamp`（`GroupButtonContext` 另有顶层 `groupId`），没有 `prompt`；需要追问时用 command 按钮引导进入命令。
- interactionId 用于确认点击，不能当作普通消息的 msg_id。

### 一维按钮数组自动分行

QQ 自定义键盘限制为 **1～5 行**、每行 **1～5 个按钮**。`keyboard(btns, perRow?, options?)` 按传入顺序排列按钮；假设一维数组 `btns` 有 5 个按钮：

| 调用                     | 从上到下每行的按钮数 |
| ------------------------ | -------------------- |
| `keyboard(btns, 4)`      | 4、1                 |
| `keyboard(btns, [2, 3])` | 2、3                 |
| `keyboard(btns)`         | 每行 1 个，共 5 行   |

每个行宽都是 1～5 的整数，总行数不能超过 5 行（例如 9 个按钮需传入 `perRow` 如 `4` 或 `[2, 3]` 控制在 5 行以内）。传入行宽数组时，最后一个宽度用于所有剩余行。

## 事件观察与错误

- `@On('事件名')` 适合观察 QQ 原始事件，参数使用 `@Ctx() ctx: QQEventContext`，返回 void。
- 原始 On 不执行入口 Guard、中间件或冷却，也没有消息 reply；自动处理文件用 OnAttachment。
- 默认 `commands.ignoreBots: true` 阻止 `author.bot === true` 的消息触发 `@Command` / `@OnAttachment` 及写入 `GroupMembers`（原始 `@On` 仍正常接收）；需显式放行时配置 `commands: { ignoreBots: false }`。
- `MessageContext`（及消息类 `GuardContext`）提供结构化 `mentions`、`mentionedBot`（区分单点 `@机器人` 与 `@全体成员` `scope: 'all'`）、`rawContent`、`faces`（已从 `content` 剥离 `<attachmentType=...>` 与 `<faceType=...>` 避免阻断命令匹配）、`messageType` 及引用回复 `reference`（含被引用消息的 `msgIdx`、`content`、`summary`、`attachments`）；`Attachment` 自动跳过空 URL 并暴露非空 `content` 描述；`UserInfo` / `GroupInfo` 按需暴露非空 `avatar` 与 `unionOpenId`。
- 外部请求传入 `ctx.signal` 并等待完成；执行结束后不再使用旧 Context。
- 异常处理推荐在应用入口配置 `AppOptions.onHandlerError(error, context)`：返回消息或 `{ reply?, report? }` 统一映射业务提示（`report: false`）与通用兜底文案（同时覆盖 `middleware`/`guard`/`context`/`cooldown` 阶段故障，参数解析错误由 `invalidInput` 独立控制）；未知异常仍交给 `onError` 或日志，不将凭证、完整响应或堆栈发到聊天中。
- 若处理器内已手动 `ctx.reply()`，框架不会再发送 `onHandlerError` 的 `reply` 避免重复回复。
