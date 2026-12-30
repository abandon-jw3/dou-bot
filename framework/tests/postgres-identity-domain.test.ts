import assert from 'node:assert/strict';
import test from 'node:test';
import {
  lockPostgresIdentitySnapshot,
  postgresIdentityAuditSources,
  postgresIdentityDomainSources,
} from '../src/index.js';
import { postgresTest, withPostgres } from './postgres-fixture.js';

await test('domain reads require explicit configuration even without a database', () => {
  for (const source of [postgresIdentityDomainSources, postgresIdentityAuditSources]) {
    for (const extra of [{ appIds: [] }, { appId: 'a' }, { scene: 'group' }]) {
      const options = { schema: 'public', domain: 'shared', ...extra };
      assert.throws(() => source(options), { code: 'HANDLER_CONTRACT' });
    }
    assert.throws(() => source({ schema: 'public', domain: '' }), { code: 'CONFIG' });
    assert.throws(() => source({ schema: 'bad"schema', domain: 'shared' }), { code: 'CONFIG' });
    assert.throws(() => source({ schema: 'public', domain: undefined as unknown as string }), {
      code: 'CONFIG',
    });
  }
});

await test(
  'domain, audit and member evidence distinguish inactive, unclaimed and foreign addresses',
  postgresTest,
  async () => {
    await withPostgres(async ({ store, control, options }) => {
      const schema = options.schema!;
      const policy = { schema, domain: "shared'\\team" };
      const p = '"' + schema + '".';
      const domain = 'domain:' + policy.domain;
      await store.registerBots(['a', 'unclaimed', 'elsewhere']);
      await control.query(`UPDATE ${p}bots SET identity_domain=$1 WHERE app_id='a'`, [domain]);
      await control.query(
        `UPDATE ${p}bots SET identity_domain='domain:other' WHERE app_id='elsewhere'`,
      );
      await control.query(
        `INSERT INTO ${p}groups(id,identity_domain,union_group_openid,created_at)
      VALUES (1,$1,'group',1),(2,'domain:other','wrong',1),(3,$1,'detached',1)`,
        [domain],
      );
      await control.query(
        `INSERT INTO ${p}users(id,identity_domain,union_openid,created_at)
      VALUES (1,$1,'person',1),(2,'domain:other','wrong',1)`,
        [domain],
      );
      await control.query(`INSERT INTO ${p}group_addresses(app_id,group_id,identity_id,active) VALUES
      ('a','good',1,true),('a','left',NULL,false),('a','bad',2,true),('unclaimed','pending',NULL,true),('elsewhere','other',2,true);
      INSERT INTO ${p}user_addresses(app_id,scene,openid,identity_id,last_seen_at) VALUES
      ('a','group','ok',1,3),('a','group','mismatch',2,3),('elsewhere','group','alien',2,3);
      INSERT INTO ${p}group_members(app_id,group_id,user_id,last_active_at,removed_at) VALUES
      ('a','good','ok',10,20),('elsewhere','other','alien',30,NULL)`);
      const live = postgresIdentityDomainSources(policy);
      const audit = postgresIdentityAuditSources(policy);
      const read = async (q: string) => (await control.query<Record<string, unknown>>(q)).rows;
      assert.deepEqual(await read(`SELECT app_id FROM (${live.accounts}) a`), [{ app_id: 'a' }]);
      assert.deepEqual(await read(`SELECT openid FROM (${live.userAddresses}) u`), [
        { openid: 'ok' },
      ]);
      assert.deepEqual(
        await read(`SELECT union_openid FROM (${audit.userAddresses}) u ORDER BY openid`),
        [{ union_openid: null }, { union_openid: 'person' }],
      );
      assert.deepEqual(
        await read(
          `SELECT group_id,unbound,identity_id FROM (${audit.groupAddresses}) a ORDER BY group_id`,
        ),
        [
          { group_id: 'bad', unbound: false, identity_id: null },
          { group_id: 'good', unbound: false, identity_id: '1' },
          { group_id: 'left', unbound: true, identity_id: null },
          { group_id: 'pending', unbound: true, identity_id: null },
        ],
      );
      assert.deepEqual(await read(audit.registrations + ' ORDER BY app_id'), [
        { app_id: 'a', included: true },
        { app_id: 'elsewhere', included: false },
        { app_id: 'unclaimed', included: null },
      ]);
      assert.deepEqual(
        await read(`SELECT group_id FROM (${live.groupStates}) a ORDER BY group_id`),
        [{ group_id: 'good' }, { group_id: 'left' }],
      );
      assert.deepEqual(
        await read(`SELECT identity_id FROM (${live.groupIdentities}) g ORDER BY identity_id`),
        [{ identity_id: '1' }, { identity_id: '3' }],
      );
      assert.deepEqual(await read(live.memberActivity), [
        { app_id: 'a', group_id: 'good', user_id: 'ok', last_active_at: '10', removed_at: '20' },
      ]);
      assert.deepEqual(
        await read(`SELECT group_id FROM (${audit.groupStates}) a ORDER BY group_id`),
        [{ group_id: 'bad' }, { group_id: 'good' }, { group_id: 'left' }, { group_id: 'pending' }],
      );
      await store.transaction(async (tx) => {
        await tx.query(
          `SELECT 1 FROM (${live.groupStates}) a WHERE a.group_id='good' FOR UPDATE OF a`,
        );
        await assert.rejects(
          control.query(
            `SELECT 1 FROM ${p}group_addresses WHERE group_id='good' FOR UPDATE NOWAIT`,
          ),
          { code: '55P03' },
        );
        await control.query(
          `SELECT 1 FROM ${p}group_addresses WHERE group_id='left' FOR UPDATE NOWAIT`,
        );
        await control.query(`SELECT 1 FROM ${p}bots FOR UPDATE NOWAIT`);
      });
      await store.transaction(async (tx) => {
        await lockPostgresIdentitySnapshot(tx, schema);
        await assert.rejects(
          control.query(`BEGIN; LOCK TABLE ${p}group_members IN ROW EXCLUSIVE MODE NOWAIT`),
          { code: '55P03' },
        );
        await control.query('ROLLBACK');
      });
      await control.query(
        `BEGIN; LOCK TABLE ${p}group_members IN ROW EXCLUSIVE MODE NOWAIT; ROLLBACK`,
      );
    });
  },
);
