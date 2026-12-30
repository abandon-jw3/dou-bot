import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyQQError,
  classifyQQResponse,
  GroupIdentityError,
  isRemovedFromGroupError,
  Module,
  QQApiError,
  verifyGroupIdentity,
} from '../src/index.js';
import { createTestApplication } from '../src/testing/index.js';

@Module({})
class Root {}

const messagePath = '/v2/groups/private-id/messages';
const group = { scene: 'group', appId: 'bot', groupId: 'private-id' } as const;

await test('the operation decides whether a QQ refusal is evidence of departure', () => {
  const refusal = (path: string, method: 'GET' | 'POST', qqCode: number | string = 40011026) =>
    new QQApiError('主动消息已关闭', {
      path,
      method,
      qqCode,
      httpStatus: 400,
      traceId: 'private-trace',
    });
  const state = refusal('/v2/groups/private-id/bot_state?secret=hidden', 'GET', '40011026');
  assert.deepEqual(classifyQQError(state), {
    operation: 'getGroupBotState',
    kind: 'removed',
    outcome: 'rejected',
    code: '40011026',
  });
  assert.ok(isRemovedFromGroupError(state));
  for (const error of [refusal(messagePath, 'POST'), refusal(messagePath, 'POST', '40034102')]) {
    const summary = classifyQQError(error);
    assert.equal(summary.kind, 'permission-uncertain');
    assert.equal(summary.operation, 'sendGroupMessage');
    assert.ok(!isRemovedFromGroupError(error));
    assert.ok(Object.isFrozen(summary));
    assert.doesNotMatch(JSON.stringify(summary), /private|关闭|hidden/u);
  }
  for (const error of [
    refusal('/v2/groups/private-id/info', 'GET'),
    refusal('/v2/groups/private-id/bot_state', 'POST'),
    refusal('/v2/users/private-id/messages', 'POST', 11255),
    refusal('/other/bot_state', 'GET'),
    refusal('/v2/groups/private-id/restrict_chat_setting', 'POST', 11255),
    new QQApiError('message missing', {
      method: 'DELETE',
      path: messagePath + '/m',
      qqCode: 11255,
    }),
    refusal('/users/@me', 'GET', 40011028),
  ])
    assert.ok(!isRemovedFromGroupError(error));
  assert.equal(classifyQQError(refusal(messagePath, 'POST', 11253)).kind, 'forbidden');
  assert.equal(classifyQQError(refusal(messagePath, 'POST', 40034105)).kind, 'proactive-disabled');
  assert.equal(classifyQQError(refusal(messagePath, 'POST', 'not-a-code')).code, undefined);
  const noCode = new QQApiError('group proactive disabled', {
    path: messagePath,
    method: 'POST',
    httpStatus: 403,
  });
  assert.equal(classifyQQError(noCode).kind, 'proactive-disabled');
  assert.equal(classifyQQError(new Error('group proactive disabled')).kind, 'unknown');
  assert.equal(
    classifyQQError({ qqCode: 11293, method: 'POST', path: messagePath }).kind,
    'unknown',
  );
});

await test('active throttling, passive reply rejection and unconfirmed writes have distinct outcomes', () => {
  for (const code of [429, '40054', 40034100, '22009']) {
    const err = new QQApiError('msg_id invalid', {
      method: 'POST',
      path: messagePath,
      qqCode: code,
      httpStatus: 200,
    });
    assert.equal(classifyQQError(err).kind, 'rate-limited');
    assert.equal(
      classifyQQError(err, 'passive').kind,
      code === '22009' ? 'passive-rejected' : 'rate-limited',
    );
  }
  const reference = { path: messagePath, method: 'POST', httpStatus: 400 } as const;
  const legacy = new QQApiError('msg_id expired', reference);
  assert.equal(classifyQQError(legacy, 'passive').kind, 'passive-rejected');
  assert.equal(classifyQQError(legacy, 'active').kind, 'rejected');
  const other = new QQApiError('msg_id expired', { ...reference, qqCode: 40034006 });
  assert.equal(classifyQQError(other, 'passive').kind, 'rejected');
  assert.equal(
    classifyQQError(
      new QQApiError('msg_id expired', { path: messagePath, method: 'POST' }),
      'passive',
    ).outcome,
    'unknown',
  );
  assert.equal(
    classifyQQError(new QQApiError('主动消息已关闭', { ...reference, httpStatus: 307 })).outcome,
    'unknown',
  );
  const incidental = new QQApiError('被动回复内容违规，见 msg_id', reference);
  assert.equal(classifyQQError(incidental, 'passive').kind, 'rejected');
  for (const status of [307, 408, 500, 502, 503]) {
    const err = new QQApiError('msg_id invalid', {
      method: 'POST',
      path: messagePath,
      httpStatus: status,
      qqCode: 40011028,
    });
    const summary = classifyQQError(err, 'passive');
    assert.equal(summary.outcome, 'unknown');
    assert.equal(summary.kind, status === 408 ? 'timeout' : 'unavailable');
    assert.equal(isRemovedFromGroupError(err), false);
  }
  assert.equal(
    classifyQQError(
      new QQApiError('msg_id invalid', {
        path: messagePath,
        method: 'POST',
        httpStatus: 429,
        qqCode: 22009,
      }),
      'passive',
    ).kind,
    'rate-limited',
  );
  assert.equal(
    classifyQQError(new QQApiError('timeout', { path: messagePath, method: 'POST' })).outcome,
    'unknown',
  );
  assert.equal(classifyQQError(new DOMException('stop', 'AbortError')).kind, 'cancelled');
});

await test('decoded JSON shares wire code precedence and exposes no credentials or trace', () => {
  for (const err_code of [0, '0', null, '']) {
    assert.equal(classifyQQResponse('getSelf', 200, { code: '0', err_code }), undefined);
    assert.equal(
      classifyQQResponse('getSelf', 200, { err_code, code: 11244 })?.kind,
      'authentication',
    );
  }
  assert.equal(
    classifyQQResponse('getSelf', 200, { code: '11244', err_code: 0 })?.kind,
    'authentication',
  );
  assert.equal(classifyQQResponse('getToken', 400, {})?.kind, 'authentication');
  assert.equal(classifyQQResponse('getToken', 403, {})?.kind, 'authentication');
  assert.equal(classifyQQError(new GroupIdentityError('stale')).operation, 'unknown');
  assert.equal(classifyQQResponse('getToken', 400, { code: 40054 })?.kind, 'rate-limited');
  assert.equal(classifyQQResponse('getGroupInfo', 200, null)?.kind, 'invalid-response');
  assert.deepEqual(
    classifyQQResponse('getGroupInfo', 200, {
      code: 40011028,
      err_code: '11253',
      message: 'private-secret',
      trace_id: 'private-trace',
    }),
    {
      operation: 'getGroupInfo',
      kind: 'forbidden',
      outcome: 'rejected',
      code: '11253',
    },
  );
});

await test('group verification keeps the original error and a classification without disclosing the target', async (t) => {
  const network = new TypeError('offline');
  let mode = 'name';
  const bot = await createTestApplication(Root, {
    respond({ url }) {
      if (!url.pathname.endsWith('/info')) return;
      if (mode === 'network') throw network;
      if (mode === 'limited') return Response.json({ err_code: '40054', message: 'rate limited' });
      if (mode === 'empty') return Response.json({});
      if (mode === 'missing' || mode === 'blank' || mode === 'malformed')
        return Response.json({
          group_openid: mode === 'missing' ? undefined : mode === 'blank' ? ' ' : 42,
          group_name: 'test',
          group_member_num: 3,
          union_group_openid: 'A'.repeat(32),
        });
      return Response.json({
        group_openid: mode === 'address' ? 'other' : group.groupId,
        group_member_num: 3,
      });
    },
  });
  t.after(() => bot.app.close());
  await bot.app.start();
  for (const [source, kind, reason] of [
    ['name', 'incomplete', 'unavailable'],
    ['empty', 'incomplete', 'unavailable'],
    ['missing', 'incomplete', 'unavailable'],
    ['blank', 'incomplete', 'unavailable'],
    ['malformed', 'incomplete', 'unavailable'],
    ['address', 'mismatch', 'mismatch'],
    ['network', 'transport', 'unavailable'],
    ['limited', 'rate-limited', 'unavailable'],
  ] as const) {
    mode = source;
    await assert.rejects(
      verifyGroupIdentity(group, null, () => bot.app.client),
      (failure: unknown) => {
        assert.ok(failure instanceof GroupIdentityError);
        assert.equal(failure.reason, reason);
        assert.equal(failure.rejected, source === 'address');
        assert.equal(failure.retryable, source !== 'address');
        assert.ok(failure.cause instanceof Error);
        if (source === 'network') assert.equal(failure.cause, network);
        const details = classifyQQError(failure);
        assert.equal(details.kind, kind);
        assert.equal(details.operation, 'getGroupInfo');
        assert.deepEqual(details, classifyQQError(failure.cause));
        assert.doesNotMatch(JSON.stringify(details), /private-id|offline/u);
        return true;
      },
    );
  }
});

await test('a custom group client cannot confirm or reject an identity with a blank address', async () => {
  await assert.rejects(
    verifyGroupIdentity(group, null, () => ({
      getGroupInfo: () =>
        Promise.resolve({
          groupOpenId: '',
          groupName: 'test',
          memberCount: 3,
          unionGroupOpenId: 'A'.repeat(32),
        }),
    })),
    { reason: 'unavailable', retryable: true, rejected: false },
  );
});

await test('HTTP errors retain the actual operation and do not advise replay after a bad acknowledgement', async (t) => {
  const h = await createTestApplication(Root, {
    api: { maxResponseBytes: 1024 },
    respond({ url }) {
      if (url.pathname.endsWith('/bot_state')) return Response.json({ err_code: 40011026 });
      if (url.pathname.endsWith('/messages'))
        return new Response('too large', { headers: { 'content-length': '2048' } });
      if (url.pathname.endsWith('/info')) return new Promise<Response>(() => {});
    },
  });
  t.after(() => h.app.close());
  await h.app.start();
  const client = h.app.client;
  await assert.rejects(client.getGroupBotState('target'), (error: unknown) => {
    assert.deepEqual(classifyQQError(error), {
      operation: 'getGroupBotState',
      kind: 'removed',
      outcome: 'rejected',
      code: '40011026',
    });
    return true;
  });
  await assert.rejects(client.getGroupInfo('target', { timeoutMs: 40 }), (error: unknown) => {
    assert.deepEqual(classifyQQError(error), {
      operation: 'getGroupInfo',
      kind: 'timeout',
      outcome: 'unknown',
    });
    return true;
  });
  await assert.rejects(
    client.sendMessage({ scene: 'group', groupId: 'target' }, 'test'),
    (error: unknown) => {
      assert.deepEqual(classifyQQError(error), {
        operation: 'sendGroupMessage',
        kind: 'invalid-response',
        outcome: 'unknown',
      });
      return true;
    },
  );
});
