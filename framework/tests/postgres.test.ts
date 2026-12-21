import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { Pool } from 'pg';
import {
  Database,
  GroupMembers,
  GroupRoutes,
  MessageSender,
  Module,
  Controller,
  Command,
  migrateDatabase,
  postgresGroupMemberProfiles,
  FrameworkError,
} from '../src/index.js';
import type { DatabaseOptions, GroupTarget } from '../src/index.js';
import { Application } from '../src/core/application.js';
import { PostgresDatabase, databaseSettings, poolConfig } from '../src/database/postgres.js';
import { createFixtures } from '../src/testing/fixtures.js';
import { FakeClock } from './fake-clock.js';
import { errorCode as code, noopTransport, silentLogger, until } from './helpers.js';

const present = ['HOST', 'USER', 'NAME'].every((key) =>
  Boolean(process.env[`TEST_DATABASE_${key}`]),
);
const required = process.env.DOUBOT_REQUIRE_TEST_DATABASE === '1';

await test('PostgreSQL connection failures are not reported as schema migration failures', async () => {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const store = new PostgresDatabase(
    databaseSettings({
      host: '127.0.0.1',
      port: (server.address() as AddressInfo).port,
      user: 'fixture',
      password: '',
      database: 'fixture',
      connectionTimeoutMs: 1000,
    }),
    () => {},
  );
  try {
    await assert.rejects(store.open(), code('DATABASE'));
  } finally {
    await store.close(Infinity);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

await test(
  'PostgreSQL shutdown deadline cancels a connection still waiting for its handshake',
  { timeout: 5000 },
  async () => {
    for (const ssl of [false, true]) {
      let peer: Socket | undefined;
      let packets = 0;
      let handshakeWaiting = false;
      const server = createServer((socket) => {
        peer = socket;
        socket.on('data', () => {
          packets++;
          if (ssl && packets === 1) socket.write('S');
          else handshakeWaiting = true;
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const store = new PostgresDatabase(
        databaseSettings({
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
          user: 'fixture',
          password: '',
          database: 'fixture',
          connectionTimeoutMs: 3000,
          ssl,
        }),
        () => {},
      );
      const opening = store.open().catch((error: unknown) => error);
      try {
        await until(() => handshakeWaiting);
        await assert.rejects(store.close(performance.now() + 10), code('SHUTDOWN_TIMEOUT'));
        await until(() => peer!.destroyed, 500);
        assert.ok((await opening) instanceof FrameworkError);
        assert.equal(store.pool.totalCount, 0);
      } finally {
        peer?.destroy();
        await opening;
        await store.close(Infinity).catch(() => {});
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  },
);

await test('PostgreSQL options reject unsafe identifiers, preserve empty passwords and have bounded defaults', () => {
  const input = { host: 'localhost', user: 'fixture', password: '', database: 'fixture' };
  const config = databaseSettings(input);
  assert.equal(config.schema, 'dou_bot');
  assert.equal(config.max, 25);
  assert.equal(config.connectionTimeoutMs, 5000);
  assert.equal(config.statementTimeoutMs, 10000);
  assert.equal(config.idleTimeoutMs, 30000);
  const previous = process.env.PGPASSWORD;
  process.env.PGPASSWORD = 'must-not-be-used';
  try {
    const password = poolConfig(config).password;
    assert.equal(typeof password, 'function');
    assert.equal((password as () => string)(), '');
  } finally {
    if (previous === undefined) delete process.env.PGPASSWORD;
    else process.env.PGPASSWORD = previous;
  }
  for (const schema of ['a.b', 'x"; DROP SCHEMA public', '', 'a'.repeat(64)])
    assert.throws(() => databaseSettings({ ...input, schema }), code('CONFIG'));
  assert.throws(() => databaseSettings({ ...input, statementTimeoutMs: 0 }), code('CONFIG'));
});

await test(
  'real PostgreSQL migration, routing, restart, transactions and concurrent observations',
  { skip: !present && !required, timeout: 60000 },
  async () => {
    assert.ok(
      present,
      'Set dedicated TEST_DATABASE_HOST, USER and NAME. No business DATABASE_* fallback is allowed.',
    );
    const schema = `dou_bot_test_${randomUUID().replaceAll('-', '')}`;
    const database: DatabaseOptions = {
      host: process.env.TEST_DATABASE_HOST!,
      user: process.env.TEST_DATABASE_USER!,
      database: process.env.TEST_DATABASE_NAME!,
      password: process.env.TEST_DATABASE_PASSWORD ?? '',
      port: Number(process.env.TEST_DATABASE_PORT ?? 5432),
      ssl: process.env.TEST_DATABASE_SSL === 'true',
      schema,
      max: 4,
      connectionTimeoutMs: 5000,
      statementTimeoutMs: 5000,
    };
    const cleanup = new Pool(poolConfig(databaseSettings(database)));
    cleanup.on('error', () => {});
    const stores: PostgresDatabase[] = [];
    const apps: Application[] = [];
    const fixture = createFixtures({});
    @Controller()
    class Commands {
      @Command('ping') ping() {
        return 'pong';
      }
    }
    @Module({ controllers: [Commands] })
    class Root {}
    const options = {
      database,
      bots: [
        { appId: 'a', secret: 'test-a' },
        { appId: 'b', secret: 'test-b' },
      ],
      logger: silentLogger,
    };
    const ports = {
      fetch: fixture.fetcher,
      transport: noopTransport,
    };
    try {
      const missing = new PostgresDatabase(databaseSettings(database), () => {});
      stores.push(missing);
      await assert.rejects(missing.open(), code('DATABASE_SCHEMA'));
      await missing.close(Infinity);
      await Promise.all([migrateDatabase(database), migrateDatabase(database)]);
      await migrateDatabase(database);
      const app = await Application.create(Root, options, ports);
      apps.push(app);
      await app.start();
      const db = app.get(Database);
      const routes = app.get(GroupRoutes);
      assert.equal(db.pool, app.store.database!.pool);
      await Promise.all(Array.from({ length: 30 }, () => app.store.observe('a', 'ga')));
      await app.store.observe('b', 'gb');
      assert.equal((await routes.list('ga')).length, 1);
      assert.equal((await routes.resolve('ga')).appId, 'a');
      assert.equal((await routes.resolve('gb')).appId, 'b');
      await app.store.observe('b', 'ga');
      await assert.rejects(routes.resolve('ga'), code('ROUTE_AMBIGUOUS'));
      await routes.bind({ scene: 'group', appId: 'a', groupId: 'ga' });
      assert.equal((await routes.resolve('ga')).appId, 'a');
      // Business migrations are explicit and remain outside framework-managed tables.
      await db.query(postgresGroupMemberProfiles(schema) + ' LIMIT 1');
      await db.query(`CREATE TABLE "${schema}".business_fixture (id integer PRIMARY KEY)`);
      await assert.rejects(
        db.transaction(async (client) => {
          await client.query(`INSERT INTO "${schema}".business_fixture VALUES (1)`);
          throw new Error('rollback');
        }),
        /rollback/,
      );
      assert.equal((await db.query(`SELECT * FROM "${schema}".business_fixture`)).rows.length, 0);
      await db.transaction(async (client) => {
        await client.query(`INSERT INTO "${schema}".business_fixture VALUES (2)`);
      });
      await app.close();
      const resumed = await Application.create(Root, options, ports);
      apps.push(resumed);
      await resumed.start();
      assert.equal((await resumed.get(GroupRoutes).resolve('ga')).appId, 'a');
      await resumed.get(MessageSender).sendMessage({ scene: 'group', groupId: 'ga' }, 'persisted');
      assert.equal(fixture.botMessages.at(-1)?.appId, 'a');
      await resumed.get(GroupRoutes).unbind('ga');
      await assert.rejects(resumed.get(GroupRoutes).resolve('ga'), code('ROUTE_AMBIGUOUS'));
      await resumed.close();
      // Schema incompatibility is fatal rather than an automatic mutation or memory fallback.
      await cleanup.query(`UPDATE "${schema}".schema_version SET version=999`);
      const incompatible = await Application.create(Root, options, ports);
      apps.push(incompatible);
      await assert.rejects(incompatible.start(), code('DATABASE_SCHEMA'));
      assert.equal(incompatible.status, 'failed');
    } finally {
      for (const app of apps) await app.close().catch(() => {});
      for (const store of stores) await store.close(Infinity).catch(() => {});
      // The random test schema is the only deletion target.
      await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await cleanup.end();
    }
  },
);

await test(
  'PostgreSQL close waits for a borrowed ORM connection, then rejects new framework queries',
  { skip: !present && !required, timeout: 15000 },
  async () => {
    assert.ok(present, 'Configure dedicated TEST_DATABASE_HOST, USER and NAME');
    const schema = `dou_bot_test_${randomUUID().replaceAll('-', '')}`;
    const options: DatabaseOptions = {
      host: process.env.TEST_DATABASE_HOST!,
      user: process.env.TEST_DATABASE_USER!,
      database: process.env.TEST_DATABASE_NAME!,
      password: process.env.TEST_DATABASE_PASSWORD ?? '',
      port: Number(process.env.TEST_DATABASE_PORT ?? 5432),
      ssl: process.env.TEST_DATABASE_SSL === 'true',
      schema,
    };
    const cleanup = new Pool(poolConfig(databaseSettings(options)));
    cleanup.on('error', () => {});
    await migrateDatabase(options);
    const store = new PostgresDatabase(databaseSettings(options), () => {});
    try {
      await store.open();
      const client = await store.pool.connect();
      const release = Promise.withResolvers<void>();
      let closed = false;
      const closing = store.close(performance.now() + 3000).then(() => {
        closed = true;
      });
      await Promise.resolve();
      assert.equal(closed, false);
      release.resolve();
      await release.promise;
      client.release();
      await closing;
      await assert.rejects(store.query('SELECT 1'), code('INVALID_STATE'));
    } finally {
      await store.close(Infinity).catch(() => {});
      await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await cleanup.end();
    }
  },
);

await test(
  'PostgreSQL migrates v1 schema to v3 and persists, removes, expires and prunes GroupMembers',
  { skip: !present && !required, timeout: 15000 },
  async () => {
    assert.ok(present, 'Configure dedicated TEST_DATABASE_HOST, USER and NAME');
    const schema = `dou_bot_test_${randomUUID().replaceAll('-', '')}`;
    const database: DatabaseOptions = {
      host: process.env.TEST_DATABASE_HOST!,
      user: process.env.TEST_DATABASE_USER!,
      database: process.env.TEST_DATABASE_NAME!,
      password: process.env.TEST_DATABASE_PASSWORD ?? '',
      port: Number(process.env.TEST_DATABASE_PORT ?? 5432),
      ssl: process.env.TEST_DATABASE_SSL === 'true',
      schema,
    };
    const cleanup = new Pool(poolConfig(databaseSettings(database)));
    cleanup.on('error', () => {});
    const apps: Application[] = [];
    try {
      // Seed a legacy v1 schema before upgrading to v3.
      await cleanup.query(`CREATE SCHEMA "${schema}"`);
      await cleanup.query(
        `CREATE TABLE "${schema}".schema_version (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), version integer NOT NULL)`,
      );
      await cleanup.query(
        `CREATE TABLE "${schema}".bots (app_id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())`,
      );
      await cleanup.query(
        `CREATE TABLE "${schema}".group_addresses (app_id text NOT NULL REFERENCES "${schema}".bots(app_id), group_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(app_id,group_id))`,
      );
      await cleanup.query(
        `CREATE TABLE "${schema}".group_bindings (group_id text PRIMARY KEY, app_id text NOT NULL, FOREIGN KEY(app_id,group_id) REFERENCES "${schema}".group_addresses(app_id,group_id))`,
      );
      await cleanup.query(`INSERT INTO "${schema}".schema_version (version) VALUES (1)`);
      await cleanup.query(`INSERT INTO "${schema}".bots (app_id) VALUES ('a')`);
      await cleanup.query(
        `INSERT INTO "${schema}".group_addresses (app_id, group_id) VALUES ('a', 'legacy-g')`,
      );

      // Opening an unmigrated v1 schema must fail with DATABASE_SCHEMA.
      const unmigrated = new PostgresDatabase(databaseSettings(database), () => {});
      await assert.rejects(unmigrated.open(), code('DATABASE_SCHEMA'));
      await unmigrated.close(Infinity);

      // Incremental v1 -> v3 migration is idempotent and preserves existing v1 rows.
      await migrateDatabase(database);
      await migrateDatabase(database);

      @Module({})
      class Root {}
      const clock = new FakeClock();
      const fixture = createFixtures({});
      const app = await Application.create(
        Root,
        {
          database,
          bots: [{ appId: 'a', secret: 'fixture' }],
          logger: silentLogger,
        },
        {
          clock,
          fetch: fixture.fetcher,
          transport: noopTransport,
        },
      );
      apps.push(app);
      await app.start();
      assert.equal((await app.get(GroupRoutes).resolve('legacy-g')).appId, 'a');

      const members = app.get(GroupMembers);
      const target: GroupTarget = { scene: 'group', appId: 'a', groupId: 'g1' };
      const accept = (payload: unknown) =>
        app.runtime('a').execution.accept(payload, Buffer.byteLength(JSON.stringify(payload)));

      accept({
        op: 0,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'm1',
          group_openid: 'g1',
          content: 'hi',
          author: { member_openid: 'u1', username: 'Alice' },
        },
      });
      clock.jumpWall(1000);
      accept({
        op: 0,
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: {
          id: 'm2',
          group_openid: 'g1',
          content: 'hi',
          author: { member_openid: 'u2', username: 'Bob' },
        },
      });
      await app.runtime('a').execution.idle();

      assert.equal(await members.count(target), 2);
      const listed = await members.list(target);
      assert.deepEqual(
        listed.map((m) => [m.userId, m.username, typeof m.lastActiveAt]),
        [
          ['u2', 'Bob', 'number'],
          ['u1', 'Alice', 'number'],
        ],
      );
      assert.deepEqual(
        (await members.list(target, { limit: 1, offset: 1 })).map((m) => m.userId),
        ['u1'],
      );

      // Username omission preserves existing username via COALESCE; explicit '' updates it.
      await clock.advance(6 * 60 * 60 * 1000);
      accept({
        op: 0,
        t: 'GROUP_MESSAGE_CREATE',
        d: { id: 'm3', group_openid: 'g1', content: 'hi', author: { member_openid: 'u1' } },
      });
      await app.runtime('a').execution.idle();
      assert.equal((await members.get(target, 'u1'))?.username, 'Alice');

      // GROUP_MEMBER_REMOVE removes u2 from PostgreSQL immediately.
      accept({
        op: 0,
        t: 'GROUP_MEMBER_REMOVE',
        id: 'rem-pg-1',
        d: { timestamp: 1784276759, group_openid: 'g1', member_openid: 'u2' },
      });
      await app.runtime('a').execution.idle();
      assert.equal(await members.get(target, 'u2'), undefined);
      assert.equal(await members.count(target), 1);

      // Jump past 30 days: u1 expires on read and is physically pruned on next write after pruneIntervalMs.
      clock.jumpWall(30 * 24 * 60 * 60 * 1000 + 1);
      assert.equal(await members.count(target), 0);
      assert.equal(await members.get(target, 'u1'), undefined);
      await clock.advance(6 * 60 * 60 * 1000);
      accept({
        op: 0,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'm4',
          group_openid: 'g1',
          content: 'hi',
          author: { member_openid: 'u3', username: '' },
        },
      });
      await app.runtime('a').execution.idle();
      assert.equal((await members.get(target, 'u3'))?.username, '');
      // Close drains background pruning before inspecting raw PostgreSQL rows.
      await app.close();
      const rawRows = await cleanup.query<{ user_id: string }>(
        `SELECT user_id FROM "${schema}".group_members ORDER BY user_id`,
      );
      assert.deepEqual(rawRows.rows, [{ user_id: 'u3' }]);
    } finally {
      for (const app of apps) await app.close().catch(() => {});
      await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await cleanup.end();
    }
  },
);
