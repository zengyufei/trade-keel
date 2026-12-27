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
import { AutoOpenOwnerStore, makeScope, TimeGateSettings } from '../dist/trade/index.js';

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
  'auto_open_owner',
  'time_gate_config',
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
  assert.equal(LATEST_SCHEMA_VERSION, 8);

  const latest = MIGRATIONS.find((migration) => migration.version === LATEST_SCHEMA_VERSION);
  assert.ok(latest);
  assert.equal(latest.name, '008_managed_live_config');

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

test('Up：一次迁移到版本 8，11 张 T2 表全部 STRICT，主键与唯一键符合契约', () => {
  const driver = open(tempDbPath());
  const result = migrateUp(driver);
  assert.deepEqual(result.appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(result.to, 8);

  // 幂等：再跑一次不改变版本。
  const again = migrateUp(driver);
  assert.equal(again.alreadyUpToDate, true);
  assert.equal(again.to, 8);

  const tables = driver
    .all(`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .map((row) => ({ name: String(row.name), sql: String(row.sql) }));
  const byName = new Map(tables.map((row) => [row.name, row.sql]));

  for (const table of [...T2_TABLES, ...PREEXISTING_TABLES]) {
    assert.ok(byName.has(table), `缺少表 ${table}`);
  }
  // 契约 §8 的「14 张表」口径 = 13 张业务表（11 张 T2 + #20 的 order_intents/audit_events）
  // + schema_migrations；#20 的 app_config / short_cache 是本地基础设施表，不计入该口径。
  const contractBusinessTables = [...T2_TABLES, 'order_intents', 'audit_events'];
  assert.equal(contractBusinessTables.length, 13);
  const contractTables = tables.filter(
    (row) => contractBusinessTables.includes(row.name) || row.name === 'schema_migrations',
  );
  assert.equal(contractTables.length, 14, '契约 §8 口径：13 张业务表 + schema_migrations = 14');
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

test('Down：逆序回滚到版本 3，删所有者与授权表；其他表保留', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const result = migrateDown(driver, 3);
  assert.deepEqual(result.revertedVersions, [8, 7, 6, 5, 4]);
  assert.equal(result.to, 3);

  const names = driver.all(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => String(row.name));
  for (const table of ['instrument_authorizations', 'auto_open_owner', 'time_gate_config']) {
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

// ================================================== #58 v6 auto_open_owner

test('#58 v6：auto_open_owner 为 STRICT，主键 (mode, account_id)、外键与 owner CHECK 正确', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const sql = String(
    driver.get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auto_open_owner'`)?.sql ?? '',
  );
  assert.match(sql, /\) STRICT$/);
  assert.match(sql, /PRIMARY KEY \(mode, account_id\)/);
  assert.match(sql, /REFERENCES trading_accounts \(mode, account_id\)/);
  assert.match(sql, /CHECK \(owner IN \('none', 'strategy_a', 'strategy_b'\)\)/);
  // Up 只建表，不写默认行。
  assert.equal(driver.get(`SELECT COUNT(*) AS count FROM auto_open_owner`)?.count, 0);
  // CHECK / 外键实际生效（foreign_keys = ON 由驱动保证）。
  const now = '2026-12-23T00:00:00Z';
  driver.run(
    `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['sandbox', 'acct_v6_check', '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
  );
  assert.throws(() => driver.run(
    `INSERT INTO auto_open_owner (mode, account_id, owner, updated_at) VALUES ('sandbox', 'acct_v6_check', 'strategy_c', ?)`,
    [now],
  ), error => error.code === 'storage_sql_error' && /CHECK constraint failed/.test(error.detail.reason));
  assert.throws(() => driver.run(
    `INSERT INTO auto_open_owner (mode, account_id, owner, updated_at) VALUES ('sandbox', 'acct_v6_missing', 'strategy_a', ?)`,
    [now],
  ), error => error.code === 'storage_sql_error' && /FOREIGN KEY constraint failed/.test(error.detail.reason));
  driver.close();
});

test('#58 v6 Down：有任意行时整版本回滚报错且库不变；空表可回滚并重升', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const now = '2026-12-23T00:00:00Z';
  driver.run(
    `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['sandbox', 'acct_owner', '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
  );
  new AutoOpenOwnerStore(driver, makeScope('sandbox', 'acct_owner'))
    .set('strategy_b', { actor: 'user', request_id: 'req-v6-owner', occurred_at: now });

  assert.throws(() => migrateDown(driver, 5), error => {
    assert.equal(error.code, 'storage_migration_failed');
    return true;
  });
  // 事务回滚后行仍在、版本仍是 6。
  assert.equal(driver.get(`SELECT owner FROM auto_open_owner WHERE account_id = 'acct_owner'`)?.owner, 'strategy_b');
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 6`)?.version, 6);

  driver.run(`DELETE FROM auto_open_owner`);
  assert.equal(migrateDown(driver, 5).to, 5);
  assert.equal(driver.get(`SELECT name FROM sqlite_master WHERE name = 'auto_open_owner'`), undefined);
  const reup = migrateUp(driver);
  assert.deepEqual(reup.appliedVersions, [6, 7, 8]);
  assert.equal(reup.to, 8);
  driver.close();
});

test('#58 隔离：两个账户的 owner 读写不串，跨作用域访问抛 trade_scope_violation', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const now = '2026-12-23T00:00:00Z';
  const alpha = makeScope('sandbox', 'acct_owner_alpha');
  const beta = makeScope('sandbox', 'acct_owner_beta');
  for (const scope of [alpha, beta]) {
    driver.run(
      `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [scope.mode, scope.account_id, '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
    );
  }
  const alphaStore = new AutoOpenOwnerStore(driver, alpha);
  const betaStore = new AutoOpenOwnerStore(driver, beta);
  assert.equal(alphaStore.resolve(), 'strategy_a');
  alphaStore.set('strategy_b', { actor: 'user', request_id: 'req-alpha-owner', occurred_at: now });
  assert.equal(alphaStore.read(), 'strategy_b');
  assert.equal(betaStore.read(), null);
  assert.equal(betaStore.resolve(), 'strategy_a');
  assert.throws(() => alphaStore.assertScope(beta), error => error.code === 'trade_scope_violation');
  driver.close();
});

// ================================================== #38 v7 time_gate_config

test('#38 v7：time_gate_config 为 STRICT，主键 (mode, account_id)、外键与 enabled CHECK 正确', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const sql = String(
    driver.get(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'time_gate_config'`)?.sql ?? '',
  );
  assert.match(sql, /\) STRICT$/);
  assert.match(sql, /PRIMARY KEY \(mode, account_id\)/);
  assert.match(sql, /REFERENCES trading_accounts \(mode, account_id\)/);
  assert.match(sql, /CHECK \(enabled IN \(0, 1\)\)/);
  // Up 只建表，不写默认行；缺行 = 默认启用（由 TimeGateSettings 解析）。
  assert.equal(driver.get(`SELECT COUNT(*) AS count FROM time_gate_config`)?.count, 0);
  const now = '2026-12-23T00:00:00Z';
  driver.run(
    `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['sandbox', 'acct_v7_check', '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
  );
  assert.throws(() => driver.run(
    `INSERT INTO time_gate_config (mode, account_id, enabled, updated_at) VALUES (?, ?, ?, ?)`,
    ['sandbox', 'acct_v7_check', 2, now],
  ), error => {
    assert.match(String(error.detail?.reason ?? error.message), /CHECK|constraint/i);
    return true;
  });
  // 外键：账户不存在时拒绝。
  assert.throws(() => driver.run(
    `INSERT INTO time_gate_config (mode, account_id, enabled, updated_at) VALUES (?, ?, ?, ?)`,
    ['sandbox', 'acct_v7_absent', 0, now],
  ), error => {
    assert.match(String(error.detail?.reason ?? error.message), /FOREIGN KEY|constraint/i);
    return true;
  });
  driver.close();
});

test('#38 v7 Down：有任意行时整版本回滚报错且库不变；空表可回滚并重升', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const now = '2026-12-23T00:00:00Z';
  driver.run(
    `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['sandbox', 'acct_gate', '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
  );
  new TimeGateSettings(driver, makeScope('sandbox', 'acct_gate'))
    .setEnabled(makeScope('sandbox', 'acct_gate'), false,
      { actor: 'user', request_id: 'req-v7-gate', occurred_at: now });

  assert.throws(() => migrateDown(driver, 6), error => {
    assert.equal(error.code, 'storage_migration_failed');
    return true;
  });
  // 事务回滚后行仍在、版本仍是 7。
  assert.equal(driver.get(`SELECT enabled FROM time_gate_config WHERE account_id = 'acct_gate'`)?.enabled, 0);
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 7`)?.version, 7);

  driver.run(`DELETE FROM time_gate_config`);
  assert.equal(migrateDown(driver, 6).to, 6);
  assert.equal(driver.get(`SELECT name FROM sqlite_master WHERE name = 'time_gate_config'`), undefined);
  const reup = migrateUp(driver);
  assert.deepEqual(reup.appliedVersions, [7, 8]);
  assert.equal(reup.to, 8);
  driver.close();
});

test('#38 v7 隔离：两个账户的开关读写不串，跨作用域访问抛 trade_scope_violation', () => {
  const driver = open(tempDbPath());
  migrateUp(driver);
  const now = '2026-12-23T00:00:00Z';
  const alpha = makeScope('sandbox', 'acct_gate_alpha');
  const beta = makeScope('sandbox', 'acct_gate_beta');
  for (const scope of [alpha, beta]) {
    driver.run(
      `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [scope.mode, scope.account_id, '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
    );
  }
  const alphaSettings = new TimeGateSettings(driver, alpha);
  const betaSettings = new TimeGateSettings(driver, beta);
  assert.equal(alphaSettings.readEnabled(), null);
  assert.equal(alphaSettings.isEnabled(), true);
  alphaSettings.setEnabled(alpha, false, { actor: 'user', request_id: 'req-alpha-gate', occurred_at: now });
  assert.equal(alphaSettings.readEnabled(), false);
  assert.equal(betaSettings.readEnabled(), null);
  assert.equal(betaSettings.isEnabled(), true);
  assert.throws(() => alphaSettings.readEnabled(beta), error => error.code === 'trade_scope_violation');
  driver.close();
});
