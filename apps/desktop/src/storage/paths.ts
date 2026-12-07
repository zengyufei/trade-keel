/**
 * 数据库文件位置。
 *
 * 口径：
 * - 生产路径 = Electron `app.getPath('userData')` 下的**单个文件** `trade-keel.sqlite3`；
 * - 环境变量 `TRADEKEEL_SQLITE_PATH` 可覆盖路径（测试与取证用），避免写进真实用户目录；
 * - 渲染进程**不持有**这个路径：路径只在主进程解析（`src/main/index.ts`）。
 */

import fs from 'node:fs';
import path from 'node:path';

import { StorageError } from './errors';

export const DATABASE_FILE_NAME = 'trade-keel.sqlite3';

/** 覆盖数据库路径的环境变量名。 */
export const DATABASE_PATH_ENV = 'TRADEKEEL_SQLITE_PATH';

export interface ResolveDatabasePathInput {
  /** 用户数据目录（Electron 的 `app.getPath('userData')`）。 */
  readonly userDataDir: string;
  readonly env?: NodeJS.ProcessEnv;
}

export function resolveDatabaseFilePath(input: ResolveDatabasePathInput): string {
  const override = input.env?.[DATABASE_PATH_ENV];
  if (typeof override === 'string' && override.trim() !== '') {
    return path.resolve(override.trim());
  }
  if (!input.userDataDir || input.userDataDir.trim() === '') {
    throw new StorageError('storage_path_invalid', '用户数据目录为空，无法定位数据库文件');
  }
  return path.join(input.userDataDir, DATABASE_FILE_NAME);
}

/** 确保数据库所在目录存在；目录创建失败时明确报错。 */
export function ensureDatabaseDirectory(databaseFilePath: string): void {
  const directory = path.dirname(databaseFilePath);
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw new StorageError('storage_path_invalid', '数据库目录创建失败', {
      reason: error instanceof Error ? error.name : 'unknown',
    });
  }
}

