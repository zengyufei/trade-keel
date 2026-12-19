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
  const driver = new SqliteDriver({ filePath: path.join(directory, 'trade-keel.sqlite3') });
  driver.open();
  migrateUp(driver);
  return { driver, repository: new TradeRepository(driver, SCOPE) };
}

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

function upsertLocalPosition(repository, position) {
  repository.upsertPosition(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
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

function upsertLocalProtection(repository, protection) {
  repository.upsertProtection(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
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

test('契约 v1.2 ① 同一证据来源：未通过 #61 校验的成交不得被 #40 当作已确认证据', async () => {
  const { driver, repository } = openScope();
  const data = dataset();
  // 构造一条**未确认**的成交：#61 闸门 3 校验不通过 → #61 判 unknown 且一行不写。
  data.fills = [
    ...data.fills,
    {
      ...data.fills[0],
      entity_id: 'fill_demo_eth_0001',
      fill_id: 'fill_demo_eth_0001',
      client_order_id: 'ord_demo_eth_0001',
      instId: 'ETH-USDT',
      confirmation: 'unconfirmed',
    },
  ];
  // 本地先有 ETH 策略持仓与生效保护：该持仓在快照里没有任何**已确认**成交。
  upsertLocalPosition(repository, ethPosition());
  upsertLocalProtection(repository, {
    protection_id: 'prot_demo_eth_0001',
    position_id: 'pos_demo_eth_0001',
    quantity: '0.40000000',
    trigger_price: '1900.00000000',
  });

  const outcome = await makeService(driver, repository, data).syncOnce();

  // #61：判未知、一行不写。
  assert.equal(outcome.sync.status, 'unknown');
  assert.ok(diagnostics(outcome.sync).includes('entity_not_confirmed'));
  assert.equal(outcome.sync.applied.orders, 0);
  assert.equal(outcome.sync.applied.fills, 0);
  assert.equal(repository.listAllFills(SCOPE).length, 0);

  // 证据来源：#40 拿到的必须是 **#61 已校验通过** 的那一份成交（未确认的 ETH 成交不在其中）。
  assert.equal(outcome.sync.rule_checks_evaluated, false);
  assert.equal(outcome.sync.confirmed_fills.length, 1);
  assert.ok(outcome.sync.confirmed_fills.every(fill => fill.instId !== 'ETH-USDT'));

  // #40：那条未确认成交**不得**被当作已确认证据 → ETH 持仓缺已确认成交支撑 → 规则 2 未知。
  assert.equal(outcome.recovery.unknowns.filter(row => row.rule === 2).length, 1);
  assert.equal(outcome.recovery.unknowns.find(row => row.rule === 2).entity, 'position:pos_demo_eth_0001');

  // 两侧同结论（都是未知）。
  assert.equal(outcome.rule_2_sync_unknown, true);
  assert.equal(outcome.rule_2_recovery_unknown, true);
  assert.equal(outcome.rule_2_agrees, true);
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
