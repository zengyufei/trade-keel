/**
 * 手动交易入口的审计事件构造与拒绝判定（#208，REQ-T2-14 遗留 G1）。
 *
 * 口径（实现契约 v1 §5）：
 * - **只经唯一强写入口**：所有写入都走 `TradeRepository.appendAuditEvent`
 *   （规则源 `audit-event-rules.ts`），本模块没有任何裸 SQL，也不碰存储层。
 * - **事件形状冻结**：`action` 只取 §9.1 既有值（`order_intent.submit` /
 *   `order.cancel` / `risk.reject`）；减仓 / 平仓用 `payload.operation` 区分。
 * - **拒绝判定是显式集合**（§5.4）：只有权限闸门与风控闸门的码才记 `risk.reject`；
 *   参数 / 状态 / 实体类错误不是风控事实，一律不审计。
 * - **request_id 来自宿主**：本模块只校验形态（非空、字符串、trim 后 1–128），
 *   不生成、不推导、不用 `client_intent_id` 替代。
 *
 * 本模块是**纯 TypeScript**（契约 §1）：不 import Electron / Node API。
 */

import { isTradeError, TradeError } from './errors';
import type { AuditEventRow, OrderRow, PositionRow, TradeRepository } from './repository';
import type { TradeScope } from './modes';

/** 宿主生成的单次真实请求标识：`req_manual:<uuid v4>`。 */
export interface ManualOperation {
  /** trim 后 1–128 字符，非空。 */
  readonly request_id: string;
}

/** 事件 `payload.operation` 的取值集合（不进 `action` 枚举，见契约 §3.4）。 */
export type ManualAuditOperation = 'submit' | 'reduce' | 'cancel' | 'close';

/** 请求标识长度上限（trim 后）。 */
export const MANUAL_REQUEST_ID_MAX_LENGTH = 128;

/** §5.4 第 1 类：错误码本身即风控 / 权限拒绝。 */
export const MANUAL_RISK_REJECTION_CODES = [
  'product_unauthorized',
  'short_not_supported',
  'trade_position_conflict',
] as const;

/** §5.4 第 2 类：`trade_state_conflict` 携带的领域码必须在此集合内。 */
export const MANUAL_RISK_REJECTION_REASON_CODES = [
  'time_window_blocked',
  'unknown_state_reconcile_required',
  'risk_daily_stop',
  'risk_weekly_stop',
  'risk_drawdown_stop',
] as const;

/** 审计事件行去掉仓储自动补的命名空间列。 */
export type ManualAuditEvent = Omit<AuditEventRow, keyof TradeScope>;

/**
 * 校验并归一 `ManualOperation`：缺失、非对象、空白、非字符串、超长一律
 * `trade_invalid_argument { field: 'request_id' }`，且必须在任何仓储读 / 写之前调用。
 */
export function manualRequestId(operation: ManualOperation | null | undefined): string {
  const value = operation !== null && typeof operation === 'object'
    ? (operation as { readonly request_id?: unknown }).request_id
    : undefined;
  if (typeof value !== 'string') {
    throw invalidRequestId();
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MANUAL_REQUEST_ID_MAX_LENGTH) {
    throw invalidRequestId();
  }
  return trimmed;
}

/**
 * 拒绝判定（纯函数）：返回应记入 `risk.reject` 的 `reason_code`，不属于
 * §5.4 显式集合时返回 `null`（调用方据此不写审计、原错误照常抛出）。
 */
export function manualRejectionReasonCode(error: unknown): string | null {
  if (!isTradeError(error)) {
    return null;
  }
  if ((MANUAL_RISK_REJECTION_CODES as readonly string[]).includes(error.code)) {
    return error.code;
  }
  if (error.code !== 'trade_state_conflict') {
    return null;
  }
  const reason = error.detail?.reason_code;
  if (typeof reason === 'string' && (MANUAL_RISK_REJECTION_REASON_CODES as readonly string[]).includes(reason)) {
    return reason;
  }
  return null;
}

/** 是否属于「手动风控拒绝」（§5.4 冻结集合）。 */
export function isManualRiskRejection(error: unknown): boolean {
  return manualRejectionReasonCode(error) !== null;
}

/** 持仓快照（事件里只记标识 / 状态 / 数量，不记价格与账户信息）。 */
export interface ManualPositionAuditSnapshot {
  readonly position_id: string;
  readonly state: string;
  readonly quantity: string;
}

export function manualPositionSnapshot(
  position: PositionRow | null | undefined,
): ManualPositionAuditSnapshot | null {
  if (!position) {
    return null;
  }
  return {
    position_id: position.position_id,
    state: position.state,
    quantity: position.quantity,
  };
}

export interface ManualSubmitAuditInput {
  readonly request_id: string;
  readonly occurred_at: string;
  /** 台账来源标记（`manual-desk.MANUAL_SANDBOX_SOURCE`）。 */
  readonly intent_source: string;
  readonly client_intent_id: string;
  readonly order: OrderRow;
  readonly position: PositionRow | null;
  readonly reduce_only: boolean;
  readonly close_position: boolean;
}

/** 下单成功事件（契约 §5.2「下单」）。 */
export function buildManualSubmitAuditEvent(input: ManualSubmitAuditInput): ManualAuditEvent {
  const operation: ManualAuditOperation = input.reduce_only ? 'reduce' : 'submit';
  return {
    event_id: `order_intent.submit:${input.client_intent_id}`,
    occurred_at: input.occurred_at,
    actor: 'user',
    action: 'order_intent.submit',
    entity_type: 'order_intent',
    entity_id: input.client_intent_id,
    request_id: input.request_id,
    before_state: null,
    after_state: JSON.stringify({
      client_order_id: input.order.client_order_id,
      inst_id: input.order.instId,
      side: input.order.side,
      order_type: input.order.order_type,
      state: input.order.state,
      filled_quantity: input.order.filled_quantity,
      intent_source: input.intent_source,
      operation,
      position: manualPositionSnapshot(input.position),
    }),
    reason_code: null,
    payload: JSON.stringify({
      intent_source: input.intent_source,
      operation,
      request_id_kind: 'request',
      reduce_only: input.reduce_only,
      close_position: input.close_position,
    }),
  };
}

export interface ManualCancelAuditInput {
  readonly request_id: string;
  readonly occurred_at: string;
  readonly intent_source: string;
  readonly client_intent_id: string;
  readonly before_order_state: string;
  readonly order: OrderRow;
}

/** 撤单成功事件（契约 §5.2「撤单」）。 */
export function buildManualCancelAuditEvent(input: ManualCancelAuditInput): ManualAuditEvent {
  return {
    event_id: `order.cancel:${input.order.client_order_id}`,
    occurred_at: input.occurred_at,
    actor: 'user',
    action: 'order.cancel',
    entity_type: 'order',
    entity_id: input.order.client_order_id,
    request_id: input.request_id,
    before_state: JSON.stringify({ state: input.before_order_state }),
    after_state: JSON.stringify({
      client_order_id: input.order.client_order_id,
      state: 'canceled',
      filled_quantity: input.order.filled_quantity,
    }),
    reason_code: null,
    payload: JSON.stringify({
      intent_source: input.intent_source,
      operation: 'cancel',
      client_intent_id: input.client_intent_id,
      request_id_kind: 'request',
    }),
  };
}

export interface ManualCloseAuditInput {
  readonly request_id: string;
  readonly occurred_at: string;
  readonly intent_source: string;
  readonly client_intent_id: string;
  readonly order: OrderRow;
  /** 操作前持仓快照（事件 `before_state`）。 */
  readonly before_position: PositionRow;
  /** 操作后持仓快照（可为 `null`，例如全部平掉后没有持仓行）。 */
  readonly after_position: PositionRow | null;
  readonly full_close: boolean;
  /** 比例减仓的十进制字符串；全平时不传。 */
  readonly fraction?: string;
}

/** 减仓 / 平仓成功事件（契约 §5.2「减仓 / 平仓」）。 */
export function buildManualCloseAuditEvent(input: ManualCloseAuditInput): ManualAuditEvent {
  const operation: ManualAuditOperation = input.full_close ? 'close' : 'reduce';
  return {
    event_id: `order_intent.submit:${input.client_intent_id}`,
    occurred_at: input.occurred_at,
    actor: 'user',
    action: 'order_intent.submit',
    entity_type: 'order_intent',
    entity_id: input.client_intent_id,
    request_id: input.request_id,
    before_state: JSON.stringify(manualPositionSnapshot(input.before_position)),
    after_state: JSON.stringify({
      client_order_id: input.order.client_order_id,
      inst_id: input.order.instId,
      side: input.order.side,
      order_type: input.order.order_type,
      state: input.order.state,
      filled_quantity: input.order.filled_quantity,
      intent_source: input.intent_source,
      operation,
      position: manualPositionSnapshot(input.after_position),
    }),
    reason_code: null,
    payload: JSON.stringify({
      intent_source: input.intent_source,
      operation,
      request_id_kind: 'request',
      ...(input.fraction === undefined ? {} : { fraction: input.fraction }),
    }),
  };
}

export interface ManualRejectionAuditInput {
  readonly scope: TradeScope;
  readonly request_id: string;
  readonly occurred_at: string;
  readonly intent_source: string;
  readonly operation: ManualAuditOperation;
  readonly reason_code: string;
  /** 固定短语（原错误 message），不得拼接价格 / 数量 / 账户号 / 路径 / 凭证。 */
  readonly detail: string;
}

/** 手动风控拒绝事件（契约 §5.3）。 */
export function buildManualRejectionAuditEvent(input: ManualRejectionAuditInput): ManualAuditEvent {
  return {
    event_id: `risk.reject:manual:${input.request_id}`,
    occurred_at: input.occurred_at,
    actor: 'user',
    action: 'risk.reject',
    entity_type: 'risk_state',
    entity_id: `${input.scope.mode}:${input.scope.account_id}`,
    request_id: input.request_id,
    before_state: null,
    after_state: null,
    reason_code: input.reason_code,
    payload: JSON.stringify({
      intent_source: input.intent_source,
      operation: input.operation,
      request_id_kind: 'request',
      detail: input.detail,
    }),
  };
}

export interface ManualRejectionInput {
  readonly request_id: string;
  readonly occurred_at: string;
  readonly intent_source: string;
  readonly operation: ManualAuditOperation;
  readonly error: unknown;
}

/**
 * 拒绝路径：属于 §5.4 集合才在**独立**写事务里追加 `risk.reject`。
 *
 * - 返回 `true` 表示已写审计（幂等：同一 `request_id` 冲突时 DO NOTHING）；
 * - 返回 `false` 表示不是风控拒绝，调用方原错误照常抛出；
 * - 审计写入失败**直接抛出**（fail closed），不得吞掉后继续返回。
 */
export function recordManualRejection(
  repository: TradeRepository,
  scope: TradeScope,
  input: ManualRejectionInput,
): boolean {
  const reasonCode = manualRejectionReasonCode(input.error);
  if (reasonCode === null) {
    return false;
  }
  const detail = (input.error as Error).message;
  repository.writeTransaction(() => {
    repository.appendAuditEvent(scope, buildManualRejectionAuditEvent({
      scope,
      request_id: input.request_id,
      occurred_at: input.occurred_at,
      intent_source: input.intent_source,
      operation: input.operation,
      reason_code: reasonCode,
      detail,
    }), { idempotent: true });
  });
  return true;
}

function invalidRequestId(): TradeError {
  // 错误类型与字段名按契约 §5.1 / §6 冻结：参数层码，`{ field: 'request_id' }`。
  return new TradeError('trade_invalid_argument', '请求标识缺失或形态非法', {
    field: 'request_id',
  });
}
