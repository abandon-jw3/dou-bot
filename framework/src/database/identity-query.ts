import type {
  IdentityScope,
  PostgresIdentityScope,
  PostgresIdentitySources,
} from '../contracts.js';
import { FrameworkError } from '../core/errors.js';
import { addressId } from '../core/group-routes.js';
import { assertIdentityList, identityDomain, validateDomain } from '../core/identity-domain.js';
import { assertPostgresSchema } from './identity-schema.js';

export function identityAccounts(scope: IdentityScope): ReadonlyMap<string, string> {
  assertIdentityList(scope?.appIds);
  validateDomain(scope.domain);
  const domains = new Map<string, string>();
  for (const app of scope.appIds) {
    addressId(app);
    domains.set(app, identityDomain(app, scope.domain));
  }
  return domains;
}

// Only internal column definitions reach this function. Values always travel as one JSON parameter.
export function identityRecords(
  sqlite: boolean,
  parameter: number,
  columns: Record<string, 'text' | 'bigint' | 'boolean'>,
) {
  const bind = '$' + parameter;
  if (sqlite) {
    const fields = Object.keys(columns).map((k) => `json_extract(value,'$.${k}') AS ${k}`);
    return `SELECT ${fields.join(',')} FROM json_each(${bind})`;
  }
  const fields = Object.entries(columns).map(([k, type]) => k + ' ' + type);
  return `SELECT * FROM jsonb_to_recordset(${bind}::jsonb) AS input(${fields.join(',')})`;
}

export function identitySources(
  prefix: string,
  domains: ReadonlyMap<string, string>,
  parameter = 1,
): PostgresIdentitySources {
  const scope = identityRecords(prefix === 'dou_bot_', parameter, {
    app_id: 'text',
    identity_domain: 'text',
  });
  const accounts = `SELECT b.app_id,b.identity_domain FROM ${prefix}bots b
    JOIN (${scope}) s USING(app_id,identity_domain)`;
  const validGroup = "nullif(trim(g.union_group_openid),'') IS NOT NULL";
  return Object.freeze({
    parameter: JSON.stringify(
      Array.from(domains, ([app_id, identity_domain]) => ({ app_id, identity_domain })),
    ),
    accounts,
    userAddresses: `SELECT a.app_id,a.scene,a.openid,u.id AS identity_id,u.union_openid,u.username
      FROM (${accounts}) b JOIN ${prefix}user_addresses a ON a.app_id=b.app_id
      JOIN ${prefix}users u ON u.id=a.identity_id AND u.identity_domain=b.identity_domain
      WHERE nullif(trim(u.union_openid),'') IS NOT NULL`,
    // Preserve an actual unbound address, but never treat a broken or cross-domain link as unbound.
    groupAddresses: `SELECT a.app_id,a.group_id,g.id AS identity_id,g.union_group_openid,
        a.active,a.state_changed_at,a.route_learned,a.identity_id IS NULL AS unbound
      FROM (${accounts}) b JOIN ${prefix}group_addresses a ON a.app_id=b.app_id
      LEFT JOIN ${prefix}groups g ON g.id=a.identity_id AND g.identity_domain=b.identity_domain AND ${validGroup}`,
    // A historical owner can remain valid after the last address was detached.
    groupIdentities: `SELECT g.identity_domain,g.id AS identity_id,g.union_group_openid
      FROM ${prefix}groups g WHERE ${validGroup}
      AND g.identity_domain IN (SELECT identity_domain FROM (${accounts}) authorized)`,
  });
}

/** Compose scoped read-only PostgreSQL relations. Bind the returned parameter at $1 or the given index. */
export function postgresIdentitySources(
  scope: PostgresIdentityScope,
  parameter = 1,
): PostgresIdentitySources {
  assertPostgresSchema(scope.schema);
  if (!Number.isInteger(parameter) || parameter < 1 || parameter > 65535)
    throw new FrameworkError('HANDLER_CONTRACT', 'Invalid SQL parameter index');
  return identitySources('"' + scope.schema + '".', identityAccounts(scope), parameter);
}
