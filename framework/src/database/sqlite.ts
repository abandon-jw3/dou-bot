import {
  SCHEMA_VERSION,
  baseSchema,
  groupMembersSchema,
  identitySchema,
  validateSchema,
} from './identity-schema.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteDatabase } from '../contracts.js';
import type { GroupMember, GroupRouteVerification, SqliteDatabaseOptions } from '../contracts.js';
import { boolean, integer, keys } from '../core/config-validation.js';
import { errorOf, FrameworkError } from '../core/errors.js';
import { hasControlCharacters, isObject } from '../core/utils.js';
import {
  assertMigrationVersion,
  checkSchemaVersion,
  persistenceSql,
  shapeRouteLookup,
  toGroupMember,
} from './persistence.js';
import type { GroupMemberRow, Persistence, PersistenceSql } from './persistence.js';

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
  return Object.freeze({
    type: 'sqlite' as const,
    path: input.path.trim(),
    busyTimeoutMs: integer(input.busyTimeoutMs, 5000, 'database.busyTimeoutMs'),
    wal: boolean(input.wal, true, 'database.wal'),
    autoMigrate: boolean(input.autoMigrate, true, 'database.autoMigrate'),
  });
}

function openConnection(settings: SqliteSettings): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    if (settings.path !== ':memory:') mkdirSync(dirname(settings.path), { recursive: true });
    // Read-only tools and PostgreSQL users do not need to initialize node:sqlite.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(settings.path);
    db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${settings.busyTimeoutMs};`);
    if (settings.path !== ':memory:' && settings.wal)
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    return db;
  } catch (error) {
    try {
      db?.close();
    } catch {
      /* Preserve the initialization failure. */
    }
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
    assertMigrationVersion(row?.version);
    if (!row) db.exec(baseSchema('dou_bot_'));
    if (!row || row.version === 1) db.exec(groupMembersSchema('dou_bot_'));
    if (row?.version !== SCHEMA_VERSION) {
      db.exec(identitySchema('dou_bot_'));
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

function verifySchema(db: DatabaseSync, identity: boolean): boolean {
  try {
    const row = db
      .prepare('SELECT version FROM dou_bot_schema_version WHERE singleton = 1')
      .get() as { version: number } | undefined;
    const v3 = checkSchemaVersion(row?.version, identity);
    db.prepare(validateSchema('dou_bot_', v3)).all();
    return v3;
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
  return isObject(value) && typeof (value as PromiseLike<unknown>).then === 'function';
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

function tryAsync<T>(run: () => T): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(errorOf(error));
  }
}

type SqliteStatements = ReturnType<typeof compileStatements>;

function compileStatements(db: DatabaseSync, sql: PersistenceSql) {
  return {
    insertBot: db.prepare('INSERT OR IGNORE INTO dou_bot_bots (app_id) VALUES (?)'),
    observeRoute: db.prepare(sql.observeRoute),
    learnRoute: sql.learnRoute ? db.prepare(sql.learnRoute) : undefined,
    learnVerifiedRoute: sql.learnVerifiedRoute ? db.prepare(sql.learnVerifiedRoute) : undefined,
    candidates: db.prepare(sql.candidates),
    lookup: db.prepare(sql.lookup),
    upsertBinding: db.prepare(sql.upsertBinding),
    unbind: db.prepare(sql.unbind),
    upsertMember: db.prepare(sql.upsertMember),
    removeMember: db.prepare(sql.removeMember),
    getMember: db.prepare(sql.getMember),
    countMembers: db.prepare(sql.countMembers),
    pruneMembers: db.prepare(sql.pruneMembers),
  };
}

/** Built-in node:sqlite persistence for single-instance applications. */
export class SqlitePersistence extends SqliteDatabase implements Persistence {
  readonly sqlite = this;
  readonly path: string;
  private connection: DatabaseSync | undefined;
  private statements: SqliteStatements | undefined;
  private closed = false;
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
    if (!this.connection) throw new FrameworkError('INVALID_STATE', 'Database is not available');
    return this.connection;
  }

  private assertStatements(): SqliteStatements {
    this.assertReady();
    return this.statements!;
  }

  private listMembersSql = '';
  open(identity = false): Promise<void> {
    if (this.closed)
      return Promise.reject(new FrameworkError('INVALID_STATE', 'Database is closed'));
    if (this.connection) return Promise.resolve();
    return tryAsync(() => {
      const db = openConnection(this.settings);
      try {
        if (this.settings.autoMigrate) applySchema(db);
        const v3 = verifySchema(db, identity);
        const sql = persistenceSql('dou_bot_', v3, identity);
        this.listMembersSql = sql.listMembersBase;
        this.statements = compileStatements(db, sql);
      } catch (error) {
        this.statements = undefined;
        try {
          db.close();
        } catch {
          // Propagate the schema initialization error.
        }
        throw error;
      }
      this.connection = db;
    });
  }

  registerBots(appIds: readonly string[]): Promise<void> {
    return tryAsync(() => {
      const { insertBot } = this.assertStatements();
      this.transaction(() => {
        for (const appId of appIds) insertBot.run(appId);
      });
    });
  }

  observe(appId: string, groupId: string): Promise<void> {
    return tryAsync(() => {
      this.assertStatements().observeRoute.run(appId, groupId);
    });
  }

  learn(appId: string, groupId: string, expected?: GroupRouteVerification): Promise<boolean> {
    return tryAsync(() => {
      const s = this.assertStatements();
      if (expected)
        return (
          s.learnVerifiedRoute?.run(appId, groupId, expected.identityId, expected.joinedAt)
            .changes === 1
        );
      if (s.learnRoute) return s.learnRoute.run(appId, groupId).changes === 1;
      s.observeRoute.run(appId, groupId);
      return true;
    });
  }
  candidates(groupId: string): Promise<readonly string[]> {
    return tryAsync(() => {
      const rows = this.assertStatements().candidates.all(groupId) as { app_id: string }[];
      return rows.map((row) => row.app_id);
    });
  }

  lookup(groupId: string): Promise<{ explicit?: string; candidates: readonly string[] }> {
    return tryAsync(() => {
      const rows = this.assertStatements().lookup.all(groupId) as {
        app_id: string;
        preferred: number;
      }[];
      return shapeRouteLookup(rows);
    });
  }

  bind(appId: string, groupId: string): Promise<void> {
    return tryAsync(() => {
      const { observeRoute, upsertBinding } = this.assertStatements();
      this.transaction(() => {
        observeRoute.run(appId, groupId);
        upsertBinding.run(groupId, appId);
      });
    });
  }

  unbind(groupId: string): Promise<void> {
    return tryAsync(() => {
      this.assertStatements().unbind.run(groupId);
    });
  }

  upsertGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    username: string | undefined,
    lastActiveAt: number,
  ): Promise<void> {
    return tryAsync(() => {
      this.assertStatements().upsertMember.run(
        appId,
        groupId,
        userId,
        username ?? null,
        lastActiveAt,
      );
    });
  }

  removeGroupMember(appId: string, groupId: string, userId: string): Promise<void> {
    return tryAsync(() => {
      this.assertStatements().removeMember.run(appId, groupId, userId);
    });
  }

  getGroupMember(
    appId: string,
    groupId: string,
    userId: string,
    minLastActiveAt: number,
  ): Promise<GroupMember | undefined> {
    return tryAsync(() => {
      const row = this.assertStatements().getMember.get(appId, groupId, userId, minLastActiveAt) as
        GroupMemberRow | undefined;
      return row ? toGroupMember(row) : undefined;
    });
  }

  listGroupMembers(
    appId: string,
    groupId: string,
    minLastActiveAt: number,
    limit?: number,
    offset?: number,
  ): Promise<readonly GroupMember[]> {
    return tryAsync(() => {
      const params: (string | number)[] = [appId, groupId, minLastActiveAt];
      let sql = this.listMembersSql;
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
        .all(...params) as unknown as GroupMemberRow[];
      return Object.freeze(rows.map(toGroupMember));
    });
  }

  countGroupMembers(appId: string, groupId: string, minLastActiveAt: number): Promise<number> {
    return tryAsync(() => {
      const row = this.assertStatements().countMembers.get(appId, groupId, minLastActiveAt) as
        { count: number } | undefined;
      return Number(row?.count ?? 0);
    });
  }

  pruneGroupMembers(beforeLastActiveAt: number): Promise<number> {
    return tryAsync(() =>
      Number(this.assertStatements().pruneMembers.run(beforeLastActiveAt).changes),
    );
  }

  snapshot(): { readonly total: number; readonly idle: number; readonly waiting: number } {
    const open = this.connection ? 1 : 0;
    return Object.freeze({ total: open, idle: open, waiting: 0 });
  }

  close(): Promise<void> {
    this.closed = true;
    this.statements = undefined;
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
  return tryAsync(() => {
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
  });
}
