import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDatabase } from '../contracts.js';
import type { GroupMember, SqliteDatabaseOptions } from '../contracts.js';
import { integer, keys } from '../core/config-validation.js';
import { FrameworkError } from '../core/errors.js';
import { hasControlCharacters } from '../core/utils.js';
import { SCHEMA_VERSION } from './postgres.js';
import type { Persistence } from './postgres.js';

export interface SqliteSettings {
  readonly type: 'sqlite';
  readonly path: string;
  readonly busyTimeoutMs: number;
  readonly wal: boolean;
  readonly autoMigrate: boolean;
}

export function sqliteSettings(input: SqliteDatabaseOptions): SqliteSettings {
  keys(input, ['type', 'path', 'busyTimeoutMs', 'wal', 'autoMigrate'], 'database');
  if (input.type !== 'sqlite') throw new FrameworkError('CONFIG', 'Invalid database.type');
  if (typeof input.path !== 'string' || !input.path.trim() || hasControlCharacters(input.path))
    throw new FrameworkError('CONFIG', 'database.path must be a nonempty file path or :memory:');
  if (input.wal !== undefined && typeof input.wal !== 'boolean')
    throw new FrameworkError('CONFIG', 'database.wal must be boolean');
  if (input.autoMigrate !== undefined && typeof input.autoMigrate !== 'boolean')
    throw new FrameworkError('CONFIG', 'database.autoMigrate must be boolean');
  return Object.freeze({
    type: 'sqlite' as const,
    path: input.path.trim(),
    busyTimeoutMs: integer(input.busyTimeoutMs, 5000, 'database.busyTimeoutMs'),
    wal: input.wal ?? true,
    autoMigrate: input.autoMigrate ?? true,
  });
}

function openConnection(settings: SqliteSettings): DatabaseSync {
  try {
    if (settings.path !== ':memory:') mkdirSync(dirname(settings.path), { recursive: true });
    const db = new DatabaseSync(settings.path);
    db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${settings.busyTimeoutMs};`);
    if (settings.path !== ':memory:' && settings.wal)
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    return db;
  } catch (error) {
    throw new FrameworkError(
      'DATABASE',
      'Cannot open SQLite database; check path and permissions',
      {
        cause: error,
      },
    );
  }
}

function applySchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dou_bot_schema_version (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL
      );
    `);
    const row = db
      .prepare('SELECT version FROM dou_bot_schema_version WHERE singleton = 1')
      .get() as { version: number } | undefined;
    if (row && row.version !== 1 && row.version !== SCHEMA_VERSION)
      throw new FrameworkError('DATABASE_SCHEMA', 'Unsupported framework migration version');
    if (!row) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dou_bot_bots (
          app_id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS dou_bot_group_addresses (
          app_id TEXT NOT NULL REFERENCES dou_bot_bots(app_id),
          group_id TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (app_id, group_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dou_bot_group_addresses_group
          ON dou_bot_group_addresses (group_id);
        CREATE TABLE IF NOT EXISTS dou_bot_group_bindings (
          group_id TEXT PRIMARY KEY,
          app_id TEXT NOT NULL,
          FOREIGN KEY (app_id, group_id) REFERENCES dou_bot_group_addresses(app_id, group_id)
        );
      `);
    }
    if (!row || row.version === 1) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dou_bot_group_members (
          app_id TEXT NOT NULL REFERENCES dou_bot_bots(app_id),
          group_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          username TEXT,
          last_active_at INTEGER NOT NULL,
          PRIMARY KEY (app_id, group_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dou_bot_group_members_active
          ON dou_bot_group_members (app_id, group_id, last_active_at DESC, user_id ASC);
        CREATE INDEX IF NOT EXISTS idx_dou_bot_group_members_prune
          ON dou_bot_group_members (last_active_at);
      `);
      if (!row) {
        db.prepare('INSERT INTO dou_bot_schema_version (singleton, version) VALUES (1, ?)').run(
          SCHEMA_VERSION,
        );
      } else {
        db.prepare('UPDATE dou_bot_schema_version SET version = ? WHERE singleton = 1').run(
          SCHEMA_VERSION,
        );
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Propagate the primary migration error.
    }
    if (error instanceof FrameworkError) throw error;
    throw new FrameworkError('DATABASE', 'SQLite framework schema migration failed', {
      cause: error,
    });
  }
}

function verifySchema(db: DatabaseSync): void {
  try {
    const row = db
      .prepare('SELECT version FROM dou_bot_schema_version WHERE singleton = 1')
      .get() as { version: number } | undefined;
    if (!row || row.version !== SCHEMA_VERSION)
      throw new FrameworkError(
        'DATABASE_SCHEMA',
        'Unsupported framework schema version; run migrateDatabase explicitly',
      );
  } catch (error) {
    if (error instanceof FrameworkError) throw error;
    const message = error instanceof Error ? error.message : '';
    const missing = /no such table|no such column/iu.test(message);
    throw new FrameworkError(
      missing ? 'DATABASE_SCHEMA' : 'DATABASE',
      missing
        ? 'Framework schema is missing or incomplete; run migrateDatabase explicitly'
        : 'Cannot query SQLite database',
      { cause: error },
    );
  }
}

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

/** Synchronous transaction helper shared by SqlitePersistence and MemoryPersistence. */
export function runSqliteTransaction<T>(
  db: DatabaseSync,
  state: { depth: number; seq: number },
  run: (db: DatabaseSync) => T,
): T {
  const nested = state.depth > 0;
  const savepoint = nested ? `dou_bot_sp_${++state.seq}` : undefined;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  state.depth++;
  try {
    const result = run(db);
    if (isThenable(result))
      throw new FrameworkError(
        'HANDLER_CONTRACT',
        'SqliteDatabase.transaction callback must be synchronous',
      );
    db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec(
        nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK',
      );
    } catch {
      // Propagate the primary transaction error.
    }
    throw error;
  } finally {
    state.depth--;
  }
}

/** Built-in node:sqlite persistence for single-instance applications. */
export class SqlitePersistence extends SqliteDatabase implements Persistence {
  readonly sqlite = this;
  readonly path: string;
  private connection: DatabaseSync | undefined;
  private closed = false;
  private ready = false;
  private readonly txState = { depth: 0, seq: 0 };

  constructor(private readonly settings: SqliteSettings) {
    super();
    this.path = settings.path;
  }

  override get raw(): DatabaseSync {
    return this.assertReady();
  }

  override transaction<T>(run: (db: DatabaseSync) => T): T {
    return runSqliteTransaction(this.assertReady(), this.txState, run);
  }

  private assertReady(): DatabaseSync {
    if (this.closed || !this.ready || !this.connection)
      throw new FrameworkError('INVALID_STATE', 'Database is not available');
    return this.connection;
  }

  open(): Promise<void> {
    if (this.closed)
      return Promise.reject(new FrameworkError('INVALID_STATE', 'Database is closed'));
    try {
      const db = openConnection(this.settings);
      try {
        if (this.settings.autoMigrate) applySchema(db);
        else verifySchema(db);
      } catch (error) {
        try {
          db.close();
        } catch {
          // Propagate the schema initialization error.
        }
        throw error;
      }
      if (this.closed) {
        try {
          db.close();
        } catch {
          // Ignore close error on already-closed store.
        }
        throw new FrameworkError('INVALID_STATE', 'Database is closed');
      }
      this.connection = db;
      this.ready = true;
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  registerBots(appIds: readonly string[]): Promise<void> {
    try {
      this.transaction((db) => {
        const insert = db.prepare('INSERT OR IGNORE INTO dou_bot_bots (app_id) VALUES (?)');
        for (const appId of appIds) insert.run(appId);
      });
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  observe(appId: string, groupId: string): Promise<void> {
    try {
      this.assertReady()
        .prepare('INSERT OR IGNORE INTO dou_bot_group_addresses (app_id, group_id) VALUES (?, ?)')
        .run(appId, groupId);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  candidates(groupId: string): Promise<readonly string[]> {
    try {
      const rows = this.assertReady()
        .prepare('SELECT app_id FROM dou_bot_group_addresses WHERE group_id = ? ORDER BY app_id')
        .all(groupId) as { app_id: string }[];
      return Promise.resolve(rows.map((row) => row.app_id));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  lookup(groupId: string): Promise<{ explicit?: string; candidates: readonly string[] }> {
    try {
      const rows = this.assertReady()
        .prepare(
          `SELECT a.app_id, (b.app_id IS NOT NULL) AS preferred
           FROM dou_bot_group_addresses a
           LEFT JOIN dou_bot_group_bindings b
             ON b.group_id = a.group_id AND b.app_id = a.app_id
           WHERE a.group_id = ?
           ORDER BY a.app_id`,
        )
        .all(groupId) as { app_id: string; preferred: number }[];
      const explicit = rows.find((row) => Boolean(row.preferred))?.app_id;
      return Promise.resolve({
        candidates: rows.map((row) => row.app_id),
        ...(explicit === undefined ? {} : { explicit }),
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  bind(appId: string, groupId: string): Promise<void> {
    try {
      this.transaction((db) => {
        db.prepare(
          'INSERT OR IGNORE INTO dou_bot_group_addresses (app_id, group_id) VALUES (?, ?)',
        ).run(appId, groupId);
        db.prepare(
          `INSERT INTO dou_bot_group_bindings (group_id, app_id) VALUES (?, ?)
           ON CONFLICT (group_id) DO UPDATE SET app_id = excluded.app_id`,
        ).run(groupId, appId);
      });
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  unbind(groupId: string): Promise<void> {
    try {
      this.assertReady()
        .prepare('DELETE FROM dou_bot_group_bindings WHERE group_id = ?')
        .run(groupId);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  upsertGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    username: string | undefined,
    lastActiveAt: number,
  ): Promise<void> {
    try {
      this.assertReady()
        .prepare(
          `INSERT INTO dou_bot_group_members (app_id, group_id, user_id, username, last_active_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (app_id, group_id, user_id) DO UPDATE SET
             username = COALESCE(excluded.username, dou_bot_group_members.username),
             last_active_at = MAX(dou_bot_group_members.last_active_at, excluded.last_active_at)`,
        )
        .run(appId, groupId, userId, username ?? null, lastActiveAt);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  removeGroupMember(appId: string, groupId: string, userId: string): Promise<void> {
    try {
      this.assertReady()
        .prepare(
          'DELETE FROM dou_bot_group_members WHERE app_id = ? AND group_id = ? AND user_id = ?',
        )
        .run(appId, groupId, userId);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  getGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    minLastActiveAt: number,
  ): Promise<GroupMember | undefined> {
    try {
      const row = this.assertReady()
        .prepare(
          `SELECT app_id, group_id, user_id, username, last_active_at
           FROM dou_bot_group_members
           WHERE app_id = ? AND group_id = ? AND user_id = ? AND last_active_at >= ?`,
        )
        .get(appId, groupId, userId, minLastActiveAt) as
        | {
            app_id: string;
            group_id: string;
            user_id: string;
            username: string | null;
            last_active_at: number;
          }
        | undefined;
      if (!row) return Promise.resolve(undefined);
      return Promise.resolve(
        Object.freeze({
          appId: row.app_id,
          groupId: row.group_id,
          userId: row.user_id,
          ...(row.username === null ? {} : { username: row.username }),
          lastActiveAt: Number(row.last_active_at),
        }),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  listGroupMembers(
    appId: string,
    groupId: string,
    minLastActiveAt: number,
    limit?: number,
    offset?: number,
  ): Promise<readonly GroupMember[]> {
    try {
      const params: (string | number)[] = [appId, groupId, minLastActiveAt];
      let sql = `SELECT app_id, group_id, user_id, username, last_active_at
                 FROM dou_bot_group_members
                 WHERE app_id = ? AND group_id = ? AND last_active_at >= ?
                 ORDER BY last_active_at DESC, user_id ASC`;
      if (limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(limit);
      } else if (offset !== undefined) {
        sql += ' LIMIT -1';
      }
      if (offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(offset);
      }
      const rows = this.assertReady()
        .prepare(sql)
        .all(...params) as {
        app_id: string;
        group_id: string;
        user_id: string;
        username: string | null;
        last_active_at: number;
      }[];
      return Promise.resolve(
        Object.freeze(
          rows.map((row) =>
            Object.freeze({
              appId: row.app_id,
              groupId: row.group_id,
              userId: row.user_id,
              ...(row.username === null ? {} : { username: row.username }),
              lastActiveAt: Number(row.last_active_at),
            }),
          ),
        ),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  countGroupMembers(appId: string, groupId: string, minLastActiveAt: number): Promise<number> {
    try {
      const row = this.assertReady()
        .prepare(
          `SELECT COUNT(*) AS count
           FROM dou_bot_group_members
           WHERE app_id = ? AND group_id = ? AND last_active_at >= ?`,
        )
        .get(appId, groupId, minLastActiveAt) as { count: number } | undefined;
      return Promise.resolve(Number(row?.count ?? 0));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  pruneGroupMembers(beforeLastActiveAt: number): Promise<number> {
    try {
      const result = this.assertReady()
        .prepare('DELETE FROM dou_bot_group_members WHERE last_active_at < ?')
        .run(beforeLastActiveAt);
      return Promise.resolve(Number(result.changes));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  snapshot(): { readonly total: number; readonly idle: number; readonly waiting: number } {
    const open = this.ready && !this.closed && this.connection !== undefined ? 1 : 0;
    return Object.freeze({ total: open, idle: open, waiting: 0 });
  }

  close(): Promise<void> {
    this.closed = true;
    this.ready = false;
    const db = this.connection;
    this.connection = undefined;
    if (db) {
      try {
        db.close();
      } catch (error) {
        return Promise.reject(
          new FrameworkError('DATABASE', 'SQLite close failed', { cause: error }),
        );
      }
    }
    return Promise.resolve();
  }
}

/** Explicit, transactional SQLite migration. Safe to run repeatedly. */
export function migrateSqlite(options: SqliteDatabaseOptions): Promise<void> {
  try {
    const settings = sqliteSettings(options);
    const db = openConnection(settings);
    try {
      applySchema(db);
    } finally {
      try {
        db.close();
      } catch {
        // Ignore close error after migration.
      }
    }
    return Promise.resolve();
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}
