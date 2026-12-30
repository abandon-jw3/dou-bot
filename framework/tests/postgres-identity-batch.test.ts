import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IdentityChangedError,
  IdentityService,
  Module,
  SqliteDatabase,
  lockPostgresIdentities,
  postgresIdentitySources,
  verifySqliteIdentities,
} from '../src/index.js';
import type { GroupIdentityCheck, IdentityChecks } from '../src/index.js';
import { createMultiTestApplication } from '../src/testing/index.js';
import { postgresTest, withPostgres } from './postgres-fixture.js';

@Module({})
class Root {}

const scope = { appIds: ['a', 'b'], domain: 'shared' };
const target = { appId: 'a', scene: 'group', groupId: 'ga' } as const;
const user = { appId: 'a', scene: 'group', openid: 'member' } as const;

await test('disabled batch lookups keep positions without discovering accounts or contacting QQ', async (t) => {
  const h = await createMultiTestApplication(Root, { bots: [{ appId: 'a' }] });
  t.after(() => h.app.close());
  await h.app.start();
  const ids = h.app.get(IdentityService);
  assert.deepEqual(await ids.getGroups([target, target]), [undefined, undefined]);
  assert.deepEqual(await ids.getUsers([user]), [undefined]);
  assert.deepEqual(await ids.getUserAddressesByIds([1]), []);
  assert.deepEqual(await ids.getGroupAddressesByIds([1]), []);
});

await test('SQLite batch respects scene, account, domain, unlearned routes and transaction rollback', async (t) => {
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }, { appId: 'b' }, { appId: 'c', identityDomain: 'other' }],
    identity: { enabled: true, domain: 'shared' },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const service = h.app.get(IdentityService);
  const at = Date.now() - 6000;
  for (const appId of ['a', 'b', 'c']) {
    await h.dispatch(appId, {
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: appId,
        group_openid: 'g' + appId,
        union_group_openid: 'G',
        timestamp: at,
        content: 'hello',
        author: { member_openid: 'member', union_openid: 'U' },
      },
    });
  }
  await h.dispatch('a', {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'private',
      content: 'hello',
      author: { user_openid: 'member', union_openid: 'different' },
    },
  });
  await h.dispatch('b', {
    op: 0,
    t: 'GROUP_ADD_ROBOT',
    d: {
      group_openid: 'silent',
      union_group_openid: 'silent-id',
      timestamp: at,
    },
  });
  await h.flush();
  const [a, b, c, privateUser] = await service.getUsers([
    user,
    { ...user, appId: 'b' },
    { ...user, appId: 'c' },
    { ...user, scene: 'private' },
  ]);
  assert.ok(a && b && c && privateUser);
  assert.equal(a.identityId, b.identityId);
  assert.notEqual(a.identityId, c.identityId);
  assert.notEqual(privateUser.identityId, a.identityId);
  const visible = await service.getUserAddressesByIds(
    [c.identityId, a.identityId, privateUser.identityId],
    { appIds: ['a', 'b'], scene: 'group' },
  );
  assert.deepEqual(visible, [a, b]);
  const [first, silent] = await service.getGroups([
    target,
    { ...target, appId: 'b', groupId: 'silent' },
  ]);
  assert.ok(first && silent);
  assert.equal(silent.routeLearned, false);
  assert.equal(silent.changedAt, at);
  // A variable with a valid scene and a misspelled account key passes structural typing.
  const typo = { appId: 'a', scene: 'group' } as const;
  const invalid = { code: 'HANDLER_CONTRACT' };
  await assert.rejects(service.getUserAddressesByIds([a.identityId], typo), invalid);
  for (const bad of [
    { appId: 'a' },
    { accountIds: ['a'] },
    ['a'],
    null,
    new Set(['a']),
    { appIds: undefined },
    { appIds: 'a' },
    { appIds: ['a'], extra: true },
  ]) {
    await assert.rejects(service.getUserAddressesByIds([a.identityId], bad as never), invalid);
    await assert.rejects(service.getGroupAddressesByIds([first.identityId], bad as never), invalid);
  }
  await assert.rejects(service.getGroupAddressesByIds([first.identityId], typo as never), invalid);
  await assert.rejects(
    service.getGroupAddressesByIds([first.identityId], { scene: 'group' } as never),
    invalid,
  );
  await assert.rejects(
    service.getUserAddressesByIds([a.identityId], { scene: 'other' } as never),
    invalid,
  );
  assert.deepEqual(await service.getUserAddressesByIds([a.identityId], { appIds: ['a'] }), [a]);
  assert.deepEqual(await service.getGroupAddressesByIds([first.identityId], { appIds: ['a'] }), [
    first,
  ]);
  assert.deepEqual(await service.getUserAddressesByIds([a.identityId], { appIds: [] }), []);
  assert.deepEqual(
    await service.getGroupAddressesByIds([first.identityId], {}),
    await service.getGroupAddressesByIds([first.identityId]),
  );
  const db = h.app.get(SqliteDatabase);
  const evidence = { users: [a, b], groups: [first, first, silent] };
  assert.throws(() => verifySqliteIdentities(db.raw, scope, evidence), {
    code: 'HANDLER_CONTRACT',
  });
  db.transaction((tx) => verifySqliteIdentities(tx, scope, evidence));
  assert.throws(
    () => db.transaction((tx) => verifySqliteIdentities(tx, scope, { users: [c] })),
    IdentityChangedError,
  );
  db.raw.exec('CREATE TABLE receipts(id INTEGER)');
  assert.throws(
    () =>
      db.transaction((tx) => {
        tx.exec('INSERT INTO receipts VALUES (1)');
        verifySqliteIdentities(tx, scope, { groups: [first, { ...silent, routeLearned: true }] });
      }),
    IdentityChangedError,
  );
  assert.equal(db.raw.prepare('SELECT * FROM receipts').all().length, 0);
  await service.recordGroupDeparture(target, at + 1000);
  assert.deepEqual(await service.getGroups([target]), [undefined]);
  assert.deepEqual(
    (await service.getGroupAddressesByIds([first.identityId])).map((r) => r.appId),
    ['b'],
  );
  db.transaction((tx) =>
    verifySqliteIdentities(tx, scope, {
      groups: [
        { ...first, binding: 'unbound', active: false, changedAt: at + 1000 },
        {
          appId: 'a',
          groupId: 'absent',
          identityId: first.identityId,
          unionOpenId: 'G',
          binding: 'missing',
        },
      ],
    }),
  );
  assert.deepEqual(h.errors, []);
});

await test(
  'PostgreSQL projections bind account scope, mask broken links, and hold the complete owner set to commit',
  postgresTest,
  async () => {
    await withPostgres(async ({ store, control, options }) => {
      const schema = options.schema!;
      const p = '"' + schema + '".';
      const policy = { ...scope, schema };
      await store.registerBots(['a', 'b', 'c', 'hidden']);
      await control.query(`UPDATE ${p}bots SET identity_domain=CASE WHEN app_id='c' THEN 'domain:other' ELSE 'domain:shared' END;
    INSERT INTO ${p}users(id,identity_domain,union_openid,created_at) VALUES(1,'domain:shared','U',1),(2,'domain:other','U',1);
    INSERT INTO ${p}user_addresses(app_id,scene,openid,identity_id,last_seen_at) VALUES
      ('a','group','member',1,1),('b','private','private',1,1),('c','group','member',2,1),('hidden','group','hidden',1,1);
    INSERT INTO ${p}groups(id,identity_domain,union_group_openid,created_at) VALUES(3,'domain:shared','G',1),(4,'domain:other','foreign',1);
    INSERT INTO ${p}group_addresses(app_id,group_id,identity_id,active,route_learned,state_changed_at) VALUES
      ('a','ga',3,true,false,10),('b','gb',3,true,true,NULL),('a','old',NULL,false,true,8),
      ('a','broken',4,true,true,9),('hidden','hidden',3,true,true,12),('c','gc',4,true,true,1)`);
      const sources = postgresIdentitySources(
        { ...policy, appIds: ['a', 'b', 'c', 'a', "x' OR true --"] },
        2,
      );
      const query = async (sql: string, first: string) =>
        (
          await control.query<{
            app_id: string;
            group_id?: string;
            identity_id?: string | null;
            unbound?: boolean;
          }>(`SELECT * FROM (${sql}) q WHERE app_id<>$1 ORDER BY app_id`, [
            first,
            sources.parameter,
          ])
        ).rows;
      assert.deepEqual(
        (await query(sources.userAddresses, 'c')).map((r) => r.app_id),
        ['a', 'b'],
      );
      const found = await query(sources.groupAddresses, 'ignore');
      assert.equal(found.length, 4);
      assert.deepEqual(found.map((r) => r.app_id).sort(), ['a', 'a', 'a', 'b']);
      assert.equal(found.find((r) => r.group_id === 'broken')?.identity_id, null);
      assert.equal(found.find((r) => r.group_id === 'broken')?.unbound, false);
      assert.equal(found.find((r) => r.group_id === 'old')?.unbound, true);
      assert.equal((await query(sources.accounts, 'none')).length, 2);
      const owners = await control.query(
        `SELECT identity_id FROM (${sources.groupIdentities}) i WHERE identity_domain=$1`,
        ['domain:shared', sources.parameter],
      );
      assert.deepEqual(owners.rows, [{ identity_id: '3' }]);
      assert.throws(() => postgresIdentitySources({ ...policy, schema: 'bad"schema' }), {
        code: 'CONFIG',
      });
      assert.throws(() => postgresIdentitySources(policy, 0), { code: 'HANDLER_CONTRACT' });
      const ga = {
        ...target,
        identityId: 3,
        unionOpenId: 'G',
        active: true,
        changedAt: 10,
        routeLearned: false,
      };
      const gb = { ...ga, appId: 'b', groupId: 'gb', changedAt: null, routeLearned: true };
      const u = { ...user, identityId: 1, unionOpenId: 'U' };
      const missing: GroupIdentityCheck = { ...ga, binding: 'missing', groupId: 'absent' };
      const detached: GroupIdentityCheck = {
        ...ga,
        binding: 'unbound',
        groupId: 'old',
        active: false,
        changedAt: 8,
        routeLearned: true,
      };
      const evidence = { groups: [ga, gb, ga, detached], users: [u] };
      const outside = await control.connect();
      try {
        await assert.rejects(lockPostgresIdentities(outside, policy, evidence), {
          code: 'HANDLER_CONTRACT',
        });
      } finally {
        outside.release();
      }
      const locked = async (table: string, where: string) => {
        await assert.rejects(
          control.query(`SELECT 1 FROM ${p}${table} WHERE ${where} FOR UPDATE NOWAIT`),
          { code: '55P03' },
        );
      };
      await store.transaction(async (tx) => {
        await lockPostgresIdentities(tx, policy, evidence);
        await locked('group_addresses', "group_id='gb'");
        await locked('user_addresses', "openid='member' and app_id='a'");
        await locked('groups', 'id=3');
        await locked('users', 'id=1');
        await locked('bots', "app_id='b'");
        await control.query(
          `SELECT 1 FROM ${p}group_addresses WHERE app_id='hidden' FOR UPDATE NOWAIT`,
        );
      });
      await control.query(
        `SELECT 1 FROM ${p}group_addresses WHERE group_id='gb' FOR UPDATE NOWAIT`,
      );
      await store.transaction(async (tx) => {
        await lockPostgresIdentities(tx, policy, { groups: [missing, gb] });
        await assert.rejects(
          control.query(`SELECT 1 FROM ${p}bots WHERE app_id='a' FOR KEY SHARE NOWAIT`),
          { code: '55P03' },
        );
      });
      const stale = (checks: IdentityChecks) =>
        assert.rejects(
          store.transaction((tx) => lockPostgresIdentities(tx, policy, checks)),
          IdentityChangedError,
        );
      await stale({ groups: [ga, { ...ga, active: false }] });
      await stale({ groups: [{ ...ga, unionOpenId: 'changed' }] });
      await stale({ groups: [{ ...gb, changedAt: 0 }] });
      await stale({ groups: [{ ...missing, groupId: 'old' }] });
      await stale({ users: [{ ...u, scene: 'private' }] });
      await stale({ users: [{ ...u, appId: 'hidden', openid: 'hidden' }] });
      await stale({ users: [{ ...u, appId: 'c', identityId: 2 }] });
      await control.query(`UPDATE ${p}group_addresses SET state_changed_at=11 WHERE group_id='ga'`);
      await stale(evidence);
    });
  },
);

await test(
  'PostgreSQL distinguishes a stale snapshot from an unsupported missing-row check and unrelated SQL errors',
  postgresTest,
  async () => {
    await withPostgres(async ({ store, control, options }) => {
      const schema = options.schema!;
      const policy = { ...scope, schema };
      const p = '"' + schema + '".';
      await store.registerBots(['a']);
      await control.query(`UPDATE ${p}bots SET identity_domain='domain:shared';
      INSERT INTO ${p}groups(id,identity_domain,union_group_openid,created_at) VALUES(1,'domain:shared','G',1);
      INSERT INTO ${p}group_addresses(app_id,group_id,identity_id,active,state_changed_at)
        VALUES ('a','ga',1,true,10)`);
      const group = { ...target, identityId: 1, unionOpenId: 'G', active: true, changedAt: 10 };
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          await tx.query(`SELECT 1 FROM ${p}group_addresses`);
          await control.query(`UPDATE ${p}group_addresses SET active=false,state_changed_at=20`);
          await lockPostgresIdentities(tx, policy, { groups: [group] });
        }),
        IdentityChangedError,
      );
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          await lockPostgresIdentities(tx, policy, {
            groups: [{ ...group, groupId: 'gone', binding: 'missing' }],
          });
        }),
        { code: 'HANDLER_CONTRACT' },
      );
      await assert.rejects(
        store.transaction((tx) =>
          lockPostgresIdentities(tx, { ...policy, schema: 'absent_schema' }, { groups: [group] }),
        ),
        { code: '42P01' },
      );
    });
  },
);
