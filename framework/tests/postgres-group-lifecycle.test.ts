import assert from 'node:assert/strict';
import test from 'node:test';
import { GroupIdentityError, QQApiError, isRemovedFromGroupError, verifyGroupIdentity } from '../src/index.js';

const target = { scene: 'group', appId: 'a', groupId: 'ga' } as const;

await test('group verification distinguishes missing, rejected, forbidden, temporary and cancelled requests', async () => {
  const apiError = (qqCode: number, path = '/info') =>
    new QQApiError('fixture', { qqCode, path, method: 'GET' });
  const check = (response: string | Error | undefined) =>
    verifyGroupIdentity(target, null, (appId) => {
      assert.equal(appId, target.appId);
      return {
        getGroupInfo(groupOpenId) {
          if (response instanceof Error) return Promise.reject(response);
          return Promise.resolve({
            groupOpenId,
            groupName: 'test',
            memberCount: 2,
            ...(response ? { unionGroupOpenId: response } : {}),
          });
        },
      };
    });
  for (const [response, reason, retryable, rejected] of [
    [undefined, 'missing', true, false],
    ['0'.repeat(32), 'mismatch', false, true],
    [apiError(40011028), 'removed', false, true],
    [apiError(11253), 'forbidden', false, false],
    [apiError(40011026), 'unavailable', true, false],
    [new Error('timeout'), 'unavailable', true, false],
  ] as const) {
    await assert.rejects(
      check(response),
      (error: unknown) =>
        error instanceof GroupIdentityError &&
        error.reason === reason &&
        error.retryable === retryable &&
        error.rejected === rejected,
    );
  }
  assert.ok(isRemovedFromGroupError(apiError(40011026, '/groups/ga/bot_state')));
  const signal = AbortSignal.abort();
  await assert.rejects(
    verifyGroupIdentity(target, null, () => assert.fail('called QQ'), { signal }),
    { name: 'AbortError' },
  );
});
