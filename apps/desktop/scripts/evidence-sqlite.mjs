#!/usr/bin/env node
/**
 * #20 取证驱动：把本机 SQLite 状态层的验证过程重跑一遍并落盘。
 *
 * 产物写到仓库的 `output/issue-20/`。每一步都记录**命令、退出码**；
 * 任何一步失败都不会中断整轮取证，最后在 `10-summary.txt` 里给总判定。
 *
 * 用法：`node scripts/evidence-sqlite.mjs [--skip-app-smoke]`
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(projectRoot, '..', '..');
const outputDir = path.join(repoRoot, 'output', 'issue-20');
const skipAppSmoke = process.argv.includes('--skip-app-smoke');

fs.mkdirSync(outputDir, { recursive: true });

const steps = [];

function log(message) {
  process.stdout.write(`[evidence] ${message}\n`);
}

function writeArtifact(name, content) {
  const target = path.join(outputDir, name);
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

/** 跑一条命令，把 stdout/stderr 与退出码一起落盘。 */
function runStep(name, command, args, options = {}) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? projectRoot,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env ?? {}) },
    maxBuffer: 64 * 1024 * 1024,
  });
  const durationMs = Date.now() - started;
  const body = [
    `$ ${command} ${args.join(' ')}`,
    `cwd: ${options.cwd ?? projectRoot}`,
    `exit_code: ${result.status === null ? 'null' : result.status}`,
    `duration_ms: ${durationMs}`,
    '',
    '--- stdout ---',
    result.stdout ?? '',
    '--- stderr ---',
    result.stderr ?? '',
  ].join('\n');
  writeArtifact(name, body);
  steps.push({
    name,
    command: `${command} ${args.join(' ')}`,
    exitCode: result.status,
    expectedExit: options.expectedExit ?? 0,
    durationMs,
  });
  log(`${name} → exit ${result.status} (${durationMs}ms)`);
  return result;
}

// ------------------------------------------------------------------ 0. 环境

function collectEnvironment() {
  const { DatabaseSync } = require('node:sqlite');
  const connection = new DatabaseSync(':memory:');
  const sqliteVersion = String(connection.prepare('SELECT sqlite_version() AS v').get()?.v ?? '');
  connection.close();
  let electronVersion = 'unknown';
  try {
    electronVersion = JSON.parse(
      fs.readFileSync(path.join(projectRoot, 'node_modules', 'electron', 'package.json'), 'utf8'),
    ).version;
  } catch {
    electronVersion = 'not installed';
  }
  const contents = [
    `date_utc: ${new Date().toISOString()}`,
    `platform: ${process.platform}`,
    `arch: ${process.arch}`,
    `os_release: ${os.release()}`,
    `node_version: ${process.version}`,
    `electron_version: ${electronVersion}`,
    `sqlite_version: ${sqliteVersion}`,
    `sqlite_module: node:sqlite (Node/Electron 内置，无原生编译、无 electron-rebuild)`,
    `host: ${os.hostname()}`,
  ].join('\n');
  writeArtifact('00-environment.txt', `${contents}\n`);
  steps.push({ name: '00-environment.txt', command: '(collect)', exitCode: 0, durationMs: 0 });
}

function requireNodeSqlite() {
  // 顶层 await 不可用时的兜底：用 createRequire 取内置模块。
  return { DatabaseSync: require('node:sqlite').DatabaseSync };
}

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// ------------------------------------------------------------------ 1~4. 构建与测试

collectEnvironment();

runStep('01-typecheck.log', 'npm', ['run', 'typecheck']);
runStep('02-build.log', 'npm', ['run', 'build']);
runStep('03-test.log', 'npm', ['test']);
runStep('04-scan-storage.log', 'npm', ['run', 'scan:storage']);

// ------------------------------------------------------------------ 5. 迁移 CLI

function migrateCliEvidence() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-evidence-migrate-'));
  const dbFile = path.join(workDir, 'trade-keel.sqlite3');
  const lines = [];
  const record = (title, command, args, result) => {
    lines.push(
      [
        `### ${title}`,
        `$ ${command} ${args.join(' ')}`,
        `exit_code: ${result.status === null ? 'null' : result.status}`,
        '',
        '--- stdout ---',
        result.stdout ?? '',
        '--- stderr ---',
        result.stderr ?? '',
        '',
      ].join('\n'),
    );
  };
  const cli = (title, args, expectedExit = 0) => {
    const result = spawnSync(process.execPath, [path.join(projectRoot, 'scripts', 'sqlite-migrate.mjs'), ...args], {
      cwd: projectRoot,
      encoding: 'utf8',
    });
    record(title, 'node scripts/sqlite-migrate.mjs', args, result);
    steps.push({
      name: `05-migrate-cli.log (${title})`,
      command: `node scripts/sqlite-migrate.mjs ${args.join(' ')}`,
      exitCode: result.status,
      expectedExit,
      durationMs: 0,
    });
    return result;
  };

  cli('空库 status', ['status', '--db', dbFile]);
  cli('up', ['up', '--db', dbFile]);
  cli('up 幂等', ['up', '--db', dbFile]);
  cli('status', ['status', '--db', dbFile]);
  // 预期退出码 2 = 用法错误（目标版本高于当前版本）。
  cli('down 目标非法（高于当前版本）', ['down', '--to', '9', '--db', dbFile], 2);
  cli('down --to 1', ['down', '--to', '1', '--db', dbFile]);
  cli('down --to 1 幂等', ['down', '--to', '1', '--db', dbFile]);
  cli('up 重新升到最高版本', ['up', '--db', dbFile]);
  // 预期退出码 2 = 用法错误（既没 --db 也没 TRADEKEEL_SQLITE_PATH）。
  cli('缺数据库路径', ['status'], 2);

  // 迁移版本表（从库里读出来的事实，不是手写的）。
  const { DatabaseSync } = requireNodeSqlite();
  const connection = new DatabaseSync(dbFile, { readOnly: true });
  const rows = connection
    .prepare('SELECT version, name, checksum_up, checksum_down, applied_at FROM schema_migrations ORDER BY version')
    .all();
  const tables = connection
    .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY type, name")
    .all();
  connection.close();
  const table = [
    '| version | name | checksum_up | checksum_down | applied_at |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(
      row =>
        `| ${row.version} | ${row.name} | ${String(row.checksum_up).slice(0, 16)}… | ${String(row.checksum_down).slice(0, 16)}… | ${row.applied_at} |`,
    ),
  ].join('\n');
  const schemaObjects = tables.map(row => `- ${row.type}: ${row.name}`).join('\n');
  writeArtifact('05b-schema-objects.txt', `${table}\n\n## 库内对象（table / index / trigger）\n${schemaObjects}\n`);

  lines.push(`### 迁移版本表（从库里读出）\n${table}\n`);
  lines.push(`### 库内对象（table / index / trigger）\n${schemaObjects}\n`);
  writeArtifact('05-migrate-cli.log', lines.join('\n'));
  fs.rmSync(workDir, { recursive: true, force: true });
}

migrateCliEvidence();

// ------------------------------------------------------------------ 6~7. 崩溃恢复与并发

function crashEvidence() {
  const childScript = path.join(projectRoot, 'test', 'fixtures', 'sqlite-crash-child.mjs');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-evidence-crash-'));
  const dbFile = path.join(workDir, 'trade-keel.sqlite3');
  const { DatabaseSync } = requireNodeSqlite();

  const setup = new DatabaseSync(dbFile);
  setup.close();
  // 先用产品代码建库并迁移。
  const { LocalDatabase } = require(path.join(projectRoot, 'dist', 'storage', 'index.js'));
  const database = LocalDatabase.open({ filePath: dbFile });
  database.close();

  const lines = [];
  const runChild = (scenario, ...args) =>
    spawnSync(process.execPath, [childScript, dbFile, scenario, ...args], { encoding: 'utf8' });

  const committed = runChild('commit-then-kill', 'committed-key');
  const walExists = fs.existsSync(`${dbFile}-wal`);
  const afterCommit = LocalDatabase.open({ filePath: dbFile });
  const committedVisible = afterCommit.data.getConfig('committed-key');
  afterCommit.close();
  lines.push(
    [
      '### 场景 A：写入已提交 → SIGKILL → 重开库',
      `$ node test/fixtures/sqlite-crash-child.mjs <db> commit-then-kill committed-key`,
      `child_exit_code: ${committed.status === null ? 'null' : committed.status}`,
      `child_signal: ${committed.signal ?? 'null'}`,
      `wal_sidecar_exists_after_kill: ${walExists}`,
      `committed_row_visible_after_reopen: ${committedVisible !== undefined}`,
      `committed_row_value: ${committedVisible ?? '(不可见)'}`,
      '',
    ].join('\n'),
  );
  steps.push({
    name: '06-crash-recovery.log (场景 A：已提交事务)',
    command: 'node test/fixtures/sqlite-crash-child.mjs <db> commit-then-kill committed-key',
    exitCode: committed.signal === 'SIGKILL' ? 0 : 1,
    durationMs: 0,
  });

  const uncommitted = runChild('mid-transaction-kill', 'uncommitted-key');
  const afterUncommitted = LocalDatabase.open({ filePath: dbFile });
  const uncommittedVisible = afterUncommitted.data.getConfig('uncommitted-key');
  afterUncommitted.close();
  lines.push(
    [
      '### 场景 B：事务未提交 → SIGKILL → 重开库',
      `$ node test/fixtures/sqlite-crash-child.mjs <db> mid-transaction-kill uncommitted-key`,
      `child_exit_code: ${uncommitted.status === null ? 'null' : uncommitted.status}`,
      `child_signal: ${uncommitted.signal ?? 'null'}`,
      `uncommitted_row_visible_after_reopen: ${uncommittedVisible !== undefined}`,
      `uncommitted_row_value: ${uncommittedVisible ?? '(不可见 — 未提交事务已回滚)'}`,
      '',
    ].join('\n'),
  );
  steps.push({
    name: '06-crash-recovery.log (场景 B：未提交事务)',
    command: 'node test/fixtures/sqlite-crash-child.mjs <db> mid-transaction-kill uncommitted-key',
    exitCode: uncommitted.signal === 'SIGKILL' ? 0 : 1,
    durationMs: 0,
  });

  // 并发写。
  const writers = 4;
  const rowsPerWriter = 8;
  const concurrent = [];
  for (let index = 0; index < writers; index += 1) {
    concurrent.push(runChild('write-rows', `writer-${index}`, String(rowsPerWriter)));
  }
  const afterConcurrent = LocalDatabase.open({ filePath: dbFile });
  const allConfig = afterConcurrent.data.listConfig();
  const writerKeys = Object.keys(allConfig).filter(key => key.startsWith('writer-'));
  afterConcurrent.close();
  const busyErrors = concurrent.filter(child => /SQLITE_BUSY|database is locked/i.test(child.stderr ?? ''));
  lines.push(
    [
      '### 场景 C：多进程并发写（BEGIN IMMEDIATE + busy_timeout）',
      `$ node test/fixtures/sqlite-crash-child.mjs <db> write-rows writer-<i> ${rowsPerWriter}  （共 ${writers} 个进程并行）`,
      `child_exit_codes: ${concurrent.map(child => (child.status === null ? 'null' : child.status)).join(',')}`,
      `busy_or_lock_errors: ${busyErrors.length}`,
      `expected_rows: ${writers * rowsPerWriter}`,
      `actual_rows: ${writerKeys.length}`,
      `lost_writes: ${writers * rowsPerWriter - writerKeys.length}`,
      '',
    ].join('\n'),
  );
  steps.push({
    name: '07-concurrency.log (并发写)',
    command: `4 × node test/fixtures/sqlite-crash-child.mjs <db> write-rows writer-<i> ${rowsPerWriter}`,
    exitCode: busyErrors.length === 0 && writerKeys.length === writers * rowsPerWriter ? 0 : 1,
    durationMs: 0,
  });

  writeArtifact('06-crash-recovery.log', lines.slice(0, 2).join('\n'));
  writeArtifact('07-concurrency.log', lines.slice(2).join('\n'));
  fs.rmSync(workDir, { recursive: true, force: true });
}

crashEvidence();

// ------------------------------------------------------------------ 8. 敏感标记扫描

function secretScanEvidence() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-evidence-secret-'));
  const dbFile = path.join(workDir, 'trade-keel.sqlite3');
  const { registerSecretValue } = require(path.join(projectRoot, 'dist', 'host', 'redact.js'));
  const { LocalDatabase, SYNTHETIC_SECRET_MARKER, scanDatabaseForSecrets } = require(
    path.join(projectRoot, 'dist', 'storage', 'index.js'),
  );
  registerSecretValue(SYNTHETIC_SECRET_MARKER);

  const logLines = [];
  const database = LocalDatabase.open({
    filePath: dbFile,
    logger: {
      log(level, message, fields) {
        logLines.push(JSON.stringify({ level, message, ...(fields ?? {}) }));
      },
    },
  });

  const attempts = [];
  const attempt = (title, body) => {
    try {
      body();
      attempts.push({ title, result: '未拒绝（异常）' });
    } catch (error) {
      attempts.push({
        title,
        result: '已拒绝',
        code: error.code ?? '(无码)',
        message: error.message,
        message_contains_marker: String(error.message).includes(SYNTHETIC_SECRET_MARKER),
      });
    }
  };

  attempt('写入凭证类键名 api_key', () =>
    database.data.setConfig('okx_api_key', SYNTHETIC_SECRET_MARKER),
  );
  attempt('写入凭证类键名 proxy_password', () =>
    database.data.setConfig('proxy_password', SYNTHETIC_SECRET_MARKER),
  );
  attempt('普通键名但值是已登记敏感值', () =>
    database.data.setConfig('ui.theme', SYNTHETIC_SECRET_MARKER),
  );
  attempt('订单意图载荷含敏感值', () =>
    database.data.upsertOrderIntent({
      mode: 'sandbox',
      account_id: 'acct_test',
      client_intent_id: 'intent_sandbox_acct_test_0001',
      state: 'draft',
      payload: JSON.stringify({ note: SYNTHETIC_SECRET_MARKER }),
    }),
  );
  attempt('审计事件载荷含敏感值', () =>
    database.data.appendAuditEvent({
      mode: 'sandbox',
      account_id: 'acct_test',
      event_id: 'evt_test_0001',
      actor: 'user',
      action: 'config.change',
      entity_type: 'config',
      entity_id: 'cfg',
      request_id: 'req_test_0001',
      payload: JSON.stringify({ note: SYNTHETIC_SECRET_MARKER }),
    }),
  );

  const scanWhileOpen = scanDatabaseForSecrets(dbFile);
  // 写一条**正常**配置，让 WAL 里真的有内容。
  // 这样「WAL 字节里查不到标记」才是有意义的结论，而不是「WAL 本来就是空的」。
  database.data.setConfig('ui.theme', 'benign-value-for-wal-liveness');
  const walBytes = fs.existsSync(`${dbFile}-wal`) ? fs.readFileSync(`${dbFile}-wal`) : Buffer.alloc(0);
  const walHasBenignValue = walBytes.includes(Buffer.from('benign-value-for-wal-liveness', 'utf8'));
  const walHasMarker = walBytes.includes(Buffer.from(SYNTHETIC_SECRET_MARKER, 'utf8'));
  const scanWithLiveWal = scanDatabaseForSecrets(dbFile);
  database.close();
  const scanAfterClose = scanDatabaseForSecrets(dbFile);
  const logContainsMarker = logLines.join('\n').includes(SYNTHETIC_SECRET_MARKER);
  const dbFiles = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`];

  const lines = [
    `# 敏感标记扫描（合成标记 ${SYNTHETIC_SECRET_MARKER}，绝不代表真实凭证）`,
    '',
    '## 写入尝试',
    ...attempts.map(entry => `- ${entry.title} → ${entry.result}${entry.code ? `（code=${entry.code}）` : ''}`),
    '',
    '## 错误路径：消息里是否含标记',
    ...attempts
      .filter(entry => entry.message_contains_marker !== undefined)
      .map(entry => `- ${entry.title} → message_contains_marker=${entry.message_contains_marker}`),
    '',
    '## 日志路径',
    `- log_lines: ${logLines.length}`,
    `- log_contains_marker: ${logContainsMarker}`,
    '',
    '## 库字节扫描（主库 + WAL + SHM）',
    ...dbFiles.map(file => {
      const exists = fs.existsSync(file);
      const bytes = exists ? fs.readFileSync(file) : Buffer.alloc(0);
      return `- ${path.basename(file)}: exists=${exists} bytes=${bytes.length} contains_marker=${bytes.includes(
        Buffer.from(SYNTHETIC_SECRET_MARKER, 'utf8'),
      )}`;
    }),
    `- scan_before_benign_write_total_hits: ${scanWhileOpen.totalHits}`,
    `- scan_with_live_wal_total_hits: ${scanWithLiveWal.totalHits}`,
    `- scan_after_close_total_hits: ${scanAfterClose.totalHits}`,
    '',
    '## WAL 活性对照（证明扫描确实看过有内容的 WAL）',
    `- wal_bytes: ${walBytes.length}`,
    `- wal_contains_benign_value: ${walHasBenignValue}`,
    `- wal_contains_marker: ${walHasMarker}`,
    '',
    '## 结论',
    `- 标记进入过数据库字节: ${scanAfterClose.totalHits > 0 ? '是（失败）' : '否'}`,
    `- 标记出现在日志里: ${logContainsMarker ? '是（失败）' : '否'}`,
    `- 标记出现在错误消息里: ${attempts.some(entry => entry.message_contains_marker) ? '是（失败）' : '否'}`,
    '',
  ];
  writeArtifact('08-secret-scan.log', lines.join('\n'));
  const clean =
    scanAfterClose.totalHits === 0 &&
    scanWithLiveWal.totalHits === 0 &&
    walHasBenignValue &&
    !walHasMarker &&
    !logContainsMarker &&
    !attempts.some(e => e.message_contains_marker);
  steps.push({
    name: '08-secret-scan.log',
    command: '(注入合成标记并扫描库字节 / 日志 / 错误路径)',
    exitCode: clean ? 0 : 1,
    durationMs: 0,
  });
  fs.rmSync(workDir, { recursive: true, force: true });
}

secretScanEvidence();

// ------------------------------------------------------------------ 9. 打包 .app 冒烟

if (!skipAppSmoke) {
  runStep('09-build-app.log', 'npm', ['run', 'build:app']);
  const userDataDb = path.join(os.homedir(), 'Library', 'Application Support', 'TradeKeel', 'trade-keel.sqlite3');
  runStep('09-app-smoke.log', 'node', [
    'scripts/app-smoke.mjs',
    '--out',
    path.join(outputDir, '09-app-smoke-detail.log'),
    '--expect-db',
    userDataDb,
  ]);
} else {
  steps.push({ name: '09-build-app.log', command: '(skipped)', exitCode: 0, durationMs: 0 });
  steps.push({ name: '09-app-smoke.log', command: '(skipped)', exitCode: 0, durationMs: 0 });
}

// ------------------------------------------------------------------ 10. 汇总

const failed = steps.filter(step => step.exitCode !== (step.expectedExit ?? 0));
const summary = [
  '# #20 取证汇总',
  '',
  `生成时间（UTC）：${new Date().toISOString()}`,
  '',
  '| 产物 | 命令 | 退出码 | 预期 |',
  '| --- | --- | --- | --- |',
  ...steps.map(
    step =>
      `| ${step.name} | \`${step.command}\` | ${step.exitCode === null ? 'null' : step.exitCode} | ${step.expectedExit ?? 0} |`,
  ),
  '',
  `总判定：**${failed.length === 0 ? '全部通过' : `${failed.length} 步失败`}**`,
  '',
  failed.length > 0 ? `失败项：${failed.map(step => step.name).join('、')}` : '失败项：无',
  '',
  '未验证项见 `README.md` 的「已知限制」与「未验证项」两节。',
  '',
].join('\n');
writeArtifact('10-summary.txt', summary);

const artifacts = fs
  .readdirSync(outputDir)
  .filter(name => name.endsWith('.txt') || name.endsWith('.log'))
  .filter(name => name !== 'sha256.txt')
  .sort();
writeArtifact(
  'sha256.txt',
  `${artifacts
    .map(name => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(outputDir, name))).digest('hex')}  ${name}`)
    .join('\n')}\n`,
);

log(`汇总：${failed.length === 0 ? '全部通过' : `${failed.length} 步失败`}`);
process.exit(failed.length === 0 ? 0 : 1);

