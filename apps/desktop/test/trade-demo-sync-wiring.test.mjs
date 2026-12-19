/**
 * #197 接线实现验收（R1 事实来源 / R2 一致性 / R3 调用方契约 + 契约 v1.2 两条强制输入）。
 *
 * 覆盖：
 * 1. R3：demo-sync 的调用方在主进程 trade 服务层；重复调用幂等；无新增渲染侧 IPC 通道；
 * 2. R1：订单状态事实来源是已确认快照写下的订单行，意图行只是最小关联行（link_only）；
 * 3. R2：#40 恢复对账与 #61 重连对账在规则 2 上同结论，且不反向误报；
 * 4. 契约 v1.2 ①：规则 2/3 只对 strategy 持仓；规则 6 适用全部成交；
 * 5. 契约 v1.2 ②：「订单费用含未逐笔部分」场景下 order_fee_mismatch 的实测结论。
 *
 * 全部为本地 fake / 合成数据，无网络、无真实凭证、无下单 / 撤单。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildLocalDemoDataset } from '../dist/main/demo-sync-fixture.js';
import { DemoSyncService } from '../dist/main/demo-sync-service.js';
import { TradeSession } from '../dist/main/trade-session.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  FakeDemoReadOnlyQueryPort,
  TradeRepository,
  makeScope,
  recoverAfterRestart,
} from '../dist/trade/index.js';

const SCOPE = makeScope('demo', 'acct_demo_wiring');
const NOW = '2026-12-19T00:00:00Z';
const tempDirs = [];

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function openScope() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-wiring-'));
  tempDirs.push(directory);
  const databaseFilePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath: databaseFilePath });
  driver.open();
  migrateUp(driver);
  return { databaseFilePath, driver, repository: new TradeRepository(driver, SCOPE) };
}

function openSession(databaseFilePath, now = NOW, mode = 'demo') {
  return new TradeSession({ mode, accountId: SCOPE.account_id, databaseFilePath, now: () => now });
}

function syncRows(driver) {
  return Object.fromEntries(['order_intents', 'orders', 'fills', 'positions', 'ledger_entries'].map(table => [
    table,
    driver.all(`SELECT * FROM ${table} WHERE mode = ? AND account_id = ? ORDER BY rowid`,
      [SCOPE.mode, SCOPE.account_id]),
  ]));
}

function persistedRows(databaseFilePath) {
  const driver = new SqliteDriver({ filePath: databaseFilePath });
  driver.open();
  try {
    return syncRows(driver);
  } finally {
    driver.close();
  }
}

const NO_WRITES = {
  orders: 0, fills: 0, positions: 0, ledger_entries: 0, skipped_duplicates: 0, updated: 0,
};
const LATER = '2026-12-19T00:01:05Z';

function dataset(observedAt = NOW) {
  return buildLocalDemoDataset(SCOPE, observedAt);
}

function makeService(driver, repository, data = dataset()) {
  return new DemoSyncService({
    driver,
    repository,
    dataset: data,
    now: () => NOW,
  });
}

function diagnostics(result) {
  return result.unknowns.map(row => row.diagnostic);
}

function ethPosition(overrides = {}) {
  return {
    entity_id: 'exchange_position_eth_0001',
    position_id: 'pos_demo_eth_0001',
    instId: 'ETH-USDT',
    base_ccy: 'ETH',
    quote_ccy: 'USDT',
    ownership: 'strategy',
    direction: 'long',
    state: 'open',
    quantity: '0.40000000',
    average_entry_price: '2000.00000000',
    realized_pnl: '0',
    margin: '0',
    leverage: '1',
    opened_at: NOW,
    updated_at: NOW,
    confirmation: 'confirmed',
    ...overrides,
  };
}

function upsertLocalPosition(repository, position, scope = SCOPE) {
  repository.upsertPosition(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    position_id: position.position_id,
    instId: position.instId,
    base_ccy: position.base_ccy,
    quote_ccy: position.quote_ccy,
    ownership: position.ownership,
    direction: position.direction,
    state: position.state,
    quantity: position.quantity,
    average_entry_price: position.average_entry_price,
    realized_pnl: position.realized_pnl,
    margin: position.margin,
    leverage: position.leverage,
    opened_at: position.opened_at,
    updated_at: position.updated_at,
  });
}

function upsertLocalProtection(repository, protection, scope = SCOPE) {
  repository.upsertProtection(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    protection_id: protection.protection_id,
    position_id: protection.position_id,
    kind: protection.kind ?? 'stop_loss',
    state: protection.state ?? 'active',
    quantity: protection.quantity,
    trigger_price: protection.trigger_price ?? '95.00000000',
    confirmation_source: 'sandbox_sim',
    exchange_order_id: null,
    reason_code: null,
    created_at: NOW,
    updated_at: NOW,
  });
}

test('B1：TradeSession 关闭重开并推进观测时钟，同库零变更', async () => {
  const { databaseFilePath, driver } = openScope();
  driver.close();
  const firstSession = openSession(databaseFilePath);
  const first = await firstSession.syncDemoSnapshot();
  firstSession.close();
  assert.equal(first.sync.status, 'consistent');
  assert.deepEqual(first.sync.applied, { ...NO_WRITES, orders: 1, fills: 1, positions: 1, ledger_entries: 1 });
  assert.equal(first.sync.account_report.observed_at, new Date(NOW).toISOString());
  const before = persistedRows(databaseFilePath);
  assert.ok(Object.values(before).every(rows => rows.length === 1));
  assert.notEqual(before.fills[0].filled_at, first.sync.account_report.observed_at);
  assert.notEqual(before.positions[0].opened_at, first.sync.account_report.observed_at);
  await assertRestartUnchanged(databaseFilePath, before);

  const sandbox = openSession(databaseFilePath, LATER, 'sandbox');
  assert.equal(await sandbox.syncDemoSnapshot(), null);
  sandbox.close();
});

async function assertRestartUnchanged(databaseFilePath, before) {
  const session = openSession(databaseFilePath, LATER);
  const outcome = await session.syncDemoSnapshot();
  session.close();
  assert.deepEqual(diagnostics(outcome.sync), []);
  assert.equal(outcome.sync.status, 'consistent');
  assert.equal(outcome.sync.account_report.observed_at, new Date(LATER).toISOString());
  assert.deepEqual(outcome.sync.applied, { ...NO_WRITES, skipped_duplicates: 3 });
  assert.deepEqual(persistedRows(databaseFilePath), before);
}

function legacyDataset() {
  const timestamp = new Date(NOW).toISOString();
  const data = dataset(timestamp);
  // e17fcf3 把观测时钟同时用作订单、成交与持仓的实体时钟。
  return {
    ...data,
    orders: data.orders.map(row => ({ ...row, created_at: timestamp, updated_at: timestamp })),
    fills: data.fills.map(row => ({ ...row, filled_at: timestamp })),
    positions: data.positions.map(row => ({ ...row, opened_at: timestamp, updated_at: timestamp })),
  };
}

test('B1：重开 e17fcf3 口径的既有合成库，不迁移且保留原时间事实', async () => {
  const { databaseFilePath, driver, repository } = openScope();
  const { sync } = await makeService(driver, repository, legacyDataset()).syncOnce();
  assert.equal(sync.status, 'consistent');
  const before = syncRows(driver);
  for (const timestamp of [before.orders[0].created_at, before.fills[0].filled_at,
    before.positions[0].opened_at, before.ledger_entries[0].occurred_at]) {
    assert.equal(timestamp, new Date(NOW).toISOString());
  }
  driver.close();
  await assertRestartUnchanged(databaseFilePath, before);
});

test('B1：同样的 ID 不会把不同来源的时间当作旧 fixture 事实', async () => {
  const { databaseFilePath, driver, repository } = openScope();
  const data = legacyDataset();
  data.orders[0].entity_id = 'other_confirmed_order';
  assert.equal((await makeService(driver, repository, data).syncOnce()).sync.status, 'consistent');
  const before = syncRows(driver);
  driver.close();
  const session = openSession(databaseFilePath, LATER);
  const { sync } = await session.syncDemoSnapshot();
  session.close();
  assert.equal(sync.status, 'unknown');
  assert.deepEqual(diagnostics(sync), ['fill_content_conflict', 'order_content_conflict', 'position_content_conflict']);
  assert.deepEqual(sync.applied, NO_WRITES);
  assert.deepEqual(persistedRows(databaseFilePath), before);
});

function addUnconfirmedEthFill(data) {
  data.fills.push({
    ...data.fills[0],
    entity_id: 'fill_demo_eth_gate3',
    fill_id: 'fill_demo_eth_gate3',
    client_order_id: 'ord_demo_eth_gate3',
    instId: 'ETH-USDT',
    confirmation: 'unconfirmed',
  });
}

for (const { name, mutate, expectedDiagnostics, protectEth } of [
  {
    name: '闸门 1：信封缺失',
    mutate: data => { delete data.orders; },
    expectedDiagnostics: ['entity_field_missing'],
  },
  {
    name: '闸门 2：快照过期',
    mutate: data => { data.observed_at = '2026-12-18T23:58:00Z'; },
    expectedDiagnostics: Array(4).fill('snapshot_stale'),
  },
  {
    name: '闸门 3：有效 BTC / 未确认 ETH，有 ETH 策略保护',
    mutate: addUnconfirmedEthFill,
    expectedDiagnostics: ['entity_not_confirmed'],
    protectEth: true,
  },
  {
    name: '闸门 3：有效 BTC / 未确认 ETH，无 ETH 策略保护',
    mutate: addUnconfirmedEthFill,
    expectedDiagnostics: ['entity_not_confirmed'],
  },
]) {
  test(`B2 ${name}：证据不可用且规则 2 未比较`, async () => {
    const { driver, repository } = openScope();
    const data = dataset();
    mutate(data);
    const protectedPositions = protectEth ? [data.positions[0], ethPosition()] : [data.positions[0]];
    for (const position of protectedPositions) {
      upsertLocalPosition(repository, position);
      upsertLocalProtection(repository, {
        protection_id: `prot_${position.position_id}`,
        position_id: position.position_id,
        quantity: position.quantity,
      });
    }
    const before = syncRows(driver);
    const outcome = await makeService(driver, repository, data).syncOnce();
    assertFailClosed(outcome.sync, expectedDiagnostics);
    assert.deepEqual(syncRows(driver), before);
    assert.deepEqual(outcome.sync.confirmed_fills, []);
    assert.equal(outcome.sync.rule_checks_evaluated, false);
    assert.equal(outcome.rule_2_sync_unknown, null);
    assert.equal(outcome.rule_2_recovery_unknown, null);
    assert.equal(outcome.rule_2_agrees, null);
    assert.deepEqual(outcome.recovery.unknowns.filter(row => row.rule === 2), []);
    assert.deepEqual(outcome.recovery.positions
      .filter(row => row.pending.includes('rule_2_requires_confirmed_fills'))
      .map(row => row.position_id).sort(), protectedPositions.map(row => row.position_id).sort());
    driver.close();
  });
}

function assertFailClosed(sync, expectedDiagnostics) {
  assert.equal(sync.status, 'unknown');
  assert.equal(sync.unknown_state, true);
  assert.equal(sync.new_risk_allowed, false);
  assert.equal(sync.new_risk_reason_code, 'unknown_state_reconcile_required');
  assert.deepEqual(diagnostics(sync), expectedDiagnostics);
  assert.deepEqual(sync.applied, NO_WRITES);
}

test('R3 接线：调用方在主进程 trade 服务层，重复调用幂等，且没有新增渲染侧 IPC 通道', async () => {
  const { driver, repository } = openScope();
  const svc = makeService(driver, repository);

  const first = await svc.syncOnce();
  assert.equal(first.sync.status, 'consistent');
  assert.equal(first.sync.unknown_state, false);
  assert.equal(first.sync.applied.orders, 1);
  assert.equal(first.sync.applied.fills, 1);
  assert.equal(first.sync.applied.positions, 1);
  assert.equal(first.sync.applied.ledger_entries, 1);

  const second = await svc.syncOnce();
  assert.equal(second.sync.status, 'consistent');
  assert.equal(second.sync.applied.orders, 0);
  assert.equal(second.sync.applied.fills, 0);
  assert.equal(second.sync.applied.positions, 0);
  assert.equal(second.sync.applied.ledger_entries, 0);
  assert.equal(second.sync.applied.skipped_duplicates, 3);
  assert.equal(repository.listAllOrders(SCOPE).length, 1);
  assert.equal(repository.listAllFills(SCOPE).length, 1);
  assert.equal(repository.listAllPositions(SCOPE).length, 1);
  assert.equal(repository.listAllLedgerEntries(SCOPE).length, 1);

  // 没有新增渲染侧触发同步的通道。
  assert.ok(
    Object.values(IPC_CHANNELS).every(channel => !/sync|demo/i.test(channel)),
    `出现了疑似同步通道：${Object.values(IPC_CHANNELS).join(',')}`,
  );
  // 注入端口没有下单 / 撤单入口（类型层面不存在重发）。
  const port = new FakeDemoReadOnlyQueryPort(dataset());
  assert.equal(port.submitOrder, undefined);
  assert.equal(port.cancelOrder, undefined);
  assert.equal(port.writable, false);
});

test('R1 事实来源：订单状态来自已确认快照，意图行只是最小关联行', async () => {
  const { driver, repository } = openScope();
  const svc = makeService(driver, repository);
  const outcome = await svc.syncOnce();
  assert.equal(outcome.sync.status, 'consistent');

  const intents = driver.all(
    'SELECT client_intent_id, state, payload FROM order_intents WHERE mode = ? AND account_id = ?',
    [SCOPE.mode, SCOPE.account_id],
  );
  assert.equal(intents.length, 1);
  assert.equal(intents[0].state, 'awaiting_submit');
  assert.equal(JSON.parse(intents[0].payload).role, 'link_only');

  assert.equal(outcome.order_facts.length, 1);
  assert.equal(outcome.order_facts[0].source, 'exchange_confirmed_snapshot');
  assert.equal(outcome.order_facts[0].state, 'filled');
  assert.equal(outcome.order_facts[0].recorded_matches_reported, true);
  assert.equal(outcome.recovery.unknown_state, false);
  assert.equal(outcome.recovery.orders[0].state, 'filled');
  assert.equal(outcome.recovery.orders[0].reconciled, true);

  // 意图状态机即便把意图行推到 unknown，订单状态结论也不变（意图行不是状态来源）。
  driver.run(
    'UPDATE order_intents SET state = ? WHERE mode = ? AND account_id = ?',
    ['unknown', SCOPE.mode, SCOPE.account_id],
  );
  const after = await svc.syncOnce();
  assert.equal(after.recovery.unknown_state, false);
  assert.equal(after.recovery.orders[0].state, 'filled');
  assert.equal(after.order_facts[0].state, 'filled');
  assert.equal(after.sync.status, 'consistent');
});

test('R2 规则 2：#61 与 #40 同结论（场景 A 都有成交 / 场景 B 快照无成交）', async () => {
  // 场景 A：生效保护 + 快照已确认成交 → 两侧都不判未知。
  {
    const { driver, repository } = openScope();
    const svc = makeService(driver, repository);
    assert.equal((await svc.syncOnce()).sync.status, 'consistent');
    upsertLocalProtection(repository, {
      protection_id: 'prot_demo_0001',
      position_id: 'pos_demo_local_0001',
      quantity: '0.40000000',
    });
    const outcome = await svc.syncOnce();
    assert.equal(outcome.sync.status, 'consistent');
    assert.ok(!diagnostics(outcome.sync).includes('protection_without_fills'));
    assert.equal(outcome.recovery.unknowns.filter(row => row.rule === 2).length, 0);
    assert.equal(outcome.rule_2_agrees, true);
    assert.equal(outcome.rule_2_sync_unknown, false);
    assert.equal(outcome.rule_2_recovery_unknown, false);
  }

  // 场景 B：生效保护 + 该品种快照无成交 → 两侧都判未知（规则 2 同结论）。
  {
    const { driver, repository } = openScope();
    const data = dataset();
    data.positions = [data.positions[0], ethPosition()];
    upsertLocalPosition(repository, ethPosition());
    upsertLocalProtection(repository, {
      protection_id: 'prot_demo_eth_0001',
      position_id: 'pos_demo_eth_0001',
      quantity: '0.40000000',
      trigger_price: '1900.00000000',
    });
    const outcome = await makeService(driver, repository, data).syncOnce();
    assert.equal(outcome.sync.status, 'unknown');
    assert.ok(diagnostics(outcome.sync).includes('protection_without_fills'));
    assert.equal(outcome.recovery.unknowns.filter(row => row.rule === 2).length, 1);
    assert.equal(outcome.rule_2_agrees, true);
    assert.equal(outcome.rule_2_sync_unknown, true);
    assert.equal(outcome.rule_2_recovery_unknown, true);
  }
});

for (const mapped of [false, true]) {
  test(`契约 v1.3 R2：${mapped ? '快照有映射 ETH 仓' : '快照漏掉本地 ETH 仓'}，规则 2 逐仓只报一次`, async t => {
    const { driver, repository } = openScope();
    t.after(() => driver.close());
    const data = dataset(); // 完整有效的 BTC 仓位与成交不能作为 ETH 的成交证据。
    const position = ethPosition();
    if (mapped) data.positions.push(position);
    upsertLocalPosition(repository, position);
    for (const kind of ['stop_loss', 'take_profit']) {
      upsertLocalProtection(repository, {
        protection_id: `prot_eth_${kind}`, position_id: position.position_id, kind, quantity: position.quantity,
      });
    }
    const before = syncRows(driver);
    const protections = repository.listAllProtections(SCOPE);
    assert.deepEqual(repository.listAllFills(SCOPE), []);
    const service = makeService(driver, repository, data);
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await service.syncOnce();
      const positionDiagnostic = mapped ? 'position_quantity_mismatch' : 'local_position_not_confirmed';
      assertFailClosed(outcome.sync, [positionDiagnostic, 'protection_without_fills']);
      assert.deepEqual(outcome.sync.unknowns.map(row => row.entity), [position.position_id, position.position_id]);
      assert.equal(outcome.sync.rule_checks_evaluated, true);
      assert.deepEqual(outcome.sync.confirmed_fills.map(row => row.instId), ['BTC-USDT']);
      assert.equal(outcome.rule_2_sync_unknown, true);
      assert.equal(outcome.rule_2_recovery_unknown, true);
      assert.equal(outcome.rule_2_agrees, true);
      assert.deepEqual(outcome.recovery.unknowns.filter(row => row.rule === 2).map(row => row.entity),
        [`position:${position.position_id}`]);
      assert.deepEqual(syncRows(driver), before);
      assert.deepEqual(repository.listAllProtections(SCOPE), protections);
    }
  });
}

test('契约 v1.3 R2：同 ID 的跨账户 / 模式保护不计入本地仓，pending 不算生效', async t => {
  const { driver, repository } = openScope();
  t.after(() => driver.close());
  const position = ethPosition();
  const protection = {
    protection_id: 'prot_eth_scoped', position_id: position.position_id, quantity: position.quantity,
  };
  upsertLocalPosition(repository, position);
  upsertLocalProtection(repository, { ...protection, state: 'pending' });
  for (const scope of [makeScope('demo', 'acct_other'), makeScope('sandbox', SCOPE.account_id)]) {
    const other = new TradeRepository(driver, scope);
    upsertLocalPosition(other, position, scope);
    upsertLocalProtection(other, protection, scope);
  }
  const before = syncRows(driver);
  const outcome = await makeService(driver, repository).syncOnce();
  assertFailClosed(outcome.sync, ['local_position_not_confirmed']);
  assert.equal(outcome.sync.rule_checks_evaluated, true);
  assert.equal(outcome.rule_2_sync_unknown, false);
  assert.equal(outcome.rule_2_recovery_unknown, false);
  assert.equal(outcome.rule_2_agrees, true);
  assert.deepEqual(syncRows(driver), before);
});

test('契约 v1.2 ①：本地无成交但快照已确认成交时，不得判缺成交（不反向误报）', async () => {
  const { driver, repository } = openScope();
  const data = dataset();

  // 本地先有持仓与生效保护，但**没有任何本地成交**。
  upsertLocalPosition(repository, data.positions[0]);
  upsertLocalProtection(repository, {
    protection_id: 'prot_demo_0001',
    position_id: 'pos_demo_local_0001',
    quantity: '0.40000000',
  });
  assert.equal(repository.listAllFills(SCOPE).length, 0);

  // #40 在拿不到已确认快照证据时：不得据此判缺成交，只报边界（pending），也不得出相反结论。
  const withoutEvidence = recoverAfterRestart(driver, SCOPE);
  assert.equal(withoutEvidence.unknowns.filter(row => row.rule === 2).length, 0);
  const report = withoutEvidence.positions.find(row => row.position_id === 'pos_demo_local_0001');
  assert.ok(report.pending.includes('rule_2_requires_confirmed_fills'));

  // #61（快照已确认成交）与 #40（喂入同一份已确认成交证据）都不得判缺成交。
  const outcome = await makeService(driver, repository, data).syncOnce();
  assert.equal(outcome.sync.status, 'consistent');
  assert.ok(!diagnostics(outcome.sync).includes('protection_without_fills'));
  assert.equal(outcome.recovery.unknowns.filter(row => row.rule === 2).length, 0);
  assert.equal(outcome.rule_2_agrees, true);
});

test('契约 v1.2 ①：规则 2 / 3 只对 strategy 持仓判定（外部持仓不判）', async () => {
  const { driver, repository } = openScope();
  const data = dataset();
  const external = ethPosition({ ownership: 'external' });
  data.positions = [external];
  data.fills = [];
  data.orders = [];
  data.account_report = { ...data.account_report, fee_total: '0.00000000' };

  upsertLocalPosition(repository, external);
  upsertLocalProtection(repository, {
    protection_id: 'prot_demo_ext_0001',
    position_id: 'pos_demo_eth_0001',
    quantity: '0.40000000',
    trigger_price: '1900.00000000',
  });

  const outcome = await makeService(driver, repository, data).syncOnce();
  assert.ok(!diagnostics(outcome.sync).includes('protection_without_fills'));
  assert.ok(!diagnostics(outcome.sync).includes('protection_exceeds_position'));
  assert.equal(outcome.recovery.unknowns.filter(row => row.rule === 2 || row.rule === 3).length, 0);
  assert.equal(outcome.rule_2_agrees, true);
});

test('B2：完整空成交集，生效策略保护使两侧均判规则 2 unknown', async () => {
  const { driver, repository } = openScope();
  const base = dataset();
  const data = {
    ...base,
    orders: [],
    fills: [],
    account_report: { ...base.account_report, fee_total: '0.00000000' },
  };
  const position = data.positions[0];
  upsertLocalPosition(repository, position);
  upsertLocalProtection(repository, {
    protection_id: 'prot_demo_empty', position_id: position.position_id, quantity: position.quantity,
  });
  const before = syncRows(driver);
  const outcome = await makeService(driver, repository, data).syncOnce();
  assertFailClosed(outcome.sync, ['position_quantity_mismatch', 'protection_without_fills']);
  assert.deepEqual(syncRows(driver), before);
  assert.deepEqual(outcome.sync.confirmed_fills, []);
  assert.equal(outcome.sync.rule_checks_evaluated, true);
  assert.deepEqual(outcome.recovery.unknowns.filter(row => row.rule === 2).map(({ entity, reason_code }) =>
    ({ entity, reason_code })), [{
    entity: `position:${position.position_id}`, reason_code: 'unknown_state_reconcile_required',
  }]);
  assert.ok(!outcome.recovery.positions[0].pending.includes('rule_2_requires_confirmed_fills'));
  assert.equal(outcome.rule_2_sync_unknown, true);
  assert.equal(outcome.rule_2_recovery_unknown, true);
  assert.equal(outcome.rule_2_agrees, true);
  driver.close();
});

test('契约 v1.2 ②：「订单费用含未逐笔部分」场景下 order_fee_mismatch 的实测结论', async () => {
  const { driver, repository } = openScope();
  const data = dataset();
  // 订单手续费 = 逐笔成交手续费 0.01990000 + 未逐笔 itemize 部分 0.00510000。
  data.orders[0].fee_total = '0.02500000';

  const first = await makeService(driver, repository, data).syncOnce();
  assert.equal(first.sync.status, 'unknown');
  assert.ok(diagnostics(first.sync).includes('order_fee_mismatch'));
  assert.equal(first.sync.applied.orders, 0);
  assert.equal(first.sync.applied.fills, 0);
  assert.equal(first.sync.applied.ledger_entries, 0);
  assert.equal(repository.listAllOrders(SCOPE).length, 0);
  assert.equal(repository.listAllFills(SCOPE).length, 0);

  // 重复同步：同一份快照下结论不变（持续判未知，且没有任何行被写入）。
  const second = await makeService(driver, repository, data).syncOnce();
  assert.equal(second.sync.status, 'unknown');
  assert.ok(diagnostics(second.sync).includes('order_fee_mismatch'));
  assert.equal(second.sync.applied.fills, 0);
  assert.equal(repository.listAllOrders(SCOPE).length, 0);
  assert.equal(repository.listAllFills(SCOPE).length, 0);

  // 对照：逐笔手续费完全对得上的同一场景不产生未知。
  const { driver: driver2, repository: repository2 } = openScope();
  const aligned = await makeService(driver2, repository2, dataset()).syncOnce();
  assert.equal(aligned.sync.status, 'consistent');
  assert.ok(!diagnostics(aligned.sync).includes('order_fee_mismatch'));
});
