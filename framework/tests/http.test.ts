import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { Module, QQApiError, FrameworkError, image, markdown } from '../src/index.js';
import type { QQMessagePayload, RequestOptions } from '../src/index.js';
import { FakeClock } from './fake-clock.js';
import { decodeQQResponse, HttpRuntime } from '../src/qq/http.js';
import { createTestApplication, type TestOptions } from '../src/testing/index.js';
import { resolveOptions, serve, silentLogger } from './helpers.js';
import { SingleTestApplication as Application } from '../src/testing/single-bot.js';

@Module({})
class Root {}

// Token tests need the HTTP API before start() performs the initial authentication.
async function createHttpFixture(options: TestOptions) {
  const { app } = await createTestApplication(Root, options);
  return { api: (app as Application).runtime.rawApi, close: () => app.close() };
}

await test('concurrent requests share token acquisition and use the expected QQ headers', async () => {
  const token = Promise.withResolvers<Response>();
  let acquisitions = 0;
  const headers: Headers[] = [];
  const harness = await createHttpFixture({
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
    const self = harness.api.getSelf();
    const gateway = harness.api.getGateway();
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
    await harness.close();
  }
});

await test('origin escapes are rejected before credentials or HTTP requests are issued', async () => {
  let calls = 0;
  const harness = await createHttpFixture({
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
        harness.api.request('GET', path),
        (error: unknown) => error instanceof FrameworkError && error.code === 'CONFIG',
      );
    }
    assert.equal(calls, 0);
  } finally {
    await harness.close();
  }
});

await test('HTTP success with QQ business failure still rejects and response trace is retained', async () => {
  const harness = await createTestApplication(Root, {
    respond: (request) =>
      request.url.pathname.endsWith('/messages')
        ? Response.json(
            { code: 123, err_code: '0', message: 'fixture failure', trace_id: 'body-trace' },
            { headers: { 'x-tps-trace-id': 'trace-fixture' } },
          )
        : undefined,
  });
  try {
    await harness.app.start();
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

await test('HTTP 200 err_code rejects a write, redacts the trace and invalidates only the failed token', async (t) => {
  let tokens = 0;
  let writes = 0;
  const h = await createTestApplication(Root, {
    respond({ url }) {
      if (url.pathname === '/app/getAppAccessToken')
        return Response.json({ access_token: `token-${++tokens}`, expires_in: 7200 });
      if (url.pathname.endsWith('/restrict_chat_setting')) {
        writes++;
        return Response.json({
          code: 0,
          err_code: '11244',
          message: 'expired token-1',
          trace_id: 'id-token-1',
        });
      }
      if (url.pathname === '/ok') return Response.json({ err_code: 0, trace_id: 'body-only' });
      return undefined;
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  await assert.rejects(h.app.client.unmuteGroupMember('group', 'member'), {
    name: 'QQApiError',
    httpStatus: 200,
    qqCode: '11244',
    message: 'expired [redacted]',
    traceId: 'id-[redacted]',
  });
  assert.equal(writes, 1);
  const ok = await h.app.client.api.request('GET', '/ok');
  assert.equal(tokens, 2);
  assert.equal(ok.traceId, 'body-only');
  assert.deepEqual(ok.data, { err_code: 0, trace_id: 'body-only' });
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
      await harness.app.start();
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
  const entered = Promise.withResolvers<void>();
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
    await harness.app.start();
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
    await harness.app.start();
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
    await harness.app.start();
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
  const paths: string[] = [];
  let redirectToken = true;
  const origin = await serve((request, response) => {
    paths.push(request.url!);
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
        logger: silentLogger,
      });
      try {
        await assert.rejects(app.runtime.rawApi.getSelf());
      } finally {
        await app.close();
      }
    }
    assert.deepEqual(paths, ['/app/getAppAccessToken', '/app/getAppAccessToken', '/users/@me']);
    assert.equal(targetRequests, 0);
  } finally {
    await origin.close();
    await target.close();
  }
});

await test('HTTP decoding preserves views, split UTF-8, BOM and isolation after malformed responses', async () => {
  const encoder = new TextEncoder();
  const pending = Promise.withResolvers<Response>();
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
  const token = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  const original = new AbortController();
  const replacement = new AbortController();
  const options: RequestOptions = { signal: original.signal };
  const h = await createHttpFixture({
    respond(request) {
      if (request.url.pathname.endsWith('/app/getAppAccessToken')) return token.promise;
      entered.resolve();
      return new Promise<Response>(() => {});
    },
  });
  let failure: unknown;
  const finished = h.api.getSelf(options).then(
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
    await h.close();
  }
});

await test('image sends retain cancellation across upload and send even if caller reuses its options object', async () => {
  const upload = Promise.withResolvers<Response>();
  const uploading = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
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
  await h.app.start();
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
  const h = await createTestApplication(Root, {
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

await test('empty alternate codes never mask token expiration and pending audits omit blank message IDs', async (t) => {
  for (const err_code of [null, '']) {
    const response = new Response();
    assert.equal(decodeQQResponse(response, JSON.stringify({ err_code, code: 11244 })).code, 11244);
    assert.equal(decodeQQResponse(response, JSON.stringify({ err_code })).failed, false);
  }
  const h = await createTestApplication(Root, {
    respond: ({ url }) =>
      url.pathname.endsWith('/messages') ? Response.json({ audit_id: 'audit', id: '' }) : undefined,
  });
  t.after(() => h.app.close());
  await h.app.start();
  const result = await h.app.client.sendMessage({ scene: 'private', userId: 'u' }, 'body');
  assert.equal(result.status, 'pending-audit');
  assert.equal('messageId' in result, false);
});

await test('group reads use one FIFO pacing timer and cancel individual waiters without delaying their peers', async (t) => {
  const clock = new FakeClock();
  const timers = t.mock.method(clock, 'timeout');
  const calls: string[] = [];
  const http = new HttpRuntime(
    resolveOptions({ appId: 'app', secret: 'fixture' }),
    (url) => {
      assert.equal(typeof url, 'string');
      calls.push((url as string).split('/').at(-2)!);
      return Promise.resolve(new Response(null, { status: 204 }));
    },
    clock,
  );
  const abort = new AbortController();
  const requests = Array.from({ length: 64 }, (_, i) =>
    http.request(
      'https://example.invalid/v2/groups/' + i + '/info',
      { method: 'GET' },
      i === 3 ? { signal: abort.signal } : {},
    ),
  );
  const results = Promise.allSettled(requests);
  abort.abort();
  await clock.advance(2600);
  assert.equal((await results).filter((r) => r.status === 'rejected').length, 1);
  assert.deepEqual(
    calls,
    Array.from({ length: 64 }, (_, i) => String(i)).filter((id) => id !== '3'),
  );
  assert.equal(timers.mock.calls.filter((c) => c.arguments[1] === 40).length, 62);
  assert.equal(clock.pending, 0);
  http.close();
});

await test('image URLs reject embedded controls before any upload and decimal TTLs preserve milliseconds', async (t) => {
  const uploads: string[] = [];
  const h = await createTestApplication(Root, {
    respond: ({ url }) => {
      if (!url.pathname.endsWith('/files')) return;
      uploads.push(url.pathname);
      return Response.json({ file_info: 'media', ttl: '1.005' });
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const target = { scene: 'private' as const, userId: 'u' };
  for (const extra of ['\t', '\r\n', '\0']) {
    await assert.rejects(
      h.app.client.uploadImage(target, 'https://example.invalid/image' + extra),
      { code: 'HANDLER_CONTRACT' },
    );
  }
  assert.deepEqual(uploads, []);
  const start = Date.now();
  const uploaded = await h.app.client.uploadImage(target, 'https://example.invalid/image');
  assert.ok(uploaded.expiresAt! >= start + 1005 && uploaded.expiresAt! <= Date.now() + 1005);
});
