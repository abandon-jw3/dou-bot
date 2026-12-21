# 消息与按钮工具

- 从 dou-bot 导入 text、image、markdown、keyboard、button。
- 它们构造消息对象；实际发送由命令返回值、上下文或 QQClient 完成。

## 消息助手

| API                               | 参数与默认                                                                                            | 返回            |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------- |
| text(content)                     | 文本字符串                                                                                            | TextMessage     |
| image(source, options?)           | ImageSource；options.caption 可选                                                                     | ImageMessage    |
| markdown(content, options?)       | 原始 Markdown；options.keyboard 可选                                                                  | MarkdownMessage |
| keyboard(rows, options?)          | 1～5 行二维按钮数组；每行 1～5 个按钮；可选 `style.fontSize: 'small'`                                 | Keyboard        |
| keyboard(btns, options?)          | 非空一维按钮数组（两参数重载，每行默认 1 个按钮，排布后 1～5 行）                                     | Keyboard        |
| keyboard(btns, perRow?, options?) | 非空一维按钮数组（排布后 1～5 行）；`perRow` 可为 1～5 整数或 `readonly number[]`（末项重复，默认 1） | Keyboard        |

- MessageInput 是 string 或上述三类消息对象。
- ImageSource 是 HTTP(S) URL、Uint8Array 或 UploadedImage；字符串不表示文件路径。
- MarkdownBody 只支持原始 content，模板字段不属于本版 API。

<<< @/../examples/messages/app.module.ts

## 按钮构建器

| API                                         | 参数与默认                                          | 返回           |
| ------------------------------------------- | --------------------------------------------------- | -------------- |
| button.link(label, url, options?)           | HTTP(S) URL（禁内嵌凭证）或客户端/小程序 scheme     | KeyboardButton |
| button.command(label, command, options?)    | 命令文本；支持 `enter`、`reply`、`modal`、`anchor`  | KeyboardButton |
| button.callback(id, label, data?, options?) | 回调 ID；data 默认空字符串；支持 `groupId` 互斥分组 | KeyboardButton |

- ButtonOptions 可指定 id（同一键盘内唯一）、visitedLabel、style、permission、unsupportTips。
- callback 的 ID 已经由首参提供，其 CallbackButtonOptions 不允许再指定 id，可额外设置 `groupId` 将多个回调按钮归为互斥组。
- CommandButtonOptions 额外支持 `enter`（默认 false）、`reply`（引用本消息）、`modal`（`{ content, confirmText?, cancelText? }`，按钮文字最多 4 个字符）与 `anchor`（`1 | 'image-picker'`，手机端单聊唤起选图器）。
- visitedLabel 默认为原 label；显式空字符串会保留；unsupportTips 默认为空字符串 `''`。
- style 支持 `secondary`/`0`（默认灰线框）、`primary`/`1`（蓝线框）、`2`（PC 紫色图标）、`danger`/`3`（白底红字）、`filled`/`4`（蓝底白字）。
- permission 默认为 everyone，也可为 users + userIds 或 managers。
- managers 仅允许群主和管理员点击，只支持群聊发送；配置方式见 [访问限制](../guide/access.md)。

<<< @/../examples/buttons/app.module.ts

## MessageTarget 与发送选项

- 目标为 `{ scene: 'group', groupId }` 或 `{ scene: 'private', userId }`，身份均为对应场景的 OpenID。
- RequestOptions 提供 signal、timeoutMs。
- SendOptions 在此基础上可提供：
  - `reply`：`{ messageId, sequence }`（引用消息，`sequence` 为正整数）或 `{ eventId }`（按钮事件被动回复）。
  - `priority`：`OutboundPriority`（`'high' | 'normal' | 'low'`，默认 `'normal'`；未显式指定且携带 `reply` 时走交互高优通道）。
  - `passive`：`PassiveReuseMode`（`'prefer' | 'never' | 'only'`，默认 `'prefer'`，控制主动群发是否复用被动回复窗口）。
  - `ttlMs`：正整数毫秒有效期；排队或发送前超时将报 `BROADCAST_EXPIRED`。
- 一般回复优先使用 ctx.reply，让框架管理引用和序号；手动传入引用时由调用者保证其属于正确会话。

## UploadedImage 与 SendResult

- UploadedImage 记录 appId、apiOrigin、target、fileInfo，以及可选 fileUuid、expiresAt。
- 只能在兼容的应用、环境、目标和有效期内使用，不能当成跨群通用媒体 ID。
- SendResult 的 status 为 sent 或 pending-audit：两者均必含原始响应 `raw` 及可选 `traceId`；前者必含 `messageId` 及可选 `timestamp`，后者必含 `auditId` 且可能尚无 `messageId`（不含 `timestamp`）。
- 接口成功与客户端实际显示应分别确认。
