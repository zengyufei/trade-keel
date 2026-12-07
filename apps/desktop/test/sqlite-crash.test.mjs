/**
 * 崩溃恢复与并发写测试（需要子进程）。
 *
 * 覆盖：
 * - `SIGKILL` 后**已提交**事务必须可见；
 * - `SIGKILL` 后**未提交**事务必须不可见（SQLite 回滚未提交事务）；
 * - WAL 边车文件存在时重开库能正确恢复；
 * - 多进程并发写（`BEGIN IMMEDIATE` + `busy_timeout`）不丢写。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { LocalDatabase } from '../dist/storage/index.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const childScript = path.join(testDir, 'fixtures', 'sqlite-crash-child.mjs');

const tempDirs = [];

function makeTempDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-crash-'));
  tempDirs.push(directory);
  return directory;
}

function dbPathIn(directory) {
  return path.join(directory, 'trade-keel.sqlite3');
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** 跑一次子进程，等它退出，返回 { code, signal }。 */
function runChild(dbPath, scenario, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript, dbPath, scenario, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test('崩溃恢复：SIGKILL 后已提交事务可见', async () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  // 先建库并迁移（子进程只做写入，不做迁移）。
  const setup = LocalDatabase.open({ filePath: file });
  setup.close();

  const result = await runChild(file, 'commit-then-kill', 'committed-key');
  assert.equal(result.signal, 'SIGKILL', `子进程应被 SIGKILL 杀掉，实际 signal=${result.signal}`);
  assert.ok(fs.existsSync(`${file}.marker`), '子进程应已到达崩溃点');
  // 崩溃瞬间 WAL 边车文件还在（没机会 checkpoint）。
  assert.ok(fs.existsSync(`${file}-wal`), '崩溃后 WAL 边车文件应仍存在');

  // 重开库：已提交事务必须可见。
  const database = LocalDatabase.open({ filePath: file });
  assert.equal(database.data.getConfig('committed-key'), 'committed-value');
  database.close();
});

test('崩溃恢复：SIGKILL 后未提交事务不可见', async () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const setup = LocalDatabase.open({ filePath: file });
  setup.close();

  const result = await runChild(file, 'mid-transaction-kill', 'uncommitted-key');
  assert.equal(result.signal, 'SIGKILL', `子进程应被 SIGKILL 杀掉，实际 signal=${result.signal}`);
  assert.ok(fs.existsSync(`${file}.marker`), '子进程应已到达崩溃点');

  // 重开库：未提交事务必须被回滚，不可见。
  const database = LocalDatabase.open({ filePath: file });
  assert.equal(database.data.getConfig('uncommitted-key'), undefined);
  // 已提交的其它内容不受影响。
  database.data.setConfig('after-recovery', 'ok');
  assert.equal(database.data.getConfig('after-recovery'), 'ok');
  database.close();
});

test('崩溃恢复：未提交事务的写锁在重开后已释放', async () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const setup = LocalDatabase.open({ filePath: file });
  setup.close();

  await runChild(file, 'mid-transaction-kill', 'lock-key');

  // 重开后立刻写：不应被残留的写锁挡住（否则说明 WAL 恢复失败）。
  const database = LocalDatabase.open({ filePath: file });
  database.data.writeTransaction(() => {
    database.data.setConfig('lock-key', 'written-after-recovery');
  });
  assert.equal(database.data.getConfig('lock-key'), 'written-after-recovery');
  database.close();
});

test('并发写：多进程同时写，全部行都在且不丢写', async () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const setup = LocalDatabase.open({ filePath: file });
  setup.close();

  const writers = 4;
  const rowsPerWriter = 8;
  const results = await Promise.all(
    Array.from({ length: writers }, (_unused, index) =>
      runChild(file, 'write-rows', `writer-${index}`, String(rowsPerWriter)),
    ),
  );

  for (const [index, result] of results.entries()) {
    assert.equal(result.code, 0, `写进程 ${index} 应正常退出：${result.stderr}`);
    assert.ok(!/SQLITE_BUSY|database is locked/i.test(result.stderr), `写进程 ${index} 不应出现锁冲突`);
  }

  const database = LocalDatabase.open({ filePath: file });
  const all = database.data.listConfig();
  assert.equal(Object.keys(all).length, writers * rowsPerWriter);
  for (let index = 0; index < writers; index += 1) {
    for (let row = 0; row < rowsPerWriter; row += 1) {
      assert.equal(all[`writer-${index}-${row}`], `value-${row}`);
    }
  }
  database.close();
});

