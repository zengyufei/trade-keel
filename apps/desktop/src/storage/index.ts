/**
 * 存储层公开出口。
 *
 * T2 的领域代码只从这里取能力，**不要**直接 `import { DatabaseSync } from 'node:sqlite'`：
 * 打开参数、事务边界、迁移 runner 与敏感值防线都在这一层收口。
 */

export { LocalDatabase, assertDatabaseOpen, type LocalDatabaseOptions } from './database';
export { SqliteDriver, type SqliteDriverOptions, type SqliteParams, type SqliteValue, type SynchronousLevel } from './driver';
export { StorageError, isStorageError, type StorageErrorCode, type StorageErrorDetail } from './errors';
export {
  checksumOf,
  countDataRows,
  DATA_TABLE_NAMES,
  ensureSchemaMigrationsTable,
  migrateDown,
  migrateUp,
  migrationStatus,
  nowIsoTimestamp,
  readAppliedMigrations,
  SCHEMA_MIGRATIONS_TABLE_SQL,
  type AppliedMigration,
  type ChecksumDrift,
  type MigrateDownResult,
  type MigrateUpResult,
  type MigrationStatus,
} from './migrator';
export {
  findMigration,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type Migration,
} from './migrations';
export {
  DATABASE_FILE_NAME,
  DATABASE_PATH_ENV,
  ensureDatabaseDirectory,
  resolveDatabaseFilePath,
  type ResolveDatabasePathInput,
} from './paths';
export {
  ACCOUNT_ID_PATTERN,
  assertAccountId,
  assertNoRegisteredSecretValue,
  assertNonSensitiveConfigKey,
  assertTradingMode,
  isSensitiveConfigKey,
  scanDatabaseForSecrets,
  scanFileForRegisteredSecrets,
  SYNTHETIC_SECRET_MARKER,
  TRADING_MODES,
  type SecretScanHit,
  type TradingMode,
} from './sensitive';
export {
  LocalStore,
  type AuditEventInput,
  type AuditEventRecord,
  type ListAuditEventsOptions,
  type ListOrderIntentsOptions,
  type OrderIntentInput,
  type OrderIntentRecord,
  type StorageLogger,
} from './store';

