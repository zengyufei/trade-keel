import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateSchedule } from '../dist/trade/time-gate.js';

test('纽约冬令时窗口映射为北京时间并包含起点不包含终点', () => {
  assert.equal(calculateSchedule('2026-01-12T20:45:00.000Z').matches_restricted_period, true);
  assert.equal(calculateSchedule('2026-01-12T21:15:00.000Z').matches_restricted_period, false);
  assert.equal(calculateSchedule('2026-01-12T22:00:00.000Z').matches_restricted_period, true);
  assert.equal(calculateSchedule('2026-01-12T23:00:00.000Z').matches_restricted_period, false);
});

test('纽约夏令时窗口映射为北京时间并包含起点不包含终点', () => {
  assert.equal(calculateSchedule('2026-07-13T19:45:00.000Z').matches_restricted_period, true);
  assert.equal(calculateSchedule('2026-07-13T20:15:00.000Z').matches_restricted_period, false);
  assert.equal(calculateSchedule('2026-07-13T21:00:00.000Z').matches_restricted_period, true);
  assert.equal(calculateSchedule('2026-07-13T22:00:00.000Z').matches_restricted_period, false);
});

test('北京时间周末区间从周六零点锁定到周一零点', () => {
  assert.equal(calculateSchedule('2026-01-16T16:00:00.000Z').matches_restricted_period, true);
  assert.equal(calculateSchedule('2026-01-18T16:00:00.000Z').matches_restricted_period, false);
});

test('夏令时生效日使用纽约本地 09:45 触发窗口映射', () => {
  assert.equal(calculateSchedule('2026-03-09T13:45:00.000Z').matches_restricted_period, false);
  assert.equal(calculateSchedule('2026-03-09T21:45:00.000Z').matches_restricted_period, true);
});

test('纽约定时开始与结束日期两侧的窗口按各自时制判断', () => {
  assert.equal(calculateSchedule('2026-03-06T22:00:00.000Z').matches_restricted_period, true);
  assert.equal(calculateSchedule('2026-11-02T21:00:00.000Z').matches_restricted_period, true);
});

test('日程事实只给出候选开放时刻，不包含门禁或可信时钟语义', () => {
  const result = calculateSchedule('2026-01-12T20:45:00.000Z');
  assert.deepEqual(result, {
    input_valid: true,
    matches_restricted_period: true,
    next_open_candidate_beijing: '2026-01-13 05:15 +08:00',
  });
  assert.equal(Object.hasOwn(result, 'blocked'), false);
  assert.equal(Object.hasOwn(result, 'clock_status'), false);
});

test('无法解析的时间只回报输入无效，不生成候选开放时刻', () => {
  const result = calculateSchedule('not-a-time');
  assert.equal(result.input_valid, false);
  assert.equal(result.matches_restricted_period, null);
  assert.equal(result.next_open_candidate_beijing, null);
});

test('日历或时钟字段非法的时间不得被 Date.parse 归一化后放行', () => {
  for (const value of [
    '2026-02-30T12:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:60:00Z',
  ]) {
    const result = calculateSchedule(value);
    assert.equal(result.input_valid, false, value);
    assert.equal(result.matches_restricted_period, null, value);
    assert.equal(result.next_open_candidate_beijing, null, value);
  }
  assert.equal(calculateSchedule('2028-02-29T12:00:00Z').input_valid, true);
});
