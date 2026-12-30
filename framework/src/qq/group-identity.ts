import type { GroupTarget, QQClient, RequestOptions, VerifiedGroupIdentity } from '../contracts.js';
import { FrameworkError, GroupIdentityError } from '../core/errors.js';
import { assertGroupTarget } from '../core/group-members.js';
import { classifyQQError, markQQFailure } from './error-classification.js';

const verified = new WeakSet<VerifiedGroupIdentity>();

/** Check a user or group Union ID against the original account address. */
export function isQQUnionOpenId(openid: string, value: unknown): value is string {
  return (
    typeof value === 'string' &&
    typeof openid === 'string' &&
    !!openid.trim() &&
    /^[a-f\d]{32}$/iu.test(value) &&
    !/^0+$/u.test(value) &&
    !/^0+$/u.test(openid) &&
    openid.toLowerCase() !== value.toLowerCase()
  );
}

export function assertChangeTime(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new FrameworkError('HANDLER_CONTRACT', 'Expected a positive millisecond timestamp');
}

export function assertVerifiedGroup(proof: VerifiedGroupIdentity): void {
  if (!verified.has(proof))
    throw new FrameworkError('HANDLER_CONTRACT', 'Expected the original group verification result');
}

/** Read fresh QQ evidence for the original account, without writing any database or learning a route. */
export async function verifyGroupIdentity(
  target: GroupTarget,
  changedAt: VerifiedGroupIdentity['changedAt'],
  clientFor: (appId: string) => Pick<QQClient, 'getGroupInfo'> | undefined,
  options: RequestOptions = {},
): Promise<VerifiedGroupIdentity> {
  assertGroupTarget(target);
  if (changedAt !== null && changedAt !== 'missing') assertChangeTime(changedAt);
  const { appId, groupId } = target;
  const signal = options.signal;
  signal?.throwIfAborted();
  let info;
  try {
    const client = clientFor(appId);
    if (!client || ('appId' in client && client.appId !== appId))
      throw new GroupIdentityError('unavailable');
    info = await client.getGroupInfo(groupId, options);
  } catch (err) {
    signal?.throwIfAborted();
    const failure = classifyQQError(err);
    const { kind } = failure;
    const reason =
      kind === 'mismatch' || kind === 'removed' || kind === 'forbidden' ? kind : 'unavailable';
    throw markQQFailure(
      new GroupIdentityError(reason, { cause: err }),
      failure.operation === 'unknown' ? 'getGroupInfo' : failure.operation,
      kind === 'unknown' ? reason : kind,
      failure,
    );
  }
  signal?.throwIfAborted();
  if (info.groupOpenId !== groupId)
    throw markQQFailure(new GroupIdentityError('mismatch'), 'getGroupInfo', 'mismatch');
  const unionOpenId = info.unionGroupOpenId;
  if (!unionOpenId)
    throw markQQFailure(new GroupIdentityError('missing'), 'getGroupInfo', 'incomplete');
  if (!isQQUnionOpenId(groupId, unionOpenId))
    throw markQQFailure(new GroupIdentityError('mismatch'), 'getGroupInfo', 'mismatch');
  const proof = Object.freeze({
    target: Object.freeze({ scene: 'group' as const, appId, groupId }),
    unionOpenId,
    changedAt,
  });
  verified.add(proof);
  return proof;
}
