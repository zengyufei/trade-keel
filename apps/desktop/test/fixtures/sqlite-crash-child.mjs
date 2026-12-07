/**
 * 崩溃恢复与并发写的子进程助手。
 *
 * 场景：
 * - `commit-then-kill <key>`：写一条**已提交**记录后立刻 `SIGKILL` 自己（不关库）。
 *   期望：重开库后该记录**可见**。
 * - `mid-transaction-kill <key>`：`BEGIN IMMEDIATE` + 插入后**不提交**就 `SIGKILL` 自己。
 *   期望：重开库后该记录**不可见**（未提交事务必须回滚）。
 * - `write-rows <prefix> <count>`：连续 `<count>` 个独立事务各写一行，正常退出。
 *   期望：所有行都在（并发写不丢写）。
 *
 * 用法：`node test/fixtures/sqlite-crash-child.mjs <dbPath> <scenario> [args...]`
 * 退出码：`0` 正常结束；被 SIGKILL 时退出码为 `null` 且 `signal === 'SIGKILL'`。
 */

import fs from 'node:fs';
import process from 'node:process';

import { SqliteDriver } from '../../dist/storage/index.js';

const [dbPath, scenario, ...rest] = process.argv.slice(2);

if (!dbPath || !scenario) {
  process.stderr.write('用法：sqlite-crash-child.mjs <dbPath> <scenario> [args...]\n');
  process.exit(2);
}

function nowIso() {
  return new Date().toISOString();
}

/** 同步写标记文件，确保父进程知道子进程已经到达崩溃点。 */
function writeMarker(text) {
  fs.writeFileSync(`${dbPath}.marker`, text);
}

function killSelf() {
  writeMarker('about-to-kill');
  // SIGKILL 不可捕获：进程立刻消失，模拟崩溃 / 掉电前的瞬间。
  process.kill(process.pid, 'SIGKILL');
}

function openDriver() {
  const driver = new SqliteDriver({ filePath: dbPath });
  driver.open();
  return driver;
}

function insertConfig(driver, key, value) {
  driver.run(
    `INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, nowIso()],
  );
}

if (scenario === 'commit-then-kill') {
  const key = rest[0];
  const driver = openDriver();
  driver.writeTransaction(() => {
    insertConfig(driver, key, 'committed-value');
  });
  // 已提交：不关库，直接 SIGKILL。
  killSelf();
} else if (scenario === 'mid-transaction-kill') {
  const key = rest[0];
  const driver = openDriver();
  driver.exec('BEGIN IMMEDIATE');
  insertConfig(driver, key, 'uncommitted-value');
  // 未提交：事务还开着就 SIGKILL。
  killSelf();
} else if (scenario === 'write-rows') {
  const prefix = rest[0];
  const count = Number(rest[1]);
  const driver = openDriver();
  for (let index = 0; index < count; index += 1) {
    // 每个事务单独提交：制造真实的写锁竞争。
    driver.writeTransaction(() => {
      insertConfig(driver, `${prefix}-${index}`, `value-${index}`);
    });
  }
  driver.close();
  writeMarker(`wrote-${count}`);
  process.exit(0);
} else {
  process.stderr.write(`未知场景 ${scenario}\n`);
  process.exit(2);
}

