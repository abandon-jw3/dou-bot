import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyQQError,
  Command,
  Controller,
  Ctx,
  FrameworkError,
  image,
  MessageSender,
  Module,
  QQApiError,
} from '../src/index.js';
import type {
  AppOptions,
  BroadcastItemResult,
  MessageContext,
  QQDispatch,
  SendTarget,
  Type,
} from '../src/index.js';
import { Application } from '../src/core/application.js';
import { MemoryPersistence } from '../src/testing/memory-persistence.js';
import { createFixtures } from '../src/testing/fixtures.js';
import { FakeClock } from './fake-clock.js';
import { messageEvent, noopTransport, silentLogger } from './helpers.js';

const groupPlainMessage = (
  groupId: string,
  id: string,
  content = 'chat',
  timestamp?: string,
  authorExtra?: Readonly<Record<string, unknown>>,
): QQDispatch =>
  messageEvent(content, {
    id,
    scene: 'group',
    group: groupId,
    user: 'u1',
    timestamp,
    ...(authorExtra ? { author: { ...authorExtra } } : {}),
  });

const groupAtMessage = (groupId: string, id: string, content: string): QQDispatch =>
  messageEvent(content, { id, scene: 'group', at: true, group: groupId, user: 'u1' });

function enqueue(app: Application, appId: string, payload: QQDispatch) {
  const raw = JSON.stringify(payload);
  return app.runtime(appId).execution.accept(JSON.parse(raw) as unknown, Buffer.byteLength(raw));
}

async function dispatch(app: Application, appId: string, payload: QQDispatch) {
  const admission = enqueue(app, appId, payload);
  if ('done' in admission) await admission.done;
  return admission.status;
}

async function createVirtualApp(
  root: Type,
  options: Omit<AppOptions, 'database' | 'logger'> & {
    respond?: Parameters<typeof createFixtures>[0]['respond'];
    onError?: AppOptions['onError'];
  },
) {
  const clock = new FakeClock();
  const { respond, ...rest } = options;
  const fixture = createFixtures({
    ...(respond ? { respond } : {}),
  });
  const app = await Application.create(
    root,
    {
      ...rest,
      database: { host: '127.0.0.1', user: 'offline', database: 'offline', password: '' },
      logger: silentLogger,
    },
    {
      clock,
      persistence: new MemoryPersistence(),
      fetch: fixture.fetcher,
      transport: noopTransport,
    },
  );
  await app.start();
  return { app, clock, fixture };
}

await test('passive window caches ignored GROUP_MESSAGE_CREATE, shares msg_seq with ctx.reply(), and respects TTL/5-reply cap', async () => {
  const handlerEntered = Promise.withResolvers<void>();
  const handlerRelease = Promise.withResolvers<void>();

  @Controller()
  class Cmd {
    @Command('hold')
    async hold(@Ctx() ctx: MessageContext) {
      handlerEntered.resolve();
      await handlerRelease.promise;
      await ctx.reply('handler-reply');
    }
  }
  @Module({ controllers: [Cmd] })
  class Root {}

  const { app, clock, fixture } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55 } },
  });
  try {
    const sender = app.get(MessageSender);

    // 1. Unhandled GROUP_MESSAGE_CREATE is ignored by Execution (after route observation) yet opens passive window.
    // First event learns route; second event is fully ignored yet still refreshes passive window.
    await dispatch(app, 'b1', groupPlainMessage('g1', 'plain-1', 'hello'));
    const secondStatus = await dispatch(app, 'b1', groupPlainMessage('g1', 'plain-2', 'world'));
    assert.equal(secondStatus, 'ignored');
    assert.equal(app.snapshot().activeOutbound.bots[0]?.passiveWindows, 1);

    // 2. Out-of-order older timestamp does not overwrite newer live window.
    const olderIso = new Date(clock.wallTime() - 10_000).toISOString();
    await dispatch(app, 'b1', groupPlainMessage('g1', 'stale-old', 'old', olderIso));

    // 3. Up to 5 passive broadcasts reuse plain-2 without consuming active quota.
    const batch = await sender.broadcast(
      Array.from({ length: 5 }, () => ({ scene: 'group' as const, appId: 'b1', groupId: 'g1' })),
      'notice',
      { passive: 'prefer' },
    );
    assert.equal(batch.sent, 5);
    assert.equal(batch.sentPassive, 5);
    assert.equal(batch.sentActive, 0);
    assert.deepEqual(
      fixture.botMessages.map((m) => [m.payload.msg_id, m.payload.msg_seq]),
      [
        ['plain-2', 1],
        ['plain-2', 2],
        ['plain-2', 3],
        ['plain-2', 4],
        ['plain-2', 5],
      ],
    );

    // 4. 6th message exceeds 5-reply cap and falls through to active lane (no msg_id).
    const sixth = await sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g1' }],
      'sixth-active',
      { passive: 'prefer' },
    );
    assert.equal(sixth.sentActive, 1);
    assert.equal(fixture.botMessages[5]?.payload.msg_id, undefined);

    // 5. While an interactive handler runs on GROUP_AT_MESSAGE_CREATE, slot 5 is reserved for ctx.reply()
    // and shared ReplyScope keeps msg_seq strictly collision-free.
    const cmdDone = dispatch(app, 'b1', groupAtMessage('g2', 'at-1', '/hold'));
    await handlerEntered.promise;
    const whileRunning = await sender.broadcast(
      Array.from({ length: 5 }, () => ({ scene: 'group' as const, appId: 'b1', groupId: 'g2' })),
      'piggyback',
      { passive: 'only' },
    );
    assert.equal(whileRunning.sentPassive, 4);
    assert.equal(whileRunning.expired, 1);

    handlerRelease.resolve();
    await cmdDone;
    const g2Msgs = fixture.botMessages.filter(
      (m) => m.target.scene === 'group' && m.target.groupId === 'g2',
    );
    assert.deepEqual(
      g2Msgs.map((m) => [m.payload.content, m.payload.msg_id, m.payload.msg_seq]),
      [
        ['piggyback', 'at-1', 1],
        ['piggyback', 'at-1', 2],
        ['piggyback', 'at-1', 3],
        ['piggyback', 'at-1', 4],
        ['handler-reply', 'at-1', 5],
      ],
    );

    // 6. Passive window stays open across 58 minutes and expires after default 59-minute (3_540_000ms) TTL.
    await dispatch(app, 'b1', groupPlainMessage('g3', 'exp-1', 'hi'));
    await clock.advance(3_480_000);
    const beforeTtl = await sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g3' }],
      'still-passive',
      { passive: 'only' },
    );
    assert.equal(beforeTtl.sentPassive, 1);
    assert.equal(fixture.botMessages.at(-1)?.payload.msg_id, 'exp-1');

    await clock.advance(60_001);
    const afterTtl = await sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g3' }],
      'after-ttl',
      { passive: 'only' },
    );
    assert.equal(afterTtl.expired, 1);
    assert.equal(afterTtl.sent, 0);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('20 bots pace active broadcasts in parallel while strictly obeying <= 55/min per bot', async () => {
  @Module({})
  class Root {}

  const botCount = 20;
  const perBot = 60;
  const sentTimes = new Map<string, number[]>();
  const bots = Array.from({ length: botCount }, (_, i) => ({
    appId: `bot-${String(i + 1).padStart(2, '0')}`,
    secret: 's',
  }));

  const { app, clock } = await createVirtualApp(Root, {
    bots,
    outbound: { active: { maxPerMinute: 55 } },
    respond: (req) => {
      if (req.url.pathname.endsWith('/messages')) {
        const appId = req.headers.get('X-Union-Appid')!;
        const list = sentTimes.get(appId) ?? [];
        list.push(clock.monotonic());
        sentTimes.set(appId, list);
      }
      return undefined;
    },
  });

  try {
    const sender = app.get(MessageSender);
    const recipients: SendTarget[] = [];
    for (const bot of bots) {
      for (let g = 0; g < perBot; g++) {
        recipients.push({ scene: 'group', appId: bot.appId, groupId: `g-${g}` });
      }
    }

    const done = sender.broadcast(recipients, 'daily-push', {
      priority: 'low',
      passive: 'never',
    });

    // Advance virtual clock in 100ms steps up to 75s (expected completion ~65.5s).
    for (let elapsed = 0; elapsed < 75_000; elapsed += 100) {
      await clock.advance(100);
      if (app.snapshot().activeOutbound.pending === 0 && app.snapshot().activeOutbound.active === 0)
        break;
    }

    const result = await done;
    assert.equal(result.total, botCount * perBot);
    assert.equal(result.sent, botCount * perBot);
    assert.equal(result.sentActive, botCount * perBot);
    assert.equal(result.failed, 0);
    // All 20 bots ran in parallel: finished well under 75s instead of 20 * 65s = 1300s!
    assert.ok(clock.monotonic() < 70_000, `expected <70s, got ${clock.monotonic()}ms`);

    // Strictly verify rolling 60s window <= 55 AND start-to-start >= 1091ms for EVERY bot.
    for (const bot of bots) {
      const times = sentTimes.get(bot.appId)!;
      assert.equal(times.length, perBot);
      for (let i = 1; i < times.length; i++) {
        assert.ok(
          times[i]! - times[i - 1]! >= 1091,
          `${bot.appId} interval ${times[i]! - times[i - 1]!} < 1091`,
        );
      }
      for (let i = 0; i < times.length; i++) {
        const windowStart = times[i]!;
        let countInWindow = 0;
        for (let j = i; j < times.length && times[j]! < windowStart + 60_000; j++) {
          countInWindow++;
        }
        assert.ok(countInWindow <= 55, `${bot.appId} exceeded 55/min: ${countInWindow}`);
      }
    }
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('dual-plane isolation: interactive ctx.reply() bypasses queued low broadcasts and high priority preempts low', async () => {
  @Controller()
  class Cmd {
    @Command('ping')
    ping() {
      return 'pong';
    }
  }
  @Module({ controllers: [Cmd] })
  class Root {}

  const order: { content: string; at: number }[] = [];
  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55 } },
    respond: (req) => {
      if (req.url.pathname.endsWith('/messages')) {
        const body = req.body as { content?: string };
        order.push({ content: body.content ?? '', at: clock.monotonic() });
      }
      return undefined;
    },
  });

  try {
    const sender = app.get(MessageSender);
    // Queue 5 low-priority active broadcasts (first runs at t=0, remaining 4 wait on pacer).
    const lowTargets = Array.from({ length: 5 }, (_, i) => ({
      scene: 'group' as const,
      appId: 'b1',
      groupId: `g-${i}`,
    }));
    const lowDone = sender.broadcast(lowTargets, (t) => `low-${t.groupId}`, {
      priority: 'low',
      passive: 'never',
    });
    await clock.flush();
    assert.equal(order.length, 1);
    assert.equal(order[0]?.content, 'low-g-0');

    // Enqueue a high-priority alert while low broadcasts are waiting.
    const highDone = sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g-alert' }],
      'high-kaifu',
      { priority: 'high', passive: 'never' },
    );

    // Interactive command arrives at t=100ms — MUST complete immediately at t=100ms without waiting for pacer!
    await clock.advance(100);
    await dispatch(app, 'b1', groupAtMessage('g-cmd', 'cmd-1', '/ping'));
    assert.equal(order[1]?.content, 'pong');
    assert.equal(order[1]?.at, 100);

    // Next active tick (~1091ms) MUST send high-kaifu BEFORE low-g-1!
    await clock.advance(1000);
    assert.equal(order[2]?.content, 'high-kaifu');

    for (let i = 0; i < 6; i++) await clock.advance(1200);
    await Promise.all([lowDone, highDone]);
    assert.deepEqual(
      order.map((e) => e.content),
      ['low-g-0', 'pong', 'high-kaifu', 'low-g-1', 'low-g-2', 'low-g-3', 'low-g-4'],
    );
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('event-driven late passive promotion upgrades queued prefer and wait-only broadcasts immediately', async () => {
  @Module({})
  class Root {}

  const { app, clock, fixture } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55 } },
  });

  try {
    const sender = app.get(MessageSender);

    // 1. Queue 3 active broadcasts (g0 sends immediately at t=0; g1 and g2 wait in active queue).
    const preferPromise = sender.broadcast(
      [
        { scene: 'group', appId: 'b1', groupId: 'g0' },
        { scene: 'group', appId: 'b1', groupId: 'g1' },
        { scene: 'group', appId: 'b1', groupId: 'g2' },
      ],
      'prefer-msg',
      { priority: 'low', passive: 'prefer' },
    );

    // 2. Also queue 2 passive-only broadcasts with 5s TTL (g3 will speak, g4 stays silent and expires).
    const onlyPromise = sender.broadcast(
      [
        { scene: 'group', appId: 'b1', groupId: 'g3' },
        { scene: 'group', appId: 'b1', groupId: 'g4' },
      ],
      'only-msg',
      { priority: 'normal', passive: 'only', ttlMs: 5000 },
    );

    await clock.flush();
    assert.equal(fixture.botMessages.length, 1); // only g0 sent actively

    // At t=200ms, g2 speaks -> promoted immediately out of active queue as passive!
    // At t=200ms, g3 speaks -> promoted immediately out of wait-only set as passive!
    await clock.advance(200);
    await dispatch(app, 'b1', groupPlainMessage('g2', 'wake-g2', 'hi'));
    await dispatch(app, 'b1', groupPlainMessage('g3', 'wake-g3', 'yo'));
    await clock.flush();

    const promotedG2 = fixture.botMessages.find(
      (m) => m.target.scene === 'group' && m.target.groupId === 'g2',
    );
    const promotedG3 = fixture.botMessages.find(
      (m) => m.target.scene === 'group' && m.target.groupId === 'g3',
    );
    assert.equal(promotedG2?.payload.msg_id, 'wake-g2');
    assert.equal(promotedG3?.payload.msg_id, 'wake-g3');

    // Advance past remaining active tick + 5s TTL for silent g4.
    await clock.advance(6000);
    const [preferResult, onlyResult] = await Promise.all([preferPromise, onlyPromise]);

    assert.equal(preferResult.sent, 3);
    assert.equal(preferResult.sentPassive, 1);
    assert.equal(preferResult.sentActive, 2);

    assert.equal(onlyResult.sent, 1);
    assert.equal(onlyResult.sentPassive, 1);
    assert.equal(onlyResult.expired, 1);
    assert.ok(
      onlyResult.failures[0]?.error instanceof FrameworkError &&
        onlyResult.failures[0].error.code === 'BROADCAST_EXPIRED',
    );

    const snap = app.snapshot().activeOutbound;
    assert.equal(snap.passivePromotions, 2);
    assert.equal(snap.expired, 1);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('passive rejection falls back once to active while 11293 fails immediately without fallback', async () => {
  @Module({})
  class Root {}

  const attempts: { groupId: string; msgId?: string }[] = [];
  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55 } },
    respond: (req) => {
      if (!req.url.pathname.endsWith('/messages')) return undefined;
      const match = /\/v2\/groups\/([^/]+)\/messages$/.exec(req.url.pathname);
      const groupId = match?.[1] ?? '';
      const body = req.body as { msg_id?: string };
      attempts.push({ groupId, ...(body.msg_id === undefined ? {} : { msgId: body.msg_id }) });
      if (groupId === 'g-expired' && body.msg_id) {
        return Response.json({ err_code: 40034005, message: 'expired' }, { status: 400 });
      }
      if (groupId === 'g-kicked') {
        return Response.json(
          { err_code: 11293, trace_id: 'kicked-trace', message: '消息发送失败，机器人非群成员' },
          { status: 400 },
        );
      }
      return undefined;
    },
  });

  try {
    await dispatch(app, 'b1', groupPlainMessage('g-expired', 'stale-msg', 'hi'));
    await dispatch(app, 'b1', groupPlainMessage('g-kicked', 'kicked-msg', 'hi'));

    const sender = app.get(MessageSender);
    const items: BroadcastItemResult<SendTarget>[] = [];
    const result = await sender.broadcast(
      [
        { scene: 'group', appId: 'b1', groupId: 'g-expired' },
        { scene: 'group', appId: 'b1', groupId: 'g-kicked' },
      ],
      'check',
      {
        passive: 'prefer',
        onItemResult: (item) => {
          items.push(item);
        },
      },
    );

    assert.equal(result.sent, 1);
    assert.equal(result.sentActive, 1);
    assert.equal(result.failed, 1);
    assert.equal(app.snapshot().activeOutbound.passiveFallbacks, 1);

    // g-expired tried passive then fell back once to active; g-kicked did NOT retry active!
    assert.deepEqual(attempts, [
      { groupId: 'g-expired', msgId: 'stale-msg' },
      { groupId: 'g-kicked', msgId: 'kicked-msg' },
      { groupId: 'g-expired' },
    ]);

    const kickedFailure = items.find(
      (i) => i.target.scene === 'group' && i.target.groupId === 'g-kicked',
    );
    assert.equal(kickedFailure?.status, 'failed');
    if (kickedFailure?.status === 'failed') {
      assert.ok(kickedFailure.error instanceof QQApiError && kickedFailure.error.qqCode === 11293);
      assert.equal(kickedFailure.error.traceId, 'kicked-trace');
      assert.equal(result.failures[0]?.error, kickedFailure.error);
    }
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('per-bot 429/40054 backoff isolates affected bot and retries once without slowing other bots', async () => {
  @Module({})
  class Root {}

  let aAttempts = 0;
  const sentLog: { appId: string; groupId: string; at: number }[] = [];
  const { app, clock } = await createVirtualApp(Root, {
    bots: [
      { appId: 'a', secret: 's' },
      { appId: 'b', secret: 's' },
    ],
    outbound: {
      active: { maxPerMinute: 55, maxRateLimitRetries: 1, rateLimitBackoffMs: 5000 },
    },
    respond: (req) => {
      if (!req.url.pathname.endsWith('/messages')) return undefined;
      const appId = req.headers.get('X-Union-Appid')!;
      const groupId = /\/v2\/groups\/([^/]+)\/messages$/.exec(req.url.pathname)?.[1] ?? '';
      if (appId === 'a' && groupId === 'ga1' && aAttempts === 0) {
        aAttempts++;
        return Response.json({ code: 40054, message: 'rate limit exceeded' }, { status: 429 });
      }
      sentLog.push({ appId, groupId, at: clock.monotonic() });
      return undefined;
    },
  });

  try {
    const sender = app.get(MessageSender);
    const promise = sender.broadcast(
      [
        { scene: 'group', appId: 'a', groupId: 'ga1' },
        { scene: 'group', appId: 'a', groupId: 'ga2' },
        { scene: 'group', appId: 'b', groupId: 'gb1' },
        { scene: 'group', appId: 'b', groupId: 'gb2' },
      ],
      'alert',
      { passive: 'never' },
    );

    await clock.flush();
    // Bot 'a' is now paused for 5000ms; bot 'b' already sent gb1 at t=0.
    assert.equal(app.snapshot().activeOutbound.bots.find((b) => b.appId === 'a')?.paused, true);
    assert.equal(app.snapshot().activeOutbound.bots.find((b) => b.appId === 'b')?.paused, false);

    // At t=1200ms, bot 'b' sends gb2 unimpeded while bot 'a' is still backed off.
    await clock.advance(1200);
    assert.deepEqual(
      sentLog.map((e) => `${e.appId}:${e.groupId}`),
      ['b:gb1', 'b:gb2'],
    );

    // Advance past 5000ms backoff + 1091ms next tick for bot 'a'.
    await clock.advance(4000); // t=5200 -> ga1 retry succeeds
    await clock.advance(1200); // t=6400 -> ga2 succeeds
    const result = await promise;
    assert.equal(result.sent, 4);
    assert.equal(result.failed, 0);
    assert.equal(app.snapshot().activeOutbound.rateLimited, 1);
    assert.deepEqual(
      sentLog.map((e) => `${e.appId}:${e.groupId}`),
      ['b:gb1', 'b:gb2', 'a:ga1', 'a:ga2'],
    );
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('broadcast supports per-recipient message builder, isolates builder/callback errors, and validates contract', async () => {
  @Module({})
  class Root {}

  const reported: Error[] = [];
  const { app, clock, fixture } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 0 } },
    onError: (err) => {
      reported.push(err);
    },
  });

  try {
    const sender = app.get(MessageSender);

    // Validation failures reject with HANDLER_CONTRACT.
    await assert.rejects(
      sender.broadcast(new Array(1) as SendTarget[], 'x'),
      (e: unknown) => e instanceof FrameworkError && e.code === 'HANDLER_CONTRACT',
    );
    await assert.rejects(
      sender.broadcast([], 'x', { priority: 'urgent' as 'high' }),
      (e: unknown) => e instanceof FrameworkError && e.code === 'HANDLER_CONTRACT',
    );
    await assert.rejects(
      sender.broadcast([], 'x', { ttlMs: 0 }),
      (e: unknown) => e instanceof FrameworkError && e.code === 'HANDLER_CONTRACT',
    );

    // Empty broadcast resolves cleanly.
    const empty = await sender.broadcast([], 'noop');
    assert.equal(empty.total, 0);
    assert.equal(empty.sent, 0);

    // Dynamic builder with { target, ...meta } items; one builder throws, one callback throws.
    interface AdventureRecipient {
      readonly target: SendTarget;
      readonly role: string;
      readonly shouldFail?: boolean;
    }
    const recipients: AdventureRecipient[] = [
      { target: { scene: 'group', appId: 'b1', groupId: 'g1' }, role: '花姐' },
      { target: { scene: 'group', appId: 'b1', groupId: 'g2' }, role: '坏数据', shouldFail: true },
      { target: { scene: 'group', appId: 'b1', groupId: 'g3' }, role: '道长' },
    ];
    const result = await sender.broadcast(
      recipients,
      (item) => {
        if (item.shouldFail) throw new Error('builder boom');
        return `恭喜 ${item.role} 触发奇遇`;
      },
      {
        onItemResult(item) {
          if (item.index === 0) throw new Error('callback boom');
        },
      },
    );

    assert.equal(result.total, 3);
    assert.equal(result.sent, 2);
    assert.equal(result.failed, 1);
    assert.equal(result.failures[0]?.index, 1);
    assert.match(result.failures[0]?.error.message ?? '', /builder boom/);
    assert.deepEqual(
      fixture.botMessages.map((m) => m.payload.content),
      ['恭喜 花姐 触发奇遇', '恭喜 道长 触发奇遇'],
    );
    // Callback error was isolated and reported once via onError.
    assert.equal(reported.length, 1);
    assert.match(reported[0]?.message ?? '', /callback boom/);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('app.close() immediately cancels queued active broadcasts and leaves zero pending timers', async () => {
  @Module({})
  class Root {}

  const inFlightGate = Promise.withResolvers<Response>();
  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55 } },
    respond: (req) => {
      if (req.url.pathname.endsWith('/v2/groups/g0/messages')) return inFlightGate.promise;
      return undefined;
    },
  });

  const sender = app.get(MessageSender);
  const broadcastPromise = sender.broadcast(
    Array.from({ length: 20 }, (_, i) => ({
      scene: 'group' as const,
      appId: 'b1',
      groupId: `g${i}`,
    })),
    'bulk',
    { priority: 'low', passive: 'never' },
  );

  await clock.flush();
  assert.equal(app.snapshot().activeOutbound.active, 1);
  assert.equal(app.snapshot().activeOutbound.pending, 19);

  // Close app while 19 broadcasts are still queued and g0 is in-flight.
  const closing = app.close();
  // Release the 1 in-flight HTTP request — shutdown completes without waiting for the 19 queued items!
  inFlightGate.resolve(Response.json({ id: 'm0' }));
  const [summary] = await Promise.all([broadcastPromise, closing]);

  assert.equal(summary.sent, 1);
  assert.equal(summary.cancelled, 19);
  assert.equal(summary.failed, 0);
  assert.equal(clock.pending, 0);
});

await test('outbound.active and outbound.passiveReuse validate config and enforce queue/abort limits', async () => {
  @Module({})
  class Root {}

  const base: AppOptions = {
    database: { host: '127.0.0.1', user: 'offline', database: 'offline', password: '' },
    bots: [{ appId: 'b1', secret: 's' }],
    logger: silentLogger,
  };
  await assert.rejects(
    Application.create(Root, {
      ...base,
      outbound: { passiveReuse: { enabled: 'yes' as unknown as boolean } },
    }),
    (e: unknown) => e instanceof FrameworkError && e.code === 'CONFIG',
  );
  await assert.rejects(
    Application.create(Root, {
      ...base,
      outbound: { passiveReuse: { fallbackToActive: 'no' as unknown as boolean } },
    }),
    (e: unknown) => e instanceof FrameworkError && e.code === 'CONFIG',
  );
  await assert.rejects(
    Application.create(Root, {
      ...base,
      outbound: { passiveReuse: { ttlMs: 3_600_000 } },
    }),
    (e: unknown) => e instanceof FrameworkError && e.code === 'CONFIG',
  );
  await assert.rejects(
    Application.create(Root, {
      ...base,
      outbound: { passiveReuse: { maxRepliesPerMessage: 51 } },
    }),
    (e: unknown) => e instanceof FrameworkError && e.code === 'CONFIG',
  );
  await assert.rejects(
    Application.create(Root, {
      ...base,
      outbound: { active: { maxPerMinute: 700 } },
    }),
    (e: unknown) => e instanceof FrameworkError && e.code === 'CONFIG',
  );

  // passiveReuse.enabled: false disables passive piggybacking, maxQueuePerBot rejects overflow,
  // and AbortSignal cancels queued broadcast items cleanly.
  const { app, clock, fixture } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: {
      active: { maxPerMinute: 55, maxQueuePerBot: 2 },
      passiveReuse: { enabled: false },
    },
  });
  try {
    await dispatch(app, 'b1', groupPlainMessage('g0', 'plain-disabled', 'hi'));
    assert.equal(app.snapshot().activeOutbound.bots[0]?.passiveWindows, 0);

    const sender = app.get(MessageSender);
    const controller = new AbortController();
    // 1 starts immediately, 2 queue (at maxQueuePerBot=2), 4th fails with QUEUE_FULL.
    const pending = sender.broadcast(
      [
        { scene: 'group', appId: 'b1', groupId: 'g0' },
        { scene: 'group', appId: 'b1', groupId: 'g1' },
        { scene: 'group', appId: 'b1', groupId: 'g2' },
        { scene: 'group', appId: 'b1', groupId: 'g3' },
      ],
      'quota-test',
      { signal: controller.signal },
    );
    await clock.flush();
    controller.abort(new Error('user aborted'));
    const summary = await pending;
    assert.equal(summary.sent, 1);
    assert.equal(summary.sentActive, 1);
    assert.equal(fixture.botMessages[0]?.payload.msg_id, undefined);
    assert.equal(summary.failed, 1);
    assert.equal(summary.cancelled, 2);
    assert.ok(
      summary.failures.some(
        (f) => f.error instanceof FrameworkError && f.error.code === 'QUEUE_FULL',
      ),
    );
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('passive window ignores sibling bot messages (author.bot === true) on both ignored and admitted paths', async () => {
  @Controller()
  class Cmd {
    @Command('echo')
    echo() {
      return 'ok';
    }
  }
  @Module({ controllers: [Cmd] })
  class Root {}

  const { app, clock, fixture } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55 } },
  });
  try {
    const sender = app.get(MessageSender);

    // Human message opens passive window on g1.
    await dispatch(app, 'b1', groupPlainMessage('g1', 'human-1', 'hello'));
    // Sibling bot message arrives later in g1 — must NOT overwrite human-1.
    await dispatch(
      app,
      'b1',
      groupPlainMessage('g1', 'bot-1', 'other bot speaking', undefined, {
        member_openid: 'sibling-bot',
        bot: true,
      }),
    );
    const res1 = await sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g1' }],
      'notice',
      { passive: 'only' },
    );
    assert.equal(res1.sentPassive, 1);
    assert.equal(fixture.botMessages.at(-1)?.payload.msg_id, 'human-1');

    // Sibling bot message on a silent group g-bot-only (both ignored and admitted command) must NOT open a passive window.
    await dispatch(
      app,
      'b1',
      groupPlainMessage('g-bot-only', 'bot-ignored', 'hi', undefined, {
        member_openid: 'sibling-bot',
        bot: true,
      }),
    );
    await dispatch(
      app,
      'b1',
      groupPlainMessage('g-bot-only', 'bot-cmd', '/echo', undefined, {
        member_openid: 'sibling-bot',
        bot: true,
      }),
    );
    const res2 = await sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g-bot-only' }],
      'notice',
      { passive: 'only' },
    );
    assert.equal(res2.expired, 1);
    assert.equal(res2.sent, 0);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('passive fallback occurs at most once per job and V2 permission/rate-limit codes never trigger passive fallback', async () => {
  @Module({})
  class Root {}

  const attempts: { groupId: string; msgId?: string }[] = [];
  const g0Gate = Promise.withResolvers<Response>();
  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55 } },
    respond: (req) => {
      if (!req.url.pathname.endsWith('/messages')) return undefined;
      const groupId = /\/v2\/groups\/([^/]+)\/messages$/.exec(req.url.pathname)?.[1] ?? '';
      const body = req.body as { msg_id?: string };
      attempts.push({ groupId, ...(body.msg_id === undefined ? {} : { msgId: body.msg_id }) });
      if (groupId === 'g0') return g0Gate.promise;
      if (groupId === 'g-fallback' && body.msg_id) {
        return Response.json({ code: 40034005, message: 'msg_id expired' }, { status: 400 });
      }
      if (groupId === 'g-disabled') {
        return Response.json(
          { code: 40034105, message: 'group proactive disabled' },
          { status: 400 },
        );
      }
      if (groupId === 'g-ambiguous') {
        return Response.json({ code: 40034102, message: 'permission denied' }, { status: 400 });
      }
      return undefined;
    },
  });

  try {
    const sender = app.get(MessageSender);

    // 1. Hold active lane with g0 so g-fallback enters active queue after passive rejection.
    const g0Done = sender.broadcast([{ scene: 'group', appId: 'b1', groupId: 'g0' }], 'hold', {
      passive: 'never',
    });
    await clock.flush();

    await dispatch(app, 'b1', groupPlainMessage('g-fallback', 'old-msg', 'hi'));
    await dispatch(app, 'b1', groupPlainMessage('g-disabled', 'dis-msg', 'hi'));
    await dispatch(app, 'b1', groupPlainMessage('g-ambiguous', 'amb-msg', 'hi'));

    const batchDone = sender.broadcast(
      [
        { scene: 'group', appId: 'b1', groupId: 'g-fallback' },
        { scene: 'group', appId: 'b1', groupId: 'g-disabled' },
        { scene: 'group', appId: 'b1', groupId: 'g-ambiguous' },
      ],
      'push',
      { passive: 'prefer' },
    );
    await clock.flush();

    // While g-fallback sits queued after its 1st passive fallback, a fresh message arrives in g-fallback.
    // It MUST NOT promote back to passive a second time!
    await dispatch(app, 'b1', groupPlainMessage('g-fallback', 'fresh-msg', 'new chat'));
    await clock.flush();

    g0Gate.resolve(Response.json({ id: 'm0' }));
    await clock.advance(1200);
    const [g0Res, batchRes] = await Promise.all([g0Done, batchDone]);

    assert.equal(g0Res.sentActive, 1);
    assert.equal(batchRes.sent, 1);
    assert.equal(batchRes.sentActive, 1);
    assert.equal(batchRes.failed, 2);
    assert.equal(app.snapshot().activeOutbound.passiveFallbacks, 1);
    assert.deepEqual(attempts, [
      { groupId: 'g0' },
      { groupId: 'g-fallback', msgId: 'old-msg' },
      { groupId: 'g-disabled', msgId: 'dis-msg' },
      { groupId: 'g-ambiguous', msgId: 'amb-msg' },
      { groupId: 'g-fallback' },
    ]);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('40034100 triggers rate-limit backoff and failed 429 re-enqueue does not stall subsequent jobs', async () => {
  @Module({})
  class Root {}

  let g1Attempts = 0;
  const g1Gate = Promise.withResolvers<Response>();
  const sentGroups: string[] = [];
  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: {
      queueMaxBytes: 1024,
      active: { maxPerMinute: 55, maxRateLimitRetries: 1, rateLimitBackoffMs: 2000 },
    },
    respond: (req) => {
      if (!req.url.pathname.endsWith('/messages')) return undefined;
      const groupId = /\/v2\/groups\/([^/]+)\/messages$/.exec(req.url.pathname)?.[1] ?? '';
      if (groupId === 'g-40034100' && g1Attempts === 0) {
        g1Attempts++;
        return Response.json({ code: 40034100, message: 'proactive rate limit' }, { status: 400 });
      }
      if (groupId === 'g-big-429') {
        return g1Gate.promise;
      }
      sentGroups.push(groupId);
      return undefined;
    },
  });

  try {
    const sender = app.get(MessageSender);

    // 1. 40034100 backs off and retries once cleanly.
    const r1 = sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g-40034100' }],
      'check-40034100',
      { passive: 'never' },
    );
    await clock.flush();
    assert.equal(app.snapshot().activeOutbound.rateLimited, 1);
    await clock.advance(2500);
    const res1 = await r1;
    assert.equal(res1.sentActive, 1);
    assert.deepEqual(sentGroups, ['g-40034100']);

    // 2. When a 429 job cannot re-enqueue due to queueMaxBytes being filled by queued jobs,
    // the lane MUST still schedule the remaining queued job instead of stalling!
    await clock.advance(1200);
    const bigDone = sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g-big-429' }],
      'a'.repeat(600),
      { passive: 'never' },
    );
    await clock.flush();
    const followerDone = sender.broadcast(
      [{ scene: 'group', appId: 'b1', groupId: 'g-follower' }],
      'b'.repeat(600),
      { passive: 'never' },
    );
    await clock.flush();

    // Reject g-big-429 with 429: retainedBytes is already > 600, so re-enqueueing g-big-429 fails with RESOURCE_LIMIT.
    g1Gate.resolve(Response.json({ code: 40054, message: 'rate limit' }, { status: 429 }));
    await clock.flush();
    const bigRes = await bigDone;
    assert.equal(bigRes.failed, 1);
    assert.ok(
      bigRes.failures[0]?.error instanceof FrameworkError &&
        bigRes.failures[0].error.code === 'RESOURCE_LIMIT',
    );

    // Advance past backoff: g-follower MUST still be delivered!
    await clock.advance(2500);
    const followerRes = await followerDone;
    assert.equal(followerRes.sentActive, 1);
    assert.deepEqual(sentGroups, ['g-40034100', 'g-follower']);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('single-bot stop() prevents 429 retry backoff and restarts cleanly via activateAccount', async () => {
  @Module({})
  class Root {}

  const aGate = Promise.withResolvers<Response>();
  let aRestartAttempts = 0;
  const sent: string[] = [];
  const { app, clock } = await createVirtualApp(Root, {
    bots: [
      { appId: 'a', secret: 's' },
      { appId: 'b', secret: 's' },
    ],
    outbound: {
      active: { maxPerMinute: 55, maxRateLimitRetries: 1, rateLimitBackoffMs: 5000 },
    },
    respond: (req) => {
      if (!req.url.pathname.endsWith('/messages')) return undefined;
      const appId = req.headers.get('X-Union-Appid')!;
      const groupId = /\/v2\/groups\/([^/]+)\/messages$/.exec(req.url.pathname)?.[1] ?? '';
      if (appId === 'a' && groupId === 'ga1') return aGate.promise;
      if (appId === 'a' && groupId === 'ga-restart' && aRestartAttempts === 0) {
        aRestartAttempts++;
        return Response.json({ code: 40054, message: 'rate limit' }, { status: 429 });
      }
      sent.push(`${appId}:${groupId}`);
      return undefined;
    },
  });

  try {
    const sender = app.get(MessageSender);
    const broadcastDone = sender.broadcast(
      [
        { scene: 'group', appId: 'a', groupId: 'ga1' },
        { scene: 'group', appId: 'a', groupId: 'ga2' },
        { scene: 'group', appId: 'b', groupId: 'gb1' },
      ],
      'hello',
      { passive: 'never' },
    );
    await clock.flush();

    // Stop only bot 'a' while ga1 is in-flight and ga2 is queued.
    const stoppingA = app.bots.get('a').stop();
    // Resolve ga1 with 429 — because lane.stopping is true, it MUST NOT schedule a 5s retry!
    aGate.resolve(Response.json({ code: 40054, message: 'rate limit' }, { status: 429 }));
    await stoppingA;

    const summary = await broadcastDone;
    assert.equal(summary.sent, 1); // b:gb1 succeeded
    assert.equal(summary.failed, 1); // a:ga1 failed immediately with 429
    assert.equal(summary.cancelled, 1); // a:ga2 cancelled immediately
    assert.equal(clock.monotonic(), 0); // zero backoff delay incurred during stop!

    // Restart bot 'a' and verify 429 retry works normally again after activateAccount().
    await app.bots.get('a').start();
    const restarted = sender.broadcast(
      [{ scene: 'group', appId: 'a', groupId: 'ga-restart' }],
      'back',
      { passive: 'never' },
    );
    await clock.flush();
    await clock.advance(6000); // clears previous 5s pause -> attempt 1 hits 429 (10s backoff)
    await clock.advance(11_000); // attempt 2 succeeds at t=15000
    const restartRes = await restarted;
    assert.equal(restartRes.sentActive, 1);
    assert.deepEqual(sent, ['b:gb1', 'a:ga-restart']);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('O(1) expiry scheduling expires staggered batches accurately and leaves zero pending timers', async () => {
  @Module({})
  class Root {}

  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 55, maxQueuePerBot: 2000 } },
  });
  try {
    const sender = app.get(MessageSender);
    const baselineTimers = clock.pending;
    const shortBatch = sender.broadcast(
      Array.from({ length: 500 }, (_, i) => ({
        scene: 'group' as const,
        appId: 'b1',
        groupId: `s-${i}`,
      })),
      'short',
      { passive: 'only', ttlMs: 1000 },
    );
    const longBatch = sender.broadcast(
      Array.from({ length: 500 }, (_, i) => ({
        scene: 'group' as const,
        appId: 'b1',
        groupId: `l-${i}`,
      })),
      'long',
      { passive: 'only', ttlMs: 3000 },
    );
    await clock.flush();
    assert.equal(app.snapshot().activeOutbound.pending, 1000);

    await clock.advance(1000);
    const shortRes = await shortBatch;
    assert.equal(shortRes.expired, 500);
    assert.equal(app.snapshot().activeOutbound.pending, 500);

    await clock.advance(2000);
    const longRes = await longBatch;
    assert.equal(longRes.expired, 500);
    assert.equal(app.snapshot().activeOutbound.pending, 0);
    assert.equal(clock.pending, baselineTimers);
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('getGroupBotState exposes typed QQClient & QQApi methods with offline fixture defaults and validation', async () => {
  let stateFromCtx: boolean | undefined;

  @Controller()
  class Cmd {
    @Command('state')
    async state(@Ctx() ctx: MessageContext) {
      if (ctx.scene !== 'group') return 'private';
      const s = await ctx.client.getGroupBotState(ctx.groupId);
      stateFromCtx = s.allowProactiveMsg;
      return `${s.allowProactiveMsg}:${s.recvMsgSetting ?? ''}:${s.memberRole ?? ''}`;
    }
  }
  @Module({ controllers: [Cmd] })
  class Root {}

  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    respond: (req) => {
      if (req.url.pathname === '/v2/groups/g-partial/bot_state') {
        return Response.json({ allow_proactive_msg: false, recv_msg_setting: 'only_mention' });
      }
      if (req.url.pathname === '/v2/groups/g-admin/bot_state') {
        return Response.json({
          allow_proactive_msg: true,
          member_role: 'admin',
          admin_permissions: [
            { permission: 'remove_member', group_authorized: false },
            { permission: 'at_all_members', group_authorized: true },
            { permission: 'future_item', group_authorized: true },
          ],
        });
      }
      if (req.url.pathname === '/v2/groups/g-empty/bot_state') {
        return Response.json({ allow_proactive_msg: true, admin_permissions: [] });
      }
      if (req.url.pathname === '/v2/groups/g-invalid/bot_state') {
        return Response.json({
          allow_proactive_msg: true,
          admin_permissions: [{ permission: 'remove_member', group_authorized: 'false' }],
        });
      }
      if (req.url.pathname === '/v2/groups/g-bad/bot_state') {
        return Response.json({ allow_proactive_msg: 'yes' });
      }
      if (req.url.pathname === '/v2/groups/g-bad-role/bot_state') {
        return Response.json({ allow_proactive_msg: true, member_role: 123 });
      }
      return undefined;
    },
  });

  try {
    const client = app.bots.get('b1').client;

    // 1. Default offline fixture response on QQClient and QQApi.
    const defaultState = await client.getGroupBotState('g-default');
    assert.equal(defaultState.allowProactiveMsg, true);
    assert.equal(defaultState.memberOpenId, 'offline-bot');
    assert.equal(defaultState.joinedAt, '2026-01-01T00:00:00Z');
    assert.equal(defaultState.joinedTimestamp, Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(defaultState.recvMsgSetting, 'all');
    assert.equal(defaultState.memberRole, 'member');
    assert.equal(Object.isFrozen(defaultState), true);

    const rawState = await client.api.getGroupBotState('g-default');
    assert.equal(rawState.allow_proactive_msg, true);
    assert.equal(rawState.recv_msg_setting, 'all');

    // 2. Partial response omits absent optional fields cleanly.
    const partial = await client.getGroupBotState('g-partial');
    assert.deepEqual(partial, { allowProactiveMsg: false, recvMsgSetting: 'only_mention' });

    const admin = await client.getGroupBotState('g-admin');
    assert.deepEqual(admin.adminPermissions, [
      { permission: 'remove_member', groupAuthorized: false },
      { permission: 'at_all_members', groupAuthorized: true },
      { permission: 'future_item', groupAuthorized: true },
    ]);
    assert.ok(
      Object.isFrozen(admin.adminPermissions) && Object.isFrozen(admin.adminPermissions?.[0]),
    );
    const rawAdmin = await client.api.getGroupBotState('g-admin');
    assert.equal(rawAdmin.admin_permissions?.[0]?.group_authorized, false);
    assert.ok(Object.isFrozen(rawAdmin.admin_permissions));
    assert.deepEqual((await client.getGroupBotState('g-empty')).adminPermissions, []);
    await assert.rejects(
      client.getGroupBotState('g-invalid'),
      (e: unknown) => e instanceof FrameworkError && e.code === 'PROTOCOL',
    );

    // 3. Works via ctx.client inside a message handler.
    await dispatch(app, 'b1', groupAtMessage('g-ctx', 'm-state', '/state'));
    assert.equal(stateFromCtx, true);

    // 4. Protocol & parameter validation.
    await assert.rejects(
      client.getGroupBotState('g-bad'),
      (e: unknown) => e instanceof FrameworkError && e.code === 'PROTOCOL',
    );
    await assert.rejects(
      client.getGroupBotState('g-bad-role'),
      (e: unknown) => e instanceof FrameworkError && e.code === 'PROTOCOL',
    );
    await assert.rejects(
      client.getGroupBotState('..'),
      (e: unknown) => e instanceof FrameworkError && e.code === 'HANDLER_CONTRACT',
    );
    await assert.rejects(
      client.api.getGroupBotState('..'),
      (e: unknown) => e instanceof FrameworkError && e.code === 'CONFIG',
    );
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('a failed broadcast keeps the delivery context for code 22009 on its receipt', async () => {
  @Module({})
  class Root {}
  const { app } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 's' }],
    outbound: { active: { maxPerMinute: 0 } },
    respond: (req) =>
      req.url.pathname.endsWith('/messages')
        ? Response.json({ err_code: '22009' }, { status: 400 })
        : undefined,
  });
  try {
    const sender = app.get(MessageSender);
    const target = { scene: 'group' as const, appId: 'b1', groupId: 'g' };
    await dispatch(app, 'b1', groupPlainMessage('g', 'm1', 'hi'));
    const passive = await sender.broadcast([target], 'passive', { passive: 'only' });
    assert.equal(passive.failed, 1);
    assert.equal(classifyQQError(passive.failures[0]!.error).kind, 'passive-rejected');
    const active = await sender.broadcast([target], 'active', { passive: 'never' });
    assert.equal(active.failed, 1);
    assert.equal(classifyQQError(active.failures[0]!.error).kind, 'rate-limited');
  } finally {
    await app.close();
  }
});

await test('passive reply errors fall back once while content and permission errors keep the window', async () => {
  @Module({})
  class Root {}

  const fallback = [40034128, 40034024, 40054005, 304103, 22009];
  const terminal = [40034006, 40034011, 50056, 40054002, 40011026, 11255, 40054007, 999999];
  const groups = [...fallback, ...terminal].map(String);
  const attempts: string[] = [];
  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'b1', secret: 'fixture-secret' }],
    outbound: { active: { maxPerMinute: 0 } },
    respond: (req) => {
      if (!req.url.pathname.endsWith('/messages')) return undefined;
      const groupId = req.url.pathname.split('/').at(-2)!;
      const code = Number(groupId);
      const { msg_id } = req.body as { msg_id?: string };
      attempts.push(groupId);
      if (!msg_id && fallback.includes(code)) return undefined;
      // Unrelated platform failures can still mention a reply reference.
      return Response.json({ code, message: 'msg_id expired' }, { status: 400 });
    },
  });

  try {
    for (const group of groups)
      await dispatch(app, 'b1', groupPlainMessage(group, `m-${group}`, 'hi'));

    const result = await app.get(MessageSender).broadcast(
      groups.map((groupId) => ({ scene: 'group' as const, appId: 'b1', groupId })),
      'check',
      { passive: 'prefer' },
    );
    assert.equal(result.sent, fallback.length);
    assert.equal(result.sentActive, fallback.length);
    assert.equal(result.failed, terminal.length);
    const snapshot = app.snapshot().activeOutbound;
    assert.equal(snapshot.passiveFallbacks, fallback.length);
    assert.equal(snapshot.bots[0]?.passiveWindows, terminal.length);
    for (const code of [...fallback, ...terminal])
      assert.equal(
        attempts.filter((id) => id === String(code)).length,
        fallback.includes(code) ? 2 : 1,
        `attempts for ${code}`,
      );
  } finally {
    await app.close();
    assert.equal(clock.pending, 0);
  }
});

await test('large passive and routed broadcasts leave capacity for interactive replies', async () => {
  @Controller()
  class Ping {
    @Command('ping') ping() {
      return 'pong';
    }
  }
  @Module({ controllers: [Ping] })
  class Root {}
  const bots = Array.from({ length: 20 }, (_, i) => ({ appId: 'bot' + i, secret: 'fixture' }));
  const gate = Promise.withResolvers<void>();
  const { app, clock, fixture } = await createVirtualApp(Root, {
    bots,
    groupMembers: { enabled: false },
    respond: ({ body }) =>
      (body as { content?: string } | undefined)?.content === 'bulk'
        ? gate.promise.then(() => Response.json({ id: 'batch' }))
        : undefined,
  });
  try {
    const targets = Array.from({ length: 2500 }, (_, i) => ({
      scene: 'group' as const,
      appId: 'bot' + (i % 20),
      groupId: 'group' + i,
    }));
    for (const { appId, groupId } of targets) {
      enqueue(app, appId, groupPlainMessage(groupId, groupId));
      if (app.snapshot().inbound.pending >= 500) await clock.flush();
    }
    await clock.flush();
    const sender = app.get(MessageSender);
    const direct = sender.broadcast(targets, 'bulk', { priority: 'low', passive: 'only' });
    await clock.flush();
    assert.ok(app.snapshot().outbound.active < 64);
    assert.equal(await dispatch(app, 'bot0', groupAtMessage('live', 'live', '/ping')), 'accepted');
    assert.equal(fixture.messages.at(-1)?.payload.content, 'pong');
    gate.resolve();
    assert.equal((await direct).sentPassive, targets.length);
    const routed = await sender.broadcast(
      targets.map(({ scene, groupId }) => ({ scene, groupId })),
      'bulk',
      { priority: 'low', passive: 'only' },
    );
    assert.equal(routed.sentPassive, targets.length);
    assert.equal(app.snapshot().outbound.rejections.queueFull, 0);
  } finally {
    gate.resolve();
    await app.close();
  }
});

await test('deferred promotion lets replies go first and releases the last idle slot', async () => {
  @Controller()
  class Commands {
    @Command('ping') ping() {
      return 'pong';
    }
    @Command('silent') silent() {}
  }
  @Module({ controllers: [Commands] })
  class Root {}
  for (const cap of [1, 2]) {
    const { app, fixture, clock } = await createVirtualApp(Root, {
      bots: [{ appId: 'a', secret: 'fixture' }],
      outbound: { passiveReuse: { maxRepliesPerMessage: cap } },
    });
    try {
      const waiting = app
        .get(MessageSender)
        .broadcast([{ scene: 'group', appId: 'a', groupId: 'g' }], 'notice', {
          passive: 'only',
          ttlMs: 100,
          priority: 'low',
        });
      await dispatch(app, 'a', groupAtMessage('g', 'm', cap === 1 ? '/silent' : '/ping'));
      await clock.advance(100);
      assert.equal((await waiting).sentPassive, 1);
      assert.deepEqual(
        fixture.messages.map((m) => m.payload.content),
        cap === 1 ? ['notice'] : ['pong', 'notice'],
      );
    } finally {
      await app.close();
    }
  }
});

await test('long TTLs are scheduled in safe chunks and private targets never wait for a group window', async (t) => {
  @Module({})
  class Root {}
  const { app, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'a', secret: 'fixture' }],
  });
  t.after(() => app.close());
  const sender = app.get(MessageSender);
  const timer = t.mock.method(clock, 'timeout');
  const options = { passive: 'only' as const, ttlMs: 2592000000 };
  const privateJob = sender.broadcast(
    [{ appId: 'a', scene: 'private', userId: 'p' }],
    'private',
    options,
  );
  assert.equal(app.snapshot().activeOutbound.pending, 0);
  assert.equal((await privateJob).expired, 1);
  const group = sender.broadcast([{ appId: 'a', scene: 'group', groupId: 'g' }], 'group', options);
  assert.equal(timer.mock.calls.at(-1)?.arguments[1], 2147483647);
  await clock.advance(2147483647);
  assert.equal(app.snapshot().activeOutbound.pending, 1);
  await clock.advance(options.ttlMs - 2147483647);
  assert.equal((await group).expired, 1);
});

await test('local validation and invalid replacements consume neither active quota nor passive sequence', async (t) => {
  @Module({})
  class Root {}
  const { app, fixture, clock } = await createVirtualApp(Root, {
    bots: [{ appId: 'a', secret: 'fixture' }],
    outbound: { active: { maxPerMinute: 1 }, passiveReuse: { maxRepliesPerMessage: 1 } },
  });
  t.after(() => app.close());
  const sender = app.get(MessageSender);
  const target = { appId: 'a', scene: 'group' as const, groupId: 'g' };
  await dispatch(app, 'a', groupPlainMessage('g', 'm'));
  for (const passive of ['only', 'never'] as const)
    await assert.rejects(sender.sendMessage(target, 'bad', { timeoutMs: 0, passive }), {
      code: 'CONFIG',
    });
  const upload = await app.bots
    .get('a')
    .client.uploadImage({ scene: 'group', groupId: 'other' }, 'https://example.invalid/image');
  const result = await sender.broadcast([target], 'x'.repeat(1500), {
    passive: 'only',
    beforeSend: () => image(upload),
  });
  assert.equal(result.failed, 1);
  assert.match(result.failures[0]!.error.message, /different bot, origin or target/);
  await sender.sendMessage(target, 'p', { passive: 'only' });
  const sent = sender.sendMessage(target, 'a', { passive: 'never' });
  await clock.flush();
  assert.equal(app.snapshot().activeOutbound.pending, 0);
  await sent;
  assert.deepEqual(
    fixture.messages.map((m) => [m.payload.content, m.payload.msg_seq]),
    [
      ['p', 1],
      ['a', undefined],
    ],
  );
});

await test('drain finishes an admitted passive claim even before its scope tail has run', async () => {
  @Module({})
  class Root {}
  const { app } = await createVirtualApp(Root, { bots: [{ appId: 'a', secret: 'fixture' }] });
  await dispatch(app, 'a', groupPlainMessage('g', 'm'));
  const work = app
    .get(MessageSender)
    .broadcast([{ scene: 'group', appId: 'a', groupId: 'g' }], 'accepted', { passive: 'only' });
  await app.close();
  assert.equal((await work).sentPassive, 1);
});
