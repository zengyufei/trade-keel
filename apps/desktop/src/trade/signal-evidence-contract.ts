import type {
  BExtremeEvidence,
  BInvalidation,
  BMacdDivergenceEvidence,
  BRsiDivergenceEvidence,
  BSignal,
  BVolumeWeaknessEvidence,
  BZoneEvidence,
  StrategyBReplayOutput,
} from './strategy-b-v01';
import type { StrategyBParameterStatus } from './strategy-b-params';

/** 读记录里的回放输出：与 StrategyBReplayOutput 逐字段相同，仅允许 parameter_status 缺失。 */
export type SignalEvidenceOutput = Omit<StrategyBReplayOutput, 'parameter_status'> & {
  readonly parameter_status: StrategyBParameterStatus | null;
};

/** 等待态观测视图（G-01）。仅等待态允许非 null；每个字段都可以为 null → 缺项。 */
export interface SignalObservationView {
  readonly setup_confirm_time: string | null;
  readonly direction: 'long' | 'short' | null;
  readonly zone: BZoneEvidence | null;
  readonly previous_extreme: BExtremeEvidence | null;
  readonly new_extreme: BExtremeEvidence | null;
  readonly macd_divergence: BMacdDivergenceEvidence | null;
  readonly rsi_divergence: BRsiDivergenceEvidence | null;
  readonly volume_weakening: BVolumeWeaknessEvidence | null;
  readonly fib_anchor_a: string | null;
  readonly fib_anchor_b: string | null;
  readonly fib_range: string | null;
  readonly trigger_threshold: string | null;
  readonly current_bar_open_time: string | null;
  readonly current_close: string | null;
  readonly distance_to_trigger: string | null;
  readonly distance_ratio: string | null;
  readonly wait_bar_index: number | null;
  readonly wait_max_5m_bars: number | null;
  readonly remaining_bars: number | null;
  readonly expires_at: string | null;
}

/** 宿主上下文（G-02）：标的/周期由宿主注入，不从输出字段猜。 */
export interface SignalEvidenceContext {
  readonly instId: string | null;
  readonly bar: string | null;
  readonly instrument_provenance: 'synthetic_fixture' | 'market_data';
  readonly kline_jump: 'preview_only' | 'disabled';
}

/** IPC 返回的唯一载荷。output 原样透传，不裁剪、不聚合、不改写。 */
export interface SignalEvidenceRecord {
  /** 固定样本档案标识，如 'S57-S16'；用于区分 sample_id 相同的样本。 */
  readonly record_id: string;
  readonly output: SignalEvidenceOutput;
  readonly observation: SignalObservationView | null;
  readonly context: SignalEvidenceContext;
}
