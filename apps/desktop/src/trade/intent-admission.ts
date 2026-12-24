/**
 * 意图准入判定（REQ-T6-02 / #60）：**手动与策略 A/B 共用的唯一纯判定入口**。
 *
 * 判定单元只回答「这一次意图能否获准」，自身不持有连接器、不写订单、
 * 不预留/释放预算、不改阈值、不改配置。唯一的预期副作用是**一条脱敏的判定事件**
 * （拒绝时为契约 §9.1 的 `risk.reject` 审计事件）。
 *
 * 判定顺序固定（第一个失败闸门的码就是唯一对外可见的拒绝码）：
 *
 * 1. 输入形态与版本：意图字段形态、快照来源/schema、配置版本；
 * 2. 增风险类的状态：账户 / 持仓 / 待入场风险 / 配置必须是 `known` 且新鲜；
 * 3. 授权白名单：只读复用 #35 的 `InstrumentAuthorization`（以端口注入）；
 * 4. 时间窗：只读复用 #38 的 `calculateSchedule`；
 * 5. 预算：只读复用 #34 的 `checkBudgetAvailability`；
 * 6. 风险阈值：arm 闸门（`risk_trading_disarmed`）+ 只读复用 #34 的 `evaluateAccountRisk`；
 * 7. 保护覆盖（#62 契约 §3）：**只对 `increase_risk` 类生效**——快照里的保护覆盖事实
 *    缺字段 / 不可核实 → `unknown_state_reconcile_required`；覆盖缺口 > 0 →
 *    `protection_unconfirmed`。该闸门排在既有闸门之后，既有判定顺序与既有拒绝码语义不变。
 *
 * 减仓 / 平仓 / 撤单属于「降风险或撤单」类：不被开仓的白名单、时间窗、预算与
 * 新增风险阈值闸门阻塞，但必须证明方向确实不扩大敞口（reduce-only、方向与持仓相反、
 * 数量不超过现有持仓、快照新鲜）。方向无法可靠判定时按「增风险」处理并 fail closed。
 *
 * 契约口径：拒绝码只发 `docs/architecture/t2-execution-contract.md` §9.2 已有领域码
 * （以及 §9.2.1 的参数层码 `trade_invalid_argument`），不新增同义拼写；阈值与判定口径
 * 全部来自 #34 的权威实现，本模块不定义、不复制、不重算任何阈值。
 */

import {
  calculateAccountRiskBase,
  evaluateAccountRisk,
  normalizeHaltFlags,
  riskReference,
  riskTime,
  type AccountRiskRejection,
} from './account-risk';
import { checkBudgetAvailability, type BudgetBucket, type BudgetSnapshot } from './capital-budget';
import { Decimal } from './decimal';
import type { AuthorizationRejection } from './instrument-authorization';
import { ACCOUNT_ID_PATTERN, TRADING_MODES, makeScope, type TradeScope } from './modes';
import { parseInstrument } from './instrument-authorization';
import type { TradeRepository } from './repository';
import { calculateSchedule } from './time-gate';

// ================================================== 显式常量（不内联隐式默认值）

/**
 * 准入快照的最大数据年龄（毫秒）。
 *
 * 契约修订 v2（D3）要求「最大数据年龄为显式常量并在文档与测试中固定」，
 * 因此它是导出常量而不是内联字面量：测试与证据表引用同一个值。
 */
export const ADMISSION_MAX_DATA_AGE_MS = 60_000;

/** 快照来源固定标记：只接受调用方注入的合成 fixture，不接受任何真实账户来源。 */
export const ADMISSION_SNAPSHOT_SOURCE = 'synthetic_fixture';

/** 快照 schema 版本；不匹配即视为状态未知（fail closed）。 */
export const ADMISSION_SNAPSHOT_SCHEMA_VERSION = 1;

/** 版本化配置的当前版本；不匹配即视为状态未知（fail closed）。 */
export const ADMISSION_CONFIG_VERSION = 'admission-config-v1';

/** 意图来源：手动与策略 A/B 走同一入口，只是来源标签不同。 */
export const ADMISSION_INTENT_SOURCES = ['manual', 'strategy_a', 'strategy_b'] as const;
export type AdmissionIntentSource = (typeof ADMISSION_INTENT_SOURCES)[number];

export const ADMISSION_INTENT_KINDS = ['place', 'close', 'cancel'] as const;
export type AdmissionIntentKind = (typeof ADMISSION_INTENT_KINDS)[number];

/** 判定里的动作分类：只有 `cancel` / `reduce_risk` / `close` 享受降风险通道。 */
export const ADMISSION_INTENT_CLASSES = ['increase_risk', 'reduce_risk', 'close', 'cancel'] as const;
export type AdmissionIntentClass = (typeof ADMISSION_INTENT_CLASSES)[number];

// ================================================== 快照端口（纯输入）

/** 逐字段状态：缺失一律按 `unknown` 处理，禁止零 / 空值 / 空集合代填。 */
export type AdmissionFieldState = 'known' | 'unknown' | 'stale';

export interface AdmissionField<T> {
  readonly state: AdmissionFieldState;
  readonly value: T | null;
}

/**
 * 持仓归属：只有 `strategy` 的仓位进入保护覆盖闸门（#200 裁定一）。
 *
 * `external`（外部持仓）既不纳入覆盖判定，也不得因缺覆盖事实而被判不可核实。
 * 快照未标注归属时按 `strategy` 处理（fail closed：仍要求覆盖事实）。
 */
export type AdmissionPositionOwnership = 'strategy' | 'external';

/** 持仓事实：只含准入需要的字段，不含凭证、不含自由文本。 */
export interface AdmissionPositionFact {
  readonly instId: string;
  readonly side: 'long' | 'short';
  readonly quantity: string;
  readonly stop_risk: string;
  readonly ownership: AdmissionPositionOwnership;
}

export interface AdmissionAccountFacts {
  /** 归一化后的停机锁（`risk_state.halt_flags`），由 #34 权威状态给出。 */
  readonly halt_flags: string;
}

export interface AdmissionConfigFacts {
  /** 版本化配置版本；不匹配即 fail closed。 */
  readonly version: string;
  /** arm 闸门：`false` 时新增风险一律 `risk_trading_disarmed`（§9.2.2）。 */
  readonly armed: boolean;
}

/**
 * 保护覆盖事实（#62 契约 §3）：某个持仓的**已对清成交量**与
 * `active` 的 `stop_loss` 覆盖量。
 *
 * 两者之差就是 `uncovered_quantity`：大于 0 说明还有仓位没被止损保护，
 * 此时新增风险一律拒绝（领域码 `protection_unconfirmed`）。
 */
export interface AdmissionProtectionCoverageFact {
  readonly instId: string;
  /** 已与订单回报对清的成交量。 */
  readonly filled_quantity: string;
  /** `active` 的 `stop_loss` 覆盖量。 */
  readonly covered_quantity: string;
}

/**
 * 准入快照（纯输入端口）。
 *
 * - `source` 固定为 {@link ADMISSION_SNAPSHOT_SOURCE}，只接受合成 fixture；
 * - `as_of` 是观测时刻，超过 {@link ADMISSION_MAX_DATA_AGE_MS} 即陈旧；
 * - 每个字段自带 `known` / `unknown` / `stale`，缺字段等同 `unknown`。
 */
export interface AdmissionSnapshot {
  readonly source: string;
  readonly schema_version: number;
  readonly as_of: string;
  readonly account?: AdmissionField<AdmissionAccountFacts> | undefined;
  readonly positions?: AdmissionField<readonly AdmissionPositionFact[]> | undefined;
  readonly pending_entries?: AdmissionField<readonly string[]> | undefined;
  readonly config?: AdmissionField<AdmissionConfigFacts> | undefined;
  /**
   * 保护覆盖事实（#62 契约 §3）：新增风险的闸门输入。
   *
   * 缺字段 / 不可核实一律按 `unknown_state_reconcile_required` 拒绝（fail closed）。
   */
  readonly protection_coverage?: AdmissionField<readonly AdmissionProtectionCoverageFact[]> | undefined;
}

// ================================================== 意图与上下文

/** 一次待判定意图（不可变；判定不写回、不放宽、不改写任何字段）。 */
export interface AdmissionIntent {
  readonly intent_id: string;
  readonly source: AdmissionIntentSource;
  readonly kind: AdmissionIntentKind;
  readonly instId: string;
  readonly side: 'buy' | 'sell';
  readonly order_type: 'limit' | 'market';
  readonly quantity: string;
  readonly reduce_only: boolean;
  /** 计划风险额（由 #37 尺寸结果给出，本模块不改写、不重算）。 */
  readonly reserved_risk: string;
  /** 预算检查所需的桶与金额（由调用方的权威尺寸结果给出）。 */
  readonly budget: { readonly bucket: BudgetBucket; readonly amount: string };
  readonly correlation_id: string | null;
}

/**
 * 授权端口：#35 `InstrumentAuthorization` 结构满足本端口。
 *
 * 只读复用：判定不新增授权、不改授权、不复制白名单常量。
 */
export interface RiskIncreaseAllowlistPort {
  checkRiskIncrease(
    instId: string,
    side: 'buy' | 'sell',
    reduceOnly: boolean,
  ): AuthorizationRejection | null;
}

/** 判定事件接收端；实现方决定落库方式（`risk.reject` 审计事件等）。 */
export interface AdmissionEventSink {
  record(event: AdmissionDecisionEvent): void;
}

export interface IntentAdmissionContext {
  readonly scope: TradeScope;
  /** 判定时刻（RFC3339）。 */
  readonly now: string;
  /** 审计行为者：`user` / `strategy_a` / `strategy_b`（契约 §9.1）。 */
  readonly actor: string;
  /** #34 权威预算快照（只读消费）。 */
  readonly budget: BudgetSnapshot;
  readonly allowlist: RiskIncreaseAllowlistPort;
  readonly sink: AdmissionEventSink;
}

// ================================================== 拒绝码与脱敏理由

/**
 * 准入拒绝码：**只**取契约 §9.2 既有领域码，外加 §9.2.1 的参数层码。
 *
 * 契约修订 v2 的六个大写类别只是文档 / 证据表里的追溯标签，
 * 不写进本类型、不写进 `reason_code`、不写进审计 `payload`。
 */
export type AdmissionReasonCode =
  | AccountRiskRejection
  | AuthorizationRejection['reason_code']
  | 'time_window_blocked'
  | 'risk_budget_exhausted'
  | 'risk_insufficient_balance'
  | 'risk_trading_disarmed'
  /** 保护未确认：还有仓位没有 `active` 的 `stop_loss` 覆盖（#62 契约 §3）。 */
  | 'protection_unconfirmed';

/**
 * 脱敏理由：每个码对应一句固定文案，不含余额、持仓、密钥、原始异常或自由文本。
 */
export const ADMISSION_SAFE_REASONS: Readonly<Record<AdmissionReasonCode, string>> = {
  trade_invalid_argument: '意图参数形态不合法',
  risk_unknown_position: '账户持仓风险无法归属',
  unknown_state_reconcile_required: '风险状态未知，需重新确认',
  risk_daily_stop: '日内停机锁生效',
  risk_weekly_stop: '周停机锁生效',
  risk_drawdown_stop: '回撤停机锁生效',
  risk_trade_limit: '计划风险超过单笔限额',
  risk_total_limit: '合计止损风险超过账户限额',
  product_unauthorized: '目标产品未获准新增风险',
  short_not_supported: '现货不支持做空',
  time_window_blocked: '当前处于禁止下单时段',
  risk_budget_exhausted: '预算额度不足',
  risk_insufficient_balance: '账户可用余额不足',
  risk_trading_disarmed: '尚未显式武装，禁止新增风险',
  protection_unconfirmed: '存在未受止损保护的仓位，禁止新增风险',
};

export function admissionSafeReason(code: AdmissionReasonCode): string {
  return ADMISSION_SAFE_REASONS[code];
}

// ================================================== 判定结果与事件

export interface AdmissionAllowed {
  readonly result: 'allowed';
  readonly intent_id: string;
  readonly intent_class: AdmissionIntentClass;
  readonly decision_id: string;
  readonly risk_context_version: string | null;
}

export interface AdmissionRejected {
  readonly result: 'rejected';
  readonly intent_id: string;
  readonly intent_class: AdmissionIntentClass;
  readonly decision_id: string;
  readonly reason_code: AdmissionReasonCode;
  readonly safe_reason: string;
  readonly risk_context_version: string | null;
}

export type IntentAdmissionDecision = AdmissionAllowed | AdmissionRejected;

/**
 * 结构化判定事件（契约 §9.1 五要素齐全的脱敏子集）。
 *
 * 只有标识、来源、动作分类、结果、稳定码与固定理由；不含任何账户内容。
 */
export interface AdmissionDecisionEvent {
  readonly decision_id: string;
  readonly occurred_at: string;
  readonly mode: string;
  readonly account_id: string;
  readonly actor: string;
  readonly source: string;
  readonly intent_id: string;
  readonly intent_class: AdmissionIntentClass;
  readonly result: 'allowed' | 'rejected';
  readonly reason_code: string | null;
  readonly safe_reason: string;
  readonly risk_context_version: string | null;
  readonly correlation_id: string | null;
}

// ================================================== 形态校验（参数层）

const DECIMAL_TEXT = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
const ADMISSION_ACTORS = ['user', 'system', 'strategy_a', 'strategy_b'] as const;
const ADMISSION_REASON_CODES: readonly AdmissionReasonCode[] = [
  'trade_invalid_argument', 'risk_unknown_position', 'unknown_state_reconcile_required',
  'risk_daily_stop', 'risk_weekly_stop', 'risk_drawdown_stop', 'risk_trade_limit', 'risk_total_limit',
  'product_unauthorized', 'short_not_supported', 'time_window_blocked', 'risk_budget_exhausted',
  'risk_insufficient_balance', 'risk_trading_disarmed', 'protection_unconfirmed',
];
const SAFE_INVALID_ID = 'invalid';
const SAFE_UNKNOWN = 'unknown';
const SAFE_INVALID_TIME = '1970-01-01T00:00:00Z';

function decimalText(value: unknown): string | null {
  return typeof value === 'string' && DECIMAL_TEXT.test(value) ? value : null;
}

function positiveDecimalText(value: unknown): string | null {
  const parsed = decimalText(value);
  return parsed !== null && /[1-9]/.test(parsed) ? parsed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 把任意输入当只读记录读取；非记录一律给空对象（后续按缺失处理，绝不代填）。 */
function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isTrustedScope(value: unknown): value is TradeScope {
  if (!isRecord(value) || typeof value.mode !== 'string' || typeof value.account_id !== 'string') return false;
  try {
    makeScope(value.mode, value.account_id);
    return true;
  } catch {
    return false;
  }
}

function sanitizeSource(value: unknown): AdmissionIntentSource | 'unknown' {
  return (ADMISSION_INTENT_SOURCES as readonly unknown[]).includes(value)
    ? value as AdmissionIntentSource
    : 'unknown';
}

const SENSITIVE_REFERENCE_PREFIX = /^(?:sk|pk|api[_-]?key|secret|token|bearer)[ _-]/i;

function isSensitiveReference(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (SENSITIVE_REFERENCE_PREFIX.test(value)) return true;
  // Uppercase marker-style enumerations with a numeric segment are treated as
  // opaque test/diagnostic payloads, never as traceable business identifiers.
  const parts = value.split(/[_\-:.@]+/);
  return parts.length >= 4 &&
    parts.every(part => /^[A-Z0-9]+$/.test(part)) &&
    parts.some(part => /^\d+$/.test(part));
}

function isSafeReference(value: unknown): value is string {
  return typeof value === 'string' && riskReference(value) && !isSensitiveReference(value);
}

function sanitizeReference(value: unknown): string {
  return isSafeReference(value) ? value : SAFE_INVALID_ID;
}

function sanitizeCorrelation(value: unknown): string | null {
  return isSafeReference(value) ? value : null;
}

function sanitizeMode(value: unknown): string {
  return typeof value === 'string' && !isSensitiveReference(value) && (TRADING_MODES as readonly string[]).includes(value)
    ? value
    : SAFE_UNKNOWN;
}

function sanitizeAccount(value: unknown): string {
  if (typeof value !== 'string' || isSensitiveReference(value) || !ACCOUNT_ID_PATTERN.test(value)) return SAFE_UNKNOWN;
  try {
    makeScope('sandbox', value);
    return value;
  } catch {
    return SAFE_UNKNOWN;
  }
}

function sanitizeActor(value: unknown): string {
  return typeof value === 'string' && (ADMISSION_ACTORS as readonly string[]).includes(value)
    ? value
    : 'system';
}

function sanitizeOccurredAt(value: unknown): string {
  return typeof value === 'string' && Number.isFinite(riskTime(value)) ? value : SAFE_INVALID_TIME;
}

interface SanitizedIdentity {
  readonly source: AdmissionIntentSource | 'unknown';
  readonly intent_id: string;
  readonly correlation_id: string | null;
  readonly mode: string;
  readonly account_id: string;
  readonly actor: string;
  readonly occurred_at: string;
}

function sanitizeIdentity(intent: unknown, context: unknown): SanitizedIdentity {
  const intentRecord = recordOf(intent);
  const contextRecord = recordOf(context);
  const scope = recordOf(contextRecord.scope);
  return {
    source: sanitizeSource(intentRecord.source),
    intent_id: sanitizeReference(intentRecord.intent_id),
    correlation_id: sanitizeCorrelation(intentRecord.correlation_id),
    mode: sanitizeMode(scope.mode),
    account_id: sanitizeAccount(scope.account_id),
    actor: sanitizeActor(contextRecord.actor),
    occurred_at: sanitizeOccurredAt(contextRecord.now),
  };
}

/** 意图形态校验：任何缺失 / 类型错误都走参数层码，不进入领域判定。 */
function validateIntent(intent: AdmissionIntent, context: IntentAdmissionContext): boolean {
  if (!isRecord(intent) || !isRecord(context)) return false;
  if (!isSafeReference(intent.intent_id)) return false;
  if (intent.correlation_id !== null && !isSafeReference(intent.correlation_id)) return false;
  if (isSensitiveReference(intent.source) || !(ADMISSION_INTENT_SOURCES as readonly string[]).includes(intent.source)) return false;
  if (typeof intent.instId !== 'string' || parseInstrument(intent.instId) === null) return false;
  if (!(ADMISSION_INTENT_KINDS as readonly string[]).includes(intent.kind)) return false;
  if (intent.side !== 'buy' && intent.side !== 'sell') return false;
  if (intent.order_type !== 'limit' && intent.order_type !== 'market') return false;
  if (typeof intent.reduce_only !== 'boolean') return false;
  if (positiveDecimalText(intent.quantity) === null) return false;
  if (decimalText(intent.reserved_risk) === null) return false;
  if (!isRecord(intent.budget)) return false;
  if (intent.budget.bucket !== 'day' && intent.budget.bucket !== 'swing') return false;
  if (decimalText(intent.budget.amount) === null) return false;
  if (typeof context.actor !== 'string' || !(ADMISSION_ACTORS as readonly string[]).includes(context.actor)) return false;
  if (!Number.isFinite(riskTime(context.now))) return false;
  if (!isTrustedScope(context.scope)) return false;
  if (!isRecord(context.allowlist) || typeof context.allowlist.checkRiskIncrease !== 'function') return false;
  if (!isRecord(context.sink) || typeof context.sink.record !== 'function') return false;
  return true;
}

// ================================================== 快照读取（缺失即 unknown）

function readField<T>(field: unknown): { readonly state: AdmissionFieldState; readonly value: T | null } {
  if (!isRecord(field)) return { state: 'unknown', value: null };
  const state = field.state;
  if (state !== 'known' && state !== 'unknown' && state !== 'stale') {
    return { state: 'unknown', value: null };
  }
  return { state, value: (field.value ?? null) as T | null };
}

/** 快照观测时刻的新鲜度：`fresh` / `stale` / `invalid`（不可解析或不在过去）。 */
function freshness(asOf: unknown, now: number): 'fresh' | 'stale' | 'invalid' {
  const at = typeof asOf === 'string' ? riskTime(asOf) : NaN;
  if (!Number.isFinite(at) || at > now) return 'invalid';
  return now - at <= ADMISSION_MAX_DATA_AGE_MS ? 'fresh' : 'stale';
}

function parsePositions(value: unknown): readonly AdmissionPositionFact[] | null {
  if (!Array.isArray(value)) return null;
  const facts: AdmissionPositionFact[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const instId = typeof entry.instId === 'string' ? entry.instId : null;
    const side = entry.side === 'long' || entry.side === 'short' ? entry.side : null;
    const quantity = positiveDecimalText(entry.quantity);
    const stopRisk = decimalText(entry.stop_risk);
    if (instId === null || !riskReference(instId) || seen.has(instId)) return null;
    if (side === null || quantity === null || stopRisk === null) return null;
    seen.add(instId);
    // 归属缺失时按 `strategy` 处理（fail closed：仍要求覆盖事实）；
    // 显式 `external` 的仓位不进入覆盖闸门（#200 裁定一）。
    const ownership: AdmissionPositionOwnership =
      entry.ownership === 'external' ? 'external' : 'strategy';
    facts.push({ instId, side, quantity, stop_risk: stopRisk, ownership });
  }
  return facts;
}

function parsePendingEntries(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const amounts: string[] = [];
  for (const entry of value) {
    const parsed = decimalText(entry);
    if (parsed === null) return null;
    amounts.push(parsed);
  }
  return amounts;
}

/**
 * 解析保护覆盖事实：任何形态错误都返回 `null`（按不可核实处理，不做容错猜测）。
 */
function parseProtectionCoverage(
  value: unknown,
): readonly AdmissionProtectionCoverageFact[] | null {
  if (!Array.isArray(value)) return null;
  const facts: AdmissionProtectionCoverageFact[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const instId = typeof entry.instId === 'string' ? entry.instId : null;
    const filled = decimalText(entry.filled_quantity);
    const covered = decimalText(entry.covered_quantity);
    if (instId === null || !riskReference(instId) || parseInstrument(instId) === null) return null;
    if (filled === null || covered === null) return null;
    if (seen.has(instId)) return null;
    seen.add(instId);
    facts.push({ instId, filled_quantity: filled, covered_quantity: covered });
  }
  return facts;
}

// ================================================== 动作分类（方向判定）

/** 数量比较：`left <= right`（十进制字符串，均为非负）。 */
function withinQuantity(quantity: string, positionQuantity: string): boolean {
  const left = quantity.split('.');
  const right = positionQuantity.split('.');
  const leftWhole = (left[0] ?? '0').replace(/^0+(?=\d)/, '');
  const rightWhole = (right[0] ?? '0').replace(/^0+(?=\d)/, '');
  const scale = Math.max((left[1] ?? '').length, (right[1] ?? '').length);
  const leftUnits = `${leftWhole}${(left[1] ?? '').padEnd(scale, '0')}`;
  const rightUnits = `${rightWhole}${(right[1] ?? '').padEnd(scale, '0')}`;
  if (leftUnits.length !== rightUnits.length) return leftUnits.length < rightUnits.length;
  return leftUnits <= rightUnits;
}

/**
 * 动作分类：调用方声明 `reduce_only` 不足以自证降风险，必须用持仓事实复核方向。
 * 任一前提不成立（快照不新鲜、持仓不明、方向同向、数量超出）→ 按增风险处理（fail closed）。
 */
function classifyIntent(
  intent: AdmissionIntent,
  positions: readonly AdmissionPositionFact[] | null,
  snapshotVerified: boolean,
): AdmissionIntentClass {
  // 快照来源 / schema / as_of / 账户 / 配置未通过校验时，不得凭未经验证的快照字段
  // 得出降风险或撤单的放行结论（B3）。因此 `snapshotVerified` 是降风险通道的前置。
  if (!snapshotVerified) return 'increase_risk';
  if (intent.kind === 'cancel') return 'cancel';
  if (positions === null || intent.reduce_only !== true) return 'increase_risk';
  const position = positions.find(entry => entry.instId === intent.instId);
  if (position === undefined) return 'increase_risk';
  const opposing = position.side === 'long' ? intent.side === 'sell' : intent.side === 'buy';
  if (!opposing) return 'increase_risk';
  if (!withinQuantity(intent.quantity, position.quantity)) return 'increase_risk';
  return intent.kind === 'close' ? 'close' : 'reduce_risk';
}

// ================================================== 判定主体

interface Evaluation {
  readonly intent_class: AdmissionIntentClass;
  readonly reason_code: AdmissionReasonCode | null;
  readonly risk_context_version: string | null;
}

function rejectWith(intentClass: AdmissionIntentClass, reason: AdmissionReasonCode): Evaluation {
  return { intent_class: intentClass, reason_code: reason, risk_context_version: null };
}

function evaluateAdmission(
  intent: AdmissionIntent,
  snapshot: AdmissionSnapshot,
  context: IntentAdmissionContext,
): Evaluation {
  if (!validateIntent(intent, context)) return rejectWith('increase_risk', 'trade_invalid_argument');

  const now = riskTime(context.now);
  const snapshotRecord = isRecord(snapshot) ? snapshot : null;
  const sourceOk = snapshotRecord !== null && snapshotRecord.source === ADMISSION_SNAPSHOT_SOURCE;
  const schemaOk =
    snapshotRecord !== null && snapshotRecord.schema_version === ADMISSION_SNAPSHOT_SCHEMA_VERSION;
  const versionKnown = sourceOk && schemaOk;

  const positionField = readField<readonly AdmissionPositionFact[]>(snapshotRecord?.positions);
  const observedFreshness = freshness(snapshotRecord?.as_of, now);
  const positions = positionField.state === 'known' ? parsePositions(positionField.value) : null;
  const account = readField<AdmissionAccountFacts>(snapshotRecord?.account);
  const haltFlags = account.state === 'known' && isRecord(account.value) ? account.value.halt_flags : null;
  const haltFlagsValid = haltFlags !== null && normalizeHaltFlags(haltFlags).kind === 'valid';
  const config = readField<AdmissionConfigFacts>(snapshotRecord?.config);
  const configKnown = config.state === 'known' && isRecord(config.value) &&
    typeof config.value.version === 'string' && typeof config.value.armed === 'boolean';

  // 闸门 1：版本与快照完整性。降风险 / 平仓 / 撤单与增风险同样先过这一关（B3）：
  // 不得凭未经验证的快照字段得出 allowed 结论。
  if (!versionKnown || observedFreshness !== 'fresh' || !configKnown || !haltFlagsValid) {
    return rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  if (config.value?.version !== ADMISSION_CONFIG_VERSION) {
    return rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  const snapshotVerified = true;
  const reductionProofRequired = intent.kind === 'cancel' || intent.kind === 'close' || intent.reduce_only === true;
  if (reductionProofRequired && (positionField.state !== 'known' || positions === null)) {
    return rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  const intentClass = classifyIntent(intent, positions, snapshotVerified);
  const riskContextVersion = `${String(config.value.version)}@${String(snapshotRecord?.as_of)}`;

  // 降风险 / 平仓 / 撤单类：快照完整性与入参形态已过，方向由持仓事实复核；不经过开仓闸门。
  if (intentClass === 'cancel' || intentClass === 'reduce_risk' || intentClass === 'close') {
    return {
      intent_class: intentClass,
      reason_code: null,
      risk_context_version: riskContextVersion,
    };
  }

  // 闸门 2：增风险类的状态完整性（版本与新鲜度已在上方校验）。
  if (positionField.state !== 'known' || positions === null) {
    return rejectWith('increase_risk', 'risk_unknown_position');
  }
  const pendingField = readField<readonly string[]>(snapshotRecord?.pending_entries);
  const pending = pendingField.state === 'known' ? parsePendingEntries(pendingField.value) : null;
  if (pending === null) return rejectWith('increase_risk', 'risk_unknown_position');

  const reject = (reason: AdmissionReasonCode): Evaluation => ({
    intent_class: 'increase_risk',
    reason_code: reason,
    risk_context_version: riskContextVersion,
  });

  // 闸门 3：授权白名单（只读复用 #35）。
  const authorization = context.allowlist.checkRiskIncrease(
    intent.instId,
    intent.side,
    intent.reduce_only === true,
  );
  if (authorization !== null) return reject(authorization.reason_code);

  // 闸门 4：时间窗（只读复用 #38）。
  const schedule = calculateSchedule(context.now);
  if (!schedule.input_valid) return reject('trade_invalid_argument');
  if (schedule.matches_restricted_period === true) return reject('time_window_blocked');

  // 闸门 5：预算（只读复用 #34；不占用、不释放、不改余量）。
  const availability = checkBudgetAvailability(context.budget, {
    bucket: intent.budget.bucket,
    amount: intent.budget.amount,
  });
  if (availability.reason_code !== null) return reject(availability.reason_code);

  // 闸门 6：arm 闸门 + 权威风险阈值（只读复用 #34）。
  if (config.value?.armed !== true) return reject('risk_trading_disarmed');
  const riskBase = calculateAccountRiskBase({
    day_budget: context.budget.allocation.day_budget.toString(),
    swing_budget: context.budget.allocation.swing_budget.toString(),
    equity_ex_unrealized: context.budget.capital_base.total.toString(),
  });
  const riskDecision = evaluateAccountRisk({
    action: 'increase_risk',
    halt_flags: haltFlags,
    risk_base: riskBase,
    planned_risk: intent.reserved_risk,
    position_risk: positions.map(fact => fact.stop_risk),
    pending_entry_risk: pending,
    known_positions: true,
  });
  if (!riskDecision.allowed) return reject(riskDecision.reason_code);

  // 闸门 7：保护覆盖事实（#62 契约 §3；#200 裁定一）。**只对 increase_risk 生效**，
  // 放在既有闸门之后：既有判定顺序与既有拒绝码语义不变。
  //
  // 覆盖判定的对象集合 = 快照中 `ownership='strategy'` 的持仓：
  // `external` 仓位既不要求覆盖事实，也不因为缺覆盖事实而被判不可核实；
  // 策略仓自身缺覆盖事实或数值不自洽时仍照常 fail closed。
  const coverageField = readField<readonly AdmissionProtectionCoverageFact[]>(
    snapshotRecord?.protection_coverage,
  );
  if (coverageField.state !== 'known') return reject('unknown_state_reconcile_required');
  const coverage = parseProtectionCoverage(coverageField.value);
  if (coverage === null) return reject('unknown_state_reconcile_required');
  const byInstrument = new Map(coverage.map(fact => [fact.instId, fact]));
  const positionInstIds = new Set(positions.map(position => position.instId));
  // 覆盖事实必须指向快照里真实存在的持仓（否则覆盖集与持仓集不一致，不可核实）。
  // 这不是「全量数量比较」：外部仓**缺**覆盖事实不触发本检查。
  for (const fact of coverage) {
    if (!positionInstIds.has(fact.instId)) return reject('unknown_state_reconcile_required');
  }
  const strategyPositions = positions.filter(position => position.ownership === 'strategy');
  let hasGap = false;
  for (const position of strategyPositions) {
    const fact = byInstrument.get(position.instId);
    if (fact === undefined) return reject('unknown_state_reconcile_required');
    const filled = Decimal.parse(fact.filled_quantity);
    const covered = Decimal.parse(fact.covered_quantity);
    if (filled.compare(Decimal.parse(position.quantity)) !== 0 || covered.compare(filled) > 0) {
      return reject('unknown_state_reconcile_required');
    }
    if (covered.compare(filled) < 0) hasGap = true;
  }
  if (hasGap) return reject('protection_unconfirmed');

  return { intent_class: 'increase_risk', reason_code: null, risk_context_version: riskContextVersion };
}

// ================================================== 入口与事件

function stableIdentityDigest(identity: Pick<SanitizedIdentity, 'mode' | 'account_id' | 'intent_id'>): string {
  // FNV-1a 64 is deliberately implemented locally: this module remains portable and
  // deterministic while the digest keeps decision_id bounded for valid long IDs.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(`${identity.mode}|${identity.account_id}|${identity.intent_id}`)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function decisionIdFor(identity: SanitizedIdentity): string {
  return `admission:${identity.mode}:${identity.account_id}:${stableIdentityDigest(identity)}`;
}

function toEvent(identity: SanitizedIdentity, decision: IntentAdmissionDecision): AdmissionDecisionEvent {
  return {
    decision_id: decision.decision_id,
    occurred_at: identity.occurred_at,
    mode: identity.mode,
    account_id: identity.account_id,
    actor: identity.actor,
    source: identity.source,
    intent_id: identity.intent_id,
    intent_class: decision.intent_class,
    result: decision.result,
    reason_code: decision.result === 'rejected' ? decision.reason_code : null,
    safe_reason: decision.result === 'rejected' ? decision.safe_reason : '准入通过',
    risk_context_version: decision.risk_context_version,
    correlation_id: identity.correlation_id,
  };
}

/**
 * 唯一准入入口：手动与策略 A/B 都必须经过它。
 *
 * 判定本身是纯函数（只读输入、只读 #34 权威实现）；唯一的副作用是向
 * `context.sink` 写一条结构化判定事件。审计写入失败时**不吞异常**——
 * 静默丢记录会让拒绝变得不可追溯，因此让调用方感知失败。
 *
 * 所有回显字段（decision_id / 事件 / 审计落库）都取自同一份净化后的身份：
 * 未通过 `riskReference` / scope / 时间校验的输入不会原样出现在拒绝事件中。
 */
export function admitIntent(
  intent: AdmissionIntent,
  snapshot: AdmissionSnapshot,
  context: IntentAdmissionContext,
): IntentAdmissionDecision {
  // 身份先净化：判定抛错也不能影响后续事件与落库的白名单归一化。
  const identity = sanitizeIdentity(intent, context);
  let evaluation: Evaluation;
  try {
    evaluation = evaluateAdmission(intent, snapshot, context);
  } catch {
    // 注入端口抛错（含携带凭证的异常）：不记录原始异常，按状态未知 fail closed。
    evaluation = rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  const decisionId = decisionIdFor(identity);
  const decision: IntentAdmissionDecision =
    evaluation.reason_code === null
      ? {
          result: 'allowed',
          intent_id: identity.intent_id,
          intent_class: evaluation.intent_class,
          decision_id: decisionId,
          risk_context_version: evaluation.risk_context_version,
        }
      : {
          result: 'rejected',
          intent_id: identity.intent_id,
          intent_class: evaluation.intent_class,
          decision_id: decisionId,
          reason_code: evaluation.reason_code,
          safe_reason: admissionSafeReason(evaluation.reason_code),
          risk_context_version: evaluation.risk_context_version,
        };
  // Invalid wiring is an argument error, not a TypeError from dereferencing a missing sink.
  if (isRecord(context) && isRecord(context.sink) && typeof context.sink.record === 'function') {
    context.sink.record(toEvent(identity, decision));
  }
  return decision;
}

/** 手动交易台的准入适配器：只是标注来源，判定逻辑与 A/B 完全同一入口。 */
export function admitManualIntent(
  intent: Omit<AdmissionIntent, 'source'>,
  snapshot: AdmissionSnapshot,
  context: IntentAdmissionContext,
): IntentAdmissionDecision {
  return admitIntent({ ...intent, source: 'manual' }, snapshot, context);
}

/** 策略 A/B 的准入适配器：与手动共用同一判定入口。 */
export function admitStrategyIntent(
  intent: Omit<AdmissionIntent, 'source'>,
  source: Exclude<AdmissionIntentSource, 'manual'>,
  snapshot: AdmissionSnapshot,
  context: IntentAdmissionContext,
): IntentAdmissionDecision {
  return admitIntent({ ...intent, source }, snapshot, context);
}

/**
 * 桥接 #28 意图提交钩子：拒绝时返回 `{reason_code, detail}`，允许时返回 `null`。
 * 供 #61 的下单路径接线；本票只提供纯判定与拒绝路径，不提交订单。
 */
export function admissionRejectionBridge(
  decision: IntentAdmissionDecision,
): { readonly reason_code: AdmissionReasonCode; readonly detail: string } | null {
  return decision.result === 'rejected'
    ? { reason_code: decision.reason_code, detail: decision.safe_reason }
    : null;
}

// ================================================== 审计落库适配器

/**
 * 以既有 `audit_events` 约定落库判定事件。
 *
 * 只有拒绝会写行：契约 §9.1 的动作集里没有「准入通过」这个动作，
 * 通过后的留痕由真正的提交路径（`order_intent.submit`）负责；
 * 拒绝则按 §9.2 的领域码写一条 `risk.reject`（`event_id` 可幂等）。
 *
 * 防御性校验：sink 再次校对事件字段与绑定作用域，拿不到净化后的合法字段就拒绝写入，
 * 绝不退而落原文。
 */
export function createRepositoryAdmissionSink(
  repository: TradeRepository,
  scope: TradeScope,
): AdmissionEventSink {
  const binding = { repository, rawScope: scope as unknown, trusted: isTrustedScope(scope) };
  return {
    record(event: AdmissionDecisionEvent): void {
      if (!isRecord(event) || event.result !== 'rejected') return;
      if (!binding.trusted) return;
      const bound = binding.rawScope as TradeScope;
      if (event.mode !== bound.mode || event.account_id !== bound.account_id ||
          isSensitiveReference(event.mode) || isSensitiveReference(event.account_id) ||
          isSensitiveReference(event.actor) || isSensitiveReference(event.source)) return;
      const occurredAt = sanitizeOccurredAt(event.occurred_at);
      if (occurredAt !== event.occurred_at) return;
      if (typeof event.reason_code !== 'string' ||
          !(ADMISSION_REASON_CODES as readonly string[]).includes(event.reason_code)) return;
      if (typeof event.intent_class !== 'string' ||
          !(ADMISSION_INTENT_CLASSES as readonly string[]).includes(event.intent_class)) return;
      if (typeof event.safe_reason !== 'string' ||
          event.safe_reason !== ADMISSION_SAFE_REASONS[event.reason_code as AdmissionReasonCode]) return;
      if (typeof event.decision_id !== 'string' || !riskReference(event.decision_id) || isSensitiveReference(event.decision_id)) return;
      if (event.risk_context_version !== null &&
          (typeof event.risk_context_version !== 'string' || !riskReference(event.risk_context_version) || isSensitiveReference(event.risk_context_version))) return;
      if (event.correlation_id !== null && !isSafeReference(event.correlation_id)) return;
      if (!isSafeReference(event.intent_id)) return;
      if (typeof event.source !== 'string' ||
          ![...ADMISSION_INTENT_SOURCES, 'unknown'].includes(event.source)) return;
      if (typeof event.actor !== 'string' ||
          !(ADMISSION_ACTORS as readonly string[]).includes(event.actor)) return;
      const intentId = event.intent_id;
      if (event.decision_id !== `admission:${bound.mode}:${bound.account_id}:${stableIdentityDigest({
        mode: bound.mode,
        account_id: bound.account_id,
        intent_id: intentId,
      })}`) return;
      const correlationId = event.correlation_id ?? intentId;
      // #39 · G6：标注本次 `request_id` 是真实请求标识还是意图标识兜底。
      // 取值只有两种，由 `correlation_id` 是否存在派生；`request_id` 的取值
      // 表达式 `correlation_id ?? intentId` 一字不改。
      const requestIdKind = event.correlation_id !== null ? 'request' : 'intent_fallback';
      const contextScope = makeScope(event.mode, event.account_id);
      if (contextScope.mode !== bound.mode || contextScope.account_id !== bound.account_id) return;
      repository.appendAuditEvent(
        contextScope,
        {
          event_id: `risk.reject:admission:${intentId}`,
          occurred_at: occurredAt,
          actor: event.actor,
          action: 'risk.reject',
          entity_type: 'order_intent',
          entity_id: intentId,
          request_id: correlationId,
          before_state: null,
          after_state: null,
          reason_code: event.reason_code,
          payload: JSON.stringify({
            decision_id: event.decision_id,
            source: event.source,
            intent_class: event.intent_class,
            safe_reason: event.safe_reason,
            risk_context_version: event.risk_context_version,
            request_id_kind: requestIdKind,
          }),
        },
        { idempotent: true },
      );
    },
  };
}
