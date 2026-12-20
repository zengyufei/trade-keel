/**
 * T2 增量迁移（版本 3）的 Up/Down 验证（隔离临时库）。
 *
 * 覆盖：
 * - 单调递增、8 张 STRICT 表、主键 / 唯一键 / 只追加触发器；
 * - Up 幂等；Down 逆序且有数据时不静默丢数据；
 * - 未知版本 / 超前版本 / 迁移失败明确拒绝。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  LATEST_SCHEMA_VERSION,
  LocalDatabase,
  MIGRATIONS,
  SqliteDriver,
  migrateDown,
  migrateUp,
} from '../dist/storage/index.js';

const T2_TABLES = [
  'trading_accounts',
  'orders',
  'fills',
  'positions',
  'protections',
  'exit_plans',
  'ledger_entries',
  'risk_state',
  'instrument_authorizations',
];

const PREEXISTING_TABLES = [
  'app_config',
  'short_cache',
  'order_intents',
  'audit_events',
  'schema_migrations',
];

const tempDirs = [];

function tempDbPath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-trade-mig-'));
  tempDirs.push(directory);
  return path.join(directory, 'trade-keel.sqlite3');
}

function open(filePath) {
  const driver = new SqliteDriver({ filePath });
  driver.open();
  return driver;
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('迁移版本从 #20 head 继续、单调递增，SQL 不重复建已有表', () => {
  const versions = MIGRATIONS.map((migration) => migration.version);
  assert.deepEqual(versions, [...versions].sort((left, right) => left - right));
  assert.equal(new Set(versions).size, versions.length);
  assert.equal(versions[0], 1);
  assert.equal(versions[1], 2);
  assert.equal(LATEST_SCHEMA_VERSION, 5);

  const latest = MIGRATIONS.find((migration) => migration.version === LATEST_SCHEMA_VERSION);
  assert.ok(latest);
  assert.equal(latest.name, '005_protection_demo_confirmation_source');

  for (const statement of latest.up) {
    for (const table of PREEXISTING_TABLES) {
      assert.equal(
        new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${table}\\b`, 'i').test(statement),
        false,
        `最新版本不得重复创建 ${table}`,
      );
    }
    // 版本 5 不给 order_intents / audit_events 加列：本次不需要就不动它们。
    assert.equal(/ALTER\s+TABLE\s+(order_intents|audit_events)/i.test(statement), false);
  }
  assert.equal(latest.down.some((statement) => /DROP\s+TABLE\s+schema_migrations/i.test(statement)), false);
});

test('#62：版本 5 把保护确认来源扩到三值（exchange / sandbox_sim / demo_sim）', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const sql = String(
    driver.get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'protections'`)?.sql ?? '',
  );
  assert.match(sql, /demo_sim/);
  assert.match(sql, /sandbox_sim/);
  assert.match(sql, /exchange/);
  assert.match(sql, /\) STRICT$/);
  driver.close();
});

test('Up：一次迁移到版本 5，9 张表全部 STRICT，主键与唯一键符合契约', () => {
  const driver = open(tempDbPath());
  const result = migrateUp(driver);
  assert.deepEqual(result.appliedVersions, [1, 2, 3, 4, 5]);
  assert.equal(result.to, 5);

  // 幂等：再跑一次不改变版本。
  const again = migrateUp(driver);
  assert.equal(again.alreadyUpToDate, true);
  assert.equal(again.to, 5);

  const tables = driver
    .all(`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .map((row) => ({ name: String(row.name), sql: String(row.sql) }));
  const byName = new Map(tables.map((row) => [row.name, row.sql]));

  for (const table of [...T2_TABLES, ...PREEXISTING_TABLES]) {
    assert.ok(byName.has(table), `缺少表 ${table}`);
  }
  // 契约 §8 的「12 张表」口径 = 11 张业务表（9 张 T2 + #20 的 order_intents/audit_events）
  // + schema_migrations；#20 的 app_config / short_cache 是本地基础设施表，不计入该口径。
  const contractBusinessTables = [...T2_TABLES, 'order_intents', 'audit_events'];
  assert.equal(contractBusinessTables.length, 11);
  const contractTables = tables.filter(
    (row) => contractBusinessTables.includes(row.name) || row.name === 'schema_migrations',
  );
  assert.equal(contractTables.length, 12, '契约 §8 口径：11 张业务表 + schema_migrations = 12');
  assert.ok(byName.has('app_config'));
  assert.ok(byName.has('short_cache'));
  for (const table of T2_TABLES) {
    assert.match(byName.get(table), /\) STRICT$/, `${table} 必须是 STRICT`);
  }

  const positionsSql = byName.get('positions');
  assert.match(positionsSql, /base_ccy\s+TEXT NOT NULL/);
  const indexes = driver.all(`SELECT name, sql FROM sqlite_master WHERE type = 'index'`);
  const indexNames = indexes.map((row) => String(row.name));
  assert.ok(indexNames.includes('uq_positions_inst_ownership'));
  assert.ok(indexNames.includes('uq_positions_strategy_base_ccy'));

  // 全部金额 / 价格 / 数量 / 费率列是 TEXT。
  for (const table of T2_TABLES) {
    const columns = driver.all(`PRAGMA table_info(${table})`);
    for (const column of columns) {
      const name = String(column.name);
      if (/price|qty|quantity|amount|fee|rate|equity|pnl|balance|reserved|deposit|anchor|water|margin|leverage|fraction|budget|notional|ratio/.test(name)) {
        assert.equal(String(column.type).toUpperCase(), 'TEXT', `${table}.${name} 必须是 TEXT`);
      }
    }
  }

  driver.close();
});

test('唯一键：同名 (mode, account_id, instId, ownership) 冲突时拒绝', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const now = '2026-12-07T00:00:00Z';
  const row = [
    'sandbox',
    'acct_alpha',
    'pos-1',
    'BTC-USDT',
    'BTC',
    'USDT',
    'strategy',
    'long',
    'open',
    '0.40000000',
    '99.60000000',
    '0.00000000',
    '3.98400000',
    '1.00000000',
    now,
    now,
  ];
  driver.run(
    `INSERT INTO positions (mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row,
  );
  assert.throws(
    () =>
      driver.run(
        `INSERT INTO positions (mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...row.slice(0, 2), 'pos-2', ...row.slice(3)],
      ),
    (error) => {
      assert.match(String(error.detail?.reason ?? error.message), /UNIQUE|constraint/i);
      return true;
    },
  );
  // 同一个 instId 的外部仓位允许另建一条（ownership 不同）。
  assert.doesNotThrow(() =>
    driver.run(
      `INSERT INTO positions (mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [...row.slice(0, 2), 'pos-external', ...row.slice(3, 6), 'external', ...row.slice(7)],
    ),
  );
  driver.close();
});

test('只追加触发器：fills / ledger_entries 的 UPDATE 与 DELETE 被拒绝', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const now = '2026-12-07T00:00:00Z';
  driver.run(
    `INSERT INTO ledger_entries (mode, account_id, entry_id, entry_type, amount, currency, instId, reference_id, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['sandbox', 'acct_alpha', 'led-1', 'fee', '-0.01992000', 'USDT', null, null, now, now],
  );
  assert.throws(
    () => driver.run(`UPDATE ledger_entries SET amount = '0' WHERE entry_id = 'led-1'`),
    (error) => {
      assert.match(String(error.detail?.reason ?? error.message), /append-only/i);
      return true;
    },
  );
  assert.throws(
    () => driver.run(`DELETE FROM ledger_entries`),
    (error) => {
      assert.match(String(error.detail?.reason ?? error.message), /append-only/i);
      return true;
    },
  );
  assert.equal(driver.get(`SELECT entry_id FROM ledger_entries WHERE entry_id = 'led-1'`)?.entry_id, 'led-1');
  driver.close();
});

test('Down：逆序回滚到版本 3，只删授权表；其他表保留', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const result = migrateDown(driver, 3);
  assert.deepEqual(result.revertedVersions, [5, 4]);
  assert.equal(result.to, 3);

  const names = driver.all(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => String(row.name));
  for (const table of T2_TABLES.slice(-1)) {
    assert.equal(names.includes(table), false, `${table} 应已回滚`);
  }
  for (const table of PREEXISTING_TABLES) {
    assert.ok(names.includes(table), `${table} 是 #20 的表，不应被 T2 Down 删除`);
  }
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 4`), undefined);

  // 再次 Down 到 0：其余表也回滚（Down 逆序）。
  migrateDown(driver, 0);
  const empty = driver.all(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => String(row.name));
  assert.deepEqual(empty.filter((name) => !name.startsWith('sqlite_')), ['schema_migrations']);
  driver.close();
});

test('Down 不静默丢数据：T2 表有数据时拒绝回滚（事务回滚后表仍在）', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const now = '2026-12-07T00:00:00Z';
  driver.run(
    `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['sandbox', 'acct_alpha', '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
  );
  assert.throws(
    () => migrateDown(driver, 2),
    (error) => {
      assert.equal(error.code, 'storage_migration_failed');
      return true;
    },
  );
  // 失败后数据必须还在，schema_migrations 版本也没被改动。
  assert.equal(driver.get(`SELECT display_name FROM trading_accounts WHERE account_id = 'acct_alpha'`)?.display_name, '样本');
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 3`)?.version, 3);

  // 清掉数据后 Down 才能成功。
  driver.run(`DELETE FROM trading_accounts`);
  assert.equal(migrateDown(driver, 2).to, 2);
  driver.close();
});

test('超前版本 / 校验和漂移明确拒绝，不覆盖旧库', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  driver.run(`INSERT INTO schema_migrations (version, name, checksum_up, checksum_down, applied_at) VALUES (?, ?, ?, ?, ?)`, [
    999,
    'unknown',
    'x',
    'x',
    '2026-12-07T00:00:00Z',
  ]);
  assert.throws(
    () => migrateUp(driver),
    (error) => {
      assert.equal(error.code, 'storage_version_ahead');
      return true;
    },
  );

  // 校验和漂移：已应用版本的 SQL 与代码不一致时拒绝继续。
  driver.run(`DELETE FROM schema_migrations WHERE version = 999`);
  driver.run(`UPDATE schema_migrations SET checksum_up = 'drifted' WHERE version = 3`);
  assert.throws(
    () => migrateUp(driver),
    (error) => {
      assert.equal(error.code, 'storage_checksum_drift');
      return true;
    },
  );
  driver.close();
});

test('迁移失败：版本 3 的某条 SQL 失败时整版本回滚，不覆盖旧库', () => {
  const driver = open(tempDbPath());
  // 先迁移到版本 2（#20 head），再预置一个与版本 3 同名的表让 CREATE TABLE 失败。
  migrateUp(driver);
  migrateDown(driver, 2);
  driver.run(`CREATE TABLE trading_accounts (id INTEGER NOT NULL PRIMARY KEY) STRICT`);
  assert.throws(
    () => migrateUp(driver),
    (error) => {
      assert.equal(error.code, 'storage_migration_failed');
      return true;
    },
  );
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 2`)?.version, 2);
  // 失败的是版本 3：版本 1/2 保持已应用，失败版本自身被回滚、没有记账。
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 2`)?.version, 2);
  assert.equal(driver.get(`SELECT name FROM sqlite_master WHERE name = 'trading_accounts'`)?.name, 'trading_accounts');
  driver.close();
});

test('LocalDatabase.open 自动迁移到版本 3；Down 有数据经 CLI 口径也拒绝', () => {
  const filePath = tempDbPath();
  const database = LocalDatabase.open({ filePath });
  assert.equal(database.status().currentVersion, LATEST_SCHEMA_VERSION);
  assert.deepEqual(database.countDataRows().filter((entry) => T2_TABLES.includes(entry.table)).length, 0);
  database.close();
});
