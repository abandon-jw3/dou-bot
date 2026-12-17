import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { migrateDatabase } from '../src/index.js';
import { SqlitePersistence, sqliteSettings } from '../src/database/sqlite.js';
import { identityDatabase } from './identity-database.js';

for (const version of [1, 2]) {
  await test('SQLite upgrades legacy v' + version + ' and validates identity schema', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'sdk-id-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'identity.db');
    const options = { type: 'sqlite' as const, path, autoMigrate: false };
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE dou_bot_schema_version(singleton INTEGER PRIMARY KEY,version INTEGER);
   INSERT INTO dou_bot_schema_version VALUES (1,${version});
   CREATE TABLE dou_bot_bots(app_id TEXT PRIMARY KEY);
   INSERT INTO dou_bot_bots VALUES ('legacy');
   CREATE TABLE dou_bot_group_addresses(app_id TEXT,group_id TEXT,PRIMARY KEY(app_id,group_id));
   CREATE TABLE dou_bot_group_bindings(group_id TEXT PRIMARY KEY,app_id TEXT);
   INSERT INTO dou_bot_group_addresses VALUES ('legacy','old');
   INSERT INTO dou_bot_group_bindings VALUES ('old','legacy');`);
    if (version === 2)
      db.exec(`CREATE TABLE dou_bot_group_members(app_id TEXT,group_id TEXT,user_id TEXT,username TEXT,last_active_at INTEGER,PRIMARY KEY(app_id,group_id,user_id));
    INSERT INTO dou_bot_group_members VALUES ('legacy','old','member','local',10)`);
    db.close();
    const legacy = new SqlitePersistence(sqliteSettings(options));
    await assert.rejects(legacy.open(true), { code: 'DATABASE_SCHEMA' });
    if (version === 1) await assert.rejects(legacy.open(), { code: 'DATABASE_SCHEMA' });
    else {
      await legacy.open();
      assert.equal((await legacy.lookup('old')).explicit, 'legacy');
    }
    await legacy.close();
    await migrateDatabase(options);
    await migrateDatabase(options);
    const current = new SqlitePersistence(sqliteSettings(options));
    await current.open(true);
    assert.equal((await current.lookup('old')).explicit, 'legacy');
    if (version === 2)
      assert.equal((await current.getGroupMember('legacy', 'old', 'member', 0))?.username, 'local');
    await current.close();
    await identityDatabase(options);
    const damaged = new DatabaseSync(path);
    assert.equal(damaged.prepare('SELECT count(*) AS n FROM dou_bot_users').get()?.n, 1);
    damaged.exec('ALTER TABLE dou_bot_users DROP COLUMN username_updated_at');
    damaged.close();
    const broken = new SqlitePersistence(sqliteSettings(options));
    await assert.rejects(broken.open(true), { code: 'DATABASE_SCHEMA' });
    await broken.close();
  });
}
