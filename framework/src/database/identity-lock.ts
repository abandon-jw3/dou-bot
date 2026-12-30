import type { DatabaseSync } from 'node:sqlite';
import type { ClientBase } from 'pg';
import type { IdentityChecks, IdentityScope, PostgresIdentityScope } from '../contracts.js';
import { FrameworkError, IdentityChangedError } from '../core/errors.js';
import { addressId } from '../core/group-routes.js';
import { assertIdentityList, assertUserAddress } from '../core/identity-domain.js';
import { isRecord } from '../core/utils.js';
import { assertIdentityTransaction } from './group-lifecycle.js';
import { identityAccounts, identityRecords } from './identity-query.js';
import { assertPostgresSchema } from './identity-schema.js';

interface Statement {
  sql: string;
  input: string;
  count: number;
}
function invalid(): never {
  throw new FrameworkError('HANDLER_CONTRACT', 'Invalid identity expectations');
}

// Reject inconsistent expectations for the same address instead of locking whichever one is first.
function plan(p: string, scope: IdentityScope, checks: IdentityChecks): Statement[] {
  const sqlite = p === 'dou_bot_';
  const accounts = identityAccounts(scope);
  const seen = new Map<string, string>();
  const users: string[] = [];
  const groups: string[] = [];
  const missing: string[] = [];
  function owner(appId: string, id: number, uid: string) {
    addressId(appId);
    addressId(uid);
    if (!Number.isSafeInteger(id) || id < 1) invalid();
    const domain = accounts.get(appId);
    if (!domain) throw new IdentityChangedError();
    return { app_id: appId, domain, owner: id, uid };
  }
  function put(key: string[], row: object, dest: string[]) {
    const k = key.join('\0');
    const json = JSON.stringify(row);
    const last = seen.get(k);
    if (last !== undefined && last !== json) throw new IdentityChangedError();
    if (last === undefined) {
      seen.set(k, json);
      dest.push(json);
    }
  }
  if (!checks || (checks.users === undefined && checks.groups === undefined)) invalid();
  if (checks.users !== undefined) assertIdentityList(checks.users);
  if (checks.groups !== undefined) assertIdentityList(checks.groups);
  for (const u of checks.users ?? []) {
    assertUserAddress(u);
    put(
      ['user', u.appId, u.scene, u.openid],
      {
        ...owner(u.appId, u.identityId, u.unionOpenId),
        scene: u.scene,
        openid: u.openid,
      },
      users,
    );
  }
  for (const g of checks.groups ?? []) {
    addressId(g?.groupId);
    const key = ['group', g.appId, g.groupId];
    const base = { ...owner(g.appId, g.identityId, g.unionOpenId), group_id: g.groupId };
    if (g.binding === 'missing') {
      put(key, base, missing);
      continue;
    }
    if (
      (g.binding !== undefined && g.binding !== 'linked' && g.binding !== 'unbound') ||
      typeof g.active !== 'boolean' ||
      (g.changedAt !== null && (!Number.isSafeInteger(g.changedAt) || g.changedAt < 0)) ||
      (g.routeLearned !== undefined && typeof g.routeLearned !== 'boolean')
    )
      invalid();
    put(
      key,
      {
        ...base,
        unbound: g.binding === 'unbound',
        active: g.active,
        changed: g.changedAt,
        route: g.routeLearned ?? null,
      },
      groups,
    );
  }

  const statements: Statement[] = [];
  const common = { app_id: 'text', domain: 'text', owner: 'bigint', uid: 'text' } as const;
  const group = { ...common, group_id: 'text' } as const;
  function expect(
    rows: string[],
    fields: Record<string, 'text' | 'bigint' | 'boolean'>,
    match: string,
    lock = '',
  ) {
    if (!rows.length) return;
    const input = identityRecords(sqlite, 1, fields);
    statements.push({
      sql: `SELECT count(*) AS matched FROM (SELECT 1 FROM (${input}) x ${match} ${sqlite ? '' : lock}) checked`,
      input: '[' + rows.join(',') + ']',
      count: rows.length,
    });
  }
  const bot = `JOIN ${p}bots b ON b.app_id=x.app_id AND b.identity_domain=x.domain`;
  const groupOwner = `${bot} JOIN ${p}groups i ON i.id=x.owner AND i.identity_domain=x.domain AND i.union_group_openid=x.uid`;
  const groupKey = 'a.app_id=x.app_id AND a.group_id=x.group_id';
  // There is no row lock for an absent address. In PostgreSQL, only for those accounts,
  // block FK inserts with a parent lock and then re-read absence on a fresh snapshot.
  if (missing.length) {
    if (!sqlite)
      expect(
        missing,
        group,
        `${groupOwner} ORDER BY b.app_id,i.id`,
        'FOR UPDATE OF b SKIP LOCKED FOR SHARE OF i SKIP LOCKED',
      );
    expect(
      missing,
      group,
      `${sqlite ? groupOwner : ''}
      WHERE NOT EXISTS(SELECT 1 FROM ${p}group_addresses a WHERE ${groupKey})`,
    );
  }
  const share = 'FOR SHARE OF b,i,a SKIP LOCKED';
  expect(
    groups,
    { ...group, active: 'boolean', changed: 'bigint', route: 'boolean', unbound: 'boolean' },
    `${groupOwner} JOIN ${p}group_addresses a ON ${groupKey}
    WHERE ((x.unbound AND a.identity_id IS NULL) OR (NOT x.unbound AND a.identity_id=x.owner))
      AND a.active=x.active AND a.state_changed_at IS NOT DISTINCT FROM x.changed
      AND (x.route IS NULL OR a.route_learned=x.route)
    ORDER BY a.app_id,a.group_id`,
    share,
  );
  expect(
    users,
    { ...common, scene: 'text', openid: 'text' },
    `${bot} JOIN ${p}users i ON i.id=x.owner AND i.identity_domain=x.domain AND i.union_openid=x.uid
     JOIN ${p}user_addresses a ON a.app_id=x.app_id AND a.scene=x.scene AND a.openid=x.openid
       AND a.identity_id=x.owner
     ORDER BY a.app_id,a.scene,a.openid`,
    share,
  );
  return statements;
}

/** Lock every expected mapping until commit. Missing addresses require READ COMMITTED. Roll back on error. */
export async function lockPostgresIdentities(
  client: ClientBase,
  scope: PostgresIdentityScope,
  checks: IdentityChecks,
): Promise<void> {
  assertIdentityTransaction(client);
  assertPostgresSchema(scope.schema);
  const statements = plan('"' + scope.schema + '".', scope, checks);
  if (checks.groups?.some((group) => group.binding === 'missing')) {
    // The caller must select a fresh-snapshot isolation level before its first query.
    const { rows } = await client.query<{ transaction_isolation: string }>(
      'SHOW transaction_isolation',
    );
    const level = rows[0]?.transaction_isolation;
    if (level !== 'read committed' && level !== 'read uncommitted')
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'Missing group address checks require READ COMMITTED',
      );
  }
  try {
    for (const { sql, input, count } of statements) {
      const result = await client.query<{ matched: string }>(sql, [input]);
      if (Number(result.rows[0]?.matched) !== count) throw new IdentityChangedError();
    }
  } catch (error) {
    // Serialization failure, deadlock or lock unavailable. Do not retry the caller's writes.
    if (
      isRecord(error) &&
      (error.code === '40001' || error.code === '40P01' || error.code === '55P03')
    )
      throw new IdentityChangedError();
    throw error;
  }
}

/** Stop concurrent identity and member changes while an offline transaction validates its inputs. */
export async function lockPostgresIdentitySnapshot(
  client: ClientBase,
  schema: string,
  mode: 'read' | 'write' = 'read',
): Promise<void> {
  assertIdentityTransaction(client);
  assertPostgresSchema(schema);
  if (mode !== 'read' && mode !== 'write')
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid identity snapshot lock mode');
  const prefix = '"' + schema + '".';
  const tables = ['bots', 'groups', 'group_addresses', 'users', 'user_addresses', 'group_members'];
  const names = tables.map((table) => prefix + table);
  const lock = mode === 'write' ? 'SHARE ROW EXCLUSIVE' : 'SHARE';
  await client.query(`LOCK TABLE ${names.join(',')} IN ${lock} MODE`);
}

/** Verify fresh evidence synchronously inside SqliteDatabase.transaction (BEGIN IMMEDIATE). */
export function verifySqliteIdentities(
  db: DatabaseSync,
  scope: IdentityScope,
  checks: IdentityChecks,
): void {
  if (!db.isTransaction)
    throw new FrameworkError('HANDLER_CONTRACT', 'Identity checks require a SQLite transaction');
  for (const { sql, input, count } of plan('dou_bot_', scope, checks)) {
    if (db.prepare(sql).get({ $1: input })?.matched !== count) throw new IdentityChangedError();
  }
}
