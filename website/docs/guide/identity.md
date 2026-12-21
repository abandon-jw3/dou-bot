# 读取用户、群和角色

在命令、按钮或附件处理器中直接声明需要的信息：

```ts
@Command('我是谁')
who(@UserId() userId: string, @GroupId() groupId: string | undefined): string {
  return `用户：${userId}；群：${groupId ?? '私聊'}。`;
}
```

从 `dou-bot` 导入装饰器，将方法放入已注册的控制器。

## 可用装饰器

| 装饰器       | 注入类型                 | 信息                                                                                                 |
| ------------ | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `@User()`    | `UserInfo`               | id，以及可选 identityId、displayName、username、memberNickname、avatar、unionOpenId、bot、memberRole |
| `@UserId()`  | `string`                 | 当前用户 OpenID，与 ctx.userId 一致                                                                  |
| `@Group()`   | `GroupInfo \| undefined` | 当前群的 id 及可选 identityId、unionOpenId，私聊为 undefined                                         |
| `@GroupId()` | `string \| undefined`    | 当前群 OpenID；私聊为 undefined                                                                      |
| `@Role()`    | `GroupRole \| undefined` | 群消息作者的 member、admin、owner                                                                    |

## 使用规则

- 五个装饰器均无配置项。
- 默认只读取当前事件，不查询额外资料，不消费文字或附件参数。
- `UserInfo` 和 `GroupInfo` 是冻结快照，`bot` 为 `false` 时原样保留。
- 默认群消息可通过 `user.memberNickname` 单独读取非空群昵称。`user.username` 优先取账号昵称，缺失或为空时沿用群昵称兜底。
- 未知或缺失的角色为 `undefined`；私聊和按钮不提供角色。
- 关闭统一身份时按钮以本次操作者为准，只提供用户 ID 及适用的群 ID，不沿用历史消息资料。
- OpenID 不是 QQ 号或群号；不同账号和场景下的 ID 不能混用。
- 保存身份时同时保存 ctx.appId 与场景；保存发送地址时直接使用完整 ctx.target。
- `@Role()` 只读信息；限制权限用 [GroupOnly、GroupRoles 等 Guard](./access.md)。

[运行身份与按钮示例](../examples/identity.md)。

## 2.5 统一身份（可选）

使用 PostgreSQL（或将 SQLite 的 `autoMigrate` 设为 `false`）时，先对框架库执行一次 `migrateDatabase(database)`；默认 SQLite（`autoMigrate: true`）在打开时会自动建表并升级至 v3 结构。按应用设置共享域，也可以为特定账号指定独立的 `identityDomain`。

```ts
const app = await AppFactory.create(Root, {
  database,
  identity: { enabled: true, domain: 'team', lookupTimeoutMs: 300 },
  bots: [
    { appId: firstId, secret: firstSecret },
    { appId: secondId, secret: secondSecret },
    { appId: separateId, secret: separateSecret, identityDomain: 'other' },
  ],
});
```

- `identity.enabled` 默认为 false。开启后依次选择账号域、应用域和自动隔离的 AppID 域。自动域与同名自定义域分开。账号首次建立映射即登记身份域，已有数据的账号改域需显式迁移。关掉功能会保留映射。
- 只有可靠的 Union ID 才会生成 `identityId`。同一域内用户和群分别编号，内部 ID 为安全整数。群聊和私聊使用不同地址。`id` 始终为当前 OpenID，权限、消息回复与后台发送继续使用当次事件及完整 `ctx.target`。身份冲突会回滚本次写入并保留原绑定。
- 命令、附件、按钮、中间件与守卫共享冻结的 `ctx.user`、`ctx.group` 和装饰器结果。私聊无群。`@On()` 的 `ctx.raw` 保留原始事件。普通群消息无需业务监听器也能学习身份。按钮仅按操作者地址查询，缺资料仍可执行。
- `user.displayName` 依次取当前群名片、QQ 昵称、当前群历史显示名。`memberNickname` 只在当前账号和群内可用，显式空字符串清除名片（若此时也无 `username`，`user.displayName` 会设为 `""` 而非 `undefined`），缺字段则保留。`groupMembers.enabled` 独立控制成员采集，关闭时仅使用当次名片。退群立即隐藏资料，默认 30 天过期。角色和头像不持久化。
- 注入 `IdentityService`，以 `getUser(appId, scene, openid)` 和 `getGroup(appId, openid)` 查询已确认的身份，未确认返回 `undefined`。群名片另查 `GroupMembers.get(target, userId)`。`getUserAddresses(identityId)` 返回当前应用同域的账号、场景和 OpenID，`getGroupAddresses(identityId)` 返回仍有效的群地址（地址不保证发送权限，也不会改变显式发送归属）。若外部确认某群活跃记录存在缺口，可调用 `invalidateGroupActivity(target)` 重置该群的活跃写节流（本身不写入活跃记录）。
- 群退出事件写库失败时，框架会暂时隐藏该群的路由，直到收到更新的已确认状态。若未确认的退群记录超过 `groupMembers.maxCacheEntries`，框架会记录错误并暂停相关账号的自动选路，防止误用旧地址。修复存储问题后请核对群状态，再重启应用。显式指定账号的发送不依赖自动选路。
- `maxCacheEntries` 默认每类 50000，`refreshIntervalMs` 默认 21600000。按钮并行查询共用 `lookupTimeoutMs` 的 300 ms 默认预算，超时使用已取得的信息。开启统一身份时 `app.snapshot().identity` 提供 learned、cacheHits、conflicts、timeouts、degraded 计数（关闭时该字段省略，为 `undefined`）。请勿记录身份标识或原始消息。

通过 `memberDisplayName(user)` 兼容开启和关闭统一身份的应用（当显式清空名片且无 `username` 时，`user.displayName` 与该方法均返回 `""`）。成员列表里的 `displayName` 也优先展示本群名片。发言时间、名片与账号昵称独立处理乱序更新。群成员加入事件只学习身份，不计入发言记录。
