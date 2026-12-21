import type { DatabaseOptions } from '../contracts.js';
import type { Clock } from '../core/clock.js';
import { FrameworkError } from '../core/errors.js';
import { isRecord } from '../core/utils.js';
import type { Persistence } from './persistence.js';
import { PostgresDatabase, databaseSettings, migratePostgres } from './postgres.js';
import type { DatabaseSettings as PostgresSettings } from './postgres.js';
import { SqlitePersistence, migrateSqlite, sqliteSettings } from './sqlite.js';
import type { SqliteSettings } from './sqlite.js';

type ResolvedDatabaseSettings = PostgresSettings | SqliteSettings;

export function resolveDatabaseSettings(input: DatabaseOptions): ResolvedDatabaseSettings {
  if (!isRecord(input)) throw new FrameworkError('CONFIG', 'database must be an object');
  if (input.type === 'sqlite') return sqliteSettings(input);
  return databaseSettings(input);
}

export function createPersistence(
  settings: ResolvedDatabaseSettings,
  report: (error: unknown) => void,
  clock: Clock,
): Persistence {
  if (settings.type === 'sqlite') return new SqlitePersistence(settings);
  return new PostgresDatabase(settings, report, clock);
}

/** Explicit, transactional migration for PostgreSQL or SQLite. */
export function migrateDatabase(options: DatabaseOptions): Promise<void> {
  if (!isRecord(options))
    return Promise.reject(new FrameworkError('CONFIG', 'database must be an object'));
  if (options.type === 'sqlite') return migrateSqlite(options);
  return migratePostgres(options);
}
