/**
 * 策略 B 信号证据只读会话（REQ-T4-03 / 实现契约 v1 §4）。
 *
 * 口径：
 * - 只做**样本查找与返回**：构造时按 `TRADEKEEL_SIGNAL_SAMPLE` 选中固定样本，之后每次
 *   `evidence()` 返回同一份只读记录；不写状态、不发请求、不读文件。
 * - `TRADEKEEL_SIGNAL_SAMPLE` 缺省为 `S57-S16`；未知值回落缺省样本，不抛错。
 * - 渲染进程不读环境变量、不持有路径；样本选择只发生在这里。
 */

import { DEFAULT_SIGNAL_SAMPLE_ID, findSignalEvidenceSample } from '../trade/signal-evidence-catalog';
import type { SignalEvidenceRecord } from '../trade/signal-evidence-contract';

/** 环境变量名：固定样本选择入口（只选样本，不改样本内 `parameter_status`）。 */
export const SIGNAL_SAMPLE_ENV = 'TRADEKEEL_SIGNAL_SAMPLE';

/** IPC 层用到的会话能力（主进程实现，渲染进程不可见）。 */
export interface SignalEvidenceSessionPort {
  evidence(): SignalEvidenceRecord;
}

export interface SignalEvidenceSessionOptions {
  /** 显式样本 id；缺省或未知值回落到 `DEFAULT_SIGNAL_SAMPLE_ID`。 */
  readonly sampleId?: string;
}

export class SignalEvidenceSession implements SignalEvidenceSessionPort {
  /** 实际选中的 `record_id`（已知或回落后的缺省值）。 */
  readonly sampleId: string;

  private readonly record: SignalEvidenceRecord;

  constructor(options: SignalEvidenceSessionOptions = {}) {
    this.record = findSignalEvidenceSample(options.sampleId);
    this.sampleId = this.record.record_id;
  }

  /** 只读返回选中的固定样本记录（同一对象，不做深拷贝与改写）。 */
  evidence(): SignalEvidenceRecord {
    return this.record;
  }
}

/**
 * 解析 `TRADEKEEL_SIGNAL_SAMPLE`：缺省 / 空白 → 缺省样本 id；未知值 → 缺省样本 id。
 * 永不抛错；返回值一定是 `SIGNAL_EVIDENCE_SAMPLES` 里存在的 `record_id`。
 */
export function resolveSignalEvidenceSampleId(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env[SIGNAL_SAMPLE_ENV];
  if (typeof raw !== 'string' || raw.trim() === '') {
    return DEFAULT_SIGNAL_SAMPLE_ID;
  }
  return findSignalEvidenceSample(raw.trim()).record_id;
}
