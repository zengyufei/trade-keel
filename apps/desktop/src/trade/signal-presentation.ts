/**
 * 策略 B 信号证据的展示派生与文案词典（REQ-T4-03 / 实现契约 v1.1 §6）。
 *
 * 口径：
 * - 纯 TypeScript：只 import `./signal-evidence-contract` 与 `./strategy-b-v01` 的**类型**；
 *   不读环境变量、时钟、文件或网络，不发起任何请求。
 * - 派生是单一纯函数：`deriveSignalVerdict(record)` 按契约 §6.1 固定优先级先命中先定；
 *   渲染层只消费结果，不再自行判定。
 * - 冻结态单点派生：`deriveFreezeState(status)` fail closed（缺失 / 未知 / 矛盾一律按未冻结），
 *   横幅与版本条徽章同源。
 * - 缺项判定集中在 `isMissing()`：null / undefined / 空串 / 非有限 number → 缺项；
 *   绝不把 0 当缺项、绝不把缺项当 0。
 * - 中文释义为设计拟译（契约 G-05）；界面始终以码原文为主，中文为辅。
 */

import type {
  SignalEvidenceRecord,
  SignalObservationView,
} from './signal-evidence-contract';
import type {
  BDecisionReason,
  BInvalidationType,
  BReplayState,
  BSignalGrade,
  BZoneEvidence,
} from './strategy-b-v01';

/** 展示层参数状态：直接取读记录输出里的字段类型，避免额外依赖参数模块。 */
type ParameterStatus = SignalEvidenceRecord['output']['parameter_status'];

/** 关键位来源（`BZoneEvidence['source']`，值来自参数模块类型）。 */
type ZoneSource = BZoneEvidence['source'];

/* -------------------------------------------------------------------------- */
/* 固定文案（契约 §6.3 / 设计 §9.3）                                            */
/* -------------------------------------------------------------------------- */

export const READONLY_DECLARATION = '只读记录 · 展示层不替代后端准入与冻结门';
export const RESEARCH_SNAPSHOT_BANNER =
  '研究快照 · 未冻结 — 仅用于研究核对，不构成入场依据。参数值未经 owner 冻结（Q3）。';
export const FROZEN_BANNER =
  '参数版本：owner 已确认 · 已冻结 — 引用 owner_decision_ref。界面仍为只读记录，不替代后端准入。';
export const FREEZE_UNKNOWN_BANNER = '冻结状态未知 — 按未冻结展示，不构成入场依据。';
export const REFERENCE_POSITION_NOTE = '规则参考位，非收益承诺';
export const AUXILIARY_NOTE = '辅助 · 不单独构成入场条件';
export const INVALIDATION_NOTE = '失效是规则内的时间/条件终止，不是风险拒单（§9.2）。';
export const DECISION_REASONS_TITLE = '过程 / 决策原因（汇总 · 非拒单 · 非当前状态判定）';
export const RULE_TRACE_TITLE = '规则流水（只读原文 · 非拒单码）';
export const REJECTION_TITLE = '拒单原因（领域码 · §9.2）';
export const INVALIDATION_TITLE = '失效原因（过程原因 · 非拒单）';
export const NOT_RUN_TITLE = '回放未运行原因';
export const SAME_BAR_TITLE = '同根结算顺序标记（非领域码）';
export const MISSING_LABEL = '缺项 · 不可计算';
export const MISSING_REASON = '数据不足或不可计算';
export const OBSERVATION_UNAVAILABLE = '不可计算（后端尚未提供）';
export const NO_SIGNAL_NOTE = '尚无已成立的信号记录（signal 为空）';
export const NO_REFERENCE_TEXT = '未提供决定引用';
export const UNKNOWN_CODE_LABEL = '（未收录 · 仍为拒单）';
export const TRIGGER_PERCENT_TEXT = '23.6%';

/* -------------------------------------------------------------------------- */
/* 词典（契约 §6.3 / 设计附录 A、B、§9.2）                                      */
/* -------------------------------------------------------------------------- */

export type RejectionGroup = '风险' | '权限·范围' | '时间·数据' | '执行';

export interface RejectionLabel {
  readonly group: RejectionGroup;
  readonly label: string;
  /** true = 文档原句释义（附录 A 带 `*`）；false = 设计拟译。 */
  readonly docQuote: boolean;
}

/** 29 个领域拒单码（`t2-execution-contract.md §9.2` 全量；键集合由测试冻结）。 */
export const REJECTION_LABELS = {
  // 风险（14）
  risk_trade_limit: { group: '风险', label: '单笔交易风险上限', docQuote: false },
  risk_total_limit: { group: '风险', label: '总风险上限', docQuote: false },
  risk_daily_stop: { group: '风险', label: '当日停止交易', docQuote: false },
  risk_weekly_stop: { group: '风险', label: '当周停止交易', docQuote: false },
  risk_drawdown_stop: { group: '风险', label: '回撤止损触发', docQuote: false },
  risk_trading_disarmed: { group: '风险', label: '交易未启用（未 arm）', docQuote: true },
  risk_stop_too_wide: { group: '风险', label: '止损距离过宽', docQuote: true },
  risk_stop_direction_invalid: { group: '风险', label: '止损在错误一侧', docQuote: true },
  risk_leverage_unsupported: { group: '风险', label: '不支持的杠杆', docQuote: true },
  risk_user_limit: { group: '风险', label: '用户限额', docQuote: true },
  risk_below_min_qty: { group: '风险', label: '低于最小下单数量', docQuote: false },
  risk_insufficient_balance: { group: '风险', label: '可用余额不足', docQuote: false },
  risk_budget_exhausted: { group: '风险', label: '风险预算已耗尽', docQuote: false },
  risk_unknown_position: { group: '风险', label: '未知持仓', docQuote: false },
  // 权限 / 范围（3）
  whitelist_denied: { group: '权限·范围', label: '白名单拒绝', docQuote: true },
  product_unauthorized: { group: '权限·范围', label: '产品未授权', docQuote: true },
  short_not_supported: { group: '权限·范围', label: '不支持做空', docQuote: false },
  // 时间 / 数据（4）
  time_window_blocked: { group: '时间·数据', label: '时间窗口受限', docQuote: false },
  stale_market_data: { group: '时间·数据', label: '行情过期', docQuote: false },
  data_gap: { group: '时间·数据', label: '数据缺口', docQuote: false },
  instrument_incomplete: { group: '时间·数据', label: '交易规则信息不完整', docQuote: true },
  // 执行（8）
  duplicate_intent: { group: '执行', label: '重复意图', docQuote: false },
  intent_expired: { group: '执行', label: '意图过期（触发收盘到提交 ≥ 30 秒）', docQuote: true },
  setup_expired: { group: '执行', label: 'setup 到期（第 13 根 5m 未触发）', docQuote: true },
  unknown_state_reconcile_required: { group: '执行', label: '状态未知，需对账', docQuote: true },
  protection_unconfirmed: { group: '执行', label: '保护单未确认', docQuote: true },
  exchange_rejected: { group: '执行', label: '交易所拒绝', docQuote: false },
  trade_state_conflict: { group: '执行', label: '交易状态冲突', docQuote: true },
  trade_position_conflict: { group: '执行', label: '持仓冲突', docQuote: true },
} as const satisfies Readonly<Record<string, RejectionLabel>>;

/** 特殊口径注记（设计 §4.2 五句；未知码的注记并进 fallback 标签）。 */
export const REJECTION_NOTES: Readonly<Record<string, string>> = Object.freeze({
  intent_expired: '仅表示触发收盘到提交 ≥ 30 秒',
  setup_expired: '仅表示 setup 在第 13 根 5m 未触发即到期',
  protection_unconfirmed: '保护覆盖未确认（uncovered_quantity > 0）',
  unknown_state_reconcile_required: '状态未知，需对账',
});

/** 12 个过程 / 决策原因（设计附录 B；全部为拟译）。 */
export const DECISION_REASON_LABELS = {
  observable_only: '仅观察·无交易执行',
  no_key_zone_touch: '未触及关键区',
  no_confirmed_extreme_in_key_zone: '关键区内无已确认极值',
  no_macd_divergence: '无 MACD 背离（硬条件）',
  rsi_divergence_absent: '无 RSI 背离（辅助）',
  volume_weakening_absent: '无量能走弱（辅助）',
  waiting_trigger: '等待触发',
  triggered: '已触发',
  invalidated_new_extreme: '失效：出现新极值',
  invalidated_left_key_zone: '失效：收盘离开关键区',
  invalidated_wait_timeout: '失效：等待超时',
  superseded_by_newer_setup: '被更新的 setup 取代',
} as const satisfies Readonly<Record<BDecisionReason, string>>;

/** 7 个回放状态（设计 §9.2）。 */
export const STATE_LABELS = {
  waiting_trigger: '等待触发',
  triggered: '已触发',
  entry_reconciled: '已触发·入场已对账',
  managing_position: '持仓管理中',
  completed: '已完成',
  invalidated: '已失效',
  ended: '已结束',
} as const satisfies Readonly<Record<BReplayState, string>>;

/** 4 个信号等级（设计 §9.2；不得写成评分或强弱）。 */
export const GRADE_LABELS = {
  macd_only: '硬条件 MACD（无辅助确认）',
  macd_plus_rsi: 'MACD + RSI 背离',
  macd_plus_volume: 'MACD + 量能走弱',
  macd_plus_rsi_volume: 'MACD + RSI 背离 + 量能走弱',
} as const satisfies Readonly<Record<BSignalGrade, string>>;

/** 3 个失效类型（设计 §4.4）。 */
export const INVALIDATION_LABELS = {
  invalidated_new_extreme: '出现新极值',
  invalidated_left_key_zone: '收盘离开关键区（超过 1×ATR(14,1h)）',
  invalidated_wait_timeout: '等待超时（12 根 5m 内未触发）',
} as const satisfies Readonly<Record<BInvalidationType, string>>;

/** 4 个关键位来源（设计 §9.2）。 */
export const ZONE_SOURCE_LABELS = {
  confirmed_swing_high: '已确认摆动高点',
  confirmed_swing_low: '已确认摆动低点',
  previous_utc_day_high: '前一 UTC 日高点',
  previous_utc_day_low: '前一 UTC 日低点',
} as const satisfies Readonly<Record<ZoneSource, string>>;

export const DIRECTION_LABELS = {
  long: '做多',
  short: '做空',
} as const;

export const DIVERGENCE_LABELS = {
  bottom: '底背离',
  top: '顶背离',
} as const;

export interface RejectionDescriptor {
  readonly code: string;
  readonly group: RejectionGroup | '未收录';
  readonly label: string;
  readonly docQuote: boolean;
  readonly note: string | null;
  readonly unknown: boolean;
}

/** 查拒单码中文名；未知码按契约固定文案 fallback，不隐藏、不臆造。 */
export function describeRejection(code: string): RejectionDescriptor {
  const entry = (REJECTION_LABELS as Readonly<Record<string, RejectionLabel>>)[code];
  if (entry === undefined) {
    return {
      code,
      group: '未收录',
      label: `未知领域码 \`${code}\`${UNKNOWN_CODE_LABEL}`,
      docQuote: false,
      note: null,
      unknown: true,
    };
  }
  return {
    code,
    group: entry.group,
    label: entry.label,
    docQuote: entry.docQuote,
    note: REJECTION_NOTES[code] ?? null,
    unknown: false,
  };
}

/** 决策原因中文；未收录值显示码原文，不翻译、不丢。 */
export function describeDecisionReason(code: string): string {
  const entry = (DECISION_REASON_LABELS as Readonly<Record<string, string>>)[code];
  return entry ?? code;
}

/** 状态中文；未识别值显示原文。 */
export function describeState(state: string): string {
  const entry = (STATE_LABELS as Readonly<Record<string, string>>)[state];
  return entry ?? state;
}

/** 失效类型中文；未识别值显示原文。 */
export function describeInvalidationType(value: string): string {
  const entry = (INVALIDATION_LABELS as Readonly<Record<string, string>>)[value];
  return entry ?? value;
}

/** 关键位来源中文；未识别值显示原文。 */
export function describeZoneSource(source: string): string {
  const entry = (ZONE_SOURCE_LABELS as Readonly<Record<string, string>>)[source];
  return entry ?? source;
}

/** 方向中文；未知值返回 null（调用方自行决定缺项文案）。 */
export function describeDirection(value: string | null | undefined): string | null {
  if (value === 'long' || value === 'short') {
    return DIRECTION_LABELS[value];
  }
  return null;
}

/** 背离方向中文；未知值显示原文。 */
export function describeDivergence(value: string): string {
  return (DIVERGENCE_LABELS as Readonly<Record<string, string>>)[value] ?? value;
}

/* -------------------------------------------------------------------------- */
/* 缺项与格式                                                                  */
/* -------------------------------------------------------------------------- */

/** 缺项判定：null / undefined / 空串 / 非有限 number → 缺项；0 与 false 不是缺项。 */
export function isMissing(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim() === '';
  }
  if (typeof value === 'number') {
    return !Number.isFinite(value);
  }
  return false;
}

/** 缺项单元固定文案；正常值原样返回。 */
export function displayValue(value: string | number | null | undefined): string {
  if (isMissing(value)) {
    return `${MISSING_LABEL} · ${MISSING_REASON}`;
  }
  return String(value);
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

/**
 * UTC 时间显示：`YYYY-MM-DD HH:mm UTC`；秒非零时补 `:ss`。
 * 无法解析时返回 null（调用方按缺项处理），不做本地时区转换。
 */
export function formatUtcTime(value: string | null | undefined): string | null {
  if (isMissing(value)) {
    return null;
  }
  const parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed)) {
    return null;
  }
  const date = new Date(parsed);
  const base =
    `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ` +
    `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
  return date.getUTCSeconds() === 0 ? `${base} UTC` : `${base}:${pad2(date.getUTCSeconds())} UTC`;
}

/** 浮点数展示 4 位小数（DIF / RSI / 百分比距离）；缺项返回 null。 */
export function formatFloat4(value: number | null | undefined): string | null {
  if (isMissing(value) || typeof value !== 'number') {
    return null;
  }
  return value.toFixed(4);
}

/** 距离百分比：后端给的原串即数值本身，4 位小数照显，个别精度不动。 */
export function formatRatioPercent(value: string | null | undefined): string | null {
  if (isMissing(value)) {
    return null;
  }
  return `${String(value)}%`;
}

/* -------------------------------------------------------------------------- */
/* 冻结态派生（契约 §6.2）                                                     */
/* -------------------------------------------------------------------------- */

export type FreezeVariant = 'frozen' | 'pending' | 'unknown';
export type FreezeDataState = 'owner_confirmed' | 'research_baseline_not_frozen';
export type ReferenceKind = 'none' | 'url' | 'text';

export interface FreezeStateResult {
  readonly dataState: FreezeDataState;
  readonly variant: FreezeVariant;
  readonly badge: string;
  readonly banner: string;
  readonly refText: string;
  readonly refKind: ReferenceKind;
}

/** 只判断协议前缀，不拼 URL；字面量不出现 `://`。 */
const HTTP_PREFIX = /^https?:/;

function describeReference(
  ref: string | null | undefined,
): { readonly refText: string; readonly refKind: ReferenceKind } {
  if (isMissing(ref) || typeof ref !== 'string') {
    return { refText: NO_REFERENCE_TEXT, refKind: 'none' };
  }
  return { refText: ref, refKind: HTTP_PREFIX.test(ref) ? 'url' : 'text' };
}

/**
 * 唯一冻结态派生：`owner_confirmed && frozen===true` → 已冻结；
 * `pending_owner_decision && frozen===false` → 未冻结；其余（缺失 / 未知 / 矛盾）fail closed。
 */
export function deriveFreezeState(status?: ParameterStatus): FreezeStateResult {
  if (status !== null && typeof status === 'object') {
    const reference = describeReference(status.owner_decision_ref);
    if (status.state === 'owner_confirmed' && status.frozen === true) {
      return {
        dataState: 'owner_confirmed',
        variant: 'frozen',
        badge: 'owner 已确认 · 已冻结',
        banner: FROZEN_BANNER,
        ...reference,
      };
    }
    if (status.state === 'pending_owner_decision' && status.frozen === false) {
      return {
        dataState: 'research_baseline_not_frozen',
        variant: 'pending',
        badge: '研究快照 · 未冻结',
        banner: RESEARCH_SNAPSHOT_BANNER,
        ...reference,
      };
    }
  }
  return {
    dataState: 'research_baseline_not_frozen',
    variant: 'unknown',
    badge: '冻结状态未知 · 按未冻结',
    banner: FREEZE_UNKNOWN_BANNER,
    refText: NO_REFERENCE_TEXT,
    refKind: 'none',
  };
}

/* -------------------------------------------------------------------------- */
/* 结论派生（契约 §6.1）                                                       */
/* -------------------------------------------------------------------------- */

export type SignalVerdict =
  | 'rejected'
  | 'established'
  | 'invalidated'
  | 'waiting'
  | 'not_run'
  | 'unknown';

export type VerdictTone = 'ok' | 'bad' | 'warn' | 'idle';

export interface SignalVerdictResult {
  readonly verdict: SignalVerdict;
  readonly headline: string;
  readonly subline: string;
  readonly tone: VerdictTone;
  /** 结构防御 / 硬条件冲突时的顶部提示行；正常结论不返回该字段。 */
  readonly inconsistency?: string;
}

const STRUCTURAL_CONFLICT =
  '数据不一致：等待观测与回放状态冲突，按未成立展示';
const SIGNAL_CONFLICT =
  '数据不一致：信号记录与硬条件结论冲突，按未成立展示';

function otherReasonText(reasons: readonly string[], exclude?: string): string {
  const rest = reasons.filter(reason => reason !== exclude);
  if (rest.length === 0) {
    return '暂无其他原因';
  }
  return rest.map(reason => describeDecisionReason(reason)).join('，');
}

function triggeredTimeText(value: string): string {
  return formatUtcTime(value) ?? value;
}

/** 等待态副行：其余过程原因 + 证据齐备时的时效说明（契约 §6.1 第 4 条）。 */
function waitingSubline(observation: SignalObservationView | null, reasons: readonly string[]): string {
  const evidenceReady = observation?.macd_divergence?.satisfied === true;
  const base = otherReasonText(reasons);
  if (!evidenceReady) {
    return base;
  }
  const suffix = '确认后第 1–12 根 5m 内仅收盘穿越有效；未触发前不可入场。';
  return base === '暂无其他原因' ? suffix : `${base}；${suffix}`;
}

/**
 * 结论派生：顺序固定、先命中先定（契约 §6.1 的 0–6）。
 * `decision_reasons` 永不参与「已满足 / 未满足」判定，只作 R3 汇总。
 */
export function deriveSignalVerdict(record: SignalEvidenceRecord): SignalVerdictResult {
  const output = record.output;
  const signal = output.signal;

  // 0. 结构防御：观测视图只允许出现在等待态。
  if (record.observation !== null && (signal !== null || output.state !== 'waiting_trigger')) {
    return {
      verdict: 'unknown',
      headline: '状态未知（按未成立展示）',
      subline: '输出字段不完整或状态未识别',
      tone: 'idle',
      inconsistency: STRUCTURAL_CONFLICT,
    };
  }

  // 1. 领域拒单码优先于一切「已触发」结论。
  if (output.rejection_reason !== null) {
    const rejection = describeRejection(output.rejection_reason);
    return {
      verdict: 'rejected',
      headline: `已拒绝：${rejection.label}`,
      subline: `领域拒单码 \`${rejection.code}\` · §9.2 ${rejection.group}`,
      tone: 'bad',
    };
  }

  // 2. signal 存在：硬条件不达成或缺失 → 冲突兜底；否则成立。
  if (signal !== null) {
    if (signal.macd_divergence === null || signal.macd_divergence === undefined ||
      signal.macd_divergence.satisfied !== true) {
      return {
        verdict: 'unknown',
        headline: '状态未知（按未成立展示）',
        subline: '输出字段不完整或状态未识别',
        tone: 'idle',
        inconsistency: SIGNAL_CONFLICT,
      };
    }
    const stateText = describeState(output.state);
    const base = `${stateText} · 触发收盘 ${triggeredTimeText(signal.trigger_close_time)}`;
    const subline =
      output.conclusion === 'NOT RUN'
        ? `${base} · 回放未运行：${output.not_run_reasons.join('; ')}`
        : base;
    return {
      verdict: 'established',
      headline: '满足入场条件：已触发',
      subline,
      tone: 'ok',
    };
  }

  // 3. 失效（过程终止，非拒单）。
  if (output.state === 'invalidated' || output.invalidation !== null) {
    const invalidation = output.invalidation;
    if (invalidation === null) {
      return {
        verdict: 'invalidated',
        headline: '已失效（非拒单）：失效类型未记录',
        subline: '失效记录缺失',
        tone: 'idle',
      };
    }
    return {
      verdict: 'invalidated',
      headline: `已失效（非拒单）：${describeInvalidationType(invalidation.type)}`,
      subline: `${triggeredTimeText(invalidation.time)} · bar ${
        triggeredTimeText(invalidation.bar)
      } · 根序号 ${invalidation.bar_index}`,
      tone: 'idle',
    };
  }

  // 4. 等待触发：三种主句（硬条件未满足 / 证据齐备 / 其他）。
  if (output.state === 'waiting_trigger') {
    const reasons = output.decision_reasons;
    if (reasons.includes('no_macd_divergence')) {
      return {
        verdict: 'waiting',
        headline: '未成立 · 无 MACD 背离（硬条件未满足）→ 不可入场',
        subline: otherReasonText(reasons, 'no_macd_divergence'),
        tone: 'warn',
      };
    }
    if (record.observation?.macd_divergence?.satisfied === true) {
      return {
        verdict: 'waiting',
        headline: '等待触发：证据齐备，待收盘穿越 23.6% 阈值（不可提前入场）',
        subline: waitingSubline(record.observation, reasons),
        tone: 'warn',
      };
    }
    return {
      verdict: 'waiting',
      headline: '尚未成立：等待中',
      subline: waitingSubline(record.observation, reasons),
      tone: 'warn',
    };
  }

  // 5. 回放未运行。
  if (output.conclusion === 'NOT RUN') {
    return {
      verdict: 'not_run',
      headline: '未运行：无信号结论',
      subline:
        output.not_run_reasons.length > 0
          ? output.not_run_reasons.join('; ')
          : '未提供未运行原因',
      tone: 'idle',
    };
  }

  // 6. 其他。
  return {
    verdict: 'unknown',
    headline: '状态未知（按未成立展示）',
    subline: '输出字段不完整或状态未识别',
    tone: 'idle',
  };
}
