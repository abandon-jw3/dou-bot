import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { BackgroundTasks, Injectable, Module, type BackgroundTaskContext } from '../src/index.js';
import { Application } from '../src/core/application.js';
import { ApplicationTasks } from '../src/core/background-tasks.js';
import {
  createFixtures,
  noopTransport,
  OFFLINE_DATABASE,
  silentLogger,
} from '../src/testing/fixtures.js';
import { memoryPersistence } from '../src/testing/memory-persistence.js';
import { FakeClock } from './fake-clock.js';

await test('jobs start once after readiness, drain before dependencies, and expose bounded diagnostics', async (t) => {
  const clock = new FakeClock();
  const gate = Promise.withResolvers<void>();
  const events: string[] = [];
  const ready = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  @Injectable()
  class Worker {
    constructor(private readonly tasks: BackgroundTasks) {}
    async onApplicationReady() {
      this.tasks.schedule('groups.scan', {
        schedule: { initialDelayMs: 5, intervalMs: 50 },
        run: async ({ signal }) => {
          events.push('active');
          signal.addEventListener('abort', () => events.push('abort'), { once: true });
          await gate.promise;
          events.push('done');
        },
      });
      entered.resolve();
      await ready.promise;
    }
    onApplicationStopping() {
      events.push('stopping');
    }
    onModuleDestroy() {
      events.push('destroy');
    }
  }
  @Module({ providers: [Worker] })
  class Root {}
  const app = await Application.create(
    Root,
    {
      bots: [
        { appId: 'a', secret: 'offline' },
        { appId: 'b', secret: 'offline' },
      ],
      database: OFFLINE_DATABASE,
      logger: silentLogger,
      diagnostics: { enabled: true },
    },
    {
      clock,
      transport: noopTransport,
      fetch: createFixtures({}).fetcher,
      persistence: memoryPersistence(),
    },
  );
  t.after(async () => {
    gate.resolve();
    ready.resolve();
    await app.close();
  });
  assert.equal(app.snapshot().backgroundTasks, undefined);
  const starting = app.start();
  await entered.promise;
  await clock.advance(300);
  assert.deepEqual(events, []);
  assert.equal(app.snapshot().backgroundTasks?.tasks[0]?.state, 'pending');
  ready.resolve();
  await starting;
  await clock.advance(125);
  assert.deepEqual(events, ['active']);
  const snapshot = app.snapshot().backgroundTasks!;
  assert.equal(snapshot.running, 1);
  assert.equal(snapshot.tasks[0]?.runningMs, 120);
  assert.equal(
    app.diagnostics.snapshot().metrics.find((m) => m.stage === 'background.run')?.active,
    1,
  );
  const closing = app.close();
  assert.equal(app.snapshot().backgroundTasks?.draining, 1);
  assert.deepEqual(events, ['active', 'abort']);
  await clock.advance(50);
  assert.equal(app.snapshot().backgroundTasks?.running, 1);
  assert.deepEqual(events, ['active', 'abort', 'stopping']);
  gate.resolve();
  await closing;
  assert.deepEqual(events, ['active', 'abort', 'stopping', 'done', 'destroy']);
  const after = app.get(BackgroundTasks).snapshot();
  assert.equal(after.draining, 0);
  assert.equal(after.tasks[0]?.lastDurationMs, 170);
  assert.equal(after.tasks[0]?.lastOutcome, 'cancelled');
  assert.equal(after.tasks[0]?.nextRunAt, undefined);
  assert.equal(
    app.diagnostics.snapshot().metrics.find((m) => m.stage === 'background.run')?.outcomes
      .cancelled,
    1,
  );
  assert.equal(snapshot.tasks[0]?.state, 'running');
  assert.ok(Object.isFrozen(after.tasks[0]) && Object.isFrozen(after.tasks));
  assert.throws(
    () => app.get(BackgroundTasks).schedule('late', { schedule: { delayMs: 1 }, run: () => {} }),
    { code: 'INVALID_STATE' },
  );
  assert.equal(clock.pending, 0);
});

await test('only explicitly retryable work repeats and cancellation discards retry timers', async () => {
  const clock = new FakeClock();
  const log: unknown[] = [];
  const tasks = new ApplicationTasks(clock, { ...silentLogger, warn: (...args) => log.push(args) });
  const start = clock.wallTime();
  const attempts: BackgroundTaskContext[] = [];
  const transient = Error('private credential');
  const job = tasks.schedule('retry', {
    schedule: { delayMs: 1 },
    run: (ctx) => {
      attempts.push(ctx);
      if (ctx.attempt < 3) throw transient;
    },
    retry: { delaysMs: [10, 20], shouldRetry: (error) => error === transient },
  });
  const aborted = tasks.schedule('cancel', {
    schedule: { delayMs: 1 },
    run: () => Promise.reject(transient),
    retry: { delaysMs: [20], shouldRetry: () => true },
  });
  const never = tasks.schedule('billing', {
    schedule: { delayMs: 1 },
    run: () => {
      throw transient;
    },
  });
  tasks.start();
  await clock.advance(1);
  assert.equal(job.snapshot().nextRunAt, start + 11);
  assert.equal(job.snapshot().state, 'retrying');
  await aborted.stop();
  await clock.advance(30);
  assert.deepEqual(
    attempts.map((x) => [x.attempt, x.scheduledAt]),
    [
      [1, start + 1],
      [2, start + 1],
      [3, start + 1],
    ],
  );
  assert.equal(job.snapshot().state, 'completed');
  assert.equal(job.snapshot().failures, 2);
  assert.equal(job.snapshot().retries, 2);
  assert.equal(never.snapshot().state, 'failed');
  assert.equal(never.snapshot().runs, 1);
  assert.equal(aborted.snapshot().runs, 1);
  assert.doesNotMatch(JSON.stringify([log, tasks.snapshot()]), /private credential/u);
  assert.equal(clock.pending, 0);
  await tasks.stop();
});

await test('calendar jobs observe clock corrections, never replay missed slots and isolate invalid plans', async () => {
  const clock = new FakeClock();
  const tasks = new ApplicationTasks(clock, silentLogger);
  const slots: number[] = [];
  const base = clock.wallTime();
  const gate = Promise.withResolvers<void>();
  const normal = tasks.schedule('daily', {
    schedule: { nextAt: (after) => after + 100 },
    run: async ({ scheduledAt }) => {
      slots.push(scheduledAt);
      await gate.promise;
    },
  });
  const bad = tasks.schedule('invalid', {
    schedule: { nextAt: (after) => after },
    run: () => assert.fail(),
  });
  tasks.start();
  assert.equal(bad.snapshot().state, 'failed');
  clock.jumpWall(-50);
  await clock.advance(100);
  assert.deepEqual(slots, []);
  await clock.advance(50);
  await clock.advance(250);
  assert.deepEqual(slots, [base + 100]);
  gate.resolve();
  await clock.flush();
  assert.equal(normal.snapshot().nextRunAt, base + 450);
  await clock.advance(100);
  assert.deepEqual(slots, [base + 100, base + 450]);
  await tasks.stop();
  assert.equal(clock.pending, 0);
});

await test('late registrations are per application and intervals use completion or the next fixed slot', async () => {
  const clock = new FakeClock();
  const first = new ApplicationTasks(clock, silentLogger);
  const second = new ApplicationTasks(clock, silentLogger);
  const gate = Promise.withResolvers<void>();
  const base = clock.wallTime();
  const run = () => gate.promise;
  const schedule = { intervalMs: 10 };
  first.start();
  second.start();
  const a = first.schedule('same', { run, schedule });
  const b = second.schedule('same', { run, schedule: { ...schedule, cadence: 'rate' } });
  assert.throws(() => first.schedule('same', { run, schedule }), { code: 'CONFIG' });
  assert.throws(() => first.schedule('x', { run, schedule: { intervalMs: 0 } }), {
    code: 'CONFIG',
  });
  assert.throws(
    () => first.schedule('y', { run, schedule, retry: { delaysMs: [], shouldRetry: () => true } }),
    { code: 'CONFIG' },
  );
  assert.throws(() => first.schedule('z', { run, schedule: { intervalMs: 1, delayMs: 1 } }), {
    code: 'CONFIG',
  });
  await clock.advance(35);
  assert.equal(first.snapshot().running, 1);
  gate.resolve();
  await clock.flush();
  assert.equal(a.snapshot().nextRunAt, base + 45);
  assert.equal(b.snapshot().nextRunAt, base + 40);
  await first.stop();
  await clock.advance(5);
  assert.equal(a.snapshot().runs, 1);
  assert.equal(b.snapshot().runs, 2);
  await second.stop();
});

await test('an unsuccessful startup never arms the jobs of earlier ready hooks', async () => {
  const clock = new FakeClock();
  let ran = false;
  @Injectable()
  class Worker {
    constructor(private readonly tasks: BackgroundTasks) {}
    onApplicationReady() {
      this.tasks.schedule('delayed', {
        schedule: { delayMs: 0 },
        run: () => {
          ran = true;
        },
      });
      throw Error('readiness failed');
    }
  }
  @Module({ providers: [Worker] })
  class Root {}
  const app = await Application.create(
    Root,
    { bots: [{ appId: 'a', secret: 'offline' }], database: OFFLINE_DATABASE, logger: silentLogger },
    {
      clock,
      transport: noopTransport,
      fetch: createFixtures({}).fetcher,
      persistence: memoryPersistence(),
    },
  );
  try {
    await assert.rejects(app.start(), /readiness failed/u);
    await clock.advance(100);
    assert.equal(ran, false);
    assert.equal(app.snapshot().backgroundTasks?.tasks[0]?.state, 'stopped');
    assert.equal(clock.pending, 0);
  } finally {
    await app.close();
  }
});

await test('retaining task diagnostics after shutdown releases callbacks and application resources', async () => {
  const source = `
    import assert from 'node:assert/strict';
    import { setImmediate as tick } from 'node:timers/promises';
    import { BackgroundTasks, Module } from ${JSON.stringify(new URL('../src/index.js', import.meta.url).href)};
    import { createMultiTestApplication } from ${JSON.stringify(new URL('../src/testing/index.js', import.meta.url).href)};
    class Root {}
    Module({})(Root);
    async function open() {
      const {app}=await createMultiTestApplication(Root,{diagnostics:{enabled:true}});
      await app.start();
      const tasks=app.get(BackgroundTasks);
      const handle=tasks.schedule('fixture',{schedule:{delayMs:100000},run:()=>app.status});
      await app.close();
      return {handle,tasks,reference:new WeakRef(app)};
    }
    const {handle,tasks,reference}=await open();
    for(let i=0;i<30 && reference.deref();i++){await tick();global.gc();}
    assert.ok(!reference.deref(),'a closed application was retained');
    assert.equal(handle.snapshot().state,'stopped');
    assert.equal(tasks.snapshot().running,0);
  `;
  await promisify(execFile)(
    process.execPath,
    ['--expose-gc', '--input-type=module', '-e', source],
    { timeout: 10000 },
  );
});

await test('incorrect async planning callbacks cannot crash the process or repeat a write', async () => {
  const clock = new FakeClock();
  const tasks = new ApplicationTasks(clock, silentLogger);
  const invalid = async () => {
    await Promise.resolve();
    throw new Error('invalid planner');
  };
  const calendar = tasks.schedule('wrong-calendar', {
    // @ts-expect-error Rejected async planners must be contained for JavaScript callers.
    schedule: { nextAt: invalid },
    run: () => assert.fail('invalid schedule fired'),
  });
  const write = tasks.schedule('write', {
    schedule: { delayMs: 0 },
    run: () => {
      throw new Error('write failed');
    },
    // @ts-expect-error An async policy is not permission to repeat an operation.
    retry: { delaysMs: [5], shouldRetry: invalid },
  });
  tasks.start();
  await clock.advance(30);
  assert.equal(calendar.snapshot().state, 'failed');
  assert.equal(write.snapshot().runs, 1);
  assert.equal(write.snapshot().retries, 0);
  await tasks.stop();
});
