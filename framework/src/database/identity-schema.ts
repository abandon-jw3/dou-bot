import type { FrameworkSchemaSnapshot } from '../contracts.js';
import { FrameworkError } from '../core/errors.js';

const frameworkLayout = [
  {
    bots: ['app_id'],
    group_addresses: ['app_id', 'group_id'],
    group_bindings: ['app_id', 'group_id'],
  },
  {
    group_members: ['app_id', 'group_id', 'user_id', 'username', 'last_active_at'],
  },
  {
    bots: ['identity_domain'],
    users: [
      'id',
      'identity_domain',
      'union_openid',
      'username',
      'username_updated_at',
      'created_at',
    ],
    user_addresses: ['app_id', 'scene', 'openid', 'identity_id', 'last_seen_at'],
    groups: ['id', 'identity_domain', 'union_group_openid', 'created_at'],
    group_addresses: ['identity_id', 'active', 'route_learned', 'state_changed_at', 'last_seen_at'],
    group_members: ['member_nickname', 'nickname_updated_at', 'removed_at'],
  },
] as const;
export const SCHEMA_VERSION = frameworkLayout.length;

function columnsFor(version: number) {
  const tables = new Map<string, string[]>();
  for (const layout of frameworkLayout.slice(0, version)) {
    for (const [name, cols] of Object.entries<readonly string[]>(layout)) {
      tables.set(name, [...(tables.get(name) ?? []), ...cols]);
    }
  }
  return tables;
}
const all = columnsFor(SCHEMA_VERSION);

/** Inspect catalog metadata without touching application rows or running migrations. */
export function inspectFrameworkSchema({
  schema,
  version,
  tables,
  columns,
}: FrameworkSchemaSnapshot): 'empty' | 'pending' | 'ready' | 'blocked' {
  if (
    !Number.isInteger(version) ||
    version < 0 ||
    version > SCHEMA_VERSION ||
    tables.includes(schema + '.schema_version') !== version > 0
  )
    return 'blocked';
  const expected = columnsFor(version);
  const found = new Set(columns);
  for (const [table, fields] of all) {
    const required = expected.get(table);
    if (tables.includes(schema + '.' + table) !== !!required) return 'blocked';
    if (
      fields.some(
        (field) => found.has(table + '.' + field) !== (required?.includes(field) ?? false),
      )
    )
      return 'blocked';
  }
  return version === 0 ? 'empty' : version === SCHEMA_VERSION ? 'ready' : 'pending';
}

/** The prefix is either a validated, quoted PostgreSQL schema or SQLite's fixed table prefix. */
export function baseSchema(p: string): string {
  const sqlite = p === 'dou_bot_';
  const index = sqlite ? 'idx_dou_bot_' : 'idx_';
  const timestamp = sqlite
    ? "TEXT NOT NULL DEFAULT (datetime('now'))"
    : 'timestamptz NOT NULL DEFAULT now()';
  return `
  CREATE TABLE IF NOT EXISTS ${p}bots (
    app_id text PRIMARY KEY,
    created_at ${timestamp}
  );
  CREATE TABLE IF NOT EXISTS ${p}group_addresses (
    app_id text NOT NULL REFERENCES ${p}bots(app_id),
    group_id text NOT NULL,
    created_at ${timestamp},
    PRIMARY KEY (app_id, group_id)
  );
  CREATE INDEX IF NOT EXISTS ${index}group_addresses_group ON ${p}group_addresses (group_id);
  CREATE TABLE IF NOT EXISTS ${p}group_bindings (
    group_id text PRIMARY KEY,
    app_id text NOT NULL,
    FOREIGN KEY (app_id, group_id) REFERENCES ${p}group_addresses(app_id, group_id)
  );
  `;
}

export function groupMembersSchema(p: string): string {
  const sqlite = p === 'dou_bot_';
  const index = sqlite ? 'idx_dou_bot_' : 'idx_';
  const timestamp = sqlite ? 'INTEGER' : 'bigint';
  return `
  CREATE TABLE IF NOT EXISTS ${p}group_members (
    app_id text NOT NULL REFERENCES ${p}bots(app_id),
    group_id text NOT NULL,
    user_id text NOT NULL,
    username text,
    last_active_at ${timestamp} NOT NULL,
    PRIMARY KEY (app_id, group_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS ${index}group_members_active
    ON ${p}group_members (app_id, group_id, last_active_at DESC, user_id ASC);
  CREATE INDEX IF NOT EXISTS ${index}group_members_prune
    ON ${p}group_members (last_active_at);
  `;
}

export function identitySchema(p: string): string {
  const sqlite = p === 'dou_bot_';
  const id = sqlite ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'bigserial PRIMARY KEY';
  const index = sqlite ? 'idx_dou_bot_' : 'idx_';
  return `
  ALTER TABLE ${p}bots ADD COLUMN identity_domain text;
  CREATE TABLE ${p}users (
    id ${id}, identity_domain text NOT NULL, union_openid text NOT NULL,
    username text, username_updated_at bigint, created_at bigint NOT NULL,
    UNIQUE(identity_domain, union_openid)
  );
  CREATE TABLE ${p}user_addresses (
    app_id text NOT NULL REFERENCES ${p}bots(app_id), scene text NOT NULL CHECK(scene IN ('group','private')),
    openid text NOT NULL, identity_id bigint NOT NULL REFERENCES ${p}users(id),
    last_seen_at bigint NOT NULL, PRIMARY KEY(app_id,scene,openid)
  );
  CREATE INDEX ${index}user_identity ON ${p}user_addresses(identity_id);
  CREATE TABLE ${p}groups (
    id ${id}, identity_domain text NOT NULL, union_group_openid text NOT NULL,
    created_at bigint NOT NULL, UNIQUE(identity_domain,union_group_openid)
  );
  ALTER TABLE ${p}group_addresses ADD COLUMN identity_id bigint REFERENCES ${p}groups(id);
  ALTER TABLE ${p}group_addresses ADD COLUMN active boolean NOT NULL DEFAULT true;
  ALTER TABLE ${p}group_addresses ADD COLUMN route_learned boolean NOT NULL DEFAULT true;
  ALTER TABLE ${p}group_addresses ADD COLUMN state_changed_at bigint;
  ALTER TABLE ${p}group_addresses ADD COLUMN last_seen_at bigint;
  CREATE INDEX ${index}group_identity ON ${p}group_addresses(identity_id,active);
  ALTER TABLE ${p}group_members ADD COLUMN member_nickname text;
  ALTER TABLE ${p}group_members ADD COLUMN nickname_updated_at bigint;
  ALTER TABLE ${p}group_members ADD COLUMN removed_at bigint;
  `;
}

export function validateSchema(p: string, v3: boolean): string {
  const selections: string[] = [];
  const from: string[] = [];
  for (const [table, fields] of columnsFor(v3 ? SCHEMA_VERSION : 2)) {
    const alias = 't' + from.length;
    from.push(p + table + ' ' + alias);
    selections.push(...fields.map((f) => alias + '.' + f));
  }
  return 'SELECT ' + selections.join(',') + ' FROM ' + from.join(',') + ' WHERE false';
}

// Keep historical names local. The primary key lookup uses this member's own account and address.
export function memberColumns(p: string, identity: boolean): string {
  if (!identity) return 'app_id, group_id, user_id, username, last_active_at';
  return `app_id, group_id, user_id,
  COALESCE((SELECT u.username FROM ${p}user_addresses a JOIN ${p}users u ON u.id=a.identity_id
    WHERE a.app_id=${p}group_members.app_id AND a.scene='group' AND a.openid=${p}group_members.user_id),
    username) AS username, last_active_at, member_nickname, nickname_updated_at`;
}

export function assertPostgresSchema(schema: string): void {
  if (typeof schema !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/u.test(schema))
    throw new FrameworkError('CONFIG', 'Invalid database.schema');
}

/** Read-only PostgreSQL projection. Filter app_id, group_id and last_active_at in the caller. */
export function postgresGroupMemberProfiles(schema: string): string {
  assertPostgresSchema(schema);
  const p = '"' + schema + '".';
  return `SELECT app_id,group_id,user_id,last_active_at,
   COALESCE(NULLIF(btrim(member_nickname),''), NULLIF(btrim(username),'')) AS display_name
   FROM (SELECT ${memberColumns(p, true)} FROM ${p}group_members WHERE removed_at IS NULL) AS profile`;
}
