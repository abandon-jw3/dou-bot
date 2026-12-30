import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  Controller,
  Module,
  OnButton,
  Command,
  User,
  Group,
  Ctx,
  GroupMembers,
  IdentityService,
  GroupRoutes,
  Injectable,
  SqliteDatabase,
} from '../src/index.js';
import type {
  ButtonContext,
  MessageContext,
  UserInfo,
  GroupInfo,
  QQDispatch,
  MiddlewareContext,
} from '../src/index.js';
import { createMultiTestApplication, createTestApplication } from '../src/testing/index.js';
import { IdentityStore } from '../src/database/identity-store.js';

let seq = 0;
const seen: { user: UserInfo; group: GroupInfo | undefined }[] = [];
let prepared: MiddlewareContext;
@Injectable()
class Prepare {
  prepare(ctx: MiddlewareContext) {
    prepared = ctx;
  }
}
@Controller()
class Probe {
  @OnButton('inspect')
  inspect(
    @User() user: UserInfo,
    @Group() group: GroupInfo | undefined,
    @Ctx() ctx: ButtonContext,
  ) {
    assert.equal(ctx.user, user);
    assert.equal(ctx.group, group);
    assert.ok(Object.isFrozen(user));
    assert.ok(Object.isFrozen(group));
    seen.push({ user, group });
  }
  @Command('inspect')
  message(@Ctx() ctx: MessageContext) {
    seen.push({ user: ctx.user, group: ctx.group });
  }
}
@Module({ controllers: [Probe], providers: [Prepare] })
class Root {}
const target = { appId: 'a', scene: 'group' as const, groupId: 'g' };
const start = Date.now() - 100000;
function raw(t: string, d: Record<string, unknown>): QQDispatch {
  return { op: 0, t, d: { id: String(++seq), ...d } };
}
function chat(g = 'g', card = 'A', name = 'QQ', t = start, union = 'U', content = 'hi') {
  return raw('GROUP_MESSAGE_CREATE', {
    group_openid: g,
    union_group_openid: 'G' + g,
    content,
    timestamp: new Date(t).toISOString(),
    author: {
      member_openid: 'u',
      member_nickname: card,
      username: name,
      union_openid: union,
      member_role: 'owner',
    },
  });
}
function click(group = 'g') {
  return raw('INTERACTION_CREATE', {
    chat_type: 1,
    group_openid: group,
    group_member_openid: 'u',
    data: {
      resolved: {
        button_id: 'inspect',
        button_data: '{"union_openid":"forged","member_role":"owner"}',
        user_id: 'other',
      },
    },
  });
}
const identity = { enabled: true, domain: 'shared' };

await test('placeholder and contradictory QQ fields never establish a shared identity', async (t) => {
  const h = await createMultiTestApplication(Root, {
    identity,
    bots: [{ appId: 'a' }, { appId: 'b' }],
  });
  t.after(() => h.app.close());
  await h.app.start();
  const ids = h.app.get(IdentityService);
  const zero = '0'.repeat(32);
  for (const appId of ['a', 'b']) {
    const group = appId.repeat(32);
    const user = (appId === 'a' ? 'C' : 'D').repeat(32);
    for (const [u, g] of [
      [zero, zero],
      [user.toLowerCase(), group],
      ['bad', 'bad'],
    ]) {
      await h.dispatch(
        appId,
        raw('GROUP_MESSAGE_CREATE', {
          group_openid: group,
          union_group_openid: g,
          content: 'hello',
          author: { member_openid: user, union_openid: u },
        }),
      );
      await h.flush();
      assert.equal(await ids.getUser(appId, 'group', user), undefined);
      assert.equal(await ids.getGroup(appId, group), undefined);
    }
    const conflicting = raw('GROUP_MESSAGE_CREATE', {
      group_openid: group,
      content: 'hello',
      union_openid: '2'.repeat(32),
      author: { member_openid: user, union_openid: '1'.repeat(32), username: 'wrong' },
    });
    const original = JSON.stringify(conflicting);
    await h.dispatch(appId, conflicting);
    await h.flush();
    assert.equal(JSON.stringify(conflicting), original);
    assert.equal(await ids.getUser(appId, 'group', user), undefined);
    await h.dispatch(
      appId,
      raw('GROUP_MESSAGE_CREATE', {
        group_openid: group,
        union_group_openid: '3'.repeat(32),
        content: 'hello',
        author: { member_openid: user, union_openid: '4'.repeat(32) },
      }),
    );
    await h.flush();
    assert.equal((await ids.getUser(appId, 'group', user))?.unionOpenId, '4'.repeat(32));
    assert.equal((await ids.getUser(appId, 'group', user))?.username, undefined);
    assert.equal((await ids.getGroup(appId, group))?.unionOpenId, '3'.repeat(32));
  }
});

await test('first Union ID arriving late keeps the newer local nickname and card', async (t) => {
  const { h, send } = await fixture(t);
  await send(chat('g', 'current card', 'new', start + 2000, ''));
  await send(chat('g', 'old card', 'old', start + 1000));
  await send(click());
  assert.equal(seen.at(-1)?.user.username, 'new');
  assert.equal(seen.at(-1)?.user.memberNickname, 'current card');
  assert.equal((await h.app.get(IdentityService).getUser('a', 'group', 'u'))?.unionOpenId, 'U');
});

await test('verified peer departure clears cards and the first returning chat bypasses throttling', async (t) => {
  const h = await createMultiTestApplication(Root, {
    identity,
    bots: [{ appId: 'a' }, { appId: 'b' }, { appId: 'c', identityDomain: 'other' }],
  });
  t.after(() => h.app.close());
  await h.app.start();
  const members = h.app.get(GroupMembers);
  const member = (appId: string, g = 'g') =>
    members.get({ scene: 'group', appId, groupId: g + appId }, 'u' + appId);
  const emit = async (appId: string, ms: number, group = 'g', remove = false) => {
    await h.dispatch(
      appId,
      raw(remove ? 'GROUP_MEMBER_REMOVE' : 'GROUP_MESSAGE_CREATE', {
        group_openid: group + appId,
        timestamp: start + ms,
        ...(remove
          ? { member_openid: 'u' + appId }
          : {
              union_group_openid: 'shared-' + group,
              content: 'hello',
              author: { member_openid: 'u' + appId, union_openid: 'same', member_nickname: 'card' },
            }),
      }),
    );
    await h.flush();
  };
  for (const a of ['a', 'b', 'c']) await emit(a, 1000);
  await emit('b', 1100, 'another');
  await emit('a', 2000, 'g', true);
  assert.equal(await member('a'), undefined);
  assert.equal(await member('b'), undefined);
  assert.ok(await member('c'));
  assert.ok(await member('b', 'another'));
  await emit('b', 2000);
  assert.equal(await member('b'), undefined);
  await emit('b', 3000);
  assert.equal((await member('b'))?.lastActiveAt, start + 3000);
  await emit('b', 6000);
  assert.equal((await member('b'))?.lastActiveAt, start + 3000);
  await emit('a', 5000, 'g', true);
  assert.equal((await member('b'))?.lastActiveAt, start + 6000);
  await Promise.all([emit('a', 7000, 'g', true), emit('b', 7000, 'g', true)]);
  assert.equal(await member('a'), undefined);
  assert.equal(await member('b'), undefined);
  await emit('b', 8000);
  assert.equal((await member('b'))?.lastActiveAt, start + 8000);
  assert.deepEqual(h.errors, []);
});

await test('unhandled chat, cross-account domains, private addresses and immutable callback snapshots', async (t) => {
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }, { appId: 'b' }, { appId: 'c', identityDomain: 'other' }],
    identity,
    middlewares: [Prepare],
  });
  t.after(() => h.app.close());
  await h.app.start();
  const ids = h.app.get(IdentityService);
  await Promise.all(['a', 'b', 'c'].map((app) => h.dispatch(app, chat())));
  await h.dispatch(
    'b',
    raw('C2C_MESSAGE_CREATE', {
      author: { user_openid: 'private-u', union_openid: 'U' },
      content: 'hi',
    }),
  );
  await h.flush();
  const a = await ids.getUser('a', 'group', 'u');
  assert.ok(a?.identityId);
  assert.equal(a.memberNickname, undefined);
  assert.equal((await ids.getUser('b', 'private', 'private-u'))?.identityId, a.identityId);
  assert.notEqual((await ids.getUser('c', 'group', 'u'))?.identityId, a.identityId);
  assert.equal((await ids.getUserAddresses(a.identityId)).length, 3);
  const g = await ids.getGroup('a', 'g');
  assert.ok(g?.identityId);
  assert.equal((await ids.getGroupAddresses(g.identityId)).length, 2);
  await h.dispatch('a', click());
  assert.deepEqual(h.errors, []);
  assert.equal(seen.at(-1)?.user, prepared.user);
  assert.equal(seen.at(-1)?.group, prepared.group);
  assert.equal(prepared.user.id, 'u');
  assert.equal(prepared.user.memberRole, undefined);
  assert.equal(prepared.user.identityId, a.identityId);
  assert.equal(prepared.user.displayName, 'A');
  assert.equal(prepared.user.unionOpenId, 'U');
  assert.equal(prepared.group?.identityId, g.identityId);
});
await test('group cards, QQ rename, clearing, conflict rollback, departure and rejoin', async (t) => {
  const h = await createMultiTestApplication(Root, { bots: [{ appId: 'a' }], identity });
  t.after(() => h.app.close());
  await h.app.start();
  const send = async (e: QQDispatch) => {
    await h.dispatch('a', e);
    await h.flush();
  };
  const members = h.app.get(GroupMembers);
  const db = h.app.get(SqliteDatabase).raw;
  await send(chat());
  const changes = () => db.prepare('SELECT total_changes() AS n').get()?.n;
  const initial = changes();
  await send(chat());
  await send(click());
  assert.equal(changes(), initial);
  await send(chat('b', 'B', 'new', start + 1000));
  await send(click());
  assert.equal(seen.at(-1)?.user.displayName, 'A');
  assert.equal(seen.at(-1)?.user.username, 'new');
  assert.equal((await members.get(target, 'u'))?.username, 'new');
  assert.equal((await members.list(target))[0]?.memberNickname, 'A');
  await send(chat('g', '', 'new', start + 2000));
  await send(click());
  assert.equal(seen.at(-1)?.user.displayName, 'new');
  await send(click('b'));
  assert.equal(seen.at(-1)?.user.displayName, 'B');
  await send(chat('g', 'fake', 'fake', start + 3000, 'X', '/inspect'));
  assert.equal(seen.at(-1)?.user.unionOpenId, 'U');
  assert.equal(seen.at(-1)?.user.displayName, 'new');
  assert.equal(h.app.snapshot().identity?.conflicts, 1);
  await send(
    raw('GROUP_MEMBER_REMOVE', {
      group_openid: 'b',
      member_openid: 'u',
      timestamp: (start + 4000) / 1000,
    }),
  );
  await send(chat('b', 'old', 'new', start + 4000));
  assert.equal(await members.count({ ...target, groupId: 'b' }), 0);
  await send(
    raw('GROUP_MEMBER_ADD', { group_openid: 'b', member_openid: 'u', timestamp: start + 5000 }),
  );
  await send(click('b'));
  assert.equal(seen.at(-1)?.user.displayName, 'new');
  assert.equal(seen.at(-1)?.user.memberNickname, undefined);
  assert.deepEqual(h.errors, []);
});
await test('membership alone never learns routes. Removal wins ties and older robot events cannot undo rejoin', async (t) => {
  const h = await createMultiTestApplication(Root, { identity, bots: [{ appId: 'a' }] });
  t.after(() => h.app.close());
  await h.app.start();
  const routes = h.app.get(GroupRoutes);
  const ids = h.app.get(IdentityService);
  const send = async (e: QQDispatch) => {
    await h.dispatch('a', e);
    await h.flush();
  };
  await send(
    raw('GROUP_MEMBER_ADD', {
      group_openid: 'g',
      union_group_openid: 'Gg',
      member_openid: 'u',
      op_member_openid: 'other',
    }),
  );
  const id = (await ids.getGroup('a', 'g'))?.identityId;
  assert.ok(id);
  assert.equal(await ids.getUser('a', 'group', 'u'), undefined);
  assert.deepEqual(await routes.list('g'), []);
  await send(chat());
  assert.deepEqual(await routes.list('g'), [target]);
  const state = (t: string, timestamp: number) => send(raw(t, { group_openid: 'g', timestamp }));
  await state('GROUP_DEL_ROBOT', start + 1000);
  await send(chat('g', 'late'));
  assert.deepEqual(await routes.list('g'), []);
  assert.deepEqual(await ids.getGroupAddresses(id), []);
  assert.deepEqual(await ids.getGroupAddressesByIds([id]), []);
  await state('GROUP_ADD_ROBOT', start + 2000);
  await state('GROUP_DEL_ROBOT', start + 1000);
  assert.deepEqual(await routes.resolve('g'), target);
  assert.equal((await ids.getGroup('a', 'g'))?.identityId, id);
  assert.deepEqual(h.errors, []);
});
await test('single account supports identity without member storage and requires reliable Union IDs', async (t) => {
  const h = await createTestApplication(Root, {
    identity,
    identityDomain: 'single',
    groupMembers: { enabled: false },
  });
  t.after(() => h.app.close());
  await h.app.start();
  await h.dispatch(chat('g', 'A', 'QQ', start, '', '/inspect'));
  assert.equal(seen.at(-1)?.user.identityId, undefined);
  await h.dispatch(chat());
  await h.flush();
  await h.dispatch(click());
  assert.equal(seen.at(-1)?.user.displayName, 'QQ');
  assert.ok(seen.at(-1)?.user.identityId);
  assert.equal(seen.at(-1)?.user.memberNickname, undefined);
  assert.deepEqual(h.errors, []);
});
await test('cold reads share one deadline, do not restore stale cards and retain timely answers', async (t) => {
  const h = await createMultiTestApplication(Root, { identity, bots: [{ appId: 'a' }] });
  t.after(() => h.app.close());
  await h.app.start();
  const slow = async () => {
    await sleep(3700);
    return undefined;
  };
  const u = t.mock.method(IdentityStore.prototype, 'user', slow);
  const g = t.mock.method(IdentityStore.prototype, 'group', slow);
  const m = t.mock.method(h.app.get(GroupMembers), 'get', slow);
  const now = performance.now();
  await h.dispatch('a', click());
  const elapsed = performance.now() - now;
  assert.ok(elapsed >= 250 && elapsed < 1600, String(elapsed));
  assert.deepEqual(
    [u, g, m].map((mock) => mock.mock.callCount()),
    [1, 1, 1],
  );
  assert.equal(seen.at(-1)?.user.id, 'u');
  assert.equal(seen.at(-1)?.user.displayName, undefined);
  assert.equal(h.app.snapshot().identity?.timeouts, 1);
  g.mock.mockImplementation(() =>
    Promise.resolve({
      identity_id: 22,
      active: true,
      union_group_openid: 'G',
      state_changed_at: null,
    }),
  );
  await h.dispatch('a', click('b'));
  assert.equal(seen.at(-1)?.group?.identityId, 22);
  u.mock.restore();
  g.mock.restore();
  m.mock.restore();
  await h.dispatch('a', chat());
  await h.flush();
  assert.deepEqual(h.errors, []);
});

await test('first uncommitted group and member observations cannot outrun removals without Union IDs', async (t) => {
  const h = await createMultiTestApplication(Root, { identity, bots: [{ appId: 'a' }] });
  t.after(() => h.app.close());
  await h.app.start();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forward the intercepted receiver via apply
  const original = IdentityStore.prototype.save;
  t.mock.method(
    IdentityStore.prototype,
    'save',
    async function (this: IdentityStore, ...args: Parameters<typeof original>) {
      entered.resolve();
      await release.promise;
      await original.apply(this, args);
    },
    { times: 1 },
  );
  h.enqueue('a', chat());
  try {
    await entered.promise;
    h.enqueue(
      'a',
      raw('GROUP_MEMBER_REMOVE', {
        group_openid: 'g',
        member_openid: 'u',
        timestamp: start + 2000,
      }),
    );
    h.enqueue('a', raw('GROUP_DEL_ROBOT', { group_openid: 'g', timestamp: start + 2000 }));
    await sleep(1);
  } finally {
    release.resolve();
  }
  await h.flush();
  await h.dispatch('a', click());
  assert.equal(seen.at(-1)?.user.memberNickname, undefined);
  assert.equal(seen.at(-1)?.group?.identityId, undefined);
  assert.equal(await h.app.get(GroupMembers).get(target, 'u'), undefined);
  assert.deepEqual(await h.app.get(GroupRoutes).list('g'), []);
  assert.deepEqual(h.errors, []);
});

await test('account-default domains differ from explicit names, malformed settings fail, database failures degrade', async (t) => {
  for (const bad of [
    { domain: ' ' },
    { maxCacheEntries: 0 },
    { lookupTimeoutMs: -1 },
    { refreshIntervalMs: -1 },
  ])
    await assert.rejects(createTestApplication(Root, { identity: bad }), { code: 'CONFIG' });
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }, { appId: 'b', identityDomain: 'a' }],
    identity: { enabled: true },
  });
  t.after(() => h.app.close());
  await h.app.start();
  for (const a of ['a', 'b']) await h.dispatch(a, chat());
  await h.flush();
  const service = h.app.get(IdentityService);
  assert.notEqual(
    (await service.getUser('a', 'group', 'u'))?.identityId,
    (await service.getUser('b', 'group', 'u'))?.identityId,
  );
  t.mock.method(IdentityStore.prototype, 'group', () => Promise.reject(new Error('offline')));
  await h.dispatch('a', click('unseen'));
  assert.equal(seen.at(-1)?.user.username, 'QQ');
  assert.equal(seen.at(-1)?.group?.identityId, undefined);
  assert.equal(h.app.snapshot().identity?.degraded, 1);
  assert.deepEqual(h.errors, []);
});

async function fixture(t: import('node:test').TestContext) {
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }],
    identity: { ...identity, lookupTimeoutMs: 50 },
  });
  await h.app.start();
  t.after(async () => {
    await h.app.close();
    assert.deepEqual(h.errors, []);
  });
  return {
    h,
    members: h.app.get(GroupMembers),
    db: h.app.get(SqliteDatabase).raw,
    send: async (e: QQDispatch) => {
      await h.dispatch('a', e);
      await h.flush();
    },
  };
}

await test('join confirms identity without speech, and card-only updates touch one member row', async (t) => {
  const { h, db, members, send } = await fixture(t);
  await send(
    raw('GROUP_MEMBER_ADD', {
      group_openid: 'g',
      member_openid: 'u',
      union_openid: 'U',
      union_group_openid: 'Gg',
      timestamp: start,
    }),
  );
  assert.ok((await h.app.get(IdentityService).getUser('a', 'group', 'u'))?.identityId);
  assert.equal(await members.count(target), 0);
  assert.equal(await members.get(target, 'u'), undefined);
  assert.deepEqual(await members.list(target), []);
  await send(chat('g', 'A', 'QQ', start + 1000));
  const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()?.n);
  const initial = changes();
  await send(chat('g', 'B', 'QQ', start + 2000));
  assert.equal(changes() - initial, 1);
  assert.equal((await members.get(target, 'u'))?.displayName, 'B');
  assert.equal((await members.list(target))[0]?.displayName, 'B');
  await send(
    raw('GROUP_MEMBER_REMOVE', { group_openid: 'g', member_openid: 'u', timestamp: start + 3000 }),
  );
  await send(
    raw('GROUP_MEMBER_ADD', { group_openid: 'g', member_openid: 'u', timestamp: start + 4000 }),
  );
  assert.equal(await members.count(target), 0);
});
await test('unchanged observations advance ordering independently of database refresh and missing fields', async (t) => {
  const { members, send } = await fixture(t);
  await send(chat());
  await send(chat('g', 'A', 'QQ', start + 30000));
  await send(chat('g', 'late', 'late', start + 10000));
  await send(
    raw('GROUP_MEMBER_REMOVE', { group_openid: 'g', member_openid: 'u', timestamp: start + 20000 }),
  );
  await send(click());
  assert.equal(seen.at(-1)?.user.displayName, 'A');
  assert.equal(seen.at(-1)?.user.username, 'QQ');
  assert.equal(await members.count(target), 1);
  await send(
    raw('GROUP_MESSAGE_CREATE', {
      group_openid: 'g',
      timestamp: start + 50000,
      author: { member_openid: 'u', username: 'New' },
      content: 'hi',
    }),
  );
  await send(chat('g', 'new card', 'stale', start + 40000));
  await send(click());
  assert.equal(seen.at(-1)?.user.displayName, 'new card');
  assert.equal(seen.at(-1)?.user.username, 'New');
});
await test('commits publish the returned rows without a second asynchronous member lookup', async (t) => {
  const { members, send } = await fixture(t);
  const user = t.mock.method(IdentityStore.prototype, 'user', () =>
    Promise.reject(new Error('read outage')),
  );
  const get = t.mock.method(members, 'get');
  await send(chat());
  await send(
    raw('GROUP_MEMBER_REMOVE', { group_openid: 'g', member_openid: 'u', timestamp: start + 2000 }),
  );
  await send(click());
  assert.equal(seen.at(-1)?.user.displayName, 'QQ');
  assert.equal(user.mock.callCount(), 0);
  assert.equal(get.mock.callCount(), 0);
});
await test('a timed out member lookup cannot refill a cache after a newer removal', async (t) => {
  const { h, members, send } = await fixture(t);
  const gate = Promise.withResolvers<void>();
  const read = t.mock.method(members, 'get', async () => {
    await gate.promise;
    return { appId: 'a', groupId: 'g', userId: 'u', memberNickname: 'stale', lastActiveAt: start };
  });
  try {
    await h.dispatch('a', click());
    assert.equal(h.app.snapshot().identity?.timeouts, 1);
    await send(
      raw('GROUP_MEMBER_REMOVE', {
        group_openid: 'g',
        member_openid: 'u',
        timestamp: start + 2000,
      }),
    );
  } finally {
    read.mock.restore();
    gate.resolve();
  }
  await sleep(1);
  await send(click());
  assert.equal(seen.at(-1)?.user.memberNickname, undefined);
});
await test('another member never blocks a warm button, while pending departures immediately hide the affected fields', async (t) => {
  const { h, send, members } = await fixture(t);
  await send(chat());
  const routes = h.app.get(GroupRoutes);
  for (const mode of ['other', 'user', 'bot']) {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- forward the intercepted receiver via apply
    const original = IdentityStore.prototype.save;
    const mock = t.mock.method(
      IdentityStore.prototype,
      'save',
      async function (this: IdentityStore, ...args: Parameters<typeof original>) {
        started.resolve();
        await gate.promise;
        return original.apply(this, args);
      },
    );
    try {
      const before = h.app.snapshot().identity!.timeouts;
      h.enqueue(
        'a',
        mode === 'other'
          ? raw('GROUP_MESSAGE_CREATE', {
              group_openid: 'g',
              union_group_openid: 'Gg',
              author: { member_openid: 'other', union_openid: 'Other' },
              content: 'hi',
            })
          : mode === 'user'
            ? raw('GROUP_MEMBER_REMOVE', {
                group_openid: 'g',
                member_openid: 'u',
                timestamp: start + 1000,
              })
            : raw('GROUP_DEL_ROBOT', { group_openid: 'g', timestamp: start + 2000 }),
      );
      await started.promise;
      await h.dispatch('a', click());
      if (mode === 'other') {
        assert.equal(h.app.snapshot().identity!.timeouts, before);
        assert.equal(seen.at(-1)?.user.displayName, 'A');
      } else if (mode === 'user') {
        assert.equal(seen.at(-1)?.user.memberNickname, undefined);
        assert.equal(await members.get(target, 'u'), undefined);
      } else {
        assert.equal(seen.at(-1)?.group?.identityId, undefined);
        assert.deepEqual(await routes.list('g'), []);
        assert.deepEqual(await h.app.get(IdentityService).getGroups([target]), [undefined]);
      }
    } finally {
      gate.resolve();
      mock.mock.restore();
      await h.flush();
    }
  }
});
await test('departures survive failed writes and conflicting IDs, with no revival on rejoin', async (t) => {
  const { h, send, members } = await fixture(t);
  await send(chat());
  const failed = t.mock.method(IdentityStore.prototype, 'save', () =>
    Promise.reject(new Error('offline')),
  );
  try {
    await send(
      raw('GROUP_MEMBER_REMOVE', {
        group_openid: 'g',
        member_openid: 'u',
        timestamp: start + 1000,
      }),
    );
  } finally {
    failed.mock.restore();
  }
  await send(click());
  assert.equal(seen.at(-1)?.user.memberNickname, undefined);
  assert.equal(await members.count(target), 0);
  await send(
    raw('GROUP_MESSAGE_CREATE', {
      group_openid: 'g',
      author: { member_openid: 'u' },
      timestamp: start + 2000,
      content: 'back',
    }),
  );
  assert.equal((await members.get(target, 'u'))?.memberNickname, undefined);
  await send(
    raw('GROUP_MEMBER_REMOVE', {
      group_openid: 'g',
      member_openid: 'u',
      union_openid: 'X',
      timestamp: start + 3000,
    }),
  );
  await send(
    raw('GROUP_DEL_ROBOT', { group_openid: 'g', union_group_openid: 'X', timestamp: start + 4000 }),
  );
  assert.equal(await members.count(target), 0);
  assert.deepEqual(await h.app.get(GroupRoutes).list('g'), []);
  assert.equal((await h.app.get(IdentityService).getUser('a', 'group', 'u'))?.unionOpenId, 'U');
  assert.equal(h.app.snapshot().identity?.conflicts, 2);
});

await test('local names survive card updates, explicit clears and renames across groups', async (t) => {
  const { members, send } = await fixture(t);
  await send(chat('g', 'old', 'Alice', start, ''));
  await send(
    raw('GROUP_MESSAGE_CREATE', {
      group_openid: 'g',
      timestamp: start + 100,
      author: { member_openid: 'u', member_nickname: 'new' },
      content: 'hi',
    }),
  );
  assert.equal((await members.get(target, 'u'))?.username, 'Alice');
  await send(chat('g', '', 'Alice', start + 200, ''));
  assert.equal((await members.get(target, 'u'))?.displayName, 'Alice');
  await send(chat('other', '', 'Alice', start + 300, ''));
  await send(chat('other', '', 'Ann', start + 400, ''));
  await send(chat('g', '', 'Ann', start + 500, ''));
  for (const groupId of ['g', 'other'])
    assert.equal((await members.get({ ...target, groupId }, 'u'))?.username, 'Ann');
});

for (const enabled of [false, true]) {
  await test(
    'a message queued immediately after removal revives only fresh fields, identity=' + enabled,
    async (t) => {
      const h = await createMultiTestApplication(Root, {
        bots: [{ appId: 'a' }],
        identity: { ...identity, enabled },
      });
      t.after(() => h.app.close());
      await h.app.start();
      await h.dispatch('a', chat());
      await h.flush();
      h.enqueue(
        'a',
        raw('GROUP_MEMBER_REMOVE', {
          group_openid: 'g',
          member_openid: 'u',
          timestamp: start + 100,
        }),
      );
      h.enqueue(
        'a',
        raw('GROUP_MESSAGE_CREATE', {
          group_openid: 'g',
          timestamp: start + 200,
          content: 'back',
          author: { member_openid: 'u', username: 'QQ' },
        }),
      );
      await h.flush();
      const member = await h.app.get(GroupMembers).get(target, 'u');
      assert.ok(member);
      assert.equal(member.memberNickname, undefined);
      assert.deepEqual(h.errors, []);
    },
  );
}

await test('a failed binding cannot advance card or activity time', async (t) => {
  const { members, send, h } = await fixture(t);
  await send(chat('g', 'A', 'Alice', start, ''));
  const failed = t.mock.method(IdentityStore.prototype, 'save', () =>
    Promise.reject(new Error('database unavailable')),
  );
  await send(chat('g', 'A', 'Alice', start + 5000, 'U'));
  failed.mock.restore();
  assert.equal(h.app.snapshot().identity?.degraded, 1);
  await send(chat('g', 'B', 'Alice', start + 3000, ''));
  assert.equal((await members.get(target, 'u'))?.memberNickname, 'B');
  await send(
    raw('GROUP_MEMBER_REMOVE', { group_openid: 'g', member_openid: 'u', timestamp: start + 4000 }),
  );
  assert.equal(await members.get(target, 'u'), undefined);
});

await test('an older Go timestamp with a monotonic suffix cannot revive a departed member', async (t) => {
  const { members, send } = await fixture(t);
  await send(chat());
  await send(
    raw('GROUP_MEMBER_REMOVE', { group_openid: 'g', member_openid: 'u', timestamp: start + 2000 }),
  );
  const stamp = new Date(start + 1000 + 8 * 3600000)
    .toISOString()
    .replace('T', ' ')
    .replace('Z', ' +0800 CST m=+10.000');
  await send(
    raw('GROUP_MESSAGE_CREATE', {
      group_openid: 'g',
      timestamp: stamp,
      author: { member_openid: 'u' },
      content: 'late',
    }),
  );
  assert.equal(await members.get(target, 'u'), undefined);
});

await test('an evicted profile is reloaded even when a cached address still matches the Union ID', async (t) => {
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }],
    identity: { ...identity, maxCacheEntries: 2 },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const post = (id: string, union: string, ms: number, name?: string) =>
    h.dispatch(
      'a',
      raw('GROUP_MESSAGE_CREATE', {
        group_openid: 'g',
        content: '/inspect',
        timestamp: start + ms,
        author: { member_openid: id, union_openid: union, username: name },
      }),
    );
  await post('u', 'U', 1, 'Alice');
  await post('u', 'U', 2, 'Alice');
  await post('v', 'V', 3, 'B');
  await post('alias', 'U', 4);
  await post('w', 'W', 5, 'C');
  await post('alias', 'U', 6);
  assert.equal(seen.at(-1)?.user.id, 'alias');
  assert.equal(seen.at(-1)?.user.displayName, 'Alice');
});

await test('bot and contradictory payloads retain event labels without learning a mapping', async (t) => {
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }],
    identity,
    commands: { ignoreBots: false },
  });
  t.after(() => h.app.close());
  await h.app.start();
  for (const author of [
    { member_openid: 'b', bot: true },
    { id: 'v', member_openid: 'other' },
  ]) {
    await h.dispatch(
      'a',
      raw('GROUP_MESSAGE_CREATE', {
        group_openid: 'g',
        content: '/inspect',
        author: { ...author, username: 'label', member_nickname: 'card', union_openid: 'U' },
      }),
    );
    assert.equal(seen.at(-1)?.user.username, 'label');
    assert.equal(seen.at(-1)?.user.displayName, 'card');
    assert.equal(seen.at(-1)?.user.identityId, undefined);
  }
  await h.dispatch(
    'a',
    raw('GROUP_MEMBER_REMOVE', { group_openid: 'g', member_openid: 'u', group_member_openid: 'v' }),
  );
  assert.equal(h.app.snapshot().bots[0]?.events.skippedMemberRemovals, 1);
  assert.equal(await h.app.get(GroupMembers).count(target), 0);
});

await test('invalidating one group does not affect another, closed identity reads consistently reject', async (t) => {
  const { h, send, members } = await fixture(t);
  const ids = h.app.get(IdentityService);
  await send(chat());
  await send(chat('other'));
  assert.throws(() => ids.invalidateGroupActivity(null as never), { code: 'HANDLER_CONTRACT' });
  ids.invalidateGroupActivity(target);
  await send(chat('other', 'A', 'QQ', start + 50));
  await send(chat('g', 'A', 'QQ', start + 100));
  assert.equal((await members.get(target, 'u'))?.lastActiveAt, start + 100);
  assert.equal((await members.get({ ...target, groupId: 'other' }, 'u'))?.lastActiveAt, start);
  await h.app.close();
  for (const id of ['u', 'unknown'])
    await assert.rejects(ids.getUser('a', 'group', id), { code: 'INVALID_STATE' });
  await assert.rejects(ids.getGroup('a', 'g'), { code: 'INVALID_STATE' });
  await assert.rejects(ids.getGroups([target]), { code: 'INVALID_STATE' });
  await assert.rejects(ids.getUserAddressesByIds([1]), { code: 'INVALID_STATE' });
});

await test('a claimed prompt answer has the same identity enrichment as a command', async (t) => {
  const question = Promise.withResolvers<void>();
  const answers: { user: UserInfo; group: GroupInfo | undefined }[] = [];
  @Controller()
  class Conversation {
    @Command('ask') async ask(@Ctx() ctx: MessageContext) {
      answers.push({ user: ctx.user, group: ctx.group });
      const pending = ctx.prompt('name?');
      question.resolve();
      const answer = await pending;
      if (answer.status === 'received')
        answers.push({ user: answer.message.user, group: answer.message.group });
    }
  }
  @Module({ controllers: [Conversation] })
  class AskRoot {}
  const h = await createMultiTestApplication(AskRoot, {
    identity,
    bots: [{ appId: 'a' }],
    execution: { concurrency: 1 },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const startTask = h.dispatch('a', chat('g', 'A', 'QQ', start, 'U', '/ask'));
  await question.promise;
  await h.dispatch('a', chat('g', 'New card', 'QQ', start + 100, 'U', 'answer'));
  await startTask;
  assert.equal(answers.length, 2);
  assert.ok(answers[0]?.user.identityId);
  assert.equal(answers[1]?.user.identityId, answers[0].user.identityId);
  assert.equal(answers[1]?.group?.identityId, answers[0].group?.identityId);
  assert.equal(answers[1]?.user.displayName, 'New card');
  assert.deepEqual(h.errors, []);
});

await test('departed addresses stay unlinked through late events until a newer join', async (t) => {
  const { h, send, db } = await fixture(t);
  const ids = h.app.get(IdentityService);
  await send(chat());
  const group = await ids.getGroup('a', 'g');
  assert.ok(group?.identityId);
  const event = (type: string, offset: number) =>
    raw(type, {
      group_openid: 'g',
      union_group_openid: 'Gg',
      timestamp: start + offset,
    });
  await send(event('GROUP_DEL_ROBOT', 1000));
  db.prepare(
    "UPDATE dou_bot_group_addresses SET identity_id=NULL WHERE app_id='a' AND group_id='g'",
  ).run();
  ids.invalidateGroupActivity(target);
  const stored = () =>
    db
      .prepare("SELECT identity_id FROM dou_bot_group_addresses WHERE app_id='a' AND group_id='g'")
      .get()?.identity_id;
  await send(chat('g', 'A', 'QQ', start + 500));
  assert.equal(stored(), null);
  await send(event('GROUP_ADD_ROBOT', 999));
  assert.equal(stored(), null);
  await send(event('GROUP_ADD_ROBOT', 1001));
  assert.equal(stored(), group.identityId);
  assert.equal((await ids.getGroup('a', 'g'))?.identityId, group.identityId);
});

await test('an externally confirmed address replaces the cached missing identity', async (t) => {
  const { h, send, db } = await fixture(t);
  const ids = h.app.get(IdentityService);
  await send(chat('other'));
  const known = await ids.getGroup('a', 'other');
  assert.ok(known?.identityId);
  await send(raw('GROUP_ADD_ROBOT', { group_openid: 'g', timestamp: start + 20 }));
  assert.equal(await ids.getGroup('a', 'g'), undefined);
  db.prepare(
    "UPDATE dou_bot_group_addresses SET identity_id=? WHERE app_id='a' AND group_id='g'",
  ).run(known.identityId);
  ids.invalidateGroupActivity(target);
  assert.equal((await ids.getGroup('a', 'g'))?.identityId, known.identityId);
});
