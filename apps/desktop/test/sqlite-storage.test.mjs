/**
 * 本机 SQLite 状态层的行为测试（建库 / 迁移 / 事务 / 敏感值 / 短缓存）。
 *
 * 崩溃恢复与并发写在 `sqlite-crash.test.mjs`（需要子进程）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { registerSecretValue } from '../dist/host/redact.js';
import {
  DATABASE_PATH_ENV,
  LATEST_SCHEMA_VERSION,
  LocalDatabase,
  MIGRATIONS,
  resolveDatabaseFilePath,
  scanDatabaseForSecrets,
  SqliteDriver,
  SYNTHETIC_SECRET_MARKER,
} from '../dist/storage/index.js';

const tempDirs = [];

function makeTempDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-sqlite-'));
  tempDirs.push(directory);
  return directory;
}

function dbPathIn(directory, name = 'trade-keel.sqlite3') {
  return path.join(directory, name);
}

/** `assert.throws` 不返回被抛出的错误；需要检查错误内容时用这个。 */
function captureError(body) {
  try {
    body();
  } catch (error) {
    return error;
  }
  throw new Error('期望抛出异常，但没有');
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function seedIntent(database, overrides = {}) {
  return database.data.upsertOrderIntent({
    mode: 'sandbox',
    account_id: 'acct_test',
    client_intent_id: 'intent_sandbox_acct_test_0001',
    state: 'draft',
    payload: '{"price":"1.00000000"}',
    ...overrides,
  });
}

function seedAuditEvent(database, overrides = {}) {
  return database.data.appendAuditEvent({
    mode: 'sandbox',
    account_id: 'acct_test',
    event_id: 'evt_test_0001',
    actor: 'user',
    action: 'order_intent.submit',
    entity_type: 'order_intent',
    entity_id: 'intent_sandbox_acct_test_0001',
    request_id: 'req_test_0001',
    occurred_at: '2026-12-10T00:00:00.000Z',
    before_state: null,
    after_state: '{"state":"draft"}',
    ...overrides,
  });
}

// ------------------------------------------------------------------ 建库与打开参数

test('建库：打开即建表 + WAL 生效 + 重开后数据可读回', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);

  const first = LocalDatabase.open({ filePath: file });
  first.data.writeTransaction(() => {
    first.data.setConfig('ui.theme', 'dark');
    seedIntent(first);
    seedAuditEvent(first);
  });
  // WAL 模式的特征：连接存活期间主库旁边有 -wal / -shm 边车文件。
  assert.ok(fs.existsSync(file), '主库文件应存在');
  assert.ok(fs.existsSync(`${file}-wal`), 'WAL 边车文件应存在');
  assert.ok(fs.existsSync(`${file}-shm`), 'SHM 边车文件应存在');
  first.close();

  assert.ok(fs.existsSync(file), '主库文件应存在');

  const second = LocalDatabase.open({ filePath: file });
  assert.equal(second.data.getConfig('ui.theme'), 'dark');
  assert.equal(
    second.data.getOrderIntent('sandbox', 'acct_test', 'intent_sandbox_acct_test_0001')?.state,
    'draft',
  );
  assert.equal(second.data.listAuditEvents('sandbox', 'acct_test').length, 1);
  second.close();
});

test('打开参数：journal_mode=WAL、foreign_keys=ON、busy_timeout=5000、synchronous=FULL', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  const pragmas = database.effectivePragmas();
  assert.equal(String(pragmas.journal_mode).toLowerCase(), 'wal');
  assert.equal(Number(pragmas.foreign_keys), 1);
  assert.equal(Number(pragmas.busy_timeout), 5000);
  // SQLite 的 synchronous 编号：0=OFF 1=NORMAL 2=FULL 3=EXTRA。
  assert.equal(Number(pragmas.synchronous), 2);
  database.close();
});

test('数据库路径：环境变量可覆盖，未覆盖时落在用户数据目录', () => {
  const override = resolveDatabaseFilePath({
    userDataDir: '/tmp/user-data',
    env: { [DATABASE_PATH_ENV]: '/tmp/override/db.sqlite3' },
  });
  assert.equal(override, path.resolve('/tmp/override/db.sqlite3'));

  const fallback = resolveDatabaseFilePath({ userDataDir: '/tmp/user-data', env: {} });
  assert.equal(fallback, path.join('/tmp/user-data', 'trade-keel.sqlite3'));
});

// ------------------------------------------------------------------ 迁移 runner

test('迁移：schema_migrations 记账完整，up 幂等', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });

  const applied = database.appliedMigrations();
  assert.equal(applied.length, MIGRATIONS.length);
  assert.deepEqual(
    applied.map(entry => entry.version),
    MIGRATIONS.map(migration => migration.version),
  );
  for (const entry of applied) {
    assert.match(entry.checksum_up, /^[0-9a-f]{64}$/);
    assert.match(entry.checksum_down, /^[0-9a-f]{64}$/);
    assert.match(entry.applied_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }

  const second = database.migrateUp();
  assert.equal(second.alreadyUpToDate, true);
  assert.deepEqual(second.appliedVersions, []);
  database.close();
});

test('迁移：down 可回退到指定版本，且保留 schema_migrations 记账', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const database = LocalDatabase.open({ filePath: file });
  database.data.setConfig('ui.theme', 'dark');
  assert.equal(database.status().currentVersion, LATEST_SCHEMA_VERSION);

  const down = database.migrateDown(1);
  const expectedReverted = Array.from(
    { length: LATEST_SCHEMA_VERSION - 1 },
    (_, index) => LATEST_SCHEMA_VERSION - index,
  );
  assert.deepEqual(down.revertedVersions, expectedReverted);
  assert.equal(down.to, 1);
  assert.equal(database.status().currentVersion, 1);
  // 版本 2 的表被删掉了，版本 1 的表还在。
  const missingTable = captureError(() => database.data.listOrderIntents('sandbox', 'acct_test'));
  assert.equal(missingTable.code, 'storage_sql_error');
  assert.match(String(missingTable.detail.reason), /no such table/);
  assert.equal(database.data.getConfig('ui.theme'), 'dark');
  assert.equal(database.appliedMigrations().length, 1);

  // 再次回滚到同一版本是幂等 no-op。
  const again = database.migrateDown(1);
  assert.equal(again.alreadyAtVersion, true);
  database.close();
});

test('迁移：down 目标非法时明确报错', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  assert.throws(() => database.migrateDown(-1), error => error.code === 'storage_migration_target_invalid');
  assert.throws(
    () => database.migrateDown(LATEST_SCHEMA_VERSION + 1),
    error => error.code === 'storage_migration_target_invalid',
  );
  database.close();
});

test('迁移：库里版本高于本 runner 认识的最高版本时拒绝继续', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const database = LocalDatabase.open({ filePath: file });
  database.close();

  const driver = new SqliteDriver({ filePath: file });
  driver.open();
  driver.run(
    `INSERT INTO schema_migrations (version, name, checksum_up, checksum_down, applied_at)
     VALUES (?, ?, ?, ?, ?)`,
    [LATEST_SCHEMA_VERSION + 1, 'future_migration', 'x', 'y', new Date().toISOString()],
  );
  driver.close();

  assert.throws(
    () => LocalDatabase.open({ filePath: file }),
    error => error.code === 'storage_version_ahead',
  );
});

test('迁移：库里存在本 runner 不认识的版本时拒绝继续', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const database = LocalDatabase.open({ filePath: file });
  database.close();

  const driver = new SqliteDriver({ filePath: file });
  driver.open();
  // 版本 0 不在迁移清单里（且不高于最高版本），属于「不认识但没超前」。
  driver.run(
    `INSERT INTO schema_migrations (version, name, checksum_up, checksum_down, applied_at)
     VALUES (?, ?, ?, ?, ?)`,
    [0, 'mystery_migration', 'x', 'y', new Date().toISOString()],
  );
  driver.close();

  assert.throws(
    () => LocalDatabase.open({ filePath: file }),
    error => error.code === 'storage_unknown_version',
  );
});

test('迁移：已应用版本的校验和漂移时拒绝继续，不静默覆盖旧库', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const database = LocalDatabase.open({ filePath: file });
  database.close();

  const driver = new SqliteDriver({ filePath: file });
  driver.open();
  driver.run(`UPDATE schema_migrations SET checksum_up = ? WHERE version = 1`, ['drifted-checksum']);
  driver.close();

  assert.throws(
    () => LocalDatabase.open({ filePath: file }),
    error => error.code === 'storage_checksum_drift',
  );

  // 旧库内容没有被覆盖：漂移的记账还在。
  const checker = new SqliteDriver({ filePath: file });
  checker.open();
  const row = checker.get(`SELECT checksum_up FROM schema_migrations WHERE version = 1`);
  assert.equal(String(row?.checksum_up), 'drifted-checksum');
  checker.close();
});

test('迁移：某个版本 DDL 失败时该版本事务回滚并报错，不留下半截 schema', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);

  // 先手工建一张同名表，让版本 1 的 CREATE TABLE app_config 失败。
  const driver = new SqliteDriver({ filePath: file });
  driver.open();
  driver.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  driver.close();

  assert.throws(
    () => LocalDatabase.open({ filePath: file }),
    error => error.code === 'storage_migration_failed',
  );

  const checker = new SqliteDriver({ filePath: file });
  checker.open();
  const applied = checker.all(`SELECT version FROM schema_migrations`);
  assert.equal(applied.length, 0, '失败的版本不得记账');
  checker.close();
});

// ------------------------------------------------------------------ 事务边界

test('事务：多步写入在单事务里整体生效，中途抛错整体回滚', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  const database = LocalDatabase.open({ filePath: file });

  assert.throws(() => {
    database.data.writeTransaction(() => {
      database.data.setConfig('ui.theme', 'light');
      seedIntent(database);
      throw new Error('boom');
    });
  }, /boom/);

  assert.equal(database.data.getConfig('ui.theme'), undefined, '配置写入必须回滚');
  assert.equal(
    database.data.getOrderIntent('sandbox', 'acct_test', 'intent_sandbox_acct_test_0001'),
    undefined,
    '订单意图写入必须回滚',
  );

  // 重开后依然看不到：回滚是持久的。
  database.close();
  const reopened = LocalDatabase.open({ filePath: file });
  assert.equal(reopened.data.getConfig('ui.theme'), undefined);
  reopened.close();
});

test('事务：嵌套事务被拒绝', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  assert.throws(
    () =>
      database.data.writeTransaction(() => {
        database.data.writeTransaction(() => undefined);
      }),
    error => error.code === 'storage_nested_transaction',
  );
  database.close();
});

test('事务：意图与审计事件在同一个事务里提交', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  database.data.writeTransaction(() => {
    seedIntent(database);
    seedAuditEvent(database);
  });
  assert.equal(database.data.listOrderIntents('sandbox', 'acct_test').length, 1);
  assert.equal(database.data.listAuditEvents('sandbox', 'acct_test').length, 1);
  database.close();
});

// ------------------------------------------------------------------ 领域约束

test('隔离：跨模式读写互不可见', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  seedIntent(database, { mode: 'sandbox' });
  seedIntent(database, {
    mode: 'demo',
    client_intent_id: 'intent_demo_acct_test_0001',
  });

  assert.equal(database.data.listOrderIntents('sandbox', 'acct_test').length, 1);
  assert.equal(database.data.listOrderIntents('demo', 'acct_test').length, 1);
  assert.equal(
    database.data.getOrderIntent('demo', 'acct_test', 'intent_sandbox_acct_test_0001'),
    undefined,
  );
  database.close();
});

test('隔离：非法模式与非法 account_id 被拒绝', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  assert.throws(
    () => database.data.listOrderIntents('prod', 'acct_test'),
    error => error.code === 'storage_invalid_argument',
  );
  assert.throws(
    () => database.data.listOrderIntents('sandbox', 'AKIA-real-looking-key'),
    error => error.code === 'storage_invalid_argument',
  );
  database.close();
});

test('审计事件：追加写，UPDATE / DELETE 被数据库层拒绝', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  seedAuditEvent(database);
  const driver = new SqliteDriver({ filePath: database.path });
  driver.open();
  const updateError = captureError(() =>
    driver.run(`UPDATE audit_events SET actor = 'system' WHERE event_id = 'evt_test_0001'`),
  );
  assert.match(String(updateError.detail.reason), /append-only/);
  const deleteError = captureError(() =>
    driver.run(`DELETE FROM audit_events WHERE event_id = 'evt_test_0001'`),
  );
  assert.match(String(deleteError.detail.reason), /append-only/);
  driver.close();
  database.close();
});

test('审计事件：五要素缺一不可写入', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  assert.throws(
    () =>
      database.data.appendAuditEvent({
        mode: 'sandbox',
        account_id: 'acct_test',
        event_id: 'evt_test_0002',
        actor: '',
        action: 'order_intent.submit',
        entity_type: 'order_intent',
        entity_id: 'x',
        request_id: 'req_test_0002',
      }),
    error => error.code === 'storage_invalid_argument',
  );
  assert.equal(database.data.listAuditEvents('sandbox', 'acct_test').length, 0);
  database.close();
});

test('审计事件：时间与前后状态字段必须显式提供，显式 null 仍合法', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  const base = {
    mode: 'sandbox', account_id: 'acct_test', actor: 'user', action: 'config.change',
    entity_type: 'config', entity_id: 'cfg', request_id: 'req-explicit',
  };
  for (const event of [
    { ...base, event_id: 'evt-no-time', before_state: null, after_state: null },
    { ...base, event_id: 'evt-no-before', occurred_at: '2026-12-10T00:00:00.000Z', after_state: null },
    { ...base, event_id: 'evt-no-after', occurred_at: '2026-12-10T00:00:00.000Z', before_state: null },
  ]) {
    assert.throws(() => database.data.appendAuditEvent(event), error => error.code === 'storage_invalid_argument');
  }
  const saved = database.data.appendAuditEvent({ ...base, event_id: 'evt-explicit-null',
    occurred_at: '2026-12-10T00:00:00.000Z', before_state: null, after_state: null });
  assert.equal(saved.before_state, null);
  assert.equal(saved.after_state, null);
  assert.throws(() => database.data.appendAuditEvent({ ...base, event_id: 'evt-undefined',
    occurred_at: '2026-12-10T00:00:00.000Z', before_state: undefined, after_state: null }),
  error => error.code === 'storage_invalid_argument');
  assert.equal(database.data.listAuditEvents('sandbox', 'acct_test').length, 1);
  database.close();
});

// ------------------------------------------------------------------ 短缓存

test('短缓存：到期即不可见，清理只删过期行', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  const t0 = new Date('2026-12-07T00:00:00.000Z');

  database.data.setShortCache('k1', 'v1', 1000, t0);
  database.data.setShortCache('k2', 'v2', 1000, t0);
  database.data.setShortCache('k3', 'v3', 60_000, t0);

  assert.equal(database.data.getShortCache('k1', new Date(t0.getTime() + 500)), 'v1');
  assert.equal(database.data.getShortCache('k1', new Date(t0.getTime() + 1000)), undefined);
  assert.equal(database.data.getShortCache('k2', new Date(t0.getTime() + 1000)), undefined);
  assert.equal(database.data.getShortCache('k3', new Date(t0.getTime() + 1000)), 'v3');

  const purged = database.data.purgeExpiredShortCache(new Date(t0.getTime() + 1000));
  assert.equal(purged, 2);
  assert.equal(database.data.getShortCache('k3', new Date(t0.getTime() + 1000)), 'v3');
  database.close();
});

test('短缓存：TTL 非法时拒绝写入', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  assert.throws(
    () => database.data.setShortCache('k', 'v', 0),
    error => error.code === 'storage_invalid_argument',
  );
  database.close();
});

// ------------------------------------------------------------------ 敏感值

test('敏感值：凭证类键名与已登记敏感值不入库（审计 JSON 脱敏后落库），DB 字节里查无此值', () => {
  const directory = makeTempDir();
  const file = dbPathIn(directory);
  registerSecretValue(SYNTHETIC_SECRET_MARKER);

  const logLines = [];
  const database = LocalDatabase.open({
    filePath: file,
    logger: {
      log(level, message, fields) {
        logLines.push(JSON.stringify({ level, message, ...(fields ?? {}) }));
      },
    },
  });

  // 1) 键名命中凭证形态 → 拒绝。
  const keyError = captureError(() =>
    database.data.setConfig('okx_api_key', SYNTHETIC_SECRET_MARKER),
  );
  assert.equal(keyError.code, 'storage_sensitive_key_rejected');
  assert.ok(!String(keyError.message).includes(SYNTHETIC_SECRET_MARKER), '错误消息不得回显敏感值');

  // 2) 值是已登记敏感值（键名无辜）→ 同样拒绝。
  const valueError = captureError(() =>
    database.data.setConfig('ui.theme', SYNTHETIC_SECRET_MARKER),
  );
  assert.equal(valueError.code, 'storage_sensitive_value_rejected');
  assert.ok(!String(valueError.message).includes(SYNTHETIC_SECRET_MARKER), '错误消息不得回显敏感值');
  assert.ok(!JSON.stringify(valueError.detail).includes(SYNTHETIC_SECRET_MARKER));

  // 3) 载荷里带敏感值同样拒绝。
  assert.throws(
    () =>
      database.data.upsertOrderIntent({
        mode: 'sandbox',
        account_id: 'acct_test',
        client_intent_id: 'intent_sandbox_acct_test_0002',
        state: 'draft',
        payload: JSON.stringify({ note: SYNTHETIC_SECRET_MARKER }),
      }),
    error => error.code === 'storage_sensitive_value_rejected',
  );

  // 3b) 审计事件的 JSON 字段与领域层强入口同口径（#39 · G4）：先脱敏再落库，
  // 合成敏感标记落库为占位值，凭证原值不进主库也不进 WAL。
  const auditEvent = database.data.appendAuditEvent({
    mode: 'sandbox',
    account_id: 'acct_test',
    event_id: 'evt_test_0003',
    occurred_at: '2026-12-10T00:00:00.000Z',
    actor: 'user',
    action: 'config.change',
    entity_type: 'config',
    entity_id: 'cfg',
    request_id: 'req_test_0003',
    before_state: null,
    after_state: null,
    payload: JSON.stringify({ note: SYNTHETIC_SECRET_MARKER }),
  });
  assert.equal(JSON.parse(auditEvent.payload).note, '[REDACTED]');
  assert.ok(!String(auditEvent.payload).includes(SYNTHETIC_SECRET_MARKER), '落库载荷不得含敏感值原值');

  // 4) 库文件与 WAL 边车里都查不到这个值。
  const scan = scanDatabaseForSecrets(file);
  assert.equal(scan.totalHits, 0, `库字节里不得出现敏感值：${JSON.stringify(scan.files)}`);

  // 5) 日志里也不得出现。
  assert.ok(!logLines.join('\n').includes(SYNTHETIC_SECRET_MARKER), '日志不得出现敏感值');

  // 6) 读路径同样不暴露。
  assert.equal(database.data.getConfig('okx_api_key'), undefined);
  assert.equal(database.data.getConfig('ui.theme'), undefined);
  database.close();

  // 7) 关库后再扫一次（含 checkpoint 后的主库字节）。
  const afterClose = scanDatabaseForSecrets(file);
  assert.equal(afterClose.totalHits, 0);
});

test('敏感值：非敏感配置正常读写', () => {
  const directory = makeTempDir();
  const database = LocalDatabase.open({ filePath: dbPathIn(directory) });
  database.data.setConfig('ui.theme', 'dark');
  database.data.setConfig('risk.day_budget_ratio', '0.02');
  assert.equal(database.data.getConfig('ui.theme'), 'dark');
  assert.deepEqual(database.data.listConfig(), {
    'risk.day_budget_ratio': '0.02',
    'ui.theme': 'dark',
  });
  database.close();
});

