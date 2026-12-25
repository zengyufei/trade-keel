/**
 * T7 实盘账户只读同步与交叉对账（REQ-T7-02 / #65）。
 *
 * 本模块是实盘只读同步的**领域层**：只读查询端口类型、快照信封、形态 / 新鲜度 / 来源校验、
 * 五条交叉对账规则与风险闸门。
 *
 * 四条硬纪律（契约 v1 §3）：
 *
 * 1. **只读端口**：端口类型上不存在任何写方法；写入口在类型层就不存在。
 * 2. **不落库**：本模块不写任何本地业务行，也不写审计事件；结论只以返回结构与
 *    主进程侧脱敏日志呈现（契约 §3.4：落库会让保护路径把只读持仓当成可操作仓位）。
 * 3. **fail-closed**：顺序固定 —— 取四类只读快照 → 逐类形态 / 新鲜度 / 来源校验 →
 *    交叉对账 → 风险闸门 → 输出结论。任一步不通过即结论 `unknown`，
 *    **未知条目全部进入 `unknowns`**（不丢弃、不折叠计数、不改写为一致）。
 * 4. **对外只用既有码**：对外只有 `unknown_state_reconcile_required` 与
 *    `risk_trading_disarmed`；内部诊断标签只出现在 `unknowns[].diagnostic`。
 *
 * 本模块是纯 TypeScript：只 import 同目录相对模块，不联网、不读环境变量、不读凭证
 * （受既有 `scripts/scan-trade-boundary.mjs` 静态锁定）。
 */

import { riskReference, riskTime } from './account-risk';
import { Decimal } from './decimal';
import { isTradeError, TradeError } from './errors';
import { makeScope, type TradeScope } from './modes';

// ============================================================ 常量与快照类型

/**
 * 快照来源标记：只有这个标记的快照才可能是「实盘只读账户返回」证据。
 *
 * 与 #61 的 `DEMO_SYNC_SNAPSHOT_SOURCE` **不同名不同义**（demo 侧是虚拟盘已确认，
 * live 侧是交易所只读账户返回），两侧不共享常量，也不互相引用。
 */
export const LIVE_SYNC_SNAPSHOT_SOURCE = 'live_readonly_confirmed' as const;

/**
 * 快照最大数据年龄（毫秒）：固定常量，调用方不得放大。
 *
 * 与 #61 的 `DEMO_SYNC_MAX_DATA_AGE_MS` **不同名不同值**（#61 是 60_000）。
 */
export const LIVE_SYNC_MAX_DATA_AGE_MS = 30_000;

/** 逐实体确认状态：只有 `confirmed` 可作为已确认证据。 */
export type LiveConfirmation = 'confirmed' | 'unconfirmed';

/** 快照信封：命名空间、来源与观测时刻是**快照级**事实。 */
export interface LiveSnapshot<T> {
  readonly mode: string;
  readonly account_id: string;
  readonly source: string;
  readonly observed_at: string;
  readonly entities: readonly T[];
}

/** 实盘账户报告（余额 / 权益）。 */
export interface LiveAccountReport {
  readonly entity_id: string;
  readonly base_currency: string;
  readonly total_equity: string;
  /** 累计手续费（不含资金费）。 */
  readonly fee_total: string;
  readonly observed_at: string;
  readonly confirmation: LiveConfirmation;
}

/** 实盘持仓。 */
export interface LivePosition {
  readonly entity_id: string;
  readonly position_id: string;
  readonly instId: string;
  readonly base_ccy: string;
  readonly quote_ccy: string;
  /** 归属必须明确：`strategy`（本系统策略仓）或 `external`（账户内既有仓位）。 */
  readonly ownership: 'strategy' | 'external';
  readonly direction: 'long' | 'short';
  readonly state: 'opening' | 'open' | 'closing' | 'closed' | 'external';
  readonly quantity: string;
  readonly average_entry_price: string;
  readonly realized_pnl: string;
  readonly margin: string;
  readonly leverage: string;
  readonly opened_at: string;
  readonly updated_at: string;
  readonly confirmation: LiveConfirmation;
}

/**
 * 实盘委托：**本次同步返回的委托集合**。
 *
 * 集合语义（契约 v1.1 §3.9）：至少必须覆盖**能解释本次成交集合的全部委托**，
 * 即活动委托（`new` / `open` / `partially_filled`）**+ 与成交相关的已终结委托**
 * （`filled` / `canceled` / `rejected`）。
 *
 * 已终结委托允许出现在集合中：其 `filled_quantity` 仍受规则 2 约束
 * （= 其关联成交量之和）。
 */
export interface LiveOrder {
  readonly entity_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: 'buy' | 'sell';
  readonly order_type: 'limit' | 'market';
  readonly state: 'new' | 'open' | 'partially_filled' | 'filled' | 'canceled' | 'rejected';
  readonly price: string | null;
  readonly quantity: string;
  readonly filled_quantity: string;
  readonly average_price: string | null;
  readonly fee_total: string;
  readonly currency: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly confirmation: LiveConfirmation;
}

/** 实盘成交。 */
export interface LiveFill {
  readonly entity_id: string;
  readonly fill_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: 'buy' | 'sell';
  readonly quantity: string;
  readonly price: string;
  readonly fee_rate: string;
  readonly fee_amount: string;
  readonly fee_currency: string;
  readonly liquidity: 'maker' | 'taker';
  readonly filled_at: string;
  readonly confirmation: LiveConfirmation;
}

/**
 * 独立只读查询端口。
 *
 * **类型上不存在任何写方法**：没有下单 / 撤单 / 改单 / 保护写入口，
 * 也不复用任何带写能力的传输口。这是「只读就绪件」在类型层面的保证。
 */
export interface LiveReadOnlyQueryPort {
  readonly name: string;
  readonly writable: false;
  queryAccountReport(scope: TradeScope): Promise<LiveSnapshot<LiveAccountReport>>;
  queryPositions(scope: TradeScope): Promise<LiveSnapshot<LivePosition>>;
  queryOrders(scope: TradeScope): Promise<LiveSnapshot<LiveOrder>>;
  queryFills(scope: TradeScope): Promise<LiveSnapshot<LiveFill>>;
}

/**
 * 端口「无写方法」的类型级断言：新增任何写方法都会让它变成 `false`。
 */
export type LiveReadOnlyPortIsWriteFree = Exclude<
  keyof LiveReadOnlyQueryPort,
  'name' | 'writable' | 'queryAccountReport' | 'queryPositions' | 'queryOrders' | 'queryFills'
> extends never
  ? true
  : false;

/** 运行时同义的只读断言（供宿主层装配端口时校验）。 */
export const LIVE_READ_ONLY_PORT_IS_WRITE_FREE: LiveReadOnlyPortIsWriteFree = true;

// ============================================================ 诊断标签与结果

/**
 * 内部诊断标签：**不是**对外原因码，不进入任何对外 `reason_code` 字段。
 *
 * 只出现在 `unknowns[].diagnostic` 与证据包中，用来让「为什么未知」可追责。
 */
export type LiveSyncDiagnostic =
  | 'query_failed'
  | 'source_not_verified'
  | 'snapshot_time_invalid'
  | 'snapshot_stale'
  | 'entity_not_confirmed'
  | 'entity_field_missing'
  | 'entity_value_unparseable'
  | 'entity_not_recognized'
  | 'fill_without_order'
  | 'order_fill_quantity_mismatch'
  | 'position_quantity_mismatch'
  | 'position_ownership_unknown'
  | 'account_report_mismatch';

export interface LiveSyncUnknown {
  readonly diagnostic: LiveSyncDiagnostic;
  /** 脱敏后的实体标识（不含自由文本、不含凭证）。 */
  readonly entity: string;
  /** 固定文案（不含价格、数量、凭证、原始异常文本）。 */
  readonly detail: string;
}

/** 对外闸门码：只用既有码集合，不新增。 */
export type LiveSyncGateReasonCode = 'unknown_state_reconcile_required' | 'risk_trading_disarmed';

export interface LiveAccountSummary {
  readonly base_currency: string;
  readonly total_equity: string;
  readonly fee_total: string;
  readonly observed_at: string;
}

/** 只读同步结论。 */
export interface LiveSyncResult {
  readonly mode: string;
  readonly account_id: string;
  readonly status: 'consistent' | 'unknown';
  readonly consistent: boolean;
  readonly unknown_state: boolean;
  /** 同步**从不**授予新增风险权限。 */
  readonly new_risk_allowed: false;
  readonly new_risk_reason_code: LiveSyncGateReasonCode;
  /** 本票不落库：恒为 `false`（不是「写入了 0 行」的表述）。 */
  readonly persisted: false;
  readonly unknowns: readonly LiveSyncUnknown[];
  /** 正常中间态（只报告，不标未知）。 */
  readonly pending: readonly string[];
  readonly account_report: LiveAccountSummary | null;
  /** 五条交叉对账是否已实际执行；早退时为 `false`。 */
  readonly rule_checks_evaluated: boolean;
}

// ============================================================ 形态校验工具

const DECIMAL_TEXT = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
const SIGNED_DECIMAL_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
/**
 * 委托状态集合（live 侧自有常量，不引用 #61 任何符号）：
 * 未终结态 `new` / `open` / `partially_filled` + 已终结态 `filled` / `canceled` / `rejected`。
 *
 * 契约 v1.1 §3.9：委托集合必须覆盖能解释本次成交集合的全部委托，
 * 因此已终结态**合法出现在集合中**。
 */
const LIVE_ORDER_STATES = [
  'new',
  'open',
  'partially_filled',
  'filled',
  'canceled',
  'rejected',
] as const;
const POSITION_STATES = ['opening', 'open', 'closing', 'closed', 'external'] as const;
const POSITION_OWNERSHIPS = ['strategy', 'external'] as const;
const POSITION_DIRECTIONS = ['long', 'short'] as const;
const LIQUIDITIES = ['maker', 'taker'] as const;
const SIDES = ['buy', 'sell'] as const;
const ORDER_TYPES = ['limit', 'market'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function decimalText(value: unknown): string | null {
  return typeof value === 'string' && DECIMAL_TEXT.test(value) ? value : null;
}

function signedDecimalText(value: unknown): string | null {
  return typeof value === 'string' && SIGNED_DECIMAL_TEXT.test(value) ? value : null;
}

function nonNegativeDecimalText(value: unknown): string | null {
  const parsed = decimalText(value);
  return parsed !== null ? parsed : null;
}

function positiveDecimalText(value: unknown): string | null {
  const parsed = decimalText(value);
  return parsed !== null && /[1-9]/.test(parsed) ? parsed : null;
}

function referenceText(value: unknown): string | null {
  return typeof value === 'string' && riskReference(value) ? value : null;
}

function timeText(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(riskTime(value)) ? value : null;
}

function enumText<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

/** 可空十进制字段：缺省即 `null`；给了但不可解析即失败。 */
function nullableDecimalText(
  value: unknown,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (value === null || value === undefined) return { ok: true, value: null };
  const parsed = decimalText(value);
  return parsed === null ? { ok: false } : { ok: true, value: parsed };
}

/** 疑似凭证 / 密钥形态的引用：形态上像安全引用，内容上不能当业务标识回显。 */
const SENSITIVE_REFERENCE_PREFIX = /^(?:sk|pk|api[_-]?key|secret|token|bearer)[ _-]/i;

function isSensitiveReference(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (SENSITIVE_REFERENCE_PREFIX.test(value)) return true;
  const parts = value.split(/[_\-:.@]+/);
  return (
    parts.length >= 4 &&
    parts.every(part => /^[A-Z0-9]+$/.test(part)) &&
    parts.some(part => /^\d+$/.test(part))
  );
}

/** 业务标识：形态合法**且**不像凭证，才可回显。 */
function entityReferenceText(value: unknown): string | null {
  const reference = referenceText(value);
  return reference !== null && !isSensitiveReference(reference) ? reference : null;
}

/** 脱敏实体标识：只保留安全引用形态；否则退化为固定占位符，不回显原文。 */
function safeEntity(value: unknown): string {
  return entityReferenceText(value) ?? 'invalid';
}

/** 自由文本一律不进诊断信息。 */
const DETAILS: Readonly<Record<LiveSyncDiagnostic, string>> = {
  query_failed: '实盘只读查询未返回可确认结果',
  source_not_verified: '快照来源不是已验证的实盘只读来源',
  snapshot_time_invalid: '快照观测时刻不可解析或落在判定时刻之后',
  snapshot_stale: '快照超出最大数据年龄',
  entity_not_confirmed: '实体未标记为已确认',
  entity_field_missing: '实体缺少必填字段',
  entity_value_unparseable: '实体字段取值不可解析',
  entity_not_recognized: '实体无法识别',
  fill_without_order: '成交无法归属到本次委托集合中的委托',
  order_fill_quantity_mismatch: '委托已成交数量与其关联成交数量之和不一致',
  position_quantity_mismatch: '持仓数量与关联成交不自洽',
  position_ownership_unknown: '持仓归属缺失或不可判定',
  account_report_mismatch: '账户报告字段不完备或与持仓、委托矛盾',
};

function unknown(diagnostic: LiveSyncDiagnostic, entity: unknown): LiveSyncUnknown {
  return { diagnostic, entity: safeEntity(entity), detail: DETAILS[diagnostic] };
}

// ============================================================ 实体校验

type Validation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly unknown: LiveSyncUnknown };

function validateAccountReport(raw: unknown): Validation<LiveAccountReport> {
  if (!isRecord(raw)) {
    return { ok: false, unknown: unknown('account_report_mismatch', 'invalid') };
  }
  if (raw.confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', raw.entity_id) };
  }
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  const baseCurrency = referenceText(raw.base_currency);
  const totalEquity = signedDecimalText(raw.total_equity);
  const feeTotal = signedDecimalText(raw.fee_total);
  const observedAt = timeText(raw.observed_at);
  // 账户报告的字段完备性归入规则 5：缺失或不可解析都记 `account_report_mismatch`。
  if (
    entityId === null ||
    entityReferenceText(entityId) === null ||
    baseCurrency === null ||
    totalEquity === null ||
    feeTotal === null ||
    observedAt === null
  ) {
    return { ok: false, unknown: unknown('account_report_mismatch', entityId) };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId,
      base_currency: baseCurrency,
      total_equity: totalEquity,
      fee_total: feeTotal,
      observed_at: observedAt,
      confirmation: 'confirmed',
    },
  };
}

function validatePosition(raw: unknown): Validation<LivePosition> {
  if (!isRecord(raw)) {
    return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  }
  if (raw.confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', raw.entity_id) };
  }
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  const positionId = typeof raw.position_id === 'string' ? raw.position_id : null;
  const instId = referenceText(raw.instId);
  const baseCcy = referenceText(raw.base_ccy);
  const quoteCcy = referenceText(raw.quote_ccy);
  if (
    entityId === null ||
    positionId === null ||
    entityReferenceText(entityId) === null ||
    entityReferenceText(positionId) === null ||
    instId === null ||
    baseCcy === null ||
    quoteCcy === null
  ) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId) };
  }
  // 规则 4：归属必须明确（`strategy` / `external`）；缺失或不可判定即未知。
  const ownership = enumText(raw.ownership, POSITION_OWNERSHIPS);
  if (ownership === null) {
    return { ok: false, unknown: unknown('position_ownership_unknown', positionId) };
  }
  const direction = enumText(raw.direction, POSITION_DIRECTIONS);
  const state = enumText(raw.state, POSITION_STATES);
  if (direction === null || state === null) {
    return { ok: false, unknown: unknown('entity_not_recognized', positionId) };
  }
  const quantity = decimalText(raw.quantity);
  const averageEntryPrice = decimalText(raw.average_entry_price);
  const realizedPnl = signedDecimalText(raw.realized_pnl);
  const margin = decimalText(raw.margin);
  const leverage = decimalText(raw.leverage);
  if (quantity === null || averageEntryPrice === null) {
    return { ok: false, unknown: unknown('entity_value_unparseable', positionId) };
  }
  if (realizedPnl === null || margin === null || leverage === null) {
    return { ok: false, unknown: unknown('entity_field_missing', positionId) };
  }
  const openedAt = timeText(raw.opened_at);
  const updatedAt = timeText(raw.updated_at);
  if (openedAt === null || updatedAt === null) {
    return { ok: false, unknown: unknown('entity_field_missing', positionId) };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId,
      position_id: positionId,
      instId,
      base_ccy: baseCcy,
      quote_ccy: quoteCcy,
      ownership,
      direction,
      state,
      quantity,
      average_entry_price: averageEntryPrice,
      realized_pnl: realizedPnl,
      margin,
      leverage,
      opened_at: openedAt,
      updated_at: updatedAt,
      confirmation: 'confirmed',
    },
  };
}

function validateOrder(raw: unknown): Validation<LiveOrder> {
  if (!isRecord(raw)) {
    return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  }
  if (raw.confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', raw.entity_id) };
  }
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  const clientOrderId = typeof raw.client_order_id === 'string' ? raw.client_order_id : null;
  const instId = referenceText(raw.instId);
  const side = enumText(raw.side, SIDES);
  const orderType = enumText(raw.order_type, ORDER_TYPES);
  const state = enumText(raw.state, LIVE_ORDER_STATES);
  const currency = referenceText(raw.currency);
  if (
    entityId === null ||
    clientOrderId === null ||
    entityReferenceText(entityId) === null ||
    entityReferenceText(clientOrderId) === null ||
    instId === null ||
    side === null ||
    orderType === null ||
    currency === null
  ) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId) };
  }
  // 状态不在委托状态集合内（含缺失）即视为无法识别；已终结态属于合法集合成员。
  if (state === null) {
    return { ok: false, unknown: unknown('entity_not_recognized', clientOrderId) };
  }
  const quantity = positiveDecimalText(raw.quantity);
  const filledQuantity = nonNegativeDecimalText(raw.filled_quantity);
  const feeTotal = nonNegativeDecimalText(raw.fee_total);
  const price = nullableDecimalText(raw.price);
  const averagePrice = nullableDecimalText(raw.average_price);
  if (!price.ok || !averagePrice.ok) {
    return { ok: false, unknown: unknown('entity_value_unparseable', clientOrderId) };
  }
  if (quantity === null || filledQuantity === null) {
    return { ok: false, unknown: unknown('entity_value_unparseable', clientOrderId) };
  }
  if (feeTotal === null) {
    return { ok: false, unknown: unknown('entity_field_missing', clientOrderId) };
  }
  if (Decimal.parse(filledQuantity).compare(Decimal.parse(quantity)) > 0) {
    return { ok: false, unknown: unknown('entity_not_recognized', clientOrderId) };
  }
  const createdAt = timeText(raw.created_at);
  const updatedAt = timeText(raw.updated_at);
  if (createdAt === null || updatedAt === null) {
    return { ok: false, unknown: unknown('entity_field_missing', clientOrderId) };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId,
      client_order_id: clientOrderId,
      instId,
      side,
      order_type: orderType,
      state,
      price: price.value,
      quantity,
      filled_quantity: filledQuantity,
      average_price: averagePrice.value,
      fee_total: feeTotal,
      currency,
      created_at: createdAt,
      updated_at: updatedAt,
      confirmation: 'confirmed',
    },
  };
}

function validateFill(raw: unknown): Validation<LiveFill> {
  if (!isRecord(raw)) {
    return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  }
  if (raw.confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', raw.entity_id) };
  }
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  const fillId = typeof raw.fill_id === 'string' ? raw.fill_id : null;
  const clientOrderId = typeof raw.client_order_id === 'string' ? raw.client_order_id : null;
  const instId = referenceText(raw.instId);
  const side = enumText(raw.side, SIDES);
  const liquidity = enumText(raw.liquidity, LIQUIDITIES);
  const feeCurrency = referenceText(raw.fee_currency);
  if (
    entityId === null ||
    fillId === null ||
    clientOrderId === null ||
    entityReferenceText(entityId) === null ||
    entityReferenceText(fillId) === null ||
    entityReferenceText(clientOrderId) === null ||
    instId === null ||
    side === null ||
    liquidity === null ||
    feeCurrency === null
  ) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId) };
  }
  const quantity = positiveDecimalText(raw.quantity);
  const price = decimalText(raw.price);
  const feeRate = decimalText(raw.fee_rate);
  const feeAmount = nonNegativeDecimalText(raw.fee_amount);
  if (quantity === null || price === null || feeRate === null) {
    return { ok: false, unknown: unknown('entity_value_unparseable', fillId) };
  }
  if (feeAmount === null) {
    return { ok: false, unknown: unknown('entity_field_missing', fillId) };
  }
  const filledAt = timeText(raw.filled_at);
  if (filledAt === null) {
    return { ok: false, unknown: unknown('entity_field_missing', fillId) };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId,
      fill_id: fillId,
      client_order_id: clientOrderId,
      instId,
      side,
      quantity,
      price,
      fee_rate: feeRate,
      fee_amount: feeAmount,
      fee_currency: feeCurrency,
      liquidity,
      filled_at: filledAt,
      confirmation: 'confirmed',
    },
  };
}

// ============================================================ 快照级校验

interface Envelope<T> {
  readonly unknown: LiveSyncUnknown | null;
  readonly entities: readonly T[];
  readonly observed_at: string | null;
}

/**
 * 快照信封校验：命名空间、来源、观测时刻与实体容器。
 *
 * **跨命名空间直接拒绝**（抛 `trade_scope_violation`），不降级为「查询失败」。
 */
function checkEnvelope<T>(
  snapshot: unknown,
  scope: TradeScope,
  label: string,
): Envelope<T> {
  if (!isRecord(snapshot)) {
    return { unknown: unknown('entity_field_missing', label), entities: [], observed_at: null };
  }
  if (snapshot.mode !== scope.mode || snapshot.account_id !== scope.account_id) {
    throw new TradeError('trade_scope_violation', '实盘快照的命名空间与请求不一致', {
      expected_mode: scope.mode,
      actual_mode: typeof snapshot.mode === 'string' ? snapshot.mode : 'invalid',
      account_id_length: typeof snapshot.account_id === 'string' ? snapshot.account_id.length : 0,
    });
  }
  if (snapshot.source !== LIVE_SYNC_SNAPSHOT_SOURCE) {
    return { unknown: unknown('source_not_verified', label), entities: [], observed_at: null };
  }
  const observedAt = timeText(snapshot.observed_at);
  if (observedAt === null) {
    return { unknown: unknown('snapshot_time_invalid', label), entities: [], observed_at: null };
  }
  if (!Array.isArray(snapshot.entities)) {
    return { unknown: unknown('entity_field_missing', label), entities: [], observed_at: null };
  }
  return { unknown: null, entities: snapshot.entities as readonly T[], observed_at: observedAt };
}

// ============================================================ 交叉对账

/**
 * 规则 5：账户报告（余额 / 权益）字段完备且非矛盾。
 *
 * 矛盾口径（固定、可复核）：
 * - 权益为负；
 * - 手续费为负；
 * - 持仓保证金合计超过权益；
 * - 持仓保证金合计 + 委托集合未成交占用超过权益。
 */
function accountReportConsistent(
  report: LiveAccountReport,
  positions: readonly LivePosition[],
  orders: readonly LiveOrder[],
): boolean {
  const equity = Decimal.parse(report.total_equity);
  if (equity.isNegative()) return false;
  if (Decimal.parse(report.fee_total).isNegative()) return false;
  let occupied = Decimal.ZERO;
  for (const position of positions) {
    occupied = occupied.add(Decimal.parse(position.margin));
  }
  for (const order of orders) {
    const remaining = Decimal.parse(order.quantity).subtract(Decimal.parse(order.filled_quantity));
    if (remaining.isNegative()) return false;
    if (order.price === null) continue;
    occupied = occupied.add(remaining.multiply(Decimal.parse(order.price)));
  }
  return occupied.compare(equity) <= 0;
}

// ============================================================ 同步主体

export interface LiveSyncInput {
  readonly scope: TradeScope;
  readonly query: LiveReadOnlyQueryPort;
  /** 判定时刻（RFC3339）。 */
  readonly now: string;
}

function accountSummaryOf(report: LiveAccountReport): LiveAccountSummary {
  return {
    base_currency: report.base_currency,
    total_equity: report.total_equity,
    fee_total: report.fee_total,
    observed_at: report.observed_at,
  };
}

function unknownResult(
  scope: TradeScope,
  unknowns: readonly LiveSyncUnknown[],
  pending: readonly string[],
  accountReport: LiveAccountSummary | null,
  ruleChecksEvaluated: boolean,
): LiveSyncResult {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    status: 'unknown',
    consistent: false,
    unknown_state: true,
    new_risk_allowed: false,
    new_risk_reason_code: 'unknown_state_reconcile_required',
    persisted: false,
    unknowns,
    pending,
    account_report: accountReport,
    rule_checks_evaluated: ruleChecksEvaluated,
  };
}

function consistentResult(
  scope: TradeScope,
  pending: readonly string[],
  accountReport: LiveAccountSummary,
): LiveSyncResult {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    status: 'consistent',
    consistent: true,
    unknown_state: false,
    new_risk_allowed: false,
    // 同步**从不**授予新增风险权限：一致也仍然是「交易未启用」。
    new_risk_reason_code: 'risk_trading_disarmed',
    persisted: false,
    unknowns: [],
    pending,
    account_report: accountReport,
    rule_checks_evaluated: true,
  };
}

/**
 * 实盘只读同步 + 交叉对账。
 *
 * 顺序固定（fail-closed）：
 * 1. 取四类只读快照；
 * 2. 逐类形态 / 新鲜度 / 来源校验；
 * 3. 五条交叉对账；
 * 4. 风险闸门（新增风险恒关闭）；
 * 5. 输出结论。
 *
 * 第 1~2 步只要有一条不通过，**结论为 `unknown` 且未知条目全部列出**；
 * 第 3 步出现任何一条不自洽，同样结论 `unknown`（不输出「部分成功即一致」）。
 */
export async function runLiveSync(input: LiveSyncInput): Promise<LiveSyncResult> {
  const scope = makeScope(input.scope.mode, input.scope.account_id);
  const now = timeText(input.now);
  if (now === null) {
    throw new TradeError('trade_invalid_argument', '判定时刻必须是可解析的时间戳', {});
  }
  // 只读同步只接受实盘命名空间：沙盘 / 虚拟盘的读取一律拒绝。
  if (scope.mode !== 'live') {
    throw new TradeError('trade_invalid_argument', '只读同步只接受实盘命名空间', {
      mode_length: scope.mode.length,
    });
  }

  const pending: string[] = [];
  const unknowns: LiveSyncUnknown[] = [];

  let accountSnapshot: LiveSnapshot<LiveAccountReport>;
  let positionSnapshot: LiveSnapshot<LivePosition>;
  let orderSnapshot: LiveSnapshot<LiveOrder>;
  let fillSnapshot: LiveSnapshot<LiveFill>;
  try {
    accountSnapshot = await input.query.queryAccountReport(scope);
    positionSnapshot = await input.query.queryPositions(scope);
    orderSnapshot = await input.query.queryOrders(scope);
    fillSnapshot = await input.query.queryFills(scope);
  } catch (error) {
    // 跨命名空间拒绝是**隔离边界**，不是一条数据的问题：直接重抛，不降级。
    if (isTradeError(error) && error.code === 'trade_scope_violation') throw error;
    // 其余端口异常（可能携带凭证）：不记录原始异常文本，按状态未知 fail closed。
    return unknownResult(scope, [unknown('query_failed', 'query')], pending, null, false);
  }

  // ---- 闸门 1：命名空间（越界已在上抛）与来源 ----
  const accountEnvelope = checkEnvelope<LiveAccountReport>(accountSnapshot, scope, 'account');
  const positionEnvelope = checkEnvelope<LivePosition>(positionSnapshot, scope, 'positions');
  const orderEnvelope = checkEnvelope<LiveOrder>(orderSnapshot, scope, 'orders');
  const fillEnvelope = checkEnvelope<LiveFill>(fillSnapshot, scope, 'fills');
  for (const envelope of [accountEnvelope, positionEnvelope, orderEnvelope, fillEnvelope]) {
    if (envelope.unknown !== null) unknowns.push(envelope.unknown);
  }
  if (unknowns.length > 0) {
    return unknownResult(scope, unknowns, pending, null, false);
  }

  // ---- 闸门 2：新鲜度（观测时刻不能在未来，也不能超龄） ----
  const nowMs = riskTime(now);
  const observed: readonly (readonly [string, string | null])[] = [
    ['account', accountEnvelope.observed_at],
    ['positions', positionEnvelope.observed_at],
    ['orders', orderEnvelope.observed_at],
    ['fills', fillEnvelope.observed_at],
  ];
  for (const [label, at] of observed) {
    if (at === null) {
      unknowns.push(unknown('snapshot_time_invalid', label));
      continue;
    }
    const atMs = riskTime(at);
    if (atMs > nowMs) {
      unknowns.push(unknown('snapshot_time_invalid', label));
      continue;
    }
    if (nowMs - atMs > LIVE_SYNC_MAX_DATA_AGE_MS) {
      unknowns.push(unknown('snapshot_stale', label));
    }
  }
  if (unknowns.length > 0) {
    return unknownResult(scope, unknowns, pending, null, false);
  }

  // ---- 闸门 3：实体形态与确认状态 ----
  let accountReport: LiveAccountReport | null = null;
  if (accountEnvelope.entities.length === 0) {
    unknowns.push(unknown('account_report_mismatch', 'account'));
  } else if (accountEnvelope.entities.length > 1) {
    unknowns.push(unknown('entity_not_recognized', 'account'));
  } else {
    const validated = validateAccountReport(accountEnvelope.entities[0]);
    if (!validated.ok) unknowns.push(validated.unknown);
    else accountReport = validated.value;
  }
  const positions: LivePosition[] = [];
  for (const raw of positionEnvelope.entities) {
    const validated = validatePosition(raw);
    if (!validated.ok) unknowns.push(validated.unknown);
    else positions.push(validated.value);
  }
  const orders: LiveOrder[] = [];
  for (const raw of orderEnvelope.entities) {
    const validated = validateOrder(raw);
    if (!validated.ok) unknowns.push(validated.unknown);
    else orders.push(validated.value);
  }
  const fills: LiveFill[] = [];
  for (const raw of fillEnvelope.entities) {
    const validated = validateFill(raw);
    if (!validated.ok) unknowns.push(validated.unknown);
    else fills.push(validated.value);
  }
  if (unknowns.length > 0 || accountReport === null) {
    return unknownResult(scope, unknowns, pending, null, false);
  }
  const summary = accountSummaryOf(accountReport);

  // ---- 闸门 4：五条交叉对账 ----
  const ordersByClientId = new Map<string, LiveOrder>();
  for (const order of orders) {
    if (ordersByClientId.has(order.client_order_id)) {
      unknowns.push(unknown('entity_not_recognized', order.client_order_id));
      continue;
    }
    ordersByClientId.set(order.client_order_id, order);
  }

  // 规则 1（契约 v1.1）：成交必须能关联到**本次委托集合**中的委托。
  // 判定依据是「集合是否覆盖成交」，不是「委托是否终结」：委托集合含活动委托
  // 与已终结委托，已终结委托同样能解释其成交；集合缺失解释某笔成交的委托才判未知。
  for (const fill of fills) {
    if (!ordersByClientId.has(fill.client_order_id)) {
      unknowns.push(unknown('fill_without_order', fill.fill_id));
    }
  }

  // 规则 2：委托已成交数量 = 其关联成交数量之和。
  const filledByClientId = new Map<string, Decimal>();
  for (const fill of fills) {
    const current = filledByClientId.get(fill.client_order_id) ?? Decimal.ZERO;
    filledByClientId.set(fill.client_order_id, current.add(Decimal.parse(fill.quantity)));
  }
  for (const order of orders) {
    const sum = filledByClientId.get(order.client_order_id) ?? Decimal.ZERO;
    if (!sum.equals(Decimal.parse(order.filled_quantity))) {
      unknowns.push(unknown('order_fill_quantity_mismatch', order.client_order_id));
    }
  }

  // 规则 3：持仓数量与关联成交自洽（按标的净买入 / 净卖出复算）。
  const netByInstrument = new Map<string, { readonly buy: Decimal; readonly sell: Decimal }>();
  for (const fill of fills) {
    const current = netByInstrument.get(fill.instId) ?? { buy: Decimal.ZERO, sell: Decimal.ZERO };
    const quantity = Decimal.parse(fill.quantity);
    netByInstrument.set(
      fill.instId,
      fill.side === 'buy'
        ? { buy: current.buy.add(quantity), sell: current.sell }
        : { buy: current.buy, sell: current.sell.add(quantity) },
    );
  }
  for (const position of positions) {
    if (position.ownership !== 'strategy') {
      // 外部归属的仓位不由本账户成交解释：只报告，不做数量复算。
      if (!pending.includes('external_position_not_cross_checked')) {
        pending.push('external_position_not_cross_checked');
      }
      continue;
    }
    const net = netByInstrument.get(position.instId);
    if (net === undefined) {
      unknowns.push(unknown('position_quantity_mismatch', position.position_id));
      continue;
    }
    const expected =
      position.direction === 'long'
        ? net.buy.subtract(net.sell)
        : net.sell.subtract(net.buy);
    if (!expected.equals(Decimal.parse(position.quantity))) {
      unknowns.push(unknown('position_quantity_mismatch', position.position_id));
    }
  }

  // 规则 4：持仓归属可判定 —— 已在实体校验阶段判定（缺失即 `position_ownership_unknown`）。

  // 规则 5：账户报告字段完备且非矛盾。
  if (!accountReportConsistent(accountReport, positions, orders)) {
    unknowns.push(unknown('account_report_mismatch', accountReport.entity_id));
  }

  if (unknowns.length > 0) {
    return unknownResult(scope, unknowns, pending, summary, true);
  }

  // ---- 闸门 5：风险闸门（新增风险恒关闭） → 输出结论 ----
  return consistentResult(scope, pending, summary);
}
