# Markdown 与按钮

用 Markdown 加上按钮，提供可点击的菜单，无需模板 ID。

<<< @/../examples/buttons/app.module.ts

## 三种按钮

| 构建函数                                    | 行为                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| button.link(label, url, options?)           | 打开 HTTP(S) 链接或客户端/小程序识别的 scheme（禁用 `javascript:`、`vbscript:`、`data:`、`file:`、`blob:`） |
| button.command(label, command, options?)    | 填入命令；支持 `enter` 直接发送、`reply` 引用回复本消息、`modal` 确认框、`anchor` 选图器                    |
| button.callback(id, label, data?, options?) | 触发匹配的 `@OnButton(id \| RegExp \| ids)`；支持 `groupId` 互斥分组                                        |

- `style`：`secondary` / `0`（默认灰线框）、`primary` / `1`（蓝线框）、`2`（PC 端紫色图标）、`danger` / `3`（白底红字）、`filled` / `4`（蓝底白字；除 `0`/`1` 外其他样式存在一定端兼容性差异）。
- `visitedLabel`：点击后的文案，默认与 label 相同；`unsupportTips`：旧版客户端不支持该按钮时的提示文案。
- callback 的 ID 在首参指定，不能在 options 重复填写；同一键盘内所有按钮（含非回调按钮通过 `options.id` 指定的 ID）的 `id` 必须唯一。`groupId` 仅支持回调按钮，将多个回调按钮设为相同 `groupId` 时，任一按钮被点击后同组其余按钮会变灰禁点。
- 指令按钮 `modal` 的 `confirmText` / `cancelText` 最多 4 个字符（仅手机端生效）；`anchor: 1`（或 `'image-picker'`）仅支持手机端单聊唤起选图器，设置后会忽略 `enter`。

QQ 自定义键盘最多 **5 行**、每行 **1～5 个按钮**。`keyboard` 可以为一维按钮数组自动分行，也可以接收二维数组，并可通过 `{ style: { fontSize: 'small' } }` 设为小号字体。例如 `btns` 有 5 个按钮时：

```ts
keyboard(btns, 4); // 每行最多 4 个，排成 4、1
keyboard(btns, [2, 3], { style: { fontSize: 'small' } }); // 排成 2、3，并使用小号按钮字体
keyboard(btns); // 默认每行 1 个，排成 5 行（超过 5 个按钮时需指定 perRow 控制在 5 行内）
```

每个行宽都是 1～5 的整数，总行数不能超过 5 行。传入多个行宽时按顺序使用，最后一个行宽用于所有剩余行。

## 键盘与正文指令回填 {#command-input}

先构造一次指令，再将它用于键盘或 Markdown 正文。`commandInputTag(text, show)` 对属性值转义一次，传入未转义的字符串，不需要手工拼接 HTML。

```ts
import { button, commandInputTag, commandText, keyboard, markdown } from 'dou-bot';

export function priceLink(item: string) {
  const command = commandText('/查价', item);
  return markdown(commandInputTag(command, '填入名称'), {
    keyboard: keyboard([button.command('直接查询', command, { enter: true })]),
  });
}
```

正文标签保留 `reference="false"`，不带 `enter`。是否自动发送、仅限本人或管理员等选项仍由原生键盘控制。需要继续输入时保留末尾空格，例如 `commandInputTag('/查价 ', '填写物品')`。参见[参数编码](./parameters.md#command-text)。

## 回调确认与业务结果

- 默认自动 ACK（`code = 0`），表示已收到点击；自动模式下确认码已固定为 `0`，处理器内调用 `ctx.ack(1..5)` 会报 `HANDLER_CONTRACT`。
- 手动模式需在账号配置 `bots[]` 中设置 `interactions: { acknowledge: 'manual' }`（写在顶层 `AppOptions` 会报 `CONFIG`），处理器内调用 `await ctx.ack(code?)`（`0` 成功、`1` 操作失败、`2` 操作频繁、`3` 重复操作、`4` 没有权限、`5` 仅管理员操作）。
- 手动模式下，进入处理器前的任意阶段（中间件、Guard、`@ContextValue`、冷却）拒绝或失败时，框架都会自动补偿 `ack(0)`。
- `@OnButton` 支持单个 ID、ID 数组或 `RegExp`（先匹配精确 ID；正则按导入模块在先、控制器按注册顺序、同一控制器内按方法名字母序匹配），可通过 `@Route()` 读取实际 `buttonId`。
- 处理器可直接返回字符串或消息对象，或调用 `ctx.reply()` 通过按钮事件 `event_id` 发送被动回复（仅传 `event_id`、不带 `msg_seq`；若事件缺少 `event_id` 会抛 `INVALID_STATE`）；也可返回 `void` 并按需使用 `ctx.send()` 主动发送。按钮不提供 `prompt()`。
- ACK 不表示业务成功，interactionId 也不是可回复的消息 ID。

## 限制点击者

- `permission` 支持 everyone、users、managers，详见 [管理者按钮](./access.md#管理者按钮)。
- managers 只用于群聊；添加后按 [权限检查表](./access.md#实机验收范围) 检查。
- 修改数据前校验 data、操作对象及业务权限。
- 命令按钮对应的文字也能手动输入，命令仍需自己的 Guard。

[运行按钮示例](../examples/buttons.md)。
