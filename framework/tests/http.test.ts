import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { Module, QQApiError, FrameworkError, image, markdown } from '../src/index.js';
import type { QQMessagePayload, RequestOptions } from '../src/index.js';
import { HttpRuntime } from '../src/qq/http.js';
import { createHttpFixture as createTestApplication } from './http-fixture.js';
import { createTestApplication as createManagedApplication } from '../src/testing/index.js';
import { deferred, resolveOptions, serve } from './helpers.js';
import { SingleTestApplication as Application } from '../src/testing/single-bot.js';

@Module({})
class Root {}

await test('concurrent requests share token acquisition and use the expected QQ headers', async () => {
  const token = deferred<Response>();
  let acquisitions = 0;
  const headers: Headers[] = [];
  const harness = await createTestApplication(Root, {
    respond: (request) => {
      if (request.url.pathname === '/app/getAppAccessToken') {
        acquisitions++;
        return token.promise;
      }
      headers.push(request.headers);
      if (request.url.pathname === '/gateway')
        return Response.json({ url: 'wss://example.invalid/gateway' });
      return undefined;
    },
  });
  try {
    const self = harness.app.client.getSelf();
    const gateway = harness.app.client.api.getGateway();
    token.resolve(Response.json({ access_token: 'fixture-shared', expires_in: '7200' }));
    await Promise.all([self, gateway]);
    assert.equal(acquisitions, 1);
    assert.ok(
      headers.every(
        (header) =>
          header.get('authorization') === 'QQBot fixture-shared' &&
          header.get('x-union-appid') === 'offline-app',
      ),
    );
  } finally {
    await harness.app.close();
  }
});

await test('origin escapes are rejected before credentials or HTTP requests are issued', async () => {
  let calls = 0;
  const harness = await createTestApplication(Root, {
    respond: () => {
      calls++;
      return undefined;
    },
  });
  try {
    for (const path of [
      '//example.invalid/collect',
      '/\\example.invalid/collect',
      'https://example.invalid',
      '/path#fragment',
      '/bad\npath',
    ]) {
      await assert.rejects(
        harness.app.client.api.request('GET', path),
        (error: unknown) => error instanceof FrameworkError && error.code === 'CONFIG',
      );
    }
    assert.equal(calls, 0);
  } finally {
    await harness.app.close();
  }
});

await test('HTTP success with QQ business failure still rejects and response trace is retained', async () => {
  const harness = await createTestApplication(Root, {
    respond: (request) =>
      request.url.pathname.endsWith('/messages')
        ? Response.json(
            { code: 123, message: 'fixture failure' },
            { headers: { 'x-tps-trace-id': 'trace-fixture' } },
          )
        : undefined,
  });
  try {
    await assert.rejects(
      harness.app.client.sendMessage({ scene: 'private', userId: 'u' }, 'hello'),
      (error: unknown) =>
        error instanceof QQApiError &&
        error.qqCode === 123 &&
        error.httpStatus === 200 &&
        error.traceId === 'trace-fixture',
    );
  } finally {
    await harness.app.close();
  }
});

await test('redirects, non-JSON send responses, and oversized responses are rejected', async () => {
  for (const response of [
    new Response(null, { status: 307, headers: { location: 'https://example.invalid/collect' } }),
    new Response('not-json', { status: 200 }),
    new Response('x'.repeat(200), { status: 200 }),
  ]) {
    let sends = 0;
    const harness = await createTestApplication(Root, {
      api: { maxResponseBytes: 128 },
      respond: (request) => {
        if (request.url.pathname.endsWith('/messages')) {
          sends++;
          return response;
        }
        return undefined;
      },
    });
    try {
      await assert.rejects(
        harness.app.client.sendMessage({ scene: 'private', userId: 'u' }, 'hello'),
      );
      assert.equal(sends, 1);
    } finally {
      await harness.app.close();
    }
  }
});

await test('an aborted request does not get silently retried', async () => {
  let sends = 0;
  const entered = deferred<void>();
  const harness = await createTestApplication(Root, {
    respond: (request) => {
      if (!request.url.pathname.endsWith('/messages')) return undefined;
      sends++;
      entered.resolve();
      return new Promise<Response>(() => {});
    },
  });
  const cancellation = new AbortController();
  try {
    const request = harness.app.client.sendMessage({ scene: 'private', userId: 'u' }, 'hello', {
      signal: cancellation.signal,
    });
    request.catch(() => {});
    await entered.promise;
    cancellation.abort(new Error('fixture cancellation'));
    await assert.rejects(request, /fixture cancellation/);
    assert.equal(sends, 1);
  } finally {
    await harness.app.close();
  }
});

await test('message auditing and uploaded image scope are explicit', async () => {
  const harness = await createTestApplication(Root, {
    respond: (request) =>
      request.url.pathname.endsWith('/messages')
        ? Response.json({ id: 'potential-message', audit_id: 'audit' })
        : undefined,
  });
  try {
    const result = await harness.app.client.sendMessage(
      { scene: 'private', userId: 'u' },
      markdown('**fixture**'),
    );
    assert.equal(result.status, 'pending-audit');
    const file = await harness.app.client.uploadImage(
      { scene: 'private', userId: 'u' },
      new Uint8Array([1, 2]),
    );
    await assert.rejects(
      harness.app.client.sendMessage({ scene: 'group', groupId: 'g' }, image(file)),
      /different bot, origin or target/,
    );
    await assert.rejects(
      harness.app.client.sendMessage(file.target, image({ ...file, appId: 'different' })),
      /different bot/,
    );
    await assert.rejects(
      harness.app.client.sendMessage(file.target, image({ ...file, expiresAt: 1 })),
      /expired/,
    );
  } finally {
    await harness.app.close();
  }
});

await test('contradictory raw reply references are refused without sending', async () => {
  const harness = await createTestApplication(Root);
  try {
    await assert.rejects(
      harness.app.client.api.sendPrivateMessage('u', {
        msg_type: 0,
        content: 'x',
        msg_seq: 1,
      } as unknown as QQMessagePayload),
      /reply reference/,
    );
    await assert.rejects(
      harness.app.client.api.sendPrivateMessage('u', {
        msg_type: 0,
        content: 'x',
        msg_id: 'm',
        msg_seq: 1,
        event_id: 'e',
      } as unknown as QQMessagePayload),
      /reply reference/,
    );
    assert.equal(harness.messages.length, 0);
  } finally {
    await harness.app.close();
  }
});

await test('native fetch never follows token or API redirects to another origin', async () => {
  let targetRequests = 0;
  const target = await serve((_request, response) => {
    targetRequests++;
    response.end('{}');
  });
  let redirectToken = true;
  const origin = await serve((request, response) => {
    request.resume();
    if (!redirectToken && request.url === '/app/getAppAccessToken') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ access_token: 'fixture-token', expires_in: 7200 }));
    } else {
      response.writeHead(307, { location: target.url + '/collect' });
      response.end();
    }
  });
  try {
    for (const tokenRedirect of [true, false]) {
      redirectToken = tokenRedirect;
      const app = await Application.create(Root, {
        appId: 'fixture-app',
        secret: 'fixture-secret',
        api: { baseUrl: origin.url, tokenEndpoint: origin.url + '/app/getAppAccessToken' },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      });
      try {
        await assert.rejects(app.client.getSelf());
      } finally {
        await app.close();
      }
    }
    assert.equal(targetRequests, 0);
  } finally {
    await origin.close();
    await target.close();
  }
});

await test('HTTP decoding preserves views, split UTF-8, BOM and isolation after malformed responses', async () => {
  const encoder = new TextEncoder();
  const pending = deferred<Response>();
  const bodies = [
    Promise.resolve(new Response(encoder.encode('unused天气🌧unused').subarray(6, -6))),
    Promise.resolve(new Response(new Uint8Array([0xe5, 0xa4]))),
    Promise.resolve(new Response(encoder.encode('\uFEFF正确'))),
    Promise.resolve(new Response(null, { status: 204 })),
    pending.promise,
    Promise.resolve(new Response(encoder.encode('另一条消息'))),
  ];
  const http = new HttpRuntime(resolveOptions({ appId: 'fixture', secret: 'fixture' }), () =>
    bodies.shift()!,
  );
  const read = () => http.request('https://fixture.invalid/messages', {});
  try {
    assert.equal((await read()).text, '天气🌧');
    await assert.rejects(read(), TypeError);
    assert.equal((await read()).text, '正确');
    assert.equal((await read()).text, '');
    const delayed = read();
    assert.equal((await read()).text, '另一条消息');
    const bytes = encoder.encode('分块🌧完成');
    pending.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
            controller.close();
          },
        }),
      ),
    );
    assert.equal((await delayed).text, '分块🌧完成');
    await http.drain(Infinity);
  } finally {
    http.close();
  }
});

await test('HTTP single-chunk path still checks actual bytes despite a smaller Content-Length', async () => {
  let cancelled = false;
  const http = new HttpRuntime(
    resolveOptions({ appId: 'fixture', secret: 'fixture', api: { maxResponseBytes: 16 } }),
    () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(17));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-length': '1' } },
        ),
      ),
  );
  try {
    await assert.rejects(http.request('https://fixture.invalid/messages', {}), {
      code: 'RESOURCE_LIMIT',
    });
    assert.equal(cancelled, true);
    await http.drain(Infinity);
  } finally {
    http.close();
  }
});

await test('API calls retain their original cancellation signal while awaiting a shared token', async () => {
  const token = deferred<Response>();
  const entered = deferred<void>();
  const original = new AbortController();
  const replacement = new AbortController();
  const options: RequestOptions = { signal: original.signal };
  const h = await createTestApplication(Root, {
    respond(request) {
      if (request.url.pathname.endsWith('/app/getAppAccessToken')) return token.promise;
      entered.resolve();
      return new Promise<Response>(() => {});
    },
  });
  let failure: unknown;
  const finished = h.app.client.api.getSelf(options).then(
    () => {},
    (error: unknown) => {
      failure = error;
    },
  );
  try {
    options.signal = replacement.signal;
    token.resolve(Response.json({ access_token: 'fixture-token', expires_in: 7200 }));
    await entered.promise;
    original.abort(new Error('original signal cancelled'));
    await tick();
    assert.ok(failure instanceof Error && failure.message === 'original signal cancelled');
  } finally {
    replacement.abort();
    await finished;
    await h.app.close();
  }
});

await test('image sends retain cancellation across upload and send even if caller reuses its options object', async () => {
  const upload = deferred<Response>();
  const uploading = deferred<void>();
  const sending = deferred<void>();
  const original = new AbortController();
  const replacement = new AbortController();
  const options: RequestOptions = { signal: original.signal };
  const h = await createTestApplication(Root, {
    respond(request) {
      if (request.url.pathname.endsWith('/files')) {
        uploading.resolve();
        return upload.promise;
      }
      if (request.url.pathname.endsWith('/messages')) {
        sending.resolve();
        return new Promise<Response>(() => {});
      }
      return undefined;
    },
  });
  let failure: unknown;
  const finished = h.app.client
    .sendMessage({ scene: 'private', userId: 'user' }, image(new Uint8Array([1, 2, 3])), options)
    .then(
      () => {},
      (error: unknown) => {
        failure = error;
      },
    );
  try {
    await uploading.promise;
    options.signal = replacement.signal;
    upload.resolve(Response.json({ file_info: 'fixture-file', ttl: 60 }));
    await sending.promise;
    original.abort(new Error('original image cancelled'));
    await tick();
    assert.ok(failure instanceof Error && failure.message === 'original image cancelled');
  } finally {
    replacement.abort();
    await finished;
    await h.app.close();
  }
});

await test('HTTP 401 invalidates cached access tokens and JSON bodies serialize Date values safely', async () => {
  let acquisitions = 0;
  let shouldRejectToken = true;
  let capturedBody: unknown;
  const h = await createManagedApplication(Root, {
    respond(request) {
      if (request.url.pathname === '/app/getAppAccessToken') {
        acquisitions++;
        return Response.json({ access_token: `tok-${acquisitions}`, expires_in: 7200 });
      }
      if (request.url.pathname === '/custom') {
        if (shouldRejectToken) {
          shouldRejectToken = false;
          return Response.json({ code: 11244, message: 'unauthorized' }, { status: 401 });
        }
        capturedBody = request.body;
        return Response.json({ ok: true });
      }
      return undefined;
    },
  });
  await h.app.start();
  try {
    await assert.rejects(
      h.app.client.api.request('POST', '/custom', { body: { at: new Date(0) } }),
      (error: unknown) => error instanceof QQApiError && error.httpStatus === 401,
    );
    const second = await h.app.client.api.request<{ ok: boolean }>('POST', '/custom', {
      body: { at: new Date('2026-01-01T00:00:00.000Z') },
    });
    assert.equal(acquisitions, 2);
    assert.deepEqual(second.data, { ok: true });
    assert.deepEqual(capturedBody, { at: '2026-01-01T00:00:00.000Z' });
  } finally {
    await h.app.close();
  }
});
