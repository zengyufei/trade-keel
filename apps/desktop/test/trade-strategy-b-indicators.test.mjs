import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Decimal,
  computeStrategyBIndicators,
  detectConfirmedSwings,
  evaluateVolumeWeakening,
  macdSeries,
  rsiSeries,
} from '../dist/trade/index.js';
import { buildCandleB, buildBFiveMinuteCandles, B_START_MS, B_FIVE_MS } from './strategy-b-fixtures.mjs';

function handEma(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    prev = prev + k * (values[i] - prev);
    out[i] = prev;
  }
  return out;
}

function handMacd(closes, fast, slow, signal) {
  const emaFast = handEma(closes, fast);
  const emaSlow = handEma(closes, slow);
  const dif = closes.map((_, i) =>
    emaFast[i] === null || emaSlow[i] === null ? null : emaFast[i] - emaSlow[i],
  );
  const first = dif.findIndex(value => value !== null);
  const defined = dif.slice(first);
  const deaDefined = handEma(defined, signal);
  const dea = new Array(closes.length).fill(null);
  for (let i = 0; i < deaDefined.length; i += 1) dea[first + i] = deaDefined[i];
  const hist = dif.map((value, i) => (value === null || dea[i] === null ? null : value - dea[i]));
  return { dif, dea, hist };
}

function handRsi(closes, period) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) gainSum += change;
    else if (change < 0) lossSum += -change;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  const calc = (g, l) => {
    if (g === 0 && l === 0) return 50;
    if (l === 0) return 100;
    if (g === 0) return 0;
    return 100 - 100 / (1 + g / l);
  };
  out[period] = calc(avgGain, avgLoss);
  for (let i = period + 1; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = calc(avgGain, avgLoss);
  }
  return out;
}

function handAtr(highs, lows, closes, period) {
  const tr = highs.map((high, i) => {
    const low = lows[i];
    if (i === 0) return high - low;
    const prevClose = closes[i - 1];
    return Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  });
  const out = new Array(highs.length).fill(null);
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += tr[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < highs.length; i += 1) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

test('指标：MACD / RSI / ATR 与独立手工前缀逐项一致', () => {
  const candles = buildBFiveMinuteCandles();
  const target = candles[260];
  const outcome = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles,
  });
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.window.bars, 200);
  assert.equal(outcome.series.length, 200);
  assert.equal(outcome.point.openTime, target.open_time);
  const closes = outcome.series.map(p => p.close);
  const starts = candles.findIndex(c => c.open_time === outcome.window.fromOpenTime);
  const windowCandles = candles.slice(starts, starts + 200);
  const highs = windowCandles.map(c => Number(c.high));
  const lows = windowCandles.map(c => Number(c.low));

  const macd = handMacd(closes, 12, 26, 9);
  const rsi = handRsi(closes, 14);
  const atr = handAtr(highs, lows, closes, 14);
  const source = macdSeries(closes, 12, 26, 9);
  assert.equal(source.dif.length, 200);
  for (const index of [25, 33, 34, 119, 198, 199]) {
    for (const [actual, expected] of [
      [outcome.series[index].dif, macd.dif[index]],
      [outcome.series[index].dea, macd.dea[index]],
      [outcome.series[index].hist, macd.hist[index]],
      [outcome.series[index].rsi14, rsi[index]],
      [outcome.series[index].atr14, atr[index]],
    ]) {
      if (expected === null) {
        assert.equal(actual, null);
      } else {
        assert.ok(Math.abs(actual - expected) < 1e-9, `index=${index}: ${actual} vs ${expected}`);
      }
    }
  }
  assert.equal(outcome.point.dif, macd.dif[199]);
  assert.equal(outcome.point.rsi14, rsi[199]);
  assert.equal(outcome.point.atr14, atr[199]);
  // RSI 无涨跌时定义为 50。
  assert.deepEqual(rsiSeries([100, 100, 100, 100, 100], 4), [null, null, null, null, 50]);
});

test('指标：未收盘 / 缺根 / 窗口不足返回 observable_only，未来 K 线不改变历史值', () => {
  const candles = buildBFiveMinuteCandles();
  const target = candles[260];

  const baseline = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles,
  });
  assert.equal(baseline.status, 'ok');

  // 追加大量未来 K 线（含未收盘）不改变历史值。
  const future = [];
  for (let i = 1; i <= 60; i += 1) {
    future.push(
      buildCandleB(
        Date.parse(target.close_time) + (i - 1) * B_FIVE_MS,
        B_FIVE_MS,
        { open: '120', high: '140', low: '80', close: '115' },
        '5000',
      ),
    );
  }
  const withFuture = [...candles, ...future];
  const recomputed = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles: withFuture,
  });
  assert.equal(recomputed.status, 'ok');
  assert.deepEqual(recomputed.point, baseline.point);
  assert.deepEqual(recomputed.series, baseline.series);

  // 目标未收盘 → observable_only。
  const provisional = candles.map((c, i) =>
    i === 260 ? { ...c, state: 'provisional' } : c,
  );
  const unclosed = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles: provisional,
  });
  assert.equal(unclosed.status, 'observable_only');
  assert.equal(unclosed.point, null);

  // 缺一根 → observable_only。
  const missing = candles.filter((_, i) => i !== 200);
  const gapped = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles: missing,
  });
  assert.equal(gapped.status, 'observable_only');

  // 窗口不足 200 根 → observable_only。
  const tooShort = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: candles[100].open_time,
    candles,
  });
  assert.equal(tooShort.status, 'observable_only');
});

test('摆动点：严格左右 3+3、平高平低不算、确认时刻为右侧第 3 根收盘', () => {
  const make = (index, values, state = 'closed') =>
    buildCandleB(B_START_MS + index * 3_600_000, 3_600_000, { ...values, state });
  const flat = { open: '100', high: '101', low: '99', close: '100' };
  const bars = Array.from({ length: 10 }, (_, i) => make(i, flat));
  bars[5] = make(5, { ...flat, low: '98' });
  const swings = detectConfirmedSwings(bars, { left_bars: 3, right_bars: 3, strict: true });
  assert.equal(swings.length, 1);
  assert.equal(swings[0].kind, 'low');
  assert.equal(swings[0].center_index, 5);
  assert.equal(swings[0].confirm_index, 8);
  assert.equal(swings[0].confirm_time, bars[8].close_time);
  assert.equal(swings[0].center_close_time, bars[5].close_time);
  assert.equal(swings[0].price, '98.00000000');

  // 平低（左右邻居低点相等）不确认。
  const tieLow = bars.map((c, i) => (i === 4 ? make(4, { ...flat, low: '98' }) : c));
  const tieSwings = detectConfirmedSwings(tieLow, { left_bars: 3, right_bars: 3, strict: true });
  assert.equal(tieSwings.filter(s => s.kind === 'low').length, 0);

  // 平高不算摆动高点；严格更高的高点才确认。
  const highBars = Array.from({ length: 10 }, (_, i) => make(i, flat));
  highBars[5] = make(5, { ...flat, high: '102' });
  assert.equal(
    detectConfirmedSwings(highBars, { left_bars: 3, right_bars: 3, strict: true }).length,
    1,
  );
  const tieHigh = highBars.map((c, i) => (i === 4 ? make(4, { ...flat, high: '102' }) : c));
  assert.equal(
    detectConfirmedSwings(tieHigh, { left_bars: 3, right_bars: 3, strict: true }).length,
    0,
  );

  // 右侧仅 2 根或未收盘时不能确认。
  const shortRight = bars.slice(0, 7);
  assert.equal(
    detectConfirmedSwings(shortRight, { left_bars: 3, right_bars: 3, strict: true }).length,
    0,
  );
  const provisionalConfirm = bars.slice(0, 9).map((c, i) =>
    i === 8 ? make(8, flat, 'provisional') : c,
  );
  const provisionalSwings = detectConfirmedSwings(provisionalConfirm, {
    left_bars: 3,
    right_bars: 3,
    strict: true,
  });
  // 5m 左 3 根有效，但右侧只有 2 根已收盘 → 不确认。
  assert.equal(provisionalSwings.length, 0);
});

test('量减弱：严格 <0.9×20 根中位数、等于阈值不算、前值也须更大', () => {
  const ones = Array.from({ length: 20 }, () => '1000');
  const weaker = evaluateVolumeWeakening({
    previous_volume: '1000',
    new_volume: '800',
    prior_volumes: ones,
  });
  assert.equal(weaker.status, 'ok');
  assert.equal(weaker.weaker, true);
  assert.equal(weaker.median, '1000.00000000');
  assert.equal(weaker.threshold, '900.00000000');

  // 等于 0.9×median 不算减弱。
  const equal = evaluateVolumeWeakening({
    previous_volume: '1000',
    new_volume: '900',
    prior_volumes: ones,
  });
  assert.equal(equal.status, 'ok');
  assert.equal(equal.weaker, false);

  // 偶数 20 根中位数取第 10/11 小值均值：十根 800 + 十根 1000 → 900；阈值 810。
  const mixed = [...Array(10).fill('800'), ...Array(10).fill('1000')];
  const below = evaluateVolumeWeakening({
    previous_volume: '2000',
    new_volume: '809',
    prior_volumes: mixed,
  });
  assert.equal(below.median, '900.00000000');
  assert.equal(below.threshold, '810.00000000');
  assert.equal(below.weaker, true);
  const atThreshold = evaluateVolumeWeakening({
    previous_volume: '2000',
    new_volume: '810',
    prior_volumes: mixed,
  });
  assert.equal(atThreshold.weaker, false);

  // 新量不低于前极值中心量也不算。
  const notBelowPrevious = evaluateVolumeWeakening({
    previous_volume: '700',
    new_volume: '800',
    prior_volumes: ones,
  });
  assert.equal(notBelowPrevious.weaker, false);

  // 窗口不足 / 缺失返回 observable_only。
  const short = evaluateVolumeWeakening({
    previous_volume: '1000',
    new_volume: '800',
    prior_volumes: ones.slice(0, 19),
  });
  assert.equal(short.status, 'observable_only');
  assert.equal(short.weaker, false);
  const missing = evaluateVolumeWeakening({
    previous_volume: '1000',
    new_volume: '',
    prior_volumes: ones,
  });
  assert.equal(missing.status, 'observable_only');
});
