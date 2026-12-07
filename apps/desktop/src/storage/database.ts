/**
 * 本机状态库的门面：打开 → 迁移 → 数据访问 → 关闭。
 *
 * 生命周期约束：
 * - **只在主进程打开**。渲染进程没有文件路径，也没有任何拿到路径的通路。
 * - 打开时先跑一次 `up`（幂等）；库版本超前 / 校验和漂移 / 迁移失败都会**抛错**，
 *   宿主据此进入 `not_ready`，绝不带着半迁移的库继续跑。
 */

import { SqliteDriver, type SynchronousLevel } from './driver';
import { StorageError } from './errors';
import {
  countDataRows,
  migrateDown,
  migrateUp,
  migrationStatus,
  type AppliedMigration,
  type MigrateDownResult,
  type MigrateUpResult,
  type MigrationStatus,
} from './migrator';
import { ensureDatabaseDirectory } from './paths';
import { scanDatabaseForSecrets } from './sensitive';
import { LocalStore, type StorageLogger } from './store';

export interface LocalDatabaseOptions {
  /** 数据库文件绝对路径。 */
  readonly filePath: string;
  /** 写锁等待上限（毫秒）。默认 5000。 */
  readonly busyTimeoutMs?: number;
  /** 同步级别。默认 `FULL`。 */
  readonly synchronous?: SynchronousLevel;
  /** 打开时是否自动跑 `up` 迁移。默认 true。 */
  readonly autoMigrate?: boolean;
  readonly logger?: StorageLogger;
}

export class LocalDatabase {
  private readonly driver: SqliteDriver;
  private readonly store: LocalStore;
  private readonly filePath: string;

  private constructor(driver: SqliteDriver, filePath: string, logger?: StorageLogger) {
    this.driver = driver;
    this.filePath = filePath;
    this.store = new LocalStore(driver, logger);
  }

  /** 打开数据库并（默认）跑一次迁移。失败时抛 `StorageError`。 */
  static open(options: LocalDatabaseOptions): LocalDatabase {
    ensureDatabaseDirectory(options.filePath);
    const driver = new SqliteDriver({
      filePath: options.filePath,
      busyTimeoutMs: options.busyTimeoutMs,
      synchronous: options.synchronous,
    });
    try {
      driver.open();
    } catch (error) {
      driver.close();
      throw error;
    }
    const database = new LocalDatabase(driver, options.filePath, options.logger);
    if (options.autoMigrate !== false) {
      try {
        const result = database.migrateUp();
        database.store.log('info', '本机状态库迁移完成', {
          schema_version: result.to,
          applied_versions: result.appliedVersions.join(','),
        });
      } catch (error) {
        driver.close();
        throw error;
      }
    }
    return database;
  }

  get path(): string {
    return this.filePath;
  }

  get data(): LocalStore {
    return this.store;
  }

  /** 生效的打开参数（取证用）。 */
  effectivePragmas(): Record<string, unknown> {
    return {
      journal_mode: this.driver.pragmaValue('journal_mode'),
      foreign_keys: this.driver.pragmaValue('foreign_keys'),
      busy_timeout: this.driver.pragmaValue('busy_timeout'),
      synchronous: this.driver.pragmaValue('synchronous'),
    };
  }

  migrateUp(): MigrateUpResult {
    return migrateUp(this.driver);
  }

  migrateDown(toVersion: number): MigrateDownResult {
    return migrateDown(this.driver, toVersion);
  }

  status(): MigrationStatus {
    return migrationStatus(this.driver);
  }

  appliedMigrations(): readonly AppliedMigration[] {
    return this.status().applied;
  }

  /** 业务表行数（`down` 的「有数据必须显式确认」检查用）。 */
  countDataRows(): { table: string; rows: number }[] {
    return countDataRows(this.driver);
  }

  /**
   * 扫描库文件与 WAL 边车文件里是否残留已登记的敏感值。
   * 正常情况必须为 0 命中；命中说明防线被绕过，必须告警。
   */
  scanForSecrets(): { readonly files: readonly { readonly file: string; readonly hits: number }[]; readonly totalHits: number } {
    return scanDatabaseForSecrets(this.filePath);
  }

  close(): void {
    this.driver.close();
  }
}

export function assertDatabaseOpen(database: LocalDatabase | undefined): asserts database is LocalDatabase {
  if (!database) {
    throw new StorageError('storage_not_open', '数据库尚未打开');
  }
}

