import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import type { QueryResult, QueryResultRow } from 'pg';
import { Database, SqliteDatabase } from '../contracts.js';
import { FrameworkError } from '../core/errors.js';
import type { Persistence } from '../database/postgres.js';
import { runSqliteTransaction } from '../database/sqlite.js';

/** Test-only storage; provides both offline PG handle and lazy :memory: SQLite for business tests. */
export class MemoryPersistence implements Persistence {
  private readonly groups = new Map<string, Set<string>>();
  private readonly bindings = new Map<string, string>();
  private sqliteConnection: DatabaseSync | undefined;
  private closed = false;
  private readonly txState = { depth: 0, seq: 0 };

  readonly database = new (class extends Database {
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
    query<R extends QueryResultRow = QueryResultRow>(): Promise<QueryResult<R>> {
      return Promise.reject(new FrameworkError('DATABASE', 'Offline storage does not execute SQL'));
    }
    transaction<T>(): Promise<T> {
      return Promise.reject(new FrameworkError('DATABASE', 'Offline storage does not execute SQL'));
    }
  })();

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
  candidates(groupId: string): Promise<readonly string[]> {
    return Promise.resolve([...(this.groups.get(groupId) ?? [])].sort());
  }
  lookup(groupId: string): Promise<{ explicit?: string; candidates: readonly string[] }> {
    const explicit = this.bindings.get(groupId);
    return Promise.resolve({
      candidates: [...(this.groups.get(groupId) ?? [])].sort(),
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
  async close(): Promise<void> {
    this.closed = true;
    const db = this.sqliteConnection;
    this.sqliteConnection = undefined;
    if (db) db.close();
    await this.database.pool.end();
  }
}
