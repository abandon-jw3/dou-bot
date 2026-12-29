import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import {
  AppFactory,
  BotManager,
  MessageSender,
  Database,
  GroupRoutes,
  Module,
  Controller,
  Injectable,
  Command,
  Ctx,
  Cooldown,
  OnAttachment,
  OnButton,
  QQApiError,
  image,
} from '../src/index.js';
import type {
  AppOptions,
  MessageContext,
  ButtonContext,
  PostgresDatabaseOptions,
  QQDispatch,
  SendTarget,
} from '../src/index.js';
import { Application } from '../src/core/application.js';
import { createMultiTestApplication } from '../src/testing/index.js';
import { PersistentGroupRoutes } from '../src/core/group-routes.js';
import { IdentityStore } from '../src/database/identity-store.js';
import { MemoryPersistence, memoryPersistence } from '../src/testing/memory-persistence.js';
import { createFixtures } from '../src/testing/fixtures.js';
import { OutboundQueue, outboundSettings } from '../src/core/outbound.js';
import { FakeClock } from './fake-clock.js';
import {
  errorCode as code,
  messageEvent,
  qqServer,
  serve,
  silentLogger as silent,
  until,
} from './helpers.js';
import { createPrivateKey, sign } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const bots = [{ appId: 'a' }, { appId: 'b' }];
const config = (): AppOptions & { database: PostgresDatabaseOptions } => ({
  database: { host: '127.0.0.1', user: 'test', password: '', database: 'test' },
  bots: bots.map((bot) => ({ ...bot, secret: 'fixture-secret' })),
  logger: silent,
});
const privateMessage = (id: string, content: string): QQDispatch =>
  messageEvent(content, { id, scene: 'private', user: 'same-user' });
const groupMessage = (id: string, group: string): QQDispatch =>
  messageEvent('/ping', { id, scene: 'group', group, user: 'same-user' });

await test('create validates without constructing providers; one shared service/pool and ordered application hooks', async () => {
  const calls: string[] = [];
  @Injectable()
  class Shared {
    constructor(
      readonly database: Database,
      readonly bots: BotManager,
    ) {
      calls.push('construct');
    }
    onModuleInit() {
      calls.push('init');
    }
    onApplicationReady() {
      assert.equal(this.bots.list().length, 2);
      calls.push('ready');
    }
    onApplicationStopping() {
      calls.push('stopping');
    }
    onModuleDestroy() {
      calls.push('destroy');
    }
  }
  @Controller()
  class Commands {
    constructor(readonly shared: Shared) {}
    @Command('ping') ping() {
      return 'pong';
    }
  }
  @Module({ providers: [Shared], controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  assert.deepEqual(calls, []);
  assert.throws(() => h.app.get(Shared), code('INVALID_STATE'));
  await h.app.start();
  const shared = h.app.get(Shared);
  assert.equal(shared.database, h.app.get(Database));
  await Promise.all([
    h.dispatch('a', privateMessage('same', '/ping')),
    h.dispatch('b', privateMessage('same', '/ping')),
  ]);
  assert.deepEqual(h.messages.map((m) => m.appId).sort(), ['a', 'b']);
  await h.app.bots.get('a').stop();
  assert.equal(h.app.status, 'degraded');
  await h.app.bots.get('a').start();
  assert.equal(h.app.status, 'running');
  assert.equal(h.app.get(Shared), shared);
  await h.app.close();
  assert.deepEqual(calls, ['construct', 'init', 'ready', 'stopping', 'destroy']);
  await assert.rejects(h.app.bots.get('a').start(), code('INVALID_STATE'));
  await assert.rejects(h.app.start(), code('INVALID_STATE'));
});

await test('configuration rejects missing database, duplicate bots, ambiguous paths and account-local listener settings', async () => {
  @Module({})
  class Root {}
  const invalid: unknown[] = [
    { bots: [] },
    { ...config(), database: undefined },
    { ...config(), bots: [] },
    { ...config(), bots: [config().bots[0], config().bots[0]] },
    { ...config(), bots: [{ appId: 'a', secret: 'x', transport: { type: 'webhook', port: 1 } }] },
    {
      ...config(),
      bots: [
        { appId: 'a', secret: 'x', transport: { type: 'webhook', path: '/same' } },
        { appId: 'b', secret: 'y', transport: { type: 'webhook', path: '/same' } },
      ],
    },
  ];
  for (const options of invalid)
    await assert.rejects(AppFactory.create(Root, options as AppOptions), code('CONFIG'));
  // A shared provider cannot accidentally capture the first account's client.
  const { QQClient } = await import('../src/index.js');
  @Module({ providers: [{ provide: 'bad', inject: [QQClient], useFactory: () => ({}) }] })
  class Bad {}
  await assert.rejects(AppFactory.create(Bad, config()), code('DEPENDENCY'));
});

await test('same user/event strings are independent across accounts, cooldowns and scoped clients', async () => {
  const saved: MessageContext[] = [];
  @Controller()
  class Commands {
    @Cooldown({ scope: 'command', durationMs: 60000, message: false })
    @Command('ping')
    ping(@Ctx() ctx: MessageContext) {
      saved.push(ctx);
      return ctx.appId;
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  await h.app.start();
  try {
    await assert.rejects(
      h.app.bots
        .get('a')
        .client.sendMessage({ scene: 'group', groupId: 'g', appId: 'b' } as SendTarget, 'wrong'),
      code('HANDLER_CONTRACT'),
    );
    await h.dispatch('a', privateMessage('same', '/ping'));
    await h.dispatch('b', privateMessage('same', '/ping'));
    assert.equal(await h.dispatch('a', privateMessage('same', '/ping')), 'duplicate');
    await h.dispatch('a', privateMessage('next', '/ping'));
    assert.deepEqual(
      saved.map((ctx) => ctx.target.appId),
      ['a', 'b'],
    );
    assert.equal(h.messages.length, 2);
    for (const ctx of saved) await assert.rejects(ctx.client.getSelf(), code('INVALID_STATE'));
    const media = await h.app.bots
      .get('a')
      .client.uploadImage({ scene: 'group', groupId: 'g' }, new Uint8Array([1]));
    await assert.rejects(
      h.app.bots.get('b').client.sendMessage({ scene: 'group', groupId: 'g' }, image(media)),
      code('HANDLER_CONTRACT'),
    );
    await h.app.bots.get('a').stop();
    await h.app.bots.get('a').start();
    await assert.rejects(saved[0]!.client.getSelf(), code('INVALID_STATE'));
    await h.dispatch('a', privateMessage('same', '/ping'));
    assert.equal(h.messages.length, 3);
  } finally {
    await h.app.close();
  }
});

await test('explicit route learning is account-scoped and never changes the preferred sender', async (t) => {
  @Module({})
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  t.after(() => h.app.close());
  await h.app.start();
  const routes = h.app.get(GroupRoutes);
  const a = { scene: 'group' as const, appId: 'a', groupId: 'verified' };
  const b = { ...a, appId: 'b' };
  await assert.rejects(routes.learn({ ...a, appId: 'unknown' }), code('HANDLER_CONTRACT'));
  await assert.rejects(routes.learn({ ...a, groupId: ' ' }), code('HANDLER_CONTRACT'));
  await assert.rejects(routes.learn(a, { identityId: 1, joinedAt: 0 }), code('HANDLER_CONTRACT'));
  await assert.rejects(routes.learn(a, { identityId: 1, joinedAt: 1 }), code('ROUTE_NOT_FOUND'));
  assert.deepEqual(await routes.list(a.groupId), []);
  await routes.learn(a);
  assert.deepEqual(await routes.resolve(a.groupId), a);
  await routes.bind(a);
  await Promise.all([routes.learn(b), routes.learn(b)]);
  assert.deepEqual(await routes.list(a.groupId), [a, b]);
  assert.deepEqual(await routes.resolve(a.groupId), a);
  await routes.unbind(a.groupId);
  await assert.rejects(routes.resolve(a.groupId), code('ROUTE_AMBIGUOUS'));
  assert.equal(h.messages.length, 0);
  await h.app.close();
  await assert.rejects(routes.learn(a), code('INVALID_STATE'));
});

await test('group routing uses account-scoped OpenIDs, explicit preferences and no cross-bot failover', async () => {
  @Controller()
  class Commands {
    @Command('ping') ping() {}
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  await h.app.start();
  const sender = h.app.get(MessageSender);
  const routes = h.app.get(GroupRoutes);
  try {
    await h.dispatch('a', groupMessage('learn', 'group-a'));
    await h.dispatch('b', groupMessage('learn', 'group-b'));
    await sender.sendMessage({ scene: 'group', groupId: 'group-a' }, 'a');
    await sender.sendMessage({ scene: 'group', groupId: 'group-b' }, 'b');
    assert.deepEqual(
      h.messages.map((m) => [m.appId, m.target]),
      [
        ['a', { scene: 'group', groupId: 'group-a' }],
        ['b', { scene: 'group', groupId: 'group-b' }],
      ],
    );
    await assert.rejects(
      sender.sendMessage({ scene: 'group', groupId: 'unknown' }, 'x'),
      code('ROUTE_NOT_FOUND'),
    );
    await routes.bind({ scene: 'group', groupId: 'same-opaque-value', appId: 'a' });
    await h.dispatch('b', groupMessage('other', 'same-opaque-value'));
    assert.equal((await routes.resolve('same-opaque-value')).appId, 'a');
    await routes.unbind('same-opaque-value');
    await assert.rejects(routes.resolve('same-opaque-value'), code('ROUTE_AMBIGUOUS'));
    await routes.bind({ scene: 'group', groupId: 'same-opaque-value', appId: 'b' });
    await h.app.bots.get('b').stop();
    await assert.rejects(
      sender.sendMessage({ scene: 'group', groupId: 'same-opaque-value' }, 'x'),
      code('BOT_UNAVAILABLE'),
    );
    await sender.sendMessage(
      { scene: 'group', groupId: 'same-opaque-value', appId: 'a' },
      'explicit',
    );
    await assert.rejects(
      sender.sendMessage({ scene: 'private', userId: 'user' } as SendTarget, 'x'),
      code('HANDLER_CONTRACT'),
    );
    assert.equal(h.messages.at(-1)?.appId, 'a');
  } finally {
    await h.app.close();
  }
});

await test('shared inbound permits are fair and prompts release/reacquire them without cross-account capture', async () => {
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  @Controller()
  class Commands {
    @Command('hold') async hold(@Ctx() ctx: MessageContext) {
      order.push(ctx.appId);
      await gate.promise;
    }
    @Command('ask') async ask(@Ctx() ctx: MessageContext) {
      const r = await ctx.prompt('question');
      if (r.status === 'received') await r.message.reply(ctx.appId + ':' + r.message.content);
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, {
    bots,
    execution: { concurrency: 1, queueCapacity: 3 },
  });
  await h.app.start();
  try {
    h.enqueue('a', privateMessage('1', '/hold'));
    h.enqueue('a', privateMessage('2', '/hold'));
    h.enqueue('a', privateMessage('3', '/hold'));
    h.enqueue('b', privateMessage('1', '/hold'));
    assert.equal(h.enqueue('b', privateMessage('overflow', '/hold')).status, 'overloaded');
    await tick();
    assert.deepEqual(order, ['a']);
    gate.resolve();
    await h.flush();
    assert.deepEqual(order, ['a', 'b', 'a', 'a']);
    h.enqueue('a', privateMessage('ask', '/ask'));
    h.enqueue('b', privateMessage('ask', '/ask'));
    await until(() => h.messages.length === 2);
    assert.equal(h.app.snapshot().inbound.active, 0);
    h.enqueue('b', privateMessage('answer', 'from-b'));
    h.enqueue('a', privateMessage('answer', 'from-a'));
    await h.flush();
    assert.deepEqual(
      h.messages
        .slice(2)
        .map((m) => [m.appId, m.payload.content])
        .sort(),
      [
        ['a', 'a:from-a'],
        ['b', 'b:from-b'],
      ],
    );
  } finally {
    gate.resolve();
    await h.app.close();
  }
});

await test('outbound queue is bounded, fair, snapshots input and cancels queued work', async () => {
  const gate = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  @Module({})
  class Root {}
  const h = await createMultiTestApplication(Root, {
    bots,
    outbound: { concurrency: 1, queueCapacity: 3 },
    respond: (r) => {
      if (r.body && (r.body as { content?: string }).content === 'hold') {
        entered.resolve();
        return gate.promise;
      }
      return undefined;
    },
  });
  await h.app.start();
  try {
    const first = h.app.bots.get('a').client.sendMessage({ scene: 'group', groupId: 'g' }, 'hold');
    await entered.promise;
    const input = { kind: 'text' as const, content: 'original' };
    const a = h.app.bots.get('a').client.sendMessage({ scene: 'group', groupId: 'g' }, input);
    input.content = 'mutated';
    const abort = new AbortController();
    const cancelled = h.app.bots
      .get('a')
      .client.sendMessage({ scene: 'group', groupId: 'g' }, 'cancel', { signal: abort.signal });
    const b = h.app.bots.get('b').client.sendMessage({ scene: 'group', groupId: 'g' }, 'b');
    await assert.rejects(
      h.app.bots.get('b').client.sendMessage({ scene: 'group', groupId: 'g' }, 'overflow'),
      code('QUEUE_FULL'),
    );
    abort.abort(new Error('cancelled'));
    await assert.rejects(cancelled, /cancelled/);
    gate.resolve(Response.json({ id: 'first' }));
    await Promise.all([first, a, b]);
    assert.deepEqual(
      h.messages.map((m) => m.payload.content),
      ['b', 'original'],
    );
    assert.equal(h.app.snapshot().outbound.retainedBytes, 0);
  } finally {
    gate.resolve(Response.json({ id: 'first' }));
    await h.app.close();
  }
});

await test('queued route lookup counts against outbound capacity before database resolution', async () => {
  @Module({})
  class Root {}
  const storage = new MemoryPersistence();
  const gate = Promise.withResolvers<string | undefined>();
  storage.lookup = async () => ({ candidates: [], explicit: (await gate.promise)! });
  const fixture = createFixtures({});
  const app = await Application.create(
    Root,
    { ...config(), outbound: { concurrency: 1, queueCapacity: 1, active: { maxPerMinute: 0 } } },
    {
      persistence: storage,
      fetch: fixture.fetcher,
      transport: () => ({ start: async () => {}, stop: async () => {} }),
    },
  );
  await app.start();
  const sender = app.get(MessageSender);
  const one = sender.sendMessage({ scene: 'group', groupId: 'g' }, 'one').catch(() => {});
  const two = sender.sendMessage({ scene: 'group', groupId: 'g' }, 'two').catch(() => {});
  await assert.rejects(
    sender.sendMessage({ scene: 'group', groupId: 'g' }, 'three'),
    code('QUEUE_FULL'),
  );
  gate.resolve('a');
  await Promise.all([one, two]);
  await app.close();
});

await test('slow route storage and 429/503 responses stay bounded and preserve each sending account', async () => {
  @Module({})
  class Root {}
  const storage = new MemoryPersistence();
  const gate = Promise.withResolvers<void>();
  const lookup = storage.lookup.bind(storage);
  let reading = 0;
  let maximumReading = 0;
  storage.lookup = async (groupId) => {
    reading++;
    maximumReading = Math.max(maximumReading, reading);
    try {
      await gate.promise;
      return await lookup(groupId);
    } finally {
      reading--;
    }
  };
  const requests: [string, string, string][] = [];
  const fixture = createFixtures({
    respond: (request) => {
      if (!request.url.pathname.endsWith('/messages')) return undefined;
      const appId = request.headers.get('X-Union-Appid')!;
      const content = (request.body as { content: string }).content;
      requests.push([appId, request.url.pathname, content]);
      if (content === 'limited')
        return Response.json({ code: 990001, message: 'fixture throttling' }, { status: 429 });
      if (content === 'unavailable')
        return Response.json({ code: 990002, message: 'fixture outage' }, { status: 503 });
      return undefined;
    },
  });
  const app = await Application.create(
    Root,
    { ...config(), outbound: { concurrency: 2, queueCapacity: 2, active: { maxPerMinute: 0 } } },
    {
      persistence: storage,
      fetch: fixture.fetcher,
      transport: () => ({ start: async () => {}, stop: async () => {} }),
    },
  );
  await app.start();
  try {
    await storage.observe('a', 'ga');
    await storage.observe('b', 'gb');
    const sender = app.get(MessageSender);
    const operations = [
      sender.sendMessage({ scene: 'group', groupId: 'ga' }, 'limited'),
      sender.sendMessage({ scene: 'group', groupId: 'gb' }, 'unavailable'),
      sender.sendMessage({ scene: 'group', groupId: 'ga' }, 'after-a'),
      sender.sendMessage({ scene: 'group', groupId: 'gb' }, 'after-b'),
    ];
    const outcomes = Promise.allSettled(operations);
    await until(() => reading === 2);
    assert.equal(requests.length, 0);
    assert.equal(app.snapshot().outbound.active, 2);
    assert.equal(app.snapshot().outbound.pending, 2);
    await assert.rejects(
      sender.sendMessage({ scene: 'group', groupId: 'ga' }, 'overflow'),
      code('QUEUE_FULL'),
    );
    gate.resolve();
    const results = await outcomes;
    for (const [index, status] of [429, 503].entries()) {
      const result = results[index]!;
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected')
        assert.ok(result.reason instanceof QQApiError && result.reason.httpStatus === status);
    }
    assert.deepEqual(
      results.slice(2).map((result) => result.status),
      ['fulfilled', 'fulfilled'],
    );
    assert.ok(maximumReading <= 2);
    assert.deepEqual(requests, [
      ['a', '/v2/groups/ga/messages', 'limited'],
      ['b', '/v2/groups/gb/messages', 'unavailable'],
      ['a', '/v2/groups/ga/messages', 'after-a'],
      ['b', '/v2/groups/gb/messages', 'after-b'],
    ]);
    assert.equal(app.snapshot().outbound.retainedBytes, 0);
    assert.equal(app.status, 'running');
  } finally {
    gate.resolve();
    await app.close();
  }
});

await test('partial startup failure is isolated, recovery and manual stop preserve shared providers', async () => {
  @Module({})
  class Root {}
  let failing = true;
  const fixture = createFixtures({});
  const app = await Application.create(Root, config(), {
    persistence: new MemoryPersistence(),
    accounts: (id) => ({
      fetch: fixture.fetcher,
      transport: () => ({
        start: () =>
          id === 'b' && failing ? Promise.reject(new Error('failed-b')) : Promise.resolve(),
        stop: async () => {},
      }),
    }),
  });
  await app.start();
  assert.equal(app.status, 'degraded');
  assert.equal(app.bots.get('a').status, 'running');
  assert.equal(app.bots.get('b').status, 'failed');
  failing = false;
  await app.bots.get('b').start();
  assert.equal(app.status, 'running');
  await app.bots.get('a').stop();
  await tick();
  assert.equal(app.bots.get('a').status, 'stopped');
  await app
    .get(MessageSender)
    .sendMessage({ appId: 'b', scene: 'group', groupId: 'b-group' }, 'still-running');
  await app.close();
});

await test('database learning failure never guesses a route and explicit context replies remain usable', async () => {
  @Controller()
  class Commands {
    @Command('ping') ping() {
      return 'pong';
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const storage = new MemoryPersistence();
  storage.observe = () => Promise.reject(new Error('fixture storage failure'));
  const fixture = createFixtures({});
  const errors: string[] = [];
  const app = await Application.create(
    Root,
    {
      ...config(),
      onError: (_e, c) => {
        errors.push(c.phase);
      },
    },
    {
      persistence: storage,
      fetch: fixture.fetcher,
      transport: () => ({ start: async () => {}, stop: async () => {} }),
    },
  );
  await app.start();
  try {
    const event = groupMessage('g', 'g');
    const result = app.runtime('a').execution.accept(event, 256);
    assert.ok('done' in result);
    await result.done;
    assert.equal(fixture.messages[0]?.payload.content, 'pong');
    assert.ok(errors.includes('routing'));
    await assert.rejects(
      app.get(MessageSender).sendMessage({ scene: 'group', groupId: 'g' }, 'x'),
      code('ROUTE_NOT_FOUND'),
    );
  } finally {
    await app.close();
  }
});

await test('mixed WS/Webhook routes verify path, header and signature for the configured account', async () => {
  @Controller()
  class Commands {
    @Command('ping') ping(@Ctx() ctx: MessageContext) {
      return ctx.appId;
    }
    @OnButton('press') async press(@Ctx() ctx: ButtonContext) {
      await ctx.send(ctx.appId);
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const backend = await qqServer();
  const secret = '0123456789abcdef';
  const app = await Application.create(
    Root,
    {
      ...config(),
      bots: [
        {
          appId: 'a',
          secret,
          api: { baseUrl: backend.url, tokenEndpoint: backend.url + '/app/getAppAccessToken' },
          transport: { type: 'ws' },
        },
        {
          appId: 'b',
          secret,
          api: { baseUrl: backend.url, tokenEndpoint: backend.url + '/app/getAppAccessToken' },
          transport: { type: 'webhook' },
        },
      ],
      webhook: { listen: false },
    },
    { persistence: new MemoryPersistence() },
  );
  const host = await serve(app.webhookHandler());
  await app.start();
  try {
    backend.sockets[0]!.send(JSON.stringify({ ...privateMessage('same', '/ping'), s: 2 }));
    const body = JSON.stringify(privateMessage('same', '/ping'));
    const ts = String(Math.floor(Date.now() / 1000));
    const key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        Buffer.from(secret.repeat(2)),
      ]),
      format: 'der',
      type: 'pkcs8',
    });
    const headers = {
      'x-bot-appid': 'b',
      'x-signature-timestamp': ts,
      'x-signature-ed25519': sign(null, Buffer.from(ts + body), key).toString('hex'),
    };
    assert.equal((await fetch(host.url + '/qq/b', { method: 'POST', headers, body })).status, 200);
    assert.equal(
      (
        await fetch(host.url + '/qq/b', {
          method: 'POST',
          headers: { ...headers, 'x-bot-appid': 'a' },
          body,
        })
      ).status,
      403,
    );
    assert.equal((await fetch(host.url + '/qq/a', { method: 'POST', headers, body })).status, 404);
    await until(() => backend.messages.length === 2);
    assert.deepEqual(backend.messages.map((m) => m.content).sort(), ['a', 'b']);
    await app.bots.get('a').stop();
    assert.equal((await fetch(host.url + '/qq/b', { method: 'POST', headers, body })).status, 200);
  } finally {
    await app.close();
    await host.close();
    await backend.close();
  }
});

await test('one external WS provider fans out through account-scoped learned group addresses', async () => {
  const source = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => source.once('listening', resolve));
  let connections = 0;
  source.on('connection', () => connections++);
  @Injectable()
  class Events {
    private socket?: WebSocket;
    constructor(private readonly sender: MessageSender) {}
    async onApplicationReady(signal: AbortSignal) {
      const address = source.address();
      assert.ok(typeof address === 'object' && address);
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
      this.socket = socket;
      socket.on('error', () => {});
      socket.on('message', () => {
        for (const groupId of ['ga', 'gb'])
          this.sender.sendMessage({ scene: 'group', groupId }, 'push', { signal }).catch(() => {});
      });
      await new Promise<void>((resolve) => socket.once('open', resolve));
    }
    onApplicationStopping() {
      this.socket?.terminate();
    }
  }
  @Controller()
  class Commands {
    @Command('ping') ping() {}
  }
  @Module({ providers: [Events], controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  await h.app.start();
  try {
    await h.dispatch('a', groupMessage('a', 'ga'));
    await h.dispatch('b', groupMessage('b', 'gb'));
    assert.equal(connections, 1);
    for (const socket of source.clients) socket.send('fixture');
    await until(() => h.messages.length === 2);
    assert.deepEqual(h.messages.map((m) => m.appId).sort(), ['a', 'b']);
  } finally {
    await h.app.close();
    for (const socket of source.clients) socket.terminate();
    await new Promise<void>((resolve) => source.close(() => resolve()));
  }
});

await test('outbound cancellation and shutdown release queued and uncooperative active operations under a controlled clock', async () => {
  const clock = new FakeClock();
  const queue = new OutboundQueue(outboundSettings({ concurrency: 1, queueCapacity: 1 }), clock);
  const first = queue.run('a', 100, () => new Promise(() => {}));
  const second = queue.run('b', 100, () => Promise.resolve());
  const failure = assert.rejects(first, code('INVALID_STATE'));
  const pending = assert.rejects(second, code('INVALID_STATE'));
  queue.close();
  await clock.flush();
  await Promise.all([failure, pending]);
  await queue.idle();
  assert.equal(queue.snapshot().active, 0);
  assert.equal(queue.snapshot().pending, 0);
  assert.equal(queue.snapshot().retainedBytes, 0);
  assert.equal(clock.pending, 0);
});

await test('attachment invocations share the provider but keep context state independent across bots', async () => {
  const calls: string[] = [];
  @Controller()
  class Commands {
    @OnAttachment() first(@Ctx() ctx: MessageContext) {
      calls.push(ctx.appId + ':first');
      throw new Error('expected failure');
    }
    @OnAttachment() second(@Ctx() ctx: MessageContext) {
      calls.push(ctx.appId + ':second');
      return 'done';
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  await h.app.start();
  const event: QQDispatch = {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'file',
      author: { user_openid: 'u' },
      attachments: [{ url: 'https://example.com/file', content_type: 'file' }],
    },
  };
  try {
    await Promise.all([h.dispatch('a', event), h.dispatch('b', event)]);
    assert.equal(h.messages.length, 2);
    assert.equal(calls.length, 4);
    assert.equal(h.errors.length, 2);
  } finally {
    await h.app.close();
  }
});

await test('unawaited background client failures are tracked and reported with the sending account', async () => {
  @Module({})
  class Root {}
  const h = await createMultiTestApplication(Root, {
    bots,
    respond: (r) =>
      r.url.pathname.endsWith('/messages')
        ? Response.json({ code: 42, message: 'expected-send-error' })
        : undefined,
  });
  await h.app.start();
  // eslint-disable-next-line @typescript-eslint/no-floating-promises -- Exercise SDK ownership when the caller omits await.
  h.app.bots.get('b').client.sendMessage({ scene: 'group', groupId: 'gb' }, 'failure');
  await until(() => h.errors.length === 1);
  assert.equal(h.errors[0]?.context.appId, 'b');
  assert.equal(h.errors[0]?.context.phase, 'send');
  await h.app.close();
});

await test('closing during an async factory disposes its late resource and never opens a bot', async () => {
  const clock = new FakeClock();
  const gate = Promise.withResolvers<object>();
  let destroyed = 0;
  let started = 0;
  @Module({ providers: [{ provide: 'late', useFactory: () => gate.promise }] })
  class Root {}
  const fixture = createFixtures({});
  const app = await Application.create(
    Root,
    { ...config(), execution: { shutdownTimeoutMs: 20 } },
    {
      clock,
      persistence: new MemoryPersistence(),
      fetch: fixture.fetcher,
      transport: () => ({
        start: () => {
          started++;
          return Promise.resolve();
        },
        stop: async () => {},
      }),
    },
  );
  const starting = app.start().catch(() => {});
  await clock.flush();
  const closing = app.close().catch(() => {});
  await clock.advance(20);
  await closing;
  gate.resolve({
    onModuleDestroy() {
      destroyed++;
    },
  });
  await clock.flush();
  await starting;
  assert.equal(destroyed, 1);
  assert.equal(started, 0);
  assert.equal(clock.pending, 0);
});

await test('shutdown drains accepted explicit and routed sends while rejecting new background work', async () => {
  @Module({})
  class Root {}
  const storage = new MemoryPersistence();
  const lookup = Promise.withResolvers<string | undefined>();
  storage.lookup = async () => ({ candidates: [], explicit: (await lookup.promise)! });
  const fixture = createFixtures({});
  const app = await Application.create(Root, config(), {
    persistence: storage,
    fetch: fixture.fetcher,
    transport: () => ({ start: async () => {}, stop: async () => {} }),
  });
  await app.start();
  const sending = app.get(MessageSender).sendMessage({ scene: 'group', groupId: 'ga' }, 'accepted');
  await tick();
  const closing = app.close();
  await assert.rejects(
    app.bots.get('a').client.sendMessage({ scene: 'group', groupId: 'ga' }, 'late'),
    code('INVALID_STATE'),
  );
  lookup.resolve('a');
  await sending;
  await closing;
  assert.equal(fixture.messages[0]?.payload.content, 'accepted');
  assert.equal(app.snapshot().outbound.retainedBytes, 0);
});

await test('scoped clients snapshot message input synchronously, including custom cancellation signals', async () => {
  @Controller()
  class Commands {
    @Command('send') async send(@Ctx() ctx: MessageContext) {
      const input = { kind: 'text' as const, content: 'original' };
      const cancellation = new AbortController();
      const pending = ctx.client.sendMessage(ctx.target, input, { signal: cancellation.signal });
      input.content = 'changed';
      await pending;
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  await h.app.start();
  try {
    await h.dispatch('a', privateMessage('snapshot', '/send'));
    assert.equal(h.messages[0]?.payload.content, 'original');
  } finally {
    await h.app.close();
  }
});

await test('application configuration is snapshotted at create invocation and rejects sparse bot lists', async () => {
  @Module({})
  class Root {}
  const fixture = createFixtures({});
  const raw = config();
  const creating = Application.create(Root, raw, {
    persistence: new MemoryPersistence(),
    fetch: fixture.fetcher,
    transport: () => ({ start: async () => {}, stop: async () => {} }),
  });
  raw.bots[0]!.appId = 'mutated';
  raw.database.schema = 'mutated';
  const app = await creating;
  try {
    await app.start();
    assert.equal(app.bots.get('a').appId, 'a');
    assert.equal(app.get(Database).schema, 'offline');
    assert.throws(() => app.bots.get('mutated'), code('BOT_UNAVAILABLE'));
  } finally {
    await app.close();
  }
  await assert.rejects(
    AppFactory.create(Root, { ...config(), bots: new Array(1) as AppOptions['bots'] }),
    code('CONFIG'),
  );
});

await test('cross-account send diagnostics retain the source signal and selected destination', async () => {
  @Controller()
  class Commands {
    constructor(private readonly sender: MessageSender) {}
    @Command('cross') async cross(@Ctx() ctx: MessageContext) {
      await this.sender
        .sendMessage({ appId: 'b', scene: 'group', groupId: 'gb' }, 'fail', { signal: ctx.signal })
        .catch(() => {});
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, {
    bots,
    respond: (r) =>
      r.url.pathname.endsWith('/messages')
        ? Response.json({ code: 42, message: 'expected' })
        : undefined,
  });
  await h.app.start();
  try {
    await h.dispatch('a', privateMessage('cross', '/cross'));
    assert.equal(h.errors.length, 1);
    assert.equal(h.errors[0]?.context.appId, 'b');
    assert.equal(h.errors[0]?.context.sourceAppId, 'a');
  } finally {
    await h.app.close();
  }
});

await test('shared Webhook bind failure isolates those accounts and can recover without restarting WS or services', async () => {
  const occupied = await serve((_request, response) => response.end());
  const port = Number(new URL(occupied.url).port);
  const fixture = createFixtures({});
  let constructed = 0;
  @Injectable()
  class Shared {
    constructor() {
      constructed++;
    }
  }
  @Module({ providers: [Shared] })
  class Root {}
  const app = await Application.create(
    Root,
    {
      ...config(),
      bots: [
        { appId: 'a', secret: 'x' },
        { appId: 'b', secret: 'y', transport: { type: 'webhook' } },
      ],
      webhook: { port },
    },
    {
      persistence: new MemoryPersistence(),
      fetch: fixture.fetcher,
      accounts: (id) =>
        id === 'a'
          ? {
              fetch: fixture.fetcher,
              transport: () => ({ start: async () => {}, stop: async () => {} }),
            }
          : { fetch: fixture.fetcher },
    },
  );
  try {
    await app.start();
    assert.equal(app.status, 'degraded');
    assert.equal(app.bots.get('a').status, 'running');
    assert.equal(app.bots.get('b').status, 'failed');
    await occupied.close();
    await Promise.all([app.bots.get('b').start(), app.bots.get('b').start()]);
    assert.equal(app.status, 'running');
    assert.equal(constructed, 1);
    const reply = await fetch(`http://127.0.0.1:${port}/qq/b`, { method: 'POST', body: '{}' });
    assert.equal(reply.status, 403);
    await app
      .get(MessageSender)
      .sendMessage({ appId: 'a', scene: 'group', groupId: 'ga' }, 'still running');
  } finally {
    await app.close();
    if (occupied.server.listening) await occupied.close();
  }
});

await test('MessageSender allows in-flight managed handler sends during shutdown drain while rejecting background sends', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  @Controller()
  class Commands {
    constructor(private readonly sender: MessageSender) {}
    @Command('drain-send') async drainSend(@Ctx() ctx: MessageContext) {
      entered.resolve();
      await release.promise;
      await this.sender.sendMessage(ctx.target, 'drained-notification', { signal: ctx.signal });
    }
  }
  @Module({ controllers: [Commands] })
  class Root {}
  const h = await createMultiTestApplication(Root, { bots });
  await h.app.start();
  try {
    const dispatched = h.dispatch('a', privateMessage('u', '/drain-send'));
    await entered.promise;
    const closing = h.app.close();
    assert.equal(h.app.status, 'stopping');
    await assert.rejects(
      h.app
        .get(MessageSender)
        .sendMessage({ appId: 'a', scene: 'private', userId: 'u' }, 'background-blocked'),
      code('INVALID_STATE'),
    );
    release.resolve();
    await Promise.all([dispatched, closing]);
    assert.deepEqual(
      h.messages.map((m) => m.payload.content),
      ['drained-notification'],
    );
  } finally {
    release.resolve();
    await h.app.close();
  }
});

await test('late broadcast lookups cannot refill paced queues during shutdown', async () => {
  @Module({})
  class Root {}
  const storage = new MemoryPersistence();
  const gate = Promise.withResolvers<void>();
  storage.lookup = async () => {
    await gate.promise;
    return { candidates: ['a'], explicit: 'a' };
  };
  const clock = new FakeClock();
  const app = await Application.create(Root, config(), {
    clock,
    persistence: storage,
    fetch: createFixtures({}).fetcher,
    transport: () => ({ start: async () => {}, stop: async () => {} }),
  });
  await app.start();
  const send = app.get(MessageSender).broadcast(
    Array.from({ length: 4 }, (_, i) => ({ scene: 'group' as const, groupId: 'g' + i })),
    'notice',
    { passive: 'never' },
  );
  await clock.flush();
  const closing = app.close();
  await clock.flush();
  gate.resolve();
  await clock.flush();
  assert.equal(app.snapshot().activeOutbound.pending, 0);
  await closing;
  const batch = await send;
  assert.equal(batch.sent, 1);
  assert.equal(batch.cancelled, 3);
  assert.equal(clock.pending, 0);
});

await test('startup cancellation before open and during identity verification skips later initialization', async (t) => {
  for (const beforeOpen of [true, false]) {
    const store = memoryPersistence(true);
    const open = t.mock.method(store, 'open');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const verify = t.mock.method(IdentityStore.prototype, 'verify', () => {
      entered.resolve();
      return release.promise;
    });
    let created = false;
    @Module({
      providers: [
        {
          provide: 'service',
          useFactory: () => {
            created = true;
            return {};
          },
        },
      ],
    })
    class Root {}
    const app = await Application.create(
      Root,
      { ...config(), identity: { enabled: true, domain: 'shared' } },
      { persistence: store },
    );
    const result = assert.rejects(app.start(), code('INVALID_STATE'));
    if (!beforeOpen) await entered.promise;
    const closing = app.close();
    release.resolve();
    await Promise.all([result, closing]);
    verify.mock.restore();
    assert.equal(open.mock.callCount(), beforeOpen ? 0 : 1);
    assert.equal(created, false);
  }
});

await test('shutdown never starts stopping hooks after the abort listeners exhausted its budget', async () => {
  const clock = new FakeClock();
  const calls: string[] = [];
  @Injectable()
  class Hooks {
    onApplicationReady(signal: AbortSignal) {
      signal.addEventListener('abort', () => {
        clock.monotonic = () => 250;
      });
    }
    onApplicationStopping() {
      calls.push('stopping');
    }
    onModuleDestroy() {
      calls.push('destroy');
    }
  }
  @Module({ providers: [Hooks] })
  class Root {}
  const app = await Application.create(
    Root,
    { ...config(), execution: { shutdownTimeoutMs: 100 } },
    {
      clock,
      persistence: new MemoryPersistence(),
      fetch: createFixtures({}).fetcher,
      transport: () => ({ start: async () => {}, stop: async () => {} }),
    },
  );
  await app.start();
  await assert.rejects(app.close(), code('SHUTDOWN_TIMEOUT'));
  assert.deepEqual(calls, ['destroy']);
  assert.equal(clock.pending, 0);
});

await test('ready and stopping hook failures still release all resources exactly once', async () => {
  for (const failing of ['ready', 'stopping']) {
    let releases = 0;
    @Injectable()
    class Service {
      onApplicationReady() {
        if (failing === 'ready') throw new Error('ready failed');
      }
      onApplicationStopping() {
        if (failing === 'stopping') throw new Error('stopping failed');
      }
      onModuleDestroy() {
        releases++;
      }
    }
    @Module({ providers: [Service] })
    class Root {}
    const h = await createMultiTestApplication(Root);
    if (failing === 'ready') await assert.rejects(h.app.start(), /ready failed/);
    else {
      await h.app.start();
      await assert.rejects(h.app.close(), code('CLEANUP_FAILED'));
    }
    await h.app.close().catch(() => {});
    assert.equal(releases, 1);
  }
});

await test('delayed button route learning uses the lookup budget without reporting a shutdown failure', async (t) => {
  const store = memoryPersistence(true);
  const clock = new FakeClock();
  const gate = Promise.withResolvers<void>();
  const errors: Error[] = [];
  let clicks = 0;
  t.mock.method(store, 'observe', () => gate.promise);
  @Controller()
  class Buttons {
    @OnButton('open') open() {
      clicks++;
    }
  }
  @Module({ controllers: [Buttons] })
  class Root {}
  const app = await Application.create(
    Root,
    {
      ...config(),
      identity: { enabled: true, domain: 'shared' },
      onError(e) {
        errors.push(e);
      },
    },
    {
      clock,
      persistence: store,
      fetch: createFixtures({}).fetcher,
      transport: () => ({ start: async () => {}, stop: async () => {} }),
    },
  );
  t.after(() => {
    gate.resolve();
    return app.close();
  });
  await app.start();
  const execution = app.runtime('a').execution;
  execution.accept(
    {
      op: 0,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'i',
        chat_type: 1,
        group_openid: 'g',
        group_member_openid: 'u',
        data: { resolved: { button_id: 'open' } },
      },
    },
    200,
  );
  await clock.advance(301);
  assert.equal(clicks, 1);
  assert.equal(execution.events.failed, 0);
  assert.equal(app.snapshot().identity?.timeouts, 1);
  assert.deepEqual(errors, []);
});

await test('unconfirmed departures remain hidden on storage failure and overflow stays account scoped', async () => {
  const routes = new PersistentGroupRoutes(
    new MemoryPersistence(),
    new Set(['a', 'b']),
    () => true,
    1,
  );
  routes.suspend('a', 'g', 10);
  await assert.rejects(
    routes.learn({ appId: 'a', scene: 'group', groupId: 'g' }),
    code('ROUTE_NOT_FOUND'),
  );
  routes.failedDeparture('a', 'g', 10);
  routes.confirm('a', 'g', 9);
  assert.equal(routes.suspended('a', 'g'), true);
  routes.confirm('a', 'g', 11);
  assert.equal(routes.suspended('a', 'g'), false);
  for (const id of ['x', 'y', 'z']) {
    routes.suspend('a', id, 12);
    routes.failedDeparture('a', id, 12);
    assert.equal(routes.suspended('a', id), true);
  }
  assert.equal(routes.suspended('b', 'x'), false);
  routes.clear();
  assert.equal(routes.suspended('a', 'z'), false);
});
