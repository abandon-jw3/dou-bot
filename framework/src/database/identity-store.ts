import type { DatabaseSync } from 'node:sqlite';
import type { UserAddress } from '../contracts.js';
import { FrameworkError } from '../core/errors.js';
import { identityRecords, identitySources } from './identity-query.js';
import type { GroupMemberRow, Persistence } from './persistence.js';

export class IdentityConflict extends Error {}
export interface Observation {
  appId: string;
  domain: string;
  scene: UserAddress['scene'];
  at: number;
  groupId: string | undefined;
  groupUnion: string | undefined;
  active: boolean | undefined;
  userId: string | undefined;
  union: string | undefined;
  username: string | undefined;
  nickname: string | null | undefined;
  member: 'remove' | 'observe' | undefined;
  readUser?: boolean;
  readGroup?: boolean;
  usernameAt?: number;
  activityAt?: number;
}
export interface UserRecord {
  identity_id: number | string;
  union_openid: string;
  username: string | null;
  username_updated_at: number | string | null;
}
export interface GroupRecord {
  identity_id: number | string | null;
  union_group_openid: string | null;
  active: boolean | number;
  state_changed_at: number | string | null;
}
interface AddressRow {
  app_id: string;
  identity_domain: string;
}
type Param = string | number | null;
interface SavedIdentity {
  user?: UserRecord;
  group?: GroupRecord;
  member?: GroupMemberRow & { removed_at: number | string | null };
}
interface Statement {
  sql: string;
  args: Param[];
  requireRow?: boolean;
  result?: keyof SavedIdentity;
  fallback?: Statement;
}
export function sqliteRows(db: DatabaseSync, { sql, args }: Statement) {
  const params: Param[] = [];
  const text = sql.replace(/\$(\d+)/gu, (_, index: string) => {
    params.push(args[Number(index) - 1]!);
    return '?';
  });
  return db.prepare(text).all(...params);
}

/** One ordered transaction on either driver. A rejected address rolls back the entire observation. */
export class IdentityStore {
  private readonly p: string;
  private readonly registered = new Set<string>();
  constructor(private readonly store: Persistence) {
    this.p = !store.database || store.sqlite ? 'dou_bot_' : '"' + store.database.schema + '".';
  }
  private async rows<T extends object>(sql: string, ...args: Param[]): Promise<T[]> {
    if (this.store.sqlite) return sqliteRows(this.store.sqlite.raw, { sql, args }) as T[];
    return (await this.store.database!.query<T>(sql, args)).rows;
  }
  async verify(domains: ReadonlyMap<string, string>) {
    const bots = await this.rows<AddressRow>(
      `SELECT app_id,identity_domain FROM ${this.p}bots WHERE identity_domain IS NOT NULL`,
    );
    if (
      bots.some((row) => domains.has(row.app_id) && domains.get(row.app_id) !== row.identity_domain)
    )
      throw new FrameworkError(
        'DATABASE_SCHEMA',
        'Identity domain changed. Migrate the account explicitly before startup.',
      );
    for (const bot of bots) if (domains.has(bot.app_id)) this.registered.add(bot.app_id);
  }
  private get userSql() {
    return `SELECT a.identity_id,u.union_openid,u.username,u.username_updated_at
     FROM ${this.p}user_addresses a JOIN ${this.p}users u ON u.id=a.identity_id
     WHERE a.app_id=$1 AND a.scene=$2 AND a.openid=$3 AND u.identity_domain=$4`;
  }
  private get groupSql() {
    return `SELECT a.identity_id,g.union_group_openid,a.active,a.state_changed_at
     FROM ${this.p}group_addresses a LEFT JOIN ${this.p}groups g ON g.id=a.identity_id
     WHERE a.app_id=$1 AND a.group_id=$2 AND (a.identity_id IS NULL OR g.identity_domain=$3)`;
  }
  async user({ appId, scene, openid }: UserAddress, domain: string) {
    const rows = await this.rows<UserRecord>(this.userSql, appId, scene, openid, domain);
    return rows[0];
  }
  async group(appId: string, groupId: string, domain: string) {
    const rows = await this.rows<GroupRecord>(this.groupSql, appId, groupId, domain);
    return rows[0];
  }
  private byIdentity() {
    return `identity_id IN (${identityRecords(!!this.store.sqlite, 2, { identity_id: 'bigint' })})`;
  }
  users(
    domains: ReadonlyMap<string, string>,
    selection: { ids: readonly number[] } | { addresses: readonly UserAddress[] },
    scene?: UserAddress['scene'],
  ) {
    const source = identitySources(this.p, domains);
    const byId = 'ids' in selection;
    const filter = byId
      ? this.byIdentity()
      : `(app_id,scene,openid) IN (${identityRecords(!!this.store.sqlite, 2, {
          app_id: 'text',
          scene: 'text',
          openid: 'text',
        })})`;
    const input = byId
      ? selection.ids.map((identity_id) => ({ identity_id }))
      : selection.addresses.map(({ appId, scene, openid }) => ({ app_id: appId, scene, openid }));
    return this.rows<{
      app_id: string;
      scene: UserAddress['scene'];
      openid: string;
      identity_id: number | string;
      union_openid: string;
      username: string | null;
    }>(
      `SELECT * FROM (${source.userAddresses}) a WHERE ${filter} ${scene ? 'AND scene=$3' : ''}
       ORDER BY identity_id,app_id,scene,openid`,
      source.parameter,
      JSON.stringify(input),
      ...(scene ? [scene] : []),
    );
  }
  groups(
    domains: ReadonlyMap<string, string>,
    selection:
      { ids: readonly number[] } | { addresses: readonly { appId: string; groupId: string }[] },
  ) {
    const source = identitySources(this.p, domains);
    const byId = 'ids' in selection;
    const filter = byId
      ? this.byIdentity()
      : `(app_id,group_id) IN (${identityRecords(!!this.store.sqlite, 2, {
          app_id: 'text',
          group_id: 'text',
        })})`;
    const input = byId
      ? selection.ids.map((identity_id) => ({ identity_id }))
      : selection.addresses.map(({ appId, groupId }) => ({ app_id: appId, group_id: groupId }));
    return this.rows<{
      app_id: string;
      group_id: string;
      identity_id: number | string;
      union_group_openid: string;
      route_learned: boolean | number;
      state_changed_at: number | string | null;
    }>(
      `SELECT * FROM (${source.groupAddresses}) a WHERE active AND identity_id IS NOT NULL AND ${filter}
       ORDER BY identity_id,app_id,group_id`,
      source.parameter,
      JSON.stringify(input),
    );
  }
  memberPeers(o: Observation) {
    const p = this.p;
    return this.rows<{ app_id: string; group_id: string; openid: string }>(
      `SELECT other.app_id,other.group_id,dest.openid
       FROM ${p}group_addresses src
       JOIN ${p}bots b ON b.app_id=src.app_id AND b.identity_domain=$4
       JOIN ${p}groups g ON g.id=src.identity_id AND g.identity_domain=b.identity_domain
       JOIN ${p}user_addresses a ON a.app_id=src.app_id AND a.scene='group' AND a.openid=$3
       JOIN ${p}users u ON u.id=a.identity_id AND u.identity_domain=b.identity_domain
       JOIN ${p}group_addresses other ON other.identity_id=g.id
       JOIN ${p}bots peer ON peer.app_id=other.app_id AND peer.identity_domain=b.identity_domain
       JOIN ${p}user_addresses dest ON dest.app_id=other.app_id AND dest.scene='group' AND dest.identity_id=u.id
       WHERE src.app_id=$1 AND src.group_id=$2
         AND (other.app_id<>$1 OR other.group_id<>$2 OR dest.openid<>$3)
         AND NOT EXISTS (SELECT 1 FROM ${p}group_members m
           WHERE m.app_id=other.app_id AND m.group_id=other.group_id AND m.user_id=dest.openid
           AND m.removed_at >= $5)`,
      o.appId,
      o.groupId!,
      o.userId!,
      o.domain,
      o.at,
    );
  }
  async save(o: Observation, ttl: number) {
    const { appId, domain, userId, groupId, groupUnion, union, scene, at, active, username } = o;
    const p = this.p;
    const jobs: Statement[] = [];
    const register = Boolean(union || groupUnion) && !this.registered.has(appId);
    // Take the account lock before address locks. A rejected or stale observation must
    // not pin the account to a domain before its first actual mapping.
    if (register)
      jobs.push({
        sql: `SELECT app_id FROM ${p}bots WHERE app_id=$1 AND (identity_domain IS NULL OR identity_domain=$2)
              ${this.store.sqlite ? '' : 'FOR NO KEY UPDATE'}`,
        args: [appId, domain],
        requireRow: true,
      });
    if (groupId && (groupUnion || active !== undefined)) {
      if (groupUnion)
        jobs.push({
          sql: `INSERT INTO ${p}groups(identity_domain,union_group_openid,created_at)
        SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM ${p}groups WHERE identity_domain=$1 AND union_group_openid=$2)
          AND NOT EXISTS (SELECT 1 FROM ${p}group_addresses a WHERE a.app_id=$4 AND a.group_id=$5
            AND (a.state_changed_at>$3 OR (NOT a.active AND ${active === true ? 'a.state_changed_at>=$3' : 'true'})))
        ON CONFLICT DO NOTHING`,
          args: [domain, groupUnion, at, appId, groupId],
        });
      const change = `excluded.state_changed_at IS NOT NULL AND
      (a.state_changed_at IS NULL OR excluded.state_changed_at>a.state_changed_at OR
       (excluded.state_changed_at=a.state_changed_at AND NOT excluded.active))`;
      jobs.push({
        sql: `INSERT INTO ${p}group_addresses AS a(app_id,group_id,identity_id,route_learned,active,state_changed_at,last_seen_at)
       VALUES ($1,$2,(SELECT id FROM ${p}groups WHERE identity_domain=$3 AND union_group_openid=$4),false,${active === false ? 'false' : 'true'},$5,$6)
       ON CONFLICT(app_id,group_id) DO UPDATE SET
       identity_id=CASE WHEN (a.active AND (a.state_changed_at IS NULL OR excluded.last_seen_at>=a.state_changed_at))
         OR (excluded.active AND ${change})
         THEN COALESCE(a.identity_id,excluded.identity_id) ELSE a.identity_id END,
       active=CASE WHEN ${change} THEN excluded.active ELSE a.active END,
       state_changed_at=CASE WHEN ${change} THEN excluded.state_changed_at ELSE a.state_changed_at END,
       last_seen_at=CASE WHEN a.last_seen_at>excluded.last_seen_at THEN a.last_seen_at ELSE excluded.last_seen_at END
       WHERE a.identity_id IS NULL OR excluded.identity_id IS NULL OR a.identity_id=excluded.identity_id RETURNING identity_id,active,state_changed_at,
        (SELECT union_group_openid FROM ${p}groups WHERE id=identity_id) AS union_group_openid`,
        args: [appId, groupId, domain, groupUnion ?? null, active === undefined ? null : at, at],
        requireRow: true,
        result: 'group',
      });
    } else if (groupId && o.readGroup) {
      jobs.push({
        sql: this.groupSql,
        args: [appId, groupId, domain],
        result: 'group',
      });
    }
    if (userId && union) {
      jobs.push(
        {
          sql: `INSERT INTO ${p}users(identity_domain,union_openid,created_at)
        SELECT $1,$2,$3 WHERE NOT EXISTS(SELECT 1 FROM ${p}users WHERE identity_domain=$1 AND union_openid=$2)
        ON CONFLICT DO NOTHING`,
          args: [domain, union, at],
        },
        {
          sql: `INSERT INTO ${p}user_addresses AS a(app_id,scene,openid,identity_id,last_seen_at)
        VALUES ($1,$2,$3,(SELECT id FROM ${p}users WHERE identity_domain=$4 AND union_openid=$5),$6)
        ON CONFLICT(app_id,scene,openid) DO UPDATE SET
          last_seen_at=CASE WHEN a.last_seen_at>excluded.last_seen_at THEN a.last_seen_at ELSE excluded.last_seen_at END
        WHERE a.identity_id=excluded.identity_id RETURNING openid`,
          args: [appId, scene, userId, domain, union, at],
          requireRow: true,
        },
      );
    }

    if (userId && (username || union || o.readUser)) {
      const user = {
        sql: this.userSql,
        args: [appId, scene, userId, domain],
      };
      jobs.push(
        username
          ? {
              sql: `UPDATE ${p}users SET username=$1,username_updated_at=$2 WHERE identity_domain=$3 AND
          id=(SELECT identity_id FROM ${p}user_addresses WHERE app_id=$4 AND scene=$5 AND openid=$6)
          AND (username_updated_at IS NULL OR username_updated_at<=$2)
          RETURNING id AS identity_id,union_openid,username,username_updated_at`,
              args: [username, o.usernameAt ?? at, domain, appId, scene, userId],
              result: 'user',
              fallback: user,
            }
          : { ...user, result: 'user' },
      );
    }
    if (groupId && userId && o.member) {
      const remove = o.member === 'remove';
      const reset = `m.last_active_at<$9 OR excluded.removed_at IS NOT NULL`;
      const updateCard = `excluded.nickname_updated_at IS NOT NULL AND (m.nickname_updated_at IS NULL OR excluded.nickname_updated_at>=m.nickname_updated_at)`;
      const fields =
        'app_id,group_id,user_id,username,member_nickname,nickname_updated_at,last_active_at,removed_at';
      jobs.push({
        sql: `INSERT INTO ${p}group_members AS m(${fields})
          VALUES ($1,$2,$3,CASE WHEN EXISTS (
            SELECT 1 FROM ${p}user_addresses WHERE app_id=$1 AND scene='group' AND openid=$3
          ) THEN NULL ELSE $4 END,$5,$6,$7,$8)
          ON CONFLICT(app_id,group_id,user_id) DO UPDATE SET
            username=CASE WHEN ${reset} THEN excluded.username
              WHEN m.last_active_at>excluded.last_active_at THEN m.username ELSE COALESCE(excluded.username,m.username) END,
            member_nickname=CASE WHEN ${reset} OR (${updateCard}) THEN excluded.member_nickname ELSE m.member_nickname END,
            nickname_updated_at=CASE WHEN ${reset} OR (${updateCard}) THEN excluded.nickname_updated_at ELSE COALESCE(m.removed_at,m.nickname_updated_at) END,
            last_active_at=CASE WHEN m.last_active_at>excluded.last_active_at THEN m.last_active_at ELSE excluded.last_active_at END,
            removed_at=excluded.removed_at
          WHERE (excluded.removed_at IS NOT NULL AND excluded.last_active_at>=m.last_active_at)
             OR (excluded.removed_at IS NULL AND (m.removed_at IS NULL OR excluded.last_active_at>m.removed_at)
                AND (excluded.last_active_at>=m.last_active_at OR (${updateCard}))) RETURNING ${fields}`,
        args: [
          appId,
          groupId,
          userId,
          remove ? null : (username ?? null),
          remove ? null : (o.nickname ?? null),
          remove || o.nickname === undefined ? null : at,
          o.activityAt ?? at,
          remove ? at : null,
          at - ttl,
        ],
        result: 'member',
        fallback: {
          sql: `SELECT ${fields} FROM ${p}group_members WHERE app_id=$1 AND group_id=$2 AND user_id=$3`,
          args: [appId, groupId, userId],
        },
      });
    }
    const saved: SavedIdentity = {};
    if (!jobs.length) return saved;
    const claim = () => register && (saved.user != null || saved.group?.identity_id != null);
    function* statements(): Generator<Statement> {
      yield* jobs;
      if (claim())
        yield {
          sql: `UPDATE ${p}bots SET identity_domain=$2 WHERE app_id=$1 AND identity_domain IS NULL`,
          args: [appId, domain],
        };
    }
    function capture(job: Statement, row: unknown) {
      if (job.requireRow && !row) throw new IdentityConflict('Identity address conflict');
      if (job.result && row) Object.assign(saved, { [job.result]: row });
    }
    if (this.store.sqlite) {
      this.store.sqlite.transaction((db) => {
        for (const job of statements()) {
          let row = sqliteRows(db, job)[0];
          if (!row && job.fallback) row = sqliteRows(db, job.fallback)[0];
          capture(job, row);
        }
      });
    } else {
      await this.store.database!.transaction(async (client) => {
        for (const job of statements()) {
          let row: unknown = (await client.query(job.sql, job.args)).rows[0];
          if (!row && job.fallback)
            row = (await client.query(job.fallback.sql, job.fallback.args)).rows[0];
          capture(job, row);
        }
      });
    }
    if (claim()) this.registered.add(appId);
    return saved;
  }
}
