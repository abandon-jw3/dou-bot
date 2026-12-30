import assert from 'node:assert/strict';
import {
  Controller,
  GroupMembers,
  GroupRoutes,
  IdentityService,
  Module,
  OnButton,
  User,
  Group,
} from '../src/index.js';
import type { DatabaseOptions, UserInfo, GroupInfo } from '../src/index.js';
import { Application } from '../src/core/application.js';
import { createFixtures } from '../src/testing/fixtures.js';
import { noopTransport, silentLogger } from './helpers.js';

export async function identityDatabase(database: DatabaseOptions) {
  const bots = Array.from({ length: 9 }, (_, i) => ({ appId: 'a' + i, secret: 'fixture' }));
  const seen: { user: UserInfo; group: GroupInfo }[] = [];
  @Controller()
  class ControllerFixture {
    @OnButton('inspect')
    inspect(@User() user: UserInfo, @Group() group: GroupInfo) {
      seen.push({ user, group });
    }
  }
  @Module({ controllers: [ControllerFixture] })
  class Root {}
  async function open(domain = 'shared', count = 9) {
    const app = await Application.create(
      Root,
      {
        database,
        bots: bots.slice(0, count),
        identity: { enabled: true, domain },
        logger: silentLogger,
      },
      {
        fetch: createFixtures({}).fetcher,
        transport: noopTransport,
      },
    );
    try {
      await app.start();
    } catch (e) {
      await app.close();
      throw e;
    }
    return app;
  }
  let app = await open();
  let seq = 0;
  async function emit(i: number, t: string, d: Record<string, unknown>) {
    const execution = app.runtime('a' + i).execution;
    const data = { op: 0, t, d: { id: String(++seq), group_openid: 'g' + i, ...d } };
    execution.accept(data, Buffer.byteLength(JSON.stringify(data)));
    await execution.idle();
  }
  const start = Date.now() - 30000;
  function chat(i: number, union = 'U') {
    return emit(i, 'GROUP_MESSAGE_CREATE', {
      union_group_openid: 'G',
      content: 'ordinary',
      timestamp: start,
      author: {
        member_openid: 'u' + i,
        union_openid: union,
        username: union === 'U' ? 'QQ' : 'poison',
        member_nickname: union === 'U' ? 'card' + i : 'fake',
      },
    });
  }
  const click = () =>
    emit(0, 'INTERACTION_CREATE', {
      chat_type: 1,
      group_member_openid: 'u0',
      data: { resolved: { button_id: 'inspect' } },
    });
  const target = { appId: 'a0', scene: 'group' as const, groupId: 'g0' };
  try {
    await Promise.all(bots.map((_, i) => chat(i)));
    const ids = app.get(IdentityService);
    const user = await ids.getUser('a0', 'group', 'u0');
    const group = await ids.getGroup('a0', 'g0');
    assert.ok(user?.identityId);
    assert.ok(group?.identityId);
    assert.equal((await ids.getUserAddresses(user.identityId)).length, 9);
    assert.equal((await ids.getGroupAddresses(group.identityId)).length, 9);
    const member = { appId: 'a0', scene: 'group' as const, openid: 'u0' };
    const [first, wrongScene, copy] = await ids.getUsers([
      member,
      { ...member, scene: 'private' },
      member,
    ]);
    assert.equal(first?.identityId, user.identityId);
    assert.equal(first?.username, 'QQ');
    assert.equal(first, copy);
    assert.equal(wrongScene, undefined);
    const targets = await ids.getGroups([target, { ...target, appId: 'unknown' }, target]);
    assert.equal(targets[0]?.identityId, group.identityId);
    assert.equal(targets[0]?.routeLearned, true);
    assert.equal(targets[0]?.changedAt, null);
    assert.ok(Object.isFrozen(targets) && Object.isFrozen(targets[0]));
    assert.equal(targets[0], targets[2]);
    assert.equal(targets[1], undefined);
    const accounts = { appIds: ['a8', 'a0', 'a0', 'not-configured'] };
    const peerGroups = await ids.getGroupAddressesByIds(
      [group.identityId, group.identityId],
      accounts,
    );
    assert.deepEqual(
      peerGroups.map((r) => r.groupId),
      ['g0', 'g8'],
    );
    assert.ok(peerGroups.every((r) => r.unionOpenId === 'G' && r.active));
    assert.deepEqual(
      (await ids.getUserAddressesByIds([user.identityId], accounts)).map((r) => r.openid),
      ['u0', 'u8'],
    );
    assert.deepEqual(await ids.getUserAddressesByIds([user.identityId], { scene: 'private' }), []);
    assert.deepEqual(await ids.getGroupAddressesByIds([group.identityId], { appIds: [] }), []);
    assert.deepEqual(await ids.getGroups([]), []);
    await assert.rejects(ids.getUserAddressesByIds([Number.MAX_SAFE_INTEGER + 1]), RangeError);
    await app.get(GroupRoutes).bind(target);
    const local = { ...target, groupId: 'local' };
    for (const [at, card] of [
      [10, 'first'],
      [20, 'second'],
      [30, ''],
    ] as const) {
      await emit(0, 'GROUP_MESSAGE_CREATE', {
        group_openid: local.groupId,
        content: 'local',
        timestamp: start + at,
        author: {
          member_openid: 'local-member',
          member_nickname: card,
          ...(at === 10 ? { username: 'Local' } : {}),
        },
      });
      const member = await app.get(GroupMembers).get(local, 'local-member');
      assert.equal(member?.username, 'Local');
      assert.equal(member.displayName, card || 'Local');
    }
    ids.invalidateGroupActivity(target);
    await emit(0, 'GROUP_MESSAGE_CREATE', {
      timestamp: start + 100,
      content: 'observed',
      author: { member_openid: 'u0' },
    });
    assert.equal((await app.get(GroupMembers).get(target, 'u0'))?.lastActiveAt, start + 100);
    // Do not throttle the first observation after a gap in bot membership.
    await emit(8, 'GROUP_DEL_ROBOT', { timestamp: start + 200 });
    await emit(8, 'GROUP_ADD_ROBOT', { timestamp: start + 400 });
    await emit(8, 'GROUP_MESSAGE_CREATE', {
      content: 'fresh',
      timestamp: start + 600,
      author: { member_openid: 'u8' },
    });
    assert.equal(
      (await app.get(GroupMembers).get({ appId: 'a8', scene: 'group', groupId: 'g8' }, 'u8'))
        ?.lastActiveAt,
      start + 600,
    );
    // GROUP_ADD_ROBOT alone doesn't learn a route. A verified join can opt in before any chat.
    const routes = app.get(GroupRoutes);
    const joined = { ...target, groupId: 'onboarding' };
    const change = (type: string, at: number) =>
      emit(0, type, {
        group_openid: joined.groupId,
        union_group_openid: 'onboarding-union',
        timestamp: at,
      });
    await assert.rejects(routes.learn(joined), { code: 'ROUTE_NOT_FOUND' });
    await change('GROUP_ADD_ROBOT', start);
    const identityId = (await ids.getGroup(joined.appId, joined.groupId))?.identityId;
    assert.ok(identityId);
    assert.deepEqual(await routes.list(joined.groupId), []);
    await change('GROUP_DEL_ROBOT', start + 1000);
    await assert.rejects(routes.learn(joined), { code: 'ROUTE_NOT_FOUND' });
    const joinedAt = start + 2000;
    await change('GROUP_ADD_ROBOT', joinedAt);
    await assert.rejects(routes.learn(joined, { identityId, joinedAt: start }), {
      code: 'ROUTE_NOT_FOUND',
    });
    await assert.rejects(routes.learn(joined, { identityId: identityId + 1, joinedAt }), {
      code: 'ROUTE_NOT_FOUND',
    });
    assert.deepEqual(await routes.list(joined.groupId), []);
    await routes.learn(joined, { identityId, joinedAt });
    await routes.learn(joined);
    assert.deepEqual(await routes.resolve(joined.groupId), joined);
    assert.equal(await app.get(GroupMembers).count(joined), 0);
    await app.close();
    await assert.rejects(open('reassigned'), /domain/iu);
    app = await open('shared', 1);
    assert.deepEqual(await app.get(GroupRoutes).resolve(joined.groupId), joined);
    await change('GROUP_DEL_ROBOT', start + 3000);
    await chat(0, 'conflict');
    assert.equal(app.snapshot().identity?.conflicts, 1);
    await click();
    assert.equal(seen.at(-1)?.user.identityId, user.identityId);
    assert.equal(seen.at(-1)?.user.displayName, 'card0');
    assert.equal(seen.at(-1)?.user.username, 'QQ');
    assert.equal(seen.at(-1)?.group.identityId, group.identityId);
    assert.equal((await app.get(IdentityService).getUserAddresses(user.identityId)).length, 1);
    assert.equal(
      (await app.get(IdentityService).getGroupAddressesByIds([group.identityId])).length,
      1,
    );
    await emit(0, 'GROUP_MEMBER_REMOVE', { member_openid: 'u0', timestamp: start + 2000 });
    await emit(0, 'GROUP_DEL_ROBOT', { timestamp: start + 2000 });
    await app.close();
    app = await open();
    await assert.rejects(app.get(GroupRoutes).learn(joined), { code: 'ROUTE_NOT_FOUND' });
    assert.deepEqual(await app.get(GroupRoutes).list(joined.groupId), []);
    const other = { appId: 'a1', scene: 'group' as const, groupId: 'g1' };
    const members = app.get(GroupMembers);
    assert.equal(await members.get(other, 'u1'), undefined);
    await emit(1, 'GROUP_MESSAGE_CREATE', {
      content: 'old',
      timestamp: start + 2000,
      author: { member_openid: 'u1', member_nickname: 'old card' },
    });
    assert.equal(await members.get(other, 'u1'), undefined);
    await emit(1, 'GROUP_MESSAGE_CREATE', {
      content: 'returned',
      timestamp: start + 3000,
      author: { member_openid: 'u1' },
    });
    const returned = await members.get(other, 'u1');
    assert.equal(returned?.lastActiveAt, start + 3000);
    assert.equal(returned?.memberNickname, undefined);
    await chat(0);
    assert.equal(await app.get(GroupMembers).count(target), 0);
    assert.equal(await app.get(IdentityService).getGroup('a0', 'g0'), undefined);
    assert.deepEqual(await app.get(IdentityService).getGroups([target]), [undefined]);
    assert.deepEqual(await app.get(GroupRoutes).list('g0'), []);
    await emit(0, 'GROUP_ADD_ROBOT', { timestamp: start + 5000 });
    await emit(0, 'GROUP_DEL_ROBOT', { timestamp: start + 4000 });
    assert.equal((await app.get(IdentityService).getGroups([target]))[0]?.changedAt, start + 5000);
    assert.deepEqual(await app.get(GroupRoutes).resolve('g0'), target);
    await click();
    assert.equal(seen.at(-1)?.user.displayName, 'QQ');
    assert.equal(seen.at(-1)?.group.identityId, group.identityId);
    await emit(0, 'GROUP_MESSAGE_CREATE', {
      group_openid: 'expired',
      content: 'old',
      timestamp: Date.now() - 31 * 86400000,
      author: { member_openid: 'u0', member_nickname: 'old' },
    });
    assert.equal(await app.get(GroupMembers).count({ ...target, groupId: 'expired' }), 0);
  } finally {
    await app.close();
  }
}
