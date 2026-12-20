import assert from 'node:assert/strict';
import test from 'node:test';
import { Command, Controller, Ctx, GroupOnly, Module, QQApiError } from '../src/index.js';
import type { GroupMessageContext } from '../src/index.js';
import { createMultiTestApplication, createTestApplication } from '../src/testing/index.js';

@Controller()
class GroupDetails {
  @Command('群资料')
  @GroupOnly()
  async show(@Ctx() ctx: GroupMessageContext) {
    const info = await ctx.client.getGroupInfo(ctx.groupId);
    return info.groupName + ' · ' + info.memberCount;
  }
}

@Module({ controllers: [GroupDetails] })
class Root {}

await test('group info is paced at HTTP egress after a queue backlog', async (t) => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const starts: number[] = [];
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }],
    outbound: { concurrency: 1, queueCapacity: 64 },
    respond({ url }) {
      if (!url.pathname.endsWith('/info')) return;
      const id = url.pathname.split('/')[3];
      const reply = Response.json({ group_openid: id, group_name: 'test', group_member_num: 1 });
      if (id === 'hold') {
        entered.resolve();
        return gate.promise.then(() => reply);
      }
      starts.push(performance.now());
      return reply;
    },
  });
  t.after(() => {
    gate.resolve();
    return h.app.close();
  });
  await h.app.start();
  const client = h.app.bots.get('a').client;
  const hold = client.getGroupInfo('hold');
  await entered.promise;
  const batch = Promise.all(Array.from({ length: 31 }, (_, i) => client.getGroupInfo('g' + i)));
  gate.resolve();
  await Promise.all([hold, batch]);
  assert.equal(starts.length, 31);
  assert.ok(starts[30]! - starts[0]! >= 1000);
});

await test('group info uses the current bot and encoded group address, including inside commands', async (t) => {
  const calls: string[] = [];
  const fields = {
    group_name: '测试群',
    group_member_num: 10,
    group_finger_memo: '周三开团',
    group_class_text: '游戏',
    group_tags: ['休闲', '副本'],
    union_group_openid: 'same-group',
    owner_openid: 'owner-a',
    owner_union_openid: 'same-owner',
  };
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }, { appId: 'b' }],
    respond({ url, method, headers, body }) {
      if (!url.pathname.endsWith('/info')) return;
      assert.equal(method, 'GET');
      assert.equal(body, undefined);
      assert.equal(url.search, '');
      const app = headers.get('X-Union-Appid');
      calls.push(app + ' ' + url.pathname);
      if (app === 'b') return Response.json({ code: 11253, message: 'not authorized' });
      return Response.json({
        ...fields,
        group_openid: decodeURIComponent(url.pathname.split('/')[3]!),
      });
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const a = h.app.bots.get('a').client;
  const b = h.app.bots.get('b').client;
  const group = 'address/a?x';
  const info = await a.getGroupInfo(group, { timeoutMs: 2000 });
  assert.deepEqual(info, {
    groupOpenId: group,
    groupName: '测试群',
    memberCount: 10,
    description: '周三开团',
    category: '游戏',
    tags: ['休闲', '副本'],
    unionGroupOpenId: 'same-group',
    ownerOpenId: 'owner-a',
    ownerUnionOpenId: 'same-owner',
  });
  assert.ok(Object.isFrozen(info) && Object.isFrozen(info.tags));
  // eslint-disable-next-line @typescript-eslint/unbound-method -- verify detachable account facades
  const rawQuery = a.api.getGroupInfo;
  const raw = await rawQuery(group);
  assert.deepEqual(raw, { group_openid: group, ...fields });
  assert.ok(Object.isFrozen(raw) && Object.isFrozen(raw.group_tags));
  await assert.rejects(
    b.getGroupInfo('address-b'),
    (e: unknown) => e instanceof QQApiError && e.httpStatus === 200 && e.qqCode === 11253,
  );
  await h.dispatch('a', {
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm1',
      group_openid: 'in-chat',
      author: { member_openid: 'member' },
      content: '/群资料',
    },
  });
  assert.equal(h.messages.at(-1)?.payload.content, '测试群 · 10');
  assert.deepEqual(calls, [
    'a /v2/groups/address%2Fa%3Fx/info',
    'a /v2/groups/address%2Fa%3Fx/info',
    'b /v2/groups/address-b/info',
    'a /v2/groups/in-chat/info',
  ]);
});

await test('group info rejects invalid responses and never fills in absent identifiers', async (t) => {
  let calls = 0;
  let body: unknown = {
    group_openid: 'g',
    group_name: '群名称',
    group_member_num: 0,
    group_finger_memo: '',
    group_tags: null,
    owner_openid: '',
    union_group_openid: null,
  };
  const h = await createTestApplication(Root, {
    api: { baseUrl: 'https://api.bot.qq.com' },
    respond(req) {
      if (!req.url.pathname.endsWith('/info')) return;
      assert.equal(req.url.origin, 'https://api.bot.qq.com');
      calls++;
      return Response.json(body);
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const client = h.app.client;
  await assert.rejects(client.getGroupInfo('..'), { code: 'HANDLER_CONTRACT' });
  await assert.rejects(client.api.getGroupInfo('..'), { code: 'CONFIG' });
  await assert.rejects(client.getGroupInfo('g', { signal: AbortSignal.abort() }));
  assert.equal(calls, 0);
  assert.deepEqual(await client.getGroupInfo('g'), {
    groupOpenId: 'g',
    groupName: '群名称',
    memberCount: 0,
    description: '',
  });
  for (const invalid of [
    { group_openid: 'other' },
    { group_name: '  ' },
    { group_member_num: undefined },
    { group_member_num: -1 },
    { group_member_num: 1.5 },
    { group_member_num: '10' },
    { group_tags: ['valid', null] },
    { owner_union_openid: 42 },
    { union_group_openid: ' invalid' },
  ]) {
    body = { group_openid: 'g', group_name: '群名称', group_member_num: 1, ...invalid };
    await assert.rejects(client.getGroupInfo('g'), { code: 'PROTOCOL' });
  }
});
