/**
 * #72 实盘托管配置与二次确认（REQ-T8-02）实现切片验收。
 *
 * 契约：`docs/architecture/issue-72-implementation-contract.md` v1.2
 * （sha256 `4b224dd45c554a476d802e764a9ec4090fdc6f6874b702885deaf976dc6ad28d`）。
 *
 * 覆盖 MC-01…MC-12：
 * - MC-01 表约束（值域 / 主键 / 外键）；MC-02 缺行 = 未配置；
 * - MC-03 七字段完整性逐项；MC-04 配置写入审计形制与脱敏；
 * - MC-05 request_id 幂等；MC-06 二次确认 fail-closed；
 * - MC-07 配置/白名单变更使确认失效；MC-08 原子消费唯一赢家；
 * - MC-09 重启语义；MC-10 边界（IPC / renderer-preload 0 命中 / 八项边界扫描）；
 * - MC-11 审计写失败整体回滚；MC-12 迁移 v8 up/down 守卫。
 *
 * 另含「单一真值源」静态守卫（契约 A4）。全部本地临时 SQLite + 合成账户，
 * 不读 `.env*`、不联网、不调 OKX。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { maskLiveAccountId } from '../dist/main/live-health-view.js';
import { ManagedConfigService, managedConfigDigest } from '../dist/main/managed-config-service.js';
import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  SqliteDriver,
  migrateDown,
  migrateUp,
} from '../dist/storage/index.js';
import {
  MANAGED_CONFIG_FIELDS,
  ManagedConfigStore,
  TradeError,
  TradeRepository,
  canonicalManagedConfigText,
  makeScope,
} from '../dist/trade/index.js';

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_ROOT = path.join(DESKTOP_ROOT, 'src');

const NOW = '2026-12-28T00:00:00.000Z';
const BASE_INPUT = Object.freeze({
  reserve_ratio: '0.10000000',
  strategy: 'strategy_a',
  leverage: '1',
  on_disconnect: 'halt',
});

const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function newDbPath(tag) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `tk-72-${tag}-`));
  tempDirs.push(directory);
  return path.join(directory, 'trade-keel.sqlite3');
}

function openMigrated(filePath) {
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return driver;
}

function accountRow(mode) {
  return {
    display_name: '72 合成账户',
    venue: mode === 'live' ? 'okx' : 'sandbox_sim',
    connection_state: 'connected',
    base_currency: 'USDT',
    created_at: NOW,
    updated_at: NOW,
  };
}

function seedAccount(repository, scope) {
  repository.upsertTradingAccount(scope, accountRow(scope.mode));
}

function ctx(requestId, overrides = {}) {
  return { actor: 'user', request_id: requestId, occurred_at: NOW, ...overrides };
}

/**
 * 打开一个已迁移、已种账户的 live 作用域；`now` 可变，便于测试过期/消费时序。
 */
function setup(tag, accountId = 'acct_issue_72_managed') {
  const filePath = newDbPath(tag);
  const driver = openMigrated(filePath);
  const scope = makeScope('live', accountId);
  const repository = new TradeRepository(driver, scope);
  seedAccount(repository, scope);
  let clock = NOW;
  const service = new ManagedConfigService({
    db: driver,
    scope,
    repository,
    now: () => clock,
  });
  return {
    filePath,
    driver,
    scope,
    repository,
    service,
    setClock: value => {
      clock = value;
    },
    clock: () => clock,
  };
}

function tableCount(driver, table, scope) {
  const row = driver.get(
    `SELECT COUNT(*) AS count FROM ${table} WHERE mode = ? AND account_id = ?`,
    [scope.mode, scope.account_id],
  );
  return Number(row.count);
}

function globalCount(driver, table) {
  return Number(driver.get(`SELECT COUNT(*) AS count FROM ${table}`).count);
}

function configRow(driver, scope) {
  return (
    driver.get(
      `SELECT mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at
         FROM managed_config WHERE mode = ? AND account_id = ?`,
      [scope.mode, scope.account_id],
    ) ?? null
  );
}

function confirmationRow(driver, scope) {
  return (
    driver.get(
      `SELECT mode, account_id, config_digest, confirmed_at, expires_at, consumed_at, consumed_request_id, request_id
         FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`,
      [scope.mode, scope.account_id],
    ) ?? null
  );
}

function stateOf(driver, scope) {
  return {
    config: configRow(driver, scope),
    confirmation: confirmationRow(driver, scope),
    audits: tableCount(driver, 'audit_events', scope),
  };
}

function auditsByRequest(driver, scope, requestId) {
  return driver.all(
    `SELECT event_id, occurred_at, actor, action, entity_type, entity_id, request_id,
            before_state, after_state, reason_code, payload
       FROM audit_events WHERE mode = ? AND account_id = ? AND request_id = ?`,
    [scope.mode, scope.account_id, requestId],
  );
}

function auditsByEntity(driver, scope, entityType) {
  return driver.all(
    `SELECT payload FROM audit_events WHERE mode = ? AND account_id = ? AND entity_type = ?`,
    [scope.mode, scope.account_id, entityType],
  );
}

function countConsumeAudits(driver, scope) {
  return auditsByEntity(driver, scope, 'managed_config_confirmation')
    .map(row => JSON.parse(row.payload ?? 'null'))
    .filter(payload => payload !== null && payload.kind === 'managed_confirmation_consume').length;
}

/** SQLite 约束/外键拒绝的判定（错误体已由驱动包装为 StorageError）。 */
function rejects(fn) {
  assert.throws(fn, error => {
    const text = String(error?.detail?.reason ?? error?.message ?? '');
    return /CHECK|FOREIGN|UNIQUE|constraint/i.test(text);
  });
}

/* -------------------------------------------------------------------------- */
/* MC-01 表约束                                                                */
/* -------------------------------------------------------------------------- */

test('#72 MC-01 managed_config 值域 / 主键 / 外键约束生效', () => {
  const { driver, scope } = setup('mc01');
  const sandbox = makeScope('sandbox', 'acct_issue_72_sandbox');
  const sandboxRepository = new TradeRepository(driver, sandbox);
  seedAccount(sandboxRepository, sandbox);

  const insertLive = (strategy, leverage, onDisconnect) =>
    driver.run(
      `INSERT INTO managed_config
         (mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at)
       VALUES ('live', ?, ?, '0.10000000', ?, ?, ?)`,
      [scope.account_id, strategy, leverage, onDisconnect, NOW],
    );

  // 合法行可写入。
  assert.equal(tableCount(driver, 'managed_config', scope), 0);
  insertLive('strategy_a', '1', 'halt');
  assert.equal(tableCount(driver, 'managed_config', scope), 1);

  // 重复 (mode, account_id) 被拒，行数不变。
  rejects(() => insertLive('strategy_b', '2', 'halt'));
  assert.equal(tableCount(driver, 'managed_config', scope), 1);
  driver.run(`DELETE FROM managed_config WHERE mode = ? AND account_id = ?`, [scope.mode, scope.account_id]);
  assert.equal(tableCount(driver, 'managed_config', scope), 0);

  // strategy / leverage / on_disconnect 非法值被拒。
  rejects(() => insertLive('strategy_c', '1', 'halt'));
  rejects(() => insertLive('strategy_a', '4', 'halt'));
  rejects(() => insertLive('strategy_a', '1', 'continue'));
  assert.equal(tableCount(driver, 'managed_config', scope), 0);

  // mode <> 'live' 被拒（账户行存在，排除外键干扰）。
  rejects(() =>
    driver.run(
      `INSERT INTO managed_config
         (mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at)
       VALUES ('sandbox', ?, 'strategy_a', '0.10000000', '1', 'halt', ?)`,
      [sandbox.account_id, NOW],
    ),
  );
  assert.equal(tableCount(driver, 'managed_config', sandbox), 0);

  // 外键：无 trading_accounts 行即拒。
  const absent = makeScope('live', 'acct_issue_72_absent');
  rejects(() =>
    driver.run(
      `INSERT INTO managed_config
         (mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at)
       VALUES ('live', ?, 'strategy_a', '0.10000000', '1', 'halt', ?)`,
      [absent.account_id, NOW],
    ),
  );
  assert.equal(tableCount(driver, 'managed_config', absent), 0);
});

/* -------------------------------------------------------------------------- */
/* MC-02 缺行 = 未配置                                                          */
/* -------------------------------------------------------------------------- */

test('#72 MC-02 缺行 = 未配置：七项全缺、零写、不建默认行', () => {
  const { driver, scope, service } = setup('mc02');
  const before = stateOf(driver, scope);
  const result = service.validateEnablement(scope, NOW);
  assert.equal(result.config_complete, false);
  assert.deepEqual(result.missing, [...MANAGED_CONFIG_FIELDS]);
  assert.equal(result.confirmation_valid, false);
  assert.equal(result.confirmation_reason, 'missing');
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(before.config, null);
  assert.equal(before.confirmation, null);
  assert.equal(before.audits, 0);
});

/* -------------------------------------------------------------------------- */
/* MC-03 七字段完整性逐项                                                       */
/* -------------------------------------------------------------------------- */

test('#72 MC-03 七字段完整性逐项：缺项清单只报对应字段', () => {
  const { driver, scope, service, repository } = setup('mc03');
  driver.run(
    `INSERT INTO managed_config
       (mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at)
     VALUES (?, ?, 'strategy_a', '0.10000000', '1', 'halt', ?)`,
    [scope.mode, scope.account_id, NOW],
  );

  const assertComplete = () => {
    const result = service.validateEnablement(scope, NOW);
    assert.equal(result.config_complete, true);
    assert.deepEqual(result.missing, []);
  };
  assertComplete();

  const roundTrip = (column, restoreValue, expectedMissing) => {
    driver.run(
      `UPDATE managed_config SET ${column} = NULL WHERE mode = ? AND account_id = ?`,
      [scope.mode, scope.account_id],
    );
    const result = service.validateEnablement(scope, NOW);
    assert.equal(result.config_complete, false);
    assert.deepEqual(result.missing, [expectedMissing]);
    driver.run(
      `UPDATE managed_config SET ${column} = ? WHERE mode = ? AND account_id = ?`,
      [restoreValue, scope.mode, scope.account_id],
    );
    assertComplete();
  };

  roundTrip('strategy', 'strategy_a', 'strategy');
  roundTrip('reserve_ratio', '0.10000000', 'budget');
  roundTrip('leverage', '1', 'leverage');
  roundTrip('on_disconnect', 'halt', 'on_disconnect');

  // 删光该账户 instrument_authorizations → 缺 whitelist。
  driver.run(`DELETE FROM instrument_authorizations WHERE mode = ? AND account_id = ?`, [
    scope.mode,
    scope.account_id,
  ]);
  let result = service.validateEnablement(scope, NOW);
  assert.equal(result.config_complete, false);
  assert.deepEqual(result.missing, ['whitelist']);

  // 补齐一条授权 → complete=true。
  repository.setInstrumentAuthorization(scope, 'BTC', 'spot', true, NOW);
  assertComplete();
});

/* -------------------------------------------------------------------------- */
/* MC-04 配置写入审计形制与脱敏                                                 */
/* -------------------------------------------------------------------------- */

const CREDENTIAL_KEY_NAMES = ['apiKey', 'secretKey', 'passphrase', 'api_key', 'secret_key'];

function assertNoPlaintextAccountOrCredential(row, accountId) {
  for (const column of ['entity_id', 'before_state', 'after_state', 'payload']) {
    const text = String(row[column] ?? '');
    assert.equal(text.includes(accountId), false, `${column} 含 account_id 明文`);
    for (const key of CREDENTIAL_KEY_NAMES) {
      assert.equal(text.toLowerCase().includes(key.toLowerCase()), false, `${column} 含凭证键名 ${key}`);
    }
  }
}

test('#72 MC-04 配置写入审计恰一条、逐字段、掩码且四列无明文/凭证键名', () => {
  const { driver, scope, service } = setup('mc04');
  const firstRequest = 'req-issue72-mc04-first';
  service.setConfig({ ...BASE_INPUT, ...ctx(firstRequest) });

  const rows = auditsByRequest(driver, scope, firstRequest);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.action, 'config.change');
  assert.equal(row.entity_type, 'managed_config');
  assert.equal(row.event_id, `config.change:managed_config:${firstRequest}`);
  assert.equal(row.reason_code, null);
  assert.equal(row.before_state, null, '首写 before 为 null');

  const after = JSON.parse(row.after_state);
  assert.deepEqual(Object.keys(after), [...MANAGED_CONFIG_FIELDS]);
  assert.equal(after.account, maskLiveAccountId(scope.account_id));
  assert.equal(after.mode, 'live');
  assert.equal(after.strategy, 'strategy_a');
  assert.equal(after.budget, '0.10000000');
  assert.equal(after.leverage, '1');
  assert.equal(after.on_disconnect, 'halt');
  assert.equal(after.whitelist.length, 4);

  const payload = JSON.parse(row.payload);
  assert.equal(payload.kind, 'managed_config_change');
  assert.deepEqual(payload.fields_changed, [...MANAGED_CONFIG_FIELDS]);

  assert.equal(row.entity_id, `live:${maskLiveAccountId(scope.account_id)}`);
  assertNoPlaintextAccountOrCredential(row, scope.account_id);

  // 第二次写入只改 reserve_ratio：before/after 逐字段、fields_changed=['budget']。
  const secondRequest = 'req-issue72-mc04-second';
  service.setConfig({ ...BASE_INPUT, reserve_ratio: '0.20000000', ...ctx(secondRequest) });
  const secondRows = auditsByRequest(driver, scope, secondRequest);
  assert.equal(secondRows.length, 1);
  const second = secondRows[0];
  const before = JSON.parse(second.before_state);
  const afterSecond = JSON.parse(second.after_state);
  assert.deepEqual(Object.keys(before), [...MANAGED_CONFIG_FIELDS]);
  assert.equal(before.budget, '0.10000000');
  assert.equal(afterSecond.budget, '0.20000000');
  assert.deepEqual(JSON.parse(second.payload).fields_changed, ['budget']);
  assertNoPlaintextAccountOrCredential(second, scope.account_id);

  assert.equal(tableCount(driver, 'audit_events', scope), 2);
});

/* -------------------------------------------------------------------------- */
/* MC-05 request_id 幂等                                                       */
/* -------------------------------------------------------------------------- */

test('#72 MC-05 同 request_id 同内容重放不落第二条；不同内容 trade_duplicate_id', () => {
  const { driver, scope, service } = setup('mc05');
  const requestId = 'req-issue72-mc05';
  const first = service.setConfig({ ...BASE_INPUT, ...ctx(requestId) });
  const rowAfterFirst = configRow(driver, scope);
  assert.equal(auditsByRequest(driver, scope, requestId).length, 1);

  const replay = service.setConfig({ ...BASE_INPUT, ...ctx(requestId) });
  assert.equal(replay.audit_event_id, first.audit_event_id);
  assert.equal(auditsByRequest(driver, scope, requestId).length, 1);
  assert.deepEqual(configRow(driver, scope), rowAfterFirst);

  assert.throws(
    () => service.setConfig({ ...BASE_INPUT, reserve_ratio: '0.30000000', ...ctx(requestId) }),
    error => error instanceof TradeError && error.code === 'trade_duplicate_id',
  );
  assert.deepEqual(configRow(driver, scope), rowAfterFirst);
  assert.equal(auditsByRequest(driver, scope, requestId).length, 1);
});

/* -------------------------------------------------------------------------- */
/* MC-06 二次确认 fail-closed                                                  */
/* -------------------------------------------------------------------------- */

test('#72 MC-06 未确认 / 过期 / 已消费 / 已撤销均 fail-closed；配置不完整拒确认', () => {
  const { driver, scope, service, setClock, clock } = setup('mc06');
  service.setConfig({ ...BASE_INPUT, ...ctx('req-issue72-mc06-set') });

  // 未确认。
  let result = service.validateEnablement(scope, NOW);
  assert.equal(result.config_complete, true);
  assert.equal(result.confirmation_valid, false);
  assert.equal(result.confirmation_reason, 'missing');
  assert.equal(confirmationRow(driver, scope), null);

  // 已过期：at >= expires_at。
  const expires = '2026-12-28T01:00:00.000Z';
  service.confirm({ ...ctx('req-issue72-mc06-confirm-exp'), expires_at: expires });
  result = service.validateEnablement(scope, expires);
  assert.equal(result.confirmation_valid, false);
  assert.equal(result.confirmation_reason, 'expired');

  // 已消费。
  service.confirm({
    ...ctx('req-issue72-mc06-confirm-consume'),
    expires_at: '2026-12-28T02:00:00.000Z',
  });
  setClock('2026-12-28T00:30:00.000Z');
  const consumed = service.consume({ ...ctx('req-issue72-mc06-consume') });
  assert.equal(consumed.ok, true);
  result = service.validateEnablement(scope, clock());
  assert.equal(result.confirmation_valid, false);
  assert.equal(result.confirmation_reason, 'consumed');

  // 已撤销（撤销删除确认行，凭最近一条确认类审计区分）。
  service.confirm({
    ...ctx('req-issue72-mc06-confirm-revoke'),
    expires_at: '2026-12-28T03:00:00.000Z',
  });
  service.revoke({ ...ctx('req-issue72-mc06-revoke') });
  result = service.validateEnablement(scope, clock());
  assert.equal(result.confirmation_valid, false);
  assert.equal(result.confirmation_reason, 'revoked');
  assert.equal(confirmationRow(driver, scope), null);

  // 配置不完整时 confirm 抛 trade_invalid_argument，零确认行、零审计。
  driver.run(`UPDATE managed_config SET strategy = NULL WHERE mode = ? AND account_id = ?`, [
    scope.mode,
    scope.account_id,
  ]);
  const before = stateOf(driver, scope);
  assert.throws(
    () =>
      service.confirm({
        ...ctx('req-issue72-mc06-confirm-incomplete'),
        expires_at: '2026-12-28T04:00:00.000Z',
      }),
    error => error instanceof TradeError && error.code === 'trade_invalid_argument',
  );
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope), null);
});

/* -------------------------------------------------------------------------- */
/* MC-07 配置/白名单变更使确认失效                                              */
/* -------------------------------------------------------------------------- */

test('#72 MC-07 白名单变更 digest_mismatch；配置写事务同时删除确认行', () => {
  const { driver, scope, service, repository } = setup('mc07');
  service.setConfig({ ...BASE_INPUT, ...ctx('req-issue72-mc07-set') });
  const confirmation = service.confirm({
    ...ctx('req-issue72-mc07-confirm'),
    expires_at: '2026-12-28T05:00:00.000Z',
  });
  assert.match(confirmation.digest, /^[0-9a-f]{64}$/);
  assert.equal(tableCount(driver, 'managed_config_confirmation', scope), 1);

  // 白名单增删（保留 >=1 行）→ 摘要变化 → digest_mismatch，确认行仍在。
  repository.setInstrumentAuthorization(scope, 'ETH', 'perp', false, NOW);
  const afterWhitelist = service.validateEnablement(scope, NOW);
  assert.equal(afterWhitelist.config_complete, true);
  assert.equal(afterWhitelist.confirmation_valid, false);
  assert.equal(afterWhitelist.confirmation_reason, 'digest_mismatch');
  assert.equal(tableCount(driver, 'managed_config_confirmation', scope), 1);

  // 配置写入（改 reserve_ratio）在同一事务删除确认行。
  service.setConfig({
    ...BASE_INPUT,
    reserve_ratio: '0.20000000',
    ...ctx('req-issue72-mc07-set2'),
  });
  assert.equal(tableCount(driver, 'managed_config_confirmation', scope), 0);
  const afterConfig = service.validateEnablement(scope, NOW);
  assert.equal(afterConfig.config_complete, true);
  assert.equal(afterConfig.confirmation_valid, false);
  assert.equal(afterConfig.confirmation_reason, 'missing');

  // 摘要确因预算变化而变：重算当前配置摘要与旧确认摘要不同。
  const store = new ManagedConfigStore(driver, scope);
  const recomputed = managedConfigDigest(
    canonicalManagedConfigText(store.read(), store.listWhitelist()),
  );
  assert.notEqual(recomputed, confirmation.digest);
});

/* -------------------------------------------------------------------------- */
/* MC-08 原子消费唯一赢家                                                       */
/* -------------------------------------------------------------------------- */

test('#72 MC-08 并发消费唯一赢家；覆盖确认后可再次消费', () => {
  const { driver, scope, service } = setup('mc08');
  service.setConfig({ ...BASE_INPUT, ...ctx('req-issue72-mc08-set') });
  service.confirm({
    ...ctx('req-issue72-mc08-confirm-1'),
    expires_at: '2026-12-28T06:00:00.000Z',
  });

  const first = service.consume({ ...ctx('req-issue72-mc08-consume-1') });
  assert.equal(first.ok, true);
  assert.match(first.audit_event_id, /managed_confirmation:consume:req-issue72-mc08-consume-1/);
  assert.equal(countConsumeAudits(driver, scope), 1);

  const second = service.consume({ ...ctx('req-issue72-mc08-consume-2') });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'managed_confirmation_unavailable');
  assert.equal(countConsumeAudits(driver, scope), 1);

  // 覆盖确认（清空消费标记，旧消费不复活）→ 可再次消费成功。
  service.confirm({
    ...ctx('req-issue72-mc08-confirm-2'),
    expires_at: '2026-12-28T07:00:00.000Z',
  });
  assert.equal(confirmationRow(driver, scope).consumed_at, null);
  const third = service.consume({ ...ctx('req-issue72-mc08-consume-3') });
  assert.equal(third.ok, true);
  assert.equal(countConsumeAudits(driver, scope), 2);
});

/* -------------------------------------------------------------------------- */
/* MC-09 重启语义                                                              */
/* -------------------------------------------------------------------------- */

test('#72 MC-09 被拒确认零持久化；已完成确认持久存在且过期/摘要不符判失效', () => {
  const filePath = newDbPath('mc09');
  const scope = makeScope('live', 'acct_issue_72_mc09');

  // 第一次打开：配置不完整 → confirm 被拒，零持久化。
  const driver1 = openMigrated(filePath);
  const repository1 = new TradeRepository(driver1, scope);
  seedAccount(repository1, scope);
  const service1 = new ManagedConfigService({ db: driver1, scope, now: () => NOW });
  assert.throws(
    () => service1.confirm({ ...ctx('req-issue72-mc09-reject'), expires_at: '2026-12-28T01:00:00.000Z' }),
    error => error instanceof TradeError && error.code === 'trade_invalid_argument',
  );
  assert.equal(confirmationRow(driver1, scope), null);
  driver1.close();

  // 重开同一文件：不完整配置的确认仍无效、无确认行。
  const driver2 = new SqliteDriver({ filePath });
  driver2.open();
  const service2 = new ManagedConfigService({ db: driver2, scope, now: () => NOW });
  const rejected = service2.validateEnablement(scope, NOW);
  assert.equal(rejected.config_complete, false);
  assert.equal(rejected.confirmation_valid, false);
  assert.equal(confirmationRow(driver2, scope), null);

  // 完成配置 + 确认，重开同一文件后确认持久有效。
  service2.setConfig({ ...BASE_INPUT, ...ctx('req-issue72-mc09-set') });
  service2.confirm({ ...ctx('req-issue72-mc09-confirm'), expires_at: '2026-12-28T08:00:00.000Z' });
  driver2.close();

  const driver3 = new SqliteDriver({ filePath });
  driver3.open();
  const repository3 = new TradeRepository(driver3, scope);
  const service3 = new ManagedConfigService({ db: driver3, scope, now: () => NOW });
  const persisted = service3.validateEnablement(scope, '2026-12-28T00:10:00.000Z');
  assert.equal(persisted.config_complete, true);
  assert.equal(persisted.confirmation_valid, true);
  assert.equal(persisted.confirmation_reason, 'none');

  // 过期。
  const expired = service3.validateEnablement(scope, '2026-12-28T08:00:00.000Z');
  assert.equal(expired.confirmation_valid, false);
  assert.equal(expired.confirmation_reason, 'expired');

  // 摘要不符（白名单改动，仍保留 >=1 行，确认行未被删）。
  repository3.setInstrumentAuthorization(scope, 'BTC', 'spot', false, NOW);
  const mismatch = service3.validateEnablement(scope, '2026-12-28T00:10:00.000Z');
  assert.equal(mismatch.confirmation_valid, false);
  assert.equal(mismatch.confirmation_reason, 'digest_mismatch');
  assert.equal(tableCount(driver3, 'managed_config_confirmation', scope), 1);
  driver3.close();
});

/* -------------------------------------------------------------------------- */
/* MC-10 边界：IPC / renderer-preload / 八项边界扫描                             */
/* -------------------------------------------------------------------------- */

function walkSourceFiles(rootDir) {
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
        stack.push(absolute);
      } else {
        results.push(absolute);
      }
    }
  }
  return results.sort();
}

const BOUNDARY_SCANS = [
  ['scan:credential', 'scan-credential-boundary.mjs'],
  ['scan:live', 'scan-live-readonly-boundary.mjs'],
  ['scan:safety', 'scan-live-safety-boundary.mjs'],
  ['scan:compat', 'scan-account-mode-compat-boundary.mjs'],
  ['scan:health', 'scan-live-health-boundary.mjs'],
  ['scan:trade', 'scan-trade-boundary.mjs'],
  ['scan:ipc', 'scan-ipc-boundary.mjs'],
  ['scan:storage', 'scan-storage-boundary.mjs'],
];

test('#72 MC-10 未配置账户恒 config_complete:false', () => {
  const { scope, service } = setup('mc10-unconfigured', 'acct_issue_72_never');
  const result = service.validateEnablement(scope, NOW);
  assert.equal(result.config_complete, false);
  assert.equal(result.confirmation_valid, false);
});

test('#72 MC-10 IPC 通道仍 13 条且无 managed_config 类通道', () => {
  assert.equal(Object.keys(IPC_CHANNELS).length, 13);
  const channels = Object.values(IPC_CHANNELS);
  assert.equal(channels.length, 13);
  assert.equal(new Set(channels).size, 13);
  for (const key of Object.keys(IPC_CHANNELS)) {
    assert.equal(/managed/i.test(key), false, `通道键 ${key} 不得与托管配置相关`);
  }
  for (const channel of channels) {
    assert.equal(/managed|managed_config/i.test(String(channel)), false, `通道 ${channel} 不得与托管配置相关`);
  }
});

test('#72 MC-10 renderer/preload 对 managed_config/managed_confirmation 0 命中', () => {
  for (const surface of ['renderer', 'preload']) {
    const root = path.join(SRC_ROOT, surface);
    assert.ok(fs.existsSync(root), `${root} 不存在`);
    let scanned = 0;
    for (const file of walkSourceFiles(root)) {
      const text = fs.readFileSync(file, 'utf8');
      scanned += 1;
      assert.equal(
        text.includes('managed_config') || text.includes('managed_confirmation'),
        false,
        `${path.relative(DESKTOP_ROOT, file)} 命中托管配置词元`,
      );
    }
    assert.ok(scanned > 0, `${surface} 必须存在且非空`);
  }
});

test('#72 MC-10 八项边界扫描真实退出码 0 且套餐已接线', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  for (const [script, file] of BOUNDARY_SCANS) {
    assert.equal(typeof packageJson.scripts[script], 'string', `package.json 缺少 ${script}`);
    assert.match(String(packageJson.scripts[script]), new RegExp(file.replace('.', '\\.')), `${script} 未接线到 ${file}`);
    const scriptPath = path.join(DESKTOP_ROOT, 'scripts', file);
    assert.ok(fs.existsSync(scriptPath), `${script} 脚本缺失`);
    try {
      execFileSync(process.execPath, [scriptPath], {
        cwd: DESKTOP_ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 120_000,
      });
    } catch (error) {
      assert.fail(
        `${script} 未以 0 退出（status=${error.status}）\n${error.stdout ?? ''}\n${error.stderr ?? ''}`,
      );
    }
  }
});

/* -------------------------------------------------------------------------- */
/* 单一真值源静态守卫                                                           */
/* -------------------------------------------------------------------------- */

const MANAGED_TABLE_DML = /\b(?:SELECT|INSERT|UPDATE|DELETE|FROM)\b/;
const MANAGED_TABLES = ['managed_config', 'managed_config_confirmation'];

test('#72 单一真值源：两张表的运行期 DML 只出现在 trade/managed-config-store.ts', () => {
  const storeFile = path.join('src', 'trade', 'managed-config-store.ts');
  const migrationsFile = path.join('src', 'storage', 'migrations.ts');
  const violations = [];
  for (const file of walkSourceFiles(SRC_ROOT).filter(item => item.endsWith('.ts'))) {
    const relative = path.relative(DESKTOP_ROOT, file);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      const mentionsTable = MANAGED_TABLES.some(table => {
        let from = line.indexOf(table);
        while (from !== -1) {
          const next = line[from + table.length];
          if (next === undefined || !/[A-Za-z0-9_]/.test(next)) {
            return true;
          }
          from = line.indexOf(table, from + table.length);
        }
        return false;
      });
      if (
        mentionsTable &&
        MANAGED_TABLE_DML.test(line) &&
        relative !== storeFile &&
        relative !== migrationsFile
      ) {
        violations.push(`${relative}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(violations, [], `托管配置表 DML 越界：${violations.join(', ')}`);

  // 存储层不得建表。
  const storeSource = fs.readFileSync(path.join(DESKTOP_ROOT, storeFile), 'utf8');
  assert.equal(/CREATE\s+TABLE/i.test(storeSource), false, '存储层不得建表');

  // 迁移只允许 DDL（CREATE TABLE）与 down 守卫读取；不得出现运行期写 DML。
  const migrationsSource = fs.readFileSync(path.join(DESKTOP_ROOT, migrationsFile), 'utf8');
  const runtimeWrites = [
    /INSERT\s+INTO\s+managed_config(?![A-Za-z0-9_])/i,
    /\bUPDATE\s+managed_config(?![A-Za-z0-9_])/i,
    /DELETE\s+FROM\s+managed_config(?![A-Za-z0-9_])/i,
    /INSERT\s+INTO\s+managed_config_confirmation(?![A-Za-z0-9_])/i,
    /\bUPDATE\s+managed_config_confirmation(?![A-Za-z0-9_])/i,
    /DELETE\s+FROM\s+managed_config_confirmation(?![A-Za-z0-9_])/i,
  ];
  for (const pattern of runtimeWrites) {
    assert.equal(pattern.test(migrationsSource), false, `迁移出现运行期写 DML：${pattern}`);
  }
});

test('#72 单一真值源：白名单只有 instrument_authorizations 一张表', () => {
  const { driver } = setup('single-source');
  const tables = driver
    .all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .map(row => String(row.name));
  const whitelistLike = tables.filter(name => /whitelist|authoriz/i.test(name));
  assert.deepEqual(whitelistLike, ['instrument_authorizations']);

  const migrations = MIGRATIONS.map(migration => migration.up.join('\n')).join('\n');
  const createdTables = [...migrations.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/g)]
    .map(match => match[1]);
  const createdWhitelist = createdTables.filter(name => /whitelist|authoriz/i.test(name));
  assert.deepEqual(createdWhitelist, ['instrument_authorizations']);
});

/* -------------------------------------------------------------------------- */
/* MC-11 审计写失败 ⇒ 状态不变                                                  */
/* -------------------------------------------------------------------------- */

function injectAuditFailure(repository) {
  repository.appendAuditEvent = () => {
    throw new Error('injected audit failure');
  };
}

function restoreAudit(repository) {
  delete repository.appendAuditEvent;
}

test('#72 MC-11 审计写失败时配置/确认/撤销/消费四路径整体回滚，修复后重试成功', () => {
  const { driver, scope, service, repository } = setup('mc11');
  const expectedFailure = error => /injected audit failure/.test(String(error?.message ?? ''));

  // 路径一：配置写入。
  const beforeSet = stateOf(driver, scope);
  injectAuditFailure(repository);
  assert.throws(() => service.setConfig({ ...BASE_INPUT, ...ctx('req-issue72-mc11-set') }), expectedFailure);
  restoreAudit(repository);
  assert.deepEqual(stateOf(driver, scope), beforeSet);
  const setRetry = service.setConfig({ ...BASE_INPUT, ...ctx('req-issue72-mc11-set') });
  assert.equal(tableCount(driver, 'managed_config', scope), 1);
  assert.equal(auditsByRequest(driver, scope, 'req-issue72-mc11-set').length, 1);
  assert.ok(setRetry.audit_event_id);

  // 路径二：二次确认。
  const beforeConfirm = stateOf(driver, scope);
  injectAuditFailure(repository);
  assert.throws(
    () => service.confirm({ ...ctx('req-issue72-mc11-confirm'), expires_at: '2026-12-28T02:00:00.000Z' }),
    expectedFailure,
  );
  restoreAudit(repository);
  assert.deepEqual(stateOf(driver, scope), beforeConfirm);
  const confirmRetry = service.confirm({
    ...ctx('req-issue72-mc11-confirm'),
    expires_at: '2026-12-28T02:00:00.000Z',
  });
  assert.equal(tableCount(driver, 'managed_config_confirmation', scope), 1);
  assert.equal(auditsByRequest(driver, scope, 'req-issue72-mc11-confirm').length, 1);
  assert.ok(confirmRetry.audit_event_id);

  // 路径三：撤销。
  const beforeRevoke = stateOf(driver, scope);
  injectAuditFailure(repository);
  assert.throws(() => service.revoke({ ...ctx('req-issue72-mc11-revoke') }), expectedFailure);
  restoreAudit(repository);
  assert.deepEqual(stateOf(driver, scope), beforeRevoke);
  assert.equal(tableCount(driver, 'managed_config_confirmation', scope), 1);
  service.revoke({ ...ctx('req-issue72-mc11-revoke') });
  assert.equal(tableCount(driver, 'managed_config_confirmation', scope), 0);
  assert.equal(auditsByRequest(driver, scope, 'req-issue72-mc11-revoke').length, 1);

  // 路径四：原子消费（先重建一条确认）。
  service.confirm({ ...ctx('req-issue72-mc11-confirm-2'), expires_at: '2026-12-28T03:00:00.000Z' });
  const beforeConsume = stateOf(driver, scope);
  injectAuditFailure(repository);
  assert.throws(() => service.consume({ ...ctx('req-issue72-mc11-consume') }), expectedFailure);
  restoreAudit(repository);
  assert.deepEqual(stateOf(driver, scope), beforeConsume);
  assert.equal(confirmationRow(driver, scope).consumed_at, null);
  const consumeRetry = service.consume({ ...ctx('req-issue72-mc11-consume') });
  assert.equal(consumeRetry.ok, true);
  assert.equal(confirmationRow(driver, scope).consumed_at !== null, true);
  assert.equal(auditsByRequest(driver, scope, 'req-issue72-mc11-consume').length, 1);
});

/* -------------------------------------------------------------------------- */
/* MC-12 迁移 v8 行为                                                          */
/* -------------------------------------------------------------------------- */

test('#72 MC-12 迁移 v8：up 两表 0 行、LATEST=8、down 空表可回滚、有行整版本回滚', () => {
  const filePath = newDbPath('mc12');
  const driver = new SqliteDriver({ filePath });
  driver.open();

  const up = migrateUp(driver);
  assert.equal(LATEST_SCHEMA_VERSION, 8);
  assert.equal(up.to, 8);
  assert.equal(up.appliedVersions.includes(8), true);

  const tables = driver
    .all(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .map(row => String(row.name));
  assert.ok(tables.includes('managed_config'));
  assert.ok(tables.includes('managed_config_confirmation'));
  assert.equal(globalCount(driver, 'managed_config'), 0);
  assert.equal(globalCount(driver, 'managed_config_confirmation'), 0);

  const applied = driver.get(`SELECT name FROM schema_migrations WHERE version = 8`);
  assert.equal(applied.name, '008_managed_live_config');

  // 空表 down 到 7 成功，重升 appliedVersions=[8]。
  const down = migrateDown(driver, 7);
  assert.equal(down.to, 7);
  const afterDown = driver
    .all(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .map(row => String(row.name));
  assert.equal(afterDown.includes('managed_config'), false);
  assert.equal(afterDown.includes('managed_config_confirmation'), false);
  const reup = migrateUp(driver);
  assert.deepEqual(reup.appliedVersions, [8]);
  assert.equal(reup.to, 8);

  // 有配置行 → down 抛错并整版本回滚（表 / 行 / 版本均不变）。
  const scopeA = makeScope('live', 'acct_issue_72_mc12_a');
  const repoA = new TradeRepository(driver, scopeA);
  seedAccount(repoA, scopeA);
  driver.run(
    `INSERT INTO managed_config
       (mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at)
     VALUES (?, ?, 'strategy_a', '0.10000000', '1', 'halt', ?)`,
    [scopeA.mode, scopeA.account_id, NOW],
  );
  assert.throws(
    () => migrateDown(driver, 7),
    error => error instanceof Error && error.code === 'storage_migration_failed',
  );
  assert.equal(globalCount(driver, 'managed_config'), 1);
  assert.equal(globalCount(driver, 'managed_config_confirmation'), 0);
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 8`)?.version, 8);
  driver.run(`DELETE FROM managed_config`);

  // 有确认行（配置表清空）→ 同样 down 抛错并回滚。
  const scopeB = makeScope('live', 'acct_issue_72_mc12_b');
  const repoB = new TradeRepository(driver, scopeB);
  seedAccount(repoB, scopeB);
  driver.run(
    `INSERT INTO managed_config_confirmation
       (mode, account_id, config_digest, confirmed_at, expires_at, consumed_at, consumed_request_id, request_id)
     VALUES (?, ?, 'digest', ?, ?, NULL, NULL, 'req')`,
    [scopeB.mode, scopeB.account_id, NOW, '2026-12-28T02:00:00.000Z'],
  );
  assert.throws(
    () => migrateDown(driver, 7),
    error => error instanceof Error && error.code === 'storage_migration_failed',
  );
  assert.equal(globalCount(driver, 'managed_config_confirmation'), 1);
  assert.equal(driver.get(`SELECT version FROM schema_migrations WHERE version = 8`)?.version, 8);
  assert.ok(
    driver
      .all(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .map(row => String(row.name))
      .includes('managed_config_confirmation'),
  );
  driver.run(`DELETE FROM managed_config_confirmation`);

  // 两表清空后可正常回滚。
  const emptyDown = migrateDown(driver, 7);
  assert.equal(emptyDown.to, 7);
  driver.close();
});

/* -------------------------------------------------------------------------- */
/* R-72-1 确认类 request_id 按 payload.kind 隔离（ArchBot 裁定 msg_347fbc04d93f） */
/* -------------------------------------------------------------------------- */

test('#72 R-72-1 confirm 后同 request_id revoke 抛 trade_duplicate_id、确认行与审计零变化', () => {
  const { driver, scope, service } = setup('r72-1-confirm-revoke');
  const requestId = 'req-r72-1-confirm-then-revoke';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-confirm-revoke') });
  service.confirm({ ...ctx(requestId), expires_at: '2026-12-28T05:00:00.000Z' });

  const before = stateOf(driver, scope);
  assert.throws(
    () => service.revoke(ctx(requestId)),
    error => error instanceof TradeError && error.code === 'trade_duplicate_id',
  );
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope).request_id, requestId);
  assert.equal(countConsumeAudits(driver, scope), 0);
});

test('#72 R-72-1 confirm 后同 request_id consume 抛 trade_duplicate_id、零消费标记与零消费审计', () => {
  const { driver, scope, service } = setup('r72-1-confirm-consume');
  const requestId = 'req-r72-1-confirm-then-consume';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-confirm-consume') });
  service.confirm({ ...ctx(requestId), expires_at: '2026-12-28T05:00:00.000Z' });

  const before = stateOf(driver, scope);
  assert.throws(
    () => service.consume(ctx(requestId)),
    error => error instanceof TradeError && error.code === 'trade_duplicate_id',
  );
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope).consumed_at, null);
  assert.equal(countConsumeAudits(driver, scope), 0);
});

test('#72 R-72-1 配置改写删确认行后 confirm 同 request_id 重放抛 trade_duplicate_id、零写', () => {
  const { driver, scope, service } = setup('r72-1-confirm-stale');
  const requestId = 'req-r72-1-confirm-stale';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-stale-1') });
  service.confirm({ ...ctx(requestId), expires_at: '2026-12-28T05:00:00.000Z' });
  service.setConfig({
    ...BASE_INPUT,
    reserve_ratio: '0.20000000',
    ...ctx('req-r72-1-set-stale-2'),
  });

  const before = stateOf(driver, scope);
  assert.throws(
    () => service.confirm({ ...ctx(requestId), expires_at: '2026-12-28T05:00:00.000Z' }),
    error => error instanceof TradeError && error.code === 'trade_duplicate_id',
  );
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope), null);
});

test('#72 R-72-1 revoke 后新 confirm 再用旧 revoke request_id 抛 trade_duplicate_id、新确认保留', () => {
  const { driver, scope, service } = setup('r72-1-revoke-reconfirm');
  const revokeRequestId = 'req-r72-1-revoke-replay';
  const confirmY = 'req-r72-1-confirm-y';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-revoke-reconfirm') });
  service.confirm({ ...ctx('req-r72-1-confirm-a'), expires_at: '2026-12-28T05:00:00.000Z' });
  service.revoke(ctx(revokeRequestId));
  service.confirm({ ...ctx(confirmY), expires_at: '2026-12-28T06:00:00.000Z' });

  const before = stateOf(driver, scope);
  assert.throws(
    () => service.revoke(ctx(revokeRequestId)),
    error => error instanceof TradeError && error.code === 'trade_duplicate_id',
  );
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope).request_id, confirmY);
});

test('#72 R-72-1 confirm 同 kind 正重放返回首次 event 与同一 digest、行与审计零变化', () => {
  const { driver, scope, service } = setup('r72-1-confirm-replay');
  const requestId = 'req-r72-1-confirm-replay';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-confirm-replay') });
  const first = service.confirm({ ...ctx(requestId), expires_at: '2026-12-28T05:00:00.000Z' });
  const rowBefore = confirmationRow(driver, scope);
  const before = stateOf(driver, scope);

  const replay = service.confirm({ ...ctx(requestId), expires_at: '2026-12-28T05:00:00.000Z' });
  assert.equal(replay.audit_event_id, first.audit_event_id);
  assert.equal(replay.digest, first.digest);
  assert.deepEqual(confirmationRow(driver, scope), rowBefore);
  assert.equal(rowBefore.request_id, requestId);
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(auditsByRequest(driver, scope, requestId).length, 1);
});

test('#72 R-72-1 revoke 同 kind 正重放返回首次 event、审计不增且确认行仍为 0', () => {
  const { driver, scope, service } = setup('r72-1-revoke-replay');
  const revokeRequestId = 'req-r72-1-revoke-replay';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-revoke-replay') });
  service.confirm({ ...ctx('req-r72-1-confirm-replay-a'), expires_at: '2026-12-28T05:00:00.000Z' });
  const first = service.revoke(ctx(revokeRequestId));
  const before = stateOf(driver, scope);

  const replay = service.revoke(ctx(revokeRequestId));
  assert.equal(replay.audit_event_id, first.audit_event_id);
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope), null);
  assert.equal(auditsByRequest(driver, scope, revokeRequestId).length, 1);
});

test('#72 R-72-1 consume 同 kind 正重放返回 unavailable、consumed_at 保持首次值且零新增审计', () => {
  const { driver, scope, service } = setup('r72-1-consume-replay');
  const requestId = 'req-r72-1-consume-replay';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-consume-replay') });
  service.confirm({ ...ctx('req-r72-1-confirm-consume-replay'), expires_at: '2026-12-28T05:00:00.000Z' });
  const first = service.consume(ctx(requestId));
  assert.equal(first.ok, true);
  const consumedAt = confirmationRow(driver, scope).consumed_at;
  const before = stateOf(driver, scope);

  const replay = service.consume(ctx(requestId));
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'managed_confirmation_unavailable');
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope).consumed_at, consumedAt);
  assert.equal(countConsumeAudits(driver, scope), 1);
  assert.equal(auditsByRequest(driver, scope, requestId).length, 1);
});

test('#72 R-72-1 consume 成功后同 request_id confirm 抛 trade_duplicate_id、确认行仍属首次 confirm', () => {
  const { driver, scope, service } = setup('r72-1-consume-then-confirm');
  const confirmRequestId = 'req-r72-1-consume-confirm-first';
  const consumeRequestId = 'req-r72-1-consume-confirm-consume';
  service.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-set-consume-confirm') });
  service.confirm({ ...ctx(confirmRequestId), expires_at: '2026-12-28T05:00:00.000Z' });
  assert.equal(service.consume(ctx(consumeRequestId)).ok, true);
  const before = stateOf(driver, scope);

  assert.throws(
    () => service.confirm({ ...ctx(consumeRequestId), expires_at: '2026-12-28T06:00:00.000Z' }),
    error => error instanceof TradeError && error.code === 'trade_duplicate_id',
  );
  assert.deepEqual(stateOf(driver, scope), before);
  assert.equal(confirmationRow(driver, scope).request_id, confirmRequestId);
  assert.equal(auditsByRequest(driver, scope, consumeRequestId).length, 1);
  assert.equal(auditsByRequest(driver, scope, confirmRequestId).length, 1);
});

test('#72 R-72-1 双连接交叉消费恰一赢家、两边消费标记一致且仅一条消费审计', () => {
  const filePath = newDbPath('r72-1-cross-consume');
  const scope = makeScope('live', 'acct_issue_72_r72_1_cross');
  const driverA = openMigrated(filePath);
  const repositoryA = new TradeRepository(driverA, scope);
  seedAccount(repositoryA, scope);
  const serviceA = new ManagedConfigService({ db: driverA, scope, repository: repositoryA, now: () => NOW });

  // 第二条独立连接共用同一迁移库（migrateUp 此时为幂等无操作）。
  const driverB = openMigrated(filePath);
  const repositoryB = new TradeRepository(driverB, scope);
  const serviceB = new ManagedConfigService({ db: driverB, scope, repository: repositoryB, now: () => NOW });

  serviceA.setConfig({ ...BASE_INPUT, ...ctx('req-r72-1-cross-set') });
  serviceA.confirm({ ...ctx('req-r72-1-cross-confirm-1'), expires_at: '2026-12-28T09:00:00.000Z' });

  const firstA = serviceA.consume({ ...ctx('req-r72-1-cross-consume-a') });
  assert.equal(firstA.ok, true);
  const secondB = serviceB.consume({ ...ctx('req-r72-1-cross-consume-b') });
  assert.equal(secondB.ok, false);
  assert.equal(secondB.reason, 'managed_confirmation_unavailable');

  const rowA1 = confirmationRow(driverA, scope);
  const rowB1 = confirmationRow(driverB, scope);
  assert.deepEqual(rowB1, rowA1);
  assert.equal(rowA1.consumed_at, NOW);
  assert.equal(rowA1.consumed_request_id, 'req-r72-1-cross-consume-a');
  assert.equal(countConsumeAudits(driverA, scope), 1);
  assert.equal(countConsumeAudits(driverB, scope), 1);

  // 覆盖确认后反向顺序（B 先、A 后）同样恰一赢家。
  serviceA.confirm({ ...ctx('req-r72-1-cross-confirm-2'), expires_at: '2026-12-28T10:00:00.000Z' });
  const firstB = serviceB.consume({ ...ctx('req-r72-1-cross-consume-c') });
  assert.equal(firstB.ok, true);
  const secondA = serviceA.consume({ ...ctx('req-r72-1-cross-consume-d') });
  assert.equal(secondA.ok, false);
  assert.equal(secondA.reason, 'managed_confirmation_unavailable');

  const rowA2 = confirmationRow(driverA, scope);
  const rowB2 = confirmationRow(driverB, scope);
  assert.deepEqual(rowB2, rowA2);
  assert.equal(rowA2.consumed_request_id, 'req-r72-1-cross-consume-c');
  assert.equal(countConsumeAudits(driverA, scope), 2);
  assert.equal(countConsumeAudits(driverB, scope), 2);
  assert.equal(auditsByRequest(driverA, scope, 'req-r72-1-cross-consume-d').length, 0);
  assert.equal(auditsByRequest(driverB, scope, 'req-r72-1-cross-consume-d').length, 0);

  driverA.close();
  driverB.close();
});
