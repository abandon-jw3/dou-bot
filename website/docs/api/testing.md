# 测试入口 API

从 `dou-bot/testing` 导入。使用内存持久化和模拟 QQ 网络，不需要真实凭证或数据库。

## createMultiTestApplication

```ts
createMultiTestApplication(root: Type, options?: MultiTestOptions): Promise<MultiTestHarness>
```

- `bots` 指定测试账号（每项支持 `appId` 及可选 `identityDomain`、`interactions`），默认 `[{ appId: 'offline-app' }]`；不填写 Secret。
- 支持应用的业务配置、执行/出站预算和 diagnostics；离线夹具默认将 `outbound.active.maxPerMinute` 设为 `0`（关闭主动发送限速，需要测试主动限速时可在 `options.outbound.active` 中显式覆盖）。
- `respond(request)`（`request` 为 `TestRequest`）可替换 QQ HTTP 响应；内置模拟端点覆盖令牌、`/users/@me`、群/私聊消息发送、图片上传、撤回、按钮确认、按账号与群隔离的有状态禁言模拟，以及 `getGroupBotState` 和 `getGroupInfo` 默认响应。注入 `SqliteDatabase` 的服务会自动获得独立的 `:memory:` 实例执行真实 SQL，PostgreSQL `Database` 与业务外部 HTTP 仍需注入替身。

| 成员                     | 用法                                                                            |
| ------------------------ | ------------------------------------------------------------------------------- |
| app                      | 与正式 Application 相同的公开接口                                               |
| dispatch(appId, payload) | 投递并等待完成，返回接纳状态（`TestAdmission['status']`）                       |
| enqueue(appId, payload)  | 立即返回接纳结果（`TestAdmission`），适合 prompt                                |
| flush()                  | 等待当前工作排空                                                                |
| messages                 | 发送记录（`readonly RecordedBotMessage[]`，含 appId、target、payload）          |
| mutes                    | 群禁言操作记录（`readonly RecordedBotGroupMute[]`，含 appId、groupId、members） |
| acknowledgments          | 按钮确认记录                                                                    |
| errors                   | 错误及阶段记录                                                                  |

完整例子见 [双账号测试](../examples/multi-bot.md)。

## createTestApplication

```ts
createTestApplication(root: Type, options?: TestOptions): Promise<TestHarness>
```

- 单账号测试视图，dispatch/enqueue 不需要 appId。
- `h.app` 为 TestApplication；snapshot 返回一个 BotSnapshot，不是应用汇总。
- `h.app.client` 是测试便利入口，正式 Application 不提供这个成员。
- `messages`（`readonly RecordedMessage[]`）与 `mutes`（`readonly RecordedGroupMute[]`）不带 `appId`，且 `TestOptions` 不含 `outbound`（支持顶层 `appId`、`identityDomain`、`api`、`interactions`，同样默认 `outbound.active.maxPerMinute: 0`）；内置模拟同样覆盖有状态禁言（POST `add`/`update`/`del` 后调用 `getGroupMuteState` 可直接读到最新列表）、`getGroupBotState` 和 `getGroupInfo`，均可被 `respond` 覆盖。需要验证多账号或出站预算时使用多账号入口。

## TestHarness

两种入口都遵循以下接纳规则：

| status                                   | 含义                                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| accepted / duplicate                     | 有 done Promise；可等待原执行完成                                                                                      |
| ignored / overloaded / stopping / failed | 没有 done；仅做群地址学习、活跃成员记录、统一身份观察或无 `@On` 退群清理的事件也返回 ignored，断言前需 `await flush()` |

- accepted 不表示业务成功，完成后还要检查消息和 errors。
- 多轮测试用 enqueue 发起，等问题出现，再 enqueue 回答；不要先等待首条 dispatch。
- 最后 await h.app.close()；测试记录不用于无限增长的长跑监控。
- `dou-bot/testing` 同时导出辅助类型：`RecordedMessage`、`RecordedBotMessage`、`RecordedGroupMute`、`RecordedBotGroupMute`、`TestAdmission` 与 `TestRequest`（含 `method`、`url`、`body`、`headers`），完整定义见 [类型索引](./types.md)。
