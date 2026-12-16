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
 * 6. 风险阈值：arm 闸门（`risk_trading_disarmed`）+ 只读复用 #34 的 `evaluateAccountRisk`。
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
import type { AuthorizationRejection } from './instrument-authorization';
import type { TradeScope } from './modes';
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

/** 持仓事实：只含准入需要的字段，不含凭证、不含自由文本。 */
export interface AdmissionPositionFact {
  readonly instId: string;
  readonly side: 'long' | 'short';
  readonly quantity: string;
  readonly stop_risk: string;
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
  | 'risk_trading_disarmed';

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

function invalid(): { readonly reason_code: 'trade_invalid_argument' } {
  return { reason_code: 'trade_invalid_argument' };
}

/** 意图形态校验：任何缺失 / 类型错误都走参数层码，不进入领域判定。 */
function validateIntent(intent: AdmissionIntent, context: IntentAdmissionContext): boolean {
  if (!isRecord(intent) || !isRecord(context)) return false;
  if (!riskReference(intent.intent_id)) return false;
  if (intent.correlation_id !== null && !riskReference(intent.correlation_id)) return false;
  if (!(ADMISSION_INTENT_SOURCES as readonly string[]).includes(intent.source)) return false;
  if (!(ADMISSION_INTENT_KINDS as readonly string[]).includes(intent.kind)) return false;
  if (intent.side !== 'buy' && intent.side !== 'sell') return false;
  if (intent.order_type !== 'limit' && intent.order_type !== 'market') return false;
  if (typeof intent.reduce_only !== 'boolean') return false;
  if (positiveDecimalText(intent.quantity) === null) return false;
  if (decimalText(intent.reserved_risk) === null) return false;
  if (!isRecord(intent.budget)) return false;
  if (intent.budget.bucket !== 'day' && intent.budget.bucket !== 'swing') return false;
  if (decimalText(intent.budget.amount) === null) return false;
  if (typeof context.actor !== 'string' || !riskReference(context.actor)) return false;
  if (!Number.isFinite(riskTime(context.now))) return false;
  if (!isRecord(context.scope) || !riskReference(context.scope.account_id)) return false;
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
    facts.push({ instId, side, quantity, stop_risk: stopRisk });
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
  snapshotFresh: boolean,
): AdmissionIntentClass {
  if (intent.kind === 'cancel') return 'cancel';
  if (!snapshotFresh || positions === null || intent.reduce_only !== true) return 'increase_risk';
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
  if (!validateIntent(intent, context)) return rejectWith('increase_risk', invalid().reason_code);

  const now = riskTime(context.now);
  const snapshotRecord = isRecord(snapshot) ? snapshot : null;
  const sourceOk = snapshotRecord !== null && snapshotRecord.source === ADMISSION_SNAPSHOT_SOURCE;
  const schemaOk =
    snapshotRecord !== null && snapshotRecord.schema_version === ADMISSION_SNAPSHOT_SCHEMA_VERSION;
  const versionKnown = sourceOk && schemaOk;

  const positionField = readField<readonly AdmissionPositionFact[]>(snapshotRecord?.positions);
  const observedFreshness = freshness(snapshotRecord?.as_of, now);
  const positions = positionField.state === 'known' ? parsePositions(positionField.value) : null;
  const intentClass = classifyIntent(intent, positions, observedFreshness === 'fresh');

  // 降风险 / 撤单类：不被开仓闸门阻塞，但入参形态与方向证明已经过。
  if (intentClass === 'cancel' || intentClass === 'reduce_risk' || intentClass === 'close') {
    const config = readField<AdmissionConfigFacts>(snapshotRecord?.config);
    const version = config.state === 'known' && isRecord(config.value) &&
      typeof config.value.version === 'string'
      ? config.value.version
      : null;
    const asOf = snapshotRecord !== null && typeof snapshotRecord.as_of === 'string' ? snapshotRecord.as_of : null;
    return {
      intent_class: intentClass,
      reason_code: null,
      risk_context_version: version !== null && asOf !== null ? `${version}@${asOf}` : null,
    };
  }

  // 闸门 1/2：版本与状态完整性。
  if (!versionKnown) return rejectWith('increase_risk', 'unknown_state_reconcile_required');
  if (observedFreshness !== 'fresh') {
    // 快照本身不可解析 / 来自未来 / 陈旧：状态无法确认。
    return rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  const account = readField<AdmissionAccountFacts>(snapshotRecord?.account);
  const haltFlags = account.state === 'known' && isRecord(account.value) ? account.value.halt_flags : null;
  if (haltFlags === null || normalizeHaltFlags(haltFlags).kind !== 'valid') {
    return rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  const config = readField<AdmissionConfigFacts>(snapshotRecord?.config);
  if (config.state !== 'known' || !isRecord(config.value) ||
      config.value.version !== ADMISSION_CONFIG_VERSION || typeof config.value.armed !== 'boolean') {
    return rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  if (positionField.state !== 'known' || positions === null) {
    return rejectWith('increase_risk', 'risk_unknown_position');
  }
  const pendingField = readField<readonly string[]>(snapshotRecord?.pending_entries);
  const pending = pendingField.state === 'known' ? parsePendingEntries(pendingField.value) : null;
  if (pending === null) return rejectWith('increase_risk', 'risk_unknown_position');

  const riskContextVersion = `${config.value.version}@${String(snapshotRecord?.as_of)}`;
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
  if (config.value.armed !== true) return reject('risk_trading_disarmed');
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

  return { intent_class: 'increase_risk', reason_code: null, risk_context_version: riskContextVersion };
}

// ================================================== 入口与事件

function decisionIdFor(context: IntentAdmissionContext, intentId: string): string {
  const scope = isRecord(context?.scope) ? context.scope : undefined;
  const mode = scope !== undefined && typeof scope.mode === 'string' ? scope.mode : 'unknown';
  const account =
    scope !== undefined && typeof scope.account_id === 'string' ? scope.account_id : 'unknown';
  return `admission:${mode}:${account}:${intentId === '' ? 'invalid' : intentId}`;
}

function toEvent(
  intent: AdmissionIntent,
  context: IntentAdmissionContext,
  decision: IntentAdmissionDecision,
): AdmissionDecisionEvent {
  const record = recordOf(intent);
  const intentId = typeof record.intent_id === 'string' ? record.intent_id : '';
  const source = typeof record.source === 'string' ? record.source : 'unknown';
  const correlationId = typeof record.correlation_id === 'string' ? record.correlation_id : null;
  const scope = isRecord(context?.scope) ? context.scope : undefined;
  const mode = scope !== undefined && typeof scope.mode === 'string' ? scope.mode : 'unknown';
  const accountId =
    scope !== undefined && typeof scope.account_id === 'string' ? scope.account_id : 'unknown';
  return {
    decision_id: decision.decision_id,
    occurred_at: typeof context?.now === 'string' ? context.now : '',
    mode,
    account_id: accountId,
    actor: typeof context?.actor === 'string' && riskReference(context.actor) ? context.actor : 'system',
    source,
    intent_id: intentId,
    intent_class: decision.intent_class,
    result: decision.result,
    reason_code: decision.result === 'rejected' ? decision.reason_code : null,
    safe_reason: decision.result === 'rejected' ? decision.safe_reason : '准入通过',
    risk_context_version: decision.risk_context_version,
    correlation_id: correlationId,
  };
}

/**
 * 唯一准入入口：手动与策略 A/B 都必须经过它。
 *
 * 判定本身是纯函数（只读输入、只读 #34 权威实现）；唯一的副作用是向
 * `context.sink` 写一条结构化判定事件。审计写入失败时**不吞异常**——
 * 静默丢记录会让拒绝变得不可追溯，因此让调用方感知失败。
 */
export function admitIntent(
  intent: AdmissionIntent,
  snapshot: AdmissionSnapshot,
  context: IntentAdmissionContext,
): IntentAdmissionDecision {
  let evaluation: Evaluation;
  try {
    evaluation = evaluateAdmission(intent, snapshot, context);
  } catch {
    // 注入端口抛错（含携带凭证的异常）：不记录原始异常，按状态未知 fail closed。
    evaluation = rejectWith('increase_risk', 'unknown_state_reconcile_required');
  }
  const record = recordOf(intent);
  const intentId = typeof record.intent_id === 'string' ? record.intent_id : '';
  const decisionId = decisionIdFor(context, intentId);
  const decision: IntentAdmissionDecision =
    evaluation.reason_code === null
      ? {
          result: 'allowed',
          intent_id: intentId,
          intent_class: evaluation.intent_class,
          decision_id: decisionId,
          risk_context_version: evaluation.risk_context_version,
        }
      : {
          result: 'rejected',
          intent_id: intentId,
          intent_class: evaluation.intent_class,
          decision_id: decisionId,
          reason_code: evaluation.reason_code,
          safe_reason: admissionSafeReason(evaluation.reason_code),
          risk_context_version: evaluation.risk_context_version,
        };
  context.sink.record(toEvent(intent, context, decision));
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
 */
export function createRepositoryAdmissionSink(
  repository: TradeRepository,
  scope: TradeScope,
): AdmissionEventSink {
  return {
    record(event: AdmissionDecisionEvent): void {
      if (event.result !== 'rejected') return;
      repository.appendAuditEvent(
        scope,
        {
          event_id: `risk.reject:admission:${event.intent_id === '' ? 'invalid' : event.intent_id}`,
          occurred_at: event.occurred_at,
          actor: event.actor,
          action: 'risk.reject',
          entity_type: 'order_intent',
          entity_id: event.intent_id === '' ? 'invalid' : event.intent_id,
          request_id:
            event.correlation_id !== null && riskReference(event.correlation_id)
              ? event.correlation_id
              : event.intent_id === ''
                ? 'invalid'
                : event.intent_id,
          before_state: null,
          after_state: null,
          reason_code: event.reason_code,
          payload: JSON.stringify({
            decision_id: event.decision_id,
            source: event.source,
            intent_class: event.intent_class,
            safe_reason: event.safe_reason,
            risk_context_version: event.risk_context_version,
          }),
        },
        { idempotent: true },
      );
    },
  };
}
