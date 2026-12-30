import type {
  BroadcastDelivery,
  QQErrorClassification,
  QQErrorKind,
  QQOperation,
} from '../contracts.js';
import { FrameworkError, GroupIdentityError, QQApiError } from '../core/errors.js';
import { isRecord } from '../core/utils.js';

const removed = new Set([
  '11255',
  '11293',
  '1100104',
  '1100301',
  '40011028',
  '40034101',
  '40054003',
]);
const rateLimited = new Set(['429', '40054', '22009', '40034100']);
const passiveRejections = new Set([
  '22009',
  '304103',
  '40034005',
  '40034007',
  '40034012',
  '40034024',
  '40034025',
  '40034026',
  '40034027',
  '40034128',
  '40054005',
]);

/** Use only the trusted method and path. Never return the path, target or query string. */
export function qqOperation(method: string, path: string): QQOperation {
  const route = path.split('?', 1)[0]!;
  if (method === 'GET' && route === '/users/@me') return 'getSelf';
  if (method === 'GET' && route === '/gateway') return 'getGateway';
  if (method === 'POST' && route === '/app/getAppAccessToken') return 'getToken';
  if (method === 'PUT' && /^\/interactions\/[^/]+$/u.test(route)) return 'acknowledgeInteraction';
  const group =
    /^(?:\/(?:v2\/)?groups\/[^/]+)?\/(info|bot_state|restrict_chat_setting|messages|files)(\/[^/]+)?$/u.exec(
      route,
    );
  if (group) {
    if (group[2])
      return method === 'DELETE' && group[1] === 'messages' ? 'deleteGroupMessage' : 'request';
    if (method === 'GET' && group[1] === 'info') return 'getGroupInfo';
    if (method === 'GET' && group[1] === 'bot_state') return 'getGroupBotState';
    if (method === 'GET' && group[1] === 'restrict_chat_setting') return 'getGroupMuteState';
    if (method === 'POST' && group[1] === 'restrict_chat_setting') return 'setGroupMemberMutes';
    if (method === 'POST' && group[1] === 'messages') return 'sendGroupMessage';
    if (method === 'POST' && group[1] === 'files') return 'uploadGroupImage';
  }
  if (method === 'POST' && /^\/v2\/users\/[^/]+\/messages$/u.test(route))
    return 'sendPrivateMessage';
  if (method === 'POST' && /^\/v2\/users\/[^/]+\/files$/u.test(route)) return 'uploadPrivateImage';
  if (method === 'DELETE' && /^\/v2\/users\/[^/]+\/messages\/[^/]+$/u.test(route))
    return 'deletePrivateMessage';
  return 'request';
}

function result(
  operation: QQOperation,
  kind: QQErrorKind,
  outcome: QQErrorClassification['outcome'] = 'unknown',
  code?: string,
): QQErrorClassification {
  return Object.freeze({
    operation,
    kind,
    outcome,
    ...(code !== undefined && /^\d{1,10}$/u.test(code) ? { code } : {}),
  });
}

// Keep original fetch errors, cancellation reasons and public error classes intact.
const failures = new WeakMap<Error, QQErrorClassification>();
export function markQQFailure<T>(
  error: T,
  operation: QQOperation,
  kind: QQErrorKind,
  source?: QQErrorClassification,
): T {
  if (error instanceof Error)
    failures.set(error, result(operation, kind, source?.outcome, source?.code));
  return error;
}
export function qqProtocolError(
  operation: QQOperation,
  message: string,
  kind: 'mismatch' | 'incomplete' | 'invalid-response' = 'invalid-response',
) {
  return markQQFailure(new FrameworkError('PROTOCOL', message), operation, kind);
}
export function copyQQFailure(original: Error, copy: Error) {
  const classification = failures.get(original);
  if (classification) failures.set(copy, classification);
}

export function qqResponseCode(body: unknown): unknown {
  if (!isRecord(body)) return;
  const current = body.err_code;
  return current == null || current === '' || current === 0 || current === '0'
    ? body.code
    : current;
}

export function hasQQFailure(status: number, code: unknown) {
  return status < 200 || status >= 300 || (code !== undefined && code !== 0 && code !== '0');
}

function classifyFailure(
  operation: QQOperation,
  status: number | undefined,
  rawCode: unknown,
  message: string,
  passive: boolean,
): QQErrorClassification {
  const code =
    typeof rawCode === 'number' || typeof rawCode === 'string' ? String(rawCode) : undefined;
  const displayCode = code ?? status?.toString();
  const denied = (kind: QQErrorKind) => result(operation, kind, 'rejected', displayCode);
  // A timeout or gateway error cannot confirm either a delivery failure or a group departure.
  if (status === 408) return result(operation, 'timeout', 'unknown', displayCode);
  if (status !== undefined && (status < 200 || (status >= 300 && status < 400) || status >= 500))
    return result(operation, 'unavailable', 'unknown', displayCode);
  if (status === 429) return denied('rate-limited');
  if (status === 401 || code === '11244') return denied('authentication');
  const send = operation === 'sendGroupMessage';
  // QQ uses 22009 both for active throttling and for exhausted passive reply windows.
  if (send && passive && status !== 403 && code && passiveRejections.has(code))
    return denied('passive-rejected');
  if (code && rateLimited.has(code)) return denied('rate-limited');
  if (operation === 'getToken' && (status === 400 || status === 403))
    return denied('authentication');
  const group =
    send ||
    operation === 'getGroupInfo' ||
    operation === 'getGroupBotState' ||
    operation === 'getGroupMuteState' ||
    operation === 'setGroupMemberMutes' ||
    operation === 'uploadGroupImage' ||
    operation === 'deleteGroupMessage';
  // A missing message or target member is not evidence about the bot's group membership.
  const ambiguousResource =
    code === '11255' && (operation === 'deleteGroupMessage' || operation === 'setGroupMemberMutes');
  if (group && !ambiguousResource && code && removed.has(code)) return denied('removed');
  if (operation === 'getGroupBotState' && code === '40011026') return denied('removed');
  if (send && (code === '40034102' || code === '40011026')) return denied('permission-uncertain');
  // A reference in an unrelated error message must not trigger a second send.
  const legacyRefusal = rawCode === undefined && status !== undefined && status >= 400;
  if (
    send &&
    (code === '40034105' ||
      (legacyRefusal &&
        /主动消息.*(?:关闭|禁止|拒绝)|proactive.*(?:disabled|reject)/iu.test(message)))
  )
    return denied('proactive-disabled');
  if (code === '11253' || status === 403) return denied('forbidden');
  if (
    send &&
    passive &&
    legacyRefusal &&
    /(?:msg_id|msg_seq|被动回复|被动消息|回复次数|reply).*(?:limit|expired|invalid|过期|无效|超限|上限|超出|用尽|撤回|不存在)/iu.test(
      message,
    )
  )
    return denied('passive-rejected');
  if ((status !== undefined && status >= 400) || (code && code !== '0')) return denied('rejected');
  return result(operation, 'unknown', 'unknown', displayCode);
}

// Record the actual request before it crosses the scheduler, logger or a broadcast callback.
export function recordQQError(error: QQApiError, operation: QQOperation, passive = false) {
  const failure = classifyFailure(
    operation,
    error.httpStatus,
    error.qqCode,
    error.message,
    passive,
  );
  failures.set(error, failure);
  return failure;
}

/** Classify a caught error. Delivery is inferred for SDK requests. Pass 'passive' for manually constructed reply errors. */
export function classifyQQError(
  error: unknown,
  delivery?: BroadcastDelivery,
): QQErrorClassification {
  if (!(error instanceof Error)) return result('unknown', 'unknown');
  const marked = failures.get(error);
  if (marked) return marked;
  if (error instanceof QQApiError) {
    return classifyFailure(
      qqOperation(error.method, error.path),
      error.httpStatus,
      error.qqCode,
      error.message,
      delivery === 'passive',
    );
  }
  if (error instanceof GroupIdentityError) {
    const kind = error.reason === 'missing' ? 'incomplete' : error.reason;
    return result('unknown', kind);
  }
  if (error.name === 'AbortError') return result('unknown', 'cancelled');
  if (error.name === 'TimeoutError') return result('unknown', 'timeout');
  if (error instanceof FrameworkError) {
    if (error.code === 'TRANSPORT') return result('unknown', 'transport');
    if (error.code === 'PROTOCOL') return result('unknown', 'invalid-response');
  }
  return result('unknown', 'unknown');
}

/** Inspect an already decoded QQ JSON response. No network calls, logging or credential handling. */
export function classifyQQResponse(
  operation: QQOperation,
  status: number,
  body: unknown,
): QQErrorClassification | undefined {
  const code = qqResponseCode(body);
  if (!hasQQFailure(status, code)) {
    if (!isRecord(body)) return result(operation, 'invalid-response');
    return;
  }
  return classifyFailure(
    operation,
    status,
    code,
    isRecord(body) && typeof body.message === 'string' ? body.message : '',
    false,
  );
}

/** Only explicit evidence of a lost group entrance, never an ambiguous send refusal. */
export function isRemovedFromGroupError(error: unknown): boolean {
  return classifyQQError(error).kind === 'removed';
}
