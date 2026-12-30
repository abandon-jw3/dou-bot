import type { ClientBase } from 'pg';
import type {
  IdentityImportEntry,
  IdentityImportResult,
  PostgresIdentityOptions,
} from '../contracts.js';
import { FrameworkError, GroupIdentityError } from '../core/errors.js';
import { addressId } from '../core/group-routes.js';
import { identityDomain } from '../core/identity-domain.js';
import { assertChangeTime, isQQUnionOpenId } from '../qq/group-identity.js';
import { assertIdentityTransaction } from './group-lifecycle.js';
import { assertPostgresSchema } from './identity-schema.js';

/** Offline, approved evidence only. On an existing transaction, fill missing addresses or throw. */
export async function importPostgresIdentities(
  client: ClientBase,
  options: PostgresIdentityOptions & { readonly allowInactiveGroups?: boolean },
  records: readonly IdentityImportEntry[],
): Promise<IdentityImportResult> {
  assertIdentityTransaction(client);
  assertPostgresSchema(options.schema);
  const p = '"' + options.schema + '".';
  const accounts = new Map<string, string>();
  const rows = records.map((r) => {
    addressId(r.appId);
    addressId(r.openid);
    assertChangeTime(r.firstSeenAt);
    assertChangeTime(r.lastSeenAt);
    if (
      !isQQUnionOpenId(r.openid, r.unionOpenId) ||
      !(
        (r.kind === 'group' && r.scene === 'group') ||
        (r.kind === 'user' && (r.scene === 'group' || r.scene === 'private'))
      ) ||
      r.lastSeenAt < r.firstSeenAt
    )
      throw new FrameworkError('HANDLER_CONTRACT', 'Invalid historical identity evidence');
    const domain = identityDomain(r.appId, options.domain);
    accounts.set(r.appId, domain);
    return {
      app: r.appId,
      kind: r.kind,
      domain,
      scene: r.scene,
      addr: r.openid,
      uid: r.unionOpenId,
      first_ms: r.firstSeenAt,
      last_ms: r.lastSeenAt,
    };
  });
  const result = { claimedBots: 0, users: 0, groups: 0, userAddresses: 0, groupAddresses: 0 };
  for (const app of [...accounts.keys()].sort()) {
    const domain = accounts.get(app)!;
    const saved = await client.query(
      `UPDATE ${p}bots SET identity_domain=$2 WHERE app_id=$1 AND identity_domain IS NULL`,
      [app, domain],
    );
    if (saved.rowCount) result.claimedBots++;
    else if (
      !(
        await client.query(
          `SELECT 1 FROM ${p}bots WHERE app_id=$1 AND identity_domain=$2 FOR SHARE`,
          [app, domain],
        )
      ).rowCount
    )
      throw new GroupIdentityError('mismatch');
  }
  const source = `WITH evidence AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS e(
      app text, domain text, scene text, addr text, uid text, first_ms bigint, last_ms bigint
    )
  )`;
  for (const kind of ['user', 'group'] as const) {
    const batch = rows.filter((r) => r.kind === kind);
    if (!batch.length) continue;
    const values = [JSON.stringify(batch)];
    const table = kind === 'user' ? 'users' : 'groups';
    const union = kind === 'user' ? 'union_openid' : 'union_group_openid';
    const created = await client.query(
      `${source}
      INSERT INTO ${p}${table}(identity_domain,${union},created_at)
      SELECT domain,uid,min(first_ms) FROM evidence e
      WHERE NOT EXISTS(SELECT 1 FROM ${p}${table} t WHERE t.identity_domain=e.domain AND t.${union}=e.uid)
      GROUP BY domain,uid ORDER BY domain,uid ON CONFLICT DO NOTHING`,
      values,
    );
    result[table] = created.rowCount ?? 0;
    const statement =
      kind === 'user'
        ? `INSERT INTO ${p}user_addresses(app_id,scene,openid,identity_id,last_seen_at)
         SELECT e.app,e.scene,e.addr,u.id,e.last_ms FROM evidence e
         JOIN ${p}users u ON u.identity_domain=e.domain AND u.union_openid=e.uid
         ORDER BY e.app,e.scene,e.addr ON CONFLICT DO NOTHING`
        : `UPDATE ${p}group_addresses a SET identity_id=g.id
         FROM evidence e JOIN ${p}groups g ON g.identity_domain=e.domain AND g.union_group_openid=e.uid
         WHERE a.app_id=e.app AND a.group_id=e.addr AND a.identity_id IS NULL
         AND ((a.active AND (a.state_changed_at IS NULL OR a.state_changed_at<=e.last_ms))
              ${options.allowInactiveGroups === true ? 'OR NOT a.active' : ''})`;
    const saved = await client.query(source + statement, values);
    if (saved.rowCount !== batch.length) throw new GroupIdentityError('stale');
    result[kind === 'user' ? 'userAddresses' : 'groupAddresses'] = batch.length;
  }
  return result;
}
