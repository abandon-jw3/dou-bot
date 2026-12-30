import type { GroupBotState, QQGroupMemberRoleChangeEvent } from '../contracts.js';

type GroupMemberRole = 'owner' | 'admin' | 'member';

/** A display snapshot, never a substitute for checking a manager's current role. */
export interface GroupPermissionView {
  role: GroupMemberRole | null;
  receive: 'all' | 'only_mention' | 'mention_and_context' | null;
  proactive: boolean | null;
  removeMember: boolean | null;
  recallOthersMessage: boolean | null;
  atAllMembers: boolean | null;
  updatedAt: string | null;
  stale: boolean;
}

export const adminFields = ['remove_member', 'recall_others_message', 'at_all_members'] as const;
type Permission = (typeof adminFields)[number];
type Receive = GroupPermissionView['receive'];

export interface GroupPermissionPatch {
  role?: GroupMemberRole | null;
  receive?: Receive;
  remove_member?: boolean | null;
  recall_others_message?: boolean | null;
  at_all_members?: boolean | null;
}

// 一个增量只携带有变化的权限。分别记录 QQ 事件时间和本机接收时间，避免慢查询覆盖新事件。
interface Stamp {
  at: number;
  received: number;
}
export interface GroupPermissionState extends GroupPermissionPatch {
  stamps: Partial<Record<keyof GroupPermissionPatch, Stamp>>;
  checkedAt?: number;
  failedAt?: number;
  recheckAt?: number;
}

export function roleOf(value: unknown) {
  return value === 'member' || value === 'admin' || value === 'owner' ? value : null;
}

export function receiveOf(value: unknown): Receive {
  return value === 'all' || value === 'only_mention' || value === 'mention_and_context'
    ? value
    : null;
}

export function roleSnapshot(
  role: GroupMemberRole | null,
  permissions: QQGroupMemberRoleChangeEvent['admin_permissions'],
): GroupPermissionPatch {
  const patch: GroupPermissionPatch = { role };
  for (const field of adminFields) {
    const value = permissions?.find((item) => item?.permission === field)?.group_authorized;
    patch[field] = role === 'admin' && typeof value === 'boolean' ? value : null;
  }
  return patch;
}

function querySnapshot(state: GroupBotState): GroupPermissionPatch {
  const grants = state.adminPermissions?.map(({ permission, groupAuthorized }) => ({
    permission,
    group_authorized: groupAuthorized,
  }));
  return {
    ...roleSnapshot(roleOf(state.memberRole), grants),
    receive: receiveOf(state.recvMsgSetting),
  };
}

// 整秒事件与同秒核验无法可靠排序。先保留撤权，再由冲突后发起的查询决定是否恢复。
function isGrant(value: GroupPermissionPatch[keyof GroupPermissionPatch]) {
  return value === true || value === 'admin' || value === 'owner';
}

function applyGroupPermissionPatch(
  state: GroupPermissionState,
  patch: GroupPermissionPatch,
  received: number,
  eventAt?: number,
): GroupPermissionState {
  const update = { ...state, stamps: { ...state.stamps } };
  const snapshot = eventAt === undefined;
  if (snapshot) {
    if (received <= (state.recheckAt ?? -1)) return state;
    update.checkedAt = Math.max(state.checkedAt ?? 0, received);
    if (received > (state.failedAt ?? -1)) delete update.failedAt;
    delete update.recheckAt;
  }
  for (const key of Object.keys(patch) as (keyof GroupPermissionPatch)[]) {
    const last = state.stamps[key];
    const next = patch[key];
    if (last) {
      const lastSecond = Math.floor(last.at / 1000) * 1000;
      if (snapshot ? received < last.received : eventAt < lastSecond) continue;
      const tied = snapshot ? received === last.received : eventAt === lastSecond;
      if (tied && key !== 'receive' && isGrant(state[key]) !== isGrant(next)) {
        update.recheckAt = Math.max(update.recheckAt ?? 0, received, last.received);
        if (isGrant(next)) continue;
      } else if (tied && received < last.received) {
        continue;
      }
    }
    if (!snapshot && update.recheckAt !== undefined && isGrant(next)) continue;
    Object.assign(update, { [key]: next });
    update.stamps[key] = { at: eventAt ?? received, received };
  }
  return update;
}

export interface GroupPermissionChange {
  readonly patch: GroupPermissionPatch;
  /** Local receipt time and effective event time, in milliseconds. */
  readonly received: number;
  readonly eventAt: number;
  readonly lifecycle?: 'join' | 'leave';
}

export type GroupPermissionObservation =
  | GroupPermissionChange
  | { readonly snapshot: GroupBotState; readonly checkedAt: Date }
  | { readonly failedAt: number };

/** Apply to the latest state under the caller's write lock. Never mutates the stored value. */
export function mergeGroupPermissions(
  state: GroupPermissionState,
  observation: GroupPermissionObservation,
): GroupPermissionState {
  if ('failedAt' in observation) {
    return observation.failedAt >= Math.max(state.checkedAt ?? 0, state.failedAt ?? 0)
      ? { ...state, failedAt: observation.failedAt }
      : state;
  }
  if ('snapshot' in observation) {
    return applyGroupPermissionPatch(
      state,
      querySnapshot(observation.snapshot),
      observation.checkedAt.getTime(),
    );
  }
  const { patch, received, eventAt } = observation;
  const update = applyGroupPermissionPatch(state, patch, received, eventAt);
  // A membership change must not reuse the previous membership's freshness window.
  if (observation.lifecycle && update.stamps.role !== state.stamps.role) {
    delete update.checkedAt;
    delete update.failedAt;
  }
  return update;
}

export function needsGroupPermissionSnapshot(state: GroupPermissionState): boolean {
  return (
    state.recheckAt !== undefined ||
    !state.role ||
    !state.receive ||
    (state.role === 'admin' && adminFields.some((field) => state[field] == null))
  );
}

export function groupPermissionView(
  state: GroupPermissionState,
  proactive: boolean | null,
  proactiveAt: number,
  stale: boolean,
): GroupPermissionView {
  const updated = Math.max(proactiveAt, ...Object.values(state.stamps).map((s) => s.received));
  const grant = (field: Permission) => (state.role === 'admin' ? (state[field] ?? null) : null);
  return {
    role: state.role ?? null,
    receive: state.receive ?? null,
    proactive,
    removeMember: grant('remove_member'),
    recallOthersMessage: grant('recall_others_message'),
    atAllMembers: grant('at_all_members'),
    updatedAt: updated ? new Date(updated).toISOString() : null,
    stale: stale || state.failedAt !== undefined || state.recheckAt !== undefined,
  };
}
