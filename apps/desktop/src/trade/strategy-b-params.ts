/**
 * 策略 B v0.1 不可变研究参数快照与 owner 决策门（REQ-T4-01 / 契约 §1）。
 *
 * 本模块是纯 TypeScript：不读环境变量、时钟、文件或网络；参数对象冻结后
 * 不能被夹具、IPC 或运行时覆盖。所有数值仍是「研究快照·未冻结」，
 * 不得由代码自动标记为已批准或已冻结。
 */

import { sha256Hex } from './protection';

export const STRATEGY_B_RULE_VERSION = 'B-v0.1';
export const STRATEGY_B_SEMANTICS_VERSION = 'B-v0.1-contract-v1';

export type StrategyBKeyZoneTimeframe = '1h' | '1d';

export type StrategyBKeyZoneSource =
  | 'confirmed_swing_high'
  | 'confirmed_swing_low'
  | 'previous_utc_day_high'
  | 'previous_utc_day_low';

export interface StrategyBParams {
  readonly key_zone_timeframes: readonly StrategyBKeyZoneTimeframe[];
  readonly key_zone_sources: readonly StrategyBKeyZoneSource[];
  readonly swing_left_bars: 3;
  readonly swing_right_bars: 3;
  readonly swing_strict: true;
  readonly key_zone_atr_bar: '1h';
  readonly key_zone_atr_period: 14;
  readonly key_zone_width_atr_multiple: '0.25';
  readonly entry_bar: '5m';
  readonly macd_fast: 12;
  readonly macd_slow: 26;
  readonly macd_signal: 9;
  readonly rsi_period: 14;
  readonly volume_lookback_bars: 20;
  readonly volume_median_ratio: '0.9';
  readonly fib_trigger_ratio: '0.236';
  readonly fib_first_target_ratio: '0.382';
  readonly fib_final_target_ratio: '0.667';
  readonly invalidation_new_extreme: true;
  readonly invalidation_zone_leave_atr_multiple: '1';
  readonly wait_max_5m_bars: 12;
  readonly stop_atr_bar: '5m';
  readonly stop_atr_period: 14;
  readonly stop_atr_multiple: '0.2';
  readonly max_stop_distance_ratio: '0.01';
  readonly default_risk_per_trade_rate: '0.005';
  readonly first_target_reduce_fraction: '0.5';
  readonly trailing_swing_bars_left: 3;
  readonly trailing_swing_bars_right: 3;
  readonly trailing_atr_multiple: '0.2';
  readonly breakeven_after_first_target: true;
  readonly max_holding_bars: null;
}

const KEY_ZONE_TIMEFRAMES: readonly StrategyBKeyZoneTimeframe[] = Object.freeze(['1h', '1d']);
const KEY_ZONE_SOURCES: readonly StrategyBKeyZoneSource[] = Object.freeze([
  'confirmed_swing_high',
  'confirmed_swing_low',
  'previous_utc_day_high',
  'previous_utc_day_low',
]);

/**
 * 源文 §3.2 的「首版回测基线 v0.1」研究参数（非已验证优势、未冻结）。
 *
 * 键顺序固定；嵌套数组也冻结，防止调用方就地改写。
 */
export const STRATEGY_B_RESEARCH_PARAMS_V01: Readonly<StrategyBParams> = Object.freeze({
  key_zone_timeframes: KEY_ZONE_TIMEFRAMES,
  key_zone_sources: KEY_ZONE_SOURCES,
  swing_left_bars: 3,
  swing_right_bars: 3,
  swing_strict: true,
  key_zone_atr_bar: '1h',
  key_zone_atr_period: 14,
  key_zone_width_atr_multiple: '0.25',
  entry_bar: '5m',
  macd_fast: 12,
  macd_slow: 26,
  macd_signal: 9,
  rsi_period: 14,
  volume_lookback_bars: 20,
  volume_median_ratio: '0.9',
  fib_trigger_ratio: '0.236',
  fib_first_target_ratio: '0.382',
  fib_final_target_ratio: '0.667',
  invalidation_new_extreme: true,
  invalidation_zone_leave_atr_multiple: '1',
  wait_max_5m_bars: 12,
  stop_atr_bar: '5m',
  stop_atr_period: 14,
  stop_atr_multiple: '0.2',
  max_stop_distance_ratio: '0.01',
  default_risk_per_trade_rate: '0.005',
  first_target_reduce_fraction: '0.5',
  trailing_swing_bars_left: 3,
  trailing_swing_bars_right: 3,
  trailing_atr_multiple: '0.2',
  breakeven_after_first_target: true,
  max_holding_bars: null,
});

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => canonicalize(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

/** 递归按键名升序、无额外空白的 JSON（快照 id 的唯一序列化口径）。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** 由语义版本与参数对象计算版本化快照 id。 */
export function computeStrategyBSnapshotId(
  params: Readonly<StrategyBParams> = STRATEGY_B_RESEARCH_PARAMS_V01,
  semanticsVersion: string = STRATEGY_B_SEMANTICS_VERSION,
): string {
  const digest = sha256Hex(canonicalJson({ semantics: semanticsVersion, params }));
  return `B-v0.1-research-${digest.slice(0, 16)}`;
}

export const STRATEGY_B_SNAPSHOT_ID = computeStrategyBSnapshotId();

export type StrategyBParameterState = 'pending_owner_decision' | 'owner_confirmed';

export interface StrategyBParameterStatus {
  readonly state: StrategyBParameterState;
  readonly frozen: boolean;
  readonly owner_decision_ref: string | null;
}

/** 产品回放默认恒为研究快照；不得由实现自动升级为 frozen。 */
export const STRATEGY_B_PARAMETER_STATUS: Readonly<StrategyBParameterStatus> = Object.freeze({
  state: 'pending_owner_decision',
  frozen: false,
  owner_decision_ref: null,
});

export interface StrategyBOwnerDecisionRecord {
  readonly status?: unknown;
  readonly decision_owner?: unknown;
  readonly decided_at?: unknown;
  readonly approved_snapshot_id?: unknown;
  readonly approved_rule_version?: unknown;
  readonly approval_of_values?: unknown;
  readonly binding_samples?: unknown;
  readonly decision_ref?: unknown;
}

export interface OwnerDecisionEvaluation {
  readonly state: StrategyBParameterState;
  readonly frozen: boolean;
  readonly missing: readonly string[];
  readonly mismatch: readonly string[];
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * 纯函数 owner 决定门（fail closed）。
 *
 * 只有明确引用 owner 书面决定、六项决策字段齐全、快照 id 与规则版本完全
 * 匹配且批准本快照实际值时，才返回 `owner_confirmed`；否则一律保持
 * `pending_owner_decision` 且 `frozen=false`。测试通过本身不算 owner 决定。
 */
export function evaluateOwnerDecision(
  record: unknown,
  snapshotId: string,
): OwnerDecisionEvaluation {
  const missing: string[] = [];
  const mismatch: string[] = [];
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return {
      state: 'pending_owner_decision',
      frozen: false,
      missing: [
        'status',
        'decision_owner',
        'decided_at',
        'approved_snapshot_id',
        'approved_rule_version',
        'approval_of_values',
        'binding_samples',
        'decision_ref',
      ],
      mismatch,
    };
  }
  const input = record as StrategyBOwnerDecisionRecord;

  if (input.status !== 'owner_confirmed') {
    if (input.status === undefined || input.status === null) {
      missing.push('status');
    } else {
      mismatch.push('status');
    }
  }
  if (!nonEmptyString(input.decision_owner)) missing.push('decision_owner');
  if (!nonEmptyString(input.decided_at)) missing.push('decided_at');
  if (!nonEmptyString(input.approved_snapshot_id)) {
    missing.push('approved_snapshot_id');
  } else if (input.approved_snapshot_id !== snapshotId) {
    mismatch.push('approved_snapshot_id');
  }
  if (!nonEmptyString(input.approved_rule_version)) {
    missing.push('approved_rule_version');
  } else if (input.approved_rule_version !== STRATEGY_B_RULE_VERSION) {
    mismatch.push('approved_rule_version');
  }
  if (input.approval_of_values === undefined || input.approval_of_values === null) {
    missing.push('approval_of_values');
  } else if (input.approval_of_values !== true) {
    mismatch.push('approval_of_values');
  }
  if (
    !Array.isArray(input.binding_samples) ||
    input.binding_samples.length === 0 ||
    input.binding_samples.some(sample => !nonEmptyString(sample))
  ) {
    missing.push('binding_samples');
  }
  if (!nonEmptyString(input.decision_ref)) missing.push('decision_ref');
  // 冻结状态只能由本函数推导；owner 记录自称 frozen 一律 fail closed。
  if (Object.prototype.hasOwnProperty.call(input, 'frozen')) {
    mismatch.push('frozen');
  }

  if (missing.length > 0 || mismatch.length > 0) {
    return {
      state: 'pending_owner_decision',
      frozen: false,
      missing,
      mismatch,
    };
  }
  return {
    state: 'owner_confirmed',
    frozen: true,
    missing: [],
    mismatch: [],
  };
}
