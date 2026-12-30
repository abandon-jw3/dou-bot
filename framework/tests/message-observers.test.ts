import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Command,
  Controller,
  Ctx,
  GroupOnly,
  Module,
  On,
  OnAttachment,
  OnMessage,
  getEventInfo,
  type GroupMessageObservation,
  type MessageContext,
  type MessageObservation,
  type QQEventContext,
  type QQEventInfo,
} from '../src/index.js';
import {
  attachmentPayload,
  buttonClickEvent,
  messageEvent,
  openTestApp,
  until,
} from './helpers.js';

await test('normalized observation is read-only, ordered after raw hooks and shared across matched routes', async (t) => {
  const order: string[] = [];
  const shared: MessageObservation[] = [];
  @Controller()
  class Watch {
    @On('GROUP_MESSAGE_CREATE')
    raw(@Ctx() ctx: QQEventContext<{ content: string; author: { member_role: string } }>) {
      order.push('raw');
      ctx.raw.d.content = 'changed';
      ctx.raw.d.author.member_role = 'owner';
    }
    @On('*')
    all() {
      order.push('*');
    }
    @OnMessage({ scene: 'group' })
    plain(@Ctx() ctx: GroupMessageObservation) {
      order.push('plain:' + ctx.content);
      shared.push(ctx);
    }
    @OnMessage({ scene: 'group', includeCommands: true, includeAttachments: true })
    any(@Ctx() ctx: GroupMessageObservation) {
      order.push('seen:' + ctx.routeKind);
      shared.push(ctx);
    }
    @OnMessage({ scene: 'private' })
    direct() {
      order.push('direct');
    }
    @Command('ping')
    command(@Ctx() ctx: MessageContext) {
      order.push('command:' + ctx.content);
      assert.equal(ctx.user, shared.at(-1)!.user);
      assert.equal(ctx.target, shared.at(-1)!.target);
      assert.equal(ctx.event, shared.at(-1)!.event);
      return 'pong';
    }
    @OnAttachment()
    first() {
      order.push('first');
    }
    @OnAttachment()
    second() {
      order.push('second');
    }
  }
  @Module({ controllers: [Watch] })
  class Root {}
  const h = await openTestApp(t, Root);
  const group = { scene: 'group' as const, role: 'member' as const };
  await h.dispatch(
    messageEvent('<@self>hello<faceType=1,faceId="8",ext="">', {
      ...group,
      extra: { mentions: [{ id: 'self', is_you: true }], timestamp: 1720000000 },
    }),
  );
  assert.deepEqual(order, ['raw', '*', 'seen:plain', 'plain:hello']);
  const ctx = shared[0]!;
  assert.equal(ctx, shared[1]);
  assert.ok(Object.isFrozen(ctx) && Object.isFrozen(ctx.event) && Object.isFrozen(ctx.user));
  assert.equal(ctx.event.timestamp, 1720000000000);
  assert.equal(ctx.event.memberRole, 'member');
  assert.equal(ctx.mentionedBot, true);
  assert.equal(ctx.faces.length, 1);
  for (const key of ['client', 'reply', 'prompt', 'state', 'raw', 'send'])
    assert.equal(key in ctx, false);
  order.length = 0;
  const attachment = attachmentPayload('a.png', 'image/png');
  await h.dispatch(messageEvent('/ping', { ...group, attachments: [attachment] }));
  assert.deepEqual(order, ['raw', '*', 'seen:command', 'command:/ping']);
  assert.equal(h.messages[0]?.payload.content, 'pong');
  assert.equal('raw' in shared.at(-1)!.attachments[0]!, false);
  order.length = 0;
  await h.dispatch(messageEvent('', { ...group, attachments: [attachment] }));
  assert.deepEqual(order, ['raw', '*', 'seen:attachment', 'first', 'second']);
  order.length = 0;
  await h.dispatch(messageEvent('reply'));
  await h.dispatch(messageEvent('ignored', { ...group, author: { bot: true } }));
  await h.dispatch(buttonClickEvent());
  assert.deepEqual(order, ['*', 'direct', 'raw', '*', '*']);
  assert.deepEqual(h.errors, []);
});

await test('prompt owner exclusively consumes the answer, other users and deduplicated group messages remain independent', async (t) => {
  const seen: string[] = [];
  @Controller()
  class Chat {
    @Command('ask')
    async ask(@Ctx() ctx: MessageContext) {
      const result = await ctx.prompt('下一条');
      if (result.status === 'received') await result.message.reply(result.message.content);
    }
    @OnMessage({ scene: 'group', includeCommands: true })
    inspect(@Ctx() ctx: GroupMessageObservation) {
      seen.push(ctx.userId + '/' + ctx.content);
    }
  }
  @Module({ controllers: [Chat] })
  class Root {}
  const h = await openTestApp(t, Root);
  const group = { scene: 'group' as const };
  const prompt = h.dispatch(messageEvent('/ask', group));
  await until(() => h.messages.length === 1);
  await h.dispatch(messageEvent('答案', { ...group, user: 'other', id: 'same' }));
  await h.dispatch(messageEvent('答案', { ...group, user: 'other', id: 'same', at: true }));
  await h.dispatch(messageEvent('只交给追问', group));
  await prompt;
  assert.deepEqual(seen, ['user//ask', 'other/答案']);
  assert.equal(h.messages.at(-1)?.payload.content, '只交给追问');
  assert.deepEqual(h.errors, []);
});

await test('observer failures are isolated and do not stop the command or generate a reply', async (t) => {
  @Controller()
  class Broken {
    @OnMessage({ includeCommands: true }) bad() {
      return 'no';
    }
    @OnMessage({ includeCommands: true }) failure() {
      throw Error('observer');
    }
    @Command('ok') ok() {
      return 'success';
    }
  }
  @Module({ controllers: [Broken] })
  class Root {}
  const h = await openTestApp(t, Root);
  await h.dispatch(messageEvent('/ok'));
  assert.deepEqual(
    h.messages.map((m) => m.payload.content),
    ['success'],
  );
  assert.deepEqual(
    h.errors.map((e) => e.context.phase),
    ['observer', 'observer'],
  );
  assert.throws(() => OnMessage({ scene: 'any' as 'group' }));
  assert.throws(() => OnMessage({ includeCommands: 'true' as never }));
  @Controller()
  class Invalid {
    @GroupOnly()
    @OnMessage()
    bad() {}
  }
  @Module({ controllers: [Invalid] })
  class InvalidModule {}
  await assert.rejects(openTestApp(t, InvalidModule), { code: 'CONFIG' });
});

await test('event snapshots separate operator, member and original time and reject conflicting membership changes', async (t) => {
  const events: QQEventInfo[] = [];
  @Controller()
  class Raw {
    @On('*') observe(@Ctx() ctx: QQEventContext) {
      assert.ok(ctx.event);
      assert.equal(getEventInfo(ctx), ctx.event);
      events.push(ctx.event);
    }
  }
  @Module({ controllers: [Raw] })
  class Root {}
  const h = await openTestApp(t, Root);
  const d = {
    group_openid: 'g',
    member_openid: 'u',
    op_member_openid: 'other',
    timestamp: '1700000000',
  };
  const send = async (t: string, input: unknown) => h.dispatch({ op: 0, t, d: input });
  await send('GROUP_MEMBER_ADD', d);
  await send('GROUP_MEMBER_REMOVE', {
    group_id: 'g',
    group_member_openid: 'u',
    timestamp: 1700000000000,
  });
  await send('GROUP_MEMBER_REMOVE', { ...d, group_id: 'x' });
  await send('GROUP_MEMBER_REMOVE', { ...d, group_member_openid: 'other' });
  await send('GROUP_MEMBER_REMOVE', { ...d, member_openid: undefined });
  await h.dispatch(
    buttonClickEvent({ buttonId: 'btn', buttonData: '123', user: 'caller', group: 'test' }),
  );
  assert.equal(events[0]?.operatorId, 'other');
  assert.deepEqual(events[0]?.memberChange, {
    kind: 'join',
    groupId: 'g',
    userId: 'u',
    at: 1700000000000,
  });
  assert.deepEqual(events[1]?.memberChange, {
    kind: 'leave',
    groupId: 'g',
    userId: 'u',
    at: 1700000000000,
  });
  assert.ok(events[2]?.ambiguous && events[3]?.ambiguous);
  assert.ok(events.slice(2, 5).every((evt) => !evt.memberChange));
  assert.equal(events[5]?.buttonId, 'btn');
  assert.equal(events[5]?.userId, 'caller');
  assert.equal(events[5]?.buttonData, '123');
  const withTime = (timestamp: unknown) =>
    getEventInfo({ raw: { op: 0, t: 'CUSTOM', d: { timestamp } }, receivedAt: 1700000000123 });
  assert.equal(withTime('2023-11-14T22:13:20Z').effectiveAt, 1700000000000);
  assert.equal(withTime(1900000000).effectiveAt, 1700000000123);
  assert.equal(withTime('bad').timestamp, undefined);
  assert.deepEqual(h.errors, []);
});

await test('ordinary observations and raw logging cannot exhaust command reply capacity', async (t) => {
  const seen: string[] = [];
  @Controller()
  class Chat {
    @On('*') log() {}
    @OnMessage({ scene: 'group' }) listen(@Ctx() message: GroupMessageObservation) {
      seen.push(message.content);
    }
    @Command('ping') ping() {
      return 'pong';
    }
  }
  @Module({ controllers: [Chat] })
  class Root {}
  const h = await openTestApp(t, Root, {
    execution: { concurrency: 1, queueCapacity: 1, replyScopeMaxEntries: 2 },
  });
  for (const word of ['a', 'b', 'c', '/ping'])
    await h.dispatch(messageEvent(word, { scene: 'group' }));
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal(h.messages.at(-1)?.payload.content, 'pong');
  assert.deepEqual(h.errors, []);
});
