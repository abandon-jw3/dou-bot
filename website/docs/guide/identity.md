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

## 提及目标与原生标签 {#mention-targets}

调用者由 `ctx.userId` 标识。用 `resolveMentions(ctx.mentions, args)` 解析指令中的目标，参数来自 `@Args()`。下例只展示一名明确的群友。

```ts
import {
  Args,
  Command,
  Controller,
  Ctx,
  GroupOnly,
  atUserTag,
  markdown,
  resolveMentions,
} from 'dou-bot';
import type { GroupMessageContext } from 'dou-bot';

@Controller()
@GroupOnly()
export class Greeting {
  @Command('问好')
  greet(@Ctx() ctx: GroupMessageContext, @Args() args: string[]) {
    const result = resolveMentions(ctx.mentions, args);
    const people = result.candidates.filter((user) => !user.isYou && !user.bot);
    if (result.ambiguous || people.length !== 1) return '请只 @ 一位群友。';
    return markdown(atUserTag(people[0]!.id) + ' 你好！');
  }
}
```

- `ctx.mentions` 保留 `id`，当 `member_openid` 与 `id` 不同时额外提供 `memberOpenId`。候选人使用对应的成员 OpenID，保留 `isYou`、`bot`、`username` 和 `memberRole`。全体提及不产生个人目标。
- `candidates` 按文本出现顺序给出候选人。`argumentIndex` 和 `offset` 从 0 开始，分别表示传入数组下标和该参数内的字符偏移。没有占位符的结构化成员追加到末尾，位置为空。开头唤起本机器人的提及已剥离，参数中再次明确提及时仍能识别。
- `remainingArgs` 保留其他参数以及紧邻提及的文字。别名冲突、机器人标记矛盾或结构化身份与输入冲突时 `ambiguous` 为真。不要把候选当作成员资格或授权证据。转账、禁言等操作还要验证目标唯一、身份和实时权限。
- `atUserTag(id)` 返回 QQ Markdown 单人提及标签。无效标识或 `all` 返回空串，避免删改字符后提及另一人。正文指令标签见[按钮回填](./buttons.md#command-input)。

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

## 群身份核验与退群 {#group-lifecycle}

独立维护工具可以使用[只读 QQ 客户端](./events.md#readonly-qq-client)按原账号取得最新群资料。核验本身不创建群地址，不修改路由。

以下接口从 2.9.0 起可用。启用统一身份后，`IdentityService` 使用原账号的群地址。群消息、群资料和机器人在群状态分别提供不同的证据。

- 在 `GROUP_ADD_ROBOT` 中使用 `ctx.groupLifecycle.at` 作为 `joinedAt`。调用 `confirmGroup(target, { joinedAt, signal, timeoutMs: 3000 })`，框架先读取当前入群版本，释放连接后请求原机器人的群资料，再核对版本、在群状态和身份域。首次核实可以补齐空映射，已有映射不能被覆盖。成功返回 `identityId`、`unionOpenId` 和 `changedAt`。需要主动投递时再[登记路由](./multi-bot.md#入群后学习路由)。
- 框架观察到 `GROUP_DEL_ROBOT` 会停用原地址。若需要解除关联，在该事件中传入 `recordGroupDeparture(target, change.at)`。如果在发消息或查询机器人状态时通过 `isRemovedFromGroupError(error)` 确认退群，传入**请求发起时**的毫秒时间。返回值中的 `previousIdentityId` 只在原先有绑定时存在。同一时刻退群优先，更早的结果无法覆盖后来入群。其他机器人的地址和历史统一编号保留。
- 较新的机器人状态查询证实仍在群时，可调用 `recordGroupPresence(target, checkedAt)`。它只恢复已停用、已解绑的地址。它不会补回身份、创建路由或成员活跃记录。重新核验身份、放行业务和申请消息权限由应用分别处理。

`GroupIdentityError.code` 为 `IDENTITY`。按 `reason` 决定下一步，请勿匹配错误文案或记录原始标识。

| reason                   | 建议                                                                           |
| ------------------------ | ------------------------------------------------------------------------------ |
| `missing`、`unavailable` | 缺少统一标识或暂时取不到资料。`retryable` 为真，重试时使用原入口与原入群版本。 |
| `forbidden`              | 当前应用没有查询权限，先检查平台配置。                                         |
| `mismatch`、`removed`    | 身份不符或已确认退群。`rejected` 为真，应暂停使用该入口并核对。                |
| `stale`                  | 地址已不存在、已停用或版本过期。丢弃本次结果。                                 |

### 与业务共用 PostgreSQL 事务

只有需要与业务修改一起回滚时才使用以下方式。先读出原地址的版本，事务外用 `verifyGroupIdentity` 获取只读核验结果。在调用方的同一个事务中，框架锁定原地址并再次核对。调用失败时须回滚整个事务。

```ts
const proof = await verifyGroupIdentity(target, change.at, (appId) => bots.get(appId).client, {
  signal: ctx.signal,
  timeoutMs: 3000,
});
const options = { schema: database.schema, domain: 'team' };
await database.transaction(async (client) => {
  const saved = await confirmPostgresGroup(client, options, proof);
  await saveBusinessGroup(client, target, saved.identityId);
});
identities.invalidateGroupActivity(target);
```

- 示例中的 `database`、`bots`、`identities` 分别是注入的 `Database`、`BotManager`、`IdentityService`。`saveBusinessGroup` 由应用实现。`domain` 使用该账号的配置值，无需添加前缀。未配置共享域时省略该项，按 AppID 隔离。
- 版本为毫秒数。仅在已存在的地址没有事件时间时传 `null`，已核实的历史入口缺少地址行时才能传 `'missing'`。提交须使用原始核验对象，不能使用复制、反序列化或手写的对象。
- 退群和恢复可分别在相同的事务中调用 `recordPostgresGroupDeparture(client, options, target, leftAt)` 和 `recordPostgresGroupPresence(client, options, target, checkedAt)`。事务接口要求同一个已执行 `BEGIN` 的 pg 客户端，提交后由调用方清理相应入口的缓存。使用上面的 `IdentityService` 方法时，框架自动清理。
- 经审核的离线数据可用 `importPostgresIdentities(client, options, records)` 补空映射。只接受已登记账号，按账号和场景区分用户地址。群地址必须存在且默认要求在群，`lastSeenAt` 不能早于当前入群或恢复在群的时间。仅在停写的历史副本上确需补齐旧的非活跃群映射时设置 `allowInactiveGroups: true`。该选项不会恢复在群状态。遇到重复地址、旧证据或已有归属须回滚。

## 批量查询与事务复核 {#batch-identity}

以下接口从 2.10.0 起可用，沿用 v3 表结构。开启统一身份后，一次批量调用只需一次数据库查询，无须遍历机器人请求 QQ。下文的 `ids` 是注入的 `IdentityService`。

### 按地址查身份，按编号反查入口

```ts
const [person] = await ids.getUsers([{ appId: firstId, scene: 'group', openid: memberOpenId }]);
const [group] = await ids.getGroups([{ appId: firstId, scene: 'group', groupId }]);
if (!person || !group) return;

const appIds = [firstId, secondId];
const members = await ids.getUserAddressesByIds([person.identityId], { appIds, scene: 'group' });
const entrances = await ids.getGroupAddressesByIds([group.identityId], { appIds });
if (!entrances.some((row) => row.appId === firstId && row.groupId === groupId)) return;
```

- `getUsers` 和 `getGroups` 保留输入的顺序、长度和重复项。未登记、未配置、身份域不符或未启用时，对应位置是 `undefined`。群地址还须处于活跃状态且未被框架挂起。
- 反查结果是只读数组。重复编号只查询一次，按内部编号、账号、场景和地址排序。默认仅查询应用已配置的账号。`appIds: []` 表示不选择任何账号。用户地址可另按 `group` 或 `private` 筛选。
- 反查筛选条件使用普通对象。群地址只接受 `appIds`，用户地址还接受 `scene`。限制到一个账号时传 `{ appIds: [firstId] }`。误写为 `appId`、直接传数组、传入未知字段或显式设置 `appIds: undefined` 都会抛出 `HANDLER_CONTRACT`。不限制账号时省略 `appIds`。
- 每个结果包含原始地址、`identityId` 和 `unionOpenId`。群地址还包含 `active`、`changedAt`、`routeLearned`。时间单位为毫秒，尚无入退群时间时返回 `null`。未学习路由的有效地址仍可用于核实身份。
- 用户和群使用不同的编号空间。跨账号匹配不能证明成员资格或管理权限。发送消息时依然使用原账号和完整地址。不要将这些对象传给浏览器或直接写入日志。

### 在已有 PostgreSQL 事务中锁定

用服务器保存的预览结果做复核。示例中的 `database` 是框架的 `Database`，`saveChanges` 是应用自己的写入函数。已选择的原入口缺失时先停止操作，不能过滤掉失效项再提交其余结果。

```ts
import { IdentityChangedError, lockPostgresIdentities } from 'dou-bot';

const scope = { schema: database.schema, domain: 'team', appIds };
try {
  await database.transaction(async (client) => {
    await saveChanges(client);
    await lockPostgresIdentities(client, scope, { users: [person], groups: entrances });
  });
} catch (error) {
  if (error instanceof IdentityChangedError) return '身份或入口状态已变化，请重新预览。';
  throw error;
}
```

- `appIds` 必须显式指定。使用服务端授权的账号范围，`domain` 与账号配置一致，省略时按 AppID 隔离。不同自定义域分开复核。
- 使用同一个已开始事务的 pg 客户端。框架不借新连接、不提交、不回滚。查到地址被占用、映射不符、统一标识或入退群版本变化时抛出 `IdentityChangedError`。让异常退出事务回调，整批回滚后再处理。成功后相关行锁保留到调用方提交或回滚。
- 身份锁定语句发生序列化冲突、死锁或锁不可用时也抛出 `IdentityChangedError`。框架不会重放业务写入，其他数据库错误原样抛出。
- 默认核对原映射。群地址传了 `routeLearned` 就同时核对路由。只关心身份时可以省略这个字段。用户昵称不参与锁定条件。相同地址、相同条件可以重复传入，矛盾的条件会被拒绝。
- 仅在业务保存了可信历史归属时，才可以显式指定 `binding: 'unbound'` 或 `'missing'`。前者要求地址行存在且当前未绑定，仍复核活跃状态和版本。后者要求地址行不存在。两者都校验原账号的身份域和历史群的内部编号、统一标识，不会恢复绑定。PostgreSQL 核对缺行时会锁住对应账号行，阻止新地址插入，需尽快提交。
- 若可能核对缺行，在事务的第一条业务查询前执行 `await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')`。此设置仅影响当前事务。缺行复核需要锁后读取新快照，使用 `REPEATABLE READ` 或 `SERIALIZABLE` 时框架会报告 `HANDLER_CONTRACT`。框架不会替调用方更改隔离级别。
- SQLite 在 `sqlite.transaction((db) => verifySqliteIdentities(db, { appIds, domain: 'team' }, checks))` 中同步复核。业务写入也要放在同一个同步回调内，由 `BEGIN IMMEDIATE` 保证排他写入。请勿使用手动开启的延迟事务替代这个回调。

### 与业务 SQL 组合

```ts
import { postgresIdentitySources } from 'dou-bot';

const source = postgresIdentitySources(scope, 2);
const result = await database.query(
  `SELECT a.app_id, a.group_id, a.identity_id, a.state_changed_at
   FROM (${source.groupAddresses}) a
   WHERE a.active AND a.identity_id = ANY($1::bigint[])`,
  [identityIds, source.parameter],
);
```

第二个参数指定范围参数的位置，默认是 `$1`。示例中 `$1` 已留给编号列表，所以把 `source.parameter` 绑定到 `$2`。只有框架生成的 SQL 投影可直接嵌入语句，所有动态值仍使用绑定参数。

| 投影              | 内容                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `accounts`        | 范围内已在对应身份域登记的账号                                                                                                       |
| `userAddresses`   | 按原账号和场景核实的用户地址及身份                                                                                                   |
| `groupAddresses`  | 含停用、未绑定的群地址和路由状态。真实空映射的 `unbound` 为真。损坏或跨域映射的编号和统一标识为空，`unbound` 为假                    |
| `groupIdentities` | 所选账号所在域中的统一群身份，每个编号只出现一次。核对历史群档时按 `identity_domain` 和 `identity_id` 关联，不可据此推断某机器人在群 |

这些投影只反映存储中的事实。业务自行检查停用、授权和订阅规则，需要写入时再在同一事务复核身份。

### 指定共享域的历史数据与离线核查 {#domain-identity}

`2.11.0` 新增以下 PostgreSQL 接口，数据库仍为 v3。只有确定要读取整个共享域时才能使用。例如，支付回调需要找到下单时的统一群，即使最后一个入口已解绑。网站授权和发送仍须核实当前应用配置、原始地址、入退群时间及相应权限。只允许部分账号时使用上面的 `postgresIdentitySources`。

```ts
import { postgresIdentityDomainSources } from 'dou-bot';

const options = { schema: database.schema, domain: 'team' };
const source = postgresIdentityDomainSources(options);
const result = await database.query(
  `SELECT m.last_active_at, m.removed_at
   FROM (${source.memberActivity}) m
   WHERE m.app_id=$1 AND m.group_id=$2 AND m.user_id=$3`,
  [appId, groupId, userId],
);
```

- 只接受含 `schema` 和 `domain` 的普通对象，域名必须显式传入。`appId`、`appIds`、`scene` 等额外字段会触发 `HANDLER_CONTRACT`。这些投影只接受服务端配置，不占用 SQL 参数。动态筛选条件继续使用绑定参数。
- `accounts`、`userAddresses`、`groupAddresses` 包含已登记在指定域的账号及其地址，包括不再运行的账号。`groupIdentities` 还包含已无入口的历史群。`memberActivity` 保留已离群成员的最后活动及移除时间，不能单独用来判断成员资格。
- `groupStates` 提供 `app_id`、`group_id`、`identity_id`、`active`、`state_changed_at` 和 `route_learned`，保留真实空绑定，排除跨域或损坏的映射。`SELECT ... FROM (${source.groupStates}) a WHERE ... FOR UPDATE OF a` 只锁选中的地址行。需要同时复核账号和归属时使用 `lockPostgresIdentities`。
- `postgresIdentityAuditSources(options)` 用于核查。`registrations` 的 `included` 分别用 `true`、`false`、`null` 表示本域、其他域、尚未认领。`userAddresses` 和 `groupAddresses` 也包含尚未认领账号的地址。无效的用户归属返回空编号，损坏的群绑定返回空编号且 `unbound=false`。`groupStates` 可锁定待核查的原地址，只提供账号、群地址、活跃状态、变更时间和是否解绑。不用核查结果授权或投递消息。
- 停写副本上，开始事务后用 `await lockPostgresIdentitySnapshot(client, schema)` 锁住身份和成员表，再锁定应用的输入表并读取快照。默认共享锁阻止并发写入，迁移需要修改框架数据时第三个参数使用 `'write'` 以排除其他快照。调用方负责同一连接的提交与回滚。在线请求请按地址复核，避免整库等待。
