import type {
  ErrorContext,
  ErrorHandler,
  Logger,
  OutboundOptions,
  QQDispatch,
  QQMemberMuteState,
  QQMessagePayload,
  QQSetMemberMuteItem,
} from '../contracts.js';
import type {
  RecordedGroupMute,
  RecordedMessage,
  TestAdmission,
  TestOptions,
  TestRequest,
} from './index.js';
import type { RecordedBotGroupMute, RecordedBotMessage } from './multi-bot.js';
import type { FetchPort } from '../qq/http.js';
import { isRecord } from '../core/utils.js';

export const OFFLINE_APP_ID = 'offline-app';
export const OFFLINE_SECRET = 'offline-fixture-secret-only';
export const OFFLINE_DATABASE = {
  host: '127.0.0.1',
  user: 'offline',
  database: 'offline',
  password: '',
} as const;
export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
export const noopTransport = () => ({
  start: () => Promise.resolve(),
  stop: () => Promise.resolve(),
});
export function offlineOutbound(outbound?: OutboundOptions): OutboundOptions {
  return {
    ...outbound,
    active: { maxPerMinute: 0, ...outbound?.active },
  };
}
export function recordOnError(
  errors: { error: Error; context: ErrorContext }[],
  onError?: ErrorHandler,
): ErrorHandler {
  return (error, context) => {
    errors.push({ error, context });
    return onError?.(error, context);
  };
}
export function acceptDispatch(
  execution: { accept(payload: unknown, bytes: number): TestAdmission },
  payload: QQDispatch,
): TestAdmission {
  const bytes = JSON.stringify(payload);
  return execution.accept(JSON.parse(bytes) as unknown, Buffer.byteLength(bytes));
}
export async function dispatchWith(admission: TestAdmission): Promise<TestAdmission['status']> {
  if ('done' in admission) await admission.done;
  return admission.status;
}

export function createFixtures(options: Pick<TestOptions, 'respond'>) {
  const messages: RecordedMessage[] = [];
  const botMessages: RecordedBotMessage[] = [];
  const mutes: RecordedGroupMute[] = [];
  const botMutes: RecordedBotGroupMute[] = [];
  const groupMutes = new Map<string, Map<string, QQMemberMuteState>>();
  const acknowledgments: { interactionId: string; code: number }[] = [];
  const errors: { error: Error; context: ErrorContext }[] = [];
  const { respond } = options;
  const fetcher: FetchPort = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const request: TestRequest = {
      method: init?.method ?? 'GET',
      url,
      body,
      headers: new Headers(init?.headers),
    };
    const custom = await respond?.(request);
    if (custom) return custom;
    if (url.pathname === '/app/getAppAccessToken')
      return Response.json({ access_token: 'offline-fixture-access-token', expires_in: 7200 });
    if (url.pathname === '/users/@me')
      return Response.json({ id: 'offline-bot', username: 'Offline bot' });
    const message = /^\/v2\/(groups|users)\/([^/]+)\/messages$/u.exec(url.pathname);
    if (message && request.method === 'POST') {
      const id = decodeURIComponent(message[2] ?? '');
      messages.push({
        target:
          message[1] === 'groups'
            ? { scene: 'group', groupId: id }
            : { scene: 'private', userId: id },
        payload: body as QQMessagePayload,
      });
      botMessages.push({
        ...messages[messages.length - 1]!,
        appId: request.headers.get('X-Union-Appid') ?? '',
      });
      return Response.json({
        id: `offline-message-${messages.length}`,
        timestamp: new Date().toISOString(),
      });
    }
    if (/^\/v2\/(groups|users)\/[^/]+\/files$/u.test(url.pathname) && request.method === 'POST')
      return Response.json({
        file_info: 'offline-file-info',
        file_uuid: 'offline-file',
        ttl: 3600,
      });
    const interaction = /^\/interactions\/([^/]+)$/u.exec(url.pathname);
    if (interaction && request.method === 'PUT') {
      acknowledgments.push({
        interactionId: decodeURIComponent(interaction[1] ?? ''),
        code: isRecord(body) && typeof body.code === 'number' ? body.code : -1,
      });
      return new Response(null, { status: 204 });
    }
    if (
      request.method === 'DELETE' &&
      /^\/v2\/(groups|users)\/[^/]+\/messages\/[^/]+$/u.test(url.pathname)
    )
      return new Response(null, { status: 204 });
    if (request.method === 'GET' && /^\/v2\/groups\/[^/]+\/bot_state$/u.test(url.pathname))
      return Response.json({
        member_openid: 'offline-bot',
        joined_at: '2026-01-01T00:00:00Z',
        allow_proactive_msg: true,
        recv_msg_setting: 'all',
        member_role: 'member',
      });
    const groupInfo = /^\/v2\/groups\/([^/]+)\/info$/u.exec(url.pathname);
    if (request.method === 'GET' && groupInfo) {
      const groupId = decodeURIComponent(groupInfo[1] ?? '');
      return Response.json({
        group_openid: groupId,
        group_name: 'Offline group',
        group_member_num: 1,
      });
    }
    const restrictChat = /^\/v2\/groups\/([^/]+)\/restrict_chat_setting$/u.exec(url.pathname);
    if (restrictChat && (request.method === 'GET' || request.method === 'POST')) {
      const groupId = decodeURIComponent(restrictChat[1] ?? '');
      const appId = request.headers.get('X-Union-Appid') ?? '';
      const scopeKey = `${appId}\0${groupId}`;
      if (request.method === 'GET') {
        const bucket = groupMutes.get(scopeKey);
        const now = Date.now();
        const active: QQMemberMuteState[] = [];
        if (bucket) {
          for (const [memberId, entry] of bucket) {
            if (Date.parse(entry.mute_expire_at) <= now) bucket.delete(memberId);
            else active.push(entry);
          }
          if (!bucket.size) groupMutes.delete(scopeKey);
        }
        return Response.json({
          global_rule: { mode: 'none', schedule_rules: [], recurring_rules: [] },
          members: active,
        });
      }
      const rawList = isRecord(body) && Array.isArray(body.members) ? body.members : [];
      const recorded: QQSetMemberMuteItem[] = rawList.filter(isRecord).map((item) =>
        Object.freeze({
          op: item.op as QQSetMemberMuteItem['op'],
          member_openid: typeof item.member_openid === 'string' ? item.member_openid : '',
          ...(typeof item.mute_expire_at === 'string'
            ? { mute_expire_at: item.mute_expire_at }
            : {}),
        }),
      );
      const frozen = Object.freeze(recorded);
      mutes.push({ groupId, members: frozen });
      botMutes.push({ appId, groupId, members: frozen });
      let bucket = groupMutes.get(scopeKey);
      if (!bucket) {
        bucket = new Map();
        groupMutes.set(scopeKey, bucket);
      }
      for (const item of frozen) {
        if (item.op === 'del') bucket.delete(item.member_openid);
        else if ((item.op === 'add' || item.op === 'update') && item.mute_expire_at) {
          bucket.set(item.member_openid, {
            member_openid: item.member_openid,
            mute_expire_at: item.mute_expire_at,
          });
        }
      }
      if (!bucket.size) groupMutes.delete(scopeKey);
      return Response.json({});
    }
    throw new Error(`Unexpected offline request: ${request.method} ${url.pathname}`);
  };

  return { messages, botMessages, mutes, botMutes, acknowledgments, errors, fetcher };
}
