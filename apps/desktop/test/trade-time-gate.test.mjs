import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateTimeGate } from '../dist/trade/time-gate.js';

test('纽约冬令时窗口映射为北京时间并包含起点不包含终点', () => {
  assert.equal(evaluateTimeGate('2026-01-12T20:45:00.000Z').blocked, true);
  assert.equal(evaluateTimeGate('2026-01-12T21:15:00.000Z').blocked, false);
  assert.equal(evaluateTimeGate('2026-01-12T22:00:00.000Z').blocked, true);
  assert.equal(evaluateTimeGate('2026-01-12T23:00:00.000Z').blocked, false);
});

test('纽约夏令时窗口映射为北京时间并包含起点不包含终点', () => {
  assert.equal(evaluateTimeGate('2026-07-13T19:45:00.000Z').blocked, true);
  assert.equal(evaluateTimeGate('2026-07-13T20:15:00.000Z').blocked, false);
  assert.equal(evaluateTimeGate('2026-07-13T21:00:00.000Z').blocked, true);
  assert.equal(evaluateTimeGate('2026-07-13T22:00:00.000Z').blocked, false);
});

test('北京时间周末区间从周六零点锁定到周一零点', () => {
  assert.equal(evaluateTimeGate('2026-01-16T16:00:00.000Z').blocked, true);
  assert.equal(evaluateTimeGate('2026-01-18T16:00:00.000Z').blocked, false);
});

test('夏令时生效日使用纽约本地 09:45 触发窗口映射', () => {
  assert.equal(evaluateTimeGate('2026-03-09T13:45:00.000Z').blocked, false);
  assert.equal(evaluateTimeGate('2026-03-09T21:45:00.000Z').blocked, true);
});

test('纽约定时开始与结束日期两侧的窗口按各自时制判断', () => {
  assert.equal(evaluateTimeGate('2026-03-06T22:00:00.000Z').blocked, true);
  assert.equal(evaluateTimeGate('2026-11-02T21:00:00.000Z').blocked, true);
});

test('无法验证的时间 fail closed', () => {
  const result = evaluateTimeGate('not-a-time');
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'clock_unavailable');
  assert.equal(result.unlock_at_beijing, null);
});
