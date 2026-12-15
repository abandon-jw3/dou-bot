import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  Arg,
  Args,
  Attachments,
  selectAttachments,
  Command,
  Controller,
  Cooldown,
  Ctx,
  FrameworkError,
  Group,
  GroupId,
  GroupOnly,
  GroupRoles,
  HelpModule,
  Images,
  Injectable,
  Module,
  On,
  OnAttachment,
  OnButton,
  Option,
  Rest,
  Role,
  Slot,
  UseGuards,
  User,
  UserId,
} from '../src/index.js';
import type {
  Attachment,
  ButtonContext,
  CanActivate,
  GroupInfo,
  GroupRole,
  GuardContext,
  GuardResult,
  MessageContext,
  QQDispatch,
  QQEventContext,
  Type,
  UserInfo,
} from '../src/index.js';
import { createTestApplication } from '../src/testing/index.js';
import type { TestOptions } from '../src/testing/index.js';
import { normalize } from '../src/qq/normalize.js';

let next = 0;
function message(
  content = '/identity',
  scene = 'group',
  extra: Record<string, unknown> = {},
): QQDispatch {
  return {
    op: 0,
    t:
      scene === 'private'
        ? 'C2C_MESSAGE_CREATE'
        : scene === 'mentioned'
          ? 'GROUP_AT_MESSAGE_CREATE'
          : 'GROUP_MESSAGE_CREATE',
    d: {
      id: `identity-message-${++next}`,
      content,
      ...(scene === 'private'
        ? { author: { user_openid: 'user' } }
        : {
            group_openid: 'group',
            author: { member_openid: 'user' },
          }),
      ...extra,
    },
  };
}
function click(scene = 'group', extra: Record<string, unknown> = {}): QQDispatch {
  return {
    op: 0,
    t: 'INTERACTION_CREATE',
    d: {
      id: `identity-button-${++next}`,
      chat_type: scene === 'group' ? 1 : 2,
      ...(scene === 'group'
        ? { group_openid: 'group', group_member_openid: 'user' }
        : { user_openid: 'user' }),
      data: { resolved: { button_id: 'identity', button_data: 'value', user_id: 'fallback' } },
      ...extra,
    },
  };
}
async function open(t: TestContext, controller: Type, options: TestOptions = {}) {
  @Module({ imports: [HelpModule], controllers: [controller] })
  class Root {}
  const harness = await createTestApplication(Root, options);
  t.after(() => harness.app.close());
  await harness.app.start();
  return harness;
}
function configError(error: unknown): boolean {
  return error instanceof FrameworkError && error.code === 'CONFIG';
}

await test('identity decorators inject current private/group/mentioned senders and all recognized roles', async (t) => {
  const seen: unknown[] = [];
  @Controller()
  class Inspect {
    @Command('identity') inspect(
      @Role() role: GroupRole | undefined,
      @UserId() userId: string,
      @Group() group: GroupInfo | undefined,
      @User() user: UserInfo,
      @GroupId() groupId: string | undefined,
      @Ctx() ctx: MessageContext,
    ): void {
      assert.equal(userId, ctx.userId);
      assert.equal(user.id, userId);
      assert.equal(group?.id, groupId);
      assert.equal(groupId, ctx.scene === 'group' ? ctx.groupId : undefined);
      assert.equal(role, ctx.scene === 'group' ? ctx.memberRole : undefined);
      assert.equal(user.memberRole, role);
      assert.equal('user' in ctx, false);
      assert.equal('group' in ctx, false);
      seen.push({ user, group, role });
    }
  }
  const harness = await open(t, Inspect, { commands: { ignoreBots: false } });
  await harness.dispatch(
    message('/identity', 'private', {
      author: { user_openid: 'private-user', username: '', bot: false, member_role: 'owner' },
      group_openid: 'ignored-private-group',
    }),
  );
  for (const scene of ['group', 'mentioned']) {
    for (const member_role of ['member', 'admin', 'owner']) {
      await harness.dispatch(
        message(scene === 'mentioned' ? '<@self> /identity' : '/identity', scene, {
          author: { member_openid: 'user', username: '小明', bot: true, member_role },
          mentions: [{ id: 'self', is_you: true }],
        }),
      );
    }
  }
  assert.deepEqual(seen, [
    { user: { id: 'private-user', username: '', bot: false }, group: undefined, role: undefined },
    ...Array.from({ length: 2 }, () =>
      ['member', 'admin', 'owner'].map((role) => ({
        user: { id: 'user', username: '小明', bot: true, memberRole: role },
        group: { id: 'group' },
        role,
      })),
    ).flat(),
  ]);
  assert.deepEqual(harness.errors, []);
});

await test('identity snapshots preserve ID precedence, alias fallback and conflict diagnostics', async (t) => {
  const ids: unknown[] = [];
  @Controller()
  class Inspect {
    @Command('identity') inspect(
      @User() user: UserInfo,
      @GroupId() groupId: string | undefined,
    ): void {
      ids.push([user.id, groupId]);
    }
  }
  const harness = await open(t, Inspect);
  const group = message('/identity', 'group', {
    group_id: 'preferred-group',
    group_openid: 'alias-group',
    author: { id: 'preferred-user', member_openid: 'alias-user' },
  });
  const privateMessage = message('/identity', 'private', {
    author: { id: 'preferred-private', user_openid: 'alias-private' },
  });
  const normalized = normalize(group);
  assert.ok(normalized.status === 'ok');
  assert.deepEqual(normalized.conflictingFields, [
    'author.id/member_openid',
    'group_id/group_openid',
  ]);
  const normalizedPrivate = normalize(privateMessage);
  assert.ok(normalizedPrivate.status === 'ok');
  assert.deepEqual(normalizedPrivate.conflictingFields, ['author.id/user_openid']);
  await harness.dispatch(group);
  await harness.dispatch(privateMessage);
  await harness.dispatch(
    message('/identity', 'group', {
      group_id: '',
      author: { id: '', member_openid: 'alias-user' },
    }),
  );
  await harness.dispatch(
    message('/identity', 'private', { author: { id: 123, user_openid: 'alias-private' } }),
  );
  assert.deepEqual(ids, [
    ['preferred-user', 'preferred-group'],
    ['preferred-private', undefined],
    ['alias-user', 'group'],
    ['alias-private', undefined],
  ]);
  assert.deepEqual(harness.errors, []);
});

await test('missing, invalid and unknown optional author fields are omitted without rejecting the command', async (t) => {
  const users: UserInfo[] = [];
  @Controller()
  class Inspect {
    @Command('identity') inspect(
      @User() user: UserInfo,
      @Role() role: GroupRole | undefined,
    ): void {
      assert.equal(role, undefined);
      users.push(user);
    }
  }
  const harness = await open(t, Inspect, { commands: { ignoreBots: false } });
  for (const fields of [
    {},
    { username: 1, bot: 'false', member_role: 'OWNER' },
    { username: null, bot: 0, member_role: 'superuser' },
    { username: '', bot: false },
    { username: 'user name', bot: true, member_role: 1 },
  ])
    await harness.dispatch(
      message('/identity', 'group', { author: { member_openid: 'user', ...fields } }),
    );
  assert.deepEqual(users, [
    { id: 'user' },
    { id: 'user' },
    { id: 'user' },
    { id: 'user', username: '', bot: false },
    { id: 'user', username: 'user name', bot: true },
  ]);
  assert.deepEqual(harness.errors, []);
});

await test('button operators use event IDs or resolved fallback and never inherit profiles or roles', async (t) => {
  const seen: unknown[] = [];
  @Controller()
  class Inspect {
    @Command('identity') remember(@Role() role: GroupRole | undefined): void {
      assert.equal(role, 'owner');
    }
    @OnButton('identity') async inspect(
      @User() user: UserInfo,
      @GroupId() groupId: string | undefined,
      @Role() role: GroupRole | undefined,
      @UserId() userId: string,
      @Ctx() ctx: ButtonContext,
      @Group() group: GroupInfo | undefined,
    ): Promise<void> {
      assert.equal(userId, ctx.userId);
      assert.equal(groupId, ctx.target.scene === 'group' ? ctx.target.groupId : undefined);
      assert.equal(role, undefined);
      assert.deepEqual(user, { id: userId });
      seen.push([userId, group]);
      await ctx.ack();
    }
  }
  const harness = await open(t, Inspect, { interactions: { acknowledge: 'manual' } });
  await harness.dispatch(
    message('/identity', 'group', { author: { member_openid: 'user', member_role: 'owner' } }),
  );
  for (const scene of ['group', 'private']) {
    await harness.dispatch(
      click(scene, {
        author: { id: 'spoofed', username: 'wrong', bot: true, member_role: 'owner' },
        member_role: 'owner',
        permission: { type: 1 },
      }),
    );
    await harness.dispatch(click(scene, { user_openid: '', group_member_openid: '' }));
  }
  assert.deepEqual(
    harness.acknowledgments.map((entry) => entry.code),
    [0, 0, 0, 0],
  );
  assert.deepEqual(harness.errors, []);
  assert.deepEqual(seen, [
    ['user', { id: 'group' }],
    ['fallback', { id: 'group' }],
    ['user', undefined],
    ['fallback', undefined],
  ]);
});

await test('identity profiles include avatar/unionOpenId when non-empty and exclude mentions, quoted authors and unrequested fields', async (t) => {
  const seen: { user: UserInfo; group: GroupInfo | undefined }[] = [];
  @Controller()
  class Inspect {
    @Command('identity') inspect(
      @User() user: UserInfo,
      @Group() group: GroupInfo | undefined,
    ): void {
      seen.push({ user, group });
    }
  }
  const harness = await open(t, Inspect);
  const other = { id: 'other', username: 'nested', bot: true, member_role: 'owner' };
  await harness.dispatch(
    message('/identity', 'group', {
      union_group_openid: 'union-group',
      author: {
        member_openid: 'user',
        union_openid: 'union',
        union_user_account: 'account',
        avatar: 'avatar-url',
      },
      mentions: [other],
      msg_elements: [{ author: other, group_id: 'nested-group' }],
      ark_data: { fields: { nickname: 'card', avatar: 'card-url' } },
      group_name: 'not-a-profile',
    }),
  );
  await harness.dispatch(
    message('/identity', 'group', {
      union_group_openid: '',
      author: {
        member_openid: 'user-2',
        union_openid: '',
        avatar: '',
      },
    }),
  );
  assert.deepEqual(seen, [
    {
      user: { id: 'user', avatar: 'avatar-url', unionOpenId: 'union' },
      group: { id: 'group', unionOpenId: 'union-group' },
    },
    {
      user: { id: 'user-2' },
      group: { id: 'group' },
    },
  ]);
  assert.deepEqual(harness.errors, []);
});

await test('raw observers cannot rewrite normalized command or button identities', async (t) => {
  const seen: unknown[] = [];
  @Controller()
  class Inspect {
    @On('GROUP_MESSAGE_CREATE') rewriteMessage(
      @Ctx() ctx: QQEventContext<{ author: Record<string, unknown>; group_openid: string }>,
    ): void {
      Object.assign(ctx.raw.d.author, {
        id: 'changed',
        username: 'changed',
        bot: true,
        member_role: 'owner',
      });
      ctx.raw.d.group_openid = 'changed-group';
    }
    @On('INTERACTION_CREATE') rewriteButton(
      @Ctx() ctx: QQEventContext<Record<string, unknown>>,
    ): void {
      ctx.raw.d.group_member_openid = 'changed';
      ctx.raw.d.group_openid = 'changed-group';
    }
    @Command('identity') @GroupRoles('member') inspect(
      @User() user: UserInfo,
      @Group() group: GroupInfo | undefined,
      @Role() role: GroupRole | undefined,
    ): void {
      seen.push({ user, group, role });
    }
    @OnButton('identity') button(
      @User() user: UserInfo,
      @Group() group: GroupInfo | undefined,
      @Role() role: GroupRole | undefined,
    ): void {
      seen.push({ user, group, role });
    }
  }
  const harness = await open(t, Inspect);
  await harness.dispatch(
    message('/identity', 'group', {
      author: {
        member_openid: 'user',
        username: 'original',
        bot: false,
        member_role: 'member',
      },
    }),
  );
  await harness.dispatch(click());
  assert.deepEqual(seen, [
    {
      user: { id: 'user', username: 'original', bot: false, memberRole: 'member' },
      group: { id: 'group' },
      role: 'member',
    },
    { user: { id: 'user' }, group: { id: 'group' }, role: undefined },
  ]);
  assert.deepEqual(harness.errors, []);
});

await test('identity snapshots are frozen, shared within an event and isolated across events', async (t) => {
  const seen: { user: UserInfo; group: GroupInfo }[] = [];
  @Controller()
  class Inspect {
    @Command('identity') inspect(
      @User() user: UserInfo,
      @User() sameUser: UserInfo,
      @Group() group: GroupInfo | undefined,
      @Group() sameGroup: GroupInfo | undefined,
    ): void {
      assert.ok(group);
      assert.equal(user, sameUser);
      assert.equal(group, sameGroup);
      assert.ok(Object.isFrozen(user));
      assert.ok(Object.isFrozen(group));
      assert.throws(() => Object.assign(user, { id: 'changed' }), TypeError);
      assert.throws(() => Object.assign(group, { id: 'changed' }), TypeError);
      seen.push({ user, group });
    }
  }
  const harness = await open(t, Inspect);
  await harness.dispatch(message());
  await harness.dispatch(message());
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0]?.user, seen[1]?.user);
  assert.notEqual(seen[0]?.group, seen[1]?.group);
  assert.deepEqual(harness.errors, []);
});

await test('identities coexist with structured/attachment bindings, guards, cooldown and help without imposing access', async (t) => {
  const seen: unknown[] = [];
  let allow = false;
  @Injectable()
  class Gate implements CanActivate {
    canActivate(): GuardResult {
      return allow || { allow: false, message: 'guard denied' };
    }
  }
  @Controller()
  class Inspect {
    @Command('identity', { aliases: ['again'] })
    @UseGuards(Gate)
    @Cooldown({ scope: 'user', durationMs: 60000, message: 'cooldown' })
    inspect(
      @User() user: UserInfo,
      @Images({ minCount: 1 }) images: readonly Attachment[],
      @Rest() rest: string[],
      @GroupId() groupId: string | undefined,
      @Slot('city', { choices: ['北京', '上海'], required: true }) city: string,
      @Arg(0, { required: true }) name: string,
      @Role() role: GroupRole | undefined,
      @Option('detail', { type: 'boolean', default: false }) detail: boolean,
      @Group() group: GroupInfo | undefined,
      @UserId() userId: string,
      @Attachments() all: readonly Attachment[],
    ): string {
      const counts = (['video', 'audio', 'file'] as const).map((kind) => {
        const result = selectAttachments(all, { kind });
        assert.ok(result.status === 'valid');
        return result.attachments.length;
      });
      seen.push({
        user,
        group,
        role,
        userId,
        groupId,
        rest,
        city,
        name,
        detail,
        counts: [all.length, images.length, ...counts],
      });
      return `${userId}:${name}`;
    }
    @Command('legacy') legacy(
      @UserId() userId: string,
      @Args() args: string[],
      @Arg(0) first = 'fallback',
    ): string {
      return `${userId}:${first}:${args.length}`;
    }
    @Command('plain') plain(
      @User() user: UserInfo,
      @Group() group: GroupInfo | undefined,
      @Role() role: GroupRole | undefined,
    ): string {
      assert.equal(group, undefined);
      assert.equal(role, undefined);
      return user.id;
    }
    @Command('restricted')
    @GroupOnly({ message: 'group only' })
    restricted(@GroupId() id: string | undefined): string {
      return id ?? 'unexpected';
    }
  }
  @Module({ imports: [HelpModule], controllers: [Inspect], providers: [Gate] })
  class Root {}
  const harness = await createTestApplication(Root, { commands: { invalidInput: 'reply' } });
  t.after(() => harness.app.close());
  await harness.app.start();

  // Help omits identity bindings; private access succeeds unless guarded.
  await harness.dispatch(message('/help plain', 'private'));
  assert.equal(harness.messages.at(-1)?.payload.content, '用法：/plain');
  await harness.dispatch(message('/plain', 'private'));
  await harness.dispatch(message('/restricted', 'private'));
  await harness.dispatch(message('/legacy', 'private'));
  await harness.dispatch(message('/legacy --unknown extra', 'private'));
  assert.deepEqual(
    harness.messages.slice(1).map((m) => m.payload.content),
    ['user', 'group only', 'user:fallback:0', 'user:--unknown:2'],
  );

  // Guard runs before parameter parsing and cooldown.
  await harness.dispatch(message('/identity'));
  assert.equal(harness.messages.at(-1)?.payload.content, 'guard denied');
  assert.equal(harness.errors.length, 0);

  allow = true;
  await harness.dispatch(message('/identity --unknown'));
  await harness.dispatch(message('/identity label 北京'));
  assert.equal(harness.errors.length, 2);
  assert.doesNotMatch(harness.errors[0]!.error.message, /图片数量/u);
  assert.match(harness.errors[1]!.error.message, /图片数量/u);

  const valid = message('/identity label note 北京 --detail', 'group', {
    author: { member_openid: 'user', member_role: 'admin' },
    attachments: ['image/png', 'video/mp4', 'voice', 'file'].map((content_type) => ({
      url: 'https://example.invalid/file',
      content_type,
    })),
  });
  await harness.dispatch(valid);
  await harness.dispatch(message('/again label 北京', 'group', { attachments: [] }));
  assert.equal(harness.messages.at(-2)?.payload.content, 'user:label');
  // Failed attachment binding does not hit cooldown; valid alias call does.
  await harness.dispatch(
    message('/again label 北京', 'group', {
      attachments: [{ url: 'https://example.invalid/image', content_type: 'image/png' }],
    }),
  );
  assert.equal(harness.messages.at(-1)?.payload.content, 'cooldown');
  assert.deepEqual(seen, [
    {
      user: { id: 'user', memberRole: 'admin' },
      group: { id: 'group' },
      role: 'admin',
      userId: 'user',
      groupId: 'group',
      rest: ['note'],
      city: '北京',
      name: 'label',
      detail: true,
      counts: [4, 1, 1, 1, 1],
    },
  ]);
});

await test('identity decorators reject raw events, unregistered methods, constructors, static methods and duplicate sources', async () => {
  let constructed = 0;
  for (const factory of [User, UserId, Group, GroupId, Role]) {
    for (const route of [On('C2C_MESSAGE_CREATE'), undefined]) {
      @Controller()
      class Invalid {
        constructor() {
          constructed++;
        }
        inspect(@factory() value: unknown): void {
          void value;
        }
      }
      if (route)
        route(
          Invalid.prototype,
          'inspect',
          Object.getOwnPropertyDescriptor(Invalid.prototype, 'inspect')!,
        );
      @Module({ controllers: [Invalid] })
      class Root {}
      await assert.rejects(createTestApplication(Root), configError);
    }
    assert.throws(() => factory()(class Constructor {}, undefined, 0), configError);
    assert.throws(() => factory()(class Static {}, 'inspect', 0), configError);
    assert.throws(() => factory()({}, Symbol('inspect'), 0), configError);
    for (const other of [Ctx, Images, UserId, factory]) {
      const target = {};
      other()(target, 'inspect', 0);
      assert.throws(() => factory()(target, 'inspect', 0), configError);
    }
  }
  assert.equal(constructed, 0);
});

await test('identity bindings follow inherited and overridden command/button registrations', async (t) => {
  @Controller()
  class Base {
    @Command('identity') inspect(@UserId() userId: string): string {
      return `base:${userId}`;
    }
    @OnButton('identity') async button(
      @Ctx() ctx: ButtonContext,
      @GroupId() groupId: string | undefined,
    ): Promise<void> {
      await ctx.send(groupId ?? 'private');
    }
  }
  @Controller()
  class Inherited extends Base {}
  @Controller()
  class Replaced extends Base {
    @Command('replacement') override inspect(@UserId() userId: string): string {
      return `new:${userId}`;
    }
    override button(_ctx: ButtonContext, _groupId: string | undefined): Promise<void> {
      void [_ctx, _groupId];
      assert.fail('Undecorated override must not inherit a route');
    }
  }
  const inherited = await open(t, Inherited);
  await inherited.dispatch(message());
  await inherited.dispatch(click());
  assert.deepEqual(
    inherited.messages.map((entry) => entry.payload.content),
    ['base:user', 'group'],
  );
  const replaced = await open(t, Replaced);
  assert.equal(await replaced.dispatch(message()), 'ignored');
  // Unhandled interactions still receive the existing automatic receipt acknowledgment.
  assert.equal(await replaced.dispatch(click()), 'accepted');
  assert.deepEqual(
    replaced.acknowledgments.map((entry) => entry.code),
    [0],
  );
  assert.equal(replaced.messages.length, 0);
  await replaced.dispatch(message('/replacement'));
  assert.equal(replaced.messages[0]?.payload.content, 'new:user');
  assert.deepEqual(inherited.errors, []);
  assert.deepEqual(replaced.errors, []);
});

await test('group author.member_nickname fallback and INTERACTION_CREATE scene fallback without chat_type', async (t) => {
  const seenUsers: UserInfo[] = [];
  const seenButtons: { scene: string; userId: string; groupId?: string }[] = [];

  @Controller()
  class Inspect {
    @Command('nick')
    nick(@User() user: UserInfo): void {
      seenUsers.push(user);
    }

    @OnButton('scene-btn')
    onBtn(@Ctx() ctx: ButtonContext): string {
      seenButtons.push({
        scene: ctx.scene,
        userId: ctx.userId,
        ...(ctx.scene === 'group' ? { groupId: ctx.target.groupId } : {}),
      });
      return 'ok';
    }
  }

  const harness = await open(t, Inspect);
  await harness.dispatch(
    message('/nick', 'group', {
      author: { member_openid: 'u1', member_nickname: '群昵称小明' },
    }),
  );
  await harness.dispatch(
    message('/nick', 'group', {
      author: { member_openid: 'u2', username: '账号名', member_nickname: '群昵称小红' },
    }),
  );
  await harness.dispatch(
    message('/nick', 'private', {
      author: { user_openid: 'u3', member_nickname: '不应在私聊生效' },
    }),
  );

  // INTERACTION_CREATE using scene='group' / scene='c2c' when chat_type is omitted
  await harness.dispatch({
    op: 0,
    t: 'INTERACTION_CREATE',
    id: 'evt-scene-group',
    d: {
      id: 'inter-scene-group',
      type: 11,
      scene: 'group',
      group_openid: 'g-scene',
      group_member_openid: 'u-group',
      data: { resolved: { button_id: 'scene-btn', button_data: 'ok' } },
    },
  });
  await harness.dispatch({
    op: 0,
    t: 'INTERACTION_CREATE',
    id: 'evt-scene-c2c',
    d: {
      id: 'inter-scene-c2c',
      type: 11,
      scene: 'c2c',
      user_openid: 'u-priv',
      data: { resolved: { button_id: 'scene-btn', button_data: 'ok' } },
    },
  });

  assert.deepEqual(seenUsers, [
    { id: 'u1', username: '群昵称小明', memberNickname: '群昵称小明' },
    { id: 'u2', username: '账号名', memberNickname: '群昵称小红' },
    { id: 'u3' },
  ]);
  assert.deepEqual(seenButtons, [
    { scene: 'group', userId: 'u-group', groupId: 'g-scene' },
    { scene: 'private', userId: 'u-priv' },
  ]);
  assert.deepEqual(harness.errors, []);
});

await test('commands.ignoreBots defaults to true for commands and attachments while keeping raw observers active', async (t) => {
  const seen: string[] = [];
  @Controller()
  class Inspect {
    @On('GROUP_MESSAGE_CREATE')
    onRawGroup(): void {
      seen.push('raw:group');
    }
    @On('GROUP_AT_MESSAGE_CREATE')
    onRawAt(): void {
      seen.push('raw:at');
    }
    @Command('ping')
    ping(@UserId() userId: string): string {
      seen.push(`cmd:${userId}`);
      return 'pong';
    }
    @OnAttachment({ kind: 'image' })
    onImage(@UserId() userId: string): void {
      seen.push(`att:${userId}`);
    }
  }

  const defaultHarness = await open(t, Inspect);
  await defaultHarness.dispatch(
    message('/ping', 'group', { author: { member_openid: 'bot-1', bot: true } }),
  );
  await defaultHarness.dispatch(
    message('/ping', 'mentioned', { author: { member_openid: 'bot-2', bot: true } }),
  );
  await defaultHarness.dispatch(
    message('', 'group', {
      author: { member_openid: 'bot-3', bot: true },
      attachments: [{ url: 'https://example.invalid/a.png', content_type: 'image/png' }],
    }),
  );
  await defaultHarness.dispatch(
    message('/ping', 'group', { author: { member_openid: 'human-1', bot: false } }),
  );
  assert.deepEqual(seen, ['raw:group', 'raw:at', 'raw:group', 'raw:group', 'cmd:human-1']);
  assert.equal(defaultHarness.messages.length, 1);
  assert.deepEqual(defaultHarness.errors, []);

  seen.length = 0;
  const allowHarness = await open(t, Inspect, { commands: { ignoreBots: false } });
  await allowHarness.dispatch(
    message('/ping', 'group', { author: { member_openid: 'bot-1', bot: true } }),
  );
  await allowHarness.dispatch(
    message('', 'group', {
      author: { member_openid: 'bot-2', bot: true },
      attachments: [{ url: 'https://example.invalid/a.png', content_type: 'image/png' }],
    }),
  );
  assert.deepEqual(seen, ['raw:group', 'cmd:bot-1', 'raw:group', 'att:bot-2']);
  assert.deepEqual(allowHarness.errors, []);

  @Module({ controllers: [Inspect] })
  class Root {}
  await assert.rejects(
    createTestApplication(Root, { commands: { ignoreBots: 'yes' as unknown as boolean } }),
    configError,
  );
});

await test('structured mentions distinguish @all from direct bot mentions and propagate to MessageContext and GuardContext', async (t) => {
  const captured: unknown[] = [];
  const guardCaptured: unknown[] = [];

  @Injectable()
  class CaptureGuard implements CanActivate {
    canActivate(ctx: GuardContext): boolean {
      if (ctx.kind === 'command') {
        guardCaptured.push({
          mentionedBot: ctx.mentionedBot,
          mentions: ctx.mentions,
          rawContent: ctx.rawContent,
        });
      }
      return true;
    }
  }

  @Controller()
  class Inspect {
    @Command('check')
    @UseGuards(CaptureGuard)
    check(@Ctx() ctx: MessageContext): void {
      assert.ok(Object.isFrozen(ctx.mentions));
      captured.push({
        eventName: ctx.eventName,
        content: ctx.content,
        rawContent: ctx.rawContent,
        mentionedBot: ctx.mentionedBot,
        mentions: ctx.mentions,
      });
    }
  }

  @Module({ controllers: [Inspect], providers: [CaptureGuard] })
  class Root {}
  const harness = await createTestApplication(Root);
  t.after(() => harness.app.close());
  await harness.app.start();

  // 1. GROUP_AT_MESSAGE_CREATE without mentions array -> mentionedBot: true
  await harness.dispatch(message(' /check', 'mentioned'));
  // 2. GROUP_MESSAGE_CREATE with direct @bot mention (non-leading) -> mentionedBot: true
  await harness.dispatch(
    message('/check <@bot-1>', 'group', {
      mentions: [
        {
          id: 'bot-1',
          member_openid: 'bot-1',
          username: '刀豆',
          member_role: 'admin',
          bot: true,
          scope: 'single',
          is_you: true,
        },
      ],
    }),
  );
  // 3. GROUP_MESSAGE_CREATE with @全体成员 only (scope: 'all', is_you: true) -> mentionedBot: false, <@all> untouched
  const allOnly = normalize(
    message('<@all> /check', 'group', {
      mentions: [{ username: '全体成员', scope: 'all', is_you: true }],
    }),
  );
  assert.ok(allOnly.status === 'ok' && allOnly.event.kind === 'message');
  assert.equal(allOnly.event.content, '<@all> /check');
  assert.equal(allOnly.event.mentionedBot, false);
  assert.deepEqual(allOnly.event.mentions, [{ scope: 'all', isYou: true, username: '全体成员' }]);
  // 4. GROUP_MESSAGE_CREATE with @all + direct @bot -> mentionedBot: true
  await harness.dispatch(
    message('<@bot-1> /check', 'group', {
      mentions: [
        { username: '全体成员', scope: 'all', is_you: true },
        { member_openid: 'bot-1', member_nickname: '刀豆群名', scope: 'single', is_you: true },
      ],
    }),
  );
  // 5. Private message -> mentionedBot: false, mentions: []
  await harness.dispatch(message('/check', 'private'));

  assert.deepEqual(captured, [
    {
      eventName: 'GROUP_AT_MESSAGE_CREATE',
      content: ' /check',
      rawContent: ' /check',
      mentionedBot: true,
      mentions: [],
    },
    {
      eventName: 'GROUP_MESSAGE_CREATE',
      content: '/check <@bot-1>',
      rawContent: '/check <@bot-1>',
      mentionedBot: true,
      mentions: [
        {
          scope: 'single',
          isYou: true,
          id: 'bot-1',
          username: '刀豆',
          bot: true,
          memberRole: 'admin',
        },
      ],
    },
    {
      eventName: 'GROUP_MESSAGE_CREATE',
      content: '/check',
      rawContent: '<@bot-1> /check',
      mentionedBot: true,
      mentions: [
        { scope: 'all', isYou: true, username: '全体成员' },
        { scope: 'single', isYou: true, id: 'bot-1', username: '刀豆群名' },
      ],
    },
    {
      eventName: 'C2C_MESSAGE_CREATE',
      content: '/check',
      rawContent: '/check',
      mentionedBot: false,
      mentions: [],
    },
  ]);
  assert.equal(guardCaptured.length, 4);
  assert.deepEqual(harness.errors, []);
});

await test('message indices and independent ARK snapshots reach guards and handlers', async (t) => {
  const seen: unknown[] = [];
  @Injectable()
  class InspectGuard implements CanActivate {
    canActivate(ctx: GuardContext): boolean {
      if (ctx.kind === 'command') seen.push([ctx.msgIdx, ctx.ark, ctx.reference?.ark]);
      return true;
    }
  }
  @Controller()
  class Inspect {
    @On('GROUP_MESSAGE_CREATE')
    mutate(@Ctx() ctx: QQEventContext<{ ark_data: { fields: { title: string } } }>): void {
      ctx.raw.d.ark_data.fields.title = 'changed';
    }
    @UseGuards(InspectGuard)
    @Command('inspect')
    inspect(@Ctx() ctx: MessageContext): void {
      assert.ok(Object.isFrozen(ctx.ark) && Object.isFrozen(ctx.ark?.fields));
      assert.equal(ctx.reference?.msgIdx, 'previous');
      assert.equal(ctx.reference?.messageType, 3);
      seen.push([ctx.msgIdx, ctx.ark, ctx.reference?.ark]);
    }
  }
  @Module({ controllers: [Inspect], providers: [InspectGuard] })
  class Root {}
  const harness = await createTestApplication(Root);
  t.after(() => harness.app.close());
  await harness.app.start();
  await harness.dispatch(
    message('/inspect', 'group', {
      message_scene: { ext: ['ref_msg_idx=previous', 'msg_idx=current'] },
      ark_data: {
        ark_name: 'card',
        ark_type: 'link',
        prompt: 'current',
        fields: { title: 'original', bad: {} },
      },
      msg_elements: [{ message_type: 103, ark_data: { prompt: 'quoted' } }],
      parallel_message: { msg_nodes: [{ message_type: 3 }] },
    }),
  );
  const expected = [
    'current',
    { name: 'card', type: 'link', prompt: 'current', fields: { title: 'original' } },
    { prompt: 'quoted' },
  ];
  assert.deepEqual(harness.errors, []);
  assert.deepEqual(seen, [expected, expected]);
});

await test('reference type keeps zero, separates wrappers and does not invent missing indices', () => {
  for (const [elementType, summaryType, expected] of [
    [103, 0, 0],
    [103, undefined, undefined],
    [0, 7, 0],
    [3, 0, 3],
    [undefined, 7, 7],
  ] as const) {
    const result = normalize(
      message('reply', 'group', {
        msg_seq: 42,
        message_type: 103,
        message_scene: { ext: ['msg_idx=', 'ref_msg_idx=old'] },
        msg_elements: [{ message_type: elementType }],
        parallel_message: { msg_nodes: [{ message_type: summaryType }] },
      }),
    );
    assert.ok(result.status === 'ok' && result.event.kind === 'message');
    const event = result.event;
    assert.equal(event.sourceIndex, '42');
    assert.equal(event.msgIdx, undefined);
    assert.equal(event.messageType, 103);
    assert.equal(event.reference?.msgIdx, 'old');
    assert.equal(event.reference?.messageType, expected);
    assert.equal(event.reference?.elementType, elementType);
    assert.equal(event.reference?.summaryType, summaryType);
  }
});

await test('quoted reply reference, inline attachment/face rich tags, and empty-URL/content attachments normalize safely', async (t) => {
  const seen: unknown[] = [];
  @Controller()
  class Inspect {
    @Command('inspect')
    inspect(@Ctx() ctx: MessageContext, @Arg(0) arg0?: string): void {
      assert.ok(Object.isFrozen(ctx.faces));
      assert.ok(Object.isFrozen(ctx.attachments));
      if (ctx.reference) {
        assert.ok(Object.isFrozen(ctx.reference));
        assert.ok(Object.isFrozen(ctx.reference.attachments));
      }
      seen.push({
        arg0,
        content: ctx.content,
        rawContent: ctx.rawContent,
        messageType: ctx.messageType,
        faces: ctx.faces,
        attachments: ctx.attachments.map((att) => ({
          url: att.url,
          contentType: att.contentType,
          content: att.content,
        })),
        reference: ctx.reference
          ? {
              msgIdx: ctx.reference.msgIdx,
              messageType: ctx.reference.messageType,
              elementType: ctx.reference.elementType,
              summaryType: ctx.reference.summaryType,
              content: ctx.reference.content,
              summary: ctx.reference.summary,
              attachments: ctx.reference.attachments.map((att) => ({
                url: att.url,
                contentType: att.contentType,
                content: att.content,
              })),
            }
          : undefined,
      });
    }
  }

  const harness = await open(t, Inspect);
  const rawContent =
    '<attachmentType="image/png",attachmentIndex=0,description="eyJ0ZXh0IjoiW+WbvueJh10ifQ==">' +
    '<faceType=1,faceId="182",ext="eyJ0ZXh0Ijoi56yR5ZOtIn0="> ' +
    '<@bot-self> /inspect 梦江南' +
    '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">';

  await harness.dispatch(
    message(rawContent, 'group', {
      message_type: 103,
      mentions: [{ id: 'bot-self', scope: 'single', is_you: true }],
      message_scene: { source: 'default', ext: ['ref_msg_idx=REFIDX_ABC', 'msg_idx=MSG_1'] },
      attachments: [
        {
          url: '',
          filename: 'broken.jpg',
          content_type: 'image/jpeg',
          content: '',
        },
        {
          url: 'https://multimedia.nt.qq.com.cn/sticker.gif',
          filename: 'sticker.gif',
          content_type: 'image/gif',
          content: '[欧气]',
        },
      ],
      parallel_message: { msg_nodes: [{ message_type: 7, content: '[图片]' }] },
      msg_elements: [
        {
          msg_idx: 'REFIDX_ABC',
          message_type: 103,
          content: '原消息文本',
          attachments: [
            { url: '', content_type: 'image/jpeg' },
            {
              url: 'https://multimedia.nt.qq.com.cn/quoted.png',
              content_type: 'image/png',
              content: '',
            },
          ],
        },
      ],
    }),
  );

  // ref_msg_idx-only reference (without msg_elements / parallel_message) and malformed face ext
  await harness.dispatch(
    message('<faceType=1,faceId="9",ext="not-valid-base64">/inspect ok', 'group', {
      message_scene: { source: 'default', ext: ['ref_msg_idx=REFIDX_ONLY', 'msg_idx=MSG_2'] },
      parallel_message: { msg_nodes: [{ message_type: 7, content: '[图片]' }] },
      msg_elements: [{ content: '摘要文本' }],
    }),
  );

  const buttonNorm = normalize({
    op: 0,
    t: 'INTERACTION_CREATE',
    d: {
      id: 'inter-union',
      type: 11,
      chat_type: 1,
      group_openid: 'g-u',
      union_group_openid: 'ug-1',
      group_member_openid: 'u-1',
      data: { resolved: { button_id: 'btn-1', button_data: '' } },
    },
  });
  assert.ok(buttonNorm.status === 'ok' && buttonNorm.event.kind === 'button');
  assert.deepEqual(buttonNorm.event.identity.group, { id: 'g-u', unionOpenId: 'ug-1' });

  assert.deepEqual(seen, [
    {
      arg0: '梦江南',
      content: '/inspect 梦江南',
      rawContent,
      messageType: 103,
      faces: [
        {
          type: 1,
          id: '182',
          text: '笑哭',
          raw: '<faceType=1,faceId="182",ext="eyJ0ZXh0Ijoi56yR5ZOtIn0=">',
        },
        {
          type: 6,
          id: '0',
          raw: '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">',
        },
      ],
      attachments: [
        {
          url: 'https://multimedia.nt.qq.com.cn/sticker.gif',
          contentType: 'image/gif',
          content: '[欧气]',
        },
      ],
      reference: {
        msgIdx: 'REFIDX_ABC',
        messageType: 7,
        elementType: 103,
        summaryType: 7,
        content: '原消息文本',
        summary: '[图片]',
        attachments: [
          {
            url: 'https://multimedia.nt.qq.com.cn/quoted.png',
            contentType: 'image/png',
            content: undefined,
          },
        ],
      },
    },
    {
      arg0: 'ok',
      content: '/inspect ok',
      rawContent: '<faceType=1,faceId="9",ext="not-valid-base64">/inspect ok',
      messageType: undefined,
      faces: [{ type: 1, id: '9', raw: '<faceType=1,faceId="9",ext="not-valid-base64">' }],
      attachments: [],
      reference: {
        msgIdx: 'REFIDX_ONLY',
        messageType: 7,
        elementType: undefined,
        summaryType: 7,
        content: '摘要文本',
        summary: '[图片]',
        attachments: [],
      },
    },
  ]);
  assert.deepEqual(harness.errors, []);
});
