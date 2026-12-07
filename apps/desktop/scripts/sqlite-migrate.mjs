#!/usr/bin/env node
/**
 * 本机状态库的迁移 CLI（唯一迁移 runner 的命令行出口）。
 *
 * 用法：
 *   node scripts/sqlite-migrate.mjs up     [--db <path>]
 *   node scripts/sqlite-migrate.mjs down   --to <version> [--db <path>] [--force]
 *   node scripts/sqlite-migrate.mjs status [--db <path>]
 *
 * 数据库路径取自 `--db`，其次取环境变量 `TRADEKEEL_SQLITE_PATH`；两者都没有时退出 `2`。
 *
 * 退出码（与 #15 的 K1 migrate CLI 口径一致）：
 *   `0` 成功（含幂等 no-op）
 *   `1` 拒绝执行：校验和漂移 / 库版本超前 / 迁移失败 / `down` 有数据未带 `--force`
 *   `2` 用法错误：未知子命令、缺 `--to`、`--to` 非法、缺数据库路径
 *
 * 迁移 Up/Down 全部内嵌在 `dist/storage/migrations.js`，**不读外部迁移目录**：
 * 仓库里不存在第二套迁移来源。
 */

import process from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DATABASE_PATH_ENV,
  isStorageError,
  LATEST_SCHEMA_VERSION,
  LocalDatabase,
} from '../dist/storage/index.js';

const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;

function parseArgs(argv) {
  const args = { command: '', db: '', to: null, force: false };
  let index = 0;
  if (argv[index] && !argv[index].startsWith('-')) {
    args.command = argv[index];
    index += 1;
  }
  for (; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--db') {
      args.db = argv[index + 1] ?? '';
      index += 1;
    } else if (key === '--to') {
      args.to = argv[index + 1] ?? '';
      index += 1;
    } else if (key === '--force') {
      args.force = true;
    } else {
      throw new UsageError(`未知参数 ${key}`);
    }
  }
  return args;
}

class UsageError extends Error {}

function resolveDatabasePath(args) {
  if (args.db) {
    return path.resolve(args.db);
  }
  const fromEnv = process.env[DATABASE_PATH_ENV];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return path.resolve(fromEnv.trim());
  }
  throw new UsageError(`必须指定 --db <path> 或设置 ${DATABASE_PATH_ENV}`);
}

function print(line) {
  process.stdout.write(`${line}\n`);
}

function fail(line) {
  process.stderr.write(`${line}\n`);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(`用法错误：${error.message}`);
    return EXIT_USAGE;
  }
  if (args.command !== 'up' && args.command !== 'down' && args.command !== 'status') {
    fail('用法错误：子命令必须是 up | down | status');
    return EXIT_USAGE;
  }
  if (args.command === 'down' && args.to === null) {
    fail('用法错误：down 必须带 --to <version>');
    return EXIT_USAGE;
  }
  let targetVersion = 0;
  if (args.command === 'down') {
    const parsed = Number(args.to);
    if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== String(args.to).trim()) {
      fail(`用法错误：--to 必须是非负整数（收到 ${args.to}）`);
      return EXIT_USAGE;
    }
    targetVersion = parsed;
  }
  let databasePath;
  try {
    databasePath = resolveDatabasePath(args);
  } catch (error) {
    fail(`用法错误：${error.message}`);
    return EXIT_USAGE;
  }

  let database;
  try {
    // CLI 打开时不自动迁移：up / down / status 都要看到迁移前的真实状态。
    database = LocalDatabase.open({ filePath: databasePath, autoMigrate: false });
  } catch (error) {
    fail(`打开数据库失败：${describe(error)}`);
    return EXIT_REFUSED;
  }

  try {
    if (args.command === 'status') {
      const status = database.status();
      print(`database: ${databasePath}`);
      print(`current_version: ${status.currentVersion}`);
      print(`known_latest_version: ${LATEST_SCHEMA_VERSION}`);
      print(`applied: ${status.applied.map(entry => `${entry.version}:${entry.name}`).join(',') || '(none)'}`);
      print(`pending: ${status.pending.map(entry => `${entry.version}:${entry.name}`).join(',') || '(none)'}`);
      print(`unknown_versions: ${status.unknownVersions.join(',') || '(none)'}`);
      print(`ahead: ${status.ahead}`);
      if (status.drift.length > 0) {
        for (const drift of status.drift) {
          fail(`checksum 漂移：version=${drift.version} kind=${drift.kind}`);
        }
        return EXIT_REFUSED;
      }
      return EXIT_OK;
    }

    if (args.command === 'up') {
      const result = database.migrateUp();
      if (result.alreadyUpToDate) {
        print('already up to date');
        print(`current_version: ${result.to}`);
        return EXIT_OK;
      }
      print(`applied: ${result.appliedVersions.join(',')}`);
      print(`current_version: ${result.to}`);
      return EXIT_OK;
    }

    // down
    const current = database.status().currentVersion;
    if (targetVersion > current) {
      fail(`用法错误：--to 目标非法（目标 ${targetVersion} > 当前 ${current}）`);
      return EXIT_USAGE;
    }
    if (targetVersion === current) {
      print(`already at version ${targetVersion}`);
      return EXIT_OK;
    }
    const rows = database.countDataRows();
    const total = rows.reduce((sum, entry) => sum + entry.rows, 0);
    if (total > 0 && !args.force) {
      print(`将回滚到版本 ${targetVersion}（当前 ${current}），以下对象会被删除：`);
      for (const entry of rows) {
        print(`  - ${entry.table}: ${entry.rows} 行`);
      }
      fail('业务表仍有数据，拒绝回滚；确认要丢弃数据请加 --force');
      return EXIT_REFUSED;
    }
    const result = database.migrateDown(targetVersion);
    print(`reverted: ${result.revertedVersions.join(',')}`);
    print(`current_version: ${result.to}`);
    return EXIT_OK;
  } catch (error) {
    fail(describe(error));
    return EXIT_REFUSED;
  } finally {
    database.close();
  }
}

function describe(error) {
  if (isStorageError(error)) {
    const detail = Object.entries(error.detail ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join(' ');
    return `${error.code}: ${error.message}${detail ? ` (${detail})` : ''}`;
  }
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

process.exit(main());

