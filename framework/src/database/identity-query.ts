import { escapeLiteral } from 'pg';
import type {
  PostgresIdentityAuditSources,
  PostgresIdentityDomainSources,
  PostgresIdentityOptions,
  IdentityScope,
  PostgresIdentityScope,
  PostgresIdentitySources,
} from '../contracts.js';
import { keys } from '../core/config-validation.js';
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

const validGroup = "nullif(trim(g.union_group_openid),'') IS NOT NULL";
function addresses(prefix: string, accounts: string, audit = false) {
  return {
    userAddresses: `SELECT a.app_id,a.scene,a.openid,u.id AS identity_id,u.union_openid,u.username
      FROM (${accounts}) b JOIN ${prefix}user_addresses a ON a.app_id=b.app_id
      ${audit ? 'LEFT JOIN' : 'JOIN'} ${prefix}users u ON u.id=a.identity_id AND u.identity_domain=b.identity_domain
        AND nullif(trim(u.union_openid),'') IS NOT NULL`,
    // Preserve an actual unbound address, but never treat a broken or cross-domain link as unbound.
    groupAddresses: `SELECT a.app_id,a.group_id,g.id AS identity_id,g.union_group_openid,
        a.active,a.state_changed_at,a.route_learned,a.identity_id IS NULL AS unbound
      FROM (${accounts}) b JOIN ${prefix}group_addresses a ON a.app_id=b.app_id
      LEFT JOIN ${prefix}groups g ON g.id=a.identity_id AND g.identity_domain=b.identity_domain AND ${validGroup}`,
  };
}

function relations(prefix: string, accounts: string, authorized: string) {
  return {
    accounts,
    ...addresses(prefix, accounts),
    // A historical owner can remain valid after the last address was detached.
    groupIdentities: `SELECT g.identity_domain,g.id AS identity_id,g.union_group_openid
      FROM ${prefix}groups g WHERE ${validGroup} AND ${authorized}`,
  };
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
  return Object.freeze({
    parameter: JSON.stringify(
      Array.from(domains, ([app_id, identity_domain]) => ({ app_id, identity_domain })),
    ),
    ...relations(
      prefix,
      accounts,
      `g.identity_domain IN (SELECT identity_domain FROM (${accounts}) authorized)`,
    ),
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

function namedDomain(options: Required<PostgresIdentityOptions>) {
  // A misspelled account or scene filter must never silently turn into a domain-wide read.
  keys(options, ['schema', 'domain'], 'identity domain options', 'HANDLER_CONTRACT');
  const prototype: unknown = Object.getPrototypeOf(options);
  if (prototype !== Object.prototype && prototype !== null)
    throw new FrameworkError('HANDLER_CONTRACT', 'Expected plain identity domain options');
  assertPostgresSchema(options.schema);
  if (options.domain === undefined)
    throw new FrameworkError('CONFIG', 'An explicit shared identity domain is required');
  // Only fixed server configuration is inlined. Addresses and user input remain caller parameters.
  return {
    prefix: '"' + options.schema + '".',
    domain: escapeLiteral(identityDomain('', options.domain)),
  };
}

/** Compose reads for all registrations of a named domain. Limit live access to the original account. */
export function postgresIdentityDomainSources(
  options: Required<PostgresIdentityOptions>,
): PostgresIdentityDomainSources {
  const { prefix, domain } = namedDomain(options);
  const accounts = `SELECT app_id,identity_domain FROM ${prefix}bots WHERE identity_domain=${domain}`;
  return Object.freeze({
    ...relations(prefix, accounts, `g.identity_domain=${domain}`),
    memberActivity: `SELECT m.app_id,m.group_id,m.user_id,m.last_active_at,m.removed_at
      FROM ${prefix}group_members m JOIN (${accounts}) b ON b.app_id=m.app_id`,
    // Keep exactly one lockable relation. FOR UPDATE OF the caller's alias locks only addresses.
    groupStates: `SELECT a.app_id,a.group_id,a.identity_id,a.active,a.state_changed_at,a.route_learned
      FROM ${prefix}group_addresses a WHERE EXISTS (SELECT FROM (${accounts}) b WHERE b.app_id=a.app_id)
      AND (a.identity_id IS NULL OR EXISTS (SELECT FROM ${prefix}groups g
        WHERE g.id=a.identity_id AND g.identity_domain=${domain} AND ${validGroup}))`,
  });
}

/** Diagnose missing and inconsistent mappings without revealing owners from another domain. */
export function postgresIdentityAuditSources(
  options: Required<PostgresIdentityOptions>,
): PostgresIdentityAuditSources {
  const { prefix, domain } = namedDomain(options);
  const eligible = `SELECT app_id,${domain}::text AS identity_domain FROM ${prefix}bots
    WHERE identity_domain=${domain} OR identity_domain IS NULL`;
  return Object.freeze({
    registrations: `SELECT app_id,identity_domain=${domain} AS included FROM ${prefix}bots`,
    groupStates: `SELECT a.app_id,a.group_id,a.active,a.state_changed_at,a.identity_id IS NULL AS unbound
      FROM ${prefix}group_addresses a WHERE EXISTS (SELECT FROM (${eligible}) b WHERE b.app_id=a.app_id)`,
    ...addresses(prefix, eligible, true),
  });
}
