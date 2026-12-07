/**
 * #28 / REQ-T2-10：199 根预热窗口与 EMA/ATR/ADX 指标。
 *
 * 覆盖：
 * - 固定样本逐根对照（预期值由 `output/issue-28/tools/expected_values.py` 用
 *   Python `decimal` 独立实现生成，与本仓库的 TypeScript 实现不共享代码）；
 * - 手算表：EMA20/EMA50 初始化与递推、TR/ATR14、+DM/-DM/DI/DX/ADX14；
 * - 边界：不足 200 根、目标为第一根、缺口、周期不对齐、收盘时间不匹配、
 *   未确认收盘、目标缺失、零分母、重复回放、截断未来数据不变。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  ADX_PERIOD,
  ATR_PERIOD,
  EMA20_PERIOD,
  EMA50_PERIOD,
  IndicatorInputError,
  WARMUP_BARS,
  adxSeries,
  atrSeries,
  computeAtTarget,
  computeSeries,
  directionalMovement,
  emaSeries,
  trueRange,
  wilderSmooth,
} from '../dist/trade/indicators/index.js';

/** 相对容差（契约要求 ≤ 1e-9）。 */
const REL_TOL = 1e-9;
/** 绝对容差下限：只用于「期望值接近 0」时避免除零放大。 */
const ABS_FLOOR = 1e-6;

function fixture(name) {
  const url = new URL(`../../../output/issue-28/fixtures/${name}`, import.meta.url);
  return JSON.parse(fs.readFileSync(url, 'utf8'));
}

function assertClose(actual, expected, label) {
  if (expected === null || expected === undefined) {
    assert.equal(actual, null, `${label}: 期望 null，实际 ${actual}`);
    return;
  }
  assert.equal(typeof actual, 'number', `${label}: 期望数字，实际 ${actual}`);
  const difference = Math.abs(actual - expected);
  const tolerance = REL_TOL * Math.max(Math.abs(expected), ABS_FLOOR);
  assert.ok(
    difference <= tolerance,
    `${label}: 实际 ${actual}，期望 ${expected}，偏差 ${difference} 超过容差 ${tolerance}`,
  );
}

function isoAt(epochMs) {
  return new Date(epochMs).toISOString().replace('.000Z', 'Z');
}

const HOUR_MS = 60 * 60 * 1000;
const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

/**
 * 合成 K 线（测试内自造，不依赖任何外部数据）。
 * `flat: true` 时四价相同（TR 恒为 0，用于零分母路径）。
 */
function makeCandles(count, options = {}) {
  const { startMs = BASE_MS, stepMs = HOUR_MS, price = 100, flat = false, state = 'closed' } = options;
  const candles = [];
  for (let index = 0; index < count; index += 1) {
    const openMs = startMs + index * stepMs;
    const closePrice = flat ? price : price + index * 0.5;
    const open = closePrice.toFixed(1);
    const close = closePrice.toFixed(1);
    const high = (flat ? price : closePrice + 1).toFixed(1);
    const low = (flat ? price : closePrice - 1).toFixed(1);
    candles.push({
      open_time: isoAt(openMs),
      close_time: isoAt(openMs + stepMs),
      open,
      high,
      low,
      close,
      state,
    });
  }
  return candles;
}

function request(candles, targetOpenTime, bar = '1h') {
  return { inst_id: 'BTC-USDT-SWAP', bar, candles, target_open_time: targetOpenTime };
}

const seeded = fixture('series-1h-seed.json');
const flat = fixture('flat-1h.json');

test('固定样本：EMA20/EMA50/ATR14/ADX14 逐根与独立实现一致（相对容差 ≤ 1e-9）', () => {
  const outcome = computeSeries(request(seeded.candles, seeded.target_open_time));
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.series.length, WARMUP_BARS);
  assert.equal(outcome.window.bars, WARMUP_BARS);
  assert.equal(outcome.window.fromOpenTime, seeded.window_open_time);
  assert.equal(outcome.window.toOpenTime, seeded.target_open_time);

  assert.equal(outcome.series.length, seeded.expected.length);
  for (const expected of seeded.expected) {
    const point = outcome.series[expected.index];
    assert.ok(point, `缺少下标 ${expected.index} 的指标点`);
    assert.equal(point.index, expected.index);
    assert.equal(point.openTime, expected.open_time);
    assert.equal(point.closeTime, expected.close_time);
    assertClose(point.close, Number(expected.close), `close[${expected.index}]`);
    assertClose(point.ema20, expected.ema20 === null ? null : Number(expected.ema20), `ema20[${expected.index}]`);
    assertClose(point.ema50, expected.ema50 === null ? null : Number(expected.ema50), `ema50[${expected.index}]`);
    assertClose(point.tr, Number(expected.tr), `tr[${expected.index}]`);
    assertClose(point.atr14, expected.atr14 === null ? null : Number(expected.atr14), `atr14[${expected.index}]`);
    assertClose(point.plusDm, Number(expected.plus_dm), `plus_dm[${expected.index}]`);
    assertClose(point.minusDm, Number(expected.minus_dm), `minus_dm[${expected.index}]`);
    assertClose(
      point.smoothedTr,
      expected.smoothed_tr === null ? null : Number(expected.smoothed_tr),
      `smoothed_tr[${expected.index}]`,
    );
    assertClose(
      point.smoothedPlusDm,
      expected.smoothed_plus_dm === null ? null : Number(expected.smoothed_plus_dm),
      `smoothed_plus_dm[${expected.index}]`,
    );
    assertClose(
      point.smoothedMinusDm,
      expected.smoothed_minus_dm === null ? null : Number(expected.smoothed_minus_dm),
      `smoothed_minus_dm[${expected.index}]`,
    );
    assertClose(
      point.plusDi,
      expected.plus_di === null ? null : Number(expected.plus_di),
      `plus_di[${expected.index}]`,
    );
    assertClose(
      point.minusDi,
      expected.minus_di === null ? null : Number(expected.minus_di),
      `minus_di[${expected.index}]`,
    );
    assertClose(point.dx, expected.dx === null ? null : Number(expected.dx), `dx[${expected.index}]`);
    assertClose(point.adx14, expected.adx14 === null ? null : Number(expected.adx14), `adx14[${expected.index}]`);
  }
});

test('固定样本：computeAtTarget 与序列末项一致', () => {
  const series = computeSeries(request(seeded.candles, seeded.target_open_time));
  const target = computeAtTarget(request(seeded.candles, seeded.target_open_time));
  assert.equal(target.status, 'ok');
  assert.equal(target.series, null);
  assert.deepEqual(target.point, series.point);
  assert.equal(target.point.index, WARMUP_BARS - 1);
});

test('手算表：EMA 首 N 个 close 的简单平均初始化，之后按 2/(N+1) 递推', () => {
  const closes20 = Array.from({ length: 21 }, (_, index) => 100 + index);
  const ema20 = emaSeries(closes20, EMA20_PERIOD);
  // EMA20[19] = mean(100..119) = 109.5
  assertClose(ema20[19], 109.5, 'ema20[19]');
  // EMA20[20] = 109.5 + (2/21) × (120 − 109.5) = 110.5
  assertClose(ema20[20], 110.5, 'ema20[20]');
  assert.equal(ema20[18], null, 'EMA20 在第 20 根之前没有定义');

  const closes50 = Array.from({ length: 51 }, (_, index) => 1 + index);
  const ema50 = emaSeries(closes50, EMA50_PERIOD);
  // EMA50[49] = mean(1..50) = 25.5
  assertClose(ema50[49], 25.5, 'ema50[49]');
  // EMA50[50] = 25.5 + (2/51) × (51 − 25.5) = 26.5
  assertClose(ema50[50], 26.5, 'ema50[50]');
  assert.equal(ema50[48], null, 'EMA50 在第 50 根之前没有定义');
});

test('手算表：TR 取三个候选的最大值，首根无前收时取 high−low', () => {
  assertClose(trueRange(10, 8, 9), 2, 'TR(10,8,前收 9)');
  assertClose(trueRange(10, 8, 12), 4, 'TR(10,8,前收 12)');
  assertClose(trueRange(10, 8, 6), 4, 'TR(10,8,前收 6)');
  assertClose(trueRange(10, 8, undefined), 2, '首根 TR');
});

test('手算表：ATR14 首 14 个 TR 均值初始化，之后 Wilder 递推', () => {
  // 构造 15 根：前 13 根 TR = 2，第 14 根 TR = 6，第 15 根 TR = 2
  const highs = [];
  const lows = [];
  const closes = [];
  for (let index = 0; index < 15; index += 1) {
    const high = index === 13 ? 105 : 101;
    const low = 99;
    const close = 100;
    highs.push(high);
    lows.push(low);
    closes.push(close);
  }
  const { tr, atr } = atrSeries(highs, lows, closes, ATR_PERIOD);
  assertClose(tr[0], 2, 'tr[0]');
  assertClose(tr[13], 6, 'tr[13]');
  assertClose(tr[14], 2, 'tr[14]');
  // ATR[13] = (13×2 + 6) / 14 = 32/14
  assertClose(atr[13], 32 / 14, 'atr[13]');
  // ATR[14] = (ATR[13]×13 + 2) / 14 = (208/7 + 2) / 14 = 111/49
  assertClose(atr[14], 111 / 49, 'atr[14]');
  assert.equal(atr[12], null, 'ATR14 在第 14 根之前没有定义');
});

test('手算表：+DM/−DM 按「不大于则 0」规则，Wilder 平滑后 DI/DX/ADX 逐项对齐', () => {
  // 单边上涨：+DM = 1，−DM = 0
  const rising = directionalMovement(101, 99, 100, 98);
  assertClose(rising.plusDm, 1, '+DM 单边上涨');
  assertClose(rising.minusDm, 0, '−DM 单边上涨');
  // 单边下跌：+DM = 0，−DM = 1
  const falling = directionalMovement(99, 97, 100, 98);
  assertClose(falling.plusDm, 0, '+DM 单边下跌');
  assertClose(falling.minusDm, 1, '−DM 单边下跌');
  // 首根无前高/前低
  const first = directionalMovement(100, 98, undefined, undefined);
  assertClose(first.plusDm, 0, '+DM 首根');
  assertClose(first.minusDm, 0, '−DM 首根');

  // 恒定 2 元的涨幅序列：TR = 2，平滑 +DM = 13/14，平滑 −DM = 0
  const highs = [];
  const lows = [];
  for (let index = 0; index < 200; index += 1) {
    highs.push(101 + index);
    lows.push(99 + index);
  }
  const tr = [];
  for (let index = 0; index < 200; index += 1) {
    tr.push(2);
  }
  const adx = adxSeries(highs, lows, tr, ADX_PERIOD);
  assertClose(adx.smoothedTr[13], 2, '平滑 TR');
  assertClose(adx.smoothedPlusDm[13], 13 / 14, '平滑 +DM');
  assertClose(adx.smoothedMinusDm[13], 0, '平滑 −DM');
  // +DI = 100 × (13/14) / 2 = 1300/28
  assertClose(adx.plusDi[13], 1300 / 28, '+DI');
  assertClose(adx.minusDi[13], 0, '−DI');
  // DX = 100 × |+DI − (−DI)| / (+DI + (−DI)) = 100
  assertClose(adx.dx[13], 100, 'DX');
  assertClose(adx.adx[26], 100, 'ADX 首值（首 14 个 DX 均值）');
  assertClose(adx.adx[199], 100, 'ADX 末值');
  assert.equal(adx.adx[25], null, 'ADX 在第 27 根之前没有定义');
  assert.equal(adx.dx[12], null, 'DX 在第 14 根之前没有定义');
});

test('平滑 TR 与 ATR 同口径（首 14 个均值 + Wilder 递推）', () => {
  const candles = makeCandles(200);
  const outcome = computeSeries(request(candles, candles[199].open_time));
  assert.equal(outcome.status, 'ok');
  for (const point of outcome.series) {
    assertClose(point.smoothedTr, point.atr14, `smoothedTr == atr14 @${point.index}`);
  }
});

test('Wilder 平滑：首 period 个均值，之后 (prev×(period−1)+current)/period', () => {
  const smoothed = wilderSmooth([1, 2, 3, 4], 2);
  assertClose(smoothed[1], 1.5, 'wilder[1]');
  assertClose(smoothed[2], (1.5 + 3) / 2, 'wilder[2]');
  assertClose(smoothed[3], (2.25 + 4) / 2, 'wilder[3]');
});

test('零分母：平滑 TR = 0 ⇒ DI 全 0；DI 分母 = 0 ⇒ DX = 0；ADX = 0', () => {
  const outcome = computeSeries(request(flat.candles, flat.target_open_time));
  assert.equal(outcome.status, 'ok');
  const first = outcome.series[13];
  assertClose(first.tr, 0, '平坦序列 TR');
  assertClose(first.atr14, 0, '平坦序列 ATR14');
  assertClose(first.smoothedTr, 0, '平坦序列平滑 TR');
  assertClose(first.plusDi, 0, '平坦序列 +DI');
  assertClose(first.minusDi, 0, '平坦序列 −DI');
  assertClose(first.dx, 0, '平坦序列 DX');
  const adxPoint = outcome.series[26];
  assertClose(adxPoint.adx14, 0, '平坦序列 ADX14');
  assertClose(outcome.point.ema20, 100, '平坦序列 EMA20');
  assertClose(outcome.point.ema50, 100, '平坦序列 EMA50');
});

test('数据不足：目标及之前不足 200 根 → 只观察，不返回任何数值', () => {
  const candles = makeCandles(199);
  const outcome = computeSeries(request(candles, candles[198].open_time));
  assert.equal(outcome.status, 'observable_only');
  assert.equal(outcome.reason, 'insufficient_window');
  assert.equal(outcome.series, null);
  assert.equal(outcome.point, null);
  assert.equal(outcome.window, null);
});

test('目标为第一根：窗口只有 1 根 → 只观察', () => {
  const candles = makeCandles(200);
  const outcome = computeSeries(request(candles, candles[0].open_time));
  assert.equal(outcome.status, 'observable_only');
  assert.equal(outcome.reason, 'insufficient_window');
  assert.equal(outcome.series, null);
});

test('目标缺失：目标 K 线不在输入序列里 → 只观察', () => {
  const candles = makeCandles(200);
  const outcome = computeSeries(request(candles, isoAt(BASE_MS + 500 * HOUR_MS)));
  assert.equal(outcome.status, 'observable_only');
  assert.equal(outcome.reason, 'target_missing');
  assert.equal(outcome.series, null);
});

test('窗口内有缺口：相邻 K 线间隔大于一个周期 → 只观察', () => {
  const candles = makeCandles(210);
  const targetOpenTime = candles[209].open_time;
  const withGap = [...candles.slice(0, 150), ...candles.slice(151)];
  const outcome = computeSeries(request(withGap, targetOpenTime));
  assert.equal(outcome.status, 'observable_only');
  assert.equal(outcome.reason, 'window_gap');
  assert.equal(outcome.series, null);
});

test('周期不对齐：起点不在 UTC 网格上 → 只观察', () => {
  const candles = makeCandles(200);
  const misaligned = candles.map((candle, index) =>
    index === 100
      ? {
          ...candle,
          open_time: isoAt(Date.parse(candle.open_time) + 30 * 60 * 1000),
          close_time: isoAt(Date.parse(candle.close_time) + 30 * 60 * 1000),
        }
      : candle,
  );
  const outcome = computeSeries(request(misaligned, candles[199].open_time));
  assert.equal(outcome.status, 'observable_only');
  assert.equal(outcome.reason, 'not_utc_aligned');
  assert.equal(outcome.series, null);
});

test('周期不匹配：收盘时间不等于起点加周期时长 → 只观察', () => {
  const candles = makeCandles(200);
  const wrongClose = candles.map((candle, index) =>
    index === 100
      ? { ...candle, close_time: isoAt(Date.parse(candle.close_time) + HOUR_MS) }
      : candle,
  );
  const outcome = computeSeries(request(wrongClose, candles[199].open_time));
  assert.equal(outcome.status, 'observable_only');
  assert.equal(outcome.reason, 'period_mismatch');
  assert.equal(outcome.series, null);
});

test('未确认收盘：窗口内存在 provisional K 线 → 只观察', () => {
  const candles = makeCandles(200);
  const withProvisional = candles.map((candle, index) =>
    index === 100 ? { ...candle, state: 'provisional' } : candle,
  );
  const outcome = computeSeries(request(withProvisional, candles[199].open_time));
  assert.equal(outcome.status, 'observable_only');
  assert.equal(outcome.reason, 'unclosed_candle');
  assert.equal(outcome.series, null);
});

test('时间安全：目标之后的 K 线不影响结果（截断后缀一致）', () => {
  const withFuture = computeSeries(request(seeded.candles, seeded.target_open_time));
  const truncated = computeSeries(
    request(seeded.candles.slice(0, WARMUP_BARS), seeded.target_open_time),
  );
  assert.equal(withFuture.status, 'ok');
  assert.equal(truncated.status, 'ok');
  assert.deepEqual(withFuture.series, truncated.series);
  assert.deepEqual(withFuture.point, truncated.point);
});

test('时间安全：目标之后追加极端价格也不影响结果', () => {
  const candles = seeded.candles.slice(0, WARMUP_BARS);
  const extreme = Array.from({ length: 5 }, (_, index) => ({
    open_time: isoAt(Date.parse(candles[199].open_time) + (index + 1) * HOUR_MS),
    close_time: isoAt(Date.parse(candles[199].open_time) + (index + 2) * HOUR_MS),
    open: '999999999.0',
    high: '999999999.0',
    low: '999999999.0',
    close: '999999999.0',
    state: 'closed',
  }));
  const baseline = computeSeries(request(candles, seeded.target_open_time));
  const polluted = computeSeries(request([...candles, ...extreme], seeded.target_open_time));
  assert.deepEqual(polluted.series, baseline.series);
});

test('时间安全：目标之后的坏数据（非法十进制）既不报错也不影响结果', () => {
  const candles = seeded.candles.slice(0, WARMUP_BARS);
  const brokenTail = [
    {
      open_time: isoAt(Date.parse(candles[199].open_time) + HOUR_MS),
      close_time: isoAt(Date.parse(candles[199].open_time) + 2 * HOUR_MS),
      open: 'not-a-number',
      high: 'not-a-number',
      low: 'not-a-number',
      close: 'not-a-number',
      state: 'closed',
    },
  ];
  const baseline = computeSeries(request(candles, seeded.target_open_time));
  const polluted = computeSeries(request([...candles, ...brokenTail], seeded.target_open_time));
  assert.deepEqual(polluted.series, baseline.series);
});

test('时间安全：换一个更晚的目标，截断到该目标后的结果一致', () => {
  const targetIndex = 209;
  const targetOpenTime = seeded.candles[targetIndex].open_time;
  const full = computeSeries(request(seeded.candles, targetOpenTime));
  const truncated = computeSeries(
    request(seeded.candles.slice(0, targetIndex + 1), targetOpenTime),
  );
  assert.equal(full.status, 'ok');
  assert.deepEqual(full.series, truncated.series);
});

test('重复回放：同一输入反复计算结果完全一致', () => {
  const first = computeSeries(request(seeded.candles, seeded.target_open_time));
  const second = computeSeries(request(seeded.candles, seeded.target_open_time));
  assert.deepEqual(first, second);

  // 交错调用不同请求后再算一次，结果不变（无全局可变状态）
  computeSeries(request(makeCandles(200), makeCandles(200)[199].open_time));
  const third = computeSeries(request(seeded.candles, seeded.target_open_time));
  assert.deepEqual(first, third);
});

test('输入契约：非法十进制、非 UTC 时间戳、重复 K 线、非法周期都抛输入错误', () => {
  const candles = makeCandles(200);
  const targetOpenTime = candles[199].open_time;

  const badDecimal = candles.map((candle, index) =>
    index === 10 ? { ...candle, close: '1e5' } : candle,
  );
  assert.throws(
    () => computeSeries(request(badDecimal, targetOpenTime)),
    error => {
      assert.ok(error instanceof IndicatorInputError);
      assert.equal(error.code, 'invalid_decimal');
      return true;
    },
  );

  const badTimestamp = candles.map((candle, index) =>
    index === 10 ? { ...candle, open_time: '2026-01-01 00:00:00' } : candle,
  );
  assert.throws(
    () => computeSeries(request(badTimestamp, targetOpenTime)),
    error => {
      assert.ok(error instanceof IndicatorInputError);
      assert.equal(error.code, 'invalid_timestamp');
      return true;
    },
  );

  const duplicated = [...candles, { ...candles[10] }];
  assert.throws(
    () => computeSeries(request(duplicated, targetOpenTime)),
    error => {
      assert.ok(error instanceof IndicatorInputError);
      assert.equal(error.code, 'invalid_candle_shape');
      return true;
    },
  );

  assert.throws(
    () => computeSeries(request(candles, targetOpenTime, '3m')),
    error => {
      assert.ok(error instanceof IndicatorInputError);
      assert.equal(error.code, 'invalid_bar');
      return true;
    },
  );

  const brokenOhlc = candles.map((candle, index) =>
    index === 10 ? { ...candle, high: '1.0' } : candle,
  );
  assert.throws(
    () => computeSeries(request(brokenOhlc, targetOpenTime)),
    error => {
      assert.ok(error instanceof IndicatorInputError);
      assert.equal(error.code, 'invalid_candle_shape');
      return true;
    },
  );
});

test('窗口只含已收盘 K 线：目标之后的 provisional 不影响结果', () => {
  const candles = seeded.candles.slice(0, WARMUP_BARS);
  const provisionalTail = seeded.candles.slice(WARMUP_BARS).map(candle => ({
    ...candle,
    state: 'provisional',
  }));
  const baseline = computeSeries(request(candles, seeded.target_open_time));
  const polluted = computeSeries(request([...candles, ...provisionalTail], seeded.target_open_time));
  assert.deepEqual(polluted.series, baseline.series);
});

test('静态边界：指标模块不做 I/O、不碰存储层、不引入 Electron', () => {
  const dir = new URL('../src/trade/indicators/', import.meta.url);
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.ts'));
  assert.ok(files.length > 0, '没有找到指标模块源文件');
  const forbidden = [
    'node:fs',
    "from 'fs'",
    'node:child_process',
    "from 'child_process'",
    "from 'electron'",
    '/storage/',
    '/host/',
  ];
  for (const name of files) {
    const source = fs.readFileSync(new URL(name, dir), 'utf8');
    for (const needle of forbidden) {
      assert.ok(
        !source.includes(needle),
        `${name} 不允许出现 ${needle}（指标模块必须无 I/O、不碰持久化）`,
      );
    }
  }
});
