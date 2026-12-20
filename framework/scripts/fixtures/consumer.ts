import assert from 'node:assert/strict';
import {
  AppFactory,
  Args,
  BotManager,
  Command,
  ContextValue,
  Controller,
  Ctx,
  Database,
  Group,
  GroupMembers,
  GroupRoutes,
  Images,
  Injectable,
  MessageSender,
  Module,
  OnAttachment,
  Role,
  Slot,
  SqliteDatabase,
  UseMiddleware,
  User,
  button,
  createContextKey,
  keyboard,
  markdown,
  migrateDatabase,
  selectAttachments,
} from 'dou-bot';
import type {
  ApplicationSnapshot,
  Attachment,
  BotSnapshot,
  BotTarget,
  ContextMiddleware,
  DiagnosticsOptions,
  DiagnosticsReader,
  DiagnosticsSpan,
  GroupInfo,
  GroupRole,
  MessageContext,
  UserInfo,
  WebhookTransportOptions,
} from 'dou-bot';
import { createMultiTestApplication } from 'dou-bot/testing';
import type { TestAdmission, TestHarness } from 'dou-bot/testing';

const traceKey = createContextKey<string>('trace');

@Injectable()
class TraceMiddleware implements ContextMiddleware {
  prepare(ctx: Parameters<ContextMiddleware['prepare']>[0]): void {
    ctx.state.set(traceKey, `${ctx.appId}:${ctx.scene}`);
  }
}

@Injectable()
class Shared {
  constructor(
    readonly sender: MessageSender,
    readonly bots: BotManager,
    readonly db: Database,
  ) {}
}

@Controller()
@UseMiddleware(TraceMiddleware)
class Commands {
  constructor(readonly shared: Shared) {}

  @Command('ping')
  ping(
    @Ctx() ctx: MessageContext,
    @User() user: UserInfo,
    @Group() group: GroupInfo | undefined,
    @Role() role: GroupRole | undefined,
    @ContextValue(traceKey) trace: string,
  ): string {
    return JSON.stringify({ appId: ctx.appId, user: user.id, group: group?.id, role, trace });
  }

  @Command('诛恶')
  wicked(
    @Slot('server', { choices: ['梦江南', '双梦'], normalize: () => '梦江南' })
    server: string | undefined,
    @Args() args: string[],
  ): string {
    return JSON.stringify({ server, args });
  }

  @Command('photo')
  photo(@Images({ minCount: 1, maxCount: 2 }) images: readonly Attachment[]): string {
    return String(images.length);
  }

  @OnAttachment({ extension: '.txt' })
  onDoc(@Ctx() ctx: MessageContext): string {
    return ctx.attachments[0]?.filename ?? 'none';
  }
}

@Module({ providers: [Shared, TraceMiddleware], controllers: [Commands] })
class Root {}

function completion(harness: TestHarness, result: TestAdmission): Promise<void> {
  if ('done' in result) return result.done;
  return harness.flush();
}
void completion;

// Validate public AppOptions (PostgreSQL & SQLite) without opening real connections.
const webhook = { type: 'webhook', verifyTimeoutMs: 250 } satisfies WebhookTransportOptions;
const unstarted = await AppFactory.create(Root, {
  database: { host: '127.0.0.1', user: 'offline', password: '', database: 'offline' },
  bots: [{ appId: 'webhook-config', secret: 'offline-secret', transport: webhook }],
  webhook: { listen: false },
});
await unstarted.close();
@Injectable()
class SqliteStore {
  constructor(readonly db: SqliteDatabase) {}
}

@Module({ providers: [SqliteStore] })
class SqliteRoot {}

const unstartedSqlite = await AppFactory.create(SqliteRoot, {
  database: { type: 'sqlite', path: ':memory:' },
  bots: [{ appId: 'sqlite-config', secret: 'offline-secret' }],
});
await unstartedSqlite.close();
assert.equal(typeof migrateDatabase, 'function');
assert.equal(typeof SqliteDatabase, 'function');

const collected: DiagnosticsSpan[] = [];
const diagnostics: DiagnosticsOptions = {
  enabled: true,
  traceSampleRate: 1,
  onSpans(batch, signal) {
    signal.throwIfAborted();
    collected.push(...batch);
  },
};

const h = await createMultiTestApplication(Root, {
  bots: [{ appId: 'a' }, { appId: 'b' }],
  diagnostics,
});
const reader: DiagnosticsReader = h.app.diagnostics;
await h.app.start();
try {
  for (const id of ['a', 'b']) {
    await h.dispatch(id, {
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: `ping-${id}`,
        group_openid: `group-${id}`,
        union_group_openid: `union-group-${id}`,
        message_type: 103,
        content:
          '<attachmentType="image/png",attachmentIndex=0,description="eyJ0ZXh0IjoiW+WbvueJh10ifQ=="><faceType=1,faceId="182",ext="eyJ0ZXh0Ijoi56yR5ZOtIn0=">/ping',
        author: {
          member_openid: 'same',
          member_role: 'admin',
          avatar: 'https://thirdqq.qlogo.cn/avatar',
          union_openid: 'union-user',
        },
        mentions: [
          { username: '全体成员', scope: 'all', is_you: true },
          { id: 'bot-self', scope: 'single', is_you: true, bot: true },
        ],
        msg_elements: [
          {
            msg_idx: 'REFIDX_1',
            message_type: 103,
            content: 'quoted',
            attachments: [{ url: 'https://example.invalid/quoted.png', content_type: 'image/png' }],
          },
        ],
      },
    });
  }
  assert.deepEqual(JSON.parse(h.messages[0]!.payload.content!), {
    appId: 'a',
    user: 'same',
    group: 'group-a',
    role: 'admin',
    trace: 'a:group',
  });
  // author.bot === true is ignored for commands by default and excluded from GroupMembers.
  await h.dispatch('a', {
    op: 0,
    t: 'GROUP_MESSAGE_CREATE',
    d: {
      id: 'bot-ping',
      group_openid: 'group-a',
      content: '/ping',
      author: { member_openid: 'other-bot', bot: true, member_role: 'admin' },
    },
  });
  assert.equal(h.messages.length, 2);

  const target: BotTarget = { appId: 'b', scene: 'group', groupId: 'group-b' };
  await h.app.get(MessageSender).sendMessage(target, 'background');
  const broadcastSummary = await h.app
    .get(MessageSender)
    .broadcast([{ target, label: 'smoke' }], (item) => `broadcast:${item.label}`, {
      priority: 'low',
      passive: 'prefer',
    });
  assert.equal(broadcastSummary.sent, 1);
  assert.equal(broadcastSummary.sentPassive, 1);
  assert.equal((await h.app.get(GroupRoutes).resolve('group-a')).appId, 'a');
  const members = h.app.get(GroupMembers);
  assert.equal(await members.count({ appId: 'a', scene: 'group', groupId: 'group-a' }), 1);
  assert.equal(
    (await members.get({ appId: 'a', scene: 'group', groupId: 'group-a' }, 'same'))?.userId,
    'same',
  );

  const buttons = Array.from({ length: 5 }, (_, i) =>
    button.callback(String(i), String(i), '', {
      groupId: 'menu-group',
      style: i === 0 ? 'danger' : 'filled',
    }),
  );
  await h.app.bots
    .get('b')
    .client.sendMessage(
      target,
      markdown('菜单', { keyboard: keyboard(buttons, 3, { style: { fontSize: 'small' } }) }),
    );
  assert.deepEqual(
    h.messages.at(-1)!.payload.keyboard!.content.rows.map((row) => row.buttons.length),
    [3, 2],
  );
  assert.equal(h.messages.at(-1)!.payload.keyboard!.content.style?.font_size, 'small');

  await h.dispatch('a', {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'slot-1', author: { user_openid: 'user-a' }, content: '/诛恶 其他 双梦' },
  });
  assert.deepEqual(JSON.parse(h.messages.at(-1)!.payload.content!), {
    server: '梦江南',
    args: ['其他', '双梦'],
  });

  await h.dispatch('a', {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'att-1',
      author: { user_openid: 'user-a' },
      content: '',
      attachments: [{ url: 'https://example.invalid/note.txt', filename: 'note.txt' }],
    },
  });
  assert.equal(h.messages.at(-1)!.payload.content, 'note.txt');
  assert.equal(selectAttachments([], { kind: 'image', minCount: 1 }).status, 'invalid');

  const botA = h.app.bots.get('a').client;
  const info = await botA.getGroupInfo('group-smoke');
  assert.equal(info.groupOpenId, 'group-smoke');
  assert.equal(info.groupName, 'Offline group');
  assert.equal((await botA.api.getGroupInfo('group-smoke')).group_member_num, info.memberCount);
  const botState = await botA.getGroupBotState('group-smoke');
  assert.equal(botState.allowProactiveMsg, true);
  assert.equal(botState.recvMsgSetting, 'all');
  await botA.muteGroupMember('group-smoke', 'member-1', '10m');
  assert.equal((await botA.getGroupMuteState('group-smoke')).members[0]?.userId, 'member-1');
  await botA.unmuteGroupMember('group-smoke', 'member-1');
  assert.equal((await botA.getGroupMuteState('group-smoke')).members.length, 0);
  assert.equal(h.mutes.length, 2);

  const appSnap: ApplicationSnapshot = h.app.snapshot();
  const botSnap: BotSnapshot = h.app.bots.get('a').snapshot();
  assert.equal(appSnap.bots.length, 2);
  assert.ok(botSnap.timing.processing.count >= 1);
  assert.ok(reader.snapshot().metrics.some((m) => m.stage === 'qq.http'));
  assert.deepEqual(h.errors, []);
} finally {
  await h.app.close();
}
assert.ok(collected.some((s) => s.stage === 'handler.invoke'));
assert.equal(reader.snapshot().closed, true);
console.log('Package consumer smoke verified.');
