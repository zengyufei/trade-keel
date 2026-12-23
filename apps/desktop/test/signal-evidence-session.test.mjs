import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_SIGNAL_SAMPLE_ID,
  SIGNAL_EVIDENCE_SAMPLES,
  findSignalEvidenceSample,
} from '../dist/trade/signal-evidence-catalog.js';
import {
  SIGNAL_SAMPLE_ENV,
  SignalEvidenceSession,
  resolveSignalEvidenceSampleId,
} from '../dist/main/signal-evidence-session.js';

/** 样本目录的 JSON 快照：会话只读，任何构造 / 读取都不许改样本。 */
const CATALOG_BEFORE = JSON.stringify(SIGNAL_EVIDENCE_SAMPLES);

test('缺省会话选中 S57-S16，并原样返回目录里的记录', () => {
  const session = new SignalEvidenceSession();
  assert.equal(session.sampleId, DEFAULT_SIGNAL_SAMPLE_ID);
  assert.equal(session.sampleId, 'S57-S16');
  assert.deepEqual(session.evidence(), findSignalEvidenceSample('S57-S16'));
  assert.equal(session.evidence().record_id, 'S57-S16');
});

test('显式 sampleId 选中对应样本（逐条覆盖目录）', () => {
  for (const sample of SIGNAL_EVIDENCE_SAMPLES) {
    const session = new SignalEvidenceSession({ sampleId: sample.record_id });
    assert.equal(session.sampleId, sample.record_id);
    assert.deepEqual(session.evidence(), sample, `${sample.record_id} 必须原样返回`);
  }
});

test('未知 / 空白 sampleId 回落缺省样本，不抛错', () => {
  const cases = [
    ['S57-NOT-A-SAMPLE', DEFAULT_SIGNAL_SAMPLE_ID],
    ['s57-s16', DEFAULT_SIGNAL_SAMPLE_ID],
    ['', DEFAULT_SIGNAL_SAMPLE_ID],
    ['   ', DEFAULT_SIGNAL_SAMPLE_ID],
  ];
  for (const [sampleId, expected] of cases) {
    const session = new SignalEvidenceSession({ sampleId });
    assert.equal(session.sampleId, expected, `${JSON.stringify(sampleId)} 应选中 ${expected}`);
    assert.equal(session.evidence().record_id, expected);
  }
});

test('resolveSignalEvidenceSampleId 缺省 / 已知 / 未知的解析口径', () => {
  assert.equal(resolveSignalEvidenceSampleId({}), DEFAULT_SIGNAL_SAMPLE_ID);
  assert.equal(resolveSignalEvidenceSampleId({ [SIGNAL_SAMPLE_ENV]: undefined }), DEFAULT_SIGNAL_SAMPLE_ID);
  assert.equal(resolveSignalEvidenceSampleId({ [SIGNAL_SAMPLE_ENV]: '' }), DEFAULT_SIGNAL_SAMPLE_ID);
  assert.equal(resolveSignalEvidenceSampleId({ [SIGNAL_SAMPLE_ENV]: '   ' }), DEFAULT_SIGNAL_SAMPLE_ID);
  assert.equal(resolveSignalEvidenceSampleId({ [SIGNAL_SAMPLE_ENV]: 'S57-S11' }), 'S57-S11');
  assert.equal(resolveSignalEvidenceSampleId({ [SIGNAL_SAMPLE_ENV]: ' S57-OBS ' }), 'S57-OBS');
  assert.equal(resolveSignalEvidenceSampleId({ [SIGNAL_SAMPLE_ENV]: 'S57-UNKNOWN' }), DEFAULT_SIGNAL_SAMPLE_ID);
});

test('会话只读：evidence() 每次返回同一记录，样本目录不被改写', () => {
  const session = new SignalEvidenceSession({ sampleId: 'S57-FROZEN-OWNER' });
  const first = session.evidence();
  const second = session.evidence();
  assert.equal(first, second, '会话只持有同一份记录，不做深拷贝或改写');
  assert.equal(first.record_id, 'S57-FROZEN-OWNER');
  assert.equal(JSON.stringify(SIGNAL_EVIDENCE_SAMPLES), CATALOG_BEFORE, '构造与读取不得改动样本目录');
});
