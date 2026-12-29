import type {
  Database,
  GroupMember,
  GroupRouteVerification,
  SqliteDatabase,
} from '../contracts.js';
import { FrameworkError } from '../core/errors.js';
import { SCHEMA_VERSION, memberColumns } from './identity-schema.js';

export interface Persistence {
  readonly database?: Database;
  readonly sqlite?: SqliteDatabase;
  snapshot(): { readonly total: number; readonly idle: number; readonly waiting: number };
  open(identity?: boolean): Promise<void>;
  registerBots(appIds: readonly string[]): Promise<void>;
  observe(appId: string, groupId: string): Promise<void>;
  learn(appId: string, groupId: string, expected?: GroupRouteVerification): Promise<boolean>;
  candidates(groupId: string): Promise<readonly string[]>;
  lookup(groupId: string): Promise<{ explicit?: string; candidates: readonly string[] }>;
  bind(appId: string, groupId: string): Promise<void>;
  unbind(groupId: string): Promise<void>;
  upsertGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    username: string | undefined,
    lastActiveAt: number,
  ): Promise<void>;
  removeGroupMember(appId: string, groupId: string, userId: string): Promise<void>;
  getGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    minLastActiveAt: number,
  ): Promise<GroupMember | undefined>;
  listGroupMembers(
    appId: string,
    groupId: string,
    minLastActiveAt: number,
    limit?: number,
    offset?: number,
  ): Promise<readonly GroupMember[]>;
  countGroupMembers(appId: string, groupId: string, minLastActiveAt: number): Promise<number>;
  pruneGroupMembers(beforeLastActiveAt: number): Promise<number>;
  close(deadline: number): Promise<void>;
}

export interface GroupMemberRow {
  member_nickname?: string | null;
  nickname_updated_at?: number | string | null;
  app_id: string;
  group_id: string;
  user_id: string;
  username: string | null;
  last_active_at: string | number;
}

export function toGroupMember(row: GroupMemberRow): GroupMember {
  return Object.freeze({
    appId: row.app_id,
    groupId: row.group_id,
    userId: row.user_id,
    ...(row.username === null ? {} : { username: row.username }),
    ...(row.member_nickname == null ? {} : { memberNickname: row.member_nickname }),
    ...(row.nickname_updated_at == null
      ? {}
      : { nicknameUpdatedAt: Number(row.nickname_updated_at) }),
    lastActiveAt: Number(row.last_active_at),
  });
}

export function assertMigrationVersion(version: number | undefined): void {
  if (version !== undefined && version !== 1 && version !== 2 && version !== SCHEMA_VERSION)
    throw new FrameworkError('DATABASE_SCHEMA', 'Unsupported framework migration version');
}

export function checkSchemaVersion(version: number | undefined, identity: boolean): boolean {
  if (version === undefined || (version !== SCHEMA_VERSION && (identity || version !== 2)))
    throw new FrameworkError(
      'DATABASE_SCHEMA',
      'Unsupported framework schema version; run migrateDatabase explicitly',
    );
  return version === SCHEMA_VERSION;
}

export function shapeRouteLookup(
  rows: readonly { app_id: string; preferred: boolean | number }[],
): { explicit?: string; candidates: readonly string[] } {
  const explicit = rows.find((row) => Boolean(row.preferred))?.app_id;
  return {
    candidates: rows.map((row) => row.app_id),
    ...(explicit === undefined ? {} : { explicit }),
  };
}

export function persistenceSql(prefix: string, v3: boolean, identity: boolean) {
  const sqlite = prefix === 'dou_bot_';
  const q = (index: number): string => (sqlite ? '?' : `$${index}`);
  const filter = v3 ? ' AND route_learned' + (identity ? ' AND active' : '') : '';
  const conflict = v3 ? '(app_id,group_id) DO UPDATE SET route_learned=true' : 'DO NOTHING';
  // Explicit learning must not create or reactivate an address managed by identity storage.
  const activeRoute = identity
    ? `UPDATE ${prefix}group_addresses SET route_learned=true WHERE app_id=${q(1)} AND group_id=${q(2)} AND active`
    : undefined;
  const removed = v3 ? 'AND removed_at IS NULL ' : '';
  const fields = memberColumns(prefix, identity);
  const greatest = sqlite ? 'MAX' : 'GREATEST';
  const countExpr = sqlite ? 'COUNT(*)' : 'count(*)::integer';
  const rowId = sqlite ? 'rowid' : 'ctid';
  return {
    observeRoute: `INSERT INTO ${prefix}group_addresses (app_id, group_id) VALUES (${q(1)}, ${q(2)}) ON CONFLICT ${conflict}`,
    learnRoute: activeRoute,
    learnVerifiedRoute:
      activeRoute && `${activeRoute} AND identity_id=${q(3)} AND state_changed_at=${q(4)}`,
    candidates: `SELECT app_id FROM ${prefix}group_addresses WHERE group_id = ${q(1)}${filter} ORDER BY app_id`,
    lookup: `SELECT a.app_id, (b.app_id IS NOT NULL) AS preferred
       FROM ${prefix}group_addresses a
       LEFT JOIN ${prefix}group_bindings b
         ON b.group_id = a.group_id AND b.app_id = a.app_id
       WHERE a.group_id = ${q(1)}${filter}
       ORDER BY a.app_id`,
    upsertBinding: `INSERT INTO ${prefix}group_bindings (group_id, app_id) VALUES (${q(1)}, ${q(2)})
       ON CONFLICT (group_id) DO UPDATE SET app_id = excluded.app_id`,
    unbind: `DELETE FROM ${prefix}group_bindings WHERE group_id = ${q(1)}`,
    upsertMember: `INSERT INTO ${prefix}group_members (app_id, group_id, user_id, username, last_active_at)
       VALUES (${q(1)}, ${q(2)}, ${q(3)}, ${q(4)}, ${q(5)})
       ON CONFLICT (app_id, group_id, user_id) DO UPDATE SET
        ${v3 ? 'removed_at=NULL, ' : ''}username = COALESCE(excluded.username, ${prefix}group_members.username),
         last_active_at = ${greatest}(${prefix}group_members.last_active_at, excluded.last_active_at)`,
    removeMember: `DELETE FROM ${prefix}group_members WHERE app_id = ${q(1)} AND group_id = ${q(2)} AND user_id = ${q(3)}`,
    getMember: `SELECT ${fields}
       FROM ${prefix}group_members
       WHERE app_id = ${q(1)} AND group_id = ${q(2)} AND user_id = ${q(3)} ${removed}AND last_active_at >= ${q(4)}`,
    listMembersBase: `SELECT ${fields}
       FROM ${prefix}group_members
       WHERE app_id = ${q(1)} AND group_id = ${q(2)} ${removed}AND last_active_at >= ${q(3)}
       ORDER BY last_active_at DESC, user_id ASC`,
    countMembers: `SELECT ${countExpr} AS count
       FROM ${prefix}group_members
       WHERE app_id = ${q(1)} AND group_id = ${q(2)} ${removed}AND last_active_at >= ${q(3)}`,
    pruneMembers: `DELETE FROM ${prefix}group_members
       WHERE ${rowId} IN (
         SELECT ${rowId} FROM ${prefix}group_members WHERE last_active_at < ${q(1)} LIMIT 5000
       )`,
  };
}
export type PersistenceSql = ReturnType<typeof persistenceSql>;
