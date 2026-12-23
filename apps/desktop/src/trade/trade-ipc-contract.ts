/**
 * 交易 IPC 的载荷与返回契约（契约 §12「IPC 扩展（#30）」）。
 *
 * 首版最小集四个通道：
 * - `trade:snapshot`（无参）→ 当前模式的账户 / 持仓 / 订单 / 预算 / 停机状态快照（只读、字段白名单）；
 * - `trade:intent-submit`（一个 `TradeIntentRequest`）→ `{client_intent_id, state}`；
 * - `trade:intent-cancel`（`{client_intent_id}`）→ `{state}`；
 * - `trade:position-close`（`{position_id, fraction?}`）→ `{state}`。
 *
 * 口径：
 * - **模式与账户由主进程当前会话决定**：渲染进程传的 `mode` / `account_id`
 *   只用于一致性校验，不作为权限来源；
 * - **载荷严格白名单**：出现未知字段、字段类型不对、数量 / 价格不是十进制字符串，
 *   一律判为参数不合法（`ipc_bad_args`）；
 * - **不回显被拒值**：错误消息只说「哪个字段不对」，不回显价格、数量或账户号。
 *
 * 本模块是**纯 TypeScript**（契约 §1）：不 import Electron / Node API。
 */

import { ACCOUNT_ID_PATTERN, TRADING_MODES } from './modes';
import type { TradingMode } from './modes';
import type { PositionSource, ProtectionStatus } from './position-view';
import type { TimeGateReason } from './time-gate-service';

/** 十进制字符串字面量：不含符号、不含指数、不含千分位。 */
const DECIMAL_STRING = /^\d+(?:\.\d+)?$/;

/** 非空字符串（长度上限同时限制注入面）。 */
const SHORT_STRING = /^[A-Za-z0-9_.:-]{1,120}$/;

export type TradeSide = 'buy' | 'sell';
export type TradeOrderType = 'limit' | 'market';

/** 渲染进程提交手动委托时的载荷。 */
export interface TradeIntentRequest {
  /** 与主进程当前会话的模式做一致性校验用。 */
  readonly mode: string;
  /** 与主进程当前会话的账户做一致性校验用。 */
  readonly account_id: string;
  /**
   * 标的。
   *
   * 跨 IPC 的字段名一律 `snake_case`（契约 §3），所以这里是 `inst_id`；
   * 库内与领域类型仍用 `instId`。
   */
  readonly inst_id: string;
  readonly side: TradeSide;
  readonly order_type: TradeOrderType;
  readonly limit_price?: string;
  readonly quantity: string;
  readonly slippage_rate?: string;
}

/** 撤销未成交完的委托。 */
export interface TradeIntentCancelRequest {
  readonly client_intent_id: string;
}

/** 减仓 / 平仓。 */
export interface TradePositionCloseRequest {
  readonly position_id: string;
  /** 减仓比例（十进制字符串）；缺省为全平。 */
  readonly fraction?: string;
}

/** 委托视图（白名单）。 */
export interface TradeOrderView {
  readonly client_order_id: string;
  readonly client_intent_id: string;
  readonly inst_id: string;
  readonly side: string;
  readonly order_type: string;
  readonly state: string;
  readonly price: string | null;
  readonly quantity: string;
  readonly filled_quantity: string;
  readonly average_price: string | null;
  readonly fee_total: string;
  readonly currency: string;
  /** 当前是否可撤销（渲染进程据此显示撤单按钮）。 */
  readonly cancelable: boolean;
}

/** 逐保护来源明细（#200 裁定二）：只有同一持仓出现多个不同 `active` 来源时才存在。 */
export interface TradeProtectionSourceView {
  readonly source: string;
  readonly status: ProtectionStatus;
  readonly label: string;
  readonly detail: string;
}

/** 持仓视图（跨 IPC 白名单）：字段名 `snake_case`，与领域类型 `PositionViewRow` 区分。 */
export interface TradePositionView {
  readonly position_id: string;
  readonly inst_id: string;
  readonly direction: string;
  readonly state: string;
  readonly quantity: string;
  readonly average_entry_price: string;
  readonly margin: string;
  readonly source: PositionSource;
  readonly source_label: string;
  readonly strategy_known: boolean;
  readonly strategy_id: string | null;
  readonly strategy_label: string;
  readonly auto_managed: boolean;
  readonly auto_managed_label: string;
  readonly protection_status: ProtectionStatus;
  readonly protection_label: string;
  readonly protection_detail: string;
  /**
   * 逐保护来源明细：同仓混合来源时才有；单来源或无 `active` 保护时字段不存在，
   * 响应结构与既有文案不变。
   */
  readonly protection_sources?: readonly TradeProtectionSourceView[] | undefined;
}

/** 预算 / 资金占用视图（白名单）。 */
export interface TradeBudgetView {
  readonly initial_capital: string;
  readonly capital_base: string;
  readonly net_deposit: string;
  readonly day_occupied: string;
  readonly swing_occupied: string;
  readonly high_water: string;
  /** 资金占用：未平仓持仓保证金合计。 */
  readonly reserved_margin: string;
  readonly realized_pnl: string;
}

/** 时间禁入只读视图（#38 G-05）：九字段最小契约，逐字段白名单进 IPC。 */
export interface TradeTimeGateView {
  readonly enabled: boolean;
  readonly blocked: boolean;
  readonly reason: TimeGateReason;
  readonly unlock_at_beijing: string | null;
  readonly clock_status: 'trusted' | 'unavailable';
  readonly clock_source: string | null;
  readonly observed_at: string | null;
  readonly domain_code: 'time_window_blocked' | 'unknown_state_reconcile_required' | null;
}

/** 交易快照（只读、字段白名单）。 */
export interface TradeSnapshot {
  readonly mode: TradingMode;
  readonly mode_label: string;
  readonly mode_description: string;
  readonly account_id: string;
  readonly account_display_name: string;
  readonly venue: string;
  readonly connection_state: string;
  readonly connection_label: string;
  /** 只有沙盘为真：本地模拟执行入口是否存在。 */
  readonly executable: boolean;
  readonly execution_label: string;
  readonly namespace: string;
  readonly updated_at: string;
  readonly positions: readonly TradePositionView[];
  readonly orders: readonly TradeOrderView[];
  readonly budget: TradeBudgetView;
  /** 是否处于停机状态。 */
  readonly halted: boolean;
  readonly halt_flags: string;
  readonly ledger_entry_count: number;
  /** 委托 / 持仓 / 资金占用 / 账本是否自洽。 */
  readonly consistency_ok: boolean;
  readonly consistency_issues: readonly string[];
  /** 时间禁入状态（#38，只读）。 */
  readonly time_gate: TradeTimeGateView;
}

/** 提交委托的返回。 */
export interface TradeIntentResult {
  readonly client_intent_id: string;
  readonly state: string;
  readonly message: string;
}

/** 撤单 / 平仓的返回。 */
export interface TradeStateResult {
  readonly state: string;
  readonly message: string;
}

export type ParsedArgs<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false };

const REJECT: ParsedArgs<never> = { ok: false };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL_STRING.test(value);
}

function isShortString(value: unknown): value is string {
  return typeof value === 'string' && SHORT_STRING.test(value);
}

function isOptionalDecimalString(value: unknown): value is string | undefined {
  return value === undefined || isDecimalString(value);
}

/**
 * 校验手动委托载荷。
 *
 * 渲染进程**不得**借这个通道传凭证或自由文本：`instId` 与意图标识只接受
 * 短的字母数字串，数量 / 价格只接受十进制字符串。
 */
export function parseTradeIntentRequest(value: unknown): ParsedArgs<TradeIntentRequest> {
  if (!isPlainObject(value)) {
    return REJECT;
  }
  const allowed = [
    'mode',
    'account_id',
    'inst_id',
    'side',
    'order_type',
    'limit_price',
    'quantity',
    'slippage_rate',
  ];
  if (!hasOnlyKeys(value, allowed)) {
    return REJECT;
  }
  if (typeof value.mode !== 'string' || !(TRADING_MODES as readonly string[]).includes(value.mode)) {
    return REJECT;
  }
  if (typeof value.account_id !== 'string' || !ACCOUNT_ID_PATTERN.test(value.account_id)) {
    return REJECT;
  }
  if (!isShortString(value.inst_id)) {
    return REJECT;
  }
  if (value.side !== 'buy' && value.side !== 'sell') {
    return REJECT;
  }
  if (value.order_type !== 'limit' && value.order_type !== 'market') {
    return REJECT;
  }
  if (!isDecimalString(value.quantity)) {
    return REJECT;
  }
  if (value.order_type === 'limit' && !isDecimalString(value.limit_price)) {
    return REJECT;
  }
  if (value.order_type === 'market' && value.limit_price !== undefined) {
    return REJECT;
  }
  if (!isOptionalDecimalString(value.slippage_rate)) {
    return REJECT;
  }
  return {
    ok: true,
    value: {
      mode: value.mode as string,
      account_id: value.account_id as string,
      inst_id: value.inst_id as string,
      side: value.side as TradeSide,
      order_type: value.order_type as TradeOrderType,
      limit_price: value.limit_price as string | undefined,
      quantity: value.quantity as string,
      slippage_rate: value.slippage_rate as string | undefined,
    },
  };
}

export function parseTradeIntentCancelRequest(
  value: unknown,
): ParsedArgs<TradeIntentCancelRequest> {
  if (!isPlainObject(value)) {
    return REJECT;
  }
  if (!hasOnlyKeys(value, ['client_intent_id'])) {
    return REJECT;
  }
  if (!isShortString(value.client_intent_id)) {
    return REJECT;
  }
  return { ok: true, value: { client_intent_id: value.client_intent_id } };
}

export function parseTradePositionCloseRequest(
  value: unknown,
): ParsedArgs<TradePositionCloseRequest> {
  if (!isPlainObject(value)) {
    return REJECT;
  }
  if (!hasOnlyKeys(value, ['position_id', 'fraction'])) {
    return REJECT;
  }
  if (!isShortString(value.position_id)) {
    return REJECT;
  }
  if (!isOptionalDecimalString(value.fraction)) {
    return REJECT;
  }
  return {
    ok: true,
    value: { position_id: value.position_id, fraction: value.fraction },
  };
}
