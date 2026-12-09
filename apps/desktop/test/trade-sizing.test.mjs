/**
 * #37 / REQ-T2-07：止损距离硬上限与订单数量反算。
 *
 * 对应 Issue #37 四条验收条件：
 * 1. 用 IOC 最不利计划价与按 tick 向不利方向取整的止损检验距离；
 *    P_plan=100、S=98.99 的 1.01% 场景直接拒绝，不能靠缩量通过。
 * 2. 按价差、双边吃单费、止损滑点缓冲及永续资金费缓冲反算数量，
 *    同时受单笔/总风险、子预算、用户额度和可用余额限制，向下取交易单位。
 * 3. 现货与合约面值换算、取整边界和最小量；费率/合约规格不可核实时不发单。
 * 4. 资金费次数/费率及 0.1%×S 滑点缓冲口径可复算，杠杆不扩大风险预算。
 *
 * 另含 PM 追加口径：
 * - P_plan=100 / S=98.99 必须是**输入拒绝**，返回值没有 quantity 字段；
 * - 距离校验先于任何预算/取整计算。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { Decimal, planEntry } from '../dist/trade/index.js';

function spotRequest(overrides = {}) {
  return {
    side: 'long',
    product: 'spot',
    plan_price: '100',
    stop_price: '99',
    tick_size: '0.01',
    lot_size: '0.001',
    min_qty: '0.001',
    taker_fee_rate: '0.001',
    equity: '10000',
    total_risk_remaining: '150',
    sub_budget_remaining: '10000',
    available_balance: '1000000',
    leverage: 1,
    ...overrides,
  };
}

function perpRequest(overrides = {}) {
  return {
    side: 'long',
    product: 'perp',
    plan_price: '100',
    stop_price: '99',
    tick_size: '0.01',
    lot_size: '1',
    min_qty: '1',
    contract_value: '0.1',
    taker_fee_rate: '0.001',
    funding: {
      rate_latest_settled: '0.0001',
      rate_estimated: '0.0001',
      interval_hours: 8,
    },
    equity: '100',
    total_risk_remaining: '1.5',
    sub_budget_remaining: '1000',
    available_balance: '1000',
    leverage: 3,
    max_holding_hours: 8,
    ...overrides,
  };
}

function assertFailure(result, reasonCode) {
  assert.equal(result.ok, false);
  assert.equal(result.reason_code, reasonCode);
  assert.equal('quantity' in result, false, '拒绝结果不得带 quantity 字段');
  for (const value of Object.values(result.detail)) {
    assert.equal(typeof value, 'number', 'detail 只允许计数/长度');
  }
}

function assertSuccess(result) {
  assert.equal(result.ok, true);
  assert.equal(typeof result.quantity, 'string');
  assert.notEqual(result.quantity, '0.00000000');
}

function decimal(text) {
  return Decimal.parse(text);
}

// ---------------------------------------------------------------------------
// AC1：止损距离硬上限
// ---------------------------------------------------------------------------

test('止损距离阈值只有 rounding.ts 单一来源', () => {
  const sizingSource = readFileSync(new URL('../src/trade/sizing.ts', import.meta.url), 'utf8');
  const roundingSource = readFileSync(new URL('../src/trade/rounding.ts', import.meta.url), 'utf8');

  assert.match(sizingSource, /withinStopDistance\(planPrice, rawStopPrice, STOP_DISTANCE_LIMIT\)/);
  assert.match(sizingSource, /withinStopDistance\(planPrice, stopPrice, STOP_DISTANCE_LIMIT\)/);
  assert.doesNotMatch(sizingSource, /planPrice\.multiply\(Decimal\.parse\('0\.01'\)\)/);
  assert.match(roundingSource, /export const STOP_DISTANCE_LIMIT = '0\.01';/);
});

test('AC1 止损距离硬上限：P=100/S=98.99 的 1.01% 直接拒绝，且不缩量放行', () => {
  const request = spotRequest({ stop_price: '98.99' });
  const result = planEntry(request);

  assertFailure(result, 'risk_stop_too_wide');
  assert.equal('quantity' in result, false);
  // 其余条件全部宽松：E=10000、子预算 10000、可用余额 1000000、min_qty=0.001。
  assert.equal(decimal('1000000').compare(decimal('0.001')), 1);
});

test('AC1 止损距离边界：恰好 1.00% 接受，且数量大于最小量', () => {
  const result = planEntry(spotRequest({ stop_price: '99' }));

  assertSuccess(result);
  assert.equal(result.stop_distance_ratio, '0.01000000');
  assert.ok(decimal(result.quantity).compare(decimal('0.001')) > 0);
});

test('AC1 拒绝的唯一变量是距离：同一请求把 S 从 98.99 改为 99 即通过', () => {
  const request = spotRequest({ stop_price: '98.99' });
  const rejected = planEntry(request);
  request.stop_price = '99';
  const accepted = planEntry(request);

  assertFailure(rejected, 'risk_stop_too_wide');
  assertSuccess(accepted);
  assert.equal(accepted.quantity, '38.52000000');
});

test('AC1 距离校验先于预算与取整：距离超限 + 低于最小量仍报距离原因', () => {
  const result = planEntry(
    spotRequest({
      stop_price: '98.99',
      lot_size: '1000',
      min_qty: '1000',
    }),
  );

  assertFailure(result, 'risk_stop_too_wide');
});

test('AC1 距离校验先于预算：距离超限 + 子预算/可用余额为 0 仍报距离原因', () => {
  const result = planEntry(
    spotRequest({
      stop_price: '98.99',
      sub_budget_remaining: '0',
      available_balance: '0',
    }),
  );

  assertFailure(result, 'risk_stop_too_wide');
});

test('AC1 距离校验先于 tick 取整/合约完整性：距离超限 + 缺 tick 仍报距离原因', () => {
  const request = spotRequest({ stop_price: '98.99' });
  delete request.tick_size;

  assertFailure(planEntry(request), 'risk_stop_too_wide');
});

test('AC1 止损方向错误：多头止损不低于计划价，直接拒绝', () => {
  const result = planEntry(spotRequest({ stop_price: '101' }));

  assertFailure(result, 'risk_stop_direction_invalid');
});

// ---------------------------------------------------------------------------
// AC2：每单位亏损与六个预算上限
// ---------------------------------------------------------------------------

test('AC2 每单位计划亏损 = 价差 + 双边吃单费 + 0.1%×S 滑点', () => {
  const result = planEntry(spotRequest());

  assertSuccess(result);
  assert.equal(result.price_distance, '1.00000000');
  assert.equal(result.entry_fee, '3.85200000'); // 38.52 × 100 × 0.001
  assert.equal(result.exit_fee, '3.81348000'); // 38.52 × 99 × 0.001
  assert.equal(result.stop_slippage, '3.81348000'); // 38.52 × 99 × 0.001
  assert.equal(result.funding_buffer, '0.00000000');
  assert.equal(result.per_unit_loss, '1.29800000');
  assert.equal(result.price_loss, '38.52000000');
  assert.equal(result.planned_risk, '49.99896000');
});

test('AC2 binding_constraint：单笔风险预算生效', () => {
  const result = planEntry(spotRequest());

  assertSuccess(result);
  assert.equal(result.quantity, '38.52000000');
  assert.equal(result.budget_breakdown.binding_constraint, 'single_trade_risk');
  assert.equal(result.budget_breakdown.single_trade_risk_limit, '50.00000000');
  assert.equal(
    result.budget_breakdown.max_quantity_by_single_trade_risk,
    '38.52080123',
  );
  assert.equal(
    result.budget_breakdown.max_quantity_by_total_risk,
    '115.56240369',
  );
  assert.equal(result.budget_breakdown.max_quantity_by_sub_budget, '100.00000000');
});

test('AC2 binding_constraint：总风险余量生效', () => {
  const result = planEntry(spotRequest({ total_risk_remaining: '1' }));

  assertSuccess(result);
  assert.equal(result.quantity, '0.77000000');
  assert.equal(result.planned_risk, '0.99946000');
  assert.equal(result.budget_breakdown.binding_constraint, 'total_risk');
  assert.equal(
    result.budget_breakdown.max_quantity_by_total_risk,
    '0.77041602',
  );
  assert.ok(
    decimal(result.planned_risk).compare(decimal(result.budget_breakdown.total_risk_remaining_effective)) <= 0,
  );
});

test('AC2 binding_constraint：子预算余量生效', () => {
  const result = planEntry(spotRequest({ sub_budget_remaining: '1' }));

  assertSuccess(result);
  assert.equal(result.quantity, '0.01000000');
  assert.equal(result.notional, '1.00000000');
  assert.equal(result.budget_breakdown.binding_constraint, 'sub_budget');
  assert.equal(result.budget_breakdown.max_quantity_by_sub_budget, '0.01000000');
});

test('AC2 binding_constraint：用户名义额上限生效', () => {
  const result = planEntry(
    spotRequest({ user_limits: { max_notional: '1' } }),
  );

  assertSuccess(result);
  assert.equal(result.quantity, '0.01000000');
  assert.equal(result.notional, '1.00000000');
  assert.equal(
    result.budget_breakdown.binding_constraint,
    'user_max_notional',
  );
  assert.equal(
    result.budget_breakdown.max_quantity_by_user_max_notional,
    '0.01000000',
  );
});

test('AC2 binding_constraint：用户数量上限生效', () => {
  const result = planEntry(
    spotRequest({ user_limits: { max_quantity: '0.01' } }),
  );

  assertSuccess(result);
  assert.equal(result.quantity, '0.01000000');
  assert.equal(
    result.budget_breakdown.binding_constraint,
    'user_max_quantity',
  );
  assert.equal(
    result.budget_breakdown.max_quantity_by_user_max_quantity,
    '0.01000000',
  );
});

test('AC2 binding_constraint：可用余额生效', () => {
  const result = planEntry(spotRequest({ available_balance: '1' }));

  assertSuccess(result);
  assert.equal(result.quantity, '0.00900000');
  assert.equal(result.planned_risk, '0.01168200');
  assert.equal(
    result.budget_breakdown.binding_constraint,
    'available_balance',
  );
  assert.equal(
    result.budget_breakdown.max_quantity_by_available_balance,
    '0.00998013',
  );
});

test('AC2 现货子预算按全额名义额、可用余额再加双边费用', () => {
  const result = planEntry(spotRequest());

  assertSuccess(result);
  assert.equal(result.budget_breakdown.notional_per_unit, '100.00000000');
  assert.equal(
    result.budget_breakdown.sub_budget_occupancy_per_unit,
    '100.00000000',
  );
  assert.equal(
    result.budget_breakdown.available_balance_requirement_per_unit,
    '100.19900000',
  );
  assert.equal(result.budget_breakdown.margin_per_unit, null);
});

// ---------------------------------------------------------------------------
// AC3：现货/永续换算、lot 边界、最小量与 instrument_incomplete
// ---------------------------------------------------------------------------

test('AC3 现货换算：quantity 与 base_quantity 相同，contracts 为空', () => {
  const result = planEntry(spotRequest());

  assertSuccess(result);
  assert.equal(result.quantity_unit, 'base');
  assert.equal(result.quantity, '38.52000000');
  assert.equal(result.base_quantity, '38.52000000');
  assert.equal(result.contracts, null);
  assert.equal(result.notional, '3852.00000000');
  assert.equal(result.margin_required, null);
});

test('AC3 永续换算：quantity 为张数，base_quantity = 张数 × contract_value', () => {
  const result = planEntry(perpRequest());

  assertSuccess(result);
  assert.equal(result.quantity_unit, 'contract');
  assert.equal(result.quantity, '3.00000000');
  assert.equal(result.contracts, '3.00000000');
  assert.equal(result.base_quantity, '0.30000000');
  assert.equal(result.notional, '30.00000000');
  assert.equal(result.margin_required, '10.00000000');
});

test('AC3 永续风险量不随杠杆放大：预算按 1x 保证金 + 费用', () => {
  const result = planEntry(perpRequest());

  assertSuccess(result);
  assert.equal(result.budget_breakdown.notional_per_unit, '10.00000000');
  assert.equal(result.budget_breakdown.margin_per_unit, '3.33333334');
  assert.equal(result.budget_breakdown.budget_margin_per_unit, '10.00000000');
  assert.equal(
    result.budget_breakdown.sub_budget_occupancy_per_unit,
    '10.02190000',
  );
  assert.equal(
    result.budget_breakdown.available_balance_requirement_per_unit,
    '10.02190000',
  );
});

test('AC3 lot 边界：数量向下取交易单位', () => {
  const result = planEntry(perpRequest({ lot_size: '2' }));

  assertSuccess(result);
  assert.equal(result.quantity, '2.00000000');
  assert.equal(result.base_quantity, '0.20000000');
  assert.equal(result.planned_risk, '0.26360000');
  assert.equal(result.notional, '20.00000000');
});

test('AC3 取整后为 0：不交易且没有 quantity 字段', () => {
  const result = planEntry(perpRequest({ lot_size: '4' }));

  assertFailure(result, 'risk_below_min_qty');
});

test('AC3 小于最小量：不交易且没有 quantity 字段', () => {
  const result = planEntry(perpRequest({ min_qty: '4' }));

  assertFailure(result, 'risk_below_min_qty');
});

test('AC3 缺 contract_value：instrument_incomplete', () => {
  const request = perpRequest();
  delete request.contract_value;
  assertFailure(planEntry(request), 'instrument_incomplete');
});

test('AC3 缺资金费对象 / 结算间隔：instrument_incomplete', () => {
  const missingFunding = perpRequest();
  delete missingFunding.funding;
  assertFailure(planEntry(missingFunding), 'instrument_incomplete');

  const missingInterval = perpRequest({
    funding: {
      rate_latest_settled: '0.0001',
      rate_estimated: '0.0001',
    },
  });
  assertFailure(planEntry(missingInterval), 'instrument_incomplete');
});

test('AC3 缺 max_holding_hours：永续无法确定资金费次数，instrument_incomplete', () => {
  const request = perpRequest();
  delete request.max_holding_hours;
  assertFailure(planEntry(request), 'instrument_incomplete');
});

test('AC3 缺费率 / tick / lot / min_qty：instrument_incomplete', () => {
  for (const field of ['taker_fee_rate', 'tick_size', 'lot_size', 'min_qty']) {
    const request = spotRequest();
    delete request[field];
    assertFailure(planEntry(request), 'instrument_incomplete');
  }
});

test('AC3 负费率不可核实：instrument_incomplete', () => {
  assertFailure(
    planEntry(spotRequest({ taker_fee_rate: '-0.001' })),
    'instrument_incomplete',
  );
});

test('AC3 调用方参数形态错误：trade_invalid_argument', () => {
  // 拼写与本子系统 errors.ts / rounding.ts 已有的 trade_invalid_argument 一致：
  // 「调用方参数形态错误」在 src/trade/** 下只有一个领域码拼写。
  assertFailure(planEntry(spotRequest({ side: 'both' })), 'trade_invalid_argument');
  assertFailure(
    planEntry(spotRequest({ plan_price: 'not-a-number' })),
    'trade_invalid_argument',
  );
  assertFailure(
    planEntry(spotRequest({ equity: '-1' })),
    'trade_invalid_argument',
  );
  assertFailure(
    planEntry(spotRequest({ user_limits: 'none' })),
    'trade_invalid_argument',
  );
});

// ---------------------------------------------------------------------------
// AC4：资金费、滑点、可复算性与杠杆
// ---------------------------------------------------------------------------

test('AC4 资金费按持有期内可能的结算次数放大：8h 2 次，24h 4 次', () => {
  const eightHours = planEntry(perpRequest({ max_holding_hours: 8 }));
  const twentyFourHours = planEntry(perpRequest({ max_holding_hours: 24 }));

  assertSuccess(eightHours);
  assertSuccess(twentyFourHours);
  assert.equal(eightHours.funding_settlements, 2);
  assert.equal(twentyFourHours.funding_settlements, 4);
  assert.equal(eightHours.funding_buffer, '0.00600000');
  assert.equal(twentyFourHours.funding_buffer, '0.01200000');
  assert.equal(eightHours.per_unit_loss, '0.13180000');
  assert.equal(twentyFourHours.per_unit_loss, '0.13380000');
  assert.equal(eightHours.planned_risk, '0.39540000');
  assert.equal(twentyFourHours.planned_risk, '0.40140000');
});

test('AC4 资金费单次按 max(0.01%, |最近已结算|, |当前预计|) 预留', () => {
  const floor = planEntry(
    perpRequest({
      funding: {
        rate_latest_settled: '0',
        rate_estimated: '0.00001',
        interval_hours: 8,
      },
    }),
  );
  assertSuccess(floor);
  assert.equal(floor.funding_rate_used, '0.00010000');
  assert.equal(floor.funding_buffer, '0.00600000');

  const negative = planEntry(
    perpRequest({
      funding: {
        rate_latest_settled: '-0.0003',
        rate_estimated: '0.0001',
        interval_hours: 8,
      },
    }),
  );
  assertSuccess(negative);
  assert.equal(negative.funding_rate_used, '0.00030000');
  assert.equal(negative.funding_buffer, '0.01800000');
});

test('AC4 0.1%×S 滑点缓冲按 S 计，不按 P_plan 计', () => {
  const result = planEntry(spotRequest());

  assertSuccess(result);
  // S=99：0.001 × 99 = 0.099/单位；若按 P_plan=100 会是 0.1/单位。
  assert.equal(result.stop_slippage, '3.81348000');
  assert.equal(result.per_unit_loss, '1.29800000');
});

test('AC4 杠杆 1/2/3：planned_risk 相同，只改变 margin_required', () => {
  const base = perpRequest({
    equity: '10000',
    total_risk_remaining: '150',
    sub_budget_remaining: '30',
    available_balance: '30',
  });
  const one = planEntry({ ...base, leverage: 1 });
  const two = planEntry({ ...base, leverage: 2 });
  const three = planEntry({ ...base, leverage: 3 });

  assertSuccess(one);
  assertSuccess(two);
  assertSuccess(three);
  for (const result of [two, three]) {
    assert.equal(result.quantity, one.quantity);
    assert.equal(result.planned_risk, one.planned_risk);
    assert.equal(result.notional, one.notional);
    assert.equal(result.per_unit_loss, one.per_unit_loss);
  }
  assert.equal(one.quantity, '2.00000000');
  assert.equal(one.planned_risk, '0.26360000');
  assert.equal(one.budget_breakdown.binding_constraint, 'sub_budget');
  assert.equal(one.margin_required, '20.00000000');
  assert.equal(two.margin_required, '10.00000000');
  assert.equal(three.margin_required, '6.66666667');
});

test('AC4 超过 3x：拒绝', () => {
  assertFailure(
    planEntry(perpRequest({ leverage: 4 })),
    'risk_leverage_unsupported',
  );
});

test('AC4 现货不能加杠杆：leverage 2 拒绝', () => {
  assertFailure(
    planEntry(spotRequest({ leverage: 2 })),
    'risk_leverage_unsupported',
  );
});

test('AC4 现货不能做空：short_not_supported', () => {
  assertFailure(
    planEntry(spotRequest({ side: 'short', stop_price: '101' })),
    'short_not_supported',
  );
});

test('AC4 永续做空路径：止损在计划价上方时正常反算', () => {
  const result = planEntry(perpRequest({ side: 'short', stop_price: '101' }));

  assertSuccess(result);
  assert.equal(result.side, 'short');
  assert.equal(result.stop_price, '101.00000000');
  assert.equal(result.stop_distance_ratio, '0.01000000');
  assert.equal(result.quantity, '3.00000000');
  // 空头退出价 S=101，退出费/滑点按 101 计；多头 S=99 时这两项按 99 计。
  assert.equal(result.planned_risk, '0.39660000');
});

test('AC4 单笔风险默认 0.5%×E，硬上限 1%×E', () => {
  const defaultRate = planEntry(spotRequest());
  assertSuccess(defaultRate);
  assert.equal(defaultRate.budget_breakdown.single_trade_risk_rate, '0.00500000');
  assert.equal(defaultRate.budget_breakdown.single_trade_risk_limit, '50.00000000');

  const maxRate = planEntry(spotRequest({ single_trade_risk_rate: '0.01' }));
  assertSuccess(maxRate);
  assert.equal(maxRate.budget_breakdown.single_trade_risk_limit, '100.00000000');
  assert.ok(decimal(maxRate.quantity).compare(decimal(defaultRate.quantity)) > 0);

  assertFailure(
    planEntry(spotRequest({ single_trade_risk_rate: '0.02' })),
    'risk_trade_limit',
  );
});

test('AC4 total_risk_remaining 按 1.5%×E 封顶，避免调用方超额', () => {
  const result = planEntry(spotRequest({ total_risk_remaining: '1000' }));

  assertSuccess(result);
  assert.equal(result.budget_breakdown.total_risk_limit, '150.00000000');
  assert.equal(
    result.budget_breakdown.total_risk_remaining_effective,
    '150.00000000',
  );
  assert.equal(result.budget_breakdown.binding_constraint, 'single_trade_risk');
});

test('AC4 零预算/零额度按对应原因拒绝', () => {
  assertFailure(
    planEntry(spotRequest({ equity: '0' })),
    'risk_trade_limit',
  );
  assertFailure(
    planEntry(spotRequest({ total_risk_remaining: '0' })),
    'risk_total_limit',
  );
  assertFailure(
    planEntry(spotRequest({ sub_budget_remaining: '0' })),
    'risk_budget_exhausted',
  );
  assertFailure(
    planEntry(spotRequest({ user_limits: { max_notional: '0' } })),
    'risk_user_limit',
  );
  assertFailure(
    planEntry(spotRequest({ user_limits: { max_quantity: '0' } })),
    'risk_user_limit',
  );
  assertFailure(
    planEntry(spotRequest({ available_balance: '0' })),
    'risk_insufficient_balance',
  );
});

test('AC4 同一输入两次调用逐字节一致', () => {
  const spot = spotRequest();
  const perp = perpRequest();

  assert.equal(JSON.stringify(planEntry(spot)), JSON.stringify(planEntry(spot)));
  assert.equal(JSON.stringify(planEntry(perp)), JSON.stringify(planEntry(perp)));
  assert.equal(
    JSON.stringify(planEntry(spotRequest({ stop_price: '98.99' }))),
    JSON.stringify(planEntry(spotRequest({ stop_price: '98.99' }))),
  );
});

test('AC4 拒绝明细不携带价格/数量原文', () => {
  const cases = [
    planEntry(spotRequest({ stop_price: '98.99' })),
    planEntry(spotRequest({ stop_price: '101' })),
    planEntry(spotRequest({ lot_size: '1000', min_qty: '1000' })),
    planEntry(spotRequest({ equity: '0' })),
    planEntry(spotRequest({ available_balance: '0' })),
  ];

  for (const result of cases) {
    assert.equal(result.ok, false);
    for (const [key, value] of Object.entries(result.detail)) {
      assert.equal(typeof value, 'number', `${key} 必须是计数/长度`);
    }
  }
});
