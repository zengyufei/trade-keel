import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SIGNAL_SAMPLE_ID,
  SIGNAL_EVIDENCE_SAMPLES,
  findSignalEvidenceSample,
} from '../dist/trade/signal-evidence-catalog.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.resolve(HERE, '../../../output/issue-57/samples');
const ISSUE_55_SAMPLES_DIR = path.resolve(HERE, '../../../output/issue-55/samples');

/**
 * 契约 v1 §5 表列出的 record_id（正文写「12 条」，表内实际 11 行；本实现以表为准，
 * 差异已记入 output/issue-57/README.md 的已知缺口）。
 */
const CONTRACT_RECORD_IDS = [
  'S57-S16',
  'S57-S11',
  'S57-S17',
  'S57-S21',
  'S57-S20',
  'S57-OBS',
  'S57-NOT-RUN',
  'S57-MISSING',
  'S57-CONFLICT',
  'S57-FROZEN-OWNER',
  'S57-FREEZE-UNKNOWN',
];

const REAL_SAMPLES = [
  ['S57-S16', 'S16-fib-wait12-trigger'],
  ['S57-S11', 'S11-no-macd-rsi-volume-satisfied'],
  ['S57-S17', 'S17-invalidation-wait-timeout-13'],
  ['S57-S21', 'S21-entry-risk-stop-too-wide'],
  ['S57-S20', 'S20-invalidation-rescan-second-setup'],
];

const REAL_CONTEXT = {
  instId: 'BTC-USDT',
  bar: '5m',
  instrument_provenance: 'synthetic_fixture',
  kline_jump: 'preview_only',
};

const NOT_RUN_CONTEXT = {
  instId: null,
  bar: null,
  instrument_provenance: 'synthetic_fixture',
  kline_jump: 'disabled',
};

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function issue55Output(sampleName) {
  return readJson(path.join(ISSUE_55_SAMPLES_DIR, `sample-${sampleName}.json`)).output;
}

function stripParameterStatus(output) {
  const { parameter_status, ...rest } = output;
  return rest;
}

test('样本目录与契约 §5 表逐条一致：数量、顺序、唯一性、缺省样本', () => {
  assert.deepEqual(SIGNAL_EVIDENCE_SAMPLES.map(record => record.record_id), CONTRACT_RECORD_IDS);
  assert.equal(SIGNAL_EVIDENCE_SAMPLES.length, CONTRACT_RECORD_IDS.length);
  assert.equal(new Set(CONTRACT_RECORD_IDS).size, CONTRACT_RECORD_IDS.length, 'record_id 不得重复');
  assert.equal(DEFAULT_SIGNAL_SAMPLE_ID, CONTRACT_RECORD_IDS[0]);
  assert.equal(SIGNAL_EVIDENCE_SAMPLES[0].record_id, DEFAULT_SIGNAL_SAMPLE_ID);

  for (const record of SIGNAL_EVIDENCE_SAMPLES) {
    assert.equal(typeof record.output.sample_id, 'string');
    assert.equal(record.output.rule_version, 'B-v0.1');
    assert.equal(record.output.semantics_version, 'B-v0.1-contract-v1');
    assert.equal(record.output.snapshot_id, 'B-v0.1-research-2040ff951dbca4d8');
  }
});

test('样本上下文：默认合成夹具 + 只读回查预览；S57-NOT-RUN 无标的/周期且禁用回查', () => {
  for (const record of SIGNAL_EVIDENCE_SAMPLES) {
    if (record.record_id === 'S57-NOT-RUN') {
      assert.deepEqual(record.context, NOT_RUN_CONTEXT);
    } else {
      assert.deepEqual(record.context, REAL_CONTEXT, `${record.record_id} 上下文`);
    }
  }
});

test('5 条真实样本的 output 与 issue-55 样本的 output 深相等', () => {
  for (const [recordId, sampleName] of REAL_SAMPLES) {
    const expected = issue55Output(sampleName);
    const record = findSignalEvidenceSample(recordId);
    assert.deepEqual(record.output, expected, `${recordId} ↔ sample-${sampleName}.json output`);
  }
});

test('S57-FROZEN-OWNER 只覆盖 parameter_status，其余与 S16 输出深相等', () => {
  const frozen = findSignalEvidenceSample('S57-FROZEN-OWNER').output;
  const s16 = issue55Output('S16-fib-wait12-trigger');

  assert.deepEqual(stripParameterStatus(frozen), stripParameterStatus(s16));
  assert.deepEqual(frozen.parameter_status, {
    state: 'owner_confirmed',
    frozen: true,
    owner_decision_ref: 'zengyufei/trade-keel#55#issuecomment-7976687311',
  });
  assert.equal(s16.parameter_status.state, 'pending_owner_decision');
});

test('产品主态：除冻结变体外全部为 pending_owner_decision', () => {
  for (const record of SIGNAL_EVIDENCE_SAMPLES) {
    const status = record.output.parameter_status;
    if (record.record_id === 'S57-FROZEN-OWNER') {
      assert.equal(status.state, 'owner_confirmed');
      assert.equal(status.frozen, true);
      continue;
    }
    if (record.record_id === 'S57-FREEZE-UNKNOWN') {
      assert.equal(status, null, '未知态必须是 null，不得默认 pending');
      continue;
    }
    assert.deepEqual(status, {
      state: 'pending_owner_decision',
      frozen: false,
      owner_decision_ref: null,
    }, `${record.record_id} 不得自动升级冻结态`);
  }
});

test('S57-OBS：仅等待态允许 observation，字段值与 A3 核对点一致', () => {
  const recordsWithObservation = SIGNAL_EVIDENCE_SAMPLES.filter(record => record.observation !== null);
  assert.deepEqual(recordsWithObservation.map(record => record.record_id), ['S57-OBS']);

  for (const record of SIGNAL_EVIDENCE_SAMPLES) {
    if (record.observation !== null) {
      assert.equal(record.output.signal, null);
      assert.equal(record.output.state, 'waiting_trigger');
    }
  }

  const obs = findSignalEvidenceSample('S57-OBS');
  assert.deepEqual(Object.keys(obs.observation).sort(), [
    'current_bar_open_time',
    'current_close',
    'direction',
    'distance_ratio',
    'distance_to_trigger',
    'expires_at',
    'fib_anchor_a',
    'fib_anchor_b',
    'fib_range',
    'macd_divergence',
    'new_extreme',
    'previous_extreme',
    'remaining_bars',
    'rsi_divergence',
    'setup_confirm_time',
    'trigger_threshold',
    'volume_weakening',
    'wait_bar_index',
    'wait_max_5m_bars',
    'zone',
  ]);
  assert.equal(obs.observation.setup_confirm_time, '2026-01-02T00:50:00Z');
  assert.equal(obs.observation.direction, 'long');
  assert.equal(obs.observation.current_bar_open_time, '2026-01-02T01:20:00Z');
  assert.equal(obs.observation.current_close, '94.20');
  assert.equal(obs.observation.trigger_threshold, '94.57820000');
  assert.equal(obs.observation.distance_to_trigger, '0.3782');
  assert.equal(obs.observation.distance_ratio, '0.3999');
  assert.equal(obs.observation.wait_bar_index, 6);
  assert.equal(obs.observation.wait_max_5m_bars, 12);
  assert.equal(obs.observation.remaining_bars, 6);
  assert.equal(obs.observation.expires_at, '2026-01-02T01:45:00Z');
  assert.equal(obs.observation.fib_anchor_a, '96.45000000');
  assert.equal(obs.observation.fib_anchor_b, '94.00000000');
  assert.equal(obs.observation.fib_range, '2.45000000');
  assert.equal(obs.observation.macd_divergence.satisfied, true);

  const s16 = issue55Output('S16-fib-wait12-trigger');
  assert.deepEqual(obs.observation.zone, s16.signal.zone);
  assert.deepEqual(obs.observation.previous_extreme, s16.signal.previous_extreme);
  assert.deepEqual(obs.observation.new_extreme, s16.signal.new_extreme);
  assert.deepEqual(obs.observation.rsi_divergence, s16.signal.rsi_divergence);
  assert.deepEqual(obs.observation.volume_weakening, s16.signal.volume_weakening);

  const { signal, ...restObs } = obs.output;
  const { signal: s16Signal, ...restS16 } = s16;
  assert.equal(signal, null);
  assert.equal(s16Signal === null, false);
  assert.deepEqual(restObs, { ...restS16, state: 'waiting_trigger', decision_reasons: ['waiting_trigger'] });
  assert.ok(!obs.output.decision_reasons.includes('no_macd_divergence'), '不得含 no_macd_divergence（否则 4a 主句优先）');
});

test('S57-NOT-RUN：S11 的 output + 未运行结论', () => {
  const expected = {
    ...issue55Output('S11-no-macd-rsi-volume-satisfied'),
    conclusion: 'NOT RUN',
    state: 'ended',
    not_run_reasons: ['缺少入场可成交方向报价(ask):2026-01-02T00:55:01Z'],
  };
  const record = findSignalEvidenceSample('S57-NOT-RUN');
  assert.deepEqual(record.output, expected);
  assert.equal(record.output.signal, null);
  assert.deepEqual(record.context, NOT_RUN_CONTEXT);
});

test('S57-MISSING：只把 MACD DIF 与量能中位数置 null，其余与 S16 深相等', () => {
  const s16 = issue55Output('S16-fib-wait12-trigger');
  const expected = {
    ...s16,
    signal: {
      ...s16.signal,
      macd_divergence: { ...s16.signal.macd_divergence, previous_dif: null, new_dif: null },
      volume_weakening: { ...s16.signal.volume_weakening, median_20: null },
    },
  };
  const record = findSignalEvidenceSample('S57-MISSING');
  assert.deepEqual(record.output, expected);
  assert.equal(record.output.signal.macd_divergence.satisfied, true, 'satisfied 仍为 true');
  assert.equal(record.output.signal.volume_weakening.satisfied, true);
  assert.equal(record.output.signal.macd_divergence.previous_extreme.dif, s16.signal.macd_divergence.previous_extreme.dif, '极值自身 DIF 不置空');
});

test('S57-CONFLICT：只把 MACD 硬条件结论置 false，其余与 S16 深相等', () => {
  const s16 = issue55Output('S16-fib-wait12-trigger');
  const expected = {
    ...s16,
    signal: {
      ...s16.signal,
      macd_divergence: { ...s16.signal.macd_divergence, satisfied: false },
    },
  };
  const record = findSignalEvidenceSample('S57-CONFLICT');
  assert.deepEqual(record.output, expected);
  assert.equal(record.output.signal.macd_divergence.price_condition, true);
  assert.equal(record.output.signal.macd_divergence.dif_condition, true);
});

test('S57-FREEZE-UNKNOWN：parameter_status 为 null，其余与 S16 深相等', () => {
  const s16 = issue55Output('S16-fib-wait12-trigger');
  const record = findSignalEvidenceSample('S57-FREEZE-UNKNOWN');
  assert.deepEqual(record.output, { ...s16, parameter_status: null });
});

test('output/issue-57/samples JSON 可从目录逐字重建（catalog ↔ JSON 深相等 + 字节一致）', () => {
  const expectedFiles = CONTRACT_RECORD_IDS.map(recordId => `sample-${recordId}.json`).sort();
  const actualFiles = fs.readdirSync(SAMPLES_DIR)
    .filter(name => name.endsWith('.json'))
    .sort();
  assert.deepEqual(actualFiles, expectedFiles, '样本目录必须与 catalog 一一对应，不得有缺漏或多余 JSON');

  for (const record of SIGNAL_EVIDENCE_SAMPLES) {
    const file = path.join(SAMPLES_DIR, `sample-${record.record_id}.json`);
    const text = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    assert.deepEqual(parsed, JSON.parse(JSON.stringify(record)), `${record.record_id} JSON ↔ catalog 深相等`);
    assert.equal(text, `${JSON.stringify(record, null, 2)}\n`, `${record.record_id} JSON 必须与生成口径逐字一致`);
  }
});

test('findSignalEvidenceSample：缺省与未知值回落到 S57-S16，已知值精确命中', () => {
  assert.equal(findSignalEvidenceSample().record_id, 'S57-S16');
  assert.equal(findSignalEvidenceSample('S57-UNKNOWN').record_id, 'S57-S16');
  assert.equal(findSignalEvidenceSample('S57-S21').record_id, 'S57-S21');
  assert.equal(SIGNAL_EVIDENCE_SAMPLES[0], findSignalEvidenceSample());
});
