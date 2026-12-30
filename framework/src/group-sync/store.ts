import type { Awaitable, GroupTarget } from '../contracts.js';
import {
  groupPermissionView,
  mergeGroupPermissions,
  type GroupPermissionObservation,
  type GroupPermissionState,
  type GroupPermissionView,
} from './permissions.js';

export type GroupSyncObservation =
  | GroupPermissionObservation
  | { readonly proactive: boolean; readonly received: number; readonly eventAt: number }
  | { readonly removedAt: number };

/** An application may replace the bounded in-process store with its own transactional adapter. */
export interface GroupSyncStore {
  read(target: GroupTarget): Awaitable<{ state: GroupPermissionState; view: GroupPermissionView }>;
  /** Merge under a write lock. For a patch return the committed state to avoid a second read. */
  write(
    target: GroupTarget,
    observation: GroupSyncObservation,
  ): Awaitable<GroupPermissionState | void>;
}

interface Entry {
  state: GroupPermissionState;
  proactive: boolean | null;
  checked: number;
  at: number;
  stopped: boolean;
}

const key = (target: GroupTarget) => `${target.appId}\0${target.groupId}`;

export class MemoryGroupSyncStore implements GroupSyncStore {
  private readonly entries = new Map<string, Entry>();

  private current(target: GroupTarget): Entry {
    return (
      this.entries.get(key(target)) ?? {
        state: { stamps: {} },
        proactive: null,
        checked: 0,
        at: 0,
        stopped: false,
      }
    );
  }

  read(target: GroupTarget) {
    const { state, proactive, checked, stopped } = this.current(target);
    return { state, view: groupPermissionView(state, proactive, checked, stopped) };
  }

  write(target: GroupTarget, observation: GroupSyncObservation) {
    const entry = this.current(target);
    if ('removedAt' in observation) {
      if (observation.removedAt <= entry.checked) return;
      entry.stopped = true;
      entry.proactive = false;
      entry.checked = observation.removedAt;
      entry.at = Math.floor(entry.checked / 1000) * 1000;
      entry.state = { stamps: {} };
    } else if ('proactive' in observation) {
      if (!entry.stopped && this.currentEvent(entry, observation)) {
        entry.proactive = observation.proactive;
      }
    } else {
      if ('snapshot' in observation) {
        const checked = observation.checkedAt.getTime();
        if (checked > entry.checked) {
          entry.proactive = observation.snapshot.allowProactiveMsg;
          entry.checked = checked;
          entry.at = Math.floor(checked / 1000) * 1000;
          entry.stopped = false;
        }
      } else if (
        'patch' in observation &&
        observation.lifecycle &&
        this.currentEvent(entry, observation)
      ) {
        entry.stopped = observation.lifecycle === 'leave';
        entry.proactive = entry.stopped ? false : null;
      }
      if (!entry.stopped || ('patch' in observation && observation.lifecycle === 'leave')) {
        entry.state = mergeGroupPermissions(entry.state, observation);
      }
    }
    const id = key(target);
    this.entries.delete(id);
    if (this.entries.size >= 10_000) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(id, entry);
    return entry.state;
  }

  private currentEvent(
    entry: Entry,
    { eventAt, received }: { eventAt: number; received: number },
  ): boolean {
    if (eventAt < entry.at || (eventAt === entry.at && received < entry.checked)) return false;
    entry.at = eventAt;
    entry.checked = received;
    return true;
  }
}
