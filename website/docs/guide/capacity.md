# 容量与运行监测

先看积压和失败，再决定是否调整并发。群数量不能直接换算成每秒处理能力。

## 应用与账号两层快照

<<< @/../examples/monitoring.ts#health

| 字段                    | 含义                                                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| snapshot.inbound        | 整个应用正在处理和排队的入站事件                                                                                                                                                                                                      |
| snapshot.outbound       | 整个应用的出站请求、完成、失败和拒绝计数                                                                                                                                                                                              |
| snapshot.activeOutbound | 主动发送调度器状态：限流配置、排队/在途与字节占用，`sentActive` / `sentPassiveReused` / `passivePromotions` / `passiveFallbacks` / `rateLimited` / `expired`，及逐账号 `pendingByPriority` / `waitOnly` / `paused` / `passiveWindows` |
| snapshot.database       | PostgreSQL 连接池总数/空闲/等待数（SQLite 打开时固定为 1/1/0）                                                                                                                                                                        |
| snapshot.bots           | 逐账号连接、队列、对话、去重、回复记录和拒绝原因                                                                                                                                                                                      |
| snapshot.identity       | 可选，仅在启用统一身份时提供：`learned`、`cacheHits`、`conflicts`、`timeouts`、`degraded` 累计计数                                                                                                                                    |

- 入站指 QQ 事件进入业务；出站指应用调用 QQ 发送、上传等 API。
- 两者并发分别配置；一次事件可以不发送，也可以多次发送。
- `app.bots.get(appId).snapshot()` 单独查看一个账号。
- accepted 表示已接纳，不等于业务成功；同时检查 errors/onError。
- 快照中的 timing 是累计 count/totalMs/maxMs；阶段百分位见 [性能观测](./diagnostics.md)。

## 调整容量

- `execution` 默认并发 8、等待 1000、字节预算 16 MiB。`outbound` 默认并发 64、等待 2000、字节预算 64 MiB。
- 先确认 CPU、SQL 连接池、接口延迟和 QQ 配额，再逐步增加并发。
- 队列持续增长意味着处理速率低于输入速率；只增大队列会延长等待。
- prompt 等待释放执行名额，但仍占会话、事件和缓存资源。
- 每个账号的去重、回复记录默认各 10000 条；不要随意缩短回复记录的一小时保留期。
- 同时观察 `queueFull`、`bytesFull`、`replyScopesFull`、`dedupFull` 等拒绝原因。
- 大批量主动发送或广播时，结合 `snapshot.activeOutbound` 观察各账号 `pendingByPriority`、`paused`、`rateLimited`、`expired` 与 `passiveWindows`，按需调整 `outbound.active` / `outbound.passiveReuse` 或发送节奏。
- 进程重启丢失未完成任务；关键写入使用业务幂等与持久化任务设计。

## 按自己的业务确定容量

1. 估算高峰每秒的指令、按钮和附件数量，以及一次调用会发送几条消息。
2. 在测试环境运行真实的业务处理，观察排队、延迟、失败率、CPU、内存和数据库等待。
3. 逐步增加负载；出现持续积压时，先定位慢阶段，再调整并发或优化业务。

外部接口、SQL、图片渲染和 QQ 发送配额都可能成为限制；不要只根据群数量设置并发。
