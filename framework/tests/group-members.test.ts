import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  Command,
  Controller,
  Ctx,
  FrameworkError,
  GroupMembers,
  GroupRoutes,
  Module,
  On,
  OnButton,
} from '../src/index.js';
import type { GroupTarget, MessageContext, QQDispatch, QQEventContext } from '../src/index.js';
import { Application } from '../src/core/application.js';
import {
  groupMembersSettings,
  AddressWrites,
  PersistentGroupMembers,
} from '../src/core/group-members.js';
import { createFixtures } from '../src/testing/fixtures.js';
import { MemoryPersistence } from '../src/testing/memory-persistence.js';
import { createMultiTestApplication } from '../src/testing/index.js';
import { SingleTestApplication } from '../src/testing/single-bot.js';
import { FakeClock } from './fake-clock.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
await test('pruning coalesces elapsed periods and drain waits for the latest cutoff', async () => {
  const clock = new FakeClock();
  const storage = new MemoryPersistence();
  const { promise, resolve } = Promise.withResolvers<void>();
  const calls: number[] = [];
  storage.pruneGroupMembers = async (cutoff) => {
    calls.push(cutoff);
    await promise;
    return 0;
  };
  const members = new PersistentGroupMembers(
    storage,
    groupMembersSettings({ ttlMs: 300, pruneIntervalMs: 60, refreshIntervalMs: 60 }),
    () => true,
    () => assert.fail(),
    new AddressWrites(),
    clock,
  );
  const initial = clock.wallTime();
  for (const step of [60, 60, 300]) {
    await clock.advance(step);
    await members.observe('app', 'g', 'u');
  }
  resolve();
  await members.drain();
  assert.deepEqual(calls, [initial - 240, initial + 120]);
});
const code = (name: string) => (error: unknown) =>
  error instanceof FrameworkError && error.code === name;

let seq = 0;
function groupMessage(
  groupId: string,
  userId: string,
  options: {
    content?: string;
    username?: string;
    mentioned?: boolean;
    memberRole?: string;
    bot?: boolean;
  } = {},
): QQDispatch {
  return {
    op: 0,
    t: options.mentioned ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE',
    d: {
      id: `gm-${++seq}`,
      group_openid: groupId,
      content: options.content ?? 'hello',
      author: {
        member_openid: userId,
        ...(options.username === undefined ? {} : { username: options.username }),
        ...(options.memberRole === undefined ? {} : { member_role: options.memberRole }),
        ...(options.bot === undefined ? {} : { bot: options.bot }),
      },
    },
  };
}

function memberRemove(
  groupId: string,
  userId: string,
  extra: Record<string, unknown> = {},
): QQDispatch {
  return {
    op: 0,
    t: 'GROUP_MEMBER_REMOVE',
    id: `rem-${++seq}`,
    d: {
      timestamp: 1784276759,
      group_openid: groupId,
      member_openid: userId,
      ...extra,
    },
  };
}

await test('groupMembersSettings validates defaults, bounds and rejects unknown or invalid options', () => {
  const defaults = groupMembersSettings();
  assert.deepEqual(defaults, {
    enabled: true,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
    refreshIntervalMs: 6 * 60 * 60 * 1000,
    pruneIntervalMs: 6 * 60 * 60 * 1000,
    maxCacheEntries: 50000,
  });
  const custom = groupMembersSettings({
    enabled: false,
    ttlMs: 1000,
    refreshIntervalMs: 0,
    pruneIntervalMs: 0,
    maxCacheEntries: 10,
  });
  assert.deepEqual(custom, {
    enabled: false,
    ttlMs: 1000,
    refreshIntervalMs: 0,
    pruneIntervalMs: 0,
    maxCacheEntries: 10,
  });
  for (const invalid of [
    { enabled: 'yes' },
    { ttlMs: 0 },
    { ttlMs: 366 * 24 * 60 * 60 * 1000 },
    { refreshIntervalMs: -1 },
    { pruneIntervalMs: -1 },
    { maxCacheEntries: 0 },
    { unknown: true },
  ]) {
    assert.throws(() => groupMembersSettings(invalid as never), code('CONFIG'));
  }
});

await test('caches group message senders by default, excludes private/button/memberRole, and supports list/get/count', async () => {
  let seenDuringCommand = 0;
  @Controller()
  class Inspect {
    constructor(private readonly members: GroupMembers) {}
    @Command('who') async who(@Ctx() ctx: MessageContext): Promise<string> {
      if (ctx.scene === 'group') seenDuringCommand = await this.members.count(ctx.target);
      return 'ok';
    }
    @OnButton('tap') tap(): void {}
  }
  @Module({ controllers: [Inspect] })
  class Root {}

  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'bot-a' }, { appId: 'bot-b' }],
  });
  await h.app.start();
  try {
    const members = h.app.get(GroupMembers);
    const groupA: GroupTarget = { scene: 'group', appId: 'bot-a', groupId: 'g1' };
    const groupB: GroupTarget = { scene: 'group', appId: 'bot-b', groupId: 'g1' };

    // Command handler sees the sender immediately; memberRole is not stored.
    await h.dispatch(
      'bot-a',
      groupMessage('g1', 'u1', {
        content: '/who',
        username: 'Alice',
        mentioned: true,
        memberRole: 'owner',
      }),
    );
    assert.equal(seenDuringCommand, 1);

    // Unhandled chat message is still cached without inflating events.accepted.
    const acceptedBefore = h.app.bots.get('bot-a').snapshot().events.accepted;
    assert.equal(
      await h.dispatch(
        'bot-a',
        groupMessage('g1', 'u2', { content: 'plain chat', username: 'Bob' }),
      ),
      'ignored',
    );
    await h.flush();
    assert.equal(h.app.bots.get('bot-a').snapshot().events.accepted, acceptedBefore);

    // Bot accounts (author.bot === true) are never cached in GroupMembers.
    assert.equal(
      await h.dispatch(
        'bot-a',
        groupMessage('g1', 'other-bot', {
          content: 'bot chatter',
          username: 'OtherBot',
          bot: true,
        }),
      ),
      'ignored',
    );
    await h.flush();
    assert.equal(await members.get(groupA, 'other-bot'), undefined);

    // Private messages and group buttons are not cached.
    await h.dispatch('bot-a', {
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      d: { id: 'pm-1', content: '/who', author: { user_openid: 'priv-user', username: 'Priv' } },
    });
    await h.dispatch('bot-a', {
      op: 0,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'btn-1',
        chat_type: 1,
        group_openid: 'g1',
        group_member_openid: 'btn-user',
        data: { resolved: { button_id: 'tap', button_data: '' } },
      },
    });

    // Different bot account stays isolated even with the same groupId/userId.
    await h.dispatch(
      'bot-b',
      groupMessage('g1', 'u1', { content: '/who', username: 'BotB-Alice' }),
    );

    assert.equal(await members.count(groupA), 2);
    assert.equal(await members.count(groupB), 1);

    const u1 = await members.get(groupA, 'u1');
    assert.ok(u1);
    assert.equal(u1.appId, 'bot-a');
    assert.equal(u1.groupId, 'g1');
    assert.equal(u1.userId, 'u1');
    assert.equal(u1.username, 'Alice');
    assert.equal('memberRole' in u1, false);
    assert.ok(Object.isFrozen(u1));

    // Username omission preserves existing username; explicit rename (including '') updates it.
    await h.dispatch('bot-a', groupMessage('g1', 'u1', { content: '/who' }));
    assert.equal((await members.get(groupA, 'u1'))?.username, 'Alice');
    await h.dispatch('bot-a', groupMessage('g1', 'u1', { content: 'hi', username: 'Alice2' }));
    await h.flush();
    assert.equal((await members.get(groupA, 'u1'))?.username, 'Alice2');
    await h.dispatch('bot-a', groupMessage('g1', 'u1', { content: 'hi', username: '' }));
    await h.flush();
    assert.equal((await members.get(groupA, 'u1'))?.username, '');

    // Pagination and deterministic ordering.
    const all = await members.list(groupA);
    assert.equal(all.length, 2);
    assert.ok(Object.isFrozen(all));
    const page1 = await members.list(groupA, { limit: 1 });
    const page2 = await members.list(groupA, { limit: 1, offset: 1 });
    assert.equal(page1.length, 1);
    assert.equal(page2.length, 1);
    assert.notEqual(page1[0]!.userId, page2[0]!.userId);

    // Invalid query arguments fail with HANDLER_CONTRACT.
    await assert.rejects(
      members.list({ scene: 'private', appId: 'bot-a', userId: 'u1' } as never),
      code('HANDLER_CONTRACT'),
    );
    await assert.rejects(members.list(groupA, { limit: 0 }), code('HANDLER_CONTRACT'));
    await assert.rejects(members.list(groupA, { offset: -1 }), code('HANDLER_CONTRACT'));
    await assert.rejects(members.get(groupA, ''), code('HANDLER_CONTRACT'));
    assert.deepEqual(h.errors, []);
  } finally {
    await h.app.close();
  }
});

await test('throttles unchanged member writes, enforces 30-day TTL and opportunistically prunes expired rows', async () => {
  const clock = new FakeClock();
  const storage = new MemoryPersistence();
  let upserts = 0;
  let prunes = 0;
  const origUpsert = storage.upsertGroupMember.bind(storage);
  const origPrune = storage.pruneGroupMembers.bind(storage);
  storage.upsertGroupMember = (...args) => {
    upserts++;
    return origUpsert(...args);
  };
  storage.pruneGroupMembers = (before) => {
    prunes++;
    return origPrune(before);
  };

  @Module({})
  class Root {}

  const DAY = 24 * 60 * 60 * 1000;
  const HOUR = 60 * 60 * 1000;
  const app = await SingleTestApplication.create(
    Root,
    {
      appId: 'app-1',
      secret: 'fixture',
      logger: quiet,
    },
    {
      clock,
      persistence: storage,
      fetch: () => Promise.resolve(Response.json({ access_token: 'tok', expires_in: 7200 })),
      transport: () => ({ start: () => Promise.resolve(), stop: () => Promise.resolve() }),
    },
  );
  await app.start();
  try {
    const members = app.get(GroupMembers);
    const target: GroupTarget = { scene: 'group', appId: 'app-1', groupId: 'g1' };
    const accept = (payload: QQDispatch) => {
      const bytes = Buffer.byteLength(JSON.stringify(payload));
      return app.execution.accept(payload, bytes);
    };

    accept(groupMessage('g1', 'u1', { username: 'Alice' }));
    await app.execution.idle();
    assert.equal(upserts, 1);

    // Repeated messages within 6 hours are throttled with zero DB writes.
    await clock.advance(HOUR);
    accept(groupMessage('g1', 'u1', { username: 'Alice' }));
    accept(groupMessage('g1', 'u1'));
    await app.execution.idle();
    assert.equal(upserts, 1);

    // After 6 hours, a new message refreshes lastActiveAt and runs opportunistic prune.
    await clock.advance(5 * HOUR);
    accept(groupMessage('g1', 'u1', { username: 'Alice' }));
    await app.execution.idle();
    assert.equal(upserts, 2);
    assert.equal(prunes, 1);
    const refreshedAt = (await members.get(target, 'u1'))!.lastActiveAt;
    assert.equal(refreshedAt, clock.wallTime());

    // Add a second user 10 days later.
    clock.jumpWall(10 * DAY);
    accept(groupMessage('g1', 'u2', { username: 'Bob' }));
    await app.execution.idle();
    assert.equal(await members.count(target), 2);
    assert.deepEqual(
      (await members.list(target)).map((m) => m.userId),
      ['u2', 'u1'],
    );

    // Jump 20 days + 1 ms more: u1 is now > 30 days old (read-time filtered immediately), u2 is still active.
    clock.jumpWall(20 * DAY + 1);
    assert.equal(await members.get(target, 'u1'), undefined);
    assert.equal(await members.count(target), 1);
    assert.deepEqual(
      (await members.list(target)).map((m) => m.userId),
      ['u2'],
    );

    // Advance monotonic clock past pruneIntervalMs and write a new member -> expired u1 is physically pruned.
    await clock.advance(6 * HOUR);
    accept(groupMessage('g1', 'u3', { username: 'Cara' }));
    await app.execution.idle();
    assert.equal(prunes, 2);
    assert.equal(await storage.getGroupMember('app-1', 'g1', 'u1', 0), undefined);
    assert.equal(await members.count(target), 2);
  } finally {
    await app.close();
  }
  assert.equal(clock.pending, 0);
});

await test('GROUP_MEMBER_REMOVE removes cached member in framework layer, invalidates throttle cache and coexists with @On', async () => {
  const observerResults: { seenUser: string | undefined; countAfterRemove: number }[] = [];
  @Controller()
  class Listener {
    constructor(private readonly members: GroupMembers) {}
    @On('GROUP_MEMBER_REMOVE')
    async onRemove(@Ctx() ctx: QQEventContext<{ group_openid: string; member_openid: string }>) {
      const target: GroupTarget = {
        scene: 'group',
        appId: ctx.appId,
        groupId: ctx.raw.d.group_openid,
      };
      const existing = await this.members.get(target, ctx.raw.d.member_openid);
      const count = await this.members.count(target);
      observerResults.push({ seenUser: existing?.userId, countAfterRemove: count });
    }
  }
  @Module({ controllers: [Listener] })
  class WithObserver {}

  // 1) With @On('GROUP_MEMBER_REMOVE'): framework removes before observer runs.
  const h1 = await createMultiTestApplication(WithObserver);
  await h1.app.start();
  try {
    const members = h1.app.get(GroupMembers);
    const target: GroupTarget = { scene: 'group', appId: 'offline-app', groupId: 'g1' };

    await h1.dispatch('offline-app', groupMessage('g1', 'u1', { username: 'Alice' }));
    await h1.dispatch('offline-app', groupMessage('g1', 'u2', { username: 'Bob' }));
    await h1.flush();
    assert.equal(await members.count(target), 2);

    await h1.dispatch('offline-app', memberRemove('g1', 'u1'));
    assert.deepEqual(observerResults, [{ seenUser: undefined, countAfterRemove: 1 }]);
    assert.equal(await members.get(target, 'u1'), undefined);

    // Rejoining user speaks immediately within refreshIntervalMs -> must be re-cached!
    await h1.dispatch('offline-app', groupMessage('g1', 'u1', { username: 'Alice' }));
    await h1.flush();
    assert.equal((await members.get(target, 'u1'))?.username, 'Alice');
    assert.equal(await members.count(target), 2);
    assert.deepEqual(h1.errors, []);
  } finally {
    await h1.app.close();
  }

  // 2) Without any @On('GROUP_MEMBER_REMOVE'): framework still removes automatically.
  @Module({})
  class NoObserver {}
  const h2 = await createMultiTestApplication(NoObserver);
  await h2.app.start();
  try {
    const members = h2.app.get(GroupMembers);
    const target: GroupTarget = { scene: 'group', appId: 'offline-app', groupId: 'g1' };

    await h2.dispatch('offline-app', groupMessage('g1', 'u1', { username: 'Alice' }));
    await h2.flush();
    assert.equal(await members.count(target), 1);

    assert.equal(await h2.dispatch('offline-app', memberRemove('g1', 'u1')), 'ignored');
    await h2.flush();
    assert.equal(await members.count(target), 0);
    assert.equal(await members.get(target, 'u1'), undefined);

    // Malformed GROUP_MEMBER_REMOVE is safely ignored without raising errors.
    assert.equal(
      await h2.dispatch('offline-app', {
        op: 0,
        t: 'GROUP_MEMBER_REMOVE',
        d: { group_openid: '' },
      }),
      'ignored',
    );
    await h2.flush();
    assert.deepEqual(h2.errors, []);
  } finally {
    await h2.app.close();
  }
});

await test('incomplete removals warn per bot without guessing the group or suppressing observers', async (t) => {
  let observed = 0;
  const warnings: string[] = [];
  @Controller()
  class Listener {
    @On('GROUP_MEMBER_REMOVE')
    removal(): void {
      observed++;
    }
  }
  @Module({ controllers: [Listener] })
  class Root {}
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'one' }, { appId: 'two' }],
    logger: {
      ...quiet,
      warn(message) {
        warnings.push(message);
      },
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const members = h.app.get(GroupMembers);
  const target: GroupTarget = { scene: 'group', appId: 'one', groupId: 'g' };
  await h.dispatch('one', groupMessage('g', 'user'));
  await h.dispatch(
    'one',
    memberRemove('', 'user', { union_group_openid: '', union_openid: 'union' }),
  );
  await h.dispatch('one', memberRemove('g', ''));
  await h.flush();
  assert.equal(await members.count(target), 1);
  assert.equal(h.app.bots.get('one').snapshot().events.skippedMemberRemovals, 2);
  assert.equal(h.app.bots.get('two').snapshot().events.skippedMemberRemovals, 0);
  assert.equal(observed, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /GROUP_MEMBER_REMOVE/);
  assert.deepEqual(h.errors, []);
});

await test('concurrent message write followed by GROUP_MEMBER_REMOVE does not resurrect removed member', async () => {
  const storage = new MemoryPersistence();
  const gate = Promise.withResolvers<void>();
  let gated = false;
  const origUpsert = storage.upsertGroupMember.bind(storage);
  storage.upsertGroupMember = async (...args) => {
    if (!gated) {
      gated = true;
      await gate.promise;
    }
    return origUpsert(...args);
  };

  @Module({})
  class Root {}
  const app = await SingleTestApplication.create(
    Root,
    { appId: 'app-1', secret: 'fixture', logger: quiet },
    {
      persistence: storage,
      fetch: () => Promise.resolve(Response.json({ access_token: 'tok', expires_in: 7200 })),
      transport: () => ({ start: () => Promise.resolve(), stop: () => Promise.resolve() }),
    },
  );
  await app.start();
  try {
    const members = app.get(GroupMembers);
    const target: GroupTarget = { scene: 'group', appId: 'app-1', groupId: 'g1' };

    const m1 = groupMessage('g1', 'u1', { username: 'Alice' });
    app.execution.accept(m1, Buffer.byteLength(JSON.stringify(m1)));
    const r1 = memberRemove('g1', 'u1');
    app.execution.accept(r1, Buffer.byteLength(JSON.stringify(r1)));

    gate.resolve();
    await app.execution.idle();
    assert.equal(await members.get(target, 'u1'), undefined);

    // Because remove invalidated throttle cache even against the earlier slow upsert, next message re-caches.
    const m2 = groupMessage('g1', 'u1', { username: 'Alice' });
    app.execution.accept(m2, Buffer.byteLength(JSON.stringify(m2)));
    await app.execution.idle();
    assert.equal((await members.get(target, 'u1'))?.username, 'Alice');
  } finally {
    await app.close();
  }
});

await test('groupMembers.enabled=false disables automatic caching and removal', async () => {
  @Module({})
  class Root {}
  const h = await createMultiTestApplication(Root, { groupMembers: { enabled: false } });
  await h.app.start();
  try {
    const members = h.app.get(GroupMembers);
    const target: GroupTarget = { scene: 'group', appId: 'offline-app', groupId: 'g1' };
    await h.dispatch('offline-app', groupMessage('g1', 'u1', { username: 'Alice' }));
    await h.flush();
    assert.equal(await members.count(target), 0);
    assert.deepEqual(await members.list(target), []);
  } finally {
    await h.app.close();
  }
});

await test('SQLite persists group members across restarts and migrates existing v1 schema to v2 cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dou-bot-members-sqlite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'members.db');

  // Seed a v1 SQLite database before starting v2 Application.
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE dou_bot_schema_version (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL
      );
      CREATE TABLE dou_bot_bots (
        app_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE dou_bot_group_addresses (
        app_id TEXT NOT NULL REFERENCES dou_bot_bots(app_id),
        group_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (app_id, group_id)
      );
      CREATE TABLE dou_bot_group_bindings (
        group_id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        FOREIGN KEY (app_id, group_id) REFERENCES dou_bot_group_addresses(app_id, group_id)
      );
      INSERT INTO dou_bot_schema_version (singleton, version) VALUES (1, 1);
      INSERT INTO dou_bot_bots (app_id) VALUES ('bot-a');
      INSERT INTO dou_bot_group_addresses (app_id, group_id) VALUES ('bot-a', 'legacy-group');
    `);
  } finally {
    legacy.close();
  }

  @Module({})
  class Root {}
  const makeApp = (clock: FakeClock) => {
    const fixtures = createFixtures({});
    return Application.create(
      Root,
      {
        database: { type: 'sqlite', path: file },
        bots: [{ appId: 'bot-a', secret: 'fixture' }],
        logger: quiet,
      },
      {
        clock,
        fetch: fixtures.fetcher,
        transport: () => ({ start: () => Promise.resolve(), stop: () => Promise.resolve() }),
      },
    );
  };

  const clock = new FakeClock();
  const app1 = await makeApp(clock);
  await app1.start();
  try {
    // Existing v1 route data survives upgrade to v2.
    assert.equal((await app1.get(GroupRoutes).resolve('legacy-group')).appId, 'bot-a');
    const target: GroupTarget = { scene: 'group', appId: 'bot-a', groupId: 'g1' };

    const msg1 = groupMessage('g1', 'u1', { username: 'Alice' });
    app1.runtime('bot-a').execution.accept(msg1, Buffer.byteLength(JSON.stringify(msg1)));
    clock.jumpWall(1000);
    const msg2 = groupMessage('g1', 'u2', { username: 'Bob' });
    app1.runtime('bot-a').execution.accept(msg2, Buffer.byteLength(JSON.stringify(msg2)));
    await app1.runtime('bot-a').execution.idle();

    assert.equal(await app1.get(GroupMembers).count(target), 2);
  } finally {
    await app1.close();
  }

  // Restart against the same SQLite file: members persist, pagination & removal work.
  const app2 = await makeApp(clock);
  await app2.start();
  try {
    const members = app2.get(GroupMembers);
    const target: GroupTarget = { scene: 'group', appId: 'bot-a', groupId: 'g1' };
    assert.deepEqual(
      (await members.list(target)).map((m) => [m.userId, m.username]),
      [
        ['u2', 'Bob'],
        ['u1', 'Alice'],
      ],
    );
    assert.deepEqual(
      (await members.list(target, { offset: 1 })).map((m) => m.userId),
      ['u1'],
    );
    const rem = memberRemove('g1', 'u2');
    app2.runtime('bot-a').execution.accept(rem, Buffer.byteLength(JSON.stringify(rem)));
    await app2.runtime('bot-a').execution.idle();
    assert.equal(await members.count(target), 1);
    assert.equal(await members.get(target, 'u2'), undefined);
    assert.equal((await members.get(target, 'u1'))?.username, 'Alice');

    // Conflicting group_id vs group_openid uses group_id consistently across message and removal.
    const conflictMsg: QQDispatch = {
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: 'gm-conflict',
        group_id: 'gid-preferred',
        group_openid: 'gopen-alias',
        content: 'hi',
        author: { member_openid: 'u-conflict', username: 'Cara' },
      },
    };
    app2
      .runtime('bot-a')
      .execution.accept(conflictMsg, Buffer.byteLength(JSON.stringify(conflictMsg)));
    await app2.runtime('bot-a').execution.idle();
    const preferredTarget: GroupTarget = {
      scene: 'group',
      appId: 'bot-a',
      groupId: 'gid-preferred',
    };
    assert.equal((await members.get(preferredTarget, 'u-conflict'))?.username, 'Cara');
    const conflictRem = memberRemove('gopen-alias', 'u-conflict', { group_id: 'gid-preferred' });
    app2
      .runtime('bot-a')
      .execution.accept(conflictRem, Buffer.byteLength(JSON.stringify(conflictRem)));
    await app2.runtime('bot-a').execution.idle();
    assert.equal(await members.get(preferredTarget, 'u-conflict'), undefined);

    // SQLite pruneGroupMembers batches deletions at 5000 rows per pass.
    await app2.store.open();
    const raw = app2.store.sqlite!.raw;
    raw.exec('BEGIN');
    const stmt = raw.prepare(
      'INSERT INTO dou_bot_group_members (app_id, group_id, user_id, username, last_active_at) VALUES (?, ?, ?, NULL, 1)',
    );
    for (let i = 0; i < 5005; i++) stmt.run('bot-a', 'g-bulk', `u-${i}`);
    raw.exec('COMMIT');
    assert.equal(await app2.store.pruneGroupMembers(10), 5000);
    assert.equal(await app2.store.pruneGroupMembers(10), 5);
  } finally {
    await app2.close();
  }
});
