#!/usr/bin/env node
/**
 * 本机存储层的静态边界扫描。
 *
 * 扫描目标（契约 `docs/architecture/t2-execution-contract.md` §8「与 #20 的边界」）：
 *
 * 1. **单一迁移来源**：`src/**` 与 `scripts/**` 里 `schema_migrations` 的建表语句只允许出现
 *    一次（迁移 runner 自己那一次）。出现第二处 = 第二张 `schema_migrations`，直接判违规。
 * 2. **不出现第二套迁移**：仓库里不得有 `*.sql` 迁移文件，也不得有第二个名为 `migrations`
 *    的目录。
 * 3. **存储层与 Electron 解耦**：`src/storage/**` 不得 import `electron`，也不得用
 *    `child_process`。
 * 4. **渲染进程不持有路径**：`src/renderer/**` 与 `src/preload/**`（含打包产物）不得出现
 *    `node:sqlite`、`sqlite`、`TRADEKEEL_SQLITE_PATH`、`userData`、`getPath(`、
 *    `trade-keel.sqlite3` —— 渲染进程既没有文件能力，也拿不到数据库路径。
 * 5. **IPC 不开数据库通道**：`src/main/ipc-manifest.ts` 不得出现数据库相关通道。
 *
 * 用法：`node scripts/scan-storage-boundary.mjs`（有违规时退出码 1）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(projectRoot, '..', '..');

/** @typedef {{ id: string, file: string, detail: string }} Violation */

function walk(rootDir, filter) {
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist-app') {
          continue;
        }
        stack.push(absolute);
      } else if (filter(absolute)) {
        results.push(absolute);
      }
    }
  }
  return results.sort();
}

/** 只收集目录（不收集文件）。 */
function walkDirs(rootDir) {
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist-app') {
        continue;
      }
      const absolute = path.join(current, entry.name);
      results.push(absolute);
      stack.push(absolute);
    }
  }
  return results.sort();
}

function readIfExists(absolutePath) {
  if (!fs.existsSync(absolutePath)) {
    return null;
  }
  return fs.readFileSync(absolutePath, 'utf8');
}

function relative(absolutePath) {
  return path.relative(repoRoot, absolutePath);
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.mjs', '.js', '.cjs']);

function sourceFiles(rootDir) {
  return walk(rootDir, absolute => SOURCE_EXTENSIONS.has(path.extname(absolute)));
}

const FORBIDDEN_IN_RENDERER = [
  { id: 'node:sqlite', re: /node:sqlite/ },
  { id: 'sqlite 关键词', re: /sqlite/i },
  { id: '数据库路径环境变量', re: /TRADEKEEL_SQLITE_PATH/ },
  { id: 'userData 路径', re: /userData/ },
  { id: 'app.getPath', re: /getPath\s*\(/ },
  { id: '数据库文件名', re: /trade-keel\.sqlite3/ },
];

const FORBIDDEN_IN_STORAGE = [
  { id: 'electron 依赖', re: /from\s+['"]electron['"]|require\s*\(\s*['"]electron['"]\s*\)/ },
  { id: 'child_process', re: /\bchild_process\b/ },
];

/**
 * 找出所有「创建 schema_migrations 表」的位置。
 * 允许的只有迁移 runner 自己的那一条。
 */
function findSchemaMigrationsDefinitions() {
  const hits = [];
  const roots = [path.join(projectRoot, 'src'), path.join(projectRoot, 'scripts')];
  for (const root of roots) {
    for (const file of sourceFiles(root)) {
      const source = readIfExists(file);
      if (!source) {
        continue;
      }
      const re = /CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?schema_migrations/gi;
      let match = re.exec(source);
      while (match !== null) {
        hits.push({ file: relative(file), index: match.index });
        match = re.exec(source);
      }
    }
  }
  return hits;
}

function findMigrationDirectories() {
  const hits = [];
  const roots = [path.join(projectRoot, 'src'), path.join(projectRoot, 'scripts'), path.join(repoRoot, 'apps')];
  for (const root of roots) {
    for (const absolute of walkDirs(root)) {
      if (path.basename(absolute) !== 'migrations') {
        continue;
      }
      hits.push(relative(absolute));
    }
  }
  return hits;
}

function findSqlMigrationFiles() {
  const hits = [];
  // 只扫桌面产品目录：`services/kline/` 是独立的 Go 服务，有自己的 PostgreSQL 迁移
  // （表名 `schema_migration`，单数），与桌面 SQLite 不是同一套迁移。
  const roots = [path.join(repoRoot, 'apps', 'desktop')];
  for (const root of roots) {
    for (const absolute of walk(root, candidate => path.extname(candidate) === '.sql')) {
      hits.push(relative(absolute));
    }
  }
  return hits;
}

function scanFiles(files, patterns) {
  const violations = [];
  for (const file of files) {
    const source = readIfExists(file);
    if (source === null) {
      continue;
    }
    for (const pattern of patterns) {
      if (pattern.re.test(source)) {
        violations.push({ id: pattern.id, file: relative(file), detail: pattern.re.source });
      }
    }
  }
  return violations;
}

export function scanStorageBoundary() {
  const violations = [];
  const scanned = [];

  // 1. schema_migrations 建表语句唯一。
  const schemaDefinitions = findSchemaMigrationsDefinitions();
  if (schemaDefinitions.length !== 1) {
    violations.push({
      id: 'schema_migrations 建表语句必须唯一',
      file: schemaDefinitions.map(hit => hit.file).join(', ') || '(none)',
      detail: `找到 ${schemaDefinitions.length} 处`,
    });
  }

  // 2. 不出现第二套迁移目录 / SQL 迁移文件。
  for (const dir of findMigrationDirectories()) {
    violations.push({ id: '不得出现第二套迁移目录', file: dir, detail: '只允许 src/storage/migrations.ts' });
  }
  for (const file of findSqlMigrationFiles()) {
    violations.push({ id: '不得出现外部 .sql 迁移文件', file, detail: '迁移必须内嵌在代码里' });
  }

  // 3. 存储层不得依赖 Electron / child_process。
  const storageFiles = sourceFiles(path.join(projectRoot, 'src', 'storage'));
  scanned.push(...storageFiles.map(relative));
  violations.push(...scanFiles(storageFiles, FORBIDDEN_IN_STORAGE));

  // 4. 渲染进程与 preload 不得持有数据库能力或路径。
  const rendererFiles = [
    ...sourceFiles(path.join(projectRoot, 'src', 'renderer')),
    ...sourceFiles(path.join(projectRoot, 'src', 'preload')),
    path.join(projectRoot, 'dist', 'renderer', 'renderer.js'),
    path.join(projectRoot, 'dist', 'preload', 'preload.js'),
  ].filter(absolute => fs.existsSync(absolute));
  scanned.push(...rendererFiles.map(relative));
  violations.push(...scanFiles(rendererFiles, FORBIDDEN_IN_RENDERER));

  // 5. IPC 白名单不得开数据库通道。
  const manifestPath = path.join(projectRoot, 'src', 'main', 'ipc-manifest.ts');
  const manifest = readIfExists(manifestPath);
  if (manifest && /sqlite|database|db_/i.test(manifest)) {
    violations.push({
      id: 'IPC 白名单不得出现数据库通道',
      file: relative(manifestPath),
      detail: '数据库访问不经 IPC',
    });
  }

  return { scanned, violations };
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const { scanned, violations } = scanStorageBoundary();
  process.stdout.write(`存储边界扫描目标（${scanned.length}）：\n`);
  for (const file of scanned) {
    process.stdout.write(`  - ${file}\n`);
  }
  if (violations.length === 0) {
    process.stdout.write('存储边界扫描结果：0 违规\n');
    process.exit(0);
  }
  process.stdout.write(`存储边界扫描结果：${violations.length} 违规\n`);
  for (const violation of violations) {
    process.stdout.write(`  ! [${violation.id}] ${violation.file} — ${violation.detail}\n`);
  }
  process.exit(1);
}

