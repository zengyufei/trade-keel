/**
 * SQLite 驱动：`node:sqlite`（Node / Electron 内置）之上的薄封装。
 *
 * 为什么用内置 `node:sqlite` 而不是 `better-sqlite3`：
 * - 内置模块**不需要原生编译**，打包时不需要 `electron-rebuild`，
 *   `electron-builder` 直接把 `dist/**` 打进 `.app` 即可运行；
 * - Electron 45 自带的 Node 已内置 `node:sqlite`（已在打包 .app 上实测可加载）；
 * - 少一个原生依赖就少一类「本地能跑、打包后加载失败」的故障。
 *
 * 打开参数（本机状态库的固定口径，见 `output/issue-20/README.md`）：
 * - `journal_mode = WAL`：读写不互相阻塞，崩溃后靠 `-wal` 边车文件恢复；
 * - `foreign_keys = ON`：外键约束真正生效（SQLite 默认关闭）；
 * - `busy_timeout = 5000`：并发写时等待写锁而不是立刻抛 `SQLITE_BUSY`；
 * - `synchronous = FULL`：提交即落盘 fsync，掉电（不只是进程崩溃）也尽量不丢已确认事务。
 */

import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { redact, redactFields } from '../host/redact';
import { StorageError } from './errors';
import { assertNoRegisteredSecretValue } from './sensitive';

export type SynchronousLevel = 'OFF' | 'NORMAL' | 'FULL' | 'EXTRA';

export interface SqliteDriverOptions {
  /** 数据库文件绝对路径。 */
  readonly filePath: string;
  /** 写锁等待上限（毫秒）。默认 5000。 */
  readonly busyTimeoutMs?: number;
  /** 同步级别。默认 `FULL`。 */
  readonly synchronous?: SynchronousLevel;
}

export interface SqliteRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

/** `node:sqlite` 只接受 null / number / bigint / string / Uint8Array。 */
export type SqliteValue = null | number | bigint | string | Uint8Array;
export type SqliteParams = readonly SqliteValue[];

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_SYNCHRONOUS: SynchronousLevel = 'FULL';

export class SqliteDriver {
  private database: DatabaseSync | null = null;
  private readonly statementCache = new Map<string, StatementSync>();
  private transactionDepth = 0;
  private readonly filePath: string;
  private readonly busyTimeoutMs: number;
  private readonly synchronous: SynchronousLevel;

  constructor(options: SqliteDriverOptions) {
    this.filePath = options.filePath;
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    this.synchronous = options.synchronous ?? DEFAULT_SYNCHRONOUS;
  }

  get path(): string {
    return this.filePath;
  }

  get isOpen(): boolean {
    return this.database !== null;
  }

  /** 事务嵌套深度：0 表示当前不在事务里。 */
  get inTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  open(): void {
    if (this.database) {
      return;
    }
    let database: DatabaseSync;
    try {
      database = new DatabaseSync(this.filePath, {
        timeout: this.busyTimeoutMs,
        enableForeignKeyConstraints: true,
        enableDoubleQuotedStringLiterals: false,
        allowExtension: false,
      });
    } catch (error) {
      throw new StorageError('storage_open_failed', 'SQLite 数据库打开失败', {
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
    this.database = database;
    try {
      // `PRAGMA journal_mode = WAL` 会返回**实际生效**的模式；WAL 模式下会持久化在库文件头里。
      const journalMode = this.get<{ journal_mode: string }>(`PRAGMA journal_mode = WAL`)?.journal_mode;
      if (String(journalMode).toLowerCase() !== 'wal') {
        throw new StorageError('storage_open_failed', '无法把数据库切换到 WAL 模式', {
          journal_mode: String(journalMode),
        });
      }
      this.exec(`PRAGMA foreign_keys = ON`);
      this.exec(`PRAGMA busy_timeout = ${Math.trunc(this.busyTimeoutMs)}`);
      this.exec(`PRAGMA synchronous = ${this.synchronous}`);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.statementCache.clear();
    const database = this.database;
    this.database = null;
    this.transactionDepth = 0;
    if (database) {
      try {
        database.close();
      } catch {
        // 关闭失败不应掩盖真正的业务错误。
      }
    }
  }

  exec(sql: string): void {
    const database = this.requireDatabase();
    try {
      database.exec(sql);
    } catch (error) {
      throw new StorageError('storage_sql_error', 'SQL 语句执行失败', {
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  run(sql: string, params: SqliteParams = []): SqliteRunResult {
    const statement = this.prepare(sql);
    try {
      const result = statement.run(...params);
      return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
    } catch (error) {
      throw this.wrapRuntimeError(error);
    }
  }

  assertSafeAuditIdentifier(value: string): void {
    if (typeof value !== 'string' || redact(value) !== value) {
      throw new StorageError('storage_sensitive_value_rejected', '审计标识包含无效或敏感内容');
    }
  }

  sanitizeAuditJson(value: object): string {
    const encoded = JSON.stringify(redactFields({ value }).value);
    assertNoRegisteredSecretValue('audit_events', encoded);
    return encoded;
  }

  get<T = unknown>(sql: string, params: SqliteParams = []): T | undefined {
    const statement = this.prepare(sql);
    try {
      return (statement.get(...params) as T | undefined) ?? undefined;
    } catch (error) {
      throw this.wrapRuntimeError(error);
    }
  }

  all<T = unknown>(sql: string, params: SqliteParams = []): T[] {
    const statement = this.prepare(sql);
    try {
      return statement.all(...params) as T[];
    } catch (error) {
      throw this.wrapRuntimeError(error);
    }
  }

  /** 读一个 PRAGMA 值（标量）。 */
  pragmaValue(name: string): unknown {
    const row = this.get<Record<string, unknown>>(`PRAGMA ${name}`);
    if (!row) {
      return undefined;
    }
    const keys = Object.keys(row);
    return keys.length > 0 ? row[keys[0] as string] : undefined;
  }

  /**
   * 写事务：`BEGIN IMMEDIATE` 立刻拿写锁，避免升级锁时的写写死锁。
   *
   * 多步写入必须放进同一个事务：要么全可见，要么全不可见（契约 §8 的事务边界）。
   */
  writeTransaction<T>(body: () => T): T {
    return this.runTransaction('BEGIN IMMEDIATE', 'COMMIT', body);
  }

  /** 只读事务：`BEGIN DEFERRED`，需要时再升级为读锁。 */
  readTransaction<T>(body: () => T): T {
    return this.runTransaction('BEGIN DEFERRED', 'COMMIT', body);
  }

  private runTransaction<T>(beginSql: string, commitSql: string, body: () => T): T {
    if (this.transactionDepth > 0) {
      throw new StorageError('storage_nested_transaction', '不支持嵌套事务');
    }
    this.exec(beginSql);
    this.transactionDepth = 1;
    let result: T;
    try {
      result = body();
    } catch (error) {
      this.transactionDepth = 0;
      try {
        this.exec('ROLLBACK');
      } catch {
        // 回滚失败时保留原始错误。
      }
      throw error;
    }
    this.transactionDepth = 0;
    try {
      this.exec(commitSql);
    } catch (error) {
      try {
        this.exec('ROLLBACK');
      } catch {
        // 回滚失败时保留原始错误。
      }
      throw error;
    }
    return result;
  }

  private prepare(sql: string): StatementSync {
    const database = this.requireDatabase();
    const cached = this.statementCache.get(sql);
    if (cached) {
      return cached;
    }
    let statement: StatementSync;
    try {
      statement = database.prepare(sql);
    } catch (error) {
      throw new StorageError('storage_sql_error', 'SQL 语句预编译失败', {
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
    this.statementCache.set(sql, statement);
    return statement;
  }

  private requireDatabase(): DatabaseSync {
    if (!this.database) {
      throw new StorageError('storage_not_open', '数据库尚未打开');
    }
    return this.database;
  }

  private wrapRuntimeError(error: unknown): StorageError {
    if (error instanceof StorageError) {
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/SQLITE_BUSY|database is locked/i.test(message)) {
      return new StorageError('storage_busy', '数据库写锁竞争超时', { reason: 'busy' });
    }
    return new StorageError('storage_sql_error', 'SQL 执行失败', { reason: message });
  }
}

