/**
 * 意图准入判定与拒绝路径（REQ-T6-02 / #60）。
 *
 * 覆盖：
 * - 手动与策略 A/B 走同一入口，判定结果逐字段相同；
 * - 固定判定顺序与优先级（第一个失败闸门的码是唯一对外拒绝码）；
 * - unknown / stale / 版本不一致 / 解析错误一律 fail closed，无默认值放行；
 * - 减仓 / 平仓 / 撤单不被开仓闸门阻塞，且预算与阈值快照前后相等；
 * - 拒绝路径零订单 / 零连接器 / 零预算写入，脱敏拒绝事件恰好一条；
 * - 凭证哨兵不进入判定结果、事件、审计 payload。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADMISSION_CONFIG_VERSION,
  ADMISSION_INTENT_SOURCES,
  ADMISSION_MAX_DATA_AGE_MS,
  ADMISSION_SAFE_REASONS,
  ADMISSION_SNAPSHOT_SCHEMA_VERSION,
  ADMISSION_SNAPSHOT_SOURCE,
  CapitalBudgetBook,
  Decimal,
  admissionRejectionBridge,
  admitIntent,
  admitManualIntent,
  admitStrategyIntent,
  createRepositoryAdmissionSink,
  makeScope,
} from '../dist/trade/index.js';
import { DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';
import { calculateSchedule } from '../dist/trade/time-gate.js';

const SCOPE = makeScope('sandbox', 'acct_issue_60');
const NOW = '2026-12-14T03:30:00Z';
/** 北京时间周四 05:00 = 纽约周三 16:00（EST）：落在契约 §5 的禁止时段。 */
const BLOCKED_NOW = '2026-12-16T21:00:00Z';
const SENTINEL = 'SENTINEL_MARKER_ISSUE_60_MUST_NOT_LEAK_0123456789';
const CREDENTIAL_SENTINEL = ['sk', 'sentinel', 'issue', '60', 'must', 'not', 'leak', '0123456789'].join('-');

const allowAll = { checkRiskIncrease: () => null };
const denyAll = {
  checkRiskIncrease: () => ({
    reason_code: 'product_unauthorized',
    detail: '目标产品未获准新增风险',
    base_ccy: 'SOL',
    product: 'perp',
  }),
};

function makeBudget({ initial = '1000', ratio = '0.1', available = null } = {}) {
  const book = new CapitalBudgetBook(SCOPE, { initial_capital: initial, reserve_ratio: ratio });
  const snapshot = book.snapshot(SCOPE);
  return available === null
    ? snapshot
    : { ...snapshot, available_balance: Decimal.parse(available) };
}

const BASE_BUDGET = makeBudget();

/** 预算快照指纹：Decimal 内部是 bigint，不能整个 JSON 序列化，只取口径字段的字符串。 */
function budgetFingerprint(snapshot) {
  return {
    capital_base: {
      initial: snapshot.capital_base.initial_capital.toString(),
      total: snapshot.capital_base.total.toString(),
      realized: snapshot.capital_base.realized_pnl.toString(),
    },
    allocation: {
      ratio: snapshot.allocation.reserve_ratio.toString(),
      day: snapshot.allocation.day_budget.toString(),
      swing: snapshot.allocation.swing_budget.toString(),
    },
    occupancy: {
      day: snapshot.occupancy.day_occupied.toString(),
      swing: snapshot.occupancy.swing_occupied.toString(),
      day_remaining: snapshot.occupancy.day_remaining.toString(),
      swing_remaining: snapshot.occupancy.swing_remaining.toString(),
    },
    available: snapshot.available_balance.toString(),
  };
}

function knownPositions(facts = [{ instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'strategy' }]) {
  return { state: 'known', value: facts.map(fact => ({ ownership: 'strategy', ...fact })) };
}

/**
 * 保护覆盖事实（#62 契约 §3）：每个持仓的已对清成交量与 `active` 的 `stop_loss` 覆盖量。
 *
 * 默认给 BTC-USDT 满覆盖（无缺口）；需要制造缺口时用 `coverageWith` 覆盖。
 */
function knownCoverage(facts = [{ instId: 'BTC-USDT', filled_quantity: '0.5', covered_quantity: '0.5' }]) {
  return { state: 'known', value: facts };
}

function makeSnapshot(overrides = {}) {
  return {
    source: ADMISSION_SNAPSHOT_SOURCE,
    schema_version: ADMISSION_SNAPSHOT_SCHEMA_VERSION,
    as_of: NOW,
    account: { state: 'known', value: { halt_flags: 'none' } },
    positions: knownPositions(),
    pending_entries: { state: 'known', value: [] },
    config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: true } },
    protection_coverage: knownCoverage(),
    ...overrides,
  };
}

/** 禁止时段内的快照：`as_of` 必须同步对齐，否则会先被新鲜度闸门拦住。 */
function blockedSnapshot(overrides = {}) {
  return makeSnapshot({ as_of: BLOCKED_NOW, ...overrides });
}

function makeIntent(overrides = {}) {
  return {
    intent_id: 'intent_issue_60_open_btc',
    source: 'manual',
    kind: 'place',
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'market',
    quantity: '0.1',
    reduce_only: false,
    reserved_risk: '1',
    budget: { bucket: 'day', amount: '1' },
    correlation_id: 'req-issue-60',
    ...overrides,
  };
}

function makeContext(overrides = {}) {
  const events = [];
  const context = {
    scope: SCOPE,
    now: NOW,
    actor: 'user',
    budget: BASE_BUDGET,
    allowlist: allowAll,
    sink: { record: event => events.push(event) },
    ...overrides,
  };
  return { context, events };
}

function decide(intent = makeIntent(), snapshot = makeSnapshot(), overrides = {}) {
  const { context, events } = makeContext(overrides);
  const decision = admitIntent(intent, snapshot, context);
  return { decision, events, context };
}

function reasonOf(...args) {
  return decide(...args).decision;
}

// ================================================== 主路径

test('允许：手动与策略 A/B 走同一入口，判定结果完全一致', () => {
  const { context, events } = makeContext();
  const intent = makeIntent({ reserved_risk: '1', budget: { bucket: 'day', amount: '1' } });
  const snapshot = makeSnapshot();
  const manual = admitManualIntent(intent, snapshot, context);
  const strategyA = admitStrategyIntent(intent, 'strategy_a', snapshot, context);
  const strategyB = admitStrategyIntent(intent, 'strategy_b', snapshot, context);
  assert.equal(manual.result, 'allowed');
  assert.equal(manual.intent_class, 'increase_risk');
  assert.equal(manual.risk_context_version, `${ADMISSION_CONFIG_VERSION}@${NOW}`);
  assert.deepEqual(strategyA, manual);
  assert.deepEqual(strategyB, manual);
  assert.deepEqual(
    events.map(event => [event.result, event.reason_code, event.safe_reason]),
    [['allowed', null, '准入通过'], ['allowed', null, '准入通过'], ['allowed', null, '准入通过']],
  );
  // 每次判定恰好一条结构化事件（这里是 3 次判定）。
  assert.equal(events.length, 3);
  assert.equal(admissionRejectionBridge(manual), null);
});

// ================================================== 映射表逐行断言

test('映射：INVALID_INTENT 用参数层码 trade_invalid_argument', () => {
  for (const intent of [
    makeIntent({ quantity: '0' }),
    makeIntent({ quantity: '-1' }),
    makeIntent({ reserved_risk: 'abc' }),
    makeIntent({ budget: { bucket: 'week', amount: '1' } }),
    makeIntent({ intent_id: ' ' }),
    makeIntent({ side: 'hold' }),
    makeIntent({ reduce_only: 'yes' }),
  ]) {
    const { decision, events } = decide(intent);
    assert.equal(decision.result, 'rejected');
    assert.equal(decision.reason_code, 'trade_invalid_argument');
    assert.equal(events.length, 1);
    assert.equal(events[0].reason_code, 'trade_invalid_argument');
  }
});

test('映射：NOT_ALLOWLISTED 用 product_unauthorized，且 short_not_supported 不被顶替', () => {
  const unauthorized = decide(makeIntent(), makeSnapshot(), { allowlist: denyAll });
  assert.equal(unauthorized.decision.reason_code, 'product_unauthorized');

  const shorting = decide(makeIntent({ instId: 'BTC-USDT', side: 'sell' }), makeSnapshot(), {
    allowlist: {
      checkRiskIncrease: () => ({
        reason_code: 'short_not_supported',
        detail: '现货不支持做空',
        base_ccy: 'BTC',
        product: 'spot',
      }),
    },
  });
  assert.equal(shorting.decision.reason_code, 'short_not_supported');
  // 两个权限码不得互相顶替，也不得退化成参数层码。
  assert.notEqual(shorting.decision.reason_code, 'product_unauthorized');
  assert.notEqual(shorting.decision.reason_code, 'trade_invalid_argument');
});

test('映射：OUTSIDE_ALLOWED_WINDOW 用 time_window_blocked', () => {
  const { decision } = decide(makeIntent(), blockedSnapshot(), { now: BLOCKED_NOW });
  assert.equal(decision.reason_code, 'time_window_blocked');
});

test('映射：BUDGET_EXCEEDED 的两个既有码保持区分', () => {
  const exhausted = decide(makeIntent({ budget: { bucket: 'day', amount: '100000' } }));
  assert.equal(exhausted.decision.reason_code, 'risk_budget_exhausted');

  const noBalance = decide(makeIntent({ budget: { bucket: 'day', amount: '1' } }), makeSnapshot(), {
    budget: makeBudget({ available: '0.5' }),
  });
  assert.equal(noBalance.decision.reason_code, 'risk_insufficient_balance');
  assert.notEqual(noBalance.decision.reason_code, 'risk_budget_exhausted');
});

test('映射：RISK_LIMIT_EXCEEDED 用既有风险码，单笔 / 合计 / 日 / 周 / 回撤互不顶替', () => {
  const tradeLimit = decide(makeIntent({ reserved_risk: '10' }));
  assert.equal(tradeLimit.decision.reason_code, 'risk_trade_limit');

  const totalLimit = decide(
    makeIntent({ reserved_risk: '1' }),
    makeSnapshot({ positions: knownPositions([{ instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '100' }]) }),
  );
  assert.equal(totalLimit.decision.reason_code, 'risk_total_limit');
  assert.notEqual(totalLimit.decision.reason_code, 'risk_trade_limit');

  for (const [flag, code] of [
    ['daily_stop', 'risk_daily_stop'],
    ['weekly_stop', 'risk_weekly_stop'],
    ['drawdown_stop', 'risk_drawdown_stop'],
  ]) {
    const { decision } = decide(makeIntent(), makeSnapshot({ account: { state: 'known', value: { halt_flags: flag } } }));
    assert.equal(decision.reason_code, code);
    assert.notEqual(decision.reason_code, 'risk_total_limit');
  }
});

test('映射：RISK_STATE_UNKNOWN 的两个既有码保持区分（持仓无法归属 vs 状态需对账）', () => {
  const unknownPosition = decide(makeIntent(), makeSnapshot({ positions: { state: 'unknown', value: null } }));
  assert.equal(unknownPosition.decision.reason_code, 'risk_unknown_position');

  const reconcile = decide(makeIntent(), makeSnapshot({ account: { state: 'unknown', value: null } }));
  assert.equal(reconcile.decision.reason_code, 'unknown_state_reconcile_required');
  assert.notEqual(reconcile.decision.reason_code, 'risk_unknown_position');
});

test('映射：risk_trading_disarmed 是独立闸门，不与限额码混用', () => {
  const { decision } = decide(
    makeIntent(),
    makeSnapshot({ config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: false } } }),
  );
  assert.equal(decision.reason_code, 'risk_trading_disarmed');
  assert.notEqual(decision.reason_code, 'risk_trade_limit');
  assert.notEqual(decision.reason_code, 'unknown_state_reconcile_required');
});

test('脱敏理由表只含 §9.2 既有码，且不含 whitelist_denied 这类授权变更码', () => {
  const codes = Object.keys(ADMISSION_SAFE_REASONS);
  assert.ok(codes.includes('product_unauthorized'));
  assert.ok(codes.includes('risk_trading_disarmed'));
  assert.ok(!codes.includes('whitelist_denied'));
  assert.ok(!codes.includes('INVALID_INTENT'));
  assert.ok(!codes.includes('RISK_STATE_UNKNOWN'));
  for (const reason of Object.values(ADMISSION_SAFE_REASONS)) {
    assert.equal(typeof reason, 'string');
    assert.ok(reason.length > 0);
    assert.ok(!/\d/.test(reason), `理由不得含数字：${reason}`);
  }
});

// ================================================== unknown / stale 矩阵

test('unknown 矩阵：账户 / 配置 / 快照版本 / 陈旧 / 解析错误全部 fail closed', () => {
  const cases = [
    ['账户字段缺失', makeSnapshot({ account: undefined }), 'unknown_state_reconcile_required'],
    ['账户 unknown', makeSnapshot({ account: { state: 'unknown', value: null } }), 'unknown_state_reconcile_required'],
    ['账户 stale', makeSnapshot({ account: { state: 'stale', value: { halt_flags: 'none' } } }), 'unknown_state_reconcile_required'],
    ['停机锁不可解析', makeSnapshot({ account: { state: 'known', value: { halt_flags: 'not-a-flag' } } }), 'unknown_state_reconcile_required'],
    ['配置缺失', makeSnapshot({ config: undefined }), 'unknown_state_reconcile_required'],
    ['配置 unknown', makeSnapshot({ config: { state: 'unknown', value: null } }), 'unknown_state_reconcile_required'],
    ['配置版本不一致', makeSnapshot({ config: { state: 'known', value: { version: 'admission-config-v0', armed: true } } }), 'unknown_state_reconcile_required'],
    ['配置 armed 非布尔', makeSnapshot({ config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: 'true' } } }), 'unknown_state_reconcile_required'],
    ['schema 版本不一致', makeSnapshot({ schema_version: 2 }), 'unknown_state_reconcile_required'],
    ['快照来源不是合成 fixture', makeSnapshot({ source: 'okx_demo' }), 'unknown_state_reconcile_required'],
    ['as_of 不可解析', makeSnapshot({ as_of: 'not-a-time' }), 'unknown_state_reconcile_required'],
    ['as_of 在未来', makeSnapshot({ as_of: '2026-12-14T03:31:00Z' }), 'unknown_state_reconcile_required'],
    ['as_of 陈旧', makeSnapshot({ as_of: '2026-12-14T03:28:00Z' }), 'unknown_state_reconcile_required'],
    ['positions 缺失', makeSnapshot({ positions: undefined }), 'risk_unknown_position'],
    ['positions unknown', makeSnapshot({ positions: { state: 'unknown', value: null } }), 'risk_unknown_position'],
    ['positions stale', makeSnapshot({ positions: { state: 'stale', value: [] } }), 'risk_unknown_position'],
    ['positions 解析错误', makeSnapshot({ positions: { state: 'known', value: [{ instId: 'BTC-USDT', side: 'long', quantity: 'x', stop_risk: '0.1', ownership: 'strategy' }] } }), 'risk_unknown_position'],
    ['positions 重复品种', makeSnapshot({ positions: knownPositions([{ instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '0.1' }, { instId: 'BTC-USDT', side: 'long', quantity: '0.2', stop_risk: '0.1' }]) }), 'risk_unknown_position'],
    ['待入场风险解析错误', makeSnapshot({ pending_entries: { state: 'known', value: ['x'] } }), 'risk_unknown_position'],
  ];
  for (const [label, snapshot, expected] of cases) {
    const { decision } = decide(makeIntent(), snapshot);
    assert.equal(decision.result, 'rejected', label);
    assert.equal(decision.reason_code, expected, label);
  }
});

test('闸门 7：external 不参与覆盖配对，但完整持仓风险仍计入前六闸门', () => {
  const mixed = makeSnapshot({
    positions: knownPositions([
      { instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'strategy' },
      { instId: 'ETH-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'external' },
    ]),
    protection_coverage: knownCoverage([{ instId: 'BTC-USDT', filled_quantity: '0.5', covered_quantity: '0.5' }]),
  });
  assert.equal(decide(makeIntent(), mixed).decision.result, 'allowed');

  const gap = makeSnapshot({
    positions: knownPositions([
      { instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'strategy' },
      { instId: 'ETH-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'external' },
    ]),
    protection_coverage: knownCoverage([{ instId: 'BTC-USDT', filled_quantity: '0.5', covered_quantity: '0.4' }]),
  });
  assert.equal(decide(makeIntent(), gap).decision.reason_code, 'protection_unconfirmed');

  const riskLimit = makeSnapshot({
    positions: knownPositions([
      { instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'strategy' },
      { instId: 'ETH-USDT', side: 'long', quantity: '0.5', stop_risk: '100', ownership: 'external' },
    ]),
    protection_coverage: knownCoverage([{ instId: 'BTC-USDT', filled_quantity: '0.5', covered_quantity: '0.5' }]),
  });
  assert.equal(decide(makeIntent(), riskLimit).decision.reason_code, 'risk_total_limit');

  const reduceOnly = makeSnapshot({ protection_coverage: { state: 'unknown', value: null } });
  assert.equal(decide(makeIntent({ reduce_only: true, side: 'sell' }), reduceOnly).decision.result, 'allowed');

  const disarmed = makeSnapshot({
    config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: false } },
    protection_coverage: knownCoverage([{ instId: 'BTC-USDT', filled_quantity: '0.5', covered_quantity: '0.4' }]),
  });
  assert.equal(decide(makeIntent(), disarmed).decision.reason_code, 'risk_trading_disarmed');
});

test('闸门 7：混合仓 external 缺覆盖不能掩盖 strategy 自身不可核实', () => {
  const { decision } = decide(makeIntent(), makeSnapshot({
    protection_coverage: knownCoverage([{ instId: 'ETH-USDT', filled_quantity: '0.5', covered_quantity: '0.5' }]),
    positions: knownPositions([
      { instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'strategy' },
      { instId: 'ETH-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5', ownership: 'external' },
    ]),
  }));
  assert.equal(decision.reason_code, 'unknown_state_reconcile_required');
});

test('恢复：同一意图在状态被重新确认后放行（不需要任何默认值）', () => {
  const first = decide(makeIntent(), makeSnapshot({ positions: { state: 'unknown', value: null } }));
  assert.equal(first.decision.reason_code, 'risk_unknown_position');
  const recovered = decide(makeIntent(), makeSnapshot());
  assert.equal(recovered.decision.result, 'allowed');
});

test('不新鲜快照不会被零值 / 空集合代填放行', () => {
  const stale = decide(makeIntent(), makeSnapshot({ positions: { state: 'stale', value: [] } }));
  assert.equal(stale.decision.result, 'rejected');
  const zeroLike = decide(
    makeIntent(),
    makeSnapshot({ positions: { state: 'unknown', value: [{ instId: 'BTC-USDT', side: 'long', quantity: '0', stop_risk: '0' }] } }),
  );
  assert.equal(zeroLike.decision.result, 'rejected');
  assert.equal(zeroLike.decision.reason_code, 'risk_unknown_position');
});

// ================================================== 判定顺序与优先级

test('固定顺序：状态未知 > 授权 > 时间窗 > 预算 > arm > 风险阈值', () => {
  const unknownAndDisarmed = decide(
    makeIntent({ budget: { bucket: 'day', amount: '100000' }, reserved_risk: '99' }),
    blockedSnapshot({ account: { state: 'unknown', value: null }, config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: false } } }),
    { allowlist: denyAll, now: BLOCKED_NOW },
  );
  assert.equal(unknownAndDisarmed.decision.reason_code, 'unknown_state_reconcile_required');

  const allowlistBeforeWindow = decide(makeIntent({ budget: { bucket: 'day', amount: '100000' } }), blockedSnapshot(), {
    allowlist: denyAll,
    now: BLOCKED_NOW,
  });
  assert.equal(allowlistBeforeWindow.decision.reason_code, 'product_unauthorized');

  const windowBeforeBudget = decide(makeIntent({ budget: { bucket: 'day', amount: '100000' } }), blockedSnapshot(), {
    now: BLOCKED_NOW,
  });
  assert.equal(windowBeforeBudget.decision.reason_code, 'time_window_blocked');

  const budgetBeforeArm = decide(
    makeIntent({ budget: { bucket: 'day', amount: '100000' } }),
    makeSnapshot({ config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: false } } }),
  );
  assert.equal(budgetBeforeArm.decision.reason_code, 'risk_budget_exhausted');

  const armBeforeRisk = decide(
    makeIntent({ reserved_risk: '10' }),
    makeSnapshot({ config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: false } } }),
  );
  assert.equal(armBeforeRisk.decision.reason_code, 'risk_trading_disarmed');
});

// ================================================== 降风险通道

test('减仓 / 平仓 / 撤单不被开仓闸门阻塞，且预算与阈值快照前后相等', () => {
  const hostile = {
    allowlist: denyAll,
    now: BLOCKED_NOW,
    budget: makeBudget({ available: '0.00000001' }),
  };
  const snapshot = blockedSnapshot({
    account: { state: 'known', value: { halt_flags: 'daily_stop,drawdown_stop' } },
    config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: false } },
  });
  const positionFacts = [{ instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '5' }];

  const budgetBefore = budgetFingerprint(hostile.budget);
  const thresholdBefore = JSON.stringify(positionFacts);

  const reduce = decide(makeIntent({ kind: 'place', reduce_only: true, side: 'sell', quantity: '0.2' }), snapshot, hostile);
  assert.equal(reduce.decision.result, 'allowed');
  assert.equal(reduce.decision.intent_class, 'reduce_risk');

  const close = decide(makeIntent({ kind: 'close', reduce_only: true, side: 'sell', quantity: '0.5' }), snapshot, hostile);
  assert.equal(close.decision.result, 'allowed');
  assert.equal(close.decision.intent_class, 'close');

  const cancel = decide(makeIntent({ kind: 'cancel', reduce_only: true, side: 'sell', quantity: '0.5' }), snapshot, hostile);
  assert.equal(cancel.decision.result, 'allowed');
  assert.equal(cancel.decision.intent_class, 'cancel');

  assert.deepEqual(budgetFingerprint(hostile.budget), budgetBefore);
  assert.equal(JSON.stringify(positionFacts), thresholdBefore);
  assert.equal(hostile.budget.occupancy.day_occupied.toString(), BASE_BUDGET.occupancy.day_occupied.toString());
  assert.equal(hostile.allowlist, denyAll);
});

test('降风险通道不可放宽参数：方向 / 数量 / reduce_only 任一不成立即按增风险处理', () => {
  const hostile = { allowlist: denyAll };
  const snapshot = makeSnapshot({
    account: { state: 'known', value: { halt_flags: 'daily_stop' } },
  });
  const cases = [
    ['同向加仓', makeIntent({ kind: 'place', reduce_only: true, side: 'buy', quantity: '0.2' })],
    ['数量超过持仓', makeIntent({ kind: 'place', reduce_only: true, side: 'sell', quantity: '0.9' })],
    ['未声明 reduce_only', makeIntent({ kind: 'place', reduce_only: false, side: 'sell', quantity: '0.2' })],
    ['品种无持仓', makeIntent({ kind: 'place', reduce_only: true, side: 'sell', quantity: '0.2', instId: 'ETH-USDT' })],
  ];
  for (const [label, intent] of cases) {
    const { decision } = decide(intent, snapshot, hostile);
    assert.equal(decision.intent_class, 'increase_risk', label);
    assert.equal(decision.result, 'rejected', label);
    // 白名单闸门在增风险序列里先于风险阈值：能拿到 product_unauthorized，
    // 说明它们确实走了增风险通道，而不是被降风险快捷通道放过。
    assert.equal(decision.reason_code, 'product_unauthorized', label);
  }
});

test('方向无法可靠判定（持仓未知）时按增风险 fail closed', () => {
  const { decision } = decide(
    makeIntent({ kind: 'close', reduce_only: true, side: 'sell', quantity: '0.5' }),
    makeSnapshot({ positions: { state: 'unknown', value: null } }),
  );
  assert.equal(decision.intent_class, 'increase_risk');
  assert.equal(decision.reason_code, 'unknown_state_reconcile_required');
});

// ================================================== 零副作用与审计

test('拒绝路径：零订单 / 零连接器 / 零预算写入，脱敏拒绝事件恰好一条', () => {
  withReplayDatabase(({ driver, repository }) => {
    const before = {
      orders: driver.get('SELECT COUNT(*) AS c FROM orders').c,
      intents: driver.get('SELECT COUNT(*) AS c FROM order_intents').c,
      positions: driver.get('SELECT COUNT(*) AS c FROM positions').c,
      ledger: driver.get('SELECT COUNT(*) AS c FROM ledger_entries').c,
      risk: JSON.stringify(driver.all('SELECT * FROM risk_state ORDER BY account_id')),
      audit: driver.get('SELECT COUNT(*) AS c FROM audit_events').c,
    };
    const budgetBefore = budgetFingerprint(BASE_BUDGET);
    const allowlistSpy = {
      calls: 0,
      checkRiskIncrease(...args) {
        this.calls += 1;
        return denyAll.checkRiskIncrease(...args);
      },
    };
    const sink = createRepositoryAdmissionSink(repository, DEFAULT_REPLAY_SCOPE);
    const context = {
      scope: DEFAULT_REPLAY_SCOPE,
      now: NOW,
      actor: 'user',
      budget: BASE_BUDGET,
      allowlist: allowlistSpy,
      sink,
    };
    const decision = admitIntent(makeIntent(), makeSnapshot(), context);
    assert.equal(decision.result, 'rejected');
    assert.equal(decision.reason_code, 'product_unauthorized');
    assert.equal(allowlistSpy.calls, 1);
    // 预算快照逐字段不变（只读消费，不占用 / 不释放 / 不改余量）。
    assert.deepEqual(budgetFingerprint(BASE_BUDGET), budgetBefore);

    const after = {
      orders: driver.get('SELECT COUNT(*) AS c FROM orders').c,
      intents: driver.get('SELECT COUNT(*) AS c FROM order_intents').c,
      positions: driver.get('SELECT COUNT(*) AS c FROM positions').c,
      ledger: driver.get('SELECT COUNT(*) AS c FROM ledger_entries').c,
      risk: JSON.stringify(driver.all('SELECT * FROM risk_state ORDER BY account_id')),
      audit: driver.get('SELECT COUNT(*) AS c FROM audit_events').c,
    };
    assert.equal(after.orders, before.orders);
    assert.equal(after.intents, before.intents);
    assert.equal(after.positions, before.positions);
    assert.equal(after.ledger, before.ledger);
    assert.equal(after.risk, before.risk);
    // 拒绝的预期副作用恰好一条审计事件。
    assert.equal(after.audit - before.audit, 1);

    const rows = driver.all(
      `SELECT event_id, action, entity_type, entity_id, request_id, reason_code, payload
         FROM audit_events WHERE action = 'risk.reject'`,
    );
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.entity_type, 'order_intent');
    assert.equal(row.entity_id, 'intent_issue_60_open_btc');
    assert.equal(row.request_id, 'req-issue-60');
    assert.equal(row.reason_code, 'product_unauthorized');
    const payload = JSON.parse(row.payload);
    assert.deepEqual(Object.keys(payload).sort(), [
      'decision_id',
      'intent_class',
      'request_id_kind',
      'risk_context_version',
      'safe_reason',
      'source',
    ]);
    assert.equal(payload.safe_reason, '目标产品未获准新增风险');
    // #39 · G6：该意图带真实请求标识 `req-issue-60`，标注必须是 `request`。
    assert.equal(payload.request_id_kind, 'request');
    // 不得回显余额、持仓数量、价格或原始异常。
    assert.ok(!row.payload.includes(BASE_BUDGET.capital_base.total.toString()));
    assert.ok(!row.payload.includes('0.5'));
    assert.ok(!row.payload.includes(SENTINEL));

    // 同一意图重复拒绝：幂等 event_id，仍然只有一条拒绝事件。
    admitIntent(makeIntent(), makeSnapshot(), context);
    assert.equal(
      driver.all(`SELECT event_id FROM audit_events WHERE action = 'risk.reject'`).length,
      1,
    );
    // 通过判定不写审计行（§9.1 动作集里没有「准入通过」）。
    const allowed = admitIntent(
      makeIntent({ intent_id: 'intent_issue_60_allowed' }),
      makeSnapshot(),
      { ...context, allowlist: allowAll },
    );
    assert.equal(allowed.result, 'allowed');
    assert.equal(
      driver.all(`SELECT event_id FROM audit_events WHERE entity_id = 'intent_issue_60_allowed'`).length,
      0,
    );
  });
});

test('B5：精确中性标记与凭证形态在所有入口及异常中不回显', () => {
  for (const marker of [SENTINEL, CREDENTIAL_SENTINEL]) {
    withReplayDatabase(({ driver, repository }) => {
      const sink = createRepositoryAdmissionSink(repository, DEFAULT_REPLAY_SCOPE);
      const events = [];
      const probes = [
        { intent: { source: marker }, context: {} },
        { intent: { intent_id: marker }, context: {} },
        { intent: { correlation_id: marker }, context: {} },
        { intent: { instId: marker }, context: {} },
        { intent: {}, context: { scope: { mode: 'sandbox', account_id: marker } } },
        { intent: {}, context: { scope: { mode: marker, account_id: DEFAULT_REPLAY_SCOPE.account_id } } },
        { intent: {}, context: { actor: marker } },
      ];
      for (const probe of probes) {
        const hostile = makeIntent(probe.intent);
        const context = makeContext({
          ...probe.context,
          allowlist: { checkRiskIncrease() { throw new Error(marker); } },
          sink: { record: event => events.push(event) },
        }).context;
        const decision = admitIntent(hostile, makeSnapshot({ source: marker }), context);
        assert.ok(!(JSON.stringify(decision) + JSON.stringify(events)).includes(marker));
      }
      const exceptionContext = makeContext({
        allowlist: { checkRiskIncrease() { throw new Error(marker); } },
        sink: { record: event => events.push(event) },
      }).context;
      admitIntent(makeIntent(), makeSnapshot(), exceptionContext);
      assert.ok(!(JSON.stringify(events)).includes(marker));
      const realContext = { ...makeContext({ scope: DEFAULT_REPLAY_SCOPE }).context, sink };
      admitIntent(makeIntent({ intent_id: marker, correlation_id: marker }), makeSnapshot(), realContext);
      const rows = driver.all('SELECT event_id, entity_id, request_id, payload FROM audit_events');
      assert.equal(rows.length, 1);
      assert.ok(!JSON.stringify(rows).includes(marker));
      assert.ok(!rows[0].entity_id.includes(marker));
      assert.ok(!rows[0].request_id.includes(marker));
    });
  }
});

test('B4：长合法 account / intent_id 拒绝审计有界、幂等且完整', () => {
  for (const intentId of [
    `intent_sandbox_acct_${'A'.repeat(32)}${'G'.repeat(32)}_01JZZZZZZZZZZZZZZZZZZZZZZZ`,
    `intent_${'A'.repeat(32)}${'G'.repeat(89)}`,
  ]) {
    const account = `acct_${'A'.repeat(32)}${'G'.repeat(32)}`;
    const scope = makeScope('sandbox', account);
    withReplayDatabase({ scope }, ({ driver, repository }) => {
      const sink = createRepositoryAdmissionSink(repository, scope);
      const context = { ...makeContext({ scope, sink, allowlist: denyAll }).context, scope };
      const intent = makeIntent({ intent_id: intentId });
      const first = admitIntent(intent, makeSnapshot(), context);
      assert.equal(first.result, 'rejected');
      const rows = driver.all('SELECT event_id, actor, action, entity_type, entity_id, request_id, reason_code, payload FROM audit_events');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].entity_id, intentId);
      assert.equal(rows[0].request_id, 'req-issue-60');
      assert.equal(rows[0].action, 'risk.reject');
      assert.equal(rows[0].entity_type, 'order_intent');
      assert.equal(rows[0].reason_code, 'product_unauthorized');
      assert.equal(rows[0].actor, 'user');
      const payload = JSON.parse(rows[0].payload);
      assert.ok(payload.decision_id.length <= 128);
      assert.equal(payload.source, 'manual');
      assert.ok(payload.safe_reason);
      assert.ok(payload.intent_class);
      assert.equal(payload.risk_context_version, `${ADMISSION_CONFIG_VERSION}@${NOW}`);
      admitIntent(intent, makeSnapshot(), context);
      assert.equal(driver.all('SELECT event_id FROM audit_events').length, 1);
    });
  }
});

test('凭证哨兵：注入端口抛出的异常不进入判定结果与事件', () => {
  const throwing = {
    checkRiskIncrease() {
      throw new Error(`upstream failure detail: ${SENTINEL}`);
    },
  };
  const { decision, events } = decide(makeIntent(), makeSnapshot(), { allowlist: throwing });
  assert.equal(decision.result, 'rejected');
  assert.equal(decision.reason_code, 'unknown_state_reconcile_required');
  const serialized = JSON.stringify(decision) + JSON.stringify(events);
  assert.ok(!serialized.includes(SENTINEL));
  assert.ok(!serialized.includes(SENTINEL));
});

test('参数层：context 缺 sink 返回 trade_invalid_argument，不抛 TypeError', () => {
  const context = makeContext().context;
  delete context.sink;
  const decision = admitIntent(makeIntent(), makeSnapshot(), context);
  assert.equal(decision.result, 'rejected');
  assert.equal(decision.reason_code, 'trade_invalid_argument');
});

test('审计写入失败不静默：让调用方感知', () => {
  const { context } = makeContext({ sink: { record() { throw new Error('audit write failed'); } } });
  assert.throws(() => admitIntent(makeIntent(), makeSnapshot(), context), { message: 'audit write failed' });
});

// ================================================== 能力边界

test('判定模块不持有网络能力：无 fetch / WebSocket / Node 内置 / 外部 URL', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const file of ['../src/trade/intent-admission.ts', '../dist/trade/intent-admission.js']) {
    const source = fs.readFileSync(path.join(here, file), 'utf8');
    assert.ok(!/\bfetch\s*\(/.test(source), file);
    assert.ok(!/\bWebSocket\b/.test(source), file);
    assert.ok(!/\bXMLHttpRequest\b/.test(source), file);
    assert.ok(!/\bnode:/.test(source), file);
    assert.ok(!/\bhttps?:\/\//.test(source), file);
  }
  // 构建产物的依赖只有同目录模块，不引入连接器 / 存储层 / 第三方包。
  const compiled = fs.readFileSync(path.join(here, '../dist/trade/intent-admission.js'), 'utf8');
  const specifiers = [...compiled.matchAll(/require\(["']([^"']+)["']\)/g)].map(match => match[1]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) assert.ok(specifier.startsWith('./'), specifier);
});

test('判定常量显式且被测试固定', () => {
  assert.equal(ADMISSION_MAX_DATA_AGE_MS, 60_000);
  assert.equal(ADMISSION_SNAPSHOT_SOURCE, 'synthetic_fixture');
  assert.equal(ADMISSION_SNAPSHOT_SCHEMA_VERSION, 1);
  assert.equal(ADMISSION_CONFIG_VERSION, 'admission-config-v1');
  assert.deepEqual([...ADMISSION_INTENT_SOURCES], ['manual', 'strategy_a', 'strategy_b']);
});

test('时间窗样本自检：NOW 允许、BLOCKED_NOW 禁止', () => {
  assert.equal(calculateSchedule(NOW).matches_restricted_period, false);
  assert.equal(calculateSchedule(BLOCKED_NOW).matches_restricted_period, true);
});

test('同源判定一致性：手动与策略在每一类拒绝码上给出相同结论', () => {
  const scenarios = [
    [makeIntent({ quantity: '0' }), makeSnapshot(), {}],
    [makeIntent(), makeSnapshot({ positions: { state: 'unknown', value: null } }), {}],
    [makeIntent(), makeSnapshot(), { allowlist: denyAll }],
    [makeIntent(), blockedSnapshot(), { now: BLOCKED_NOW }],
    [makeIntent({ budget: { bucket: 'day', amount: '100000' } }), makeSnapshot(), {}],
    [makeIntent({ reserved_risk: '10' }), makeSnapshot(), {}],
    [
      makeIntent({ kind: 'place', reduce_only: true, side: 'sell', quantity: '0.2' }),
      blockedSnapshot(),
      { allowlist: denyAll, now: BLOCKED_NOW },
    ],
  ];
  for (const [intent, snapshot, overrides] of scenarios) {
    const manual = decide(intent, snapshot, overrides).decision;
    const strategy = admitStrategyIntent(intent, 'strategy_a', snapshot, makeContext(overrides).context);
    assert.deepEqual(strategy, manual);
  }
});

// ================================================== 返工 B1：脱敏与落库净化

test('B1：哨兵放进 source / intent_id / correlation_id / account 时不进入判定、事件与 SQLite 落库', () => {
  withReplayDatabase(({ driver, repository }) => {
    const sink = createRepositoryAdmissionSink(repository, DEFAULT_REPLAY_SCOPE);
    const events = [];
    const hostileContext = {
      scope: { mode: 'sandbox', account_id: SENTINEL },
      now: `not-a-time-${SENTINEL}`,
      actor: SENTINEL,
      budget: BASE_BUDGET,
      allowlist: allowAll,
      sink: { record: event => events.push(event) },
    };
    const hostileIntent = makeIntent({
      source: SENTINEL,
      intent_id: SENTINEL,
      correlation_id: SENTINEL,
      instId: SENTINEL,
    });
    const decision = admitIntent(hostileIntent, makeSnapshot(), hostileContext);
    assert.equal(decision.result, 'rejected');
    assert.equal(decision.reason_code, 'trade_invalid_argument');
    assert.equal(decision.intent_id, 'invalid');
    assert.match(decision.decision_id, /^admission:sandbox:unknown:[0-9a-f]{16}$/);
    const serialized = JSON.stringify(decision) + JSON.stringify(events);
    assert.ok(!serialized.includes(SENTINEL));
    assert.ok(!serialized.includes('not-a-time'));
    const [event] = events;
    assert.equal(event.source, 'unknown');
    assert.equal(event.intent_id, 'invalid');
    assert.equal(event.correlation_id, null);
    assert.equal(event.actor, 'system');
    assert.equal(event.occurred_at, '1970-01-01T00:00:00Z');
    assert.equal(event.mode, 'sandbox');
    assert.equal(event.account_id, 'unknown');

    // 非法账户作用域绑定事件时 sink 必须拒绝：SQLite 无任何行，也就不会把原文写入任一列。
    admitIntent(hostileIntent, makeSnapshot(), { ...hostileContext, sink });
    assert.equal(driver.all(`SELECT event_id FROM audit_events`).length, 0);

    // 同一份恶意意图在合法绑定作用域下落到真实 SQLite：所有列与 payload 都不得含哨兵。
    admitIntent(hostileIntent, makeSnapshot(), {
      ...hostileContext,
      scope: DEFAULT_REPLAY_SCOPE,
      sink,
    });
    const rows = driver.all(`SELECT event_id, occurred_at, actor, entity_type, entity_id, request_id, reason_code, payload
      FROM audit_events`);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.event_id, 'risk.reject:admission:invalid');
    assert.equal(row.entity_id, 'invalid');
    assert.equal(row.request_id, 'invalid');
    assert.equal(row.reason_code, 'trade_invalid_argument');
    const rowText = JSON.stringify(row);
    assert.ok(!rowText.includes(SENTINEL));
    assert.ok(!rowText.includes('not-a-time'));
    // 五要素仍齐全：操作者、模式、时间、前后状态、关联请求标识。
    assert.equal(row.actor, 'system');
    assert.equal(row.occurred_at, '1970-01-01T00:00:00Z');

    // 幂等且恰好一次：重复同样拒绝不新增行。
    admitIntent(hostileIntent, makeSnapshot(), {
      ...hostileContext,
      scope: DEFAULT_REPLAY_SCOPE,
      sink,
    });
    assert.equal(driver.all(`SELECT event_id FROM audit_events`).length, 1);
  });
});

test('B1：畸形 account / mode 不会把哨兵拼进 decision_id 或事件', () => {
  const events = [];
  const decision = admitIntent(
    makeIntent(),
    makeSnapshot(),
    makeContext({
      scope: { mode: SENTINEL, account_id: SENTINEL },
      sink: { record: event => events.push(event) },
    }).context,
  );
  assert.equal(decision.result, 'rejected');
  assert.equal(decision.reason_code, 'trade_invalid_argument');
  assert.match(decision.decision_id, /^admission:unknown:unknown:[0-9a-f]{16}$/);
  assert.equal(events[0].mode, 'unknown');
  assert.equal(events[0].account_id, 'unknown');
  assert.ok(!JSON.stringify(decision).includes(SENTINEL));
  assert.ok(!JSON.stringify(events).includes(SENTINEL));
});

test('B1：repository sink 防御性拒绝非法事件，不兜底写原文', () => {
  withReplayDatabase(({ driver, repository }) => {
    const sink = createRepositoryAdmissionSink(repository, DEFAULT_REPLAY_SCOPE);
    const valid = {
      decision_id: `admission:sandbox:acct_issue_42:${(() => {
        let hash = 0xcbf29ce484222325n;
        for (const byte of new TextEncoder().encode('sandbox|acct_issue_42|intent_clean')) {
          hash ^= BigInt(byte);
          hash = BigInt.asUintN(64, hash * 0x100000001b3n);
        }
        return hash.toString(16).padStart(16, '0');
      })()}`,
      occurred_at: NOW,
      mode: DEFAULT_REPLAY_SCOPE.mode,
      account_id: DEFAULT_REPLAY_SCOPE.account_id,
      actor: 'user',
      source: 'manual',
      intent_id: 'intent_clean',
      intent_class: 'increase_risk',
      result: 'rejected',
      reason_code: 'trade_invalid_argument',
      safe_reason: '意图参数形态不合法',
      risk_context_version: null,
      correlation_id: null,
    };
    const forged = [
      { ...valid, intent_id: SENTINEL },
      { ...valid, entity: SENTINEL, source: SENTINEL },
      { ...valid, decision_id: SENTINEL },
      { ...valid, actor: SENTINEL },
      { ...valid, occurred_at: SENTINEL },
      { ...valid, reason_code: SENTINEL },
      { ...valid, safe_reason: `${SENTINEL} 自由文本` },
      { ...valid, correlation_id: SENTINEL },
      { ...valid, mode: 'live' },
      { ...valid, account_id: 'acct_other' },
      { ...valid, result: 'allowed' },
    ];
    for (const event of forged) sink.record(event);
    assert.equal(driver.all(`SELECT event_id FROM audit_events`).length, 0);

    // 合法事件仍然按既有五要素落库一次。
    sink.record(valid);
    const rows = driver.all(`SELECT * FROM audit_events`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason_code, 'trade_invalid_argument');
    assert.equal(rows[0].entity_id, 'intent_clean');
    assert.equal(rows[0].payload, JSON.stringify({
      decision_id: valid.decision_id,
      source: valid.source,
      intent_class: valid.intent_class,
      safe_reason: valid.safe_reason,
      risk_context_version: null,
      request_id_kind: 'intent_fallback',
    }));
  });
});

test('B1：sink 绑定作用域与事件作用域不一致时拒绝落库', () => {
  withReplayDatabase(({ driver, repository }) => {
    const sink = createRepositoryAdmissionSink(repository, DEFAULT_REPLAY_SCOPE);
    const otherScope = makeScope('sandbox', 'acct_issue_60_other');
    const decision = admitIntent(
      makeIntent(),
      makeSnapshot(),
      makeContext({ scope: otherScope, allowlist: denyAll, sink }).context,
    );
    assert.equal(decision.result, 'rejected');
    // 事件本身带的是调用方作用域；sink 绑定的是另一个作用域 → 不写。
    assert.equal(driver.all(`SELECT event_id FROM audit_events`).length, 0);

    // 绑定非法作用域的 sink 同样拒绝写入。
    const brokenSink = createRepositoryAdmissionSink(repository, { mode: 'sandbox', account_id: SENTINEL });
    admitIntent(makeIntent({ quantity: '0' }), makeSnapshot(), makeContext({ sink: brokenSink }).context);
    assert.equal(driver.all(`SELECT event_id FROM audit_events`).length, 0);
  });
});

// ================================================== 返工 B2：instId 形态校验

test('B2：instId 缺失 / 非字符串 / 非法字符 / 格式不符一律参数层拒绝且不调用 allowlist', () => {
  const instIds = [undefined, null, 123, '', '  ', 'BTC/USDT', 'btc-usdt', 'BTC-USDT-', 'BTC_USDT', SENTINEL, {}, ['BTC-USDT']];
  for (const instId of instIds) {
    let allowlistCalls = 0;
    const allowlist = {
      checkRiskIncrease() {
        allowlistCalls += 1;
        return null;
      },
    };
    const intent = makeIntent();
    if (instId === undefined) delete intent.instId;
    else intent.instId = instId;
    const { decision, events } = decide(intent, makeSnapshot(), { allowlist });
    assert.equal(decision.result, 'rejected', String(instId));
    assert.equal(decision.reason_code, 'trade_invalid_argument', String(instId));
    assert.equal(allowlistCalls, 0, `allowlist 不应被调用：${String(instId)}`);
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(decision).includes(SENTINEL));
  }
  // 合法 instId 仍能经 allowlist 判定（回归：不是把 instId 一律拒掉）。
  let calls = 0;
  const ok = decide(makeIntent({ instId: 'BTC-USDT' }), makeSnapshot(), {
    allowlist: { checkRiskIncrease: () => { calls += 1; return null; } },
  });
  assert.equal(ok.decision.result, 'allowed');
  assert.equal(calls, 1);
});

test('B2：instId 合规但未授权时仍由 allowlist 返回既有权限码（不是参数层码）', () => {
  const denied = decide(makeIntent({ instId: 'SOL-USDT-SWAP' }), makeSnapshot(), { allowlist: denyAll });
  assert.equal(denied.decision.reason_code, 'product_unauthorized');
  assert.notEqual(denied.decision.reason_code, 'trade_invalid_argument');
});

// ================================================== 返工 B3：降风险通道前置快照校验

test('B3：reduce / close / cancel 在来源、schema、快照缺失、account/config 未知时一律拒绝', () => {
  const intents = [
    makeIntent({ kind: 'place', reduce_only: true, side: 'sell', quantity: '0.2' }),
    makeIntent({ kind: 'close', reduce_only: true, side: 'sell', quantity: '0.5' }),
    makeIntent({ kind: 'cancel', reduce_only: true, side: 'sell', quantity: '0.5' }),
  ];
  const badSnapshots = [
    ['来源非 synthetic', makeSnapshot({ source: 'okx_demo' })],
    ['schema 不符', makeSnapshot({ schema_version: 2 })],
    ['快照缺失', null],
    ['快照空对象', {}],
    ['as_of 不可解析', makeSnapshot({ as_of: 'x' })],
    ['as_of 陈旧', makeSnapshot({ as_of: '2026-12-14T03:28:00Z' })],
    ['account 未知', makeSnapshot({ account: { state: 'unknown', value: null } })],
    ['config 未知', makeSnapshot({ config: { state: 'unknown', value: null } })],
    ['config 版本不符', makeSnapshot({ config: { state: 'known', value: { version: 'v0', armed: true } } })],
    ['positions 未知', makeSnapshot({ positions: { state: 'unknown', value: null } })],
  ];
  for (const intent of intents) {
    for (const [label, snapshot] of badSnapshots) {
      const { decision } = decide(intent, snapshot);
      assert.equal(decision.result, 'rejected', `${intent.kind}/${label}`);
      assert.equal(decision.reason_code, 'unknown_state_reconcile_required', `${intent.kind}/${label}`);
      assert.equal(decision.intent_class, 'increase_risk', `${intent.kind}/${label}`);
    }
  }
});

test('B3：合法降风险通道在完整快照下仍放行，且预算/阈值快照只读不变', () => {
  const budget = makeBudget({ available: '0.00000001' });
  const budgetBefore = budgetFingerprint(budget);
  const snapshot = blockedSnapshot({
    account: { state: 'known', value: { halt_flags: 'daily_stop,drawdown_stop' } },
    config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: false } },
  });
  const snapshotBefore = JSON.stringify(snapshot);
  const cases = [
    [makeIntent({ kind: 'place', reduce_only: true, side: 'sell', quantity: '0.2' }), 'reduce_risk'],
    [makeIntent({ kind: 'close', reduce_only: true, side: 'sell', quantity: '0.5' }), 'close'],
    [makeIntent({ kind: 'cancel', reduce_only: true, side: 'sell', quantity: '0.5' }), 'cancel'],
  ];
  for (const [intent, expectedClass] of cases) {
    const { decision } = decide(intent, snapshot, { allowlist: denyAll, now: BLOCKED_NOW, budget });
    assert.equal(decision.result, 'allowed', expectedClass);
    assert.equal(decision.intent_class, expectedClass);
    assert.equal(decision.risk_context_version, `${ADMISSION_CONFIG_VERSION}@${BLOCKED_NOW}`);
  }
  assert.deepEqual(budgetFingerprint(budget), budgetBefore);
  assert.equal(JSON.stringify(snapshot), snapshotBefore);
});
