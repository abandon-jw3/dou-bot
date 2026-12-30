# 生命周期

## 启动顺序

| 操作 / 钩子                     | 时机                                                         |
| ------------------------------- | ------------------------------------------------------------ |
| `AppFactory.create()`           | 检查配置、模块图与路由声明，创建应用对象                     |
| `app.start()`                   | 打开数据库（SQLite 默认自动迁移，PG 检查结构）、构造共享服务 |
| `onModuleInit(signal)`          | 初始化业务资源；账号尚未启动                                 |
| `onApplicationReady(signal)`    | 可用账号已启动，可连接外部 WS、启动定时器                    |
| `onApplicationStopping(signal)` | 停止接纳新工作，关闭业务事件来源                             |
| `onModuleDestroy(signal)`       | 在途工作排空后释放资源                                       |

- 钩子放在已注册的 Provider/Controller，支持同步或异步；模块类不自动实例化。
- 业务服务在 start 时初始化；start 成功后使用 `app.get(...)`。
- 由 useValue 传入的外部资源由调用者负责关闭。

## 后台任务 {#background-tasks}

从 `2.16.0` 起，可将 `BackgroundTasks` 注入托管服务。一个应用内的所有机器人共用该应用的任务。只登记需要的任务，未登记时不启动计时器。

<<< @/../examples/lifecycle/resource.service.ts

在构造器或初始化钩子里登记的任务，等所有 `onApplicationReady` 成功后才开始计时。也可在启动成功后登记，例如 HTTP 监听成功后再开始对账。一个应用最多登记 256 个固定名称。名称以英文字母开头，之后可用英文字母、数字、点、下划线和短横线，最长 64 字符。请使用固定名称，避免包含账号、群地址、密钥或请求参数。同名登记会报错，停止后仍保留该名称和统计。

| schedule                                      | 调度行为                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `{ delayMs: 500 }`                            | 延迟执行一次。0 表示下一轮事件循环。                                                       |
| `{ intervalMs: 60000, initialDelayMs: 5000 }` | 首轮延迟 5 秒。默认从上轮结束再等 60 秒，省略首轮延迟时使用间隔值。                        |
| `{ intervalMs: 60000, cadence: 'rate' }`      | 按启动时的固定节拍运行。长任务占用的时段会跳过。                                           |
| `{ nextAt: after => ... }`                    | 返回严格晚于 `after` 的 Unix 毫秒整数或 `undefined` 结束调度。时区和交易日规则由应用决定。 |

同一任务不会重叠，不同任务可以并行。间隔为正整数，单次延迟与首轮延迟可以为 0，相对时间的最大值是 2,147,483,647 毫秒。日历任务在当前时间与原定时间中取较晚者作为下次计算的起点。应用重启不补跑，任务状态只保存在内存。

`run({ signal, scheduledAt, attempt })` 的 `scheduledAt` 是最初的计划时刻，尝试次数从 1 开始。默认失败只记录本次错误，周期任务继续下一轮。确认可以安全重复时，显式配置 `retry: { delaysMs: [1000, 5000], shouldRetry: (error) => error instanceof TemporaryReadError }`，其中异常类型由业务定义。每次只在同步判断返回 `true` 时重试，最多指定 10 个正整数延迟。不要自动重放发送结果不明确的消息或入账操作。

`app.close()` 先撤销待执行的计时和退避任务，向在途任务发出取消信号。停止钩子可以断开事件来源，销毁依赖前在统一停机期限内等任务结束。将 `signal` 传给可取消的操作。已开始的事务应正常结束或回滚。也可从任务外部 `await handle.stop()` 停止单个任务。不要在回调内等待自己的停止完成。

通过 `app.get(BackgroundTasks).snapshot()` 或 `app.snapshot().backgroundTasks` 查看[任务诊断](./diagnostics.md#task-metrics)。

## 外部事件监听 {#init-bindings}

需要自定义装饰器时，可在方法装饰器中调用 `bindOnInit(prototype, ServiceToken, attach)`。所有 `onModuleInit` 成功后，框架从监听器所属模块解析可见的服务，并在账号启动前同步执行 `attach(service, instance)`。它须返回解绑函数，可在解绑时异步收尾。框架在任何 `onModuleDestroy` 执行前，按绑定的逆序等待解绑，沿用应用停机期限。启动中断也会释放已经绑定的监听器。`useValue` 对应的外部对象不参与自动绑定。

外部连接、监听器和正在执行的工作归当前应用持有。使用 `MessageSender` 发送时仍需保存完整的 `BotTarget`。在 `onApplicationStopping` 断开外部连接并等待已接收的工作完成。

## 关闭应用

- 捕获 SIGINT/SIGTERM，等待 `app.close()`；Windows 终端可按 Ctrl+C。
- 关闭会取消对话，并在统一期限内排空业务与受管请求，最终关闭数据库。
- 不能强制终止不配合取消的 JavaScript；强杀或断电不保证钩子完成。
- 关闭后的应用不能重启；仅停止账号时用 `app.bots.get(appId).stop()`。
