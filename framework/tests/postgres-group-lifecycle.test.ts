import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Controller,
  Ctx,
  Database,
  GroupRoutes,
  GroupIdentityError,
  IdentityService,
  Module,
  On,
  QQApiError,
  SqliteDatabase,
  confirmPostgresGroup,
  importPostgresIdentities,
  isRemovedFromGroupError,
  recordPostgresGroupDeparture,
  recordPostgresGroupPresence,
  verifyGroupIdentity,
} from '../src/index.js';
import type { DatabaseOptions, QQEventContext, GroupLifecycleEvent } from '../src/index.js';
import { Application } from '../src/core/application.js';
import { createFixtures, noopTransport, silentLogger } from '../src/testing/fixtures.js';
import { postgresTest, withPostgres } from './postgres-fixture.js';

const target = { scene: 'group', appId: 'a', groupId: 'ga' } as const;
const uid = 'A'.repeat(32);
const other = { ...target, appId: 'b', groupId: 'gb' };

async function lifecycle(database: DatabaseOptions) {
  const seen: GroupLifecycleEvent[] = [];
  @Controller()
  class Listener {
    @On('*')
    change(@Ctx() ctx: QQEventContext) {
      if (ctx.groupLifecycle) seen.push(ctx.groupLifecycle);
    }
  }
  @Module({ controllers: [Listener] })
  class Root {}
  const calls: string[] = [];
  let union = uid;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let delay = false;
  const fixtures = createFixtures({
    respond: (req) => {
      if (!req.url.pathname.endsWith('/info')) return;
      const appId = req.headers.get('X-Union-Appid')!;
      calls.push(appId);
      const response = Response.json({
        group_openid: 'g' + appId,
        union_group_openid: union,
        group_name: 'test',
        group_member_num: 2,
      });
      if (!delay) return response;
      started.resolve();
      return release.promise.then(() => response);
    },
  });
  const app = await Application.create(
    Root,
    {
      bots: [
        { appId: 'a', secret: 'fixture' },
        { appId: 'b', secret: 'fixture' },
      ],
      database,
      identity: { enabled: true, domain: 'test' },
      logger: silentLogger,
    },
    { fetch: fixtures.fetcher, transport: noopTransport },
  );
  let seq = 0;
  async function emit(appId: string, t: string, at: number, extra: Record<string, unknown> = {}) {
    const execution = app.runtime(appId).execution;
    const event = {
      op: 0,
      t,
      id: 'e' + ++seq,
      d: { id: 'm' + seq, group_openid: 'g' + appId, timestamp: at, ...extra },
    };
    execution.accept(event, Buffer.byteLength(JSON.stringify(event)));
    await execution.idle();
  }
  const at = Math.floor(Date.now() / 1000) - 30;
  try {
    await app.start();
    const ids = app.get(IdentityService);
    const routes = app.get(GroupRoutes);
    await emit('a', 'GROUP_ADD_ROBOT', at);
    assert.deepEqual(seen[0], { kind: 'join', groupId: 'ga', at: at * 1000 });
    assert.ok(Object.isFrozen(seen[0]));
    assert.equal(await ids.getGroup('a', 'ga'), undefined);
    const a = await ids.confirmGroup(target, { joinedAt: seen[0].at });
    assert.equal((await ids.getGroup('a', 'ga'))?.identityId, a.identityId);
    assert.deepEqual(await routes.list('ga'), []);
    await routes.learn(target, { identityId: a.identityId, joinedAt: at * 1000 });
    // A departure before the first usable Union ID must not let an older join claim the bot's domain.
    await ids.recordGroupDeparture(other, (at - 1) * 1000);
    await emit('b', 'GROUP_ADD_ROBOT', at - 2, { union_group_openid: uid });
    const inactive =
      database.type === 'sqlite'
        ? app
            .get(SqliteDatabase)
            .raw.prepare("SELECT identity_domain FROM dou_bot_bots WHERE app_id='b'")
            .get()
        : (
            await app
              .get(Database)
              .query(
                'SELECT identity_domain FROM "' +
                  app.get(Database).schema +
                  '".bots WHERE app_id=$1',
                ['b'],
              )
          ).rows[0];
    assert.equal(inactive?.identity_domain, null);
    await emit('b', 'GROUP_ADD_ROBOT', at);
    const b = await ids.confirmGroup(other);
    assert.equal(a.identityId, b.identityId);
    assert.deepEqual(calls, ['a', 'b']);
    await emit('a', 'GROUP_DEL_ROBOT', at + 1, { group_id: 'gb' });
    await emit('a', 'GROUP_DEL_ROBOT', at + 1, { group_id: 'bad\n' });
    assert.equal(seen.length, 3);
    assert.equal((await ids.getGroup('a', 'ga'))?.identityId, a.identityId);
    union = 'B'.repeat(32);
    await assert.rejects(ids.confirmGroup(target), { reason: 'mismatch' });
    union = uid;
    assert.equal((await ids.getGroup('a', 'ga'))?.unionOpenId, uid);
    assert.deepEqual(await ids.recordGroupDeparture(target, (at + 2) * 1000), {
      leftAt: (at + 2) * 1000,
      previousIdentityId: a.identityId,
    });
    assert.equal(await ids.getGroup('a', 'ga'), undefined);
    assert.deepEqual(await ids.getGroupAddresses(a.identityId), [other]);
    assert.deepEqual(await routes.list('ga'), []);
    await emit('a', 'GROUP_MESSAGE_CREATE', at + 1, {
      content: 'late',
      union_group_openid: 'D'.repeat(32),
      author: { member_openid: 'u' },
    });
    // A stale payload must not even allocate an orphan identity.
    if (database.type === 'sqlite') {
      assert.equal(
        app.get(SqliteDatabase).raw.prepare('SELECT id FROM dou_bot_groups').all().length,
        1,
      );
    } else {
      const db = app.get(Database);
      assert.equal((await db.query('SELECT id FROM "' + db.schema + '".groups')).rowCount, 1);
    }
    await emit('a', 'GROUP_ADD_ROBOT', at + 2, { union_group_openid: uid });
    await assert.rejects(ids.confirmGroup(target), { reason: 'stale' });
    assert.equal(await ids.getGroup('a', 'ga'), undefined);
    assert.equal(await ids.recordGroupPresence(target, (at + 2) * 1000), false);
    assert.equal(await ids.recordGroupPresence(target, (at + 2) * 1000 + 1), true);
    await emit('a', 'GROUP_MESSAGE_CREATE', at + 1, {
      content: 'late',
      union_group_openid: uid,
      author: { member_openid: 'u' },
    });
    assert.equal(await ids.getGroup('a', 'ga'), undefined);
    await emit('a', 'GROUP_ADD_ROBOT', at + 3);
    delay = true;
    const pending = ids.confirmGroup(target, { joinedAt: (at + 3) * 1000 });
    await started.promise;
    await emit('a', 'GROUP_DEL_ROBOT', at + 4);
    assert.deepEqual(seen.at(-1), { kind: 'leave', groupId: 'ga', at: (at + 4) * 1000 });
    await emit('a', 'GROUP_ADD_ROBOT', at + 5);
    release.resolve();
    await assert.rejects(pending, { reason: 'stale' });
    await assert.rejects(ids.recordGroupDeparture(target, (at + 4) * 1000), { reason: 'stale' });
    assert.equal((await ids.confirmGroup(target)).identityId, a.identityId);
    const future = Date.now() + 5000;
    await emit('a', 'GROUP_ADD_ROBOT', future);
    const normalized = seen.at(-1)!;
    assert.ok(normalized.at < future);
    await routes.learn(target, { identityId: a.identityId, joinedAt: normalized.at });
    assert.deepEqual(await routes.resolve('ga'), target);
  } finally {
    release.resolve();
    await app.close();
  }
}
await test('group verification distinguishes missing, rejected, forbidden, temporary and cancelled requests', async () => {
  const apiError = (qqCode: number, path = '/info') =>
    new QQApiError('fixture', { qqCode, path, method: 'GET' });
  const check = (response: string | Error | undefined) =>
    verifyGroupIdentity(target, null, (appId) => {
      assert.equal(appId, target.appId);
      return {
        getGroupInfo(groupOpenId) {
          if (response instanceof Error) return Promise.reject(response);
          return Promise.resolve({
            groupOpenId,
            groupName: 'test',
            memberCount: 2,
            ...(response ? { unionGroupOpenId: response } : {}),
          });
        },
      };
    });
  for (const [response, reason, retryable, rejected] of [
    [undefined, 'missing', true, false],
    ['0'.repeat(32), 'mismatch', false, true],
    [apiError(40011028), 'removed', false, true],
    [apiError(11253), 'forbidden', false, false],
    [apiError(40011026), 'unavailable', true, false],
    [new Error('timeout'), 'unavailable', true, false],
  ] as const) {
    await assert.rejects(
      check(response),
      (error: unknown) =>
        error instanceof GroupIdentityError &&
        error.reason === reason &&
        error.retryable === retryable &&
        error.rejected === rejected,
    );
  }
  assert.ok(isRemovedFromGroupError(apiError(40011026, '/groups/ga/bot_state')));
  const signal = AbortSignal.abort();
  await assert.rejects(
    verifyGroupIdentity(target, null, () => assert.fail('called QQ'), { signal }),
    { name: 'AbortError' },
  );
});
await test(
  'group lifecycle: SQLite verified linkage, external removal, stale HTTP and rejoin',
  { timeout: 12000 },
  async () => lifecycle({ type: 'sqlite', path: ':memory:' }),
);
await test(
  'group lifecycle: PostgreSQL uses the same identity and time boundaries',
  postgresTest,
  async () => {
    await withPostgres(async ({ options }) => lifecycle(options));
  },
);
await test(
  'PostgreSQL external transaction owns confirmation, rollback, historical import and departure',
  postgresTest,
  async () => {
    await withPostgres(async ({ store, control, options }) => {
      const schema = options.schema!;
      const p = '"' + schema + '".';
      const scope = { schema, domain: 'test' };
      await store.registerBots(['a', 'b']);
      const proof = await verifyGroupIdentity(target, 'missing', () => ({
        getGroupInfo: (groupOpenId) =>
          Promise.resolve({
            groupOpenId,
            unionGroupOpenId: uid,
            groupName: 'test',
            memberCount: 2,
          }),
      }));
      const client = await control.connect();
      try {
        await assert.rejects(confirmPostgresGroup(client, scope, proof), {
          code: 'HANDLER_CONTRACT',
        });
        await client.query('BEGIN');
        await assert.rejects(confirmPostgresGroup(client, scope, { ...proof }), {
          code: 'HANDLER_CONTRACT',
        });
        await confirmPostgresGroup(client, scope, proof);
        await client.query('ROLLBACK');
        assert.equal((await client.query('SELECT FROM ' + p + 'groups')).rowCount, 0);
        assert.equal(
          (await client.query('SELECT FROM ' + p + 'bots WHERE identity_domain IS NOT NULL'))
            .rowCount,
          0,
        );
        await client.query('BEGIN');
        const current = await confirmPostgresGroup(client, scope, proof);
        await client.query('COMMIT');
        await client.query('BEGIN');
        const removed = await recordPostgresGroupDeparture(client, scope, target, Date.now());
        assert.equal(removed.previousIdentityId, current.identityId);
        await client.query('ROLLBACK');
        assert.equal(
          (
            await client.query(
              'SELECT FROM ' +
                p +
                'group_addresses WHERE active AND identity_id IS NOT NULL AND NOT route_learned',
            )
          ).rowCount,
          1,
        );
        await client.query('BEGIN');
        await assert.rejects(
          recordPostgresGroupDeparture(client, { schema, domain: 'other' }, target, Date.now()),
          { reason: 'stale' },
        );
        await client.query('ROLLBACK');
        const person = {
          appId: 'b',
          scene: 'private',
          kind: 'user',
          openid: 'subscriber',
          unionOpenId: 'B'.repeat(32),
          firstSeenAt: 1,
          lastSeenAt: 2,
        } as const;
        await client.query('BEGIN');
        const saved = await importPostgresIdentities(client, scope, [person]);
        assert.equal(saved.userAddresses, 1);
        await client.query('COMMIT');
        await client.query('BEGIN');
        await assert.rejects(
          importPostgresIdentities(client, scope, [{ ...person, unionOpenId: 'C'.repeat(32) }]),
          { reason: 'stale' },
        );
        await client.query('ROLLBACK');
        assert.equal((await client.query('SELECT FROM ' + p + 'users')).rowCount, 1);
        await client.query('BEGIN');
        await recordPostgresGroupDeparture(client, scope, target, 10);
        assert.equal(await recordPostgresGroupPresence(client, scope, target, 20), true);
        await client.query('COMMIT');
        const history = {
          appId: target.appId,
          scene: 'group',
          kind: 'group',
          openid: target.groupId,
          unionOpenId: uid,
          firstSeenAt: 1,
          lastSeenAt: 9,
        } as const;
        await client.query('BEGIN');
        await assert.rejects(importPostgresIdentities(client, scope, [history]), {
          reason: 'stale',
        });
        await client.query('ROLLBACK');
        await client.query('BEGIN');
        const restored = await importPostgresIdentities(client, scope, [
          { ...history, lastSeenAt: 21 },
        ]);
        assert.equal(restored.groupAddresses, 1);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    });
  },
);
