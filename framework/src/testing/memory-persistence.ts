import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import { Database, SqliteDatabase } from '../contracts.js';
import type { GroupMember, GroupRouteVerification } from '../contracts.js';
import { FrameworkError } from '../core/errors.js';
import type { Persistence } from '../database/postgres.js';
import { runSqliteTransaction, SqlitePersistence, sqliteSettings } from '../database/sqlite.js';

function createOfflineDatabase(): Database {
  return new (class extends Database {
    readonly pool = new Pool({
      host: '127.0.0.1',
      port: 1,
      user: 'offline',
      database: 'offline',
      password: () => '',
      options: '',
      ssl: false,
    });
    readonly schema = 'offline';
    constructor() {
      super();
      this.pool.on('error', () => {});
    }
    query<R extends QueryResultRow = QueryResultRow>(): Promise<QueryResult<R>> {
      return Promise.reject(new FrameworkError('DATABASE', 'Offline storage does not execute SQL'));
    }
    transaction<T>(): Promise<T> {
      return Promise.reject(new FrameworkError('DATABASE', 'Offline storage does not execute SQL'));
    }
  })();
}

/** Test-only storage; provides both offline PG handle and lazy :memory: SQLite for business tests. */
export class MemoryPersistence implements Persistence {
  private readonly groups = new Map<string, Set<string>>();
  private readonly bindings = new Map<string, string>();
  private readonly members = new Map<string, GroupMember>();
  private sqliteConnection: DatabaseSync | undefined;
  private closed = false;
  private readonly txState = { depth: 0, seq: 0 };

  readonly database = createOfflineDatabase();

  readonly sqlite: SqliteDatabase = (() => {
    const ensure = (): DatabaseSync => {
      if (this.closed) throw new FrameworkError('INVALID_STATE', 'Database is closed');
      if (!this.sqliteConnection) {
        const db = new DatabaseSync(':memory:');
        db.exec('PRAGMA foreign_keys = ON;');
        this.sqliteConnection = db;
      }
      return this.sqliteConnection;
    };
    const txState = this.txState;
    return new (class extends SqliteDatabase {
      readonly path = ':memory:';
      override get raw(): DatabaseSync {
        return ensure();
      }
      override transaction<T>(run: (db: DatabaseSync) => T): T {
        return runSqliteTransaction(ensure(), txState, run);
      }
    })();
  })();

  snapshot(): { readonly total: number; readonly idle: number; readonly waiting: number } {
    return Object.freeze({
      total: this.database.pool.totalCount,
      idle: this.database.pool.idleCount,
      waiting: this.database.pool.waitingCount,
    });
  }

  open(): Promise<void> {
    return Promise.resolve();
  }
  registerBots(): Promise<void> {
    return Promise.resolve();
  }
  observe(appId: string, groupId: string): Promise<void> {
    const set = this.groups.get(groupId) ?? new Set();
    set.add(appId);
    this.groups.set(groupId, set);
    return Promise.resolve();
  }
  async learn(appId: string, groupId: string, expected?: GroupRouteVerification): Promise<boolean> {
    if (expected) return false;
    await this.observe(appId, groupId);
    return true;
  }
  private sortedCandidates(groupId: string): string[] {
    return [...(this.groups.get(groupId) ?? [])].sort();
  }
  candidates(groupId: string): Promise<readonly string[]> {
    return Promise.resolve(this.sortedCandidates(groupId));
  }
  lookup(groupId: string): Promise<{ explicit?: string; candidates: readonly string[] }> {
    const explicit = this.bindings.get(groupId);
    return Promise.resolve({
      candidates: this.sortedCandidates(groupId),
      ...(explicit === undefined ? {} : { explicit }),
    });
  }
  async bind(appId: string, groupId: string): Promise<void> {
    await this.observe(appId, groupId);
    this.bindings.set(groupId, appId);
  }
  unbind(groupId: string): Promise<void> {
    this.bindings.delete(groupId);
    return Promise.resolve();
  }
  upsertGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    username: string | undefined,
    lastActiveAt: number,
  ): Promise<void> {
    const key = `${appId}\0${groupId}\0${userId}`;
    const existing = this.members.get(key);
    const resolvedUsername = username !== undefined ? username : existing?.username;
    this.members.set(
      key,
      Object.freeze({
        appId,
        groupId,
        userId,
        ...(resolvedUsername === undefined ? {} : { username: resolvedUsername }),
        lastActiveAt:
          existing === undefined ? lastActiveAt : Math.max(existing.lastActiveAt, lastActiveAt),
      }),
    );
    return Promise.resolve();
  }
  removeGroupMember(appId: string, groupId: string, userId: string): Promise<void> {
    this.members.delete(`${appId}\0${groupId}\0${userId}`);
    return Promise.resolve();
  }
  getGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    minLastActiveAt: number,
  ): Promise<GroupMember | undefined> {
    const member = this.members.get(`${appId}\0${groupId}\0${userId}`);
    return Promise.resolve(member && member.lastActiveAt >= minLastActiveAt ? member : undefined);
  }
  private activeMembers(appId: string, groupId: string, minLastActiveAt: number): GroupMember[] {
    const matched: GroupMember[] = [];
    for (const member of this.members.values())
      if (
        member.appId === appId &&
        member.groupId === groupId &&
        member.lastActiveAt >= minLastActiveAt
      )
        matched.push(member);
    return matched;
  }
  listGroupMembers(
    appId: string,
    groupId: string,
    minLastActiveAt: number,
    limit?: number,
    offset?: number,
  ): Promise<readonly GroupMember[]> {
    const matched = this.activeMembers(appId, groupId, minLastActiveAt);
    matched.sort(
      (a, b) =>
        b.lastActiveAt - a.lastActiveAt || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0),
    );
    const start = offset ?? 0;
    const sliced = limit === undefined ? matched.slice(start) : matched.slice(start, start + limit);
    return Promise.resolve(Object.freeze(sliced));
  }
  countGroupMembers(appId: string, groupId: string, minLastActiveAt: number): Promise<number> {
    return Promise.resolve(this.activeMembers(appId, groupId, minLastActiveAt).length);
  }
  pruneGroupMembers(beforeLastActiveAt: number): Promise<number> {
    let deleted = 0;
    for (const [key, member] of this.members) {
      if (member.lastActiveAt < beforeLastActiveAt) {
        this.members.delete(key);
        deleted++;
        if (deleted >= 5000) break;
      }
    }
    return Promise.resolve(deleted);
  }
  async close(): Promise<void> {
    this.closed = true;
    const db = this.sqliteConnection;
    this.sqliteConnection = undefined;
    if (db) db.close();
    await this.database.pool.end();
  }
}

// Identity tests use the same transactional schema in RAM while retaining the offline PG token.
class IdentityMemory extends SqlitePersistence {
  readonly database = createOfflineDatabase();
  override async close() {
    await super.close();
    await this.database.pool.end();
  }
}
export function memoryPersistence(identity = false): Persistence {
  return identity
    ? new IdentityMemory(sqliteSettings({ type: 'sqlite', path: ':memory:' }))
    : new MemoryPersistence();
}
