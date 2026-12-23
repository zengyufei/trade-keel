/**
 * #38 A1 可信时钟证据端口。
 *
 * 覆盖六类不可信输入（缺 source / 未知 source / observed 过旧 / observed 超前 /
 * sync_healthy=false / offset 超限 / synced 过旧）与成功路径；
 * 另验证严格 RFC3339 解析不放过被 `Date.parse` 归一化的非法日历字段。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLOCK_FUTURE_TOLERANCE_MS,
  CLOCK_MAX_OBSERVATION_AGE_MS,
  CLOCK_MAX_OFFSET_MS,
  CLOCK_MAX_SYNC_AGE_MS,
  TRUSTED_CLOCK_SOURCES,
  createSyntheticClockEvidence,
  parseTrustedInstant,
  verifyTrustedClock,
} from '../dist/trade/index.js';

const NOW = '2026-12-16T21:00:00.000Z';

function at(offsetMs) {
  return new Date(Date.parse(NOW) + offsetMs).toISOString();
}

function evidence(overrides = {}) {
  return {
    source: 'host_synced',
    observed_at: NOW,
    synced_at: NOW,
    sync_healthy: true,
    offset_ms: '0',
    ...overrides,
  };
}

test('A1 成功路径：白名单来源、新鲜、不超前、健康、偏差与同步年龄在阈值内 → trusted', () => {
  assert.equal(verifyTrustedClock(evidence(), NOW)?.source, 'host_synced');
  assert.equal(verifyTrustedClock(evidence({ source: 'synthetic_fixture' }), NOW)?.source, 'synthetic_fixture');
  assert.equal(TRUSTED_CLOCK_SOURCES.length, 2);
  // 边界：恰好 30s / 2s / 5min 仍可信。
  assert.ok(verifyTrustedClock(evidence({ observed_at: at(-CLOCK_MAX_OBSERVATION_AGE_MS),
    synced_at: at(-CLOCK_MAX_SYNC_AGE_MS) }), NOW));
  assert.ok(verifyTrustedClock(evidence({ observed_at: at(CLOCK_FUTURE_TOLERANCE_MS),
    synced_at: at(CLOCK_FUTURE_TOLERANCE_MS) }), NOW));
  assert.ok(verifyTrustedClock(evidence({ offset_ms: String(CLOCK_MAX_OFFSET_MS) }), NOW));
  assert.ok(verifyTrustedClock(evidence({ offset_ms: `-${CLOCK_MAX_OFFSET_MS}` }), NOW));
});

test('A1 缺 source / 未知 source → 不可信', () => {
  const missing = evidence();
  delete missing.source;
  assert.equal(verifyTrustedClock(missing, NOW), null);
  assert.equal(verifyTrustedClock(evidence({ source: '' }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ source: 'browser_clock' }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ source: 'HOST_SYNCED' }), NOW), null);
});

test('A1 observed_at 过旧 / 超前 / 字段非法 → 不可信', () => {
  assert.equal(verifyTrustedClock(evidence({ observed_at: at(-(CLOCK_MAX_OBSERVATION_AGE_MS + 1)) }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ observed_at: at(CLOCK_FUTURE_TOLERANCE_MS + 1),
    synced_at: at(CLOCK_FUTURE_TOLERANCE_MS + 1) }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ observed_at: 'not-a-time' }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ observed_at: '2026-02-30T21:00:00.000Z' }), NOW), null);
  // synced_at 晚于 observed_at（顺序颠倒）也不可信。
  assert.equal(verifyTrustedClock(evidence({ synced_at: at(1_000) }), NOW), null);
});

test('A1 sync_healthy=false / offset 非法或超限 / synced 过旧 → 不可信', () => {
  assert.equal(verifyTrustedClock(evidence({ sync_healthy: false }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ offset_ms: String(CLOCK_MAX_OFFSET_MS + 1) }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ offset_ms: `-${CLOCK_MAX_OFFSET_MS + 1}` }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ offset_ms: 'abc' }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ offset_ms: '' }), NOW), null);
  assert.equal(verifyTrustedClock(evidence({ synced_at: at(-(CLOCK_MAX_SYNC_AGE_MS + 1)) }), NOW), null);
});

test('A1 判定时刻本身不可解析或证据为空 → 不可信，且不抛异常', () => {
  assert.equal(verifyTrustedClock(evidence(), 'not-a-time'), null);
  assert.equal(verifyTrustedClock(null, NOW), null);
  assert.equal(verifyTrustedClock(undefined, NOW), null);
});

test('A1 沙盘缺省合成证据来源为 synthetic_fixture，不伪装 host_synced', () => {
  const synthetic = createSyntheticClockEvidence(NOW);
  assert.equal(synthetic.source, 'synthetic_fixture');
  assert.equal(synthetic.observed_at, NOW);
  assert.equal(synthetic.synced_at, NOW);
  assert.equal(synthetic.sync_healthy, true);
  assert.equal(synthetic.offset_ms, '0');
  assert.ok(verifyTrustedClock(synthetic, NOW));
});

test('严格解析：非法日历 / 时钟字段不得被 Date.parse 归一化后放行', () => {
  for (const value of ['2026-02-30T12:00:00Z', '2026-13-01T00:00:00Z', '2026-01-01T24:00:00Z',
    '2026-01-01T00:60:00Z', '2026-01-01 00:00:00Z', '2026-01-01T00:00:00Z ']) {
    assert.equal(parseTrustedInstant(value), null, value);
  }
  assert.equal(typeof parseTrustedInstant('2028-02-29T12:00:00Z'), 'number');
  assert.equal(typeof parseTrustedInstant('2026-01-12T20:45:00+08:00'), 'number');
});
