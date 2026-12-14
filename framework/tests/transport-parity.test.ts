import { SingleTestApplication as BotFactory } from '../src/testing/single-bot.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import {
  Arg,
  Attachments,
  selectAttachments,
  Command,
  Controller,
  Ctx,
  ContextValue,
  createContextKey,
  Group,
  GroupId,
  GroupManagersOnly,
  Injectable,
  Images,
  Module,
  On,
  OnButton,
  OnAttachment,
  Role,
  User,
  UserId,
  button,
  image,
  keyboard,
  markdown,
} from '../src/index.js';
import type {
  Attachment,
  AttachmentKind,
  ButtonContext,
  CanActivate,
  GuardContext,
  GuardResult,
  GroupInfo,
  GroupRole,
  MessageContext,
  ContextMiddleware,
  MiddlewareContext,
  QQDispatch,
  QQEventContext,
  QQGroupBotPermissionChangeEvent,
  QQGroupBotProactiveMsgChangeEvent,
  QQGroupBotRecvScopeChangeEvent,
  QQGroupMemberRoleChangeEvent,
  UserInfo,
} from '../src/index.js';
import { qqServer, serve, until } from './helpers.js';

async function parity(diagnostics: boolean): Promise<void> {
  const contextKey = createContextKey<string>('protocol-context');
  @Injectable()
  class ContextData implements ContextMiddleware {
    prepare(ctx: MiddlewareContext): void {
      ctx.state.provide(contextKey, async () => {
        await Promise.resolve();
        return `${ctx.kind}:${ctx.scene}:${ctx.userId}`;
      });
    }
  }
  @Injectable()
  class ModuleGate implements CanActivate {
    async canActivate(ctx: GuardContext): Promise<GuardResult> {
      assert.equal(await ctx.state.get(contextKey), `${ctx.kind}:${ctx.scene}:${ctx.userId}`);
      return ctx.userId !== 'blocked' || { allow: false, message: 'module denied' };
    }
  }
  @Controller()
  class Commands {
    readonly calls: string[] = [];
    readonly identities: unknown[] = [];
    readonly scopes: QQGroupBotRecvScopeChangeEvent[] = [];
    readonly proactive: QQGroupBotProactiveMsgChangeEvent[] = [];
    readonly permissions: QQGroupBotPermissionChangeEvent[] = [];
    readonly roles: QQGroupMemberRoleChangeEvent[] = [];

    @On('GROUP_BOT_RECV_SCOPE_CHANGE')
    scopeChanged(@Ctx() ctx: QQEventContext<QQGroupBotRecvScopeChangeEvent>): void {
      this.scopes.push(ctx.raw.d);
    }
    @On('GROUP_BOT_PROACTIVE_MSG_CHANGE')
    proactiveChanged(@Ctx() ctx: QQEventContext<QQGroupBotProactiveMsgChangeEvent>): void {
      this.proactive.push(ctx.raw.d);
    }
    @On('GROUP_BOT_PERMISSION_CHANGE')
    permissionsChanged(@Ctx() ctx: QQEventContext<QQGroupBotPermissionChangeEvent>): void {
      this.permissions.push(ctx.raw.d);
    }
    @On('GROUP_MEMBER_ROLE_CHANGE')
    roleChanged(@Ctx() ctx: QQEventContext<QQGroupMemberRoleChangeEvent>): void {
      this.roles.push(ctx.raw.d);
    }

    identity(
      user: UserInfo,
      userId: string,
      group: GroupInfo | undefined,
      groupId: string | undefined,
      role: GroupRole | undefined,
    ): string {
      assert.ok(Object.isFrozen(user));
      assert.ok(group === undefined || Object.isFrozen(group));
      const result = { user, userId, group, groupId, role };
      this.identities.push(result);
      return JSON.stringify(result);
    }
    @Command('identity') who(
      @User() user: UserInfo,
      @UserId() userId: string,
      @Group() group: GroupInfo | undefined,
      @GroupId() groupId: string | undefined,
      @Role() role: GroupRole | undefined,
    ): string {
      return this.identity(user, userId, group, groupId, role);
    }
    @OnButton('identity') async whoClicked(
      @Role() role: GroupRole | undefined,
      @GroupId() groupId: string | undefined,
      @User() user: UserInfo,
      @Group() group: GroupInfo | undefined,
      @UserId() userId: string,
      @Ctx() ctx: ButtonContext,
    ): Promise<void> {
      await ctx.ack();
      await ctx.send(this.identity(user, userId, group, groupId, role));
    }
    @Command('prompt')
    async prompt(@Ctx() ctx: MessageContext): Promise<void> {
      const answer = await ctx.prompt('prompt-question');
      if (answer.status === 'received') {
        this.calls.push(`prompt:${answer.message.content}`);
        await answer.message.reply(`prompt-answer:${answer.message.content}`);
      }
    }
    @Command('manage')
    @GroupManagersOnly({ message: 'denied' })
    manage(@Ctx() ctx: MessageContext) {
      const role = ctx.scene === 'group' ? ctx.memberRole : undefined;
      this.calls.push(`manage:${role}`);
      return markdown(`manager:${role}`, {
        keyboard: keyboard([
          [button.callback('press', '管理', 'managed', { permission: { type: 'managers' } })],
        ]),
      });
    }
    @Command('echo') echo(
      @Arg(0) text: string,
      @Ctx() ctx: MessageContext,
      @ContextValue(contextKey) data: string,
    ): string {
      assert.equal(data, `command:${ctx.scene}:${ctx.userId}`);
      this.calls.push(`${ctx.scene}:echo:${text}`);
      return text;
    }
    @Command('image') picture(@Ctx() ctx: MessageContext) {
      this.calls.push(`${ctx.scene}:image`);
      return image(new Uint8Array([1, 2, 3]));
    }
    @Command('markdown') formatted(@Ctx() ctx: MessageContext) {
      this.calls.push(`${ctx.scene}:markdown`);
      return markdown('**same**', {
        keyboard: keyboard([[button.callback('press', 'Press', 'choice')]]),
      });
    }
    @Command('attachments') attachments(
      @Attachments() all: readonly Attachment[],
      @Images() images: readonly Attachment[],
      @Ctx() ctx: MessageContext,
    ): string {
      this.calls.push(`${ctx.scene}:attachments`);
      const results = (['video', 'audio', 'file'] as const).map((kind) => {
        const result = selectAttachments(all, { kind });
        assert.ok(result.status === 'valid');
        return result.attachments;
      });
      const audios = results[1]!;
      return JSON.stringify({
        counts: [all.length, images.length, ...results.map((items) => items.length)],
        wav: audios[0]?.voiceWavUrl,
        asr: audios[0]?.asrReferText,
      });
    }
    @Command('collect') async collect(
      @Arg(0, { choices: ['video', 'audio', 'file'], required: true }) kind: AttachmentKind,
      @Ctx() ctx: MessageContext,
    ): Promise<void> {
      const answer = await ctx.prompt(`send-${kind}`);
      assert.ok(answer.status === 'received');
      const result = selectAttachments(answer.message.attachments, {
        kind,
        minCount: 1,
        maxCount: 1,
      });
      assert.ok(result.status === 'valid');
      this.calls.push(`${ctx.scene}:collect:${kind}`);
      await answer.message.reply(
        `received-${kind}:${result.attachments.length}:${result.attachments[0]?.contentType}`,
      );
    }
    @OnAttachment({ filename: /^report_\d+\.docx$/i, extension: '.docx', kind: 'file' })
    uploaded(
      @Attachments({ maxCount: 1 }) files: readonly Attachment[],
      @UserId() userId: string,
      @Role() role: GroupRole | undefined,
      @Ctx() ctx: MessageContext,
    ): string {
      assert.equal(userId, ctx.userId);
      this.calls.push(`${ctx.scene}:uploaded:${files.length}`);
      return JSON.stringify({ scene: ctx.scene, filename: files[0]?.filename, userId, role });
    }
    @OnButton('press') async pressed(@Ctx() ctx: ButtonContext): Promise<void> {
      this.calls.push(`${ctx.scene}:button:${ctx.data}`);
      await ctx.ack();
      await ctx.send('selected');
    }
  }
  @Module({
    controllers: [Commands],
    providers: [ModuleGate, ContextData],
    guards: [ModuleGate],
    middlewares: [ContextData],
  })
  class Root {}
  const secret = '0123456789abcdef';
  const backends = [await qqServer(), await qqServer()];
  const errors: Error[] = [];
  const apps = await Promise.all(
    backends.map((backend, index) =>
      BotFactory.create(Root, {
        appId: 'fixture-app',
        secret,
        execution: { concurrency: 1 },
        diagnostics: { enabled: diagnostics, traceSampleRate: 1, maxPendingSpans: 4096 },
        api: { baseUrl: backend.url, tokenEndpoint: backend.url + '/app/getAppAccessToken' },
        transport:
          index === 0 ? { type: 'ws', closeTimeoutMs: 50 } : { type: 'webhook', listen: false },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        onError(error) {
          errors.push(error);
        },
      }),
    ),
  );
  const ws = apps[0];
  const webhook = apps[1];
  const wsBackend = backends[0];
  const hookBackend = backends[1];
  assert.ok(ws && webhook && wsBackend && hookBackend);
  const host = await serve(webhook.webhookHandler());
  const key = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(secret.repeat(2)),
    ]),
    format: 'der',
    type: 'pkcs8',
  });
  const events: QQDispatch[] = [
    {
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      d: { id: 'private', author: { user_openid: 'user' }, content: '/echo "hello world"' },
    },
    {
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'group',
        group_openid: 'group',
        author: { member_openid: 'member' },
        content: '<@self> /echo group',
        mentions: [{ id: 'self', is_you: true }],
      },
    },
    {
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      d: { id: 'picture', author: { id: 'user' }, content: '/image' },
    },
    {
      op: 0,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: 'formatted', group_id: 'group', author: { id: 'member' }, content: ' /markdown' },
    },
    {
      op: 0,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'private-button',
        chat_type: 2,
        user_openid: 'user',
        data: { resolved: { button_id: 'press', button_data: 'private' } },
      },
    },
    {
      op: 0,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'group-button',
        chat_type: 1,
        group_openid: 'group',
        group_member_openid: 'member',
        data: { resolved: { button_id: 'press', button_data: 'group' } },
      },
    },
  ];
  for (const [index, role] of ['owner', 'member', undefined, 'admin'].entries()) {
    events.push({
      op: 0,
      t: index === 3 ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE',
      d: {
        id: `role-${index}`,
        group_openid: 'group',
        author: { member_openid: 'member', ...(role === undefined ? {} : { member_role: role }) },
        content: '/manage',
      },
    });
  }
  events.push(
    {
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'prompt-start',
        group_openid: 'group',
        author: { member_openid: 'member' },
        content: '/prompt',
      },
    },
    {
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'prompt-answer',
        group_openid: 'group',
        author: { member_openid: 'member' },
        content: 'plain input',
      },
    },
  );
  events.push({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'module-blocked',
      author: { user_openid: 'blocked' },
      content: '/echo should-not-run',
    },
  });
  // Synthetic mixtures exercise protocol robustness, not QQ client composition capabilities.
  for (const scene of ['private', 'group']) {
    events.push({
      op: 0,
      t: scene === 'private' ? 'C2C_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE',
      d: {
        id: `attachments-${scene}`,
        ...(scene === 'private'
          ? { author: { user_openid: 'user' } }
          : { author: { member_openid: 'member' }, group_openid: 'group' }),
        content: '/attachments',
        attachments: [
          { url: 'https://example.invalid/image.png', content_type: 'image/png' },
          { url: 'https://example.invalid/video.mp4', content_type: 'video/mp4' },
          {
            url: 'https://example.invalid/voice.silk',
            content_type: 'voice',
            voice_wav_url: 'https://example.invalid/voice.wav',
            asr_refer_text: '/echo not-a-command',
          },
          { url: 'https://example.invalid/file', content_type: 'file' },
        ],
        msg_elements: [
          {
            attachments: [{ url: 'https://example.invalid/quoted.png', content_type: 'image/png' }],
          },
        ],
      },
    });
  }
  for (const scene of ['private', 'group']) {
    events.push(
      {
        op: 0,
        t: scene === 'private' ? 'C2C_MESSAGE_CREATE' : 'GROUP_AT_MESSAGE_CREATE',
        d: {
          id: `identity-${scene}`,
          content: '/identity',
          ...(scene === 'private'
            ? { author: { user_openid: 'user', username: '', bot: false } }
            : {
                group_openid: 'group',
                author: {
                  member_openid: 'member',
                  username: '群员',
                  bot: false,
                  member_role: 'admin',
                },
              }),
        },
      },
      {
        op: 0,
        t: 'INTERACTION_CREATE',
        d: {
          id: `identity-button-${scene}`,
          chat_type: scene === 'private' ? 2 : 1,
          ...(scene === 'private'
            ? { user_openid: 'user' }
            : { group_openid: 'group', group_member_openid: 'member' }),
          data: { resolved: { button_id: 'identity' } },
          author: { username: 'not-an-author', member_role: 'owner' },
        },
      },
    );
  }
  for (const [scene, kind, contentType] of [
    ['private', 'video', 'video/mp4'],
    ['group', 'audio', 'voice'],
  ] as const) {
    const identity =
      scene === 'private'
        ? { author: { user_openid: 'user' } }
        : { group_openid: 'group', author: { member_openid: 'member' } };
    const t = scene === 'private' ? 'C2C_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE';
    events.push({
      op: 0,
      t,
      d: { id: `start-${scene}-${kind}`, ...identity, content: `/collect ${kind}` },
    });
    events.push({
      op: 0,
      t,
      d: {
        id: `input-${scene}-${kind}`,
        ...identity,
        content: '',
        attachments: [{ url: 'https://example.invalid/input', content_type: contentType }],
      },
    });
  }
  for (const [index, t] of [
    'C2C_MESSAGE_CREATE',
    'GROUP_MESSAGE_CREATE',
    'GROUP_AT_MESSAGE_CREATE',
  ].entries()) {
    events.push({
      op: 0,
      t,
      d: {
        id: `automatic-${index}`,
        content: '',
        ...(index === 0
          ? { author: { user_openid: 'user' } }
          : { group_openid: 'group', author: { member_openid: 'member', member_role: 'admin' } }),
        attachments: [
          {
            url: 'https://example.invalid/document',
            filename: 'report_20261006.docx',
            content_type: 'file',
          },
        ],
      },
    });
  }
  try {
    await Promise.all(apps.map((app) => app.start()));
    const identify = wsBackend.frames.find(({ frame }) => frame.op === 2)?.frame.d as {
      intents: number;
    };
    assert.ok(identify.intents & (1 << 25), 'WS must subscribe to GROUP_AND_C2C_EVENT by default');
    let sequence = 2;
    const dispatchBoth = async (event: QQDispatch) => {
      wsBackend.sockets[0]?.send(JSON.stringify({ ...event, s: sequence++ }));
      const body = JSON.stringify(event, null, 2);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const response = await fetch(host.url + '/qq', {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-bot-appid': 'fixture-app',
          'x-signature-timestamp': timestamp,
          'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), key).toString('hex'),
        },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { op: 12, d: {} });
    };
    for (const [index, event] of events.entries()) {
      await dispatchBoth(event);
      await until(() => backends.every((backend) => backend.messages.length === index + 1));
    }

    const group = {
      timestamp: 1797268675,
      group_openid: 'group',
      op_member_openid: 'operator',
    };
    const bot = { ...group, bot_openid: 'bot' };
    const scope: QQGroupBotRecvScopeChangeEvent = {
      ...bot,
      previous_recv_msg_setting: 'only_mention',
      recv_msg_setting: 'mention_and_context',
    };
    const proactive: QQGroupBotProactiveMsgChangeEvent = {
      ...bot,
      previous_allow_proactive_msg: true,
      allow_proactive_msg: false,
    };
    // Redacted events from the same second: a permission delta and an admin snapshot.
    const permissions: QQGroupBotPermissionChangeEvent = {
      ...bot,
      changes: [{ permission: 'remove_member', enabled: false }],
    };
    const role: QQGroupMemberRoleChangeEvent = {
      ...group,
      member_openid: 'bot',
      previous_member_role: 'member',
      member_role: 'admin',
      admin_permissions: [
        { permission: 'remove_member', group_authorized: false },
        { permission: 'recall_others_message', group_authorized: true },
        { permission: 'at_all_members', group_authorized: true },
      ],
    };
    await dispatchBoth({ op: 0, t: 'GROUP_BOT_RECV_SCOPE_CHANGE', d: scope });
    await dispatchBoth({ op: 0, t: 'GROUP_BOT_PROACTIVE_MSG_CHANGE', d: proactive });
    await dispatchBoth({
      op: 0,
      t: 'GROUP_BOT_PERMISSION_CHANGE',
      id: 'permissions',
      d: permissions,
    });
    await dispatchBoth({ op: 0, t: 'GROUP_MEMBER_ROLE_CHANGE', id: 'role', d: role });
    for (const app of apps) {
      const observer = app.get(Commands);
      await until(() =>
        [observer.scopes, observer.proactive, observer.permissions, observer.roles].every(
          (items) => items.length > 0,
        ),
      );
      assert.deepEqual(observer.scopes, [scope]);
      assert.deepEqual(observer.proactive, [proactive]);
      assert.deepEqual(observer.permissions, [permissions]);
      assert.deepEqual(observer.roles, [role]);
    }

    assert.deepEqual(ws.get(Commands).calls, webhook.get(Commands).calls);
    assert.deepEqual(wsBackend.messages, hookBackend.messages);
    assert.deepEqual(wsBackend.messagePaths, hookBackend.messagePaths);
    assert.deepEqual(wsBackend.messagePaths, [
      '/v2/users/user/messages',
      '/v2/groups/group/messages',
      '/v2/users/user/messages',
      '/v2/groups/group/messages',
      '/v2/users/user/messages',
      '/v2/groups/group/messages',
      ...Array<string>(6).fill('/v2/groups/group/messages'),
      '/v2/users/blocked/messages',
      '/v2/users/user/messages',
      '/v2/groups/group/messages',
      '/v2/users/user/messages',
      '/v2/users/user/messages',
      '/v2/groups/group/messages',
      '/v2/groups/group/messages',
      '/v2/users/user/messages',
      '/v2/users/user/messages',
      '/v2/groups/group/messages',
      '/v2/groups/group/messages',
      '/v2/users/user/messages',
      '/v2/groups/group/messages',
      '/v2/groups/group/messages',
    ]);
    assert.equal(
      wsBackend.messages[6]?.keyboard?.content.rows[0]?.buttons[0]?.action.permission.type,
      1,
    );
    assert.equal(wsBackend.messages[7]?.content, 'denied');
    assert.equal(wsBackend.messages[8]?.content, 'denied');
    assert.equal(wsBackend.messages[9]?.markdown?.content, 'manager:admin');
    assert.equal(wsBackend.messages[10]?.content, 'prompt-question');
    assert.equal(wsBackend.messages[11]?.msg_id, 'prompt-answer');
    assert.equal(wsBackend.messages[11]?.content, 'prompt-answer:plain input');
    assert.equal(wsBackend.messages[12]?.content, 'module denied');
    for (const index of [13, 14]) {
      const result: unknown = JSON.parse(wsBackend.messages[index]?.content ?? 'null');
      assert.deepEqual(result, {
        counts: [4, 1, 1, 1, 1],
        wav: 'https://example.invalid/voice.wav',
        asr: '/echo not-a-command',
      });
    }
    assert.deepEqual(ws.get(Commands).identities, webhook.get(Commands).identities);
    assert.deepEqual(
      wsBackend.messages
        .slice(15, 19)
        .map((entry) => JSON.parse(entry.content ?? 'null') as unknown),
      [
        { user: { id: 'user', username: '', bot: false }, userId: 'user' },
        { user: { id: 'user' }, userId: 'user' },
        {
          user: { id: 'member', username: '群员', bot: false, memberRole: 'admin' },
          userId: 'member',
          group: { id: 'group' },
          groupId: 'group',
          role: 'admin',
        },
        { user: { id: 'member' }, userId: 'member', group: { id: 'group' }, groupId: 'group' },
      ],
    );
    assert.deepEqual(
      wsBackend.messages.slice(19, 23).map((entry) => entry.content),
      ['send-video', 'received-video:1:video/mp4', 'send-audio', 'received-audio:1:voice'],
    );
    assert.deepEqual(
      [wsBackend.messages[20]?.msg_id, wsBackend.messages[22]?.msg_id],
      ['input-private-video', 'input-group-audio'],
    );
    assert.deepEqual(
      wsBackend.messages.slice(23).map((entry) => JSON.parse(entry.content ?? 'null') as unknown),
      [
        { scene: 'private', filename: 'report_20261006.docx', userId: 'user' },
        { scene: 'group', filename: 'report_20261006.docx', userId: 'member', role: 'admin' },
        { scene: 'group', filename: 'report_20261006.docx', userId: 'member', role: 'admin' },
      ],
    );
    assert.deepEqual(
      wsBackend.messages.slice(23).map((entry) => entry.msg_id),
      ['automatic-0', 'automatic-1', 'automatic-2'],
    );
    assert.equal(
      ws.get(Commands).calls.some((call) => call.includes('should-not-run')),
      false,
    );
    await until(() =>
      apps.every(
        (app) => app.snapshot().prompts.pending === 0 && app.snapshot().queue.active === 0,
      ),
    );
    assert.equal(wsBackend.messages[4]?.msg_id, undefined);
    assert.equal(wsBackend.messages[5]?.event_id, undefined);
    assert.deepEqual(errors, []);
    assert.deepEqual(wsBackend.failures, []);
    assert.deepEqual(hookBackend.failures, []);
    const snapshots = apps.map((app) => app.snapshot());
    assert.deepEqual(snapshots[0]!.capacity, snapshots[1]!.capacity);
    assert.deepEqual(snapshots[0]!.rejections, snapshots[1]!.rejections);
    assert.equal(snapshots[0]!.timing.processing.count, snapshots[1]!.timing.processing.count);
    assert.ok(snapshots.every((snapshot) => snapshot.timing.processing.count > 0));
    if (diagnostics) {
      await Promise.all(apps.map((app) => app.execution.idle()));
      assert.ok(
        ws.diagnostics.snapshot().metrics.some((m) => m.stage === 'ws.parse' && m.count > 0),
      );
      assert.ok(
        webhook.diagnostics
          .snapshot()
          .metrics.some((m) => m.stage === 'webhook.verify' && m.count > 0),
      );
      for (const app of apps) {
        const diagnostic = app.diagnostics.snapshot();
        assert.equal(diagnostic.activeSpans, 0);
        assert.equal(diagnostic.droppedMeasurements, 0);
        assert.ok(diagnostic.metrics.some((m) => m.stage === 'control.run' && m.count > 0));
        assert.ok(app.diagnostics.takeSpans().length > 0);
      }
    }
  } finally {
    await Promise.all(apps.map((app) => app.close()));
    await host.close();
    await Promise.all(backends.map((backend) => backend.close()));
  }
}

await test('messages, buttons, prompts, attachments and group bot settings match across real WS and Webhook HTTP with diagnostics', () =>
  parity(true));
