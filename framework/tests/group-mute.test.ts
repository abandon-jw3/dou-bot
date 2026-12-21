import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Arg,
  BotManager,
  Command,
  Controller,
  Ctx,
  FrameworkError,
  GroupManagersOnly,
  GroupOnly,
  Module,
} from '../src/index.js';
import type {
  GroupMemberMuteChange,
  GroupMessageContext,
  MuteMemberOptions,
  QQSetGroupMemberMutesPayload,
} from '../src/index.js';
import { parseQQGroupMuteState, resolveMuteExpireAt } from '../src/qq/mute.js';
import { createMultiTestApplication, createTestApplication } from '../src/testing/index.js';
import { contractError } from './helpers.js';

@Controller()
@GroupOnly()
@GroupManagersOnly()
class MuteController {
  @Command('禁言')
  async mute(
    @Ctx() ctx: GroupMessageContext,
    @Arg(0) targetUserId: string,
    @Arg(1) duration = '10m',
  ): Promise<string> {
    await ctx.client.muteGroupMember(ctx.groupId, targetUserId, duration);
    const state = await ctx.client.getGroupMuteState(ctx.groupId);
    return `muted:${state.members.map((item) => item.userId).join(',')}`;
  }

  @Command('解禁')
  async unmute(@Ctx() ctx: GroupMessageContext, @Arg(0) targetUserId: string): Promise<string> {
    await ctx.client.unmuteGroupMember(ctx.groupId, targetUserId);
    const state = await ctx.client.getGroupMuteState(ctx.groupId);
    return `muted:${state.members.length}`;
  }
}

@Module({ controllers: [MuteController] })
class MuteModule {}

await test('group mute stateful offline simulation works end-to-end across add, update, batch, and del', async (t) => {
  const bot = await createTestApplication(MuteModule);
  t.after(() => bot.app.close());
  await bot.app.start();

  const initial = await bot.app.client.getGroupMuteState('group-1');
  assert.deepEqual(initial, {
    globalRule: { mode: 'none', scheduleRules: [], recurringRules: [] },
    members: [],
  });

  await bot.dispatch({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm-1',
      group_openid: 'group-1',
      author: { member_openid: 'admin-1', member_role: 'admin' },
      content: '/禁言 user-a 10m',
    },
  });
  assert.equal(bot.errors.length, 0);
  assert.equal(bot.messages[0]?.payload.content, 'muted:user-a');
  assert.equal(bot.mutes.length, 1);
  assert.equal(bot.mutes[0]?.groupId, 'group-1');
  assert.equal(bot.mutes[0]?.members[0]?.op, 'add');
  assert.equal(bot.mutes[0]?.members[0]?.member_openid, 'user-a');

  const beforeUpdate = (await bot.app.client.getGroupMuteState('group-1')).members[0]!;
  await bot.app.client.muteGroupMember('group-1', 'user-a', '2h', { op: 'update' });
  const afterUpdate = (await bot.app.client.getGroupMuteState('group-1')).members[0]!;
  assert.ok(afterUpdate.expiresAt > beforeUpdate.expiresAt);
  assert.equal(bot.mutes[1]?.members[0]?.op, 'update');

  const futureDate = new Date(Date.now() + 86_400_000);
  const futureIso = new Date(Math.floor((Date.now() + 7200_000) / 1000) * 1000)
    .toISOString()
    .replace('.000Z', 'Z');
  await bot.app.client.setGroupMemberMutes('group-1', [
    { userId: 'user-b', until: futureDate },
    { userId: 'user-c', until: futureIso },
    { op: 'del', userId: 'user-a' },
  ]);
  const batchState = await bot.app.client.getGroupMuteState('group-1');
  assert.deepEqual(
    batchState.members.map((item) => item.userId),
    ['user-b', 'user-c'],
  );

  await bot.dispatch({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm-2',
      group_openid: 'group-1',
      author: { member_openid: 'admin-1', member_role: 'owner' },
      content: '/解禁 user-b',
    },
  });
  await bot.app.client.unmuteGroupMember('group-1', 'user-c');
  assert.equal((await bot.app.client.getGroupMuteState('group-1')).members.length, 0);
  assert.equal(bot.errors.length, 0);
});

await test('group mute validates durations, 30-day & 20-member limits, and option contracts before HTTP', async (t) => {
  // Sub-second 30d boundary never rounds past 30 days, and tiny ms duration stays strictly in the future.
  const nowMs = 1_760_000_000_900;
  const maxIso = resolveMuteExpireAt('30d', nowMs);
  assert.ok(Date.parse(maxIso) <= nowMs + 30 * 86_400_000);
  const minIso = resolveMuteExpireAt(100, nowMs);
  assert.ok(Date.parse(minIso) > nowMs);

  let httpCalls = 0;
  const bot = await createTestApplication(MuteModule, {
    respond() {
      httpCalls++;
      return undefined;
    },
  });
  t.after(() => bot.app.close());
  await bot.app.start();
  httpCalls = 0;

  for (const invalidUntil of [
    0,
    -1000,
    30 * 86_400_000 + 1,
    '0s',
    '31d',
    '721h',
    '10weeks',
    'not-a-timestamp',
    new Date(Date.now() - 1000),
    new Date(Date.now() + 31 * 86_400_000),
    new Date('invalid'),
  ]) {
    await assert.rejects(
      bot.app.client.muteGroupMember('group-1', 'user-1', invalidUntil),
      contractError,
    );
  }

  await assert.rejects(
    bot.app.client.muteGroupMember('group-1', 'user-1', '5m', {
      op: 'del',
    } as unknown as MuteMemberOptions),
    contractError,
  );
  await assert.rejects(
    bot.app.client.muteGroupMember('group-1', 'user-1', '5m', {
      unknownKey: true,
    } as unknown as MuteMemberOptions),
    contractError,
  );
  await assert.rejects(bot.app.client.setGroupMemberMutes('group-1', []), contractError);
  await assert.rejects(
    bot.app.client.setGroupMemberMutes(
      'group-1',
      Array.from({ length: 21 }, (_, idx) => ({ userId: `u-${idx}`, until: '5m' })),
    ),
    contractError,
  );
  await assert.rejects(
    bot.app.client.setGroupMemberMutes('group-1', [
      { op: 'del', userId: 'u-1', until: '5m' } as unknown as GroupMemberMuteChange,
    ]),
    contractError,
  );
  await assert.rejects(
    bot.app.client.api.setGroupMemberMutes('group-1', {
      members: [{ op: 'add', member_openid: 'u-1' }],
    } as unknown as QQSetGroupMemberMutesPayload),
    contractError,
  );
  await assert.rejects(
    bot.app.client.getGroupMuteState('..'),
    (error: unknown) => error instanceof FrameworkError && error.code === 'HANDLER_CONTRACT',
  );
  await assert.rejects(
    bot.app.client.api.getGroupMuteState('..'),
    (error: unknown) => error instanceof FrameworkError && error.code === 'CONFIG',
  );
  assert.equal(httpCalls, 0);
});

await test('raw QQApi parses schedule/recurring rules, tolerates null Go slices, and isolates multi-bot mutes', async (t) => {
  @Controller()
  class MultiController {
    constructor(private readonly bots: BotManager) {}
    @Command('check')
    async check(): Promise<void> {
      await this.bots.get('bot-a').client.muteGroupMember('g-shared', 'u-1', '15m');
    }
  }
  @Module({ controllers: [MultiController] })
  class MultiModule {}

  let returnSchedulePayload = true;
  const h = await createMultiTestApplication(MultiModule, {
    bots: [{ appId: 'bot-a' }, { appId: 'bot-b' }],
    respond(request) {
      if (
        request.method === 'GET' &&
        request.url.pathname === '/v2/groups/g-schedule/restrict_chat_setting'
      ) {
        if (returnSchedulePayload) {
          returnSchedulePayload = false;
          return Response.json({
            global_rule: {
              mode: 'schedule',
              schedule_rules: [
                {
                  task_id: 'task-1',
                  start_at: '2026-07-22T10:44:00+08:00',
                  end_at: '2026-07-22T11:44:00+08:00',
                  enabled: true,
                },
              ],
              recurring_rules: [
                {
                  task_id: 'task-2',
                  weekdays: [1, 5, 7],
                  start_time: '23:00',
                  end_time: '07:00',
                  enabled: true,
                },
              ],
            },
            members: [
              {
                member_openid: 'member-1',
                mute_expire_at: '2026-08-05T11:23:04+08:00',
                username: '测试成员',
                union_openid: 'union-1',
              },
            ],
          });
        }
        return Response.json({
          global_rule: { mode: 'always', schedule_rules: null, recurring_rules: null },
          members: null,
        });
      }
      if (
        request.method === 'POST' &&
        request.url.pathname === '/v2/groups/g-204/restrict_chat_setting'
      ) {
        return new Response(null, { status: 204 });
      }
      return undefined;
    },
  });
  t.after(() => h.app.close());
  await h.app.start();

  const botAClient = h.app.bots.get('bot-a').client;
  const botBClient = h.app.bots.get('bot-b').client;

  const fullState = await botAClient.getGroupMuteState('g-schedule');
  assert.equal(fullState.globalRule.mode, 'schedule');
  assert.equal(fullState.globalRule.scheduleRules[0]?.taskId, 'task-1');
  assert.ok(Number.isFinite(fullState.globalRule.scheduleRules[0]?.startTimestamp));
  assert.deepEqual(fullState.globalRule.recurringRules[0]?.weekdays, [1, 5, 7]);
  assert.equal(fullState.members[0]?.userId, 'member-1');
  assert.equal(fullState.members[0]?.username, '测试成员');
  assert.equal(fullState.members[0]?.unionOpenId, 'union-1');

  const nullSliceState = await botAClient.getGroupMuteState('g-schedule');
  assert.equal(nullSliceState.globalRule.mode, 'always');
  assert.deepEqual(nullSliceState.globalRule.scheduleRules, []);
  assert.deepEqual(nullSliceState.members, []);

  await botAClient.api.setGroupMemberMutes('g-204', {
    members: [{ op: 'del', member_openid: 'member-1', mute_expire_at: '' }],
  });

  await botAClient.muteGroupMember('g-isolated', 'u-only-a', 60_000);
  assert.equal((await botAClient.getGroupMuteState('g-isolated')).members.length, 1);
  assert.equal((await botBClient.getGroupMuteState('g-isolated')).members.length, 0);
  assert.equal(h.mutes.length, 1);
  assert.equal(h.mutes[0]?.appId, 'bot-a');
});

await test('mute parsing rejects calendar overflow, permits RFC lowercase and omits null profile fields', () => {
  const now = Date.parse('2026-02-26T00:00:00Z');
  for (const invalid of [
    '2026-02-29T10:00:00Z',
    '2026-02-31T11:00:00+08:00',
    '2026-03-01T24:00:00Z',
  ]) {
    assert.throws(() => resolveMuteExpireAt(invalid, now), { code: 'HANDLER_CONTRACT' });
  }
  assert.equal(resolveMuteExpireAt('2026-03-01t10:00:00z', now), '2026-03-01t10:00:00z');
  const fields = { member_openid: 'u', mute_expire_at: '2028-02-29T23:30:00-08:00' };
  const state = parseQQGroupMuteState({
    global_rule: { mode: 'none' },
    members: [{ ...fields, username: null, union_openid: null }],
  });
  assert.deepEqual(state.members, [fields]);
});
