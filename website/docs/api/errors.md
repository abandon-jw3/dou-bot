# 错误、日志与类型

错误处理应依据 code 和 ErrorContext.phase，不把提示文案当成稳定协议。

## FrameworkError

```ts
new FrameworkError(code: FrameworkErrorCode, message: string, options?: ErrorOptions)
```

继承 Error，提供只读 code。options 可携带 cause。常见分类：

| code                              | 含义                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CONFIG                            | 配置或声明不合法                                                                                                                                                                |
| DEPENDENCY                        | 缺失、歧义、循环或不可见依赖                                                                                                                                                    |
| ROUTE_CONFLICT                    | 命令、别名或路由冲突                                                                                                                                                            |
| PARAMETER_PARSE                   | 输入解析、类型、缺参或匹配错误                                                                                                                                                  |
| HANDLER_CONTRACT                  | 处理器、消息或回调返回不符合约定                                                                                                                                                |
| PROTOCOL / TRANSPORT              | 平台协议或接入问题                                                                                                                                                              |
| QQ_API                            | QQ HTTP / 业务接口错误                                                                                                                                                          |
| IDENTITY                          | [群资料核验](../guide/identity.md#group-lifecycle)失败可读取 GroupIdentityError.reason。[批量复核](../guide/identity.md#batch-identity)遇到 IdentityChangedError 时回滚整个事务 |
| QUEUE_FULL / RESOURCE_LIMIT       | 队列或其他受管资源达到上限                                                                                                                                                      |
| CONTEXT_TIMEOUT                   | 中间件准备、上下文加载或 onHandlerError 超时                                                                                                                                    |
| BROADCAST_EXPIRED                 | 主动出站/广播消息超出 ttlMs 或发送前校验超时                                                                                                                                    |
| INVALID_STATE                     | 已关闭上下文、重复等待等状态错误                                                                                                                                                |
| SHUTDOWN_TIMEOUT / CLEANUP_FAILED | 关闭超时或资源销毁失败                                                                                                                                                          |

- DATABASE / DATABASE_SCHEMA：数据库连接、查询或结构问题。
- ROUTE_NOT_FOUND / ROUTE_AMBIGUOUS：群发送归属缺失或不唯一。
- BOT_UNAVAILABLE：指定账号不存在、停止或暂时不可用。

## QQApiError

- QQApiError 继承 FrameworkError，code 为 QQ_API，name 为 QQApiError。
- 构造参数为 message 和 details，其中 method、path 必填，httpStatus、qqCode、traceId、cause 可选。
- 捕获后可以用 instanceof QQApiError 区分协议请求失败，再读取可用字段。
- 平台码从 `error.qqCode` 读取，可为数字或字符串。HTTP 状态、平台码和 traceId 均可能缺失。广播还需检查逐项结果。
- [QQ 调用指南](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html) 使用 `err_code` 和 `trace_id`。从 2.2.1 起，普通 API 和令牌请求优先采用非零 `err_code`，否则检查 `code`。即使 HTTP 状态为 200，非零业务码也会触发 `QQApiError`。追踪 ID 优先取 `X-Tps-Trace-Id` 响应头，缺失时读取正文 `trace_id`。

## ErrorContext 与 onError

- ErrorContext 必有 phase；appId、sourceAppId 及事件/处理器信息按错误场景提供。
- 跨账号发送时 appId 是发送账号，sourceAppId 可记录来源账号；数据库和初始化错误可能没有账号。
- 阶段包括 database、routing、middleware、context、bootstrap、transport、protocol、queue、observer、command、button、attachment、send、interaction-ack、guard、cooldown、prompt、shutdown（其中 `queue` 为保留阶段名，当前版本运行期不主动产生该阶段错误）。
- onError(error, context) 可以同步或异步。
- 默认回调期限 1000ms；回调抛错或超时后当前报告器禁用该自定义回调（框架日志仍正常写入 `options.logger`，未提供时输出兜底日志）。
- 回调抛错不会递归调用自己。
- 正常 Guard 拒绝不是错误。
- 受管操作失败即使被业务 catch，也可能已经由错误渠道记录。
- errors 中有记录、接纳结果为 accepted，以及用户收到错误提示，可以同时成立。

## onHandlerError {#onhandlererror}

```ts
onHandlerError?: (error: Error, context: HandlerErrorContext) => Awaitable<HandlerErrorResult>
```

- 通过 `AppOptions.onHandlerError` 注册，统一拦截 `@Command`、`@OnButton`、`@OnAttachment` 在 `middleware`、`guard`、非输入参数契约（如 `@Slot` 回调抛错）、`context`、`cooldown` 及处理器执行/返回发送阶段的异常。
- 不拦截 `PARAMETER_PARSE` 输入解析错误（完全由 `invalidInput` 控制）以及 `@On` 原始观察器、接入层或后台独立发送错误。
- `HandlerErrorContext` 提供 `phase`、`appId`、`scene`、`userId`、可选 `groupId`、`controller`、`method`、`route` 与 `replied`（是否已调用过 `ctx.reply()` 或 `ctx.prompt()`）。
- 返回 `void` / `undefined`、`MessageInput` 或 `{ reply?, report? }`：返回 `void` / `undefined` 时保持默认上报且不回复；`report: false` 抑制向 `onError`/日志上报原错误；当 `replied === false` 且未取消时，框架将 `reply` 作为被动回复发出（命令/附件引用消息，按钮通过 `event_id` 回复）。按钮事件缺少 `event_id` 时采用主动发送，与 Guard 提示一致，受主动发送权限和额度限制。
- 受 `execution.errorHandlerTimeoutMs`（默认 `1000` ms）限时约束，超时报 `CONTEXT_TIMEOUT`；与 `onError` 不同，`onHandlerError` 抛错、返回非法值（`HANDLER_CONTRACT`）或超时会正常上报错误渠道并继续上报原错误，但**不会禁用**后续请求的 `onHandlerError` 回调。

## Logger 与 LOGGER

- Logger 提供 debug、info、warn、error，签名均为 `(message: string, fields?: Readonly<Record<string, unknown>>) => void`。
- 通过 options.logger 提供实现，或通过 `@Inject(LOGGER)` 注入框架日志令牌。

<<< @/../examples/events/app.module.ts

- 保留必要的事件名、阶段与业务状态即可，避免把原始消息、身份列表和凭证写入日志。
- 更多排查步骤见 [排错指南](../guide/troubleshooting.md)。
