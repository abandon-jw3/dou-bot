import assert from 'node:assert/strict';
import test from 'node:test';
import { migrateDatabase } from '../src/index.js';
import { PostgresDatabase, databaseSettings } from '../src/database/postgres.js';
import { postgresTest, withPostgres } from './postgres-fixture.js';
import { identityDatabase } from './identity-database.js';

await test(
  'PostgreSQL v2 compatibility, migration, concurrent identity, restart, rollback and damaged v3',
  postgresTest,
  async () => {
    await withPostgres(
      async ({ options, control }) => {
        const p = '"' + options.schema + '".';
        await control.query(`ALTER TABLE ${p}group_addresses DROP COLUMN identity_id,DROP COLUMN active,DROP COLUMN route_learned,DROP COLUMN state_changed_at,DROP COLUMN last_seen_at;
    ALTER TABLE ${p}group_members DROP COLUMN member_nickname,DROP COLUMN nickname_updated_at,DROP COLUMN removed_at;
    ALTER TABLE ${p}bots DROP COLUMN identity_domain;
    DROP TABLE ${p}user_addresses,${p}users,${p}groups;
    UPDATE ${p}schema_version SET version=2`);
        const db = () => new PostgresDatabase(databaseSettings(options), () => {});
        const legacy = db();
        try {
          await assert.rejects(legacy.open(true), { code: 'DATABASE_SCHEMA' });
          await legacy.open();
          await legacy.registerBots(['legacy']);
          await legacy.bind('legacy', 'old');
          await legacy.upsertGroupMember('legacy', 'old', 'member', 'local', Date.now());
        } finally {
          await legacy.close(Infinity);
        }
        await migrateDatabase(options);
        await control.query(`DROP INDEX ${p}idx_group_members_user`);
        await migrateDatabase(options);
        // Other parallel fixtures may drop their own schemas. Resolve only this fixture's index
        // before asking PostgreSQL for its definition, without deparsing unrelated indexes.
        const index = await control.query<{ definition: string }>(
          `SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_catalog.pg_index
           WHERE indexrelid=to_regclass($1) AND indrelid=to_regclass($2) AND indisvalid`,
          [p + 'idx_group_members_user', p + 'group_members'],
        );
        assert.equal(index.rowCount, 1);
        assert.match(index.rows[0]!.definition, /\(app_id, user_id, group_id\)$/u);
        await migrateDatabase(options);
        const current = db();
        try {
          await current.open(true);
          assert.equal((await current.lookup('old')).explicit, 'legacy');
          assert.equal(
            (await current.getGroupMember('legacy', 'old', 'member', 0))?.username,
            'local',
          );
        } finally {
          await current.close(Infinity);
        }
        await identityDatabase(options);
        assert.equal((await control.query(`SELECT * FROM ${p}users`)).rowCount, 1);
        assert.deepEqual(
          (
            await control.query(
              `SELECT union_group_openid FROM ${p}groups ORDER BY union_group_openid`,
            )
          ).rows,
          [{ union_group_openid: 'G' }, { union_group_openid: 'onboarding-union' }],
        );
        await control.query(`ALTER TABLE ${p}users DROP COLUMN username_updated_at`);
        const broken = db();
        try {
          await assert.rejects(broken.open(true), { code: 'DATABASE_SCHEMA' });
        } finally {
          await broken.close(Infinity);
        }
      },
      { max: 12 },
    );
  },
);
