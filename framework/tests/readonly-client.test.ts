import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
import {
  FrameworkError,
  GroupIdentityError,
  QQApiError,
  classifyQQError,
  createReadonlyQQClient,
  createReadonlyQQClients,
  verifyGroupIdentity,
  type RequestOptions,
} from '../src/index.js';
import { serve } from './helpers.js';

const a = { appId: 'alpha', secret: 'secret-a' };
const b = { appId: 'beta', secret: 'secret-b' };
const target = { appId: a.appId, groupId: 'group-a', scene: 'group' as const };
const uid = 'A'.repeat(32);
const token = (value = 'test-token') => Response.json({ access_token: value, expires_in: '7200' });
const group = (id: string, union = uid) =>
  Response.json({
    group_openid: id,
    group_name: '测试群',
    group_member_num: 12,
    union_group_openid: union,
  });
const state = () =>
  Response.json({
    allow_proactive_msg: false,
    member_role: 'admin',
    recv_msg_setting: 'all',
    admin_permissions: [{ permission: 'at_all_members', group_authorized: false }],
  });

function mockQQ(t: TestContext, respond: (request: Request) => Response | Promise<Response>) {
  const requests: Request[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    requests.push(req);
    assert.equal(req.redirect, 'manual');
    if (req.method === 'POST') assert.equal(req.url, 'https://bots.qq.com/app/getAppAccessToken');
    else {
      assert.equal(req.method, 'GET');
      assert.match(
        req.url,
        /^https:\/\/api\.sgroup\.qq\.com\/(?:v2\/groups\/[^/]+\/(?:info|bot_state)|users\/@me)$/u,
      );
    }
    return respond(req);
  };
  t.mock.method(globalThis, 'fetch', fetcher);
  return requests;
}

await test('read-only clients are lazy, account-bound and expose no API or send surface', async (t) => {
  const requests = mockQQ(t, async (req) => {
    if (req.method === 'POST') {
      const { appId, clientSecret } = (await req.json()) as { appId: string; clientSecret: string };
      assert.equal(clientSecret, appId === a.appId ? a.secret : b.secret);
      return token('test-' + appId);
    }
    const appId = req.headers.get('X-Union-Appid');
    assert.equal(req.headers.get('Authorization'), 'QQBot test-' + appId);
    if (req.url.endsWith('/bot_state')) return state();
    return group(target.groupId, appId === a.appId ? uid : 'B'.repeat(32));
  });
  const clients = createReadonlyQQClients([a, b, { appId: 'unused', secret: 'unused' }]);
  t.after(() => clients.close());
  const { clientFor } = clients;
  const first = clientFor(a.appId)!;
  assert.equal(clientFor('missing'), undefined);
  assert.equal(first, clientFor(a.appId));
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(Object.keys(first).sort(), [
    'appId',
    'close',
    'getGroupBotState',
    'getGroupInfo',
    'getSelf',
  ]);
  assert.doesNotMatch(JSON.stringify(first), /secret|token/iu);
  assert.equal(requests.length, 0);
  await assert.rejects(
    verifyGroupIdentity(target, 'missing', () => clientFor(b.appId)),
    (e: unknown) => e instanceof GroupIdentityError && e.reason === 'unavailable',
  );
  assert.equal(requests.length, 0);
  const [proof, perm, other] = await Promise.all([
    verifyGroupIdentity(target, 123, clientFor),
    first.getGroupBotState(target.groupId),
    clientFor(b.appId)!.getGroupInfo(target.groupId),
  ]);
  assert.equal(proof.unionOpenId, uid);
  assert.equal(proof.changedAt, 123);
  assert.equal(proof.target.appId, a.appId);
  assert.equal(perm.allowProactiveMsg, false);
  assert.equal(perm.adminPermissions?.[0]?.groupAuthorized, false);
  assert.ok(Object.isFrozen(perm));
  assert.equal(other.unionGroupOpenId, 'B'.repeat(32));
  assert.equal(requests.filter((r) => r.method === 'POST').length, 2);
  assert.equal(requests.length, 5);
  await clients.close();
  await clients.close();
  assert.equal(clientFor(a.appId), undefined);
  await assert.rejects(first.getGroupInfo('g'), { code: 'INVALID_STATE' });
  assert.equal(requests.length, 5);
});

await test('invalid credentials, duplicate accounts and non-read request options fail before HTTP', async (t) => {
  const requests = mockQQ(t, () => token());
  assert.throws(() => createReadonlyQQClients([]), { code: 'CONFIG' });
  assert.throws(() => createReadonlyQQClients([a, a]), { code: 'CONFIG' });
  assert.throws(() => createReadonlyQQClient({ ...a, appId: 'bad id' }), { code: 'CONFIG' });
  assert.throws(() => createReadonlyQQClient({ ...a, secret: '  ' }), { code: 'CONFIG' });
  assert.throws(
    () => createReadonlyQQClient({ ...a, api: { baseUrl: 'https://example.invalid/untrusted' } }),
    { code: 'CONFIG' },
  );
  const qq = createReadonlyQQClient(a);
  t.after(() => qq.close());
  await assert.rejects(qq.getGroupInfo('..'));
  await assert.rejects(qq.getGroupBotState('g', { timeoutMs: 0 }));
  await assert.rejects(qq.getGroupInfo('g', { method: 'POST', body: {} } as RequestOptions), {
    code: 'HANDLER_CONTRACT',
  });
  await assert.rejects(qq.getGroupInfo('g', { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  assert.equal(requests.length, 0);
});

await test('fresh reads use the original encoded address, distinguish incomplete data and never follow redirects', async (t) => {
  const calls: string[] = [];
  const fixture = await serve((req, res) => {
    const path = req.url!;
    calls.push(path);
    const reply = (body: unknown) => res.end(JSON.stringify(body));
    if (path === '/token') return reply({ access_token: 'fixture', expires_in: 300 });
    if (path.endsWith('/redirect/info')) {
      res.writeHead(302, { location: '/not-allowed' });
      return res.end();
    }
    if (path.endsWith('/invalid/info')) return reply({ group_openid: 'another' });
    if (path.endsWith('/missing/info'))
      return reply({ group_openid: 'missing', union_group_openid: uid });
    return reply({
      group_openid: 'x/y',
      group_name: 'name',
      group_member_num: 5,
      union_group_openid: calls.length === 2 ? uid : 'B'.repeat(32),
    });
  });
  t.after(() => fixture.close());
  const qq = createReadonlyQQClient({
    ...a,
    api: { baseUrl: fixture.url, tokenEndpoint: fixture.url + '/token' },
  });
  t.after(() => qq.close());
  const verify = (groupId: string) => verifyGroupIdentity({ ...target, groupId }, null, () => qq);
  assert.equal((await verify('x/y')).unionOpenId, uid);
  assert.equal((await verify('x/y')).unionOpenId, 'B'.repeat(32));
  assert.deepEqual(calls, ['/token', '/v2/groups/x%2Fy/info', '/v2/groups/x%2Fy/info']);
  await assert.rejects(
    verify('invalid'),
    (e: unknown) => e instanceof GroupIdentityError && e.rejected && e.reason === 'mismatch',
  );
  await assert.rejects(
    verify('missing'),
    (e: unknown) =>
      e instanceof GroupIdentityError && !e.rejected && classifyQQError(e).kind === 'incomplete',
  );
  await assert.rejects(
    verify('redirect'),
    (e: unknown) => e instanceof GroupIdentityError && e.retryable,
  );
  assert.equal(calls.length, 6);
});

await test('a rejected token is refreshed once for GET only, shared by concurrent readers', async (t) => {
  let tokens = 0;
  const requests = mockQQ(t, (req) => {
    if (req.method === 'POST') return token('key-' + ++tokens);
    if (req.headers.get('Authorization') === 'QQBot key-1' || req.url.endsWith('/rejected/info'))
      return Response.json({ code: 11244, message: 'secret-a key-' + tokens }, { status: 401 });
    return req.url.endsWith('/info') ? group('g') : state();
  });
  const qq = createReadonlyQQClient(a);
  t.after(() => qq.close());
  const [info, permissions] = await Promise.all([qq.getGroupInfo('g'), qq.getGroupBotState('g')]);
  assert.equal(info.memberCount, 12);
  assert.equal(permissions.memberRole, 'admin');
  assert.equal(tokens, 2);
  assert.equal(requests.length, 6);
  await assert.rejects(qq.getGroupInfo('rejected'), (e: unknown) => {
    assert.ok(e instanceof QQApiError);
    assert.equal(classifyQQError(e).kind, 'authentication');
    assert.doesNotMatch(e.message, /secret-a|key-/);
    return true;
  });
  assert.equal(tokens, 3);
  assert.equal(requests.length, 9);
});

await test('authentication failures from the token endpoint are not retried or treated as group rejection', async (t) => {
  const requests = mockQQ(t, () =>
    Response.json({ code: 11244, message: 'secret-a' }, { status: 401 }),
  );
  const qq = createReadonlyQQClient(a);
  t.after(() => qq.close());
  await assert.rejects(
    verifyGroupIdentity(target, 'missing', () => qq),
    (e: unknown) => {
      assert.ok(e instanceof GroupIdentityError && !e.rejected);
      assert.equal(classifyQQError(e).operation, 'getToken');
      assert.equal(classifyQQError(e).kind, 'authentication');
      assert.ok(e.cause instanceof QQApiError);
      assert.doesNotMatch(e.cause.message, /secret-a/);
      return true;
    },
  );
  assert.equal(requests.length, 1);
});

await test('pacing is per account and endpoint, cancelled or expired waiters never issue a delayed GET', async (t) => {
  const starts: number[] = [];
  const requests = mockQQ(t, (req) => {
    if (req.method === 'POST') return token();
    if (req.url.endsWith('/bot_state')) {
      starts.push(performance.now());
      return state();
    }
    return group('g');
  });
  const qq = createReadonlyQQClient(a);
  t.after(() => qq.close());
  const pending = Array.from({ length: 5 }, () => qq.getGroupBotState('g'));
  const small = qq.getGroupBotState('expired', { timeoutMs: 10 });
  const stop = new AbortController();
  const cancelled = qq.getGroupBotState('cancelled', { signal: stop.signal });
  const info = await qq.getGroupInfo('g');
  stop.abort();
  assert.equal(info.groupName, '测试群');
  assert.ok(starts.length < 5);
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(small, (e: unknown) => classifyQQError(e).kind === 'timeout');
  await Promise.all(pending);
  assert.equal(starts.length, 5);
  assert.ok(starts[4]! - starts[0]! >= 145);
  assert.equal(requests.length, 7);
});

await test('a cancelled token waiter does not abort another, and close interrupts an outstanding read', async (t) => {
  const gate = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<AbortSignal>();
  const requests = mockQQ(t, (req) => {
    if (req.method === 'POST') return gate.promise;
    if (req.url.endsWith('/info')) return group('g');
    entered.resolve(req.signal);
    return new Promise<Response>(() => {});
  });
  const qq = createReadonlyQQClient(a);
  t.after(() => qq.close());
  const abort = new AbortController();
  const first = qq.getGroupInfo('g', { signal: abort.signal });
  const second = qq.getGroupInfo('g');
  abort.abort();
  await assert.rejects(first, { name: 'AbortError' });
  gate.resolve(token());
  assert.equal((await second).memberCount, 12);
  const busy = qq.getGroupBotState('g');
  const signal = await entered.promise;
  const waiting = qq.getGroupBotState('g');
  const finished = Promise.all([assert.rejects(busy), assert.rejects(waiting)]);
  await qq.close();
  await finished;
  assert.equal(signal.aborted, true);
  assert.equal(requests.length, 3);
  await assert.rejects(qq.getGroupInfo('g'), { code: 'INVALID_STATE' });
});

await test('closing during authentication aborts the request; response byte limits and HTTP 200 throttling still apply', async (t) => {
  const entered = Promise.withResolvers<AbortSignal>();
  const requests = mockQQ(t, (req) => {
    if (req.method === 'POST' && requests.length === 1) {
      entered.resolve(req.signal);
      return new Promise<Response>(() => {});
    }
    if (req.method === 'POST') return token();
    if (req.url.endsWith('/info')) return Response.json({ err_code: '40054' });
    return Response.json({ padding: 'x'.repeat(1000) });
  });
  const first = createReadonlyQQClient(a);
  const request = assert.rejects(first.getGroupInfo('g'));
  const signal = await entered.promise;
  await first.close();
  await request;
  assert.ok(signal.aborted);
  const other = createReadonlyQQClient({ ...b, api: { maxResponseBytes: 256 } });
  t.after(() => other.close());
  await assert.rejects(
    other.getGroupInfo('g'),
    (e: unknown) => classifyQQError(e).kind === 'rate-limited',
  );
  await assert.rejects(
    other.getGroupBotState('g'),
    (e: unknown) => e instanceof FrameworkError && e.code === 'RESOURCE_LIMIT',
  );
  assert.equal(requests.length, 4);
});

await test('natural expiry refreshes on the next read only, without changing another account', async (t) => {
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  let issued = 0;
  const headers: string[] = [];
  mockQQ(t, (req) => {
    if (req.method === 'POST') return token('cached-' + ++issued);
    headers.push(req.headers.get('authorization')!);
    return group('fresh');
  });
  const clients = createReadonlyQQClients([a, b]);
  t.after(() => clients.close());
  const alpha = clients.clientFor(a.appId)!;
  const beta = clients.clientFor(b.appId)!;
  await alpha.getGroupInfo('fresh');
  offset += 3_600_000;
  await beta.getGroupInfo('fresh');
  await alpha.getGroupInfo('fresh');
  offset += 3_600_001;
  assert.equal(issued, 2);
  await alpha.getGroupInfo('fresh');
  await beta.getGroupInfo('fresh');
  assert.equal(issued, 3);
  assert.deepEqual(headers, [
    'QQBot cached-1',
    'QQBot cached-2',
    'QQBot cached-1',
    'QQBot cached-3',
    'QQBot cached-2',
  ]);
});

await test('timing out a token waiter leaves the shared refresh usable and never dispatches its GET', async (t) => {
  const gate = Promise.withResolvers<Response>();
  const requests = mockQQ(t, (req) => (req.method === 'POST' ? gate.promise : group('one')));
  const client = createReadonlyQQClient(a);
  t.after(() => client.close());
  const waiting = client.getGroupInfo('one');
  await assert.rejects(client.getGroupInfo('two', { timeoutMs: 12 }), (e: unknown) => {
    const error = classifyQQError(e);
    return error.kind === 'timeout' && error.operation === 'getToken';
  });
  assert.equal(requests.length, 1);
  gate.resolve(token());
  assert.equal((await waiting).groupName, '测试群');
  assert.equal(requests.length, 2);
});

await test('retaining a closed client does not keep the account HTTP session alive', async () => {
  const source = `
    import assert from 'node:assert/strict';
    import { setImmediate as tick } from 'node:timers/promises';
    import { createReadonlyQQClients } from ${JSON.stringify(new URL('../src/index.js', import.meta.url).href)};
    async function open() {
      const original = globalThis.fetch;
      const transport = async (_, init) => Response.json(init.method === 'POST'
        ? {access_token:'fixture',expires_in:7200} : {allow_proactive_msg:true});
      globalThis.fetch = transport;
      const clients = createReadonlyQQClients([{appId:'a',secret:'fixture-secret'}]);
      const client = clients.clientFor('a');
      globalThis.fetch = original;
      assert.ok((await client.getGroupBotState('g')).allowProactiveMsg);
      await clients.close();
      return {client, clients, reference:new WeakRef(transport)};
    }
    const {client,clients,reference} = await open();
    for(let i=0;i<30 && reference.deref();i++){await tick();global.gc();}
    assert.equal(reference.deref(), undefined);
    assert.equal(clients.clientFor('a'), undefined);
    await assert.rejects(client.getGroupInfo('g'),{code:'INVALID_STATE'});
  `;
  await promisify(execFile)(
    process.execPath,
    ['--no-experimental-sqlite', '--expose-gc', '--input-type=module', '-e', source],
    { timeout: 10000 },
  );
});

await test('getSelf reads only the selected bot, refreshes one expired token and respects cancellation and close', async (t) => {
  let refreshes = 0;
  let reads = 0;
  const requests = mockQQ(t, (req) => {
    if (req.method === 'POST') return token('token-' + ++refreshes);
    assert.equal(req.headers.get('X-Union-Appid'), a.appId);
    assert.equal(req.url, 'https://api.sgroup.qq.com/users/@me');
    if (++reads === 1) return Response.json({ code: 11244 }, { status: 401 });
    assert.equal(req.headers.get('Authorization'), 'QQBot token-2');
    if (reads === 3) return Response.json({ err_code: 40054, message: 'secret-a' });
    return Response.json({
      id: 'self',
      username: 'bot',
      share_url: 'https://example.test/?uin=123',
    });
  });
  const client = createReadonlyQQClient(a);
  t.after(() => client.close());
  await assert.rejects(client.getSelf({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(client.getSelf({ body: {} } as RequestOptions), {
    code: 'HANDLER_CONTRACT',
  });
  assert.equal(requests.length, 0);
  const self = await client.getSelf();
  assert.equal(self.username, 'bot');
  assert.equal(self.raw.share_url, 'https://example.test/?uin=123');
  await assert.rejects(client.getSelf(), (e: unknown) => {
    assert.equal(classifyQQError(e).operation, 'getSelf');
    assert.equal(classifyQQError(e).kind, 'rate-limited');
    return true;
  });
  await client.close();
  await assert.rejects(client.getSelf(), { code: 'INVALID_STATE' });
  assert.equal(refreshes, 2);
  assert.equal(reads, 3);
});
