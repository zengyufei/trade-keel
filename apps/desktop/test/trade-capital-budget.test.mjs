/**
 * 资金基数 `T` 与比例预算（契约 §4；产 §2.1；REQ-T2-03）。
 *
 * 关键不变量：
 * - 沙盘初始本金默认 `1000 USDT` 且可配置；
 * - `T = T0 + 已实现盈亏 + 净入金 − 净出金`；**未实现盈亏不改变 T**；
 * - `r ∈ [0, 32.9%]`；日内 `= (1 − r) × T × 35.7 / 67.1`、
 *   波段 `= (1 − r) × T × 31.4 / 67.1`，**两端点与中间值**都要与公式逐位一致；
 * - 两个基础权重固定，**不可各自单独修改**；
 * - 底牌不进入自动交易，日内与波段**不互借**；
 * - 区分预算基数 / 占用 / 余量 / 可用余额，**已占用本金不重复计算**；
 * - 预算按模式 / 账户隔离；配置变化与重算原因可解释、可审计。
 *
 * 期望值由**两套独立算法**给出：一份是本文件里的 BigInt 有理数复算
 * （`referenceBudget`），一份是写死的十进制字面量（固定样本）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AppendOnlyLedger,
  BUDGET_BASE_WEIGHTS,
  BudgetOccupancyLedger,
  CapitalBudgetBook,
  DEFAULT_SANDBOX_INITIAL_CAPITAL,
  Decimal,
  RESERVE_RATIO_MAX,
  RESERVE_RATIO_MIN,
  allocateBudget,
  applyFillToPosition,
  buildDepositEntry,
  buildFeeEntry,
  buildFundingFeeEntry,
  buildRealizedPnlEntry,
  buildWithdrawalEntry,
  capitalBaseFromLedger,
  checkBudgetAvailability,
  computeCapitalBase,
  makeScope,
  toRiskStateRow,
  unrealizedPnl,
} from '../dist/trade/index.js';

const SANDBOX = makeScope('sandbox', 'acct_alpha');
const SANDBOX_BETA = makeScope('sandbox', 'acct_beta');
const DEMO = makeScope('demo', 'acct_alpha');

const CTX = {
  occurred_at: '2026-12-08T00:00:00Z',
  actor: 'user',
  request_id: 'req-1',
};

// ---------------------------------------------------------------------------
// 独立复算：BigInt 有理数，与 Decimal 实现完全无关的第二套算法。
// ---------------------------------------------------------------------------

const SCALE_UNITS = 10n ** 8n;

function parseUnits(text) {
  const matched = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  assert.ok(matched, `十进制字面量非法：${text}`);
  const sign = matched[1] === '-' ? -1n : 1n;
  const digits = `${matched[2]}${(matched[3] ?? '').padEnd(8, '0')}`;
  return sign * BigInt(digits);
}

function roundHalfUp(numerator, denominator) {
  const negative = numerator < 0n !== denominator < 0n;
  const left = numerator < 0n ? -numerator : numerator;
  const right = denominator < 0n ? -denominator : denominator;
  const quotient = left / right;
  const remainder = left % right;
  const magnitude = quotient + (remainder * 2n >= right ? 1n : 0n);
  return negative ? -magnitude : magnitude;
}

function formatUnits(units) {
  const negative = units < 0n;
  const magnitude = negative ? -units : units;
  const integerPart = magnitude / SCALE_UNITS;
  const fractionPart = magnitude % SCALE_UNITS;
  return `${negative ? '-' : ''}${integerPart}.${fractionPart.toString().padStart(8, '0')}`;
}

/**
 * 独立复算预算：
 * `day = (1 − r) × T × 35.7 / 67.1`，`swing = (1 − r) × T × 31.4 / 67.1`，
 * `reserve = r × T`，可交易预算向下取 8 位，底牌按 8 位 half_up 记录。
 */
function referenceBudget(capitalBaseText, reserveRatioText) {
  const capitalBase = parseUnits(capitalBaseText);
  const reserveRatio = parseUnits(reserveRatioText);
  const tradable = SCALE_UNITS - reserveRatio;
  const numeratorDay = tradable * capitalBase * parseUnits(BUDGET_BASE_WEIGHTS.day);
  const numeratorSwing = tradable * capitalBase * parseUnits(BUDGET_BASE_WEIGHTS.swing);
  const denominator = parseUnits(BUDGET_BASE_WEIGHTS.total) * SCALE_UNITS;
  const day = numeratorDay / denominator;
  const swing = numeratorSwing / denominator;
  const reserve = roundHalfUp(reserveRatio * capitalBase, SCALE_UNITS);
  return {
    day: formatUnits(day),
    swing: formatUnits(swing),
    reserve: formatUnits(reserve),
    residual: formatUnits(capitalBase - day - swing - reserve),
  };
}

// ---------------------------------------------------------------------------
// AC 1：沙盘初始本金默认 1000 USDT 且可配置
// ---------------------------------------------------------------------------

test('AC1：沙盘初始本金默认 1000 USDT，且可配置', () => {
  assert.equal(DEFAULT_SANDBOX_INITIAL_CAPITAL, '1000');

  const book = new CapitalBudgetBook(SANDBOX);
  const initial = book.snapshot(SANDBOX);
  assert.equal(initial.capital_base.initial_capital.toString(), '1000.00000000');
  assert.equal(initial.capital_base.total.toString(), '1000.00000000');

  const configured = new CapitalBudgetBook(SANDBOX, { initial_capital: '2500.5' });
  assert.equal(configured.snapshot(SANDBOX).capital_base.total.toString(), '2500.50000000');

  // 初始本金也可以在运行中改（配置变更，可审计）。
  const changed = book.configure(SANDBOX, { ...CTX, initial_capital: '800' });
  assert.equal(changed.capital_base.total.toString(), '800.00000000');
});

// ---------------------------------------------------------------------------
// AC 1：已实现盈亏与模拟入出金改变 T，未实现盈亏不改变 T
// ---------------------------------------------------------------------------

test('AC1：T = T0 + 已实现盈亏 + 净入金 − 净出金', () => {
  const base = computeCapitalBase({
    initial_capital: '1000',
    realized_pnl: '-42.09567000',
    net_deposit: '500',
    net_withdrawal: '200',
  });
  assert.equal(base.initial_capital.toString(), '1000.00000000');
  assert.equal(base.realized_pnl.toString(), '-42.09567000');
  assert.equal(base.net_deposit.toString(), '500.00000000');
  assert.equal(base.net_withdrawal.toString(), '200.00000000');
  assert.equal(base.total.toString(), '1257.90433000');
});

test('AC1：已实现盈亏、入金、出金改变 T', () => {
  const book = new CapitalBudgetBook(SANDBOX);
  let snapshot = book.snapshot(SANDBOX);
  assert.equal(snapshot.capital_base.total.toString(), '1000.00000000');

  snapshot = book.applyRealizedPnl(SANDBOX, {
    ...CTX,
    amount: '25.5',
    ledger_reference: 'led-pnl-1',
  });
  assert.equal(snapshot.capital_base.total.toString(), '1025.50000000');
  assert.equal(snapshot.capital_base.realized_pnl.toString(), '25.50000000');

  snapshot = book.applyDeposit(SANDBOX, { ...CTX, amount: '500', ledger_reference: 'led-dep-1' });
  assert.equal(snapshot.capital_base.total.toString(), '1525.50000000');

  snapshot = book.applyWithdrawal(SANDBOX, {
    ...CTX,
    amount: '200',
    ledger_reference: 'led-wd-1',
  });
  assert.equal(snapshot.capital_base.total.toString(), '1325.50000000');
  assert.equal(snapshot.capital_base.net_deposit.toString(), '500.00000000');
  assert.equal(snapshot.capital_base.net_withdrawal.toString(), '200.00000000');

  // 已实现盈亏改变 T → 预算同步重算。
  const before = snapshot.allocation.day_budget.toString();
  snapshot = book.applyRealizedPnl(SANDBOX, { ...CTX, amount: '10' });
  assert.notEqual(snapshot.allocation.day_budget.toString(), before);
});

test('AC1：未实现盈亏不改变 T', () => {
  const book = new CapitalBudgetBook(SANDBOX);

  // 一笔有浮盈的成交：浮盈是现算值，不进已实现账，也不进 T。
  const fill = {
    fill_id: 'fill-1',
    client_order_id: 'ord-1',
    instId: 'BTC-USDT',
    side: 'buy',
    quantity: '0.400',
    price: '99.60',
    notional: '39.84000000',
    fee_rate: '0.00050000',
    fee_amount: '0.01992000',
    fee_currency: 'USDT',
    liquidity: 'taker',
    filled_at: '2026-12-08T00:00:00Z',
    slice_index: 0,
  };
  const application = applyFillToPosition(undefined, fill, {
    position_id: 'pos-1',
    base_ccy: 'BTC',
    quote_ccy: 'USDT',
    updated_at: '2026-12-08T00:00:00Z',
  });
  const floating = unrealizedPnl(application.position, Decimal.parse('120'));
  assert.equal(floating.toString(), '8.16000000');

  // 账本里只有手续费，没有已实现盈亏；T 不受浮盈影响。
  const ledger = new AppendOnlyLedger();
  ledger.append(buildFeeEntry(fill));
  assert.equal(ledger.totalByType('realized_pnl').toString(), '0.00000000');
  book.applyLedgerEntry(SANDBOX, { ...SANDBOX, ...ledger.entries()[0] }, CTX);
  const before = book.snapshot(SANDBOX);
  assert.equal(before.capital_base.total.toString(), '999.98008000');
  assert.equal(unrealizedPnl(application.position, Decimal.parse('80')).toString(), '-7.84000000');
  assert.deepEqual(book.snapshot(SANDBOX), before);
});

// ---------------------------------------------------------------------------
// AC 2：r 的两端点与中间值
// ---------------------------------------------------------------------------

test('AC2：r 两端点与中间值，日内 / 波段预算与公式逐位一致', () => {
  assert.equal(RESERVE_RATIO_MIN, '0');
  assert.equal(RESERVE_RATIO_MAX, '0.329');

  // r = 32.9%（默认）：等于原始比例 35.7% / 31.4% / 32.9%。
  const upper = allocateBudget({ capital_base: '1000', reserve_ratio: '0.329' });
  assert.equal(upper.day_budget.toString(), '357.00000000');
  assert.equal(upper.swing_budget.toString(), '314.00000000');
  assert.equal(upper.reserve_amount.toString(), '329.00000000');
  assert.equal(upper.rounding_residual.toString(), '0.00000000');

  // r = 0%：底牌全部释放，日内约 53.2%、波段约 46.8%（产 §2.1）。
  const lower = allocateBudget({ capital_base: '1000', reserve_ratio: '0' });
  assert.equal(lower.day_budget.toString(), '532.04172876');
  assert.equal(lower.swing_budget.toString(), '467.95827123');
  assert.equal(lower.reserve_amount.toString(), '0.00000000');
  assert.equal(lower.rounding_residual.toString(), '0.00000001');

  // 中间值：r = 16.45%（0 与 32.9% 的正中）。
  const middle = allocateBudget({ capital_base: '1000', reserve_ratio: '0.1645' });
  assert.equal(middle.day_budget.toString(), '444.52086438');
  assert.equal(middle.swing_budget.toString(), '390.97913561');
  assert.equal(middle.reserve_amount.toString(), '164.50000000');

  // 独立复算交叉验证（含一个非整千的 T）。
  for (const [capitalBase, reserveRatio] of [
    ['1000', '0'],
    ['1000', '0.1645'],
    ['1000', '0.329'],
    ['1000', '0.1'],
    ['1300.00773433', '0.329'],
    ['1300.00773433', '0'],
    ['1300.00773433', '0.1645'],
    ['37.5', '0.07'],
    ['0.00000002', '0.1645'],
  ]) {
    const expected = referenceBudget(capitalBase, reserveRatio);
    const actual = allocateBudget({ capital_base: capitalBase, reserve_ratio: reserveRatio });
    assert.equal(actual.day_budget.toString(), expected.day, `T=${capitalBase} r=${reserveRatio}`);
    assert.equal(actual.swing_budget.toString(), expected.swing);
    assert.equal(actual.reserve_amount.toString(), expected.reserve);
    assert.equal(actual.rounding_residual.toString(), expected.residual);
    // 自动交易额度之和不得超过未取整的可交易资金。
    assert.ok(!actual.rounding_residual.isNegative());
    assert.ok(actual.day_budget.add(actual.swing_budget).compare(
      Decimal.parse(capitalBase).multiply(Decimal.ONE.subtract(Decimal.parse(reserveRatio))),
    ) <= 0);
  }
});

test('AC2：r 越界被拒绝', () => {
  assert.throws(
    () => allocateBudget({ capital_base: '1000', reserve_ratio: '-0.01' }),
    (error) => {
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );
  assert.throws(
    () => allocateBudget({ capital_base: '1000', reserve_ratio: '0.33' }),
    (error) => {
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// AC 2：两个基础权重不可各自随意修改
// ---------------------------------------------------------------------------

test('AC2：两个基础权重固定，释放的底牌按 35.7 : 31.4 整体重新分配', () => {
  // 权重对象被冻结：运行时改不动。
  assert.equal(Object.isFrozen(BUDGET_BASE_WEIGHTS), true);
  assert.throws(() => {
    BUDGET_BASE_WEIGHTS.day = '50';
  }, TypeError);
  assert.equal(BUDGET_BASE_WEIGHTS.day, '35.7');
  assert.equal(BUDGET_BASE_WEIGHTS.swing, '31.4');
  assert.equal(BUDGET_BASE_WEIGHTS.total, '67.1');

  // 日内 / 波段的拆分比例恒等于 35.7 / 67.1，与 r 无关。
  for (const reserveRatio of ['0', '0.05', '0.1645', '0.25', '0.329']) {
    const allocation = allocateBudget({ capital_base: '1000', reserve_ratio: reserveRatio });
    const tradable = allocation.day_budget.add(allocation.swing_budget);
    const expectedDay = referenceBudget('1000', reserveRatio).day;
    assert.equal(allocation.day_budget.toString(), expectedDay);
    // day / (day + swing) = 35.7 / 67.1（误差不超过 1e-8）。
    const ratio = allocation.day_budget.divide(tradable, 'half_up');
    const expectedRatio = Decimal.parse('35.7').divide(Decimal.parse('67.1'), 'half_up');
    assert.ok(ratio.subtract(expectedRatio).abs().compare(Decimal.parse('0.00000002')) <= 0);
  }

  // 公共 API 没有任何权重形参：唯一的用户可调项是底牌比例 r。
  assert.equal(Object.keys(BUDGET_BASE_WEIGHTS).sort().join(','), 'day,swing,total');
});

// ---------------------------------------------------------------------------
// AC 3：底牌不进入自动交易；日内与波段不互借
// ---------------------------------------------------------------------------

test('AC3：底牌不进入自动交易，日内与波段不互借', () => {
  const book = new CapitalBudgetBook(SANDBOX, { reserve_ratio: '0.329' });
  const snapshot = book.snapshot(SANDBOX);

  // 底牌不在任何预算桶里：可用额度只有日内 + 波段。
  assert.equal(snapshot.allocation.reserve_amount.toString(), '329.00000000');
  assert.equal(
    snapshot.allocation.day_budget.add(snapshot.allocation.swing_budget).toString(),
    '671.00000000',
  );

  // 把日内桶的额度全部用掉：波段桶不受影响（不互借）。
  book.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-day-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '357',
  });
  const exhausted = book.snapshot(SANDBOX);
  assert.equal(exhausted.occupancy.day_remaining.toString(), '0.00000000');
  assert.equal(exhausted.occupancy.swing_remaining.toString(), '314.00000000');

  const dayDecision = checkBudgetAvailability(exhausted, { bucket: 'day', amount: '0.00000001' });
  assert.equal(dayDecision.allowed, false);
  assert.equal(dayDecision.reason_code, 'risk_budget_exhausted');

  // 波段仍有额度：日内耗尽不影响波段。
  const swingDecision = checkBudgetAvailability(exhausted, { bucket: 'swing', amount: '10' });
  assert.equal(swingDecision.allowed, true);
  assert.equal(swingDecision.reason_code, null);

  // 底牌不在任何桶里，因此底牌金额不能被任何桶「借走」。
  const reserveDecision = checkBudgetAvailability(exhausted, { bucket: 'day', amount: '329' });
  assert.equal(reserveDecision.allowed, false);
  assert.equal(reserveDecision.reason_code, 'risk_budget_exhausted');
});

test('AC3：压缩底牌后释放的比例按固定权重分配到日内与波段', () => {
  const book = new CapitalBudgetBook(SANDBOX, { reserve_ratio: '0.329' });
  const before = book.snapshot(SANDBOX);
  const after = book.configure(SANDBOX, { ...CTX, reserve_ratio: '0' });

  const released = before.allocation.reserve_amount.subtract(after.allocation.reserve_amount);
  const dayGain = after.allocation.day_budget.subtract(before.allocation.day_budget);
  const swingGain = after.allocation.swing_budget.subtract(before.allocation.swing_budget);

  assert.equal(released.toString(), '329.00000000');
  assert.equal(dayGain.add(swingGain).add(after.allocation.rounding_residual).toString(), '329.00000000');
  // 日内拿到 35.7/67.1、波段拿到 31.4/67.1（误差 ≤ 1e-8）。
  const dayShare = dayGain.divide(released, 'half_up');
  assert.ok(
    dayShare
      .subtract(Decimal.parse('35.7').divide(Decimal.parse('67.1'), 'half_up'))
      .abs()
      .compare(Decimal.parse('0.00000002')) <= 0,
  );
  const swingShare = swingGain.divide(released, 'half_up');
  assert.ok(
    swingShare
      .subtract(Decimal.parse('31.4').divide(Decimal.parse('67.1'), 'half_up'))
      .abs()
      .compare(Decimal.parse('0.00000002')) <= 0,
  );
});

// ---------------------------------------------------------------------------
// AC 3：预算基数 / 占用 / 余量 / 可用余额；已占用本金不重复计算
// ---------------------------------------------------------------------------

test('AC3：区分预算基数、占用、余量与可用余额', () => {
  const book = new CapitalBudgetBook(SANDBOX);
  const snapshot = book.snapshot(SANDBOX);

  // 预算基数 = T（不是剩余额度）。
  assert.equal(snapshot.allocation.capital_base.toString(), '1000.00000000');
  assert.equal(snapshot.allocation.day_budget.toString(), '357.00000000');
  assert.equal(snapshot.occupancy.day_occupied.toString(), '0.00000000');
  assert.equal(snapshot.occupancy.day_remaining.toString(), '357.00000000');
  assert.equal(snapshot.available_balance.toString(), '1000.00000000');

  book.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '120.5',
  });
  const occupied = book.snapshot(SANDBOX);
  assert.equal(occupied.occupancy.day_occupied.toString(), '120.50000000');
  assert.equal(occupied.occupancy.day_remaining.toString(), '236.50000000');
  // 沙盘可用余额 = T − 已占用（占用只扣一次）。
  assert.equal(occupied.available_balance.toString(), '879.50000000');
  // 预算基数不变：占用只从余量里扣一次，不重复扣到基数上。
  assert.equal(occupied.allocation.capital_base.toString(), '1000.00000000');
  assert.equal(occupied.allocation.day_budget.toString(), '357.00000000');
});

test('AC3：订单转持仓不重复计算占用本金', () => {
  const occupancy = new BudgetOccupancyLedger();
  occupancy.commit({
    commitment_id: 'cm-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '120.5',
  });
  assert.equal(occupancy.occupied('day').toString(), '120.50000000');

  // 同一笔承诺从「未成交订单」转成「持仓」：承诺标识不变，占用不叠加。
  occupancy.commit({
    commitment_id: 'cm-1',
    bucket: 'day',
    source: 'position',
    reference_id: 'pos-1',
    amount: '120.5',
  });
  assert.equal(occupancy.occupied('day').toString(), '120.50000000');
  assert.equal(occupancy.list().length, 1);
  assert.throws(() => occupancy.commit({
    commitment_id: 'cm-1', bucket: 'swing', source: 'position', reference_id: 'pos-1', amount: '120.5',
  }), { code: 'trade_invalid_argument' });
  assert.equal(occupancy.occupied('swing').toString(), '0.00000000');

  // 另一笔承诺独立计入。
  occupancy.commit({
    commitment_id: 'cm-2',
    bucket: 'day',
    source: 'position',
    reference_id: 'pos-2',
    amount: '30',
  });
  assert.equal(occupancy.occupied('day').toString(), '150.50000000');
  assert.equal(occupancy.totalOccupied().toString(), '150.50000000');

  // 释放后余量回来。
  assert.equal(occupancy.release('cm-1'), true);
  assert.equal(occupancy.occupied('day').toString(), '30.00000000');
  assert.equal(occupancy.release('cm-unknown'), false);
});

test('AC3：可用余额不足时给出 risk_insufficient_balance', () => {
  const book = new CapitalBudgetBook(SANDBOX);
  // 沙盘可用余额随占用下降；占用接近全部 T 时，可用余额不足以支撑下单。
  book.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '900',
  });
  const snapshot = book.snapshot(SANDBOX);
  assert.equal(snapshot.available_balance.toString(), '100.00000000');

  const decision = checkBudgetAvailability(snapshot, { bucket: 'swing', amount: '200' });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason_code, 'risk_insufficient_balance');
  // 预算余量本身充足：失败原因是余额，不是预算。
  assert.equal(decision.bucket_remaining, '314.00000000');
});

// ---------------------------------------------------------------------------
// AC 4：按模式 / 账户隔离
// ---------------------------------------------------------------------------

test('AC4：预算按模式 / 账户隔离', () => {
  const alpha = new CapitalBudgetBook(SANDBOX);
  const beta = new CapitalBudgetBook(SANDBOX_BETA);

  alpha.applyDeposit(SANDBOX, { ...CTX, amount: '500' });
  alpha.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '100',
  });

  // 同名不同账户：互不可见。
  assert.equal(alpha.snapshot(SANDBOX).capital_base.total.toString(), '1500.00000000');
  assert.equal(beta.snapshot(SANDBOX_BETA).capital_base.total.toString(), '1000.00000000');
  assert.equal(beta.snapshot(SANDBOX_BETA).occupancy.total_occupied.toString(), '0.00000000');

  // 跨账户 / 跨模式访问一律拒绝。
  assert.throws(
    () => alpha.snapshot(SANDBOX_BETA),
    (error) => {
      assert.equal(error.code, 'trade_scope_violation');
      return true;
    },
  );
  assert.throws(
    () => alpha.applyDeposit(DEMO, { ...CTX, amount: '10' }),
    (error) => {
      assert.equal(error.code, 'trade_scope_violation');
      return true;
    },
  );
});

test('AC4：非沙盘模式必须显式注入 T0（本票不连接真实余额）', () => {
  assert.throws(
    () => new CapitalBudgetBook(DEMO),
    (error) => {
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );

  // demo 用测试命名空间 + 显式 T0 验证：可用余额是外部注入口径，不由本模块推导。
  const demo = new CapitalBudgetBook(DEMO, { initial_capital: '3000' });
  demo.setAvailableBalance(DEMO, { ...CTX, amount: '2500' });
  const snapshot = demo.snapshot(DEMO);
  assert.equal(snapshot.capital_base.total.toString(), '3000.00000000');
  assert.equal(snapshot.available_balance.toString(), '2500.00000000');
  assert.throws(() => demo.applyLedgerEntry(DEMO, {
    ...DEMO, entry_id: 'led-1', entry_type: 'deposit', amount: '10', currency: 'USDT',
  }, CTX), { code: 'trade_mode_not_executable' });
});

// ---------------------------------------------------------------------------
// AC 4：配置变化与重算原因可解释、可审计
// ---------------------------------------------------------------------------

test('AC4：配置变化与重算原因可解释并可供审计', () => {
  const book = new CapitalBudgetBook(SANDBOX);
  book.applyRealizedPnl(SANDBOX, {
    ...CTX,
    amount: '25.5',
    ledger_reference: 'led-pnl-1',
  });
  book.configure(SANDBOX, { ...CTX, reserve_ratio: '0.1' });

  const history = book.history();
  assert.equal(history.length, 2);

  // 账本驱动的重算：事实源是账本行，不写配置变更事件。
  const pnlRecord = history[0];
  assert.equal(pnlRecord.recompute_reason, 'realized_pnl');
  assert.equal(pnlRecord.audit_action, null);
  assert.equal(pnlRecord.ledger_reference, 'led-pnl-1');
  assert.equal(pnlRecord.actor, 'user');
  assert.equal(pnlRecord.occurred_at, CTX.occurred_at);
  assert.equal(pnlRecord.request_id, CTX.request_id);
  assert.equal(pnlRecord.scope.mode, 'sandbox');
  assert.equal(pnlRecord.scope.account_id, 'acct_alpha');
  assert.ok(pnlRecord.reason_detail.includes('25.50000000'));
  assert.ok(pnlRecord.changes.some((change) => change.field === 'capital_base'));

  // 配置变更：写 `config.change` 审计动作，并给出逐字段前后差异。
  const configRecord = history[1];
  assert.equal(configRecord.recompute_reason, 'reserve_ratio_changed');
  assert.equal(configRecord.audit_action, 'config.change');
  assert.equal(configRecord.ledger_reference, null);
  assert.equal(configRecord.before_state.reserve_ratio, '0.32900000');
  assert.equal(configRecord.after_state.reserve_ratio, '0.10000000');
  assert.ok(configRecord.reason_detail.includes('0.32900000'));
  assert.ok(configRecord.reason_detail.includes('0.10000000'));
  const changedFields = configRecord.changes.map((change) => change.field).sort();
  assert.deepEqual(changedFields, [
    'day_budget',
    'day_remaining',
    'reserve_amount',
    'reserve_ratio',
    'swing_budget',
    'swing_remaining',
  ]);
  for (const change of configRecord.changes) {
    assert.notEqual(change.before, change.after);
  }
});

// ---------------------------------------------------------------------------
// AC 4：固定账本样本与公式结果一致
// ---------------------------------------------------------------------------

test('AC4：固定账本样本与公式结果一致', () => {
  const ledger = new AppendOnlyLedger();
  const fill = {
    fill_id: 'fill-1',
    client_order_id: 'ord-1',
    instId: 'BTC-USDT',
    side: 'buy',
    quantity: '0.400',
    price: '99.60',
    notional: '39.84000000',
    fee_rate: '0.00050000',
    fee_amount: '0.01992000',
    fee_currency: 'USDT',
    liquidity: 'taker',
    filled_at: '2026-12-08T00:00:00Z',
    slice_index: 0,
  };
  ledger.append(buildFeeEntry(fill));
  ledger.append(buildRealizedPnlEntry(fill, Decimal.parse('0.04')));
  ledger.append(
    buildFundingFeeEntry({
      entry_id: 'led-funding-1',
      currency: 'USDT',
      amount: '0.01234567',
      occurred_at: '2026-12-08T00:00:00Z',
    }),
  );
  ledger.append(
    buildDepositEntry({
      entry_id: 'led-dep-1',
      currency: 'USDT',
      amount: '500',
      occurred_at: '2026-12-08T00:00:00Z',
    }),
  );
  ledger.append(
    buildWithdrawalEntry({
      entry_id: 'led-wd-1',
      currency: 'USDT',
      amount: '200',
      occurred_at: '2026-12-08T00:00:00Z',
    }),
  );

  const base = capitalBaseFromLedger({ initial_capital: '1000', ledger });
  // 已实现净盈亏 = 已实现盈亏 + 手续费 + 资金费 = 0.04 − 0.01992 − 0.01234567。
  assert.equal(base.realized_pnl.toString(), '0.00773433');
  assert.equal(base.net_deposit.toString(), '500.00000000');
  assert.equal(base.net_withdrawal.toString(), '200.00000000');
  assert.equal(base.total.toString(), '1300.00773433');

  const allocation = allocateBudget({
    capital_base: base.total,
    reserve_ratio: '0.329',
  });
  assert.equal(allocation.day_budget.toString(), '464.10276115');
  assert.equal(allocation.swing_budget.toString(), '408.20242857');
  assert.equal(allocation.reserve_amount.toString(), '427.70254459');
  assert.equal(allocation.rounding_residual.toString(), '0.00000002');

  // 与独立复算一致。
  const expected = referenceBudget('1300.00773433', '0.329');
  assert.equal(allocation.day_budget.toString(), expected.day);
  assert.equal(allocation.swing_budget.toString(), expected.swing);
  assert.equal(allocation.reserve_amount.toString(), expected.reserve);

  // 占用之后：余量与可用余额。
  const book = new CapitalBudgetBook(SANDBOX);
  book.applyRealizedPnl(SANDBOX, { ...CTX, amount: base.realized_pnl.toString() });
  book.applyDeposit(SANDBOX, { ...CTX, amount: '500' });
  book.applyWithdrawal(SANDBOX, { ...CTX, amount: '200' });
  book.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-day-1',
    bucket: 'day',
    source: 'position',
    reference_id: 'pos-1',
    amount: '120.5',
  });
  book.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-swing-1',
    bucket: 'swing',
    source: 'position',
    reference_id: 'pos-2',
    amount: '80',
  });

  const snapshot = book.snapshot(SANDBOX);
  assert.equal(snapshot.capital_base.total.toString(), '1300.00773433');
  assert.equal(snapshot.occupancy.day_occupied.toString(), '120.50000000');
  assert.equal(snapshot.occupancy.swing_occupied.toString(), '80.00000000');
  assert.equal(snapshot.occupancy.day_remaining.toString(), '343.60276115');
  assert.equal(snapshot.occupancy.swing_remaining.toString(), '328.20242857');
  assert.equal(snapshot.available_balance.toString(), '1099.50773433');
});

// ---------------------------------------------------------------------------
// 失败即关闭：资金基数被抽成负数时不得算出负预算
// ---------------------------------------------------------------------------

test('出金超过资金基数时失败关闭，不产生负预算', () => {
  const book = new CapitalBudgetBook(SANDBOX);
  const before = book.snapshot(SANDBOX);
  assert.throws(
    () => book.applyWithdrawal(SANDBOX, { ...CTX, amount: '1200' }),
    (error) => {
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );
  assert.deepEqual(book.snapshot(SANDBOX), before);
  assert.throws(() => book.configure(SANDBOX, { ...CTX, initial_capital: '-1' }), {
    code: 'trade_invalid_argument',
  });
  assert.deepEqual(book.snapshot(SANDBOX), before);
});

for (const [entryType, amount, expectedTotal] of [
  ['realized_pnl', '-1.01', '-0.01000000'],
  ['fee', '-1.02', '-0.02000000'],
  ['funding_fee', '-1', '0.00000000'],
]) {
  test(`P1：已记账 ${entryType} 耗尽本金后仍消费一次并关闭两桶准入`, () => {
    const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1' });
    book.commitOccupancy(SANDBOX, {
      ...CTX, commitment_id: 'cm-p1', bucket: 'day', source: 'position', reference_id: 'pos-p1', amount: '0.1',
    });
    const entry = {
      ...SANDBOX, entry_id: 'led-p1', entry_type: entryType, amount, currency: 'USDT',
      occurred_at: CTX.occurred_at, instId: null, reference_id: null,
    };
    const snapshot = book.applyLedgerEntry(SANDBOX, entry, CTX);
    assert.equal(snapshot.capital_base.total.toString(), expectedTotal);
    assert.equal(snapshot.allocation.capital_base.toString(), expectedTotal);
    assert.equal(snapshot.available_balance.toString(), '0.00000000');
    assert.equal(snapshot.allocation.day_budget.toString(), '0.00000000');
    assert.equal(snapshot.allocation.swing_budget.toString(), '0.00000000');
    assert.equal(snapshot.allocation.reserve_amount.toString(), '0.00000000');
    assert.equal(snapshot.allocation.rounding_residual.toString(), '0.00000000');
    assert.equal(snapshot.occupancy.day_occupied.toString(), '0.10000000');
    assert.equal(snapshot.recompute_reason, 'realized_pnl');
    assert.equal(snapshot.last_record?.ledger_reference, entry.entry_id);
    assert.equal(snapshot.last_record?.before_state.capital_base, '1.00000000');
    assert.equal(snapshot.last_record?.after_state.capital_base, expectedTotal);
    assert.deepEqual(book.applyLedgerEntry(SANDBOX, entry, CTX), snapshot);
    assert.equal(book.history().length, 2);
    for (const bucket of ['day', 'swing']) {
      const decision = checkBudgetAvailability(snapshot, { bucket, amount: '0.1' });
      assert.equal(decision.allowed, false);
      assert.equal(decision.reason_code, 'risk_insufficient_balance');
      assert.equal(decision.bucket_remaining, '0.00000000');
      assert.match(decision.detail, /资金基数.*耗尽/);
    }
  });
}

test('P1 分批入金：负 T 时入金留痕，补足后两桶恢复准入', () => {
  const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1' });
  book.applyRealizedPnl(SANDBOX, { ...CTX, amount: '-2' });
  const partial = book.applyDeposit(SANDBOX, { ...CTX, amount: '0.5' });
  assert.equal(partial.capital_base.total.toString(), '-0.50000000');
  assert.equal(partial.recompute_reason, 'deposit');
  assert.equal(partial.last_record?.before_state.capital_base, '-1.00000000');
  assert.equal(partial.last_record?.after_state.capital_base, '-0.50000000');
  assert.equal(book.history().length, 2);
  for (const bucket of ['day', 'swing']) {
    const decision = checkBudgetAvailability(partial, { bucket, amount: '0.01' });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason_code, 'risk_insufficient_balance');
  }

  const funded = book.applyDeposit(SANDBOX, { ...CTX, amount: '0.6' });
  assert.equal(funded.capital_base.total.toString(), '0.10000000');
  assert.equal(funded.available_balance.toString(), '0.10000000');
  assert.equal(book.history().length, 3);
  for (const bucket of ['day', 'swing']) {
    assert.equal(checkBudgetAvailability(funded, { bucket, amount: '0.01' }).allowed, true);
  }
});

test('P1 分批入金：负 T 时提高本金与单独调整底牌均可留痕', () => {
  const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1' });
  book.applyRealizedPnl(SANDBOX, { ...CTX, amount: '-2' });
  const adjusted = book.configure(SANDBOX, { ...CTX, reserve_ratio: '0.2' });
  assert.equal(adjusted.capital_base.total.toString(), '-1.00000000');
  assert.equal(adjusted.allocation.reserve_ratio.toString(), '0.20000000');
  assert.equal(adjusted.last_record?.recompute_reason, 'reserve_ratio_changed');
  assert.equal(adjusted.last_record?.audit_action, 'config.change');

  const increased = book.configure(SANDBOX, { ...CTX, initial_capital: '1.5' });
  assert.equal(increased.capital_base.initial_capital.toString(), '1.50000000');
  assert.equal(increased.capital_base.total.toString(), '-0.50000000');
  assert.equal(increased.last_record?.recompute_reason, 'initial_capital_changed');
  assert.equal(increased.last_record?.after_state.capital_base, '-0.50000000');
  assert.equal(book.history().length, 3);
});

test('P1 分批入金：负 T 时拒绝出金和负金额入金，快照及留痕不变', () => {
  const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1' });
  const snapshot = book.applyRealizedPnl(SANDBOX, { ...CTX, amount: '-2' });
  const history = book.history();
  assert.throws(() => book.applyWithdrawal(SANDBOX, { ...CTX, amount: '0.1' }), {
    code: 'trade_invalid_argument',
  });
  assert.throws(() => book.applyDeposit(SANDBOX, { ...CTX, amount: '-0.1' }), {
    code: 'trade_invalid_argument',
  });
  assert.deepEqual(book.snapshot(SANDBOX), snapshot);
  assert.deepEqual(book.history(), history);
});

test('P1 分批入金：下调本金会使 T 转负时整次配置变更被拒绝', () => {
  const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1' });
  const snapshot = book.applyRealizedPnl(SANDBOX, { ...CTX, amount: '-0.9' });
  const history = book.history();
  assert.throws(() => book.configure(SANDBOX, { ...CTX, initial_capital: '0.8', reserve_ratio: '0.2' }), {
    code: 'trade_invalid_argument',
  });
  assert.deepEqual(book.snapshot(SANDBOX), snapshot);
  assert.deepEqual(book.history(), history);
});

test('P1：可用余额为零时两桶均返回余额不足，即使 T 为正', () => {
  const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1', available_balance_source: 'external' });
  const snapshot = book.setAvailableBalance(SANDBOX, { ...CTX, amount: '0' });
  for (const bucket of ['day', 'swing']) {
    const decision = checkBudgetAvailability(snapshot, { bucket, amount: '0.4' });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason_code, 'risk_insufficient_balance');
    assert.match(decision.detail, /可用余额.*耗尽/);
  }
});

// ---------------------------------------------------------------------------
// risk_state 行装配（契约 §8）
// ---------------------------------------------------------------------------

test('risk_state 行只填本票负责的字段，风险字段由调用方提供', () => {
  const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1000', reserve_ratio: '0.329' });
  book.applyRealizedPnl(SANDBOX, { ...CTX, amount: '25.5' });
  book.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '120.5',
  });

  const row = toRiskStateRow(SANDBOX, book.snapshot(SANDBOX), {
    day_anchor: '0',
    week_anchor: '0',
    high_water: '0',
    halt_flags: '0',
    updated_at: '2026-12-08T00:00:00Z',
  });

  assert.equal(row.mode, 'sandbox');
  assert.equal(row.account_id, 'acct_alpha');
  assert.equal(row.base_equity, '1000.00000000');
  assert.equal(row.ratio, '0.32900000');
  assert.equal(row.total_equity, '1025.50000000');
  assert.equal(row.realized_pnl, '25.50000000');
  assert.equal(row.net_deposit, '0.00000000');
  assert.equal(row.day_reserved, '120.50000000');
  assert.equal(row.swing_reserved, '0.00000000');
  // 风险字段原样带过来：本模块不发明锚点 / 高水位 / 停机标志。
  assert.equal(row.day_anchor, '0');
  assert.equal(row.updated_at, '2026-12-08T00:00:00Z');
  assert.throws(() => toRiskStateRow(SANDBOX_BETA, book.snapshot(SANDBOX), row), {
    code: 'trade_scope_violation',
  });
});
