/**
 * 本机状态库 host_service：在**主进程**打开 SQLite，渲染进程不持有路径。
 *
 * ADR-0008 §3：渲染进程不持有凭证与文件句柄。数据库文件同属此列——
 * 路径只在主进程解析（`src/main/index.ts` → `resolveDatabaseFilePath`），
 * 渲染进程没有任何拿到路径的通路，IPC 白名单里也没有相关通道。
 *
 * 失败语义：打开失败 / 迁移失败（版本超前、校验和漂移、SQL 失败）一律 **throw**，
 * 由 `desktop_host` 记为 `failed`；因为它是 required 服务，宿主会 fail fast 进入
 * `not_ready`，绝不带着半迁移的库继续跑。
 */

import { LocalDatabase } from '../storage';
import type { HostService } from '../host/types';

export const LOCAL_DATABASE_SERVICE_ID = 'local_database';

export interface LocalDatabaseServiceOptions {
  /** 数据库文件绝对路径（主进程解析，渲染进程不可见）。 */
  readonly databaseFilePath: string;
}

export interface LocalDatabaseServiceBundle {
  readonly service: HostService;
  /** 已打开的数据库；服务未就绪时为 undefined。 */
  getDatabase(): LocalDatabase | undefined;
}

export function createLocalDatabaseService(
  options: LocalDatabaseServiceOptions,
): LocalDatabaseServiceBundle {
  let database: LocalDatabase | undefined;
  const service: HostService = {
    id: LOCAL_DATABASE_SERVICE_ID,
    title: '本机状态库（SQLite / WAL）',
    required: true,
    dependsOn: [],
    start(context): void {
      database = LocalDatabase.open({
        filePath: options.databaseFilePath,
        logger: {
          log(level, message, fields): void {
            context.log(level, message, fields);
          },
        },
      });
      const pragmas = database.effectivePragmas();
      const status = database.status();
      // 日志里只记库文件名与参数，**不记绝对路径**：路径属于主进程内部信息。
      context.log('info', '本机状态库已就绪', {
        db_file: 'trade-keel.sqlite3',
        schema_version: status.currentVersion,
        journal_mode: String(pragmas.journal_mode ?? ''),
        foreign_keys: Number(pragmas.foreign_keys ?? 0),
        busy_timeout: Number(pragmas.busy_timeout ?? 0),
        synchronous: Number(pragmas.synchronous ?? 0),
      });
    },
    stop(context): void {
      if (database) {
        database.close();
        database = undefined;
        context.log('info', '本机状态库已关闭');
      }
    },
  };
  return {
    service,
    getDatabase(): LocalDatabase | undefined {
      return database;
    },
  };
}

