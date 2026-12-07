/**
 * 定点十进制与取整口径（契约 §2）。
 *
 * 断言重点：
 * - 价格 / 数量 / 金额 / 费率**不用浮点**：十进制字符串解析、运算、对外输出全是定点；
 * - 数量向下取交易单位；价格按 tick 按方向取整；
 * - 止损距离用**取整后**的止损校验，超限直接弃单。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DECIMAL_SCALE,
  Decimal,
  buildBuyLimitPrice,
  buildSellLimitPrice,
  floorToLot,
  roundStopPrice,
  roundStressTarget,
  roundToTick,
  stopDistanceRatio,
  withinStopDistance,
} from '../dist/trade/index.js';

function parse(value) {
  return Decimal.parse(value);
}

test('定点十进制：解析与对外字符串固定 8 位小数', () => {
  assert.equal(DECIMAL_SCALE, 8);
  assert.equal(parse('1').toString(), '1.00000000');
  assert.equal(parse('0.5').toString(), '0.50000000');
  assert.equal(parse('-12.34567890').toString(), '-12.34567890');
  assert.equal(parse('  7 ').toString(), '7.00000000');
  assert.equal(parse('0.00000001').toPlainString(), '0.00000001');
  assert.equal(parse('100').toPlainString(), '100');
});

test('定点十进制：非法字面量一律拒绝', () => {
  const invalid = ['', 'abc', '1e-3', 'NaN', 'Infinity', '1.', '.5', '1,5', '0.000000001', '--1'];
  for (const text of invalid) {
    assert.throws(() => Decimal.parse(text), (error) => error.code === 'trade_invalid_decimal', text);
  }
});

test('定点十进制：加减乘除与比较全部精确', () => {
  const a = parse('0.1');
  const b = parse('0.2');
  assert.equal(a.add(b).toString(), '0.30000000');
  assert.equal(a.add(b).equals(parse('0.3')), true);
  assert.equal(b.subtract(a).toString(), '0.10000000');
  assert.equal(parse('0.1').multiply(parse('0.2')).toString(), '0.02000000');
  assert.equal(parse('1').divide(parse('3')).toString(), '0.33333333');
  assert.equal(parse('2').divide(parse('3')).toString(), '0.66666667');
  assert.equal(parse('0.1').compare(parse('0.2')), -1);
  assert.equal(parse('0.2').compare(parse('0.2')), 0);
  assert.equal(parse('0.3').compare(parse('0.2')), 1);
});

test('定点十进制：乘法不丢中间精度（16 位标度），对外再舍入到 8 位', () => {
  const product = parse('1.23456789').multiply(parse('9.87654321'));
  assert.equal(product.scale, 16);
  assert.equal(product.toString(), '12.19326311');
});

test('定点十进制：除法舍入模式可显式指定', () => {
  const half = parse('0.5');
  const one = parse('1');
  assert.equal(one.divide(parse('2'), 'trunc').toString(), '0.50000000');
  assert.equal(parse('1').divide(parse('3'), 'floor').toString(), '0.33333333');
  // 默认 half_up：恰好一半时远离零；-1/3 的小数第 8 位后是 333…，不进位。
  assert.equal(parse('-1').divide(parse('3')).toString(), '-0.33333333');
  assert.equal(parse('2').divide(parse('3'), 'half_even').toString(), '0.66666667');
  assert.equal(half.divide(one).toString(), '0.50000000');
});

test('取整口径：数量向下取交易单位', () => {
  const lot = parse('0.001');
  assert.equal(floorToLot(parse('1.0005'), lot).toString(), '1.00000000');
  assert.equal(floorToLot(parse('0.0019'), lot).toString(), '0.00100000');
  assert.throws(() => floorToLot(parse('0.0005'), lot), (error) => error.code === 'trade_below_min_qty');
});

test('取整口径：价格按 tick 按方向取整', () => {
  const tick = parse('0.01');
  assert.equal(roundToTick(parse('99.599'), tick, 'up').toString(), '99.60000000');
  assert.equal(roundToTick(parse('99.599'), tick, 'down').toString(), '99.59000000');
  assert.equal(roundToTick(parse('99.60'), tick, 'up').toString(), '99.60000000');
  assert.equal(roundToTick(parse('99.60'), tick, 'down').toString(), '99.60000000');
  assert.equal(roundToTick(parse('99.605'), tick, 'nearest').toString(), '99.61000000');
});

test('取整口径：买入限价向下取 tick、卖开限价向上取 tick', () => {
  const tick = parse('0.01');
  const close = parse('100');
  // 100 × 1.001 = 100.1 → 向下取 tick = 100.10
  assert.equal(buildBuyLimitPrice(close, tick).toString(), '100.10000000');
  // 100 × 0.999 = 99.9 → 向上取 tick = 99.90
  assert.equal(buildSellLimitPrice(close, tick).toString(), '99.90000000');
});

test('取整口径：止损向风险更不利方向取整，压力目标向上取 tick', () => {
  const tick = parse('0.01');
  const stop = parse('99.555');
  assert.equal(roundStopPrice(stop, tick, 'long').toString(), '99.55000000');
  assert.equal(roundStopPrice(stop, tick, 'short').toString(), '99.56000000');
  assert.equal(roundStressTarget(parse('99.551'), tick).toString(), '99.56000000');
});

test('取整口径：止损距离用取整后的止损校验，超限即弃单', () => {
  const planPrice = parse('100');
  const stop = parse('99');
  assert.equal(stopDistanceRatio(planPrice, stop).toString(), '0.01000000');
  assert.equal(withinStopDistance(planPrice, stop), true);
  // 止损再宽一点（1.2%）即超限：不缩量、不缩窄止损，直接弃单。
  assert.equal(withinStopDistance(planPrice, parse('98.8')), false);
});
