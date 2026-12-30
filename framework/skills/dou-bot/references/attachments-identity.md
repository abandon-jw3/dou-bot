# 接收附件与读取身份

## 选择接收方式

| 用户怎么发送                 | 使用方式                          |
| ---------------------------- | --------------------------------- |
| 指令与图片同条发送           | Command + Images                  |
| 指令后补发视频、音频或文件   | prompt 等待，再 selectAttachments |
| 直接上传符合名称或类型的文件 | OnAttachment                      |

装饰器、工具函数和类型均从 `dou-bot` 导入。以下方法放在已注册的 Controller 中。

## 同条指令与图片

```ts
@Command('收图')
receive(@Images({ minCount: 1, maxCount: 4 }) images: readonly Attachment[]): string {
  return `收到 ${images.length} 张图片。`;
}
```

- Images 选图片，Attachments 选全部附件；只选择当前消息，不等待补发。
- 默认允许空数组；必填用 minCount，上限用 maxCount，数量按筛选后的结果计算。
- Guard 先执行，数量错误不占冷却；命令错误提示由 `commands.invalidInput` 控制。

## 提问后收文件

在 MessageContext 处理器中使用：

```ts
const answer = await ctx.prompt('请发送 1 个文件，或发送“取消”。');
if (answer.status !== 'received') {
  await ctx.reply(answer.status === 'timeout' ? '等待超时。' : '已取消。');
  return;
}
const selected = selectAttachments(answer.message.attachments, {
  kind: 'file',
  minCount: 1,
  maxCount: 1,
});
if (selected.status === 'invalid') {
  await answer.message.reply('请发送 1 个文件；本次接收结束，请重新发起。');
  return;
}
await answer.message.reply(`收到文件：${selected.attachments[0]?.filename ?? '未提供名称'}。`);
```

- kind 支持 all、image、video、audio、file；视频和音频使用对应 kind。
- 数量不符返回 `invalid`，由业务决定如何提示。非法配置、稀疏数组或缺少 `url`、`raw` 等字段的手工附件会抛 `HANDLER_CONTRACT`。优先传入框架已规范化的附件数组。
- 使用回答消息的 reply，处理器返回 void；后续校验失败不会自动退还原命令冷却。
- 客户端是否能将文字与某类附件混发，以实际操作和机器人收件为准。

## 自动处理指定文档

```ts
@OnAttachment({ filename: /^报告_\d{8}\.docx$/iu, extension: 'docx', invalidInput: 'reply' })
receiveReport(@Attachments({ maxCount: 1 }) files: readonly Attachment[]): string {
  return `已接收：${files[0]?.filename}。`;
}
```

- filename 支持精确名称或正则，extension 匹配扩展名，kind 匹配分类；多个条件需在同一个附件上全部满足。
- `@OnAttachment()` 接收所有带附件的消息，纯文字不触发。
- Attachments 获得本处理器匹配的附件，Images 可进一步筛图；`ctx.attachments` 是整条消息的附件。
- 可用 Ctx、附件、身份、ContextValue 和 `@Route()`。附件路由名形如 `attachment:Uploads.report`。不支持 Arg、Slot 等文字参数。
- prompt 回答和已识别命令优先；多个附件处理器顺序执行，各自授权，某个失败不阻止其他处理器。
- 只允许处理一次时，使条件互斥或由业务服务协调；权限用 Guard，频率限制用 Cooldown。
- 附件数量错误由 OnAttachment 自己的 invalidInput 控制，默认 report；reply 才自动提示。
- 文件名匹配不代表内容有效；下载、大小限制、保存、解析交给业务 Service，并处理取消。

完整起点见 [附件模块](../assets/attachments-module.ts) 和 [测试](../assets/attachments-module.test.ts)。

## 类型识别范围

- 只看消息顶层 `attachments`，空白 URL 会被跳过。内联图片占位标签可能没有对应附件或下载地址。引用消息的附件单独从 `ctx.reference?.attachments` 读取。
- MIME 忽略大小写、空白和参数；audio 兼容 QQ voice，file 兼容 QQ file 及其他合法的非图像/视频/音频 MIME。
- 未知类型仍可用 Attachments 读取；语音识别文本不会自动成为命令输入。

## 当前用户、群和角色

| 参数         | 注入值                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `@User()`    | UserInfo 含 id，可选 identityId、displayName、memberNickname、username、avatar、unionOpenId、bot、memberRole |
| `@UserId()`  | 当前发送者或按钮操作者的 OpenID                                                                              |
| `@Group()`   | GroupInfo 含 id 和可选 identityId、unionOpenId，私聊为 undefined                                             |
| `@GroupId()` | 群 OpenID；私聊为 undefined                                                                                  |
| `@Role()`    | member/admin/owner 或 undefined                                                                              |

- 可用于 Command、OnButton、OnAttachment；未开启统一身份时只使用当前事件，不会查询完整资料。
- 对象只读，昵称可能缺失或为空；按钮事件本身不携带昵称或角色（`memberRole` 始终为 `undefined`），仅在开启统一身份时会按操作者地址补全本地已记录的昵称与群名片。
- 身份信息不代替授权，权限用法见 [权限与交互](runtime.md)。
- 保存用户配置时带上 ctx.appId、场景和 OpenID；群内独立配置还要区分群，不用日常 QQ 号代替。
- 如需查询某群近 30 天发送过消息的成员，直接注入只读令牌 `GroupMembers`（`list` / `get` / `count`），用法见 [数据与运行](operations.md#群活跃成员缓存groupmembers)。

## 提及与引用

- 使用 `2.15.0` 的 `resolveMentions(ctx.mentions, args)` 检查提及。`candidates` 提供目标 ID、`isYou`、`bot`、`memberRole` 和可选的 `argumentIndex`、`offset`。`remainingArgs` 保留其余输入。`ambiguous` 为真时拒绝据此写入，多个目标的选择规则由业务明确决定。
- 群内 Markdown 提及使用 `atUserTag(id)`。无效标识返回空串，不得先删改 ID 再拼标签。

- 从 2.4.0 起，`@User()` 的 `memberNickname` 独立保留群昵称。`ctx.msgIdx` 是当前消息索引，`ctx.reference?.msgIdx` 指向原消息。`ctx.ark` 和 `ctx.reference?.ark` 分别提供当前与引用卡片。
- `reference.messageType` 仅用于展示。引用元素类型 `elementType` 为 103 或缺失时采用 `summaryType`。检查图片时读取 `reference.attachments`。

- `ctx.userId` 和 `@UserId()` 标识操作者。命令目标从群消息的 `ctx.mentions` 选择，不能把 `@Arg(0)` 读出的 `<@…>` 原样发给成员接口。
- `ctx.mentionedBot` 同时涵盖群 @ 事件和普通群消息中的直接提及。群 @ 事件可能没有提及数组。全体提及的 `isYou` 也可能为真，先看 `scope`，不要仅凭 `isYou` 判断。
- 涉及禁言等写操作时排除全体提及、机器人自身和其他机器人，检查目标唯一、有 `id`、与输入一致且允许操作。身份或角色不明确时先核验或请用户重新选择。见 [群管理模块](../assets/moderation-module.ts)。
- `ctx.reference` 可只有 `msgIdx`，也可能带正文、摘要、附件、消息类型及首个原始元素。没有标准化的引用作者字段。用当前 `appId`、群 OpenID 和 `msgIdx` 回查可信记录并复核作者。无法确认时要求明确 @ 一名成员。不要把索引、正文、昵称或推测的 `raw.author` 当作目标 OpenID。

## 2.5 统一身份（可选）

2.10.0 增加批量接口。`getUsers(addresses)` 和 `getGroups(targets)` 保留每个输入位置，无法核实的位置返回 `undefined`。`getUserAddressesByIds(ids, { appIds, scene })` 和 `getGroupAddressesByIds(ids, { appIds })` 仅反查应用已配置的同域地址。群地址排除已停用和已挂起的入口。

用 `postgresIdentitySources({ schema, domain, appIds }, index)` 取得只读 SQL，在指定位置绑定返回的 `parameter`。提交前调用 `lockPostgresIdentities(client, scope, { users, groups })`，与业务写入共用同一事务的 pg 客户端。让 `IdentityChangedError` 触发整批回滚。SQLite 使用 `SqliteDatabase.transaction` 和同步的 `verifySqliteIdentities`。默认要求绑定匹配，只有持有可信历史归属时才显式选择 `unbound` 或 `missing`。

从 2.11.0 起，`postgresIdentityDomainSources({ schema, domain })` 可读取整个指定共享域的历史归属、含退群的 `memberActivity` 和可按行锁定的 `groupStates`。需要限定账号时用 `postgresIdentitySources`。`postgresIdentityAuditSources` 还包含未认领账号和损坏映射，只能用于核查。仅离线迁移在同一事务读取快照前使用 `lockPostgresIdentitySnapshot(client, schema)`，在线继续按原入口复核。

从 2.9.0 起，`IdentityService.confirmGroup` 通过原账号执行 QQ 群资料核验和登记。`recordGroupDeparture` 仅解除并停用原入口，返回可选的旧编号。`recordGroupPresence` 只在较新证据到达后恢复已停用且未绑定的地址。按 `GroupIdentityError.reason` 判断结果。

如需与业务写入共用 PostgreSQL 事务，先在事务外用 `verifyGroupIdentity` 获取原始核验对象。使用同一事务的 pg 客户端调用 `confirmPostgresGroup`、`recordPostgresGroupDeparture` 或 `recordPostgresGroupPresence`。失败时回滚，提交后调用 `invalidateGroupActivity`。停写的历史数据经审核后可用 `importPostgresIdentities` 补齐。应用无需直接修改框架身份表。

PostgreSQL 或关闭 `autoMigrate` 的 SQLite 需先执行一次 `migrateDatabase(database)` 将框架库升级至 v3（SQLite 默认 `autoMigrate: true`，启动时自动升级；也可用 `inspectFrameworkSchema(snapshot)` 预检结构状态）。按应用设置共享域，也可以为特定账号指定独立的 `identityDomain`。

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
- `user.displayName` 依次取当前群名片、QQ 昵称、当前群历史显示名。`memberNickname` 只在当前账号和群内可用，显式空字符串清除名片（若此时也无可用昵称，`displayName` 设为 `''` 而非 `undefined`），缺字段则保留。`groupMembers.enabled` 独立控制成员采集，关闭时仅使用当次名片。退群立即隐藏资料，默认 30 天过期。角色和头像不持久化。
- 注入 `IdentityService`，以 `getUser(appId, scene, openid)` 和 `getGroup(appId, openid)` 查询已确认的身份，未确认返回 `undefined`。群名片另查 `GroupMembers.get(target, userId)`。`getUserAddresses(identityId)` 返回当前应用同域的账号、场景和 OpenID，`getGroupAddresses(identityId)` 返回仍有效的群地址；外部确认该群活跃记录存在缺口时，调用 `invalidateGroupActivity(target)` 重置内存活跃写入节流（不主动创建活跃记录）。地址不保证发送权限，也不会改变显式发送归属。
- `maxCacheEntries` 默认每类 50000，`refreshIntervalMs` 默认 21600000。按钮并行查询共用 `lookupTimeoutMs` 的 300 ms 默认预算，超时使用已取得的信息。`app.snapshot().identity` 提供 learned、cacheHits、conflicts、timeouts、degraded 计数。请勿记录身份标识或原始消息。

通过 `memberDisplayName(user)` 兼容开启和关闭统一身份的应用（当显式清空名片且无昵称时返回 `''` 而非 `undefined`）。成员列表里的 `displayName` 也优先展示本群名片。发言时间、名片与账号昵称独立处理乱序更新。群成员加入事件只学习身份，不计入发言记录。
