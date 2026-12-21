# 命令与帮助

用 `@Command()` 注册命令，返回字符串即可回复。

<<< @/../examples/hello/hello.controller.ts

## 名称、别名与前缀

- `@Command('hello', { aliases: ['hi'] })` 注册 `hello` 和别名 `hi`；也可传数组 `@Command(['a', 'b'])` 将多个主命令名绑定到同一处理器（通过 `@Route()` 读取命中的主命令名）。
- 装饰器中的名称不带前缀，匹配区分大小写；主名称和别名共享冷却。
- 群聊和私聊使用同一前缀，可为空，但不能包含空白；输入时前缀与命令名之间不能有空白。

| 应用配置                    | 用户输入      |
| --------------------------- | ------------- |
| 默认                        | `/hello 小明` |
| `commands: { prefix: '!' }` | `!hello 小明` |
| `commands: { prefix: '' }`  | `hello 小明`  |

- 空前缀仍按开头的完整命令名匹配；`helloThere` 不匹配 `hello`。
- 匹配前框架会先从 `ctx.content` 移除内嵌附件/表情标签及群聊开头指向当前机器人的 @ 提及，再去除前导空白并按前缀匹配；原始内容与富文本信息保留在 `ctx.rawContent`、`ctx.mentions`、`ctx.mentionedBot`、`ctx.faces`。
- `commands.ignoreBots` 默认为 `true`，会跳过 `author.bot === true` 的机器人消息（同时作用于 `@Command` 与 `@OnAttachment`）。
- 群聊不 @ 是否可用取决于 QQ 是否投递消息。

## 自动回复与手动回复

- 返回字符串或 `MessageInput`：自动回复当前消息。
- `await ctx.reply()`：手动回复，随后必须返回 `void`（调用 `ctx.reply()` 或 `ctx.prompt()` 后再返回非 `undefined` 消息值会报 `HANDLER_CONTRACT`，且不发送返回内容）。
- 使用参数装饰器声明输入来源，见 [参数指南](./parameters.md)。

## HelpModule

将 `HelpModule` 加入模块的 `imports`：

<<< @/../examples/hello/app.module.ts

| 命令          | 作用                                         |
| ------------- | -------------------------------------------- |
| `/help hello` | 显示指定命令说明与用法，命令名必填且不带前缀 |

`help` 必须传入命令名，不会输出全部命令列表；查询不按 Guard 隐藏命令，实际调用仍检查 Guard。

## 输入错误

- `commands.invalidInput: 'report'`（默认）：记录错误。
- `commands.invalidInput: 'reply'`：同时回复缺参、类型错误等输入提示。
- 业务异常默认只上报，不把内部堆栈回复给用户；可通过 `AppOptions.onHandlerError` 统一定制异常回复与上报策略（不拦截 `PARAMETER_PARSE` 输入错误与 `@On` 观察者；若处理器已成功调用 `ctx.reply()` 或 `ctx.prompt()` 则不再发送异常回复；回调超时由 `execution.errorHandlerTimeoutMs` 控制，默认 1000 ms，超时报 `CONTEXT_TIMEOUT`）。
