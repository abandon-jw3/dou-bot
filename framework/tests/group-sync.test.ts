import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  GroupSyncModule,
  GroupSyncService,
  Module,
  QQApiError,
  groupPermissionView,
  mergeGroupPermissions,
  needsGroupPermissionSnapshot,
  verifyGroupIdentity,
  type BotManager,
  type GroupBotState,
  type GroupPermissionState,
  type GroupPermissionPatch,
  type GroupSyncObservation,
  type GroupTarget,
  type QQClient,
} from '../src/index.js';
import { createMultiTestApplication } from '../src/testing/index.js';

const target: GroupTarget = { scene: 'group', appId: 'a', groupId: 'g' };
const admin: GroupBotState = {
  allowProactiveMsg: true,
  memberRole: 'admin',
  recvMsgSetting: 'all',
  adminPermissions: [
    { permission: 'at_all_members', groupAuthorized: true },
    { permission: 'remove_member', groupAuthorized: true },
    { permission: 'recall_others_message', groupAuthorized: false },
  ],
};
const details = { key: 'first', sources: [target] };
const bots = (client: Partial<QQClient>): Pick<BotManager, 'get'> => ({
  get: (appId) => ({ appId, status: 'running', client }) as ReturnType<BotManager['get']>,
});
const display = (state: GroupPermissionState) => groupPermissionView(state, null, 0, false);

@Module({ imports: [GroupSyncModule] })
class Root {}
@Module({})
class WithoutSync {}

await test('only an explicitly imported module observes membership, role, proactive and receive events', async (t) => {
  const plain = await createMultiTestApplication(WithoutSync, { bots: [{ appId: 'a' }] });
  t.after(() => plain.app.close());
  await plain.app.start();
  assert.throws(() => plain.app.get(GroupSyncService));
  const calls: string[] = [];
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }, { appId: 'b' }],
    respond({ url }) {
      if (!url.pathname.endsWith('/bot_state')) return;
      calls.push(url.pathname);
      return Response.json({
        allow_proactive_msg: true,
        member_role: 'member',
        recv_msg_setting: 'all',
      });
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const sync = h.app.get(GroupSyncService, { module: GroupSyncModule });
  const data = { group_openid: 'g', timestamp: Math.floor(Date.now() / 1000) - 2 };
  const dispatch = (t: string, fields: Record<string, unknown>) =>
    h.dispatch('a', { op: 0, t, d: { ...data, ...fields } });
  await dispatch('GROUP_ADD_ROBOT', { group_id: 'another' });
  await dispatch('GROUP_BOT_PERMISSION_CHANGE', {
    changes: [null, { permission: 'remove_member', enabled: 'yes' }],
  });
  await dispatch('GROUP_BOT_RECV_SCOPE_CHANGE', { timestamp: Date.now(), recv_msg_setting: 'all' });
  await sync.drain();
  assert.equal(calls.length, 0);
  await dispatch('GROUP_ADD_ROBOT', {});
  await sync.drain();
  assert.equal((await sync.permissions(target)).role, 'member');
  assert.deepEqual(calls, ['/v2/groups/g/bot_state']);
  // A role event sent before the latest query must not resurrect old admin grants.
  await dispatch('GROUP_MEMBER_ROLE_CHANGE', {
    member_role: 'admin',
    admin_permissions: [{ permission: 'remove_member', group_authorized: true }],
  });
  await dispatch('GROUP_BOT_PERMISSION_CHANGE', {
    changes: [{ permission: 'at_all_members', enabled: true }],
  });
  const timestamp = Math.floor(Date.now() / 1000);
  await dispatch('GROUP_BOT_PROACTIVE_MSG_CHANGE', { timestamp, allow_proactive_msg: false });
  await dispatch('GROUP_BOT_RECV_SCOPE_CHANGE', { timestamp, recv_msg_setting: 'only_mention' });
  const current = await sync.permissions(target);
  assert.equal(current.role, 'member');
  assert.equal(current.removeMember, null);
  assert.equal(current.atAllMembers, null);
  assert.equal(current.proactive, false);
  assert.equal(current.receive, 'only_mention');
  assert.equal(calls.length, 1);
  await dispatch('GROUP_DEL_ROBOT', { timestamp });
  await sync.drain();
  assert.equal(calls.length, 1);
  assert.equal(h.errors.length, 0);
});

await test('display results share only matching entrance revisions and never count as fresh identity evidence', async (t) => {
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const manager = bots({
    async getGroupInfo(id) {
      calls.push(id);
      await gate.promise;
      return {
        groupOpenId: id,
        groupName: 'Visible',
        memberCount: 5,
        ownerOpenId: 'hidden',
        unionGroupOpenId: 'a'.repeat(32),
      };
    },
  });
  const sync = new GroupSyncService(manager);
  t.after(() => sync.onModuleDestroy());
  const abort = new AbortController();
  const first = sync.loadGroupDetails([details], abort.signal);
  const other = sync.loadGroupDetails([{ ...details, key: 'second' }]);
  abort.abort();
  assert.equal((await first).values.size, 0);
  gate.resolve();
  assert.deepEqual((await other).values.get('second'), { groupName: 'Visible', memberCount: 5 });
  assert.equal((await sync.loadGroupDetails([details])).waited, false);
  assert.equal(calls.length, 1);
  const proof = await verifyGroupIdentity(target, null, (appId) => manager.get(appId).client);
  assert.equal(proof.unionOpenId, 'a'.repeat(32));
  assert.equal(calls.length, 2);
  await sync.loadGroupDetails([{ ...details, sources: [{ ...target, changedAt: 1 }] }]);
  await sync.loadGroupDetails([{ ...details, sources: [{ ...target, appId: 'b' }] }]);
  assert.equal(calls.length, 4);
  sync.invalidate(target);
  assert.equal((await sync.loadGroupDetails([details])).waited, true);
  assert.equal(calls.length, 5);
});

await test('read-only callers do not write, a concurrent sync persists once, cancellation is per waiter', async (t) => {
  const gate = Promise.withResolvers<void>();
  const writes: GroupSyncObservation[] = [];
  const calls: string[] = [];
  const sync = new GroupSyncService(
    bots({
      async getGroupBotState(id) {
        calls.push(id);
        await gate.promise;
        return admin;
      },
    }),
    {
      minIntervalMs: 1,
      store: {
        read() {
          const state = { stamps: {} };
          return { state, view: display(state) };
        },
        write(_, observation) {
          writes.push(observation);
        },
      },
    },
  );
  t.after(() => sync.onModuleDestroy());
  const controller = new AbortController();
  const cancelled = sync.readGroupState(target, controller.signal);
  const reader = sync.readGroupState(target);
  const persisted = sync.syncGroup(target);
  controller.abort();
  await assert.rejects(cancelled);
  gate.resolve();
  assert.equal((await reader).state, admin);
  assert.equal(await persisted, 'synced');
  await sync.readGroupState({ ...target, groupId: 'readonly' });
  assert.deepEqual(calls, ['g', 'readonly']);
  assert.equal(writes.length, 1);
  assert.ok('snapshot' in writes[0]!);
});

await test('queued and in-flight checks retain their original account and group', async (t) => {
  const gate = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const calls: string[] = [];
  const writes: string[] = [];
  const sync = new GroupSyncService(
    bots({
      async getGroupBotState(id) {
        calls.push(id);
        if (id === target.groupId) {
          await gate.promise;
          throw new QQApiError('gone', {
            httpStatus: 400,
            method: 'GET',
            path: '/v2/groups/g/bot_state',
            qqCode: 40011026,
          });
        }
        return admin;
      },
    }),
    {
      minIntervalMs: 1,
      store: {
        read: () => assert.fail('unexpected read'),
        write(address, change) {
          writes.push(
            [address.appId, address.groupId, 'removedAt' in change ? 'left' : 'saved'].join('/'),
          );
          if ('snapshot' in change) saved.resolve();
        },
      },
    },
  );
  t.after(() => sync.onModuleDestroy());
  const cursor = { ...target };
  const active = sync.syncGroup(cursor);
  cursor.groupId = 'next';
  assert.equal(sync.scheduleSync(cursor), true);
  cursor.appId = 'b';
  cursor.groupId = 'other';
  gate.resolve();
  assert.equal(await active, 'removed');
  await saved.promise;
  assert.deepEqual(calls, ['g', 'next']);
  assert.deepEqual(writes, ['a/g/left', 'a/next/saved']);
  await sync.drain();
  assert.equal(calls.length, 2);
});

await test('permissions retain the requested target across the initial store read', async (t) => {
  const seen: GroupTarget[] = [];
  const sync = new GroupSyncService(bots({ getGroupBotState: () => Promise.resolve(admin) }), {
    store: {
      read(address) {
        seen.push(address);
        const state = { stamps: {} };
        return { state, view: display(state) };
      },
      write(address) {
        seen.push(address);
      },
    },
  });
  t.after(() => sync.onModuleDestroy());
  const cursor = { ...target };
  const checking = sync.permissions(cursor);
  cursor.appId = 'b';
  cursor.groupId = 'other';
  await checking;
  assert.deepEqual(seen, [target, target, target]);
});

await test('a conflicting grant cannot restore revoked permissions until a later check', () => {
  const initial = mergeGroupPermissions(
    { stamps: {} },
    { snapshot: admin, checkedAt: new Date(19000) },
  );
  const revoked = mergeGroupPermissions(initial, {
    patch: { at_all_members: false },
    received: 20100,
    eventAt: 20000,
  });
  const conflict = mergeGroupPermissions(revoked, {
    patch: { at_all_members: true },
    received: 20200,
    eventAt: 20000,
  });
  assert.equal(display(conflict).atAllMembers, false);
  assert.ok(display(conflict).stale);
  assert.ok(needsGroupPermissionSnapshot(conflict));
  for (const start of [20100, 20200]) {
    const state = mergeGroupPermissions(conflict, { snapshot: admin, checkedAt: new Date(start) });
    assert.equal(display(state).atAllMembers, false);
  }
  const verified = mergeGroupPermissions(conflict, { snapshot: admin, checkedAt: new Date(20201) });
  assert.equal(display(verified).atAllMembers, true);
  assert.equal(needsGroupPermissionSnapshot(verified), false);
  const incomplete = mergeGroupPermissions(verified, {
    snapshot: { ...admin, adminPermissions: [] },
    checkedAt: new Date(20300),
  });
  assert.equal(display(incomplete).removeMember, null);
  assert.ok(needsGroupPermissionSnapshot(incomplete));
  const failed = mergeGroupPermissions(incomplete, { failedAt: 20400 });
  assert.equal(display(incomplete).stale, false);
  assert.equal(
    display(mergeGroupPermissions(failed, { snapshot: admin, checkedAt: new Date(20399) })).stale,
    true,
  );
});

await test('state backoff is local to the account and endpoint, future work cannot block ready jobs', async (t) => {
  const calls: string[] = [];
  const sync = new GroupSyncService(
    bots({
      getGroupBotState(id) {
        calls.push(id);
        if (id === 'limited')
          throw new QQApiError('slow', {
            method: 'GET',
            path: '/v2/groups/limited/bot_state',
            httpStatus: 429,
          });
        return Promise.resolve(admin);
      },
      getGroupInfo(id) {
        return Promise.resolve({ groupOpenId: id, groupName: 'A', memberCount: 1 });
      },
    }),
    { minIntervalMs: 1, rateLimitBackoffMs: 500 },
  );
  t.after(() => sync.onModuleDestroy());
  assert.equal(await sync.syncGroup({ ...target, groupId: 'limited' }), 'rate-limited');
  assert.equal(await sync.syncGroup(target), 'rate-limited');
  assert.equal((await sync.loadGroupDetails([details])).values.size, 1);
  const second = { ...target, appId: 'b' };
  assert.ok(sync.scheduleSync(second, { after: Date.now() + 30 }));
  assert.ok(sync.scheduleSync({ ...second, groupId: 'ready' }));
  await sync.drain();
  assert.deepEqual(calls, ['limited', 'ready', 'g']);
});

await test('invalidation and shutdown prevent late writes or repopulating old display cache', async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const writes: GroupSyncObservation[] = [];
  const sync = new GroupSyncService(
    bots({
      async getGroupBotState() {
        await gate.promise;
        return admin;
      },
      async getGroupInfo(id) {
        calls++;
        await gate.promise;
        return { groupOpenId: id, groupName: 'old', memberCount: 1 };
      },
    }),
    {
      minIntervalMs: 1,
      store: {
        read() {
          const state = { stamps: {} };
          return { state, view: display(state) };
        },
        write(_, o) {
          writes.push(o);
        },
      },
    },
  );
  const first = sync.syncGroup(target);
  const old = sync.loadGroupDetails([details]);
  sync.invalidate(target);
  assert.equal(await first, 'skipped');
  assert.equal((await old).values.size, 0);
  const fresh = sync.loadGroupDetails([details]);
  const state = sync.syncGroup(target);
  await wait(50);
  await sync.onApplicationStopping();
  gate.resolve();
  assert.equal((await fresh).values.size, 0);
  assert.equal(await state, 'skipped');
  assert.equal(calls, 2);
  assert.equal(writes.length, 0);
  assert.equal(sync.scheduleSync(target), false);
  await sync.onModuleDestroy();
});

await test('a saturated display queue does not negatively cache requests that never ran', async (t) => {
  const gate = Promise.withResolvers<void>();
  const sync = new GroupSyncService(
    bots({
      async getGroupInfo(id) {
        await gate.promise;
        return { groupOpenId: id, groupName: id, memberCount: 1 };
      },
    }),
  );
  t.after(() => sync.onModuleDestroy());
  const group = (key: string) => ({ key, sources: [{ appId: key, groupId: 'g' }] });
  const inFlight = Array.from({ length: 16 }, (_, i) => sync.loadGroupDetails([group(String(i))]));
  const next = [group('next')];
  assert.equal((await sync.loadGroupDetails(next)).values.size, 0);
  gate.resolve();
  await Promise.all(inFlight);
  assert.equal((await sync.loadGroupDetails(next)).values.size, 1);
});

await test('invalidating a pending permission request cannot record a failure for the new membership', async (t) => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<GroupBotState>();
  const writes: GroupSyncObservation[] = [];
  const sync = new GroupSyncService(
    bots({
      getGroupBotState() {
        entered.resolve();
        return gate.promise;
      },
    }),
    {
      store: {
        read() {
          const state = { stamps: {} };
          return { state, view: display(state) };
        },
        write(_, observation) {
          writes.push(observation);
        },
      },
    },
  );
  t.after(() => sync.onModuleDestroy());
  const waiting = sync.permissions(target);
  await entered.promise;
  sync.invalidate(target);
  gate.resolve(admin);
  const view = await waiting;
  assert.deepEqual(writes, []);
  assert.equal(view.stale, true);
});

await test('same-second grants and same-millisecond query starts cannot undo a demotion or revocation', () => {
  const grant: GroupPermissionPatch = {
    role: 'admin',
    remove_member: true,
    recall_others_message: true,
    at_all_members: true,
  };
  const snapshot = {
    ...admin,
    adminPermissions:
      admin.adminPermissions?.map((item) => ({ ...item, groupAuthorized: true })) ?? [],
  };
  const current = mergeGroupPermissions({ stamps: {} }, { snapshot, checkedAt: new Date(19000) });
  const member = mergeGroupPermissions(current, {
    snapshot: { ...snapshot, memberRole: 'member' },
    checkedAt: new Date(20720),
  });
  const late = mergeGroupPermissions(member, { patch: grant, received: 20830, eventAt: 20000 });
  assert.equal(late.role, 'member');
  assert.equal(groupPermissionView(late, true, 0, false).atAllMembers, null);
  assert.ok(needsGroupPermissionSnapshot(late));

  const disabled = mergeGroupPermissions(current, {
    patch: { at_all_members: false },
    received: 21100,
    eventAt: 21000,
  });
  const sameTime = mergeGroupPermissions(disabled, { snapshot, checkedAt: new Date(21100) });
  assert.equal(sameTime.at_all_members, false);
  const ambiguous = mergeGroupPermissions(disabled, {
    patch: { at_all_members: true },
    received: 21700,
    eventAt: 21000,
  });
  assert.equal(ambiguous.at_all_members, false);
  assert.equal(ambiguous.remove_member, true);
  assert.ok(needsGroupPermissionSnapshot(ambiguous));
  const beforeConflict = mergeGroupPermissions(ambiguous, { snapshot, checkedAt: new Date(21500) });
  assert.equal(beforeConflict.at_all_members, false);
  assert.ok(needsGroupPermissionSnapshot(beforeConflict));
  const verified = mergeGroupPermissions(ambiguous, { snapshot, checkedAt: new Date(21800) });
  assert.equal(verified.at_all_members, true);
  assert.equal(needsGroupPermissionSnapshot(verified), false);
  assert.equal(
    mergeGroupPermissions(current, { patch: { role: 'member' }, received: 19100, eventAt: 19000 })
      .role,
    'member',
  );
});

await test('interactive demand during eligibility checks takes priority over a skipped scan', async (t) => {
  const gate = Promise.withResolvers<boolean>();
  const calls: string[] = [];
  const sync = new GroupSyncService(
    bots({
      getGroupBotState(id) {
        calls.push(id);
        return Promise.resolve(admin);
      },
    }),
    { minIntervalMs: 1 },
  );
  t.after(() => sync.onModuleDestroy());
  assert.ok(sync.scheduleSync(target, { beforeQuery: () => gate.promise }));
  const manual = sync.permissions(target);
  await Promise.resolve();
  gate.resolve(false);
  assert.equal((await manual).role, 'admin');
  assert.equal(sync.scheduleSync(target), false);
  assert.ok(sync.scheduleSync({ ...target, groupId: 'skip' }, { beforeQuery: () => false }));
  await sync.drain();
  assert.deepEqual(calls, ['g']);
});

await test('a permission conflict during an older check queues a new check and applies it once', async (t) => {
  const gate = Promise.withResolvers<GroupBotState>();
  const started = Promise.withResolvers<void>();
  let count = 0;
  const sync = new GroupSyncService(
    bots({
      getGroupBotState() {
        count++;
        if (count === 1) {
          started.resolve();
          return gate.promise;
        }
        return Promise.resolve({ ...admin, memberRole: 'member' });
      },
    }),
    { minIntervalMs: 1 },
  );
  t.after(() => sync.onModuleDestroy());
  const first = sync.syncGroup(target);
  await started.promise;
  const received = Date.now();
  const eventAt = Math.floor(received / 1000) * 1000;
  await sync.recordChange(target, { patch: { role: 'member', receive: 'all' }, eventAt, received });
  await sync.recordChange(target, { patch: { role: 'admin' }, eventAt, received });
  gate.resolve(admin);
  await first;
  await sync.drain();
  assert.equal(count, 2);
  const current = await sync.permissions(target);
  assert.equal(current.role, 'member');
  assert.equal(current.atAllMembers, null);
  assert.equal(current.stale, false);
});

await test('missing display access tries a different authorized address and never returns mismatched data', async (t) => {
  const calls: string[] = [];
  const sync = new GroupSyncService(
    bots({
      getGroupInfo(groupId) {
        calls.push(groupId);
        if (groupId === 'a')
          throw new QQApiError('unavailable', {
            method: 'GET',
            path: '/v2/groups/a/info',
            qqCode: 11253,
          });
        return Promise.resolve({
          groupOpenId: groupId,
          groupName: groupId,
          memberCount: 7,
          unionGroupOpenId: 'u',
        });
      },
    }),
  );
  t.after(() => sync.onModuleDestroy());
  const sources = ['a', 'b'].map((appId) => ({ appId, groupId: appId, changedAt: 1 }));
  const item = { key: 'entry', sources, unionGroupOpenId: 'u' };
  const pending = sync.loadGroupDetails([item]);
  sources[1]!.groupId = 'other';
  assert.equal((await pending).values.get(item.key)?.groupName, 'b');
  sources[1]!.groupId = 'b';
  const changed = { ...item, unionGroupOpenId: 'other' };
  assert.equal((await sync.loadGroupDetails([changed])).values.size, 0);
  assert.equal((await sync.loadGroupDetails([changed])).waited, false);
  assert.deepEqual(calls, ['a', 'b', 'b']);
});

await test('group detail snapshots preserve addresses provided by class getters', async (t) => {
  class Source {
    get appId() {
      return 'a';
    }
    get groupId() {
      return 'g';
    }
  }
  const sync = new GroupSyncService(
    bots({
      getGroupInfo: (groupOpenId) =>
        Promise.resolve({ groupOpenId, groupName: 'test', memberCount: 3 }),
    }),
  );
  t.after(() => sync.onModuleDestroy());
  const result = await sync.loadGroupDetails([{ key: 'first', sources: [new Source()] }]);
  assert.equal(result.values.get('first')?.memberCount, 3);
});

await test('read-only errors preserve the snapshot, confirmed removal clears only the original address', async (t) => {
  let removed = false;
  const sync = new GroupSyncService(
    bots({
      getGroupBotState() {
        if (removed)
          throw new QQApiError('not a member', {
            method: 'GET',
            path: '/v2/groups/g/bot_state',
            httpStatus: 400,
            qqCode: 40011026,
          });
        return Promise.resolve(admin);
      },
    }),
    { minIntervalMs: 2 },
  );
  t.after(() => sync.onModuleDestroy());
  const other = { ...target, appId: 'b' };
  assert.equal((await sync.permissions(target)).role, 'admin');
  assert.equal((await sync.permissions(other)).role, 'admin');
  removed = true;
  await assert.rejects(sync.readGroupState(target));
  assert.equal((await sync.permissions(target)).removeMember, true);
  const revoked = await sync.permissions(target, { maxAgeMs: 0 });
  assert.equal(revoked.stale, true);
  assert.equal(revoked.role, null);
  assert.equal(revoked.proactive, false);
  assert.equal((await sync.permissions(other)).role, 'admin');
});

await test('an ineligible periodic scan cannot promote a read-only request to a database write', async (t) => {
  const writes: GroupSyncObservation[] = [];
  const sync = new GroupSyncService(bots({ getGroupBotState: () => Promise.resolve(admin) }), {
    minIntervalMs: 1,
    store: {
      read() {
        throw new Error('unexpected read');
      },
      write(_, observation) {
        writes.push(observation);
      },
    },
  });
  t.after(() => sync.onModuleDestroy());
  const gate = Promise.withResolvers<boolean>();
  assert.ok(sync.scheduleSync(target, { beforeQuery: () => gate.promise }));
  const joined = sync.readGroupState(target);
  gate.resolve(false);
  assert.equal((await joined).state, admin);
  const another = { ...target, appId: 'b' };
  const first = sync.readGroupState(another);
  sync.scheduleSync(another, { beforeQuery: () => false });
  assert.equal((await first).state, admin);
  assert.deepEqual(writes, []);
});

await test('a writer arriving after the read-only reply must persist before reporting success', async (t) => {
  const writes: GroupSyncObservation[] = [];
  const sync = new GroupSyncService(bots({ getGroupBotState: () => Promise.resolve(admin) }), {
    minIntervalMs: 1,
    store: {
      read() {
        throw new Error('unexpected read');
      },
      write(_, observation) {
        writes.push(observation);
      },
    },
  });
  t.after(() => sync.onModuleDestroy());
  const reader = sync.readGroupState(target);
  // The client has replied but the queue has not delivered the read result to its waiter yet.
  await Promise.resolve();
  await Promise.resolve();
  const outcome = await sync.syncGroup(target);
  assert.equal((await reader).state, admin);
  assert.equal(outcome, 'synced');
  assert.equal(writes.length, 1);
  assert.ok('snapshot' in writes[0]!);
});
