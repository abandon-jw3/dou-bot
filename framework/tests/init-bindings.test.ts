import assert from 'node:assert/strict';
import test from 'node:test';
import { bindOnInit, Controller, Injectable, Module } from '../src/index.js';
import { createTestApplication } from '../src/testing/index.js';

await test('listener bindings use the local service and detach before the managed instance is destroyed', async (t) => {
  @Injectable()
  class Source {
    readonly listeners = new Set<object>();
  }
  const order: string[] = [];
  @Controller()
  class Consumer {
    onModuleInit() {
      order.push('init');
    }
    onModuleDestroy() {
      order.push('destroy');
    }
  }
  bindOnInit(Consumer.prototype, Source, (source, listener) => {
    source.listeners.add(listener);
    order.push('attach');
    return () => {
      source.listeners.delete(listener);
      order.push('detach');
    };
  });
  @Module({ providers: [Source], controllers: [Consumer] })
  class Feature {}
  @Module({ imports: [Feature], providers: [Source] })
  class Root {}
  const { app } = await createTestApplication(Root);
  t.after(() => app.close());
  await app.start();
  const local = app.get(Source, { module: Feature });
  assert.equal(local.listeners.size, 1);
  assert.equal(app.get(Source).listeners.size, 0);
  await app.close();
  assert.equal(local.listeners.size, 0);
  assert.deepEqual(order, ['init', 'attach', 'detach', 'destroy']);
});

await test('startup failure releases partial bindings and leaves externally owned objects alone', async (t) => {
  @Injectable()
  class Listener {}
  const log: string[] = [];
  const external = new Listener();
  bindOnInit(Listener.prototype, 'source', (_, instance) => {
    assert.notEqual(instance, external);
    log.push('attach');
    return () => {
      log.push('detach');
    };
  });
  bindOnInit(Listener.prototype, 'missing', () => () => {});
  @Module({
    providers: [
      { provide: 'source', useValue: {} },
      { provide: 'external', useValue: external },
      Listener,
    ],
  })
  class Root {}
  const { app } = await createTestApplication(Root);
  t.after(() => app.close());
  await assert.rejects(app.start(), /not visible/u);
  await app.close();
  assert.deepEqual(log, ['attach', 'detach']);
});

await test('an imported event source is ready for binding and survives async cleanup, even after another detach fails', async () => {
  const log: string[] = [];
  @Injectable()
  class Source {
    ready = false;
    onModuleInit() {
      this.ready = true;
    }
    onModuleDestroy() {
      this.ready = false;
      log.push('destroy');
    }
  }
  @Injectable()
  class Listener {}
  bindOnInit(Listener.prototype, Source, (source) => {
    assert.equal(source.ready, true);
    return async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      log.push(source.ready ? 'detached' : 'too late');
    };
  });
  bindOnInit(Listener.prototype, Source, () => () => {
    log.push('failing');
    throw new Error('detach failed');
  });
  @Module({ providers: [Source], exports: [Source] })
  class Imported {}
  @Module({ imports: [Imported], providers: [Listener] })
  class Root {}
  const { app } = await createTestApplication(Root);
  await app.start();
  await assert.rejects(app.close(), { code: 'CLEANUP_FAILED' });
  assert.deepEqual(log, ['failing', 'detached', 'destroy']);
});

await test('an accidentally async binding fails startup without escaping the error channel', async (t) => {
  @Injectable()
  class Listener {}
  // @ts-expect-error Listener registration is synchronous, only teardown may be async.
  bindOnInit(Listener.prototype, 'source', async () => {
    await Promise.resolve();
    throw new Error('invalid setup');
  });
  @Module({ providers: [{ provide: 'source', useValue: {} }, Listener] })
  class Root {}
  const { app } = await createTestApplication(Root);
  t.after(() => app.close());
  await assert.rejects(app.start(), { code: 'HANDLER_CONTRACT' });
});
