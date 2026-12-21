import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  Command,
  Controller,
  Database,
  GroupRoutes,
  Injectable,
  Module,
  SqliteDatabase,
  migrateDatabase,
  inspectFrameworkSchema,
  postgresGroupMemberProfiles,
} from '../src/index.js';
import type { SqliteDatabaseOptions } from '../src/index.js';
import { Application } from '../src/core/application.js';
import { resolveDatabaseSettings } from '../src/database/index.js';
import { createFixtures } from '../src/testing/fixtures.js';
import { createMultiTestApplication, createTestApplication } from '../src/testing/index.js';
import { errorCode as code, noopTransport, silentLogger } from './helpers.js';

await test('SQLite configuration validates path, busyTimeoutMs, wal, autoMigrate and rejects mixed fields', () => {
  const defaults = resolveDatabaseSettings({ type: 'sqlite', path: ' ./data/bot.db ' });
  assert.deepEqual(defaults, {
    type: 'sqlite',
    path: './data/bot.db',
    busyTimeoutMs: 5000,
    wal: true,
    autoMigrate: true,
  });
  const custom = resolveDatabaseSettings({
    type: 'sqlite',
    path: ':memory:',
    busyTimeoutMs: 1000,
    wal: false,
    autoMigrate: false,
  });
  assert.deepEqual(custom, {
    type: 'sqlite',
    path: ':memory:',
    busyTimeoutMs: 1000,
    wal: false,
    autoMigrate: false,
  });
  for (const invalid of [
    { type: 'sqlite', path: '' },
    { type: 'sqlite', path: '   ' },
    { type: 'sqlite', path: 'bad\npath.db' },
    { type: 'sqlite', path: ':memory:', busyTimeoutMs: 0 },
    { type: 'sqlite', path: ':memory:', wal: 'yes' },
    { type: 'sqlite', path: ':memory:', autoMigrate: 1 },
    { type: 'sqlite', path: ':memory:', host: '127.0.0.1' },
    { type: 'mysql', host: '127.0.0.1', user: 'u', password: '', database: 'd' },
  ]) {
    assert.throws(() => resolveDatabaseSettings(invalid as SqliteDatabaseOptions), code('CONFIG'));
  }
});

await test('SQLite explicit migrateDatabase creates parent directories, is idempotent and detects schema version mismatch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dou-bot-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested', 'bot.db');

  await migrateDatabase({ type: 'sqlite', path: file });
  await migrateDatabase({ type: 'sqlite', path: file });

  const db = new DatabaseSync(file);
  try {
    const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(mode.journal_mode.toLowerCase(), 'wal');
    db.prepare('UPDATE dou_bot_schema_version SET version = 99 WHERE singleton = 1').run();
  } finally {
    db.close();
  }
  await assert.rejects(migrateDatabase({ type: 'sqlite', path: file }), code('DATABASE_SCHEMA'));
});

await test('SQLite file persistence preserves multi-bot GroupRoutes across restarts and enforces autoMigrate=false', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dou-bot-sqlite-app-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'app.db');

  @Injectable()
  class Profiles {
    constructor(readonly sqlite: SqliteDatabase) {}
    onModuleInit(): void {
      this.sqlite.raw.exec(
        'CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, value TEXT NOT NULL)',
      );
    }
    save(id: string, value: string): void {
      this.sqlite.transaction((db) => {
        db.prepare(
          'INSERT INTO profiles (id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value',
        ).run(id, value);
      });
    }
    read(id: string): string | undefined {
      const row = this.sqlite.raw.prepare('SELECT value FROM profiles WHERE id = ?').get(id) as
        { value: string } | undefined;
      return row?.value;
    }
  }
  @Controller()
  class Commands {
    constructor(readonly profiles: Profiles) {}
    @Command('ping') ping(): string {
      return 'pong';
    }
  }
  @Module({ providers: [Profiles], controllers: [Commands] })
  class Root {}

  const fixtures = createFixtures({});
  const makeApp = (autoMigrate: boolean) =>
    Application.create(
      Root,
      {
        database: { type: 'sqlite', path: file, autoMigrate },
        bots: [
          { appId: 'a', secret: 'secret-a' },
          { appId: 'b', secret: 'secret-b' },
        ],
        logger: silentLogger,
      },
      {
        fetch: fixtures.fetcher,
        transport: noopTransport,
      },
    );

  // autoMigrate=false rejects before explicit migration.
  const strict = await makeApp(false);
  await assert.rejects(strict.start(), code('DATABASE_SCHEMA'));
  await strict.close();

  // autoMigrate=true initializes framework tables and runs business queries.
  const first = await makeApp(true);
  await first.start();
  try {
    assert.deepEqual(first.snapshot().database, { total: 1, idle: 1, waiting: 0 });
    const routes = first.get(GroupRoutes);
    await routes.bind({ appId: 'b', scene: 'group', groupId: 'g-1' });
    assert.equal((await routes.resolve('g-1')).appId, 'b');
    first.get(Profiles).save('k1', 'v1');
    assert.equal(first.get(Profiles).read('k1'), 'v1');
  } finally {
    await first.close();
  }
  assert.deepEqual(first.snapshot().database, { total: 0, idle: 0, waiting: 0 });

  // Restart with autoMigrate=false reads persisted routes and business rows.
  const second = await makeApp(false);
  await second.start();
  try {
    const routes = second.get(GroupRoutes);
    assert.equal((await routes.resolve('g-1')).appId, 'b');
    assert.deepEqual(await routes.list('g-1'), [{ appId: 'b', scene: 'group', groupId: 'g-1' }]);
    await routes.unbind('g-1');
    assert.equal((await routes.resolve('g-1')).appId, 'b');
    assert.equal(second.get(Profiles).read('k1'), 'v1');
  } finally {
    await second.close();
  }
});

await test('SQLite transaction rolls back errors, supports nested savepoints and rejects async callbacks', async () => {
  @Module({})
  class Root {}
  const fixtures = createFixtures({});
  const app = await Application.create(
    Root,
    {
      database: { type: 'sqlite', path: ':memory:' },
      bots: [{ appId: 'a', secret: 'secret-a' }],
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    },
    {
      fetch: fixtures.fetcher,
      transport: () => ({ start: () => Promise.resolve(), stop: () => Promise.resolve() }),
    },
  );
  await app.start();
  try {
    const sqlite = app.get(SqliteDatabase);
    sqlite.raw.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');

    assert.throws(() => {
      sqlite.transaction((db) => {
        db.prepare('INSERT INTO items (id) VALUES (?)').run('rolled-back');
        throw new Error('fail');
      });
    }, /fail/);
    assert.equal(sqlite.raw.prepare('SELECT COUNT(*) AS n FROM items').get()!.n, 0);

    // Nested transaction uses SAVEPOINT so inner rollback preserves outer work.
    sqlite.transaction((db) => {
      db.prepare('INSERT INTO items (id) VALUES (?)').run('outer');
      assert.throws(() => {
        sqlite.transaction((inner) => {
          inner.prepare('INSERT INTO items (id) VALUES (?)').run('inner');
          throw new Error('inner-fail');
        });
      }, /inner-fail/);
    });
    assert.deepEqual(
      (sqlite.raw.prepare('SELECT id FROM items').all() as { id: string }[]).map((r) => r.id),
      ['outer'],
    );

    // Async callback is rejected and rolled back immediately.
    assert.throws(
      () =>
        sqlite.transaction((db) => {
          db.prepare('INSERT INTO items (id) VALUES (?)').run('async-bad');
          return Promise.resolve('nope');
        }),
      code('HANDLER_CONTRACT'),
    );
    assert.equal(sqlite.raw.prepare('SELECT COUNT(*) AS n FROM items').get()!.n, 1);
  } finally {
    await app.close();
  }
  assert.throws(() => app.get(SqliteDatabase).raw, code('INVALID_STATE'));
});

await test('PostgreSQL Database token is unavailable in SQLite mode and vice versa', async () => {
  @Injectable()
  class NeedsPg {
    constructor(readonly db: Database) {}
  }
  @Module({ providers: [NeedsPg] })
  class PgRoot {}
  const fixtures = createFixtures({});
  await assert.rejects(
    Application.create(
      PgRoot,
      {
        database: { type: 'sqlite', path: ':memory:' },
        bots: [{ appId: 'a', secret: 's' }],
        logger: silentLogger,
      },
      {
        fetch: fixtures.fetcher,
        transport: noopTransport,
      },
    ),
    code('DEPENDENCY'),
  );

  @Injectable()
  class NeedsSqlite {
    constructor(readonly db: SqliteDatabase) {}
  }
  @Module({ providers: [NeedsSqlite] })
  class SqliteRoot {}
  await assert.rejects(
    Application.create(
      SqliteRoot,
      {
        database: { host: '127.0.0.1', user: 'u', password: '', database: 'd' },
        bots: [{ appId: 'a', secret: 's' }],
        logger: silentLogger,
      },
      {
        fetch: fixtures.fetcher,
        transport: noopTransport,
      },
    ),
    code('DEPENDENCY'),
  );
});

await test('createTestApplication and createMultiTestApplication provide lazy :memory: SqliteDatabase', async (t) => {
  @Injectable()
  class Repo {
    constructor(readonly sqlite: SqliteDatabase) {}
    onModuleInit(): void {
      this.sqlite.raw.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    }
    set(k: string, v: string): void {
      this.sqlite.transaction((db) => {
        db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(k, v);
      });
    }
    get(k: string): string | undefined {
      return (this.sqlite.raw.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string })?.v;
    }
  }
  @Module({ providers: [Repo] })
  class Root {}

  const single = await createTestApplication(Root);
  t.after(() => single.app.close());
  await single.app.start();
  single.app.get(Repo).set('a', '1');
  assert.equal(single.app.get(Repo).get('a'), '1');
  assert.equal(single.app.get(SqliteDatabase).path, ':memory:');

  const multi = await createMultiTestApplication(Root);
  t.after(() => multi.app.close());
  await multi.app.start();
  assert.equal(multi.app.get(Repo).get('a'), undefined);
});

await test('SQLite PRAGMA initialization errors close the just-opened database', async (t) => {
  const opened: DatabaseSync[] = [];
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync) {
    opened.push(this);
    throw new Error('mock pragma failure');
  });
  await assert.rejects(migrateDatabase({ type: 'sqlite', path: ':memory:' }), code('DATABASE'));
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.isOpen, false);
});

await test('public schema inspection checks version, required columns and validated projection names', async (t) => {
  const empty = { schema: 'test', version: 0, tables: [], columns: [] };
  assert.equal(inspectFrameworkSchema(empty), 'empty');
  assert.equal(inspectFrameworkSchema({ ...empty, version: 4 }), 'blocked');
  const v1 = {
    schema: 'test',
    version: 1,
    tables: ['test.schema_version', 'test.bots', 'test.group_addresses', 'test.group_bindings'],
    columns: [
      'bots.app_id',
      'group_addresses.app_id',
      'group_addresses.group_id',
      'group_bindings.app_id',
      'group_bindings.group_id',
    ],
  };
  assert.equal(inspectFrameworkSchema(v1), 'pending');
  assert.equal(inspectFrameworkSchema({ ...v1, columns: v1.columns.slice(1) }), 'blocked');
  @Module({})
  class Root {}
  const h = await createMultiTestApplication(Root, {
    identity: { enabled: true, domain: 'shared' },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const db = h.app.get(SqliteDatabase).raw;
  const rows = db
    .prepare(
      "SELECT s.name AS tbl, c.name AS col FROM sqlite_schema s JOIN pragma_table_info(s.name) c WHERE s.type='table' AND s.name LIKE 'dou_bot_%'",
    )
    .all();
  const tables = rows.map((r) => 'test.' + String(r.tbl).slice(8));
  const columns = rows.map((r) => String(r.tbl).slice(8) + '.' + String(r.col));
  assert.equal(inspectFrameworkSchema({ schema: 'test', version: 3, tables, columns }), 'ready');
  for (const schema of [true, undefined, null, {}, 'bad schema'])
    assert.throws(() => postgresGroupMemberProfiles(schema as never), { code: 'CONFIG' });
  assert.match(postgresGroupMemberProfiles('safe_schema'), /"safe_schema"\.group_members/);
});
