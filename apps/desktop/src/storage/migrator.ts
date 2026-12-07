/**
 * 本机状态库的**唯一**迁移 runner。
 *
 * 契约 §8 的硬要求在这里落地：
 * - `schema_migrations` 全库**一张**，由本 runner 自己创建与维护（业务迁移不得再建一张）；
 * - 版本单调递增；已应用版本记录 `checksum_up` / `checksum_down`；
 * - 库版本高于本 runner 认识的最高版本 → 明确报错并停止；
 * - 某个已应用版本本 runner 不认识 → 明确报错并停止；
 * - 已应用版本的校验和与当前代码漂移 → 明确报错并停止；
 * - 迁移失败 → 该版本事务回滚、报错并停止，**不静默覆盖旧库**；
 * - `down` 能回退到指定版本（测试环境必需）。
 *
 * 每个版本的 Up / Down 都在**自己的单事务**里执行：DDL 与 `schema_migrations` 记账同生共死。
 */

import { createHash } from 'node:crypto';

import type { SqliteDriver } from './driver';
import { StorageError } from './errors';
import { findMigration, LATEST_SCHEMA_VERSION, MIGRATIONS, type Migration } from './migrations';

/** `schema_migrations` 的建表语句：全库唯一，改这里等于改全库历史。 */
export const SCHEMA_MIGRATIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER NOT NULL PRIMARY KEY,
  name          TEXT NOT NULL,
  checksum_up   TEXT NOT NULL,
  checksum_down TEXT NOT NULL,
  applied_at    TEXT NOT NULL
) STRICT`;

export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum_up: string;
  readonly checksum_down: string;
  readonly applied_at: string;
}

export interface ChecksumDrift {
  readonly version: number;
  readonly name: string;
  readonly kind: 'up' | 'down';
  readonly expected: string;
  readonly actual: string;
}

export interface MigrationStatus {
  /** 当前已应用到的版本；一个都没应用时为 0。 */
  readonly currentVersion: number;
  readonly applied: readonly AppliedMigration[];
  readonly pending: readonly { readonly version: number; readonly name: string }[];
  /** 校验和漂移明细；非空即表示旧库与当前代码不一致。 */
  readonly drift: readonly ChecksumDrift[];
  /** 库里存在但本 runner 不认识的版本。 */
  readonly unknownVersions: readonly number[];
  /** 库版本是否高于本 runner 认识的最高版本。 */
  readonly ahead: boolean;
}

export interface MigrateUpResult {
  readonly from: number;
  readonly to: number;
  readonly appliedVersions: readonly number[];
  /** 已经在最高版本时为 true（幂等 no-op）。 */
  readonly alreadyUpToDate: boolean;
}

export interface MigrateDownResult {
  readonly from: number;
  readonly to: number;
  readonly revertedVersions: readonly number[];
  /** 目标版本已经是当前版本时为 true（幂等 no-op）。 */
  readonly alreadyAtVersion: boolean;
}

/** 校验和：对该版本的 SQL 文本取 sha256。改动 SQL 就等于改动校验和。 */
export function checksumOf(statements: readonly string[]): string {
  const normalized = statements.map(statement => statement.trim()).join('\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function nowIsoTimestamp(): string {
  return new Date().toISOString();
}

/**
 * 业务表的行数（用于 `down` 的「有数据必须显式确认」检查）。
 *
 * 表还没建出来时按 0 行算（回滚过程中表被删掉也是这个语义）。
 */
export const DATA_TABLE_NAMES = ['app_config', 'short_cache', 'order_intents', 'audit_events'] as const;

export function countDataRows(driver: SqliteDriver): { table: string; rows: number }[] {
  return DATA_TABLE_NAMES.map(table => {
    const exists = driver.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      [table],
    );
    if (!exists) {
      return { table, rows: 0 };
    }
    const row = driver.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
    return { table, rows: Number(row?.n ?? 0) };
  });
}

/** 确保 `schema_migrations` 存在（幂等）。这是全库唯一的一张迁移登记表。 */
export function ensureSchemaMigrationsTable(driver: SqliteDriver): void {
  driver.writeTransaction(() => {
    driver.exec(SCHEMA_MIGRATIONS_TABLE_SQL);
  });
}

export function readAppliedMigrations(driver: SqliteDriver): AppliedMigration[] {
  return driver
    .all<AppliedMigration>(
      `SELECT version, name, checksum_up, checksum_down, applied_at
       FROM schema_migrations
       ORDER BY version ASC`,
    )
    .map(row => ({
      version: Number(row.version),
      name: String(row.name),
      checksum_up: String(row.checksum_up),
      checksum_down: String(row.checksum_down),
      applied_at: String(row.applied_at),
    }));
}

/** 计算当前状态；不写库。 */
export function migrationStatus(driver: SqliteDriver): MigrationStatus {
  ensureSchemaMigrationsTable(driver);
  const applied = readAppliedMigrations(driver);
  const appliedVersions = new Set(applied.map(entry => entry.version));
  const pending = MIGRATIONS.filter(migration => !appliedVersions.has(migration.version)).map(migration => ({
    version: migration.version,
    name: migration.name,
  }));
  const drift: ChecksumDrift[] = [];
  const unknownVersions: number[] = [];
  let currentVersion = 0;
  for (const entry of applied) {
    const known = findMigration(entry.version);
    if (!known) {
      unknownVersions.push(entry.version);
      continue;
    }
    currentVersion = Math.max(currentVersion, entry.version);
    const expectedUp = checksumOf(known.up);
    if (expectedUp !== entry.checksum_up) {
      drift.push({
        version: entry.version,
        name: known.name,
        kind: 'up',
        expected: expectedUp,
        actual: entry.checksum_up,
      });
    }
    const expectedDown = checksumOf(known.down);
    if (expectedDown !== entry.checksum_down) {
      drift.push({
        version: entry.version,
        name: known.name,
        kind: 'down',
        expected: expectedDown,
        actual: entry.checksum_down,
      });
    }
  }
  const highestApplied = applied.reduce((max, entry) => Math.max(max, entry.version), 0);
  return {
    currentVersion,
    applied,
    pending,
    drift,
    unknownVersions,
    ahead: highestApplied > LATEST_SCHEMA_VERSION,
  };
}

/**
 * 校验旧库是否可以被本 runner 继续处理。
 * 三种情况都**明确报错并停止**：版本超前、版本不认识、校验和漂移。
 */
function assertUsableLibrary(driver: SqliteDriver): AppliedMigration[] {
  const status = migrationStatus(driver);
  if (status.ahead) {
    throw new StorageError(
      'storage_version_ahead',
      '数据库版本高于本迁移 runner 认识的最高版本，拒绝继续',
      { current: status.currentVersion, known: LATEST_SCHEMA_VERSION },
    );
  }
  if (status.unknownVersions.length > 0) {
    throw new StorageError(
      'storage_unknown_version',
      '数据库存在本迁移 runner 不认识的版本，拒绝继续',
      { versions: status.unknownVersions.join(',') },
    );
  }
  if (status.drift.length > 0) {
    const first = status.drift[0] as ChecksumDrift;
    throw new StorageError(
      'storage_checksum_drift',
      '数据库已应用版本的校验和与当前代码不一致，拒绝继续',
      { version: first.version, kind: first.kind },
    );
  }
  return [...status.applied];
}

/** 升到最高版本。已应用版本会被逐个校验后再执行待应用的版本。 */
export function migrateUp(driver: SqliteDriver): MigrateUpResult {
  ensureSchemaMigrationsTable(driver);
  const applied = assertUsableLibrary(driver);
  const appliedVersions = new Set(applied.map(entry => entry.version));
  const from = applied.reduce((max, entry) => Math.max(max, entry.version), 0);
  const pending = MIGRATIONS.filter(migration => !appliedVersions.has(migration.version)).sort(
    (left, right) => left.version - right.version,
  );
  if (pending.length === 0) {
    return { from, to: from, appliedVersions: [], alreadyUpToDate: true };
  }
  const appliedNow: number[] = [];
  for (const migration of pending) {
    applyMigrationUp(driver, migration);
    appliedNow.push(migration.version);
  }
  const to = appliedNow[appliedNow.length - 1] as number;
  return { from, to, appliedVersions: appliedNow, alreadyUpToDate: false };
}

/** 回退到指定版本（含该版本）。目标非法或校验和不一致都报错停止。 */
export function migrateDown(driver: SqliteDriver, toVersion: number): MigrateDownResult {
  ensureSchemaMigrationsTable(driver);
  const applied = assertUsableLibrary(driver);
  const from = applied.reduce((max, entry) => Math.max(max, entry.version), 0);
  if (!Number.isInteger(toVersion) || toVersion < 0) {
    throw new StorageError('storage_migration_target_invalid', '回滚目标版本必须是非负整数', {
      target: String(toVersion),
    });
  }
  if (toVersion > from) {
    throw new StorageError(
      'storage_migration_target_invalid',
      '回滚目标版本高于当前已应用版本',
      { target: toVersion, current: from },
    );
  }
  if (toVersion === from) {
    return { from, to: toVersion, revertedVersions: [], alreadyAtVersion: true };
  }
  const toRevert = applied
    .filter(entry => entry.version > toVersion)
    .sort((left, right) => right.version - left.version);
  const reverted: number[] = [];
  for (const entry of toRevert) {
    const migration = findMigration(entry.version);
    if (!migration) {
      throw new StorageError('storage_unknown_version', '回滚目标版本不被本迁移 runner 认识', {
        version: entry.version,
      });
    }
    applyMigrationDown(driver, migration);
    reverted.push(migration.version);
  }
  return { from, to: toVersion, revertedVersions: reverted, alreadyAtVersion: false };
}

function applyMigrationUp(driver: SqliteDriver, migration: Migration): void {
  try {
    driver.writeTransaction(() => {
      for (const statement of migration.up) {
        driver.exec(statement);
      }
      driver.run(
        `INSERT INTO schema_migrations (version, name, checksum_up, checksum_down, applied_at)
         VALUES (?, ?, ?, ?, ?)`,
        [
          migration.version,
          migration.name,
          checksumOf(migration.up),
          checksumOf(migration.down),
          nowIsoTimestamp(),
        ],
      );
    });
  } catch (error) {
    throw new StorageError(
      'storage_migration_failed',
      `迁移版本 ${migration.version}（${migration.name}）执行失败，已回滚`,
      {
        version: migration.version,
        reason: error instanceof StorageError ? error.code : 'unknown',
      },
    );
  }
}

function applyMigrationDown(driver: SqliteDriver, migration: Migration): void {
  try {
    driver.writeTransaction(() => {
      for (const statement of migration.down) {
        driver.exec(statement);
      }
      driver.run(`DELETE FROM schema_migrations WHERE version = ?`, [migration.version]);
    });
  } catch (error) {
    throw new StorageError(
      'storage_migration_failed',
      `回滚版本 ${migration.version}（${migration.name}）执行失败，已回滚`,
      {
        version: migration.version,
        reason: error instanceof StorageError ? error.code : 'unknown',
      },
    );
  }
}

