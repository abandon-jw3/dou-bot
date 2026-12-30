import type { GroupTarget, QQClient, RequestOptions, VerifiedGroupIdentity } from '../contracts.js';
import { FrameworkError, GroupIdentityError, QQApiError } from '../core/errors.js';
import { assertGroupTarget } from '../core/group-members.js';
import { InvalidGroupIdentity } from './group-info.js';

const removalCodes = new Set([
  '11255',
  '11293',
  '1100104',
  '1100301',
  '40011028',
  '40034101',
  '40054003',
]);
const verified = new WeakSet<VerifiedGroupIdentity>();

/** Only explicit loss of membership, not rate limits or ambiguous permission failures. */
export function isRemovedFromGroupError(error: unknown): boolean {
  if (!(error instanceof QQApiError)) return false;
  const code = String(error.qqCode);
  if (code === '40011026') return error.method === 'GET' && error.path.endsWith('/bot_state');
  return removalCodes.has(code);
}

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
    if (!client) throw new GroupIdentityError('unavailable');
    info = await client.getGroupInfo(groupId, options);
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof InvalidGroupIdentity) throw new GroupIdentityError('mismatch');
    if (isRemovedFromGroupError(err)) throw new GroupIdentityError('removed');
    if (err instanceof QQApiError && String(err.qqCode) === '11253')
      throw new GroupIdentityError('forbidden');
    throw new GroupIdentityError('unavailable');
  }
  signal?.throwIfAborted();
  if (info.groupOpenId !== groupId) throw new GroupIdentityError('mismatch');
  const unionOpenId = info.unionGroupOpenId;
  if (!unionOpenId) throw new GroupIdentityError('missing');
  if (!isQQUnionOpenId(groupId, unionOpenId)) throw new GroupIdentityError('mismatch');
  const proof = Object.freeze({
    target: Object.freeze({ scene: 'group' as const, appId, groupId }),
    unionOpenId,
    changedAt,
  });
  verified.add(proof);
  return proof;
}
