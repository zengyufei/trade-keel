/**
 * #74 / REQ-T8-04 / REQ-T8-05 验收：托管停机判定、撤单计划与恢复对账（MH-01…MH-11）。
 *
 * 全部为本地临时 SQLite + 合成数据 + 测试替身端口：零真实网络、零真实凭证、零真实写。
 * 纯函数用例先覆盖 MH-01/MH-02（规划）/MH-06 与静态守卫；主进程编排用例见文件后半。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  evaluateManagedHalt,
  isSignalEligibleAfterResume,
  planEntryCancellations,
} from '../dist/trade/managed-halt.js';
import { verifyAccountRiskObservation } from '../dist/trade/account-risk-input.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  LiveHaltControl,
  ManualDesk,
  SandboxExecutor,
  TradeRepository,
  TradingArmGate,
  createStaticProtectionPort,
  evaluateRiskGate,
  makeScope,
} from '../dist/trade/index.js';
import { DisabledExchangeTransport } from '../dist/trade/transport.js';
import {
  LiveSafetyService,
  buildDrillRecoveryReport,
} from '../dist/main/live-safety-service.js';
import { LiveManagedHaltService } from '../dist/main/live-managed-halt-service.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { maskLiveAccountId } from '../dist/main/live-health-view.js';
import { DEFAULT_REPLAY_INSTRUMENT, withReplayDatabase } from './replay-helpers.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 上海 2026-12-27 10:00（周日）；日锚点 2026-12-27、周锚点 2026-12-21。 */
const AT = '2026-12-27T02:00:00Z';
const DAY = '2026-12-27';
const WEEK = '2026-12-21';
const SCOPE = { mode: 'live', account_id: 'acct_issue_74_managed_halt' };

function haltInputs(overrides = {}) {
  const { day = {}, week = {}, ...rest } = overrides;
  return {
    halt_flags: 'none',
    locked_r: '100.00000000',
    high_water: '1000.00000000',
    adjusted_equity: '1000.00000000',
    day: { period: DAY, opening_e: '1000.00000000', net_pnl: '0.00000000', ...day },
    week: { period: WEEK, opening_e: '1000.00000000', net_pnl: '0.00000000', ...week },
    ...rest,
  };
}

function liveOrder(overrides = {}) {
  return {
    entity_id: 'exch_entry_0001',
    client_order_id: 'cli_entry_0001',
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'open',
    price: '90000.00000000',
    quantity: '0.01000000',
    filled_quantity: '0.00000000',
    average_price: null,
    fee_total: '0.00000000',
    currency: 'USDT',
    created_at: AT,
    updated_at: AT,
    confirmation: 'confirmed',
    ...overrides,
  };
}

function livePosition(overrides = {}) {
  return {
    entity_id: 'exch_pos_0001',
    position_id: 'pos_0001',
    instId: 'BTC-USDT',
    base_ccy: 'BTC',
    quote_ccy: 'USDT',
    ownership: 'strategy',
    direction: 'long',
    state: 'open',
    quantity: '0.01000000',
    average_entry_price: '90000.00000000',
    realized_pnl: '0.00000000',
    margin: '100.00000000',
    leverage: '10.00000000',
    opened_at: AT,
    updated_at: AT,
    confirmation: 'confirmed',
    ...overrides,
  };
}

function decide({ at = AT, inputs = haltInputs(), orders = [], positions = [], available = true } = {}) {
  return evaluateManagedHalt({
    at,
    halt_inputs: inputs,
    orders,
    positions,
    evidence_available: available,
  });
}

// ============================================================ MH-01 阈值边界

test('MH-01 日停机：观测恰等于阈值触发（含等号），低于阈值 none', () => {
  const exact = decide({ inputs: haltInputs({ day: { net_pnl: '-15.00000000' } }) });
  assert.equal(exact.status, 'stop');
  assert.equal(exact.halt_flags, 'daily_stop');
  assert.deepEqual(exact.changes.map(change => change.flag), ['daily_stop']);
  assert.equal(exact.changes[0].reason_code, 'risk_daily_stop');
  assert.equal(exact.changes[0].threshold, '15');
  assert.equal(exact.changes[0].observed, '15');
  assert.equal(exact.reason_code, 'risk_daily_stop');

  const below = decide({ inputs: haltInputs({ day: { net_pnl: '-14.99999999' } }) });
  assert.equal(below.status, 'none');
  assert.equal(below.halt_flags, 'none');
  assert.deepEqual(below.cancel_targets, []);
  assert.equal(below.reason_code, null);
});

test('MH-01 周停机：观测恰等于阈值触发（含等号），低于阈值 none', () => {
  const exact = decide({ inputs: haltInputs({ week: { net_pnl: '-30.00000000' } }) });
  assert.equal(exact.status, 'stop');
  assert.equal(exact.halt_flags, 'weekly_stop');
  assert.equal(exact.changes[0].reason_code, 'risk_weekly_stop');

  const below = decide({ inputs: haltInputs({ week: { net_pnl: '-29.99999999' } }) });
  assert.equal(below.status, 'none');
});

test('MH-01 回撤停机：观测恰等于阈值触发（含等号），低于阈值 none', () => {
  const exact = decide({ inputs: haltInputs({ adjusted_equity: '950.00000000' }) });
  assert.equal(exact.status, 'stop');
  assert.equal(exact.halt_flags, 'drawdown_stop');
  assert.equal(exact.changes[0].reason_code, 'risk_drawdown_stop');

  const below = decide({ inputs: haltInputs({ adjusted_equity: '950.01000000' }) });
  assert.equal(below.status, 'none');
});

test('MH-01 +08:00 锚点：跨日/跨周重置后旧锚点不适用、新锚点才触发', () => {
  // 上海 2026-12-28 00:00：日与周同时翻新。
  const rolloverAt = '2026-12-27T16:00:00Z';
  const stale = decide({
    at: rolloverAt,
    inputs: haltInputs({ day: { period: DAY, net_pnl: '-15.00000000' }, week: { period: WEEK, net_pnl: '-30.00000000' } }),
  });
  assert.equal(stale.status, 'none', '旧锚点周期内的亏损不得在新周期继续触发');
  const fresh = decide({
    at: rolloverAt,
    inputs: haltInputs({
      day: { period: '2026-12-28', net_pnl: '-15.00000000' },
      week: { period: '2026-12-21', net_pnl: '0.00000000' },
    }),
  });
  assert.equal(fresh.status, 'stop');
  assert.equal(fresh.halt_flags, 'daily_stop');

  // 上海 2027-01-04 00:00（周一）：周翻新、日也翻新。
  const weekRolloverAt = '2027-01-03T16:00:00Z';
  const staleWeek = decide({
    at: weekRolloverAt,
    inputs: haltInputs({
      day: { period: '2027-01-04', net_pnl: '0.00000000' },
      week: { period: '2026-12-28', net_pnl: '-30.00000000' },
    }),
  });
  assert.equal(staleWeek.status, 'none');
  const freshWeek = decide({
    at: weekRolloverAt,
    inputs: haltInputs({
      day: { period: '2027-01-04', net_pnl: '0.00000000' },
      week: { period: '2027-01-04', net_pnl: '-30.00000000' },
    }),
  });
  assert.equal(freshWeek.status, 'stop');
  assert.equal(freshWeek.halt_flags, 'weekly_stop');
});

test('MH-01 外部归属（ownership=external）盈亏经既有校验计入 net_pnl 并触发日停机', () => {
  const position = { position_id: 'pos_external_0001', instId: 'BTC-USDT', quantity: '0.01000000', ownership: 'external' };
  const product = {
    ...SCOPE,
    instId: 'BTC-USDT',
    observed_at: AT,
    source: 'account_snapshot',
    mark: { price: '90000.00000000', unit: 'USDT/base', reference: 'mark-ref' },
    positions: [{ ...position, stop_price: '85000.00000000', stop_reference: 'stop-ref',
      calculation_reference: 'calc-ref', stop_risk: '0.00000000' }],
    pnl: { unit: 'USDT', reference: 'pnl-ref', fee_basis: 'unbooked_only',
      gross: '-15.00000000', unbooked_fee: '0.00000000', unbooked_funding: '0.00000000' },
  };
  const verified = verifyAccountRiskObservation({
    scope: SCOPE, at: AT, instId: 'BTC-USDT', positions: [position], max_age_ms: 30000,
    snapshot: { ...SCOPE, evaluated_at: AT, products: [product], stop_risk_unit: 'USDT' },
  });
  assert.ok(verified, '外部归属持仓的观测必须通过既有口径校验');
  const netPnl = verified.net_pnl.toString();
  assert.equal(netPnl, '-15.00000000');
  const decision = decide({ inputs: haltInputs({ day: { net_pnl: netPnl } }) });
  assert.equal(decision.status, 'stop');
  assert.equal(decision.halt_flags, 'daily_stop');
});

test('MH-01 未知证据：证据不可用 → unknown，不撤单、不声称计数', () => {
  const decision = decide({
    available: false,
    inputs: haltInputs({ day: { net_pnl: '-15.00000000' } }),
    orders: [liveOrder()],
    positions: [livePosition()],
  });
  assert.equal(decision.status, 'unknown');
  assert.deepEqual(decision.cancel_targets, []);
  assert.equal(decision.kept_reduce_orders, 0);
  assert.deepEqual(decision.changes, []);
  assert.equal(decision.reason_code, 'unknown_state_reconcile_required');
});

// ============================================================ MH-02 撤单计划

test('MH-02 撤单计划：活动入场单全入目标，减仓侧保留，终结态/关闭持仓不计', () => {
  const longPosition = livePosition();
  const orders = [
    liveOrder({ entity_id: 'exch_entry_new', client_order_id: 'cli_entry_new', state: 'new', side: 'buy' }),
    liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open', state: 'open', side: 'buy' }),
    liveOrder({ entity_id: 'exch_entry_partial', client_order_id: 'cli_entry_partial', state: 'partially_filled', side: 'buy' }),
    liveOrder({ entity_id: 'exch_reduce_sell', client_order_id: 'cli_reduce_sell', state: 'open', side: 'sell' }),
    liveOrder({ entity_id: 'exch_entry_filled', client_order_id: 'cli_entry_filled', state: 'filled', side: 'buy' }),
    liveOrder({ entity_id: 'exch_entry_canceled', client_order_id: 'cli_entry_canceled', state: 'canceled', side: 'buy' }),
    liveOrder({ entity_id: 'exch_bare_eth', client_order_id: 'cli_bare_eth', state: 'open', side: 'buy', instId: 'ETH-USDT' }),
  ];
  const targets = planEntryCancellations(orders, [longPosition]);
  assert.deepEqual(targets.map(target => target.entity_id), [
    'exch_entry_new',
    'exch_entry_open',
    'exch_entry_partial',
    'exch_bare_eth',
  ]);
  for (const target of targets) {
    assert.equal(typeof target.client_order_id, 'string');
    assert.equal(typeof target.instId, 'string');
  }
});

test('MH-02 撤单计划：空头持仓的减仓侧为 buy，关闭持仓不再保护其同向委托', () => {
  const shortPosition = livePosition({ position_id: 'pos_short', direction: 'short', entity_id: 'exch_pos_short' });
  const orders = [
    liveOrder({ entity_id: 'exch_entry_sell', client_order_id: 'cli_entry_sell', state: 'open', side: 'sell' }),
    liveOrder({ entity_id: 'exch_reduce_buy', client_order_id: 'cli_reduce_buy', state: 'open', side: 'buy' }),
  ];
  const shortTargets = planEntryCancellations(orders, [shortPosition]);
  assert.deepEqual(shortTargets.map(target => target.entity_id), ['exch_entry_sell']);

  const closedPosition = livePosition({ state: 'closed', quantity: '0.00000000' });
  const closedTargets = planEntryCancellations(orders, [closedPosition]);
  assert.deepEqual(closedTargets.map(target => target.entity_id), ['exch_entry_sell', 'exch_reduce_buy']);
});

test('MH-02 撤单计划：决策输出同步带上撤单目标与保留计数', () => {
  const decision = decide({
    inputs: haltInputs({ day: { net_pnl: '-15.00000000' } }),
    orders: [
      liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open', side: 'buy' }),
      liveOrder({ entity_id: 'exch_reduce_sell', client_order_id: 'cli_reduce_sell', side: 'sell' }),
    ],
    positions: [livePosition()],
  });
  assert.equal(decision.status, 'stop');
  assert.deepEqual(decision.cancel_targets.map(target => target.entity_id), ['exch_entry_open']);
  assert.equal(decision.kept_reduce_orders, 1);
});

// ============================================================ MH-06 水印判定

test('MH-06 isSignalEligibleAfterResume：严格大于才为真，相等/不可解析为假', () => {
  const watermark = '2026-12-27T02:00:00Z';
  assert.equal(isSignalEligibleAfterResume('2026-12-27T02:00:01Z', watermark), true);
  assert.equal(isSignalEligibleAfterResume(watermark, watermark), false, '相等必须为 false');
  assert.equal(isSignalEligibleAfterResume('2026-12-27T10:00:00+08:00', watermark), false,
    '同一时刻的 +08:00 表达同样为 false');
  assert.equal(isSignalEligibleAfterResume('2026-12-27T01:59:59Z', watermark), false);
  assert.equal(isSignalEligibleAfterResume('not-a-time', watermark), false);
  assert.equal(isSignalEligibleAfterResume('2026-12-27T02:00:01Z', ''), false);
  assert.equal(isSignalEligibleAfterResume('', ''), false);
});

// ============================================================ 静态守卫（MH-11 静态部分）

test('MH-11 静态守卫：阈值只在 account-risk.ts 定义，新模块 0 处阈值/权重字面量', () => {
  const source = fs.readFileSync(path.join(projectRoot, 'src', 'trade', 'managed-halt.ts'), 'utf8');
  assert.equal(/\b(0\.05|0\.015|0\.03|1\.5|0\.329|35\.7|31\.4|67\.1)\b/.test(source), false,
    'managed-halt.ts 不得出现任何阈值/权重字面量');
  assert.match(source, /from '\.\/account-risk'/);
  assert.match(source, /assessAccountHalt/);
  assert.match(source, /haltRejection/);
  const imports = [...source.matchAll(/\bfrom\s+'([^']+)'/g)].map(match => match[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.ok(specifier.startsWith('./') && !specifier.includes('..'),
      `managed-halt.ts 只能 import 同目录相对模块：${specifier}`);
  }
});

test('MH-11 静态守卫：新模块 0 处复制 live-safety 保护判定/保护端口调用', () => {
  const source = fs.readFileSync(path.join(projectRoot, 'src', 'trade', 'managed-halt.ts'), 'utf8');
  for (const forbidden of ['LiveProtection', 'queryProtectionOrders', 'protection_unconfirmed', 'protection_maintenance']) {
    assert.equal(source.includes(forbidden), false, `managed-halt.ts 不得复制保护判定：${forbidden}`);
  }
});

// ============================================================ 主进程编排（服务层）

const SERVICE_SCOPE = makeScope('live', SCOPE.account_id);
const ACTOR = 'svc-operator';

const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function openServiceDatabase(scope = SERVICE_SCOPE) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk74-service-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const repository = new TradeRepository(driver, scope);
  return { driver, repository };
}

/** 已对齐 `+08:00` 日/周锚点的风险状态行；缺省旗标为 none。 */
function seedRiskState(scope, repository, overrides = {}) {
  repository.upsertRiskState(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    base_equity: '1000.00000000',
    ratio: '0.10000000',
    total_equity: '1000.00000000',
    realized_pnl: '0.00000000',
    net_deposit: '1000.00000000',
    day_reserved: '0.00000000',
    swing_reserved: '0.00000000',
    day_anchor: JSON.stringify({ period_start: `${DAY}T00:00:00+08:00`, e: '1000.00000000' }),
    week_anchor: JSON.stringify({ period_start: `${WEEK}T00:00:00+08:00`, e: '1000.00000000' }),
    high_water: '1000.00000000',
    halt_flags: 'none',
    updated_at: AT,
    ...overrides,
  });
}

function envelope(scope, entities) {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    source: 'live_readonly_confirmed',
    observed_at: AT,
    entities,
  };
}

function createOrdersState({ scope, orders = [], positions = [], equity = '1000.00000000' }) {
  return {
    scope,
    orders: [...orders],
    positions: [...positions],
    equity,
    accountQueries: 0,
    positionQueries: 0,
    orderQueries: 0,
    deferOrderQuery: null,
  };
}

function createOrdersPort(state) {
  return {
    async queryAccountReport(scope) {
      state.accountQueries += 1;
      return envelope(state.scope, [
        {
          entity_id: `acct_${scope.account_id}`,
          total_equity: state.equity,
          observed_at: AT,
          confirmation: 'confirmed',
        },
      ]);
    },
    async queryPositions() {
      state.positionQueries += 1;
      return envelope(state.scope, state.positions);
    },
    async queryOrders() {
      state.orderQueries += 1;
      if (state.deferOrderQuery !== null) return state.deferOrderQuery;
      return envelope(state.scope, state.orders);
    },
  };
}

/** 合成风险观测：#34 既有校验通过的最小自洽快照。 */
function createEvidence({ netPnl = '0.00000000', lockedRisk = '100.00000000', snapshot = true } = {}) {
  return {
    max_age_ms: 30000,
    lockedRisk() {
      return lockedRisk;
    },
    boundary() {
      return null;
    },
    snapshot(input) {
      if (!snapshot) return null;
      return {
        mode: input.mode,
        account_id: input.account_id,
        evaluated_at: input.at,
        stop_risk_unit: 'USDT',
        products: [
          {
            mode: input.mode,
            account_id: input.account_id,
            instId: input.instId,
            observed_at: input.at,
            source: 'account_snapshot',
            mark: { price: '90000.00000000', unit: 'USDT/base', reference: 'mark-ref' },
            positions: input.positions.map(position => ({
              position_id: position.position_id,
              instId: position.instId,
              ownership: position.ownership,
              quantity: position.quantity,
              stop_price: '85000.00000000',
              stop_reference: 'stop-ref',
              calculation_reference: 'calc-ref',
              stop_risk: '0.00000000',
            })),
            pnl: {
              unit: 'USDT',
              reference: 'pnl-ref',
              fee_basis: 'unbooked_only',
              gross: netPnl,
              unbooked_fee: '0.00000000',
              unbooked_funding: '0.00000000',
            },
          },
        ],
      };
    },
  };
}

function protectionOrder(overrides = {}) {
  return {
    entity_id: 'exch_prot_0001',
    protection_id: 'prot_0001',
    position_id: 'pos_0001',
    instId: 'BTC-USDT',
    kind: 'stop_loss',
    trigger_price: '85000.00000000',
    quantity: '0.01000000',
    state: 'active',
    updated_at: AT,
    confirmation: 'confirmed',
    ...overrides,
  };
}

/** 记录调用的假可写通道（零网络）；`writable:false` 时同 Disabled 语义但不抛。 */
function createCancelTransport({ writable = true, onCancel = null } = {}) {
  const transport = {
    name: 'issue-74-test-transport',
    writable,
    calls: [],
    async submitOrder() {
      throw new Error('本票不执行下单');
    },
    async cancelOrder(request) {
      transport.calls.push(request.exchange_order_id);
      if (onCancel !== null) onCancel(request.exchange_order_id);
      return { accepted: true, exchange_order_id: request.exchange_order_id, reason_code: null };
    },
  };
  return transport;
}

function createService(options = {}) {
  const scope = options.scope ?? SERVICE_SCOPE;
  const { driver, repository } = openServiceDatabase(scope);
  seedRiskState(scope, repository, options.risk ?? {});
  const gate = new TradingArmGate(scope);
  if (options.armed !== false) gate.arm();
  const halt = new LiveHaltControl(scope, gate);
  const state = createOrdersState({
    scope,
    orders: options.orders ?? [],
    positions: options.positions ?? [],
    equity: options.equity ?? '1000.00000000',
  });
  const ordersPort = createOrdersPort(state);
  const protectionOrders = options.protectionOrders ?? [protectionOrder()];
  const protectionPort = createStaticProtectionPort(scope, protectionOrders, AT);
  const transport = options.transport ?? new DisabledExchangeTransport();
  const evidence = options.evidence ?? createEvidence();
  const health =
    options.health ?? (() => ({ level: 'healthy', has_reconcile_result: true }));
  const service = new LiveManagedHaltService({
    repository,
    database: driver,
    gate,
    halt,
    ordersPort,
    protectionPort,
    transport,
    evidence,
    health,
    now: () => AT,
  });
  return { scope, driver, repository, gate, halt, service, state, protectionPort, transport };
}

function audits(h) {
  return h.repository.listAuditEvents(h.scope, { limit: 200 });
}

function auditOf(h, predicate) {
  return audits(h).find(predicate);
}

function tableCounts(driver) {
  const tables = ['orders', 'order_intents', 'positions', 'fills'];
  const counts = {};
  for (const table of tables) {
    counts[table] = Number(driver.get(`SELECT COUNT(*) AS total FROM ${table}`).total);
  }
  return counts;
}

function maskedEntityId() {
  return `${SERVICE_SCOPE.mode}:${maskLiveAccountId(SERVICE_SCOPE.account_id)}`;
}

// ------------------------------------------------------------ MH-01 服务层停机与未知证据

test('MH-01 服务层：日亏损等于阈值 → 停旗标 + 撤入场单 + 闸门关闭 + 保护零写', async () => {
  const orders = [
    liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open', state: 'open', side: 'buy' }),
    liveOrder({ entity_id: 'exch_reduce_sell', client_order_id: 'cli_reduce_sell', state: 'open', side: 'sell' }),
  ];
  const transport = createCancelTransport({
    onCancel: entityId => {
      h.state.orders = h.state.orders.filter(order => order.entity_id !== entityId);
    },
  });
  const h = createService({
    orders,
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport,
  });

  const outcome = await h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-halt-daily-1',
    occurred_at: AT,
  });

  assert.equal(outcome.status, 'stop');
  assert.equal(outcome.halt_flags, 'daily_stop');
  assert.equal(outcome.trigger, 'daily_stop');
  assert.equal(outcome.changed, true);
  assert.equal(h.gate.isArmed, false, '停机后闸门必须关闭');
  assert.equal(outcome.cancel_status, 'confirmed');
  assert.equal(outcome.cancelled_count, 1);
  assert.equal(outcome.kept_count, 1, '减仓侧活动单保留');
  assert.equal(outcome.pending_count, 0);
  assert.deepEqual(transport.calls, ['exch_entry_open']);
  assert.equal(h.protectionPort.stats.write_calls, 0, '停机不得写保护单');
  assert.equal(h.protectionPort.stats.query_calls, 1);
  assert.deepEqual(h.state.orders.map(order => order.entity_id), ['exch_reduce_sell']);

  const stored = h.repository.getRiskState(h.scope);
  assert.equal(stored.halt_flags, 'daily_stop');
  assert.equal(stored.high_water, '1000.00000000');

  const toggle = auditOf(h, row => row.event_id === 'host.toggle:svc-halt-daily-1');
  assert.ok(toggle, '必须恰有停机 host.toggle');
  assert.equal(toggle.action, 'host.toggle');
  assert.equal(toggle.entity_type, 'trading_arm_gate');
  assert.equal(toggle.entity_id, maskedEntityId());
  assert.deepEqual(JSON.parse(toggle.before_state), { armed: true });
  assert.deepEqual(JSON.parse(toggle.after_state), { armed: false });
  assert.deepEqual(JSON.parse(toggle.payload), { kind: 'managed_halt', trigger: 'daily_stop' });
  assert.equal(toggle.reason_code, null);

  const cancel = auditOf(
    h,
    row => row.event_id === 'config.change:managed_halt:svc-halt-daily-1',
  );
  assert.ok(cancel);
  assert.deepEqual(JSON.parse(cancel.after_state), { cancel_status: 'confirmed' });
  const cancelPayload = JSON.parse(cancel.payload);
  assert.equal(cancelPayload.kind, 'managed_halt_cancel');
  assert.equal(cancelPayload.cancelled_count, 1);
  assert.equal(cancelPayload.kept_count, 1);
  assert.equal(cancelPayload.pending_count, 0);

  const flagRow = auditOf(h, row => row.entity_type === 'risk_state');
  assert.ok(flagRow, '旗标变化走既有 writeRiskChanges 审计');
  assert.equal(flagRow.reason_code, 'risk_daily_stop');
  assert.equal(
    audits(h).filter(row => row.event_id === toggle.event_id).length,
    1,
    '停机审计恰一条',
  );
});

test('MH-01 服务层：证据不可用 → unknown，disarm + 恰一条 risk.reject，撤单端口 0 调用', async () => {
  const transport = createCancelTransport({ writable: false });
  const h = createService({
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ snapshot: false }),
    transport,
  });

  const outcome = await h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-halt-unknown-1',
    occurred_at: AT,
  });

  assert.equal(outcome.status, 'unknown');
  assert.equal(outcome.reason_code, 'unknown_state_reconcile_required');
  assert.equal(outcome.changed, true);
  assert.equal(h.gate.isArmed, false);
  assert.deepEqual(outcome.cancel_targets, []);
  assert.deepEqual(transport.calls, [], '未知证据不得撤单');
  assert.equal(h.repository.getRiskState(h.scope).halt_flags, 'none', '未知证据不得改旗标');

  const rejectRows = audits(h).filter(row => row.action === 'risk.reject');
  assert.equal(rejectRows.length, 1);
  assert.equal(rejectRows[0].event_id, 'risk.reject:managed_halt:svc-halt-unknown-1');
  assert.equal(rejectRows[0].entity_type, 'managed_halt');
  assert.equal(rejectRows[0].reason_code, 'unknown_state_reconcile_required');
  assert.equal(rejectRows[0].before_state, null);
  assert.equal(rejectRows[0].after_state, null);
  assert.deepEqual(JSON.parse(rejectRows[0].payload), { kind: 'managed_halt_unknown' });
  assert.equal(audits(h).length, 1, '未知证据路径只写一条审计');
});

test('MH-01 服务层：halt_inputs 任一字段缺失/不可解析 → evidence_available=false → unknown', async () => {
  const cases = [
    {
      name: 'lockedRisk 缺失',
      options: { evidence: createEvidence({ lockedRisk: null }) },
    },
    {
      name: 'lockedRisk 非正',
      options: { evidence: createEvidence({ lockedRisk: '0.00000000' }) },
    },
    {
      name: '风险观测缺失',
      options: { evidence: createEvidence({ snapshot: false }) },
    },
    {
      name: 'adjusted_equity 不可解析',
      options: { equity: 'not-a-decimal' },
    },
    {
      name: 'high_water 不可解析',
      options: { risk: { high_water: 'not-a-decimal' } },
    },
    {
      name: '锚点无法解析（boundary 缺失）',
      options: {
        risk: {
          day_anchor: JSON.stringify({ period_start: '2026-12-20T00:00:00+08:00', e: '1000.00000000' }),
          week_anchor: JSON.stringify({ period_start: '2026-12-14T00:00:00+08:00', e: '1000.00000000' }),
        },
      },
    },
    {
      name: '无持仓无委托（无观测标的）',
      options: { orders: [], positions: [] },
    },
  ];

  for (const [index, entry] of cases.entries()) {
    const h = createService({
      orders: [liveOrder()],
      positions: [livePosition()],
      transport: createCancelTransport({ writable: false }),
      ...entry.options,
    });
    const outcome = await h.service.applyHalt({
      actor: ACTOR,
      request_id: `svc-halt-missing-${index + 1}`,
      occurred_at: AT,
    });
    assert.equal(outcome.status, 'unknown', entry.name);
    assert.equal(outcome.reason_code, 'unknown_state_reconcile_required', entry.name);
    assert.deepEqual(outcome.cancel_targets, [], entry.name);
    assert.deepEqual(h.transport.calls, [], entry.name);
    assert.equal(h.repository.getRiskState(h.scope).halt_flags, 'none', entry.name);
    assert.equal(
      audits(h).filter(row => row.action === 'risk.reject').length,
      1,
      `${entry.name}：恰一条拒绝审计`,
    );
    h.driver.close();
  }
});

// ------------------------------------------------------------ MH-02/MH-03 撤单与无写通道

test('MH-02 服务层：同 request_id 重放不再撤单、不写第二条审计', async () => {
  const transport = createCancelTransport({
    onCancel: entityId => {
      h.state.orders = h.state.orders.filter(order => order.entity_id !== entityId);
    },
  });
  const h = createService({
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport,
  });
  const request = { actor: ACTOR, request_id: 'svc-halt-replay-1', occurred_at: AT };
  const first = await h.service.applyHalt(request);
  assert.equal(first.status, 'stop');
  const auditCount = audits(h).length;
  const cancelCalls = transport.calls.length;

  const replay = await h.service.applyHalt(request);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.audit_event_id, first.audit_event_id);
  assert.equal(replay.reason_code, first.reason_code, 'R-74-3：armed 重放 reason_code 与首次一致');
  assert.equal(transport.calls.length, cancelCalls, '重放不得再次撤单');
  assert.equal(audits(h).length, auditCount, '重放不得写第二条审计');
  assert.equal(h.state.orderQueries, 2, '重放不得读端口');
});

test('MH-03 服务层：无写通道 → cancel_status unconfirmed、零写调用、计数如实', async () => {
  const transport = createCancelTransport({ writable: false });
  const h = createService({
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport,
  });

  const outcome = await h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-halt-nodriver-1',
    occurred_at: AT,
  });

  assert.equal(outcome.status, 'stop');
  assert.equal(outcome.cancel_status, 'unconfirmed');
  assert.equal(outcome.cancelled_count, 0, '不得声称已归零');
  assert.equal(outcome.pending_count, 1);
  assert.deepEqual(transport.calls, []);
  assert.equal(h.gate.isArmed, false);
  const cancel = auditOf(
    h,
    row => row.event_id === 'config.change:managed_halt:svc-halt-nodriver-1',
  );
  assert.ok(cancel);
  const payload = JSON.parse(cancel.payload);
  assert.equal(payload.cancel_status, 'unconfirmed');
  assert.equal(payload.cancelled_count, 0);
  assert.equal(payload.pending_count, 1);

  // 真实 `DisabledExchangeTransport` 同样不抛、不写。
  const disabled = createService({
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: new DisabledExchangeTransport(),
  });
  const disabledOutcome = await disabled.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-halt-disabled-1',
    occurred_at: AT,
  });
  assert.equal(disabledOutcome.cancel_status, 'unconfirmed');
  assert.equal(disabledOutcome.cancelled_count, 0);
});

// ------------------------------------------------------------ MH-04 人工急停

test('MH-04 服务层：人工急停恰一条 host.toggle（trigger manual_estop），已停再急停零审计', async () => {
  const transport = createCancelTransport({
    onCancel: entityId => {
      h.state.orders = h.state.orders.filter(order => order.entity_id !== entityId);
    },
  });
  const h = createService({
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    transport,
  });

  const first = await h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-estop-1',
    occurred_at: AT,
    trigger: 'manual_estop',
  });
  assert.equal(first.status, 'stop');
  assert.equal(first.trigger, 'manual_estop');
  assert.equal(first.changed, true);
  assert.equal(first.halt_flags, 'none', '急停不改风险旗标');
  assert.equal(h.gate.isArmed, false);
  assert.equal(h.repository.getRiskState(h.scope).halt_flags, 'none');

  const toggles = audits(h).filter(row => row.action === 'host.toggle');
  assert.equal(toggles.length, 1);
  assert.deepEqual(JSON.parse(toggles[0].payload), {
    kind: 'managed_halt',
    trigger: 'manual_estop',
  });
  assert.equal(
    audits(h).filter(row => row.entity_type === 'risk_state').length,
    0,
    '急停不写旗标审计',
  );

  const auditCount = audits(h).length;
  const cancelCalls = transport.calls.length;
  const second = await h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-estop-2',
    occurred_at: AT,
    trigger: 'manual_estop',
  });
  assert.equal(second.changed, false);
  assert.equal(second.status, 'stop');
  assert.equal(second.audit_event_id, '');
  assert.equal(audits(h).length, auditCount, '已 disarmed 再急停不得写审计');
  assert.equal(transport.calls.length, cancelCalls, '已 disarmed 再急停不得撤单');
  assert.equal(h.state.orderQueries, 2, '已 disarmed 再急停不得读端口');
});

// ------------------------------------------------------------ MH-05/MH-06 恢复

function resumeContext(overrides = {}) {
  return {
    actor: ACTOR,
    request_id: 'svc-resume-1',
    occurred_at: AT,
    halt_inputs: haltInputs(),
    report: buildDrillRecoveryReport(SERVICE_SCOPE, {
      unknown_state: false,
      uncovered_quantity: '0.00000000',
      halt_flags: 'none',
    }),
    protection: { status: 'confirmed', orders: [protectionOrder()] },
    ...overrides,
  };
}

test('MH-05 服务层：对账未通过/保护未确认/旗标未清/重评估触发 → 恢复拒绝且零审计', () => {
  const cases = [
    {
      name: 'health 非 healthy',
      service: () => createService({ armed: false, health: () => ({ level: 'degraded', has_reconcile_result: true }) }),
      context: {},
      reason: 'unknown_state_reconcile_required',
    },
    {
      name: 'health 无对账结果',
      service: () => createService({ armed: false, health: () => ({ level: 'healthy', has_reconcile_result: false }) }),
      context: {},
      reason: 'unknown_state_reconcile_required',
    },
    {
      name: '保护未确认',
      service: () => createService({ armed: false }),
      context: { protection: { status: 'unconfirmed', orders: [protectionOrder({ confirmation: 'unconfirmed' })] } },
      reason: 'protection_unconfirmed',
    },
    {
      name: '旗标未清',
      service: () => createService({ armed: false, risk: { halt_flags: 'daily_stop' } }),
      context: {},
      reason: 'risk_daily_stop',
    },
    {
      name: '重评估仍触发',
      service: () => createService({ armed: false }),
      context: { halt_inputs: haltInputs({ day: { net_pnl: '-15.00000000' } }) },
      reason: 'risk_daily_stop',
    },
  ];

  for (const entry of cases) {
    const h = entry.service();
    const outcome = h.service.resume(resumeContext(entry.context));
    assert.equal(outcome.ok, false, entry.name);
    assert.equal(outcome.reason_code, entry.reason, entry.name);
    assert.equal(outcome.watermark, null, entry.name);
    assert.equal(outcome.audit_event_id, '', entry.name);
    assert.equal(h.gate.isArmed, false, `${entry.name}：拒绝不得 arm`);
    assert.equal(audits(h).length, 0, `${entry.name}：拒绝零审计`);
    h.driver.close();
  }
});

test('MH-05/06 服务层：对账通过后显式恢复恰一条 host.toggle(manual_resume)，业务表零变化', () => {
  const h = createService({ armed: false });
  const before = tableCounts(h.driver);

  const outcome = h.service.resume(resumeContext());

  assert.equal(outcome.ok, true);
  assert.equal(outcome.changed, true);
  assert.equal(outcome.armed, true);
  assert.equal(h.gate.isArmed, true);
  assert.equal(outcome.reason_code, null);
  assert.equal(outcome.watermark, AT);
  assert.equal(outcome.audit_event_id, 'host.toggle:svc-resume-1');
  assert.deepEqual(tableCounts(h.driver), before, '恢复不得改订单/委托/持仓/成交');

  const toggles = audits(h).filter(row => row.action === 'host.toggle');
  assert.equal(toggles.length, 1);
  assert.equal(toggles[0].entity_id, maskedEntityId());
  assert.deepEqual(JSON.parse(toggles[0].before_state), { armed: false });
  assert.deepEqual(JSON.parse(toggles[0].after_state), { armed: true });
  assert.deepEqual(JSON.parse(toggles[0].payload), { kind: 'manual_resume', watermark: AT });
  assert.equal(
    audits(h).filter(row => row.entity_type === 'live_reconcile').length,
    0,
    'resume 不得写对账事件',
  );

  const replay = h.service.resume(resumeContext());
  assert.equal(replay.duplicate, true);
  assert.equal(replay.audit_event_id, outcome.audit_event_id);
  assert.equal(audits(h).length, 1, '同 request_id 重放不得写第二条');

  // 对账结论本身不自动 arm：新实例仅取健康读数，闸门仍 false。
  const idle = createService({ armed: false });
  assert.equal(idle.gate.isArmed, false);
});

// ------------------------------------------------------------ MH-07 审计完整性（含对账科目划分）

test('MH-07 审计完整性：停机/撤单/恢复/未知拒绝各恰一条，字段与 payload.kind 正确且脱敏', async () => {
  // 停机 + 撤单
  const stopTransport = createCancelTransport({
    onCancel: entityId => {
      hs.state.orders = hs.state.orders.filter(order => order.entity_id !== entityId);
    },
  });
  const hs = createService({
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: stopTransport,
  });
  const stop = await hs.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-audit-stop-1',
    occurred_at: AT,
  });
  assert.equal(stop.status, 'stop');

  // 对账执行步骤（复用 #67 recordReconcile）：一次执行 → 恰一条
  const safety = new LiveSafetyService({
    repository: hs.repository,
    protectionPort: hs.protectionPort,
    halt: hs.halt,
    now: () => AT,
  });
  const reconcileId = safety.recordReconcile({
    actor: ACTOR,
    request_id: 'svc-audit-reconcile-1',
    occurred_at: AT,
    status: 'consistent',
    reference: 'svc-evidence-ref-1',
  });
  assert.equal(reconcileId, 'config.change:reconcile:svc-audit-reconcile-1');
  assert.equal(
    audits(hs).filter(row => row.entity_type === 'live_reconcile').length,
    1,
    '对账执行一次 → 一条',
  );

  // 恢复（停机旗标未清 → 先清旗标再恢复）
  hs.driver.run("UPDATE risk_state SET halt_flags = 'none' WHERE mode = ? AND account_id = ?", [
    hs.scope.mode,
    hs.scope.account_id,
  ]);
  const resume = hs.service.resume(resumeContext({ request_id: 'svc-audit-resume-1' }));
  assert.equal(resume.ok, true);
  assert.equal(
    audits(hs).filter(row => row.entity_type === 'live_reconcile').length,
    1,
    '恢复不得追加对账事件',
  );

  // 未知证据拒绝
  const hu = createService({
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ snapshot: false }),
    transport: createCancelTransport({ writable: false }),
  });
  const unknown = await hu.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-audit-unknown-1',
    occurred_at: AT,
  });
  assert.equal(unknown.status, 'unknown');

  // 本票作者的四类托管审计行：字段与脱敏逐项
  const authoredRows = [
    ...audits(hs).filter(row => row.entity_type === 'managed_halt' || row.entity_type === 'trading_arm_gate'),
    ...audits(hu).filter(row => row.entity_type === 'managed_halt'),
  ];
  assert.equal(authoredRows.length, 4, '停机/撤单/恢复/未知拒绝各一条');

  const expectedKinds = {
    'host.toggle:svc-audit-stop-1': 'managed_halt',
    'config.change:managed_halt:svc-audit-stop-1': 'managed_halt_cancel',
    'host.toggle:svc-audit-resume-1': 'manual_resume',
    'risk.reject:managed_halt:svc-audit-unknown-1': 'managed_halt_unknown',
  };
  for (const row of authoredRows) {
    assert.equal(row.entity_id, maskedEntityId(), `${row.event_id} 必须使用掩码 entity_id`);
    assert.match(row.occurred_at, /^2026-12-27T02:00:00Z$/);
    assert.equal(row.actor, ACTOR);
    assert.equal(typeof row.request_id, 'string');
    const payload = JSON.parse(row.payload);
    assert.equal(payload.kind, expectedKinds[row.event_id], `${row.event_id} payload.kind`);
    for (const text of [row.entity_id, row.before_state ?? '', row.after_state ?? '', row.payload]) {
      assert.equal(text.includes(SERVICE_SCOPE.account_id), false, `${row.event_id} 不得含账户明文`);
      assert.equal(text.includes('SYNTHETIC_ONLY'), false, `${row.event_id} 不得含凭证值`);
    }
  }

  // 对账行沿用 #67 既有口径（payload 无 kind），payload/前后状态同样无账户明文。
  const reconcileRow = auditOf(hs, row => row.entity_id !== maskedEntityId() && row.entity_type === 'live_reconcile');
  assert.ok(reconcileRow);
  assert.deepEqual(JSON.parse(reconcileRow.before_state), { status: null });
  assert.deepEqual(JSON.parse(reconcileRow.after_state), { status: 'consistent' });
  for (const text of [reconcileRow.before_state, reconcileRow.after_state, reconcileRow.payload]) {
    assert.equal(text.includes(SERVICE_SCOPE.account_id), false, '对账行不得含账户明文');
  }
  assert.deepEqual(JSON.parse(reconcileRow.payload), {
    status: 'consistent',
    reference: 'svc-evidence-ref-1',
  });
});

// ------------------------------------------------------------ MH-08 审计失败

test('MH-08 审计失败：事务回滚（旗标不变）、闸门保持 false、整体重抛、无半条记录', async () => {
  const h = createService({
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: createCancelTransport(),
  });
  h.driver.exec(
    "CREATE TRIGGER tk74_reject_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'tk74 audit failure'); END",
  );

  await assert.rejects(
    () =>
      h.service.applyHalt({
        actor: ACTOR,
        request_id: 'svc-audit-fail-1',
        occurred_at: AT,
      }),
    { code: 'storage_sql_error' },
  );
  assert.equal(h.gate.isArmed, false, '审计失败后闸门必须保持关闭');
  assert.equal(h.repository.getRiskState(h.scope).halt_flags, 'none', '旗标必须随事务回滚');
  assert.equal(audits(h).length, 0, '不得留半条审计');
  assert.deepEqual(h.transport.calls, [], '审计失败不得执行撤单');

  h.driver.exec('DROP TRIGGER tk74_reject_audit');
  const retry = await h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-audit-fail-1',
    occurred_at: AT,
  });
  assert.equal(retry.status, 'stop');
  assert.equal(retry.duplicate, false);
});

// ------------------------------------------------------------ MH-09 减仓/平仓/撤单仍可用

const OPEN_GATE = Object.freeze({
  enabled: true,
  blocked: false,
  reason: 'open',
  domain_code: null,
  unlock_at_beijing: null,
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: AT, offset_ms: '0' },
});

function runManualPath(scope, repository, haltFlags) {
  if (haltFlags !== null) {
    const stored = repository.getRiskState(scope);
    if (stored !== undefined) {
      repository.upsertRiskState(scope, { ...stored, halt_flags: haltFlags, updated_at: AT });
    }
  }
  const desk = new ManualDesk({
    repository,
    executor: new SandboxExecutor(repository),
    scope,
    instruments: [DEFAULT_REPLAY_INSTRUMENT],
    now: () => AT,
    time_gate: () => OPEN_GATE,
  });
  const resting = desk.submit(
    {
      client_order_id: `cli_mh09_rest_${haltFlags ?? 'baseline'}`,
      instId: DEFAULT_REPLAY_INSTRUMENT.instId,
      side: 'buy',
      order_type: 'limit',
      limit_price: '80000.00',
      quantity: '0.010',
      reference_price: '100000.00',
    },
    { request_id: `req_mh09:rest:${haltFlags ?? 'baseline'}` },
  );
  assert.equal(resting.state, 'open');
  const opened = desk.submit(
    {
      client_order_id: `cli_mh09_open_${haltFlags ?? 'baseline'}`,
      instId: DEFAULT_REPLAY_INSTRUMENT.instId,
      side: 'buy',
      order_type: 'market',
      quantity: '0.010',
      reference_price: '100000.00',
    },
    { request_id: `req_mh09:open:${haltFlags ?? 'baseline'}` },
  );
  assert.ok(opened.position);
  const closed = desk.closePosition(
    { position_id: opened.position.position_id },
    { request_id: `req_mh09:close:${haltFlags ?? 'baseline'}` },
  );
  assert.equal(closed.state, 'filled');
  assert.equal(
    repository.getPosition(scope, opened.position.position_id).state,
    'closed',
    '减仓/平仓路径必须生效',
  );
  const canceled = desk.cancel(resting.client_intent_id, {
    request_id: `req_mh09:cancel:${haltFlags ?? 'baseline'}`,
  });
  assert.equal(canceled.state, 'canceled', '撤单路径必须生效');
  const consistency = desk.verifyConsistency();
  assert.equal(consistency.ok, true, JSON.stringify(consistency.issues));
}

test('MH-09 停机/急停后减仓/平仓/撤单仍可用：evaluateRiskGate 非 increase 恒放行 + 沙盘手工路径复跑', () => {
  const report = buildDrillRecoveryReport(makeScope('sandbox', 'acct_issue_74_manual'), {
    unknown_state: false,
    uncovered_quantity: '0.00000000',
    halt_flags: 'none',
  });
  for (const action of ['reduce_risk', 'close', 'cancel', 'protection_maintenance', 'reconcile']) {
    const decision = evaluateRiskGate(report, action, false);
    assert.equal(decision.allowed, true, `停机关闭时 ${action} 必须放行`);
    assert.equal(decision.reason_code, null);
  }
  assert.equal(evaluateRiskGate(report, 'increase_risk', false).allowed, false);
  assert.equal(evaluateRiskGate(report, 'increase_risk', false).reason_code, 'risk_trading_disarmed');

  // 基线（不停机）与停机态各自复跑同一条沙盘手工路径。
  withReplayDatabase(({ repository }) => {
    runManualPath(makeScope('sandbox', 'acct_issue_42'), repository, null);
  });
  withReplayDatabase(({ repository }) => {
    runManualPath(makeScope('sandbox', 'acct_issue_42'), repository, 'daily_stop');
  });
});

// ------------------------------------------------------------ MH-10 临界区唯一

test('MH-10 恢复与停机并发：停机在临界区外放弃（零写），恢复只 arm 一次', async () => {
  const h = createService({
    armed: false,
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: createCancelTransport({
      onCancel: entityId => {
        h.state.orders = h.state.orders.filter(order => order.entity_id !== entityId);
      },
    }),
  });

  let releaseOrders;
  const deferred = new Promise(resolve => {
    releaseOrders = resolve;
  });
  h.state.deferOrderQuery = deferred.then(() => envelope(h.scope, h.state.orders));

  const haltPromise = h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-race-halt-1',
    occurred_at: AT,
  });
  // 停机卡在端口读取时，恢复同步完成并 arm。
  const resume = h.service.resume(resumeContext({ request_id: 'svc-race-resume-1' }));
  assert.equal(resume.ok, true);
  assert.equal(h.gate.isArmed, true);

  releaseOrders();
  const halted = await haltPromise;
  assert.equal(halted.abandoned, true, '版本号变化必须放弃本次停机');
  assert.equal(halted.status, 'unknown');
  assert.equal(halted.changed, false);
  assert.equal(halted.audit_event_id, '');
  assert.equal(h.gate.isArmed, true, '放弃的停机不得关闭已恢复的闸门');
  assert.equal(
    audits(h).filter(row => row.request_id === 'svc-race-halt-1').length,
    0,
    '放弃的停机零审计',
  );
  assert.equal(h.transport.calls.length, 0, '放弃的停机零撤单');

  // 随后的显式急停仍能正常关闭闸门，且不产生第二次恢复。
  h.state.deferOrderQuery = null;
  const estop = await h.service.applyHalt({
    actor: ACTOR,
    request_id: 'svc-race-estop-1',
    occurred_at: AT,
    trigger: 'manual_estop',
  });
  assert.equal(estop.changed, true);
  assert.equal(h.gate.isArmed, false);
  assert.equal(
    audits(h).filter(row => row.action === 'host.toggle' && JSON.parse(row.payload).kind === 'manual_resume').length,
    1,
    'arm 次数 ≤ 1',
  );
  assert.equal(
    audits(h).filter(row => row.action === 'host.toggle' && JSON.parse(row.payload).kind === 'managed_halt').length,
    1,
  );
});

// ------------------------------------------------------------ MH-11 边界静态断言

function collectFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(full));
    else files.push(full);
  }
  return files;
}

test('MH-11 边界：IPC 仍 13 通道且无托管停机通道，renderer/preload 0 命中', () => {
  const channels = Object.values(IPC_CHANNELS);
  assert.equal(channels.length, 13, 'IPC 通道数必须保持 13');
  for (const channel of channels) {
    assert.equal(/managed/.test(channel), false, `不得新增托管通道：${channel}`);
  }

  const needles = ['managed_halt', 'managed_config', 'managed_confirmation'];
  for (const relative of ['src/renderer', 'src/preload']) {
    for (const file of collectFiles(path.join(projectRoot, relative))) {
      const text = fs.readFileSync(file, 'utf8');
      for (const needle of needles) {
        assert.equal(text.includes(needle), false, `${file} 不得出现 ${needle}`);
      }
    }
  }
});

test('MH-11 边界：无新表/迁移，storage/renderer/preload/scripts/package.json 相对基线 0 diff', () => {
  const base = 'dd7bc4ed23f68ec671d6a358a2354d8121716608';
  // 契约 v1.3 §5 合入后判据：以 merge-base(origin/main, HEAD) 为基线
  let mergeBase;
  try {
    mergeBase = execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
    }).trim();
  } catch (error) {
    throw new Error('无法解析 origin/main 的 merge-base；请先执行 git fetch origin', {
      cause: error,
    });
  }
  assert.notEqual(mergeBase, '', 'merge-base(origin/main, HEAD) 不得为空');

  // 切片基线必须是 merge-base 的祖先：改动范围未越过切片基线。
  execFileSync('git', ['merge-base', '--is-ancestor', base, mergeBase], { cwd: projectRoot });

  const output = execFileSync(
    'git',
    [
      'diff',
      '--name-only',
      `${mergeBase}..HEAD`,
      '--',
      // #257：store.ts 属审计写入面（弱入口），已由契约 v1.1 授权改动；storage 的保护面收窄到 schema/迁移/驱动。
      'src/storage/database.ts',
      'src/storage/driver.ts',
      'src/storage/migrations.ts',
      'src/storage/migrator.ts',
      'src/renderer',
      'src/preload',
      'scripts',
      'package.json',
    ],
    { cwd: projectRoot, encoding: 'utf8' },
  );
  assert.equal(output.trim(), '', `禁止路径必须 0 diff：\n${output}`);

  const status = execFileSync(
    'git',
    [
      'status',
      '--porcelain',
      '--',
      // #257：store.ts 属审计写入面（弱入口），已由契约 v1.1 授权改动；storage 的保护面收窄到 schema/迁移/驱动。
      'src/storage/database.ts',
      'src/storage/driver.ts',
      'src/storage/migrations.ts',
      'src/storage/migrator.ts',
      'src/renderer',
      'src/preload',
      'scripts',
      'package.json',
    ],
    { cwd: projectRoot, encoding: 'utf8' },
  );
  assert.equal(status.trim(), '', `禁止路径工作区必须干净：\n${status}`);
});

// ============================================================ R-74-1 幂等键分域

/** 直接落一条 `host.toggle` 审计行，用于构造 #67 口径的既有行。 */
function appendHostToggleRow(h, { requestId, payload, before = { armed: true }, after = { armed: false } }) {
  h.repository.appendAuditEvent(h.scope, {
    event_id: `host.toggle:${requestId}`,
    occurred_at: AT,
    actor: ACTOR,
    action: 'host.toggle',
    entity_type: 'trading_arm_gate',
    entity_id: `${h.scope.mode}:${h.scope.account_id}`,
    request_id: requestId,
    before_state: JSON.stringify(before),
    after_state: JSON.stringify(after),
    reason_code: null,
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

test('R-74-1 跨类重放：resume 成功后 applyHalt 同 request_id → trade_duplicate_id，闸门与审计不变', async () => {
  const h = createService({ armed: false, transport: createCancelTransport({ writable: false }) });
  const requestId = 'r74-resume-first-1';
  const resumed = h.service.resume(resumeContext({ request_id: requestId }));
  assert.equal(resumed.ok, true);
  assert.equal(h.gate.isArmed, true);
  const auditCount = audits(h).length;

  await assert.rejects(
    () =>
      h.service.applyHalt({
        actor: ACTOR,
        request_id: requestId,
        occurred_at: AT,
      }),
    { code: 'trade_duplicate_id' },
  );
  assert.equal(h.gate.isArmed, true, '跨类拒绝不得改动闸门');
  assert.equal(audits(h).length, auditCount, '跨类拒绝零审计');
  assert.equal(h.state.orderQueries, 0, '跨类拒绝必须在端口读取之前');
  assert.deepEqual(h.transport.calls, [], '跨类拒绝零撤单');
});

test('R-74-1 跨类重放：applyHalt 成功后 resume 同 request_id → trade_duplicate_id，闸门与审计不变', async () => {
  const h = createService({
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: createCancelTransport({ writable: false }),
  });
  const requestId = 'r74-halt-first-1';
  const halted = await h.service.applyHalt({
    actor: ACTOR,
    request_id: requestId,
    occurred_at: AT,
  });
  assert.equal(halted.status, 'stop');
  assert.equal(h.gate.isArmed, false);
  const auditCount = audits(h).length;

  assert.throws(
    () => h.service.resume(resumeContext({ request_id: requestId })),
    { code: 'trade_duplicate_id' },
  );
  assert.equal(h.gate.isArmed, false, '跨类拒绝不得改动闸门');
  assert.equal(audits(h).length, auditCount, '跨类拒绝零审计');
});

test('R-74-1 kind 判定：#67 manual_halt(disengage) 行 → applyHalt 重放、resume 跨类拒绝', async () => {
  const h = createService({
    armed: true,
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: createCancelTransport({ writable: false }),
  });
  const requestId = 'r74-manual-disengage-1';
  appendHostToggleRow(h, {
    requestId,
    payload: { kind: 'manual_halt', toggle: 'disengage' },
    before: { armed: true },
    after: { armed: false },
  });
  const auditCount = audits(h).length;

  const replay = await h.service.applyHalt({
    actor: ACTOR,
    request_id: requestId,
    occurred_at: AT,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.status, 'stop');
  assert.equal(replay.changed, false);
  assert.equal(replay.audit_event_id, `host.toggle:${requestId}`);
  assert.equal(h.gate.isArmed, true, '重放不得改动闸门');
  assert.equal(audits(h).length, auditCount, '重放零新增审计');
  assert.equal(h.state.orderQueries, 0, '重放不得读端口');

  assert.throws(
    () => h.service.resume(resumeContext({ request_id: requestId })),
    { code: 'trade_duplicate_id' },
  );
  assert.equal(h.gate.isArmed, true);
  assert.equal(audits(h).length, auditCount, '跨类拒绝零审计');
});

test('R-74-1 kind 判定：#67 manual_halt(reengage) 行 → resume 重放、applyHalt 跨类拒绝', async () => {
  const h = createService({ armed: true });
  const requestId = 'r74-manual-reengage-1';
  appendHostToggleRow(h, {
    requestId,
    payload: { kind: 'manual_halt', toggle: 'reengage', reference: 'svc-evidence-ref-9' },
    before: { armed: false },
    after: { armed: true },
  });
  const auditCount = audits(h).length;

  const replay = h.service.resume(resumeContext({ request_id: requestId }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.ok, true);
  assert.equal(replay.audit_event_id, `host.toggle:${requestId}`);
  assert.equal(audits(h).length, auditCount, '重放零新增审计');
  assert.equal(h.gate.isArmed, true, '重放不得改动闸门');

  await assert.rejects(
    () =>
      h.service.applyHalt({
        actor: ACTOR,
        request_id: requestId,
        occurred_at: AT,
      }),
    { code: 'trade_duplicate_id' },
  );
  assert.equal(h.gate.isArmed, true);
  assert.equal(audits(h).length, auditCount, '跨类拒绝零审计');
});

/** 绕过 appendAuditEvent 的 JSON 校验，直接落一条非法 payload 的既有行。 */
function appendRawHostToggleRow(h, { requestId, payloadText }) {
  h.driver.run(
    `INSERT INTO audit_events
       (mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id,
        request_id, before_state, after_state, reason_code, payload)
     VALUES (?, ?, ?, ?, ?, 'host.toggle', 'trading_arm_gate', ?, ?, ?, ?, NULL, ?)`,
    [
      h.scope.mode,
      h.scope.account_id,
      `host.toggle:${requestId}`,
      AT,
      ACTOR,
      `${h.scope.mode}:${h.scope.account_id}`,
      requestId,
      JSON.stringify({ armed: true }),
      JSON.stringify({ armed: false }),
      payloadText,
    ],
  );
}

test('R-74-1 不可解析 / 无 kind：不得认作重放，applyHalt 与 resume 均 trade_duplicate_id', async () => {
  const payloads = [
    { raw: 'not-json' },
    { json: '{}' },
    { json: JSON.stringify({ kind: 'managed_other' }) },
  ];
  for (const [index, payload] of payloads.entries()) {
    const h = createService({ armed: true });
    const requestId = `r74-unknown-kind-${index + 1}`;
    if (payload.raw !== undefined) {
      appendRawHostToggleRow(h, { requestId, payloadText: payload.raw });
    } else {
      appendHostToggleRow(h, { requestId, payload: payload.json });
    }
    const auditCount = audits(h).length;

    await assert.rejects(
      () =>
        h.service.applyHalt({
          actor: ACTOR,
          request_id: requestId,
          occurred_at: AT,
        }),
      { code: 'trade_duplicate_id' },
      `payload=${payload.raw ?? payload.json}`,
    );
    assert.equal(h.gate.isArmed, true);
    assert.equal(audits(h).length, auditCount, `payload=${payload.raw ?? payload.json}：零审计`);

    assert.throws(
      () => h.service.resume(resumeContext({ request_id: requestId })),
      { code: 'trade_duplicate_id' },
      `payload=${payload.raw ?? payload.json}`,
    );
    assert.equal(h.gate.isArmed, true);
    assert.equal(audits(h).length, auditCount, `payload=${payload.raw ?? payload.json}：零审计`);
    h.driver.close();
  }
});

// ============================================================ R-74-2 外来 risk_state 行

test('R-74-2 外来 risk_state 行：applyHalt 同 request_id → trade_duplicate_id，闸门/审计/端口不变', async () => {
  const h = createService({
    armed: true,
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: createCancelTransport(),
  });
  const requestId = 'r74-foreign-risk-state-1';
  h.repository.appendAuditEvent(h.scope, {
    event_id: `risk_state:0:${requestId}`,
    occurred_at: AT,
    actor: 'other-writer',
    action: 'config.change',
    entity_type: 'risk_state',
    entity_id: `${h.scope.mode}:${h.scope.account_id}`,
    request_id: requestId,
    before_state: JSON.stringify({ halt_flags: 'none' }),
    after_state: JSON.stringify({ halt_flags: 'none' }),
    reason_code: null,
    payload: JSON.stringify({ kind: 'external_risk_change', flag: 'weekly_stop' }),
  });
  const auditCount = audits(h).length;

  await assert.rejects(
    () =>
      h.service.applyHalt({
        actor: ACTOR,
        request_id: requestId,
        occurred_at: AT,
      }),
    { code: 'trade_duplicate_id' },
  );
  assert.equal(h.gate.isArmed, true, '外来行不得被当作停机重放而放行');
  assert.equal(audits(h).length, auditCount, '跨类拒绝零审计');
  assert.equal(h.state.orderQueries, 0, '拒绝必须在端口读取之前');
  assert.equal(h.state.accountQueries, 0);
  assert.equal(h.state.positionQueries, 0);
  assert.deepEqual(h.transport.calls, [], '零撤单');
  assert.equal(h.repository.getRiskState(h.scope).halt_flags, 'none', '不得落停机旗标');
});

test('R-74-2 本服务旗标+撤单重放：无 host.toggle 的停机返回首次结论与 audit_event_ids', async () => {
  const h = createService({
    armed: false,
    orders: [],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
    transport: createCancelTransport({ writable: false }),
  });
  const requestId = 'r74-flag-only-stop-1';
  const first = await h.service.applyHalt({
    actor: ACTOR,
    request_id: requestId,
    occurred_at: AT,
  });

  assert.equal(first.status, 'stop');
  assert.equal(first.trigger, 'daily_stop');
  assert.equal(first.halt_flags, 'daily_stop');
  assert.equal(first.reason_code, 'risk_daily_stop');
  assert.equal(first.changed, false, '闸门本已 disarmed');
  assert.equal(first.cancel_status, 'unconfirmed');
  assert.equal(first.cancelled_count, 0);
  assert.equal(first.kept_count, 0);
  assert.equal(first.pending_count, 0);
  assert.equal(h.gate.isArmed, false);

  const rows = audits(h);
  assert.equal(rows.filter(row => row.action === 'host.toggle').length, 0,
    'armed:false 的 assess 停机不得写 host.toggle');
  const flagRows = rows.filter(row => row.entity_type === 'risk_state');
  const cancelRows = rows.filter(
    row => row.entity_type === 'managed_halt' && row.action === 'config.change',
  );
  assert.equal(flagRows.length, 1);
  assert.equal(cancelRows.length, 1);
  assert.deepEqual(first.audit_event_ids, [
    `risk_state:0:${requestId}`,
    `config.change:managed_halt:${requestId}`,
  ]);
  assert.equal(first.audit_event_id, `risk_state:0:${requestId}`);
  assert.equal(h.state.orderQueries, 1, '无写通道时只读一次观测');
  const auditCount = rows.length;

  const replay = await h.service.applyHalt({
    actor: ACTOR,
    request_id: requestId,
    occurred_at: AT,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.status, first.status);
  assert.equal(replay.trigger, first.trigger);
  assert.equal(replay.halt_flags, first.halt_flags);
  assert.equal(replay.changed, first.changed);
  assert.equal(replay.armed, first.armed);
  assert.equal(replay.cancel_status, first.cancel_status);
  assert.equal(replay.cancelled_count, first.cancelled_count);
  assert.equal(replay.kept_count, first.kept_count);
  assert.equal(replay.pending_count, first.pending_count);
  assert.equal(replay.audit_event_id, first.audit_event_id);
  assert.equal(replay.reason_code, first.reason_code, 'R-74-3：disarmed 重放 reason_code 与首次一致');
  assert.deepEqual(replay.audit_event_ids, first.audit_event_ids);
  assert.equal(audits(h).length, auditCount, '重放零新增审计');
  assert.equal(h.state.orderQueries, 1, '重放不得读端口');
  assert.deepEqual(h.transport.calls, [], '重放不得撤单');
});
