# 发送消息与图片

- 简单回复：从命令、按钮或附件处理器返回字符串或消息对象。
- 分步回复：`await ctx.reply()`，随后必须返回 `void`（调用 `ctx.reply()` 或 `ctx.prompt()` 后再返回非 `undefined` 消息值会报 `HANDLER_CONTRACT`）。

<<< @/../examples/messages/app.module.ts

## 选择发送方式

| 方式                                                 | 用途                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| 处理器返回消息                                       | 消息路由引用当前消息，按钮路由通过 `event_id` 被动回复                    |
| ctx.reply(message)                                   | 被动回复当前消息（自动管理引用与 `msg_seq`）或按钮事件（仅传 `event_id`） |
| ctx.send(message)                                    | 无引用主动发送，受账号主动发送权限与配额限制                              |
| MessageSender.sendMessage(target, message, options?) | 从服务向明确 `BotTarget` 或已学习归属的群目标发送                         |

- 按钮被动回复仅携带 `event_id`、不使用 `msg_seq`；若按钮事件缺少 `event_id`，处理器返回消息或调用 `ctx.reply()` 会抛 `INVALID_STATE`，需改用 `ctx.send()` 主动发送。
- 上下文方法要在处理器内 await；定时任务注入 MessageSender 并传入完整 BotTarget，不保存旧 Context。

## 图片来源

`image(source, { caption? })` 支持：

- HTTP(S) URL。
- Uint8Array 或 Node Buffer；本地文件先用 `readFile()` 读取。
- 同一机器人账号、API 环境和目标下通过 `QQClient.uploadImage` 预上传且仍有效的 UploadedImage。

注意：

- 字符串表示 URL，不表示文件路径。
- 默认二进制上传上限为 10 MiB；QQ 还可能有独立限制。
- UploadedImage 不能跨账号、群或私聊目标复用，也不能使用已过期的凭据。

## 发送结果

| status        | 含义                           |
| ------------- | ------------------------------ |
| sent          | 接口返回成功                   |
| pending-audit | 等待平台审核，尚不能视为已投递 |

接口成功不等于客户端已显示。完整选项见 [消息 API](../api/messages.md)，服务主动发送见 [多机器人发送](./multi-bot.md)。
