import type { DatabaseSync } from 'node:sqlite';
import type { ClientBase } from 'pg';
import type {
  ConfirmedGroupIdentity,
  GroupDeparture,
  GroupTarget,
  PostgresIdentityOptions,
  VerifiedGroupIdentity,
} from '../contracts.js';
import { FrameworkError, GroupIdentityError } from '../core/errors.js';
import { assertGroupTarget } from '../core/group-members.js';
import { identityDomain } from '../core/identity-domain.js';
import { assertChangeTime, assertVerifiedGroup } from '../qq/group-identity.js';
import { assertPostgresSchema } from './identity-schema.js';
import { sqliteRows } from './identity-store.js';
import type { Persistence } from './persistence.js';

type Row = Record<string, unknown>;
interface Step {
  sql: string;
  args: (string | number | null)[];
  inspect?: (row: Row | undefined) => void;
}
interface Change<T> {
  steps: Step[];
  result: () => T;
}

function owner(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new GroupIdentityError('mismatch');
  return id;
}

/** Both drivers execute the same checks in order. SQLite acquires the write lock at BEGIN IMMEDIATE. */
function address(
  p: string,
  target: GroupTarget,
  domain: string,
  read: (row: Row, changed: number | null) => void,
): Step {
  return {
    sql: `SELECT a.active,a.state_changed_at,a.identity_id,g.union_group_openid,g.identity_domain
      FROM ${p}group_addresses a JOIN ${p}bots b ON b.app_id=a.app_id
      LEFT JOIN ${p}groups g ON g.id=a.identity_id
      WHERE a.app_id=$1 AND a.group_id=$2 AND (b.identity_domain IS NULL OR b.identity_domain=$3)
      ${p === 'dou_bot_' ? '' : 'FOR UPDATE OF a'}`,
    args: [target.appId, target.groupId, domain],
    inspect(row) {
      if (!row) throw new GroupIdentityError('stale');
      if (row.identity_id !== null && row.identity_domain !== domain)
        throw new GroupIdentityError('mismatch');
      read(row, row.state_changed_at === null ? null : Number(row.state_changed_at));
    },
  };
}

function confirm(
  p: string,
  domain: string,
  proof: VerifiedGroupIdentity,
): Change<ConfirmedGroupIdentity> {
  assertVerifiedGroup(proof);
  const { target, unionOpenId, changedAt } = proof;
  const { appId, groupId } = target;
  const steps: Step[] = [
    {
      sql: `UPDATE ${p}bots SET identity_domain=$2 WHERE app_id=$1 AND identity_domain IS NULL`,
      args: [appId, domain],
    },
    {
      sql: `SELECT app_id FROM ${p}bots WHERE app_id=$1 AND identity_domain=$2`,
      args: [appId, domain],
      inspect(row) {
        if (!row) throw new GroupIdentityError('mismatch');
      },
    },
  ];
  if (changedAt === 'missing') {
    steps.push({
      sql: `INSERT INTO ${p}group_addresses(app_id,group_id,active,route_learned)
           VALUES($1,$2,true,false) ON CONFLICT DO NOTHING RETURNING app_id`,
      args: [appId, groupId],
      inspect(row) {
        if (!row) throw new GroupIdentityError('stale');
      },
    });
  }
  const version = changedAt === 'missing' ? null : changedAt;
  let identityId: number;
  steps.push(
    address(p, target, domain, (row, changed) => {
      if (!row.active || changed !== version) throw new GroupIdentityError('stale');
      if (row.identity_id !== null && row.union_group_openid !== unionOpenId)
        throw new GroupIdentityError('mismatch');
    }),
    {
      sql: `INSERT INTO ${p}groups(identity_domain,union_group_openid,created_at)
      SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM ${p}groups WHERE identity_domain=$1 AND union_group_openid=$2)
      ON CONFLICT DO NOTHING`,
      args: [domain, unionOpenId, Date.now()],
    },
    {
      sql: `UPDATE ${p}group_addresses SET identity_id=(SELECT id FROM ${p}groups WHERE identity_domain=$3 AND union_group_openid=$4)
      WHERE app_id=$1 AND group_id=$2 AND active RETURNING identity_id`,
      args: [appId, groupId, domain, unionOpenId],
      inspect(row) {
        identityId = owner(row?.identity_id);
      },
    },
  );
  return { steps, result: () => Object.freeze({ identityId, unionOpenId, changedAt: version }) };
}

function departure(
  p: string,
  domain: string,
  target: GroupTarget,
  leftAt: number,
): Change<GroupDeparture> {
  assertGroupTarget(target);
  assertChangeTime(leftAt);
  const { appId, groupId } = target;
  let previousIdentityId: number | undefined;
  // A departure may precede the first message. Persist that boundary without inventing a Union ID.
  const steps: Step[] = [
    {
      sql: `INSERT INTO ${p}group_addresses(app_id,group_id,active,route_learned,state_changed_at)
      SELECT app_id,$2,false,false,$3 FROM ${p}bots WHERE app_id=$1 AND (identity_domain IS NULL OR identity_domain=$4)
      ON CONFLICT DO NOTHING`,
      args: [appId, groupId, leftAt, domain],
    },
    address(p, target, domain, (row, changed) => {
      if (changed !== null && changed > leftAt) throw new GroupIdentityError('stale');
      if (row.identity_id !== null) previousIdentityId = owner(row.identity_id);
    }),
    {
      sql: `UPDATE ${p}group_addresses SET identity_id=NULL,active=false,state_changed_at=$3
      WHERE app_id=$1 AND group_id=$2 RETURNING app_id`,
      args: [appId, groupId, leftAt],
      inspect(row) {
        if (!row) throw new GroupIdentityError('stale');
      },
    },
  ];
  return {
    steps,
    result: () =>
      Object.freeze({
        leftAt,
        ...(previousIdentityId === undefined ? {} : { previousIdentityId }),
      }),
  };
}

export function assertIdentityTransaction(client: ClientBase): void {
  if (client.getTransactionStatus?.() !== 'T')
    throw new FrameworkError(
      'HANDLER_CONTRACT',
      'Identity operations require an open transaction on one PostgreSQL client',
    );
}
async function runPostgres<T>(client: ClientBase, change: Change<T>): Promise<T> {
  assertIdentityTransaction(client);
  for (const step of change.steps) {
    const { rows } = await client.query<Row>(step.sql, step.args);
    step.inspect?.(rows[0]);
  }
  return change.result();
}
function runSqlite<T>(db: DatabaseSync, change: Change<T>): T {
  for (const step of change.steps) {
    const row = sqliteRows(db, step)[0];
    step.inspect?.(row);
  }
  return change.result();
}

/** Commit live QQ evidence in an existing PostgreSQL transaction. Roll back on any error. */
export async function confirmPostgresGroup(
  client: ClientBase,
  options: PostgresIdentityOptions,
  proof: VerifiedGroupIdentity,
): Promise<ConfirmedGroupIdentity> {
  assertPostgresSchema(options.schema);
  assertVerifiedGroup(proof);
  return runPostgres(
    client,
    confirm('"' + options.schema + '".', identityDomain(proof.target.appId, options.domain), proof),
  );
}

/** Mark a confirmed departure on the caller's transaction. No other account is modified. */
export async function recordPostgresGroupDeparture(
  client: ClientBase,
  options: PostgresIdentityOptions,
  target: GroupTarget,
  leftAt: number,
): Promise<GroupDeparture> {
  assertPostgresSchema(options.schema);
  assertGroupTarget(target);
  return runPostgres(
    client,
    departure(
      '"' + options.schema + '".',
      identityDomain(target.appId, options.domain),
      target,
      leftAt,
    ),
  );
}

// A more recent positive bot_state observation may close a membership gap.
// It never invents a binding, learns a route or refreshes an already active address.
function presence(
  p: string,
  domain: string,
  target: GroupTarget,
  checkedAt: number,
): Change<boolean> {
  assertChangeTime(checkedAt);
  let restored = false;
  const steps: Step[] = [
    {
      sql: `UPDATE ${p}group_addresses SET active=true,state_changed_at=$3
      WHERE app_id=$1 AND group_id=$2 AND NOT active AND identity_id IS NULL
        AND state_changed_at<$3 AND EXISTS (
          SELECT 1 FROM ${p}bots WHERE app_id=$1 AND (identity_domain=$4 OR identity_domain IS NULL)
        ) RETURNING app_id`,
      args: [target.appId, target.groupId, checkedAt, domain],
      inspect(row) {
        restored = !!row;
      },
    },
  ];
  return { steps, result: () => restored };
}

/** Apply a positive bot-state check made after an external departure. Only an inactive unbound address can be restored. */
export async function recordPostgresGroupPresence(
  client: ClientBase,
  options: PostgresIdentityOptions,
  target: GroupTarget,
  checkedAt: number,
): Promise<boolean> {
  assertPostgresSchema(options.schema);
  assertGroupTarget(target);
  return runPostgres(
    client,
    presence(
      '"' + options.schema + '".',
      identityDomain(target.appId, options.domain),
      target,
      checkedAt,
    ),
  );
}

export class GroupLifecycleStore {
  private readonly prefix: string;
  constructor(private readonly store: Persistence) {
    this.prefix = !store.database || store.sqlite ? 'dou_bot_' : '"' + store.database.schema + '".';
  }
  private async run<T>(op: Change<T>): Promise<T> {
    if (this.store.sqlite) return this.store.sqlite.transaction((db) => runSqlite(db, op));
    return this.store.database!.transaction((client) => runPostgres(client, op));
  }
  confirm(domain: string, proof: VerifiedGroupIdentity) {
    return this.run(confirm(this.prefix, domain, proof));
  }
  depart(domain: string, target: GroupTarget, leftAt: number) {
    return this.run(departure(this.prefix, domain, target, leftAt));
  }
  restore(domain: string, target: GroupTarget, checkedAt: number) {
    return this.run(presence(this.prefix, domain, target, checkedAt));
  }
}
