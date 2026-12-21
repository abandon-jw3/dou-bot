# 完整配置

- 入口：`AppFactory.create(AppModule, options)`，类型为 AppOptions。
- 必须提供 database 和非空 bots（1～1000 个账号）；未知字段、非法整数或组合报 CONFIG。
- 入站并发/队列、出站并发/队列、冷却记录容量（`cooldownMaxEntries`）与数据库连接池由所有账号共用；去重、回复记录、对话等待上限、主动发送限流与被动复用窗口，以及身份域、凭证和协议按账号隔离。

## 应用配置

| 字段                  | 默认 / 用途                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| database              | 必填，见 [数据库（SQLite / PostgreSQL）](./database.md)                                             |
| bots                  | 必填（1～1000 个账号）；每项包含 appId、secret，可选 identityDomain/transport/api/interactions      |
| webhook               | 统一 HTTP 监听：listen=true、host=127.0.0.1、port=3000                                              |
| commands.prefix       | `/`，可为空，不能包含空白                                                                           |
| commands.invalidInput | report；reply 同时回复参数错误提示                                                                  |
| commands.ignoreBots   | true；是否忽略 `bot: true` 消息触发的命令与附件路由（不影响 `@On` 观察器）                          |
| execution / outbound  | 入站与出站并发/队列、主动限流及群被动窗口复用，见下表                                               |
| diagnostics           | 默认关闭，见 [性能观测](./diagnostics.md)                                                           |
| groupMembers          | 默认开启，近 30 天群活跃成员缓存，见下表与 [数据库](./database.md)                                  |
| identity              | 默认关闭，跨账号统一用户与群身份，见下表与 [用户与群信息](./identity.md)                            |
| context / prompts     | 上下文数据与对话等待，见下表                                                                        |
| logger / onError      | 日志实现与同步/异步错误回调                                                                         |
| providers             | 应用级 Provider（如启动前加载的配置对象），对全部模块可见                                           |
| middlewares           | 应用级全局上下文中间件，自动应用于全部命令、按钮和附件路由                                          |
| onHandlerError        | 拦截受控路由异常（不含 `PARAMETER_PARSE` 与 `@On`），见 [错误 API](../api/errors.md#onhandlererror) |

## 账号配置

| bots 中的字段            | 默认 / 用途                                              |
| ------------------------ | -------------------------------------------------------- |
| appId / secret           | 必填，AppID 不重复                                       |
| identityDomain           | 可选，覆盖应用级 `identity.domain`，为当前账号指定独立域 |
| transport                | 默认 WS；Webhook 需显式声明 type                         |
| api                      | QQ HTTP 客户端配置                                       |
| interactions.acknowledge | auto；manual 在按钮处理器中确认                          |

## HTTP / QQ API

以下放在每个账号的 api 中。

| api 字段         | 默认值                                    | 说明                                             |
| ---------------- | ----------------------------------------- | ------------------------------------------------ |
| sandbox          | false                                     | 选择沙箱 API 默认地址                            |
| baseUrl          | https://api.sgroup.qq.com                 | API origin；沙箱默认为 sandbox.api.sgroup.qq.com |
| tokenEndpoint    | https://bots.qq.com/app/getAppAccessToken | token 端点                                       |
| requestTimeoutMs | 10000                                     | 单次调用的总等待预算                             |
| maxUploadBytes   | 10485760                                  | 二进制上传字节上限                               |
| maxResponseBytes | 1048576                                   | API 响应字节上限                                 |

- 通常保留默认端点。
- baseUrl 只填 origin，不能带路径前缀或内嵌凭证。

## WS

以下放在账号 transport 中。

| 字段                              | 默认值                   |
| --------------------------------- | ------------------------ |
| type                              | ws                       |
| gatewayUrl                        | 未设置，由网关接口发现   |
| intents                           | `(1 << 25) \| (1 << 26)` |
| heartbeatSequenceField            | s                        |
| connectTimeoutMs / closeTimeoutMs | 15000 / 1000             |
| retry.initialAttempts             | 6                        |
| retry.baseDelayMs / maxDelayMs    | 1000 / 30000             |

## Webhook

监听字段放在应用 webhook 中，下面字段放在账号 transport 中：

| 字段                            | 默认值                       |
| ------------------------------- | ---------------------------- |
| type                            | 显式指定 webhook             |
| path                            | `/qq/<AppID>`                |
| maxBodyBytes                    | 1048576                      |
| readTimeoutMs / verifyTimeoutMs | 10000 / 10000                |
| maxConcurrentRequests           | 64，含读取正文和未结束的验签 |
| maxSignatureAgeMs               | 300000                       |

不要把 host、port、listen 放入账号 transport，也不要混入 WS 的 intents/retry。

## 执行与容量

| execution 字段                         | 默认值          | 说明                       |
| -------------------------------------- | --------------- | -------------------------- |
| concurrency                            | 8               | 活跃业务并发               |
| queueCapacity                          | 1000            | 待处理事件容量             |
| maxEventBytes                          | 1048576         | 单事件编码字节上限         |
| queueMaxBytes                          | 16777216        | 在途事件编码字节预算       |
| dedupMaxEntries / dedupTtlMs           | 10000 / 600000  | 去重表容量与完成后保留期   |
| replyScopeMaxEntries / replyScopeTtlMs | 10000 / 3600000 | 回复序号作用域容量与保留期 |
| maxContextOperations                   | 32              | 一个流程内受管操作数       |
| errorHandlerTimeoutMs                  | 1000            | 自定义错误回调期限         |
| shutdownTimeoutMs                      | 10000           | 整次关闭的总期限           |
| cooldownMaxEntries                     | 10000           | 冷却记录容量               |

- 去重、回复记录容量至少为 `concurrency + queueCapacity`。
- queueMaxBytes 至少为 maxEventBytes。
- 这些限制不代表整个进程的内存上限。

## 出站队列

| outbound 字段 | 默认值   |
| ------------- | -------- |
| concurrency   | 64       |
| queueCapacity | 2000     |
| queueMaxBytes | 67108864 |

- `concurrency`、`queueCapacity`、`queueMaxBytes` 由所有账号共用；发送图片的上传和发送占同一个名额；交互式被动回复优先于主动发送与广播。
- Token 和协议确认走独立控制通道；增大出站并发不能绕过 QQ 频控。

### 主动发送限流（`outbound.active`）

以下按账号独立生效，控制未携带回复引用的主动发送与广播速率：

| outbound.active 字段 | 默认值                            | 说明                                                                         |
| -------------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| maxPerMinute         | 55                                | 单账号每分钟主动发送上限（0～600；`0` 禁用主动限流）                         |
| minIntervalMs        | `Math.ceil(60000 / maxPerMinute)` | 同账号相邻两次主动发送最小启动间隔（ms，0～60000；`maxPerMinute: 0` 时为 0） |
| maxQueuePerBot       | 5000                              | 单账号主动发送队列上限（1～2147483647）                                      |
| maxRateLimitRetries  | 1                                 | 命中 QQ 限流（429 / 40054 / 22009 / 40034100）时的自动重试次数（0～5）       |
| rateLimitBackoffMs   | 5000                              | 限流退避基准时长（ms，100～60000；连续限流指数退避，上限 60000 ms）          |

### 群被动窗口复用（`outbound.passiveReuse`）

以下按账号独立生效，详见 [多机器人与主动发送](./multi-bot.md#批量广播与发送限流)：

| outbound.passiveReuse 字段 | 默认值             | 说明                                               |
| -------------------------- | ------------------ | -------------------------------------------------- |
| enabled                    | true               | 向群主动发送时是否自动复用近期群消息的被动回复窗口 |
| ttlMs                      | 3540000（59 分钟） | 缓存群 `msg_id` 的有效复用期（1000～3590000 ms）   |
| maxRepliesPerMessage       | 5                  | 单条缓存群消息最多复用的回复次数（1～50）          |
| maxGroupsPerBot            | 50000              | 单账号最多缓存的群被动窗口数（1～1000000）         |
| fallbackToActive           | true               | 被动复用被 QQ 拒绝时，是否回退一次到主动发送队列   |

## 对话等待

| prompts 字段 | 默认值                          |
| ------------ | ------------------------------- |
| timeoutMs    | 60000；若最大期限更小则取较小值 |
| maxTimeoutMs | 300000                          |
| maxPending   | 1000                            |
| cancelWords  | `['取消']`                      |

- 单次 prompt 可覆盖 timeoutMs、cancelWords，不能超过全局最长期限。
- `maxPending` 按账号独立计数；实际等待容量同时受事件、字节和缓存预算限制。

## 群活跃成员缓存

| groupMembers 字段 | 默认值              | 作用                                                           |
| ----------------- | ------------------- | -------------------------------------------------------------- |
| enabled           | true                | 是否自动记录群活跃成员并响应退群移除                           |
| ttlMs             | 2592000000（30 天） | 活跃有效期（1 ms～365 天，即 1～31536000000 ms，查询实时过滤） |
| refreshIntervalMs | 21600000（6 小时）  | 同一未变成员刷新活跃时间戳的最小间隔                           |
| pruneIntervalMs   | 21600000（6 小时）  | 顺带清理过期行的间隔，`0` 禁用自动清理                         |
| maxCacheEntries   | 50000               | 进程内写节流 LRU 条目上限                                      |

## 统一身份

| identity 字段     | 默认值             | 作用                                                                                     |
| ----------------- | ------------------ | ---------------------------------------------------------------------------------------- |
| enabled           | false              | 是否开启跨账号统一用户与群身份（需框架库 v3）                                            |
| domain            | 未设置             | 应用级共享身份域（非空字符串、最长 1024 字符、无首尾空白与控制字符）；未设置时按账号隔离 |
| lookupTimeoutMs   | 300                | 按钮事件查询本地身份映射的总预算（ms，1～2147483647）                                    |
| maxCacheEntries   | 50000              | 每类身份的进程内 LRU 缓存条目上限（1～2147483647）                                       |
| refreshIntervalMs | 21600000（6 小时） | 未变身份与昵称刷新的最小间隔（ms，0～2147483647）                                        |

- 账号级 `bots[].identityDomain` 优先于 `identity.domain`；规则详见 [用户与群信息](./identity.md)。

## 上下文数据

| context 字段     | 默认值 | 作用                            |
| ---------------- | ------ | ------------------------------- |
| prepareTimeoutMs | 10000  | 每个中间件准备的最长时间        |
| loadTimeoutMs    | 10000  | 每个加载器首次读取后的最长时间  |
| maxEntries       | 64     | 每次处理器执行注册的 Key 数上限 |

- 均为 1～2147483647 的整数，超时报 CONTEXT_TIMEOUT。
- 首次懒加载计入 maxContextOperations，缓存读取不重复计数。
- 注册和读取方式见 [上下文中间件](./context.md)。

## 错误回调示例

以下为 options 中的回调片段：

```ts
onError(error, context) {
  console.error('机器人操作失败', { phase: context.phase, name: error.name });
}
```

- 只记录必要字段，不记录完整原始事件或凭证。
- 回调抛错或超过期限后当前报告器禁用该自定义回调；框架日志始终正常写入 `options.logger`（未配置时输出兜底日志），详见 [错误 API](../api/errors.md)。
