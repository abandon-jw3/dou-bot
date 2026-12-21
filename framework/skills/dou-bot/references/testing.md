# 测试与排查机器人业务

使用应用自己的构建、测试脚本。测试从 `dou-bot/testing` 导入，无需克隆框架源码。

## 离线测试一条命令

将 [命令模块](../assets/minimal-module.ts) 复制到 `src/query.module.ts`，在 `tests/application.test.ts` 中验证：

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueryModule } from '../src/query.module.js';
import { createTestApplication } from 'dou-bot/testing';

await test('查询命令解析参数', async (t) => {
  const bot = await createTestApplication(createQueryModule(() => true));
  t.after(() => bot.app.close());
  await bot.app.start();
  await bot.dispatch({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'test-message-1',
      author: { user_openid: 'test-user' },
      content: '/查询 北京 天气',
    },
  });
  assert.equal(JSON.parse(bot.messages[0]!.payload.content!).city, '北京');
  assert.equal(bot.errors.length, 0);
});
```

- 用项目的 tsc 配置编译，再执行生成的测试 JavaScript，确保参数装饰器与构造元数据参与测试。
- 工具替代 QQ 网络和框架持久化，无需真实 QQ 凭证或外置数据库；若业务服务注入 `SqliteDatabase`，测试夹具会自动提供独立的内存 `:memory:` SQLite 实例并在 `app.close()` 时回收。
- PostgreSQL 业务 SQL、HTTP、外部 WS 仍需通过 DI 替换；测试工具不会自动拦截任意外部请求。
- messages 检查发送目标和内容，mutes 检查群成员禁言操作（默认内置有状态内存禁言模拟，POST `add`/`update`/`del` 后可直接用 `getGroupMuteState` 查到最新状态），acknowledgments 检查按钮确认，errors 检查错误。
- `respond(request)` 收到 `method`、`url`（URL 对象）、`body`、`headers`。只拦截目标接口，其他请求返回 `undefined`，让内置令牌和其余模拟接口继续工作。返回自定义响应的请求不会写入内置模拟记录。
- 例如令 `request.method === 'POST' && request.url.pathname.endsWith('/restrict_chat_setting')` 时返回 `Response.json({ err_code: 40001, message: 'denied', trace_id: 'fixture' }, { status: 403 })`。检查 `errors`、用户反馈与 `mutes`。模拟成功写入后查询失败时只拦截 GET。见 [禁言与解禁测试](../assets/moderation-module.test.ts)。

## 按业务选择覆盖范围

- 命令：正常输入、缺参、错误选项和额外正文。
- 权限：允许与拒绝、私聊与群聊、角色缺失。
- 附件：同条附图、直接传文档、提问后补发。
- 按钮：ID、data、操作者、确认与业务结果。
- 异步流程：查询失败、取消、超时、关闭后不遗留工作。

每条新事件使用不同 ID，只在测试重复投递时复用。常用事件字段：

| 场景     | 数据                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 私聊     | C2C_MESSAGE_CREATE；d.id、d.author.user_openid、d.content                                                                                              |
| 群聊     | GROUP_MESSAGE_CREATE 或 GROUP_AT_MESSAGE_CREATE；另带 d.group_openid、d.author.member_openid                                                           |
| 群角色   | 当前消息 d.author.member_role：member/admin/owner，也覆盖缺失情况                                                                                      |
| 群按钮   | INTERACTION_CREATE，顶层 `id`、`d.id`、`d.chat_type: 1`、`d.group_openid`、`d.group_member_openid`、`d.data.resolved.button_id` 和可选的 `button_data` |
| 私聊按钮 | INTERACTION_CREATE，顶层 `id`、`d.id`、`d.chat_type: 2`、`d.user_openid`、`d.data.resolved.button_id` 和可选的 `button_data`                           |
| 群员退群 | GROUP_MEMBER_REMOVE；d.group_openid、d.member_openid（框架自动删除对应 `GroupMembers` 缓存；无业务 `@On` 时 `dispatch` 后需 `await flush()` 再断言）   |

- 群成员提及测试同时提供 `d.content` 中的 `<@target>` 和 `d.mentions: [{ member_openid: 'target', scope: 'single', bot: false, member_role: 'member' }]`。覆盖全体提及、多目标、缺角色、引用只有索引等情况。
- 按钮的 `d.id` 用于 ACK，顶层 `id` 用于被动回复。分别断言 `acknowledgments[0]?.interactionId` 与 `messages.at(-1)?.payload.event_id`。动态令牌取自上条消息的 `payload.keyboard?.content.rows[0]?.buttons[0]?.action.data`。验证超时、重放、跨账号和越权时未执行操作，不能只检查 ACK。
- 测试[群设置变更](multi-bot.md#监听群设置变更)时，用 `dispatch({ op: 0, t, d })` 投递变更前后的值。检查接收范围变化不会触发退订，主动开关的 `false` 能被保留，其他账号和群不受影响。
- 测试[权限与角色](multi-bot.md#机器人管理员权限与角色)时，可在同一秒投递不同 ID 的权限变更和角色变更。验证一批 `changes` 中的开启和关闭都被处理，角色快照读取 `group_authorized`，并覆盖空快照及撤销管理员时省略快照的情况。
- 回放 Webhook 日志时先区分日志外层和事件本体。测试夹具接收包含 `op/t/d` 的完整事件，不能用截断预览。构造脱敏样本时移除令牌和真实 URL，保持身份映射一致。重序列化后本地重新签名只能验证本地流程。

## 测试多账号和追问

- 多账号用 `createMultiTestApplication(root, { bots: [{ appId: 'a' }, { appId: 'b' }] })`。
- `createTestApplication` 与 `createMultiTestApplication` 同样支持 `providers`、`middlewares`、`onHandlerError`、`groupMembers` 以及统一身份配置（`identity`，单账号顶层或 `bots[]` 中的 `identityDomain`；开启 `identity.enabled` 时持久化自动切为内存 v3 SQLite）。
- 单账号用 `bot.dispatch(payload)` 或 `bot.enqueue(payload)`，多账号用 `h.dispatch(appId, payload)` 或 `h.enqueue(appId, payload)`。多账号的 messages 和 mutes 在记录顶层带 appId。只有多账号夹具接受 `outbound` 配置。
- 两种测试夹具都默认关闭主动发送限速。模拟生产时在多账号夹具中按实际配置传入 `outbound: { active: { maxPerMinute: 55 } }`。通过 `payload.msg_id` 或广播结果的 `delivery` 区分群被动复用与主动发送。
- 验证同事件 ID 按账号隔离，以及停止一个账号后另一个仍工作；见 [通知测试](../assets/notifications-module.test.ts)。
- `createTestApplication` 是单账号测试视图；其中 `app.client` 是测试便利入口，不是生产 `Application` 的成员，且 `app.snapshot()` 返回 `BotSnapshot`（不含 `identity`/`outbound`/`activeOutbound`），需检查完整 `ApplicationSnapshot` 时使用 `createMultiTestApplication`。
- 追问用 enqueue 发起 → 等问题出现在 messages → enqueue 回答 → 等 done/flush → 关闭应用。
- 不要先 await 发起命令的 dispatch，否则它还在等尚未发送的回答；见 [附件测试](../assets/attachments-module.test.ts)。
- 仅触发框架内部观察的事件（未命中命令/附件的普通群消息学习群路由、活跃成员或统一身份，以及无业务 `@On` 的 `GROUP_MEMBER_REMOVE` / 成员加入等身份事件）`dispatch` 返回 `'ignored'` 且不等待后台落库，断言 `GroupMembers`、`GroupRoutes` 或 `IdentityService` 前需 `await bot.flush()`（多账号为 `await h.flush()`）。

## 处理 QQ 接口错误

- 框架自身错误统一抛出 `FrameworkError`（`QQApiError` 是其子类），可通过 `error instanceof FrameworkError` 与 `error.code` 分类处理。
- HTTP 成功仍可能有 QQ 业务错误。捕获 `QQApiError` 时区分框架分类 `error.code === 'QQ_API'`、平台码 `error.qqCode`、HTTP 状态 `error.httpStatus` 和链路标识 `error.traceId`。后三者可能缺失，平台码可以是数字或字符串。
- [QQ 调用指南](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html) 使用 `err_code` 和 `trace_id`，[凭证接口](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html) 也可能返回 `code`。从 2.2.1 起，SDK 优先采用非零 `err_code`，否则检查 `code`。追踪 ID 优先取响应头 `X-Tps-Trace-Id`，缺失时读正文。核对应用实际安装包，尤其是返回 void 的写操作。
- 测试只用 `err_code` 的 HTTP 200 时，断言写操作拒绝并保留平台码。广播同时检查 `onItemResult` 与 `failures`。不能根据错误文案或缺失的错误码自动重试写入、永久退订。

## 按症状排查

| 症状                        | 优先检查                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 装饰器或注入失败            | 编译配置、值导入、providers/imports/exports（`DEPENDENCY` / `CONFIG` / `ROUTE_CONFLICT`）                                                                                                   |
| 数据库连接或结构失败        | `DATABASE`（连接/查询失败）与 `DATABASE_SCHEMA`（未迁移至 v3 或身份域冲突，可先用 `inspectFrameworkSchema` 检查）                                                                           |
| 命令没有回复                | Controller 注册、前缀、实际事件类型、Guard 和 onError                                                                                                                                       |
| 加 Slot/Option 后旧输入报错 | 旧输入是否含 `-x`/`--foo` 选项形态（需引号或放 `--` 后），是否命中 Slot 歧义或重复（`PARAMETER_PARSE`）                                                                                     |
| 管理员操作被拒绝            | 当前事件是否有角色；按钮权限不能当作角色资料                                                                                                                                                |
| prompt 一直等待             | 账号、会话、用户是否一致，QQ 是否投递了回答                                                                                                                                                 |
| 按钮已确认但没有结果        | OnButton 模式/ID、Guard/冷却、事件 `id`（`event_id`）、`onHandlerError` 和 QQ 错误                                                                                                          |
| HANDLER_CONTRACT            | 调用 `ctx.prompt()`/`ctx.reply()` 后又 `return` 消息，或回调/事务返回了非法类型                                                                                                             |
| INVALID_STATE               | 重复等待、应用关闭、复用了已结束上下文，或按钮缺少 `event_id` 却调用 `reply()` / 返回消息                                                                                                   |
| 超时、网络或广播过期        | `CONTEXT_TIMEOUT`（中间件/上下文加载/`onHandlerError` 超时）、`TRANSPORT`（WS/HTTP 传输超时或监听失败）、`PROTOCOL`（非预期协议负载）、`BROADCAST_EXPIRED`（广播 TTL 或 `beforeSend` 超时） |
| RESOURCE_LIMIT 或排队增长   | 请求是否迟迟未结束、等待数量、字节预算或 `QUEUE_FULL` 与配置容量                                                                                                                            |
| 关闭超时或清理异常          | `SHUTDOWN_TIMEOUT`（超出 `execution.shutdownTimeoutMs`）与 `CLEANUP_FAILED`（停止/销毁钩子抛错）                                                                                            |
| 导出或配置类型不存在        | `npm ls dou-bot`、锁文件与实际安装包声明                                                                                                                                                    |

记录错误阶段、错误码和必要的 QQ trace。不要输出原始事件、请求凭证、`message_scene.ext` 中的 `auth_token` 或堆栈。

## 验证真实收发

- 按已确定的任务范围使用应用凭证和测试会话；确认接收实例，避免替换其他正在运行的连接。
- 依次确认：用户发送/点击 → 收到事件 → 执行业务 → QQ 接口成功 → 客户端显示。
- Webhook 还需确认公网入口、平台回调和签名，保留原始正文，不跳过验签。
- 离线通过、接口成功、客户端显示分别记录；未实测的行为明确标注。
- 完成后按任务需要关闭临时实例，简要说明结果。
