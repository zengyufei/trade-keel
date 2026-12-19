/**
 * T6 虚拟盘只读同步与重连对账（REQ-T6-03 / #61）。
 *
 * 本模块是 #61 的唯一新增实现面：**独立只读查询端口 + fail-closed 对账**。
 *
 * 四条硬纪律（契约 v1）：
 *
 * 1. **只读端口独立**：`DemoReadOnlyQueryPort` 只有查询方法，没有下单 / 撤单入口，
 *    也不复用 #59 的 `FakeDemoTransport`（`writable = false`、无查询方法）。
 *    超时路径只查单 / 查成交，**永不重发**。
 * 2. **exchange-confirmed 与 local 分离**：只有端口返回的、来源标记为
 *    {@link DEMO_SYNC_SNAPSHOT_SOURCE} 且逐实体 `confirmed` 的快照，才算「虚拟盘已确认」证据；
 *    本地账本 / 重放 / 推测都不能升级成已确认。
 * 3. **fail-closed 对账顺序**：scope 与来源 → 字段 / 新鲜度 / 归属 → 交叉对账 →
 *    仅 exchange-confirmed 增量幂等写入 → 输出同步结果与未知清单 → 新增风险交 #60 闸门。
 *    任一步不通过即进入风险未知，**一行都不写**，只保留只读查询恢复。
 * 4. **对外只用既有码**：对外 `reason_code` 只有 `unknown_state_reconcile_required`
 *    与 `risk_trading_disarmed`（契约 §9.2 既有码）。本模块内部的
 *    {@link DemoSyncDiagnostic} 是**诊断标签**，不写进任何 `reason_code` 字段，
 *    也不新增大写类别码。
 *
 * 本模块是纯 TypeScript：不 import Node / Electron API，不联网，不读环境变量
 * （契约 §1；`scripts/scan-trade-boundary.mjs` 静态锁定）。
 */

import { riskReference, riskTime } from './account-risk';
import { Decimal } from './decimal';
import { isTradeError, TradeError } from './errors';
import { parseInstrument } from './instrument-authorization';
import { buildFeeEntry } from './ledger';
import { makeScope, scopeEquals, type TradeScope } from './modes';
import { makeClientIntentId } from './order-intent';
import {
  PROTECTION_COVERING_STATES,
  reconcileFills,
  replayFills,
  sha256Hex,
  type FillEvidence,
} from './protection';
import type { FillRow, LedgerEntryRow, OrderRow, PositionRow, TradeRepository } from './repository';

// ============================================================ 只读查询端口

/**
 * 快照来源标记：只有这个标记的快照才可能是「虚拟盘已确认」证据。
 *
 * 固定值不可由调用方替换：来源不可验证即按未知处理，不做「差不多就算」的降级。
 */
export const DEMO_SYNC_SNAPSHOT_SOURCE = 'demo_fake_confirmed' as const;

/**
 * 快照最大数据年龄（毫秒）：显式常量，测试与证据表引用同一个值。
 *
 * 与 #60 的 `ADMISSION_MAX_DATA_AGE_MS` 同量级，但**独立**：本模块不共享 #60 的口径，
 * 也不改写它。
 */
export const DEMO_SYNC_MAX_DATA_AGE_MS = 60_000;

/**
 * 同步路径写入的意图行角色：**最小关联行**（R1 / #197）。
 *
 * 意图行只为满足 `orders.intent_id` 外键而存在，**不承载订单状态**：
 * 订单的成交事实以「已确认快照」为唯一来源，读取路径见 `./order-state-facts`。
 * 该行状态沿用仓储既有 `awaiting_submit`，本票不改写 #60 的意图状态机。
 */
export const DEMO_SYNC_INTENT_ROLE = 'link_only';

/** 逐实体确认状态：只有 `confirmed` 可以作为已确认证据。 */
export type ExchangeConfirmation = 'confirmed' | 'unconfirmed';

/** 快照信封：scope、来源、观测时刻是**快照级**事实。 */
export interface DemoSyncSnapshot<T> {
  readonly mode: string;
  readonly account_id: string;
  readonly source: string;
  readonly observed_at: string;
  readonly entities: readonly T[];
}

export interface ExchangeConfirmedOrder {
  /** 实体标识（交易所订单号）。 */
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
  readonly confirmation: ExchangeConfirmation;
}

export interface ExchangeConfirmedFill {
  /** 实体标识（成交号）。 */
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
  readonly confirmation: ExchangeConfirmation;
}

export interface ExchangeConfirmedPosition {
  /** 实体标识（持仓号）。 */
  readonly entity_id: string;
  readonly position_id: string;
  readonly instId: string;
  readonly base_ccy: string;
  readonly quote_ccy: string;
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
  readonly confirmation: ExchangeConfirmation;
}

/** 虚拟盘模拟环境回报（账户级快照）。 */
export interface ExchangeConfirmedAccountReport {
  readonly entity_id: string;
  readonly base_currency: string;
  readonly total_equity: string;
  /** 累计手续费（不含资金费）。 */
  readonly fee_total: string;
  readonly observed_at: string;
  readonly confirmation: ExchangeConfirmation;
}

/**
 * 独立只读查询端口。
 *
 * **没有**下单 / 撤单方法：这是与 #59 `ExchangeTransport` 的本质区别，
 * 也是「超时只查询、不重发」在类型层面的保证 —— 端口上不存在重发入口。
 */
export interface DemoReadOnlyQueryPort {
  readonly name: string;
  readonly writable: false;
  queryOrders(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedOrder>>;
  queryFills(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedFill>>;
  queryPositions(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedPosition>>;
  queryAccountReport(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedAccountReport>>;
}

// ============================================================ 诊断标签与结果

/**
 * 内部诊断标签：**不是**契约原因码，不进入任何对外 `reason_code` 字段。
 *
 * 保留它们是为了让「为什么未知」可追责（证据包逐条列出），而不是新增对外码。
 */
export type DemoSyncDiagnostic =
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
  | 'order_progress_regression'
  | 'order_content_conflict'
  | 'local_order_not_confirmed'
  | 'local_fill_not_confirmed'
  | 'local_position_not_confirmed'
  | 'position_quantity_mismatch'
  | 'position_content_conflict'
  | 'account_report_mismatch'
  | 'fill_content_conflict'
  | 'order_fee_mismatch'
  | 'ledger_fee_mismatch'
  | 'protection_without_fills'
  | 'protection_exceeds_position';

export interface DemoSyncUnknown {
  readonly diagnostic: DemoSyncDiagnostic;
  /** 脱敏后的实体标识（不含自由文本）。 */
  readonly entity: string;
  /** 固定文案（不含价格、数量、凭证、原始异常）。 */
  readonly detail: string;
}

/** 对外闸门码：只用契约 §9.2 既有码。 */
export type DemoSyncGateReasonCode = 'unknown_state_reconcile_required' | 'risk_trading_disarmed';

export interface DemoSyncApplied {
  readonly orders: number;
  readonly fills: number;
  readonly positions: number;
  readonly ledger_entries: number;
  /** 幂等跳过（已存在且内容一致）的行数。 */
  readonly skipped_duplicates: number;
  /** 已存在但内容推进、被就地更新的行数。 */
  readonly updated: number;
}

/** 内部可变的写入计数（对外仍是只读视图）。 */
interface AppliedCounts {
  orders: number;
  fills: number;
  positions: number;
  ledger_entries: number;
  skipped_duplicates: number;
  updated: number;
}

export interface DemoSyncAccountSummary {
  readonly base_currency: string;
  readonly total_equity: string;
  readonly fee_total: string;
  readonly observed_at: string;
}

export interface DemoSyncResult {
  readonly mode: string;
  readonly account_id: string;
  /** `consistent` = 对账通过且已幂等落库；`unknown` = 风险未知，一行未写。 */
  readonly status: 'consistent' | 'unknown';
  readonly consistent: boolean;
  readonly unknown_state: boolean;
  /** 同步**从不**授予开仓权限。 */
  readonly new_risk_allowed: false;
  readonly new_risk_reason_code: DemoSyncGateReasonCode;
  readonly applied: DemoSyncApplied;
  readonly unknowns: readonly DemoSyncUnknown[];
  /** 正常中间态（只报告，不标未知）。 */
  readonly pending: readonly string[];
  readonly account_report: DemoSyncAccountSummary | null;
  /**
   * **已通过字段 / 确认状态校验的成交集合**（闸门 3 的产物）。
   *
   * 这是「快照已确认成交」的**唯一**来源：调用方（例如 #40 恢复对账的规则 2 判据）
   * 必须使用它，**不得**改用未校验的原始快照成交 —— 否则「#40 与 #61 同一结论」的
   * 前提会被破坏（#61 判未知的实体不得被 #40 当成已确认证据）。
   */
  readonly confirmed_fills: readonly ExchangeConfirmedFill[];
  /** #61 已完成规则检查时为 true；闸门 1~3 早退时为 false。 */
  readonly rule_checks_evaluated: boolean;
}

// ============================================================ 形态校验

const DECIMAL_TEXT = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
const SIGNED_DECIMAL_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
const ORDER_STATES = ['new', 'open', 'partially_filled', 'filled', 'canceled', 'rejected'] as const;
const POSITION_STATES = ['opening', 'open', 'closing', 'closed', 'external'] as const;
const POSITION_OWNERSHIPS = ['strategy', 'external'] as const;
const POSITION_DIRECTIONS = ['long', 'short'] as const;
const LIQUIDITIES = ['maker', 'taker'] as const;
const SIDES = ['buy', 'sell'] as const;
const ORDER_TYPES = ['limit', 'market'] as const;
const CONFIRMATIONS = ['confirmed', 'unconfirmed'] as const;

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
  return parsed !== null && !parsed.startsWith('-') ? parsed : null;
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

/** 可空十进制字段：缺省即 null（不是零值默认）；给了但不可解析即失败。 */
function nullableDecimalText(
  value: unknown,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (value === null || value === undefined) return { ok: true, value: null };
  const parsed = decimalText(value);
  return parsed === null ? { ok: false } : { ok: true, value: parsed };
}

/** 脱敏实体标识：只保留安全引用形态；否则退化为固定占位符，不回显原文。 */
/** 字段是否存在（区分「缺失」与「给了但不可解析」）。 */
function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/**
 * 疑似凭证 / 密钥形态的引用：形态上像安全引用，内容上不能当业务标识回显。
 *
 * 判定口径与 #60 的净化规则同源（凭证前缀 + 全大写分段式标记）。
 */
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

function safeEntity(value: unknown): string {
  return entityReferenceText(value) ?? 'invalid';
}

/** 自由文本一律不进诊断信息。 */
const DETAILS: Readonly<Record<DemoSyncDiagnostic, string>> = {
  query_failed: '虚拟盘只读查询未返回可确认结果',
  source_not_verified: '快照来源不是已验证的虚拟盘只读来源',
  snapshot_time_invalid: '快照观测时刻不可解析',
  snapshot_stale: '快照超出最大数据年龄',
  entity_not_confirmed: '实体未标记为已确认',
  entity_field_missing: '实体缺少必填字段',
  entity_value_unparseable: '实体字段取值不可解析',
  entity_not_recognized: '实体无法识别',
  fill_without_order: '成交无法归属到已知订单',
  order_fill_quantity_mismatch: '订单已成交数量与成交明细不一致',
  order_progress_regression: '订单已成交数量出现回退',
  order_content_conflict: '订单不可变字段与本地已确认记录冲突',
  local_order_not_confirmed: '本地订单未被虚拟盘完整快照确认',
  local_fill_not_confirmed: '本地成交未被虚拟盘完整快照确认',
  local_position_not_confirmed: '本地持仓未被虚拟盘完整快照确认',
  position_quantity_mismatch: '持仓数量无法由已确认成交复算得出',
  position_content_conflict: '持仓不可变字段与本地已确认记录冲突',
  account_report_mismatch: '虚拟盘回报与已确认成交明细不一致',
  fill_content_conflict: '成交不可变字段与本地已确认记录冲突',
  order_fee_mismatch: '订单累计手续费与其已确认成交手续费不一致',
  ledger_fee_mismatch: '账本手续费条目与成交费用不一致',
  protection_without_fills: '存在已生效保护但该持仓没有任何成交记录',
  protection_exceeds_position: '保护数量超过持仓数量',
};

function unknown(diagnostic: DemoSyncDiagnostic, entity: unknown): DemoSyncUnknown {
  return { diagnostic, entity: safeEntity(entity), detail: DETAILS[diagnostic] };
}

// ============================================================ 假数据端口

export interface FakeDemoDataset {
  readonly mode: string;
  readonly account_id: string;
  readonly observed_at: string;
  readonly orders: readonly ExchangeConfirmedOrder[];
  readonly fills: readonly ExchangeConfirmedFill[];
  readonly positions: readonly ExchangeConfirmedPosition[];
  readonly account_report: ExchangeConfirmedAccountReport;
}

/**
 * 本地 fake-only 只读端口：只回放**本地合成**数据，没有网络、没有真实账户。
 *
 * 端口与仓储一样绑定单一命名空间：跨作用域查询按 `trade_scope_violation` 拒绝。
 */
export class FakeDemoReadOnlyQueryPort implements DemoReadOnlyQueryPort {
  readonly name = 'okx-demo-fake-readonly';
  readonly writable = false as const;
  private readonly boundScope: TradeScope;
  private readonly dataset: FakeDemoDataset;

  constructor(dataset: FakeDemoDataset) {
    this.boundScope = makeScope(dataset.mode, dataset.account_id);
    this.dataset = dataset;
  }

  private assertScope(scope: TradeScope): void {
    if (!scopeEquals(scope, this.boundScope)) {
      throw new TradeError('trade_scope_violation', '跨交易模式的读写一律拒绝', {
        expected_mode: this.boundScope.mode,
        actual_mode: scope.mode,
      });
    }
  }

  queryOrders(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedOrder>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: DEMO_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: this.dataset.orders,
    });
  }

  queryFills(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedFill>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: DEMO_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: this.dataset.fills,
    });
  }

  queryPositions(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedPosition>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: DEMO_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: this.dataset.positions,
    });
  }

  queryAccountReport(scope: TradeScope): Promise<DemoSyncSnapshot<ExchangeConfirmedAccountReport>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: DEMO_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: [this.dataset.account_report],
    });
  }
}

// ============================================================ 实体校验

interface ValidatedOrder {
  readonly value: ExchangeConfirmedOrder;
  readonly intent_id: string;
}

function validateOrder(
  raw: unknown,
  scope: TradeScope,
): { readonly ok: true; readonly value: ValidatedOrder } | { readonly ok: false; readonly unknown: DemoSyncUnknown } {
  if (!isRecord(raw)) return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  const clientOrderId = typeof raw.client_order_id === 'string' ? raw.client_order_id : null;
  const instId = typeof raw.instId === 'string' ? raw.instId : null;
  const side = enumText(raw.side, SIDES);
  const orderType = enumText(raw.order_type, ORDER_TYPES);
  const state = enumText(raw.state, ORDER_STATES);
  const quantity = positiveDecimalText(raw.quantity);
  const filledQuantity = nonNegativeDecimalText(raw.filled_quantity);
  const feeTotal = nonNegativeDecimalText(raw.fee_total);
  const price = nullableDecimalText(raw.price);
  const averagePrice = nullableDecimalText(raw.average_price);
  const currency = referenceText(raw.currency);
  const createdAt = timeText(raw.created_at);
  const updatedAt = timeText(raw.updated_at);
  const confirmation = enumText(raw.confirmation, CONFIRMATIONS);

  if (
    entityId === null ||
    clientOrderId === null ||
    instId === null ||
    side === null ||
    orderType === null ||
    state === null ||
    currency === null ||
    createdAt === null ||
    updatedAt === null ||
    confirmation === null
  ) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId ?? 'invalid') };
  }
  if (quantity === null) {
    return {
      ok: false,
      unknown: unknown(present(raw.quantity) ? 'entity_value_unparseable' : 'entity_field_missing', entityId),
    };
  }
  if (filledQuantity === null || feeTotal === null || !price.ok || !averagePrice.ok) {
    return { ok: false, unknown: unknown('entity_value_unparseable', entityId) };
  }
  if (entityReferenceText(entityId) === null || entityReferenceText(clientOrderId) === null) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId) };
  }
  if (confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', entityId) };
  }
  if (parseInstrument(instId) === null) {
    return { ok: false, unknown: unknown('entity_not_recognized', entityId) };
  }
  const value: ExchangeConfirmedOrder = {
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
    confirmation,
  };
  return {
    ok: true,
    value: {
      value,
      // 意图号由订单标识派生（确定性），用于满足 orders → order_intents 外键；
      // 意图状态沿用仓储既有 `ensureOrderIntent`（不改写意图状态机）。
      intent_id: makeClientIntentId(scope, sha256Hex(clientOrderId).slice(0, 16)),
    },
  };
}

function validateFill(
  raw: unknown,
): { readonly ok: true; readonly value: ExchangeConfirmedFill } | { readonly ok: false; readonly unknown: DemoSyncUnknown } {
  if (!isRecord(raw)) return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  const fillId = typeof raw.fill_id === 'string' ? raw.fill_id : null;
  if (entityId === null || fillId === null) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId ?? 'invalid') };
  }
  if (raw.confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', entityId) };
  }
  const clientOrderId = entityReferenceText(raw.client_order_id);
  const instId = typeof raw.instId === 'string' ? raw.instId : null;
  const side = enumText(raw.side, SIDES);
  const quantity = positiveDecimalText(raw.quantity);
  const price = positiveDecimalText(raw.price);
  const feeRate = nonNegativeDecimalText(raw.fee_rate);
  const feeAmount = nonNegativeDecimalText(raw.fee_amount);
  const feeCurrency = referenceText(raw.fee_currency);
  const liquidity = enumText(raw.liquidity, LIQUIDITIES);
  const filledAt = timeText(raw.filled_at);
  if (
    entityReferenceText(entityId) === null ||
    entityReferenceText(fillId) === null ||
    clientOrderId === null ||
    instId === null ||
    side === null ||
    feeCurrency === null ||
    liquidity === null ||
    filledAt === null
  ) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId) };
  }
  if (parseInstrument(instId) === null) {
    return { ok: false, unknown: unknown('entity_not_recognized', entityId) };
  }
  if (quantity === null || price === null || feeRate === null || feeAmount === null) {
    return {
      ok: false,
      unknown: unknown(
        present(raw.quantity) && present(raw.price) && present(raw.fee_rate) && present(raw.fee_amount)
          ? 'entity_value_unparseable'
          : 'entity_field_missing',
        entityId,
      ),
    };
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

function validatePosition(
  raw: unknown,
): { readonly ok: true; readonly value: ExchangeConfirmedPosition } | { readonly ok: false; readonly unknown: DemoSyncUnknown } {
  if (!isRecord(raw)) return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  const positionId = typeof raw.position_id === 'string' ? raw.position_id : null;
  if (entityId === null || positionId === null) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId ?? 'invalid') };
  }
  if (raw.confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', entityId) };
  }
  const instId = typeof raw.instId === 'string' ? raw.instId : null;
  const baseCcy = referenceText(raw.base_ccy);
  const quoteCcy = referenceText(raw.quote_ccy);
  const ownership = enumText(raw.ownership, POSITION_OWNERSHIPS);
  const direction = enumText(raw.direction, POSITION_DIRECTIONS);
  const state = enumText(raw.state, POSITION_STATES);
  const quantity = nonNegativeDecimalText(raw.quantity);
  const averageEntryPrice = nonNegativeDecimalText(raw.average_entry_price);
  const realizedPnl = signedDecimalText(raw.realized_pnl);
  const margin = nonNegativeDecimalText(raw.margin);
  const leverage = nonNegativeDecimalText(raw.leverage);
  const openedAt = timeText(raw.opened_at);
  const updatedAt = timeText(raw.updated_at);
  if (
    entityReferenceText(entityId) === null ||
    entityReferenceText(positionId) === null ||
    instId === null ||
    baseCcy === null ||
    quoteCcy === null ||
    ownership === null ||
    direction === null ||
    state === null ||
    openedAt === null ||
    updatedAt === null
  ) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId) };
  }
  if (parseInstrument(instId) === null) {
    return { ok: false, unknown: unknown('entity_not_recognized', entityId) };
  }
  if (
    quantity === null ||
    averageEntryPrice === null ||
    realizedPnl === null ||
    margin === null ||
    leverage === null
  ) {
    return { ok: false, unknown: unknown('entity_value_unparseable', entityId) };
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

function validateAccountReport(
  raw: unknown,
): { readonly ok: true; readonly value: ExchangeConfirmedAccountReport } | { readonly ok: false; readonly unknown: DemoSyncUnknown } {
  if (!isRecord(raw)) return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  const entityId = typeof raw.entity_id === 'string' ? raw.entity_id : null;
  if (entityId === null) return { ok: false, unknown: unknown('entity_field_missing', 'invalid') };
  if (raw.confirmation !== 'confirmed') {
    return { ok: false, unknown: unknown('entity_not_confirmed', entityId) };
  }
  const baseCurrency = referenceText(raw.base_currency);
  const totalEquity = signedDecimalText(raw.total_equity);
  const feeTotal = nonNegativeDecimalText(raw.fee_total);
  const observedAt = timeText(raw.observed_at);
  if (entityReferenceText(entityId) === null || baseCurrency === null || observedAt === null) {
    return { ok: false, unknown: unknown('entity_field_missing', entityId) };
  }
  if (totalEquity === null || feeTotal === null) {
    return { ok: false, unknown: unknown('entity_value_unparseable', entityId) };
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

function feeEntryFor(fill: {
  readonly fill_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: string;
  readonly quantity: string;
  readonly price: string;
  readonly fee_rate: string;
  readonly fee_amount: string;
  readonly fee_currency: string;
  readonly liquidity: string;
  readonly filled_at: string;
}) {
  return buildFeeEntry({
    ...fill,
    side: fill.side as 'buy' | 'sell',
    liquidity: fill.liquidity as 'maker' | 'taker',
    notional: Decimal.parse(fill.quantity).multiply(Decimal.parse(fill.price)).toString(),
    slice_index: 0,
  });
}

// ============================================================ 快照级校验

interface Envelope<T> {
  readonly unknown: DemoSyncUnknown | null;
  readonly entities: readonly T[];
  readonly observed_at: string | null;
}

/**
 * 快照信封校验：scope、来源。
 *
 * **跨作用域直接拒绝**（抛 `trade_scope_violation`），不是「标未知」——
 * 隔离边界是硬边界，不是一条数据的问题。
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
    throw new TradeError('trade_scope_violation', '虚拟盘快照的命名空间与请求不一致', {
      expected_mode: scope.mode,
      actual_mode: typeof snapshot.mode === 'string' ? snapshot.mode : 'invalid',
      account_id_length: typeof snapshot.account_id === 'string' ? snapshot.account_id.length : 0,
    });
  }
  if (snapshot.source !== DEMO_SYNC_SNAPSHOT_SOURCE) {
    return { unknown: unknown('source_not_verified', label), entities: [], observed_at: null };
  }
  const observedAt = timeText(snapshot.observed_at);
  if (observedAt === null) {
    return { unknown: unknown('snapshot_time_invalid', label), entities: [], observed_at: null };
  }
  // `entities` 缺失或不是数组 = 信封不完整：按未知处理，**不得**降级成空快照。
  if (!Array.isArray(snapshot.entities)) {
    return { unknown: unknown('entity_field_missing', label), entities: [], observed_at: null };
  }
  return { unknown: null, entities: snapshot.entities as readonly T[], observed_at: observedAt };
}

// ============================================================ 同步主体

export interface DemoSyncInput {
  readonly scope: TradeScope;
  readonly repository: TradeRepository;
  readonly query: DemoReadOnlyQueryPort;
  /** 判定时刻（RFC3339）。 */
  readonly now: string;
}

function emptyApplied(): AppliedCounts {
  return { orders: 0, fills: 0, positions: 0, ledger_entries: 0, skipped_duplicates: 0, updated: 0 };
}

function unknownResult(
  scope: TradeScope,
  unknowns: readonly DemoSyncUnknown[],
  applied: AppliedCounts,
  pending: readonly string[],
  accountReport: DemoSyncAccountSummary | null,
  confirmedFills: readonly ExchangeConfirmedFill[],
  ruleChecksEvaluated: boolean,
): DemoSyncResult {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    status: 'unknown',
    consistent: false,
    unknown_state: true,
    new_risk_allowed: false,
    new_risk_reason_code: 'unknown_state_reconcile_required',
    applied,
    unknowns,
    pending,
    account_report: accountReport,
    confirmed_fills: confirmedFills,
    rule_checks_evaluated: ruleChecksEvaluated,
  };
}

/**
 * 只读同步 + 对账 + 幂等落库。
 *
 * 顺序固定（fail-closed）：
 * 1. scope 与来源 → 2. 字段 / 新鲜度 / 归属 → 3. 交叉对账 →
 * 4. 仅 exchange-confirmed 增量幂等写入 → 5. 输出结果与未知清单。
 *
 * 第 1~3 步只要有一条不通过，**返回风险未知且不写任何行**。
 */
export async function runDemoSync(input: DemoSyncInput): Promise<DemoSyncResult> {
  const scope = makeScope(input.scope.mode, input.scope.account_id);
  const now = timeText(input.now);
  if (now === null) {
    throw new TradeError('trade_invalid_argument', '判定时刻必须是可解析的时间戳', {});
  }
  // 新鲜度上限是**固定常量**，不接受调用方放大（同 #60 的 ADMISSION_MAX_DATA_AGE_MS 口径）。
  const maxAge = DEMO_SYNC_MAX_DATA_AGE_MS;
  // 仓储与作用域绑定不一致 → 跨 scope 读写拒绝。
  input.repository.assertScope(scope);

  const pending: string[] = [];
  const unknowns: DemoSyncUnknown[] = [];

  let orderSnapshot: DemoSyncSnapshot<ExchangeConfirmedOrder>;
  let fillSnapshot: DemoSyncSnapshot<ExchangeConfirmedFill>;
  let positionSnapshot: DemoSyncSnapshot<ExchangeConfirmedPosition>;
  let accountSnapshot: DemoSyncSnapshot<ExchangeConfirmedAccountReport>;
  try {
    orderSnapshot = await input.query.queryOrders(scope);
    fillSnapshot = await input.query.queryFills(scope);
    positionSnapshot = await input.query.queryPositions(scope);
    accountSnapshot = await input.query.queryAccountReport(scope);
  } catch (error) {
    // 跨命名空间拒绝是**隔离边界**，不是一条数据的问题：与快照 scope 不符同口径，
    // 直接抛 `trade_scope_violation`，不得降级成「查询失败」。
    if (isTradeError(error) && error.code === 'trade_scope_violation') throw error;
    // 其余注入端口异常（含携带凭证的异常）：不记录原始异常文本，按状态未知 fail closed。
    return unknownResult(scope, [unknown('query_failed', 'query')], emptyApplied(), pending, null, [], false);
  }

  // ---- 闸门 1：scope（已在上抛）与来源 ----
  const orderEnvelope = checkEnvelope<ExchangeConfirmedOrder>(orderSnapshot, scope, 'orders');
  const fillEnvelope = checkEnvelope<ExchangeConfirmedFill>(fillSnapshot, scope, 'fills');
  const positionEnvelope = checkEnvelope<ExchangeConfirmedPosition>(positionSnapshot, scope, 'positions');
  const accountEnvelope = checkEnvelope<ExchangeConfirmedAccountReport>(accountSnapshot, scope, 'account');
  for (const envelope of [orderEnvelope, fillEnvelope, positionEnvelope, accountEnvelope]) {
    if (envelope.unknown !== null) unknowns.push(envelope.unknown);
  }
  if (unknowns.length > 0) {
    return unknownResult(scope, unknowns, emptyApplied(), pending, null, [], false);
  }

  // ---- 闸门 2：新鲜度（观测时刻不能在未来，也不能超龄） ----
  const nowMs = riskTime(now);
  const envelopes: readonly (readonly [string, string | null])[] = [
    ['orders', orderEnvelope.observed_at],
    ['fills', fillEnvelope.observed_at],
    ['positions', positionEnvelope.observed_at],
    ['account', accountEnvelope.observed_at],
  ];
  for (const [label, at] of envelopes) {
    if (at === null) {
      unknowns.push(unknown('snapshot_time_invalid', label));
      continue;
    }
    const atMs = riskTime(at);
    if (atMs > nowMs) {
      unknowns.push(unknown('snapshot_time_invalid', label));
      continue;
    }
    if (nowMs - atMs > maxAge) {
      unknowns.push(unknown('snapshot_stale', label));
    }
  }
  if (unknowns.length > 0) {
    return unknownResult(scope, unknowns, emptyApplied(), pending, null, [], false);
  }

  // ---- 闸门 3：实体形态与确认状态 ----
  const orders: ValidatedOrder[] = [];
  for (const raw of orderEnvelope.entities) {
    const validated = validateOrder(raw, scope);
    if (!validated.ok) {
      unknowns.push(validated.unknown);
      continue;
    }
    orders.push(validated.value);
  }
  const fills: ExchangeConfirmedFill[] = [];
  for (const raw of fillEnvelope.entities) {
    const validated = validateFill(raw);
    if (!validated.ok) {
      unknowns.push(validated.unknown);
      continue;
    }
    fills.push(validated.value);
  }
  const positions: ExchangeConfirmedPosition[] = [];
  for (const raw of positionEnvelope.entities) {
    const validated = validatePosition(raw);
    if (!validated.ok) {
      unknowns.push(validated.unknown);
      continue;
    }
    positions.push(validated.value);
  }
  // 账户回报是单实体快照：0 条 = 缺失，>1 条 = 无法识别；都不得进入写入闸门。
  let accountReport: ExchangeConfirmedAccountReport | null = null;
  if (accountEnvelope.entities.length !== 1) {
    unknowns.push(
      unknown(
        accountEnvelope.entities.length === 0 ? 'entity_field_missing' : 'entity_not_recognized',
        'account',
      ),
    );
  } else {
    const validated = validateAccountReport(accountEnvelope.entities[0]);
    if (!validated.ok) unknowns.push(validated.unknown);
    else accountReport = validated.value;
  }
  if (unknowns.length > 0 || accountReport === null) {
    // 闸门 3 任一实体不合规即整批证据不可用：即使此前有单条已通过校验的成交，
    // 也不得把部分集合泄给 #40 当作完整已确认证据。
    return unknownResult(scope, unknowns, emptyApplied(), pending, null, [], false);
  }

  const accountSummary: DemoSyncAccountSummary | null =
    accountReport === null
      ? null
      : {
          base_currency: accountReport.base_currency,
          total_equity: accountReport.total_equity,
          fee_total: accountReport.fee_total,
          observed_at: accountReport.observed_at,
        };

  // ---- 闸门 4：交叉对账（复用 T2 的 reconcileFills / replayFills 语义） ----
  // 对账必须读全量：listAll* 无 LIMIT；不得改用受 MAX_LIST_LIMIT=1000 截断的 list* 分页入口。
  const localOrders = input.repository.listAllOrders(scope);
  const localFills = input.repository.listAllFills(scope);
  const localPositions = input.repository.listAllPositions(scope);
  const localProtections = input.repository.listAllProtections(scope);
  const localLedgerEntries = input.repository.listAllLedgerEntries(scope);

  const confirmedOrderByClientId = new Map<string, ValidatedOrder>();
  for (const order of orders) {
    if (confirmedOrderByClientId.has(order.value.client_order_id)) {
      unknowns.push(unknown('order_content_conflict', order.value.client_order_id));
      continue;
    }
    confirmedOrderByClientId.set(order.value.client_order_id, order);
  }
  const confirmedFillById = new Map<string, ExchangeConfirmedFill>();
  for (const fill of fills) {
    if (confirmedFillById.has(fill.fill_id)) {
      unknowns.push(unknown('entity_not_recognized', fill.fill_id));
      continue;
    }
    confirmedFillById.set(fill.fill_id, fill);
  }

  // 4.1 成交必须能归属到订单（已确认订单或本地既有订单）。
  const localOrderByClientId = new Map<string, OrderRow>();
  for (const row of localOrders) localOrderByClientId.set(row.client_order_id, row);
  for (const fill of fills) {
    if (
      !confirmedOrderByClientId.has(fill.client_order_id) &&
      !localOrderByClientId.has(fill.client_order_id)
    ) {
      unknowns.push(unknown('fill_without_order', fill.fill_id));
    }
  }

  // 4.2 订单已成交数量必须等于其已确认成交明细之和。
  const confirmedFillQuantityByOrder = new Map<string, Decimal>();
  for (const fill of fills) {
    const current = confirmedFillQuantityByOrder.get(fill.client_order_id) ?? Decimal.ZERO;
    confirmedFillQuantityByOrder.set(
      fill.client_order_id,
      current.add(Decimal.parse(fill.quantity)),
    );
  }
  for (const order of orders) {
    const sum = confirmedFillQuantityByOrder.get(order.value.client_order_id) ?? Decimal.ZERO;
    if (!sum.equals(Decimal.parse(order.value.filled_quantity))) {
      unknowns.push(unknown('order_fill_quantity_mismatch', order.value.client_order_id));
    }
  }

  // 4.2b 订单累计手续费必须等于其已确认成交手续费之和（T2 账本/成交费用口径）。
  const confirmedFillFeeByOrder = new Map<string, Decimal>();
  for (const fill of fills) {
    const current = confirmedFillFeeByOrder.get(fill.client_order_id) ?? Decimal.ZERO;
    confirmedFillFeeByOrder.set(fill.client_order_id, current.add(Decimal.parse(fill.fee_amount)));
  }
  for (const order of orders) {
    const feeSum = confirmedFillFeeByOrder.get(order.value.client_order_id) ?? Decimal.ZERO;
    if (!feeSum.equals(Decimal.parse(order.value.fee_total))) {
      unknowns.push(unknown('order_fee_mismatch', order.value.client_order_id));
    }
  }

  // 4.3 本地订单 / 成交必须在完整快照里出现（本地领先即不一致）。
  for (const row of localOrders) {
    if (confirmedOrderByClientId.has(row.client_order_id)) continue;
    if (row.state === 'new' || row.state === 'open') {
      // 正常中间态：本地还在推进中的订单尚未出现在完整快照里，只报告不标未知。
      if (!pending.includes('local_active_order_not_confirmed')) {
        pending.push('local_active_order_not_confirmed');
      }
      continue;
    }
    unknowns.push(unknown('local_order_not_confirmed', row.client_order_id));
  }
  for (const row of localFills) {
    if (confirmedFillById.has(row.fill_id)) continue;
    unknowns.push(unknown('local_fill_not_confirmed', row.fill_id));
  }

  const localFillById = new Map<string, FillRow>();
  for (const row of localFills) localFillById.set(row.fill_id, row);

  // 4.3b 同一成交号在本地已有记录：不可变字段必须逐项一致（成交 append-only，事后无法纠正）。
  for (const fill of fills) {
    const local = localFillById.get(fill.fill_id);
    if (local === undefined) continue;
    if (
      local.client_order_id !== fill.client_order_id ||
      local.instId !== fill.instId ||
      local.side !== fill.side ||
      !Decimal.parse(local.quantity).equals(Decimal.parse(fill.quantity)) ||
      !Decimal.parse(local.price).equals(Decimal.parse(fill.price)) ||
      !Decimal.parse(local.fee_rate).equals(Decimal.parse(fill.fee_rate)) ||
      !Decimal.parse(local.fee_amount).equals(Decimal.parse(fill.fee_amount)) ||
      local.fee_currency !== fill.fee_currency ||
      local.liquidity !== fill.liquidity ||
      local.filled_at !== fill.filled_at
    ) {
      unknowns.push(unknown('fill_content_conflict', fill.fill_id));
    }
  }

  // 4.4 订单不可变字段冲突 + 成交数量回退。
  for (const order of orders) {
    const local = localOrderByClientId.get(order.value.client_order_id);
    if (local === undefined) continue;
    const priceConflict =
      order.value.price === null
        ? local.price !== null
        : local.price === null || !Decimal.parse(local.price).equals(Decimal.parse(order.value.price));
    if (
      local.instId !== order.value.instId ||
      local.side !== order.value.side ||
      local.order_type !== order.value.order_type ||
      local.currency !== order.value.currency ||
      !Decimal.parse(local.quantity).equals(Decimal.parse(order.value.quantity)) ||
      priceConflict ||
      (local.exchange_order_id !== null && local.exchange_order_id !== order.value.entity_id)
    ) {
      unknowns.push(unknown('order_content_conflict', order.value.client_order_id));
      continue;
    }
    if (Decimal.parse(local.filled_quantity).compare(Decimal.parse(order.value.filled_quantity)) > 0) {
      unknowns.push(unknown('order_progress_regression', order.value.client_order_id));
    }
  }

  // 4.5 持仓：不可变字段冲突 + 数量必须能由已确认成交复算（T2 replayFills 语义）。
  const localPositionById = new Map<string, PositionRow>();
  for (const row of localPositions) {
    localPositionById.set(row.position_id, row);
  }
  const confirmedFillsByInstrument = new Map<string, ExchangeConfirmedFill[]>();
  for (const fill of fills) {
    const bucket = confirmedFillsByInstrument.get(fill.instId) ?? [];
    bucket.push(fill);
    confirmedFillsByInstrument.set(fill.instId, bucket);
  }
  for (const position of positions) {
    const local = localPositionById.get(position.position_id);
    if (
      local !== undefined &&
      (local.instId !== position.instId ||
        local.base_ccy !== position.base_ccy ||
        local.quote_ccy !== position.quote_ccy ||
        local.direction !== position.direction ||
        local.ownership !== position.ownership ||
        local.opened_at !== position.opened_at)
    ) {
      unknowns.push(unknown('position_content_conflict', position.position_id));
      continue;
    }
    if (position.ownership !== 'strategy') continue;
    const instrumentFills = confirmedFillsByInstrument.get(position.instId) ?? [];
    const evidence: FillEvidence[] = instrumentFills.map(fill => ({
      fill_id: fill.fill_id,
      client_order_id: fill.client_order_id,
      instId: fill.instId,
      side: fill.side,
      quantity: fill.quantity,
      price: fill.price,
      filled_at: fill.filled_at,
    }));
    const replay = replayFills(evidence);
    if (!Decimal.parse(replay.open_quantity).equals(Decimal.parse(position.quantity))) {
      unknowns.push(unknown('position_quantity_mismatch', position.position_id));
    }
  }
  for (const row of localPositions) {
    if (Decimal.parse(row.quantity).isZero()) continue;
    if (!positions.some(candidate => candidate.position_id === row.position_id)) {
      unknowns.push(unknown('local_position_not_confirmed', row.position_id));
    }
  }

  // 4.5b T2 不变量 2：与 #40 一样逐一检查本地策略持仓，包括快照中未出现的持仓。
  for (const position of localPositions) {
    if (position.ownership !== 'strategy' || confirmedFillsByInstrument.has(position.instId)) continue;
    const hasCoveringProtection = localProtections.some(row =>
      row.position_id === position.position_id &&
      (PROTECTION_COVERING_STATES as readonly string[]).includes(row.state),
    );
    if (hasCoveringProtection) {
      unknowns.push(unknown('protection_without_fills', position.position_id));
    }
  }

  // T2 不变量 3：任何保护数量不得超过快照持仓数量。
  for (const position of positions) {
    if (position.ownership !== 'strategy') continue;
    const positionProtections = localProtections.filter(row => row.position_id === position.position_id);
    for (const protection of positionProtections) {
      if (Decimal.parse(protection.quantity).compare(Decimal.parse(position.quantity)) > 0) {
        unknowns.push(unknown('protection_exceeds_position', protection.protection_id));
      }
    }
  }

  // 4.5c T2 不变量 6 + 成对手续费账本条目：
  // - 已成对条目（`<fill_id>-fee`）必须与成交费用一致，不一致即未知；
  // - 缺失的成对条目是 O1 修复对象（写入阶段补齐），因此只把「有对的行」计入总量比对；
  // - 账本手续费合计除此以外的任何差额（孤立条目、多余条目）一律未知。
  const ledgerById = new Map<string, LedgerEntryRow>();
  let ledgerFeeTotal = Decimal.ZERO;
  for (const entry of localLedgerEntries) {
    ledgerById.set(entry.entry_id, entry);
    if (entry.entry_type === 'fee') {
      ledgerFeeTotal = ledgerFeeTotal.add(Decimal.parse(entry.amount).abs());
    }
  }
  let pairedFillFeeTotal = Decimal.ZERO;
  let pairMismatch = false;
  for (const row of localFills) {
    const pair = ledgerById.get(`${row.fill_id}-fee`);
    if (pair === undefined) continue;
    const expected = feeEntryFor(row);
    if (
      pair.entry_type !== expected.entry_type ||
      !Decimal.parse(pair.amount).equals(Decimal.parse(expected.amount)) ||
      pair.currency !== expected.currency ||
      pair.instId !== expected.instId ||
      pair.reference_id !== expected.reference_id ||
      pair.occurred_at !== expected.occurred_at
    ) {
      pairMismatch = true;
      unknowns.push(unknown('ledger_fee_mismatch', pair.entry_id));
      continue;
    }
    pairedFillFeeTotal = pairedFillFeeTotal.add(Decimal.parse(row.fee_amount));
  }
  if (!pairMismatch && !ledgerFeeTotal.equals(pairedFillFeeTotal)) {
    unknowns.push(unknown('ledger_fee_mismatch', 'ledger'));
  }

  // 4.6 虚拟盘回报与已确认成交明细的累计手续费必须一致。
  if (accountReport !== null) {
    const fillFeeTotal = fills.reduce(
      (sum, fill) => sum.add(Decimal.parse(fill.fee_amount)),
      Decimal.ZERO,
    );
    if (!fillFeeTotal.equals(Decimal.parse(accountReport.fee_total))) {
      unknowns.push(unknown('account_report_mismatch', accountReport.entity_id));
    }
  }

  // 4.7 T2 成交对清口径：已确认成交必须与订单回报对清（复算，不改写语义）。
  const reconciliation = reconcileFills(
    fills.map(fill => ({
      fill_id: fill.fill_id,
      client_order_id: fill.client_order_id,
      instId: fill.instId,
      side: fill.side,
      quantity: fill.quantity,
      price: fill.price,
      filled_at: fill.filled_at,
    })),
    orders.map(order => ({
      client_order_id: order.value.client_order_id,
      state: order.value.state,
      quantity: order.value.quantity,
      filled_quantity: order.value.filled_quantity,
    })),
  );
  if (reconciliation.unreconciled.length > 0) {
    // 正常中间态：订单回报还没跟上（订单仍在 new / 成交未对清）只报告不标未知。
    if (!pending.includes('confirmed_fill_not_reconciled_yet')) {
      pending.push('confirmed_fill_not_reconciled_yet');
    }
  }

  if (unknowns.length > 0) {
    return unknownResult(scope, unknowns, emptyApplied(), pending, accountSummary, fills, true);
  }

  // ---- 闸门 5：仅 exchange-confirmed 增量幂等写入 ----
  const applied = emptyApplied();
  input.repository.writeTransaction(() => {
    for (const order of orders) {
      const local = localOrderByClientId.get(order.value.client_order_id);
      if (local === undefined) {
        input.repository.ensureOrderIntent(
          scope,
          order.intent_id,
          JSON.stringify({
            source: 'demo_sync',
            role: DEMO_SYNC_INTENT_ROLE,
            entity: order.value.entity_id,
          }),
          order.value.created_at,
        );
        input.repository.insertOrder(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          client_order_id: order.value.client_order_id,
          intent_id: order.intent_id,
          exchange_order_id: order.value.entity_id,
          instId: order.value.instId,
          side: order.value.side,
          order_type: order.value.order_type,
          state: order.value.state,
          price: order.value.price,
          quantity: order.value.quantity,
          filled_quantity: order.value.filled_quantity,
          average_price: order.value.average_price,
          fee_total: order.value.fee_total,
          currency: order.value.currency,
          reason_code: null,
          created_at: order.value.created_at,
          updated_at: order.value.updated_at,
        });
        applied.orders += 1;
        continue;
      }
      const sameContent =
        local.state === order.value.state &&
        local.filled_quantity === order.value.filled_quantity &&
        local.average_price === order.value.average_price &&
        local.fee_total === order.value.fee_total &&
        local.exchange_order_id === order.value.entity_id;
      if (sameContent) {
        applied.skipped_duplicates += 1;
        continue;
      }
      input.repository.updateOrder(scope, {
        mode: scope.mode,
        account_id: scope.account_id,
        client_order_id: local.client_order_id,
        intent_id: local.intent_id,
        exchange_order_id: order.value.entity_id,
        instId: local.instId,
        side: local.side,
        order_type: local.order_type,
        state: order.value.state,
        price: local.price,
        quantity: local.quantity,
        filled_quantity: order.value.filled_quantity,
        average_price: order.value.average_price,
        fee_total: order.value.fee_total,
        currency: order.value.currency,
        reason_code: local.reason_code,
        created_at: local.created_at,
        updated_at: order.value.updated_at,
      });
      applied.updated += 1;
    }

    for (const fill of fills) {
      if (localFillById.has(fill.fill_id)) {
        // 内容一致（4.3b 已比对）→ 幂等跳过；但成对手续费账本条目仍须存在。
        applied.skipped_duplicates += 1;
      } else {
        const notional = Decimal.parse(fill.quantity).multiply(Decimal.parse(fill.price));
        input.repository.appendFill(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          fill_id: fill.fill_id,
          client_order_id: fill.client_order_id,
          instId: fill.instId,
          side: fill.side,
          quantity: fill.quantity,
          price: fill.price,
          notional: notional.toString(),
          fee_rate: fill.fee_rate,
          fee_amount: fill.fee_amount,
          fee_currency: fill.fee_currency,
          liquidity: fill.liquidity,
          filled_at: fill.filled_at,
        });
        applied.fills += 1;
      }

      // 账本只追加：手续费条目按 T2 既有构造（`buildFeeEntry`）落库，
      // 标识由成交号派生 → 重复同步不会重复入账；成交已存在但条目缺失时在此补齐。
      const draft = feeEntryFor(fill);
      if (input.repository.getLedgerEntry(scope, draft.entry_id) === undefined) {
        input.repository.appendLedgerEntry(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          entry_id: draft.entry_id,
          entry_type: draft.entry_type,
          amount: draft.amount,
          currency: draft.currency,
          instId: draft.instId,
          reference_id: draft.reference_id,
          occurred_at: draft.occurred_at,
          created_at: fill.filled_at,
        });
        applied.ledger_entries += 1;
      }
    }

    for (const position of positions) {
      const local = localPositionById.get(position.position_id);
      if (
        local !== undefined &&
        local.quantity === position.quantity &&
        local.average_entry_price === position.average_entry_price &&
        local.state === position.state &&
        local.realized_pnl === position.realized_pnl &&
        local.margin === position.margin &&
        local.leverage === position.leverage
      ) {
        applied.skipped_duplicates += 1;
        continue;
      }
      input.repository.upsertPosition(scope, {
        mode: scope.mode,
        account_id: scope.account_id,
        position_id: position.position_id,
        instId: position.instId,
        base_ccy: position.base_ccy,
        quote_ccy: position.quote_ccy,
        ownership: position.ownership,
        direction: position.direction,
        state: position.state,
        quantity: position.quantity,
        average_entry_price: position.average_entry_price,
        realized_pnl: position.realized_pnl,
        margin: position.margin,
        leverage: position.leverage,
        opened_at: position.opened_at,
        updated_at: position.updated_at,
      });
      applied.positions += 1;
    }
  });

  return {
    mode: scope.mode,
    account_id: scope.account_id,
    status: 'consistent',
    consistent: true,
    unknown_state: false,
    new_risk_allowed: false,
    // 对账一致但**未显式 arm**：新增风险仍被既有权限闸门拦住（契约 §9.2.2）。
    new_risk_reason_code: 'risk_trading_disarmed',
    applied,
    unknowns: [],
    pending,
    account_report: accountSummary,
    confirmed_fills: fills,
    rule_checks_evaluated: true,
  };
}

// ============================================================ 超时：只查询不重发

export type TimedOutResolution = 'confirmed' | 'not_found' | 'unknown';

export interface TimedOutQueryResult {
  readonly resolution: TimedOutResolution;
  readonly client_order_id: string;
  /** 已确认成交数量合计（十进制字符串；未确认时为 null）。 */
  readonly filled_quantity: string | null;
  /** 虚拟盘订单状态（未确认时为 null）。 */
  readonly order_state: string | null;
  readonly unknown: DemoSyncUnknown | null;
}

/**
 * 超时对账：**只查单 / 查成交**，绝不重发。
 *
 * 端口上不存在提交 / 撤单入口，因此本函数在类型层面就无法重发；
 * 它只读取订单与成交两个已确认快照。
 */
export async function resolveTimedOutOrder(
  scope: TradeScope,
  clientOrderId: string,
  query: DemoReadOnlyQueryPort,
  now: string,
): Promise<TimedOutQueryResult> {
  const bound = makeScope(scope.mode, scope.account_id);
  const nowText = timeText(now);
  if (nowText === null) {
    throw new TradeError('trade_invalid_argument', '判定时刻必须是可解析的时间戳', {});
  }
  const nowMs = riskTime(nowText);
  let orderSnapshot: DemoSyncSnapshot<ExchangeConfirmedOrder>;
  let fillSnapshot: DemoSyncSnapshot<ExchangeConfirmedFill>;
  try {
    orderSnapshot = await query.queryOrders(bound);
    fillSnapshot = await query.queryFills(bound);
  } catch (error) {
    if (isTradeError(error) && error.code === 'trade_scope_violation') throw error;
    return {
      resolution: 'unknown',
      client_order_id: safeEntity(clientOrderId),
      filled_quantity: null,
      order_state: null,
      unknown: unknown('query_failed', clientOrderId),
    };
  }
  const orderEnvelope = checkEnvelope<ExchangeConfirmedOrder>(orderSnapshot, bound, 'orders');
  const fillEnvelope = checkEnvelope<ExchangeConfirmedFill>(fillSnapshot, bound, 'fills');
  if (orderEnvelope.unknown !== null || fillEnvelope.unknown !== null) {
    return {
      resolution: 'unknown',
      client_order_id: safeEntity(clientOrderId),
      filled_quantity: null,
      order_state: null,
      unknown: orderEnvelope.unknown ?? fillEnvelope.unknown,
    };
  }
  for (const at of [orderEnvelope.observed_at, fillEnvelope.observed_at]) {
    if (at === null) {
      return {
        resolution: 'unknown',
        client_order_id: safeEntity(clientOrderId),
        filled_quantity: null,
        order_state: null,
        unknown: unknown('snapshot_time_invalid', clientOrderId),
      };
    }
    const atMs = riskTime(at);
    if (atMs > nowMs || nowMs - atMs > DEMO_SYNC_MAX_DATA_AGE_MS) {
      return {
        resolution: 'unknown',
        client_order_id: safeEntity(clientOrderId),
        filled_quantity: null,
        order_state: null,
        unknown: unknown(atMs > nowMs ? 'snapshot_time_invalid' : 'snapshot_stale', clientOrderId),
      };
    }
  }

  const orders: ExchangeConfirmedOrder[] = [];
  for (const raw of orderEnvelope.entities) {
    const validated = validateOrder(raw, bound);
    if (!validated.ok) {
      return {
        resolution: 'unknown',
        client_order_id: safeEntity(clientOrderId),
        filled_quantity: null,
        order_state: null,
        unknown: validated.unknown,
      };
    }
    orders.push(validated.value.value);
  }
  const fills: ExchangeConfirmedFill[] = [];
  for (const raw of fillEnvelope.entities) {
    const validated = validateFill(raw);
    if (!validated.ok) {
      return {
        resolution: 'unknown',
        client_order_id: safeEntity(clientOrderId),
        filled_quantity: null,
        order_state: null,
        unknown: validated.unknown,
      };
    }
    fills.push(validated.value);
  }

  const order = orders.find(candidate => candidate.client_order_id === clientOrderId);
  const owned = fills.filter(fill => fill.client_order_id === clientOrderId);
  if (order === undefined && owned.length === 0) {
    return {
      resolution: 'not_found',
      client_order_id: safeEntity(clientOrderId),
      filled_quantity: null,
      order_state: null,
      unknown: null,
    };
  }
  const filled = owned.reduce(
    (sum, fill) => sum.add(Decimal.parse(fill.quantity)),
    Decimal.ZERO,
  );
  const orderFilled = order === undefined ? null : Decimal.parse(order.filled_quantity);
  if (orderFilled !== null && !orderFilled.equals(filled)) {
    return {
      resolution: 'unknown',
      client_order_id: safeEntity(clientOrderId),
      filled_quantity: null,
      order_state: null,
      unknown: unknown('order_fill_quantity_mismatch', clientOrderId),
    };
  }
  return {
    resolution: 'confirmed',
    client_order_id: safeEntity(clientOrderId),
    filled_quantity: filled.toString(),
    order_state: order === undefined ? null : order.state,
    unknown: null,
  };
}

// ============================================================ 权限闸门（复用既有码）

/**
 * 同步后的新增风险闸门。
 *
 * - 状态未知 → `unknown_state_reconcile_required`（既有码）；
 * - 状态清楚但未显式 arm → `risk_trading_disarmed`（既有码）；
 * - 状态清楚且已显式 arm → 放行（但仍须经过 #60 `admitIntent` 闸门与预算 / 白名单 / 时间窗）。
 *
 * 同步**从不**授予开仓权限：对账一致不等于 arm。
 */
export function evaluateSyncRiskGate(
  result: DemoSyncResult,
  armed: boolean,
): { readonly allowed: boolean; readonly reason_code: DemoSyncGateReasonCode | null } {
  if (result.unknown_state) {
    return { allowed: false, reason_code: 'unknown_state_reconcile_required' };
  }
  if (!armed) {
    return { allowed: false, reason_code: 'risk_trading_disarmed' };
  }
  return { allowed: true, reason_code: null };
}
