import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageSender, Module } from '../src/index.js';
import { createMultiTestApplication } from '../src/testing/index.js';
import { setTimeout as wait } from 'node:timers/promises';

@Module({})
class Root {}

await test('route resolution and passive fallback check the same immutable destination on every attempt', async (t) => {
  const attempts: string[] = [];
  let sends = 0;
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }],
    respond({ url }) {
      if (url.pathname.endsWith('/messages') && ++sends === 1)
        return Response.json({ code: 40034005, message: 'msg_id invalid' });
      return undefined;
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  await h.dispatch('a', {
    op: 0,
    t: 'GROUP_MESSAGE_CREATE',
    d: { id: 'm', group_openid: 'g', content: 'hi', author: { member_openid: 'u' } },
  });
  const item = { target: { scene: 'group' as const, groupId: 'g' } };
  const task = h.app.get(MessageSender).broadcast([item], 'checked', {
    passive: 'prefer',
    ttlMs: 2500,
    beforeSend(recipient, mode, _signal, resolved) {
      assert.equal(recipient.target.groupId, 'g');
      assert.equal(resolved.appId, 'a');
      assert.ok(Object.isFrozen(resolved));
      attempts.push(mode);
      return mode === 'passive';
    },
  });
  item.target.groupId = 'other';
  assert.equal((await task).cancelled, 1);
  assert.deepEqual(attempts, ['passive', 'active']);
  assert.equal(sends, 1);
  assert.equal(h.messages.length, 0);
});

await test('a reused recipient cannot change the checked address or spend a cancelled passive slot', async (t) => {
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }],
    outbound: { passiveReuse: { maxRepliesPerMessage: 1 } },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const sender = h.app.get(MessageSender);
  const group = { scene: 'group' as const, appId: 'a', groupId: 'g' };
  const original = { target: { ...group } };
  const checked: string[] = [];
  const cancelled = sender.broadcast([original], 'blocked', {
    passive: 'only',
    ttlMs: 2000,
    beforeSend(item, mode, _signal, resolved) {
      assert.equal(mode, 'passive');
      assert.equal(item.target, resolved);
      assert.ok(Object.isFrozen(resolved));
      assert.equal(resolved.appId, 'a');
      checked.push(item.target.groupId);
      return item.target.groupId === 'changed';
    },
  });
  original.target.groupId = 'changed';
  const allowed = sender.broadcast([group], 'allowed', { passive: 'only', ttlMs: 2000 });
  await h.dispatch('a', {
    op: 0,
    t: 'GROUP_MESSAGE_CREATE',
    d: { id: 'm', group_openid: 'g', content: 'hi', author: { member_openid: 'u' } },
  });
  assert.equal((await cancelled).cancelled, 1);
  assert.equal((await allowed).sentPassive, 1);
  assert.deepEqual(checked, ['g']);
  assert.deepEqual(
    h.messages.map((m) => [m.payload.content, m.payload.msg_seq]),
    [['allowed', 1]],
  );
});

await test('expired and rejected checks release active reservations and notify the check signal', async (t) => {
  const h = await createMultiTestApplication(Root, {
    bots: [{ appId: 'a' }],
    outbound: { active: { maxPerMinute: 1 } },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const sender = h.app.get(MessageSender);
  const group = { scene: 'group' as const, appId: 'a', groupId: 'g' };
  const cancelled = await sender.broadcast([group], 'skip', {
    passive: 'never',
    beforeSend: () => false,
  });
  assert.equal(cancelled.cancelled, 1);
  let aborted = false;
  const timed = await sender.broadcast([group], 'timeout', {
    ttlMs: 150,
    passive: 'never',
    beforeSend: async (_item, _mode, signal) => {
      signal.addEventListener(
        'abort',
        () => {
          aborted = true;
        },
        { once: true },
      );
      await wait(1000, undefined, { signal });
      return true;
    },
  });
  assert.equal(timed.expired, 1);
  assert.ok(aborted);
  assert.equal(
    (await sender.broadcast([group], 'sent', { passive: 'never', ttlMs: 1000 })).sentActive,
    1,
  );
  assert.equal(h.messages.length, 1);
});

await test('broadcast checks each target after passive wait and before active sends', async (t) => {
  const h = await createMultiTestApplication(Root, { bots: [{ appId: 'a' }] });
  t.after(() => h.app.close());
  await h.app.start();
  const sender = h.app.get(MessageSender);
  const target = { appId: 'a', groupId: 'g', scene: 'group' as const };
  const sent: string[] = [];
  let revoked = false;
  const waiting = sender.broadcast([target], 'queued', {
    passive: 'only',
    ttlMs: 30000,
    beforeSend(recipient, delivery, signal) {
      assert.equal(recipient.groupId, 'g');
      assert.equal(signal.aborted, false);
      sent.push(delivery);
      return !revoked;
    },
  });
  assert.equal(sent.length, 0);
  revoked = true;
  await h.dispatch('a', {
    op: 0,
    t: 'GROUP_MESSAGE_CREATE',
    d: { id: 'm1', group_openid: 'g', content: 'hi', author: { member_openid: 'user' } },
  });
  assert.equal((await waiting).cancelled, 1);
  assert.equal(h.messages.length, 0);
  const result = await sender.broadcast([target, { ...target, groupId: 'other' }], 'original', {
    passive: 'never',
    beforeSend(recipient, mode) {
      sent.push(mode);
      return Promise.resolve(recipient.groupId === 'g' ? 'new' : false);
    },
  });
  assert.equal(result.cancelled, 1);
  assert.equal(result.sent, 1);
  assert.deepEqual(sent, ['passive', 'active', 'active']);
  assert.equal(h.messages[0]?.payload.content, 'new');
  const failed = await sender.broadcast([target], 'original', {
    beforeSend() {
      throw new Error('check failed');
    },
  });
  assert.equal(failed.failed, 1);
  assert.equal(h.messages.length, 1);
});
