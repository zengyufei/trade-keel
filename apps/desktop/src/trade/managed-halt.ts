/**
 * #74 / REQ-T8-04 托管停机判定与撤单计划（**领域层纯函数**，零 IO）。
 *
 * 唯一阈值来源是 `./account-risk` 的 `assessAccountHalt` / `haltRejection`：本模块
 * 不自带任何阈值或权重常量，也不复制 `live-safety` 的保护判定。
 *
 * 三条职责：
 *
 * 1. `planEntryCancellations`：活动委托里保留「减仓侧」（与同 instId 未平仓持仓入场
 *    方向相反），其余全部列入撤单目标（与回放 F-8 同规则，独立实现）；
 * 2. `evaluateManagedHalt`：三态决策 `none | stop | unknown`；证据不可用一律 `unknown`
 *    （fail-closed，不撤单、不声称计数）；
 * 3. `isSignalEligibleAfterResume`：恢复后旧信号负向防护（严格 `>`，不可解析即 `false`）。
 *
 * 纯 TypeScript：只 import 同目录相对模块（受 `scripts/scan-trade-boundary.mjs` 锁定）。
 */

import {
  assessAccountHalt,
  haltRejection,
  normalizeHaltFlags,
  riskTime,
  type HaltAssessmentInput,
  type HaltChange,
  type HaltFlags,
} from './account-risk';
import { Decimal } from './decimal';
import type { LiveOrder, LivePosition } from './live-sync';
import type { RecoveryGateReasonCode } from './recovery';

export type ManagedHaltStatus = 'none' | 'stop' | 'unknown';
export type ManagedCancelStatus = 'confirmed' | 'partial' | 'unconfirmed';

/** 闸门 armed→false 审计的触发类别（§7）。 */
export type ManagedHaltTrigger = 'daily_stop' | 'weekly_stop' | 'drawdown_stop' | 'manual_estop';

export interface ManagedCancelTarget {
  readonly entity_id: string;
  readonly client_order_id: string;
  readonly instId: string;
}

export interface ManagedHaltDecision {
  readonly status: ManagedHaltStatus;
  readonly halt_flags: HaltFlags;
  readonly changes: readonly HaltChange[];
  readonly cancel_targets: readonly ManagedCancelTarget[];
  readonly kept_reduce_orders: number;
  readonly reason_code: RecoveryGateReasonCode | null;
}

/** 活动委托状态（未终结态）。 */
const ACTIVE_ORDER_STATES: ReadonlySet<string> = new Set(['new', 'open', 'partially_filled']);

function isActiveOrder(order: LiveOrder): boolean {
  return ACTIVE_ORDER_STATES.has(order.state);
}

function isPositiveQuantity(quantity: string): boolean {
  try {
    return Decimal.parse(quantity).isPositive();
  } catch {
    return false;
  }
}

/**
 * 同 instId 未平仓持仓的入场方向：多头 `buy`、空头 `sell`（与回放 F-8 同规则）。
 * 多个未平仓持仓按遍历顺序后者覆盖前者，行为与回放的 `Map` 建表一致。
 */
function openPositionsByInstrument(positions: readonly LivePosition[]): Map<string, LivePosition> {
  const open = new Map<string, LivePosition>();
  for (const position of positions) {
    if (position.state === 'closed') continue;
    if (!isPositiveQuantity(position.quantity)) continue;
    open.set(position.instId, position);
  }
  return open;
}

/**
 * 撤单计划（纯函数）：活动委托里保留减仓侧，其余（含无持仓的裸入场单）全部入目标。
 *
 * 保护单不在委托集合内，永不参与撤单。
 */
export function planEntryCancellations(
  orders: readonly LiveOrder[],
  positions: readonly LivePosition[],
): readonly ManagedCancelTarget[] {
  const open = openPositionsByInstrument(positions);
  const targets: ManagedCancelTarget[] = [];
  for (const order of orders) {
    if (!isActiveOrder(order)) continue;
    const position = open.get(order.instId);
    if (position !== undefined) {
      const entrySide = position.direction === 'short' ? 'sell' : 'buy';
      if (order.side !== entrySide) continue;
    }
    targets.push({
      entity_id: order.entity_id,
      client_order_id: order.client_order_id,
      instId: order.instId,
    });
  }
  return targets;
}

function carriedFlags(value: unknown): HaltFlags {
  const normalized = normalizeHaltFlags(value);
  return normalized.kind === 'valid' ? normalized.halt_flags : 'none';
}

function unknownDecision(haltFlags: unknown): ManagedHaltDecision {
  return {
    status: 'unknown',
    halt_flags: carriedFlags(haltFlags),
    changes: [],
    cancel_targets: [],
    kept_reduce_orders: 0,
    reason_code: 'unknown_state_reconcile_required',
  };
}

/**
 * 停机决策（三态）：
 * - `unknown`：观测证据不可用或既有旗标不可解析（fail-closed，不撤单）；
 * - `none`：重评估后旗标为 `none` 且无变化；
 * - `stop`：重评估后存在停机旗标（含本次新增变化）。
 */
export function evaluateManagedHalt(input: {
  readonly at: string;
  readonly halt_inputs: Omit<HaltAssessmentInput, 'at'>;
  readonly orders: readonly LiveOrder[];
  readonly positions: readonly LivePosition[];
  readonly evidence_available: boolean;
}): ManagedHaltDecision {
  if (input.evidence_available !== true) return unknownDecision(input.halt_inputs.halt_flags);
  let assessment: ReturnType<typeof assessAccountHalt>;
  try {
    assessment = assessAccountHalt({ ...input.halt_inputs, at: input.at });
  } catch {
    return unknownDecision(input.halt_inputs.halt_flags);
  }
  if (assessment.halt_flags === 'none' && assessment.changes.length === 0) {
    return {
      status: 'none',
      halt_flags: 'none',
      changes: [],
      cancel_targets: [],
      kept_reduce_orders: 0,
      reason_code: null,
    };
  }
  const cancelTargets = planEntryCancellations(input.orders, input.positions);
  const activeCount = input.orders.filter(isActiveOrder).length;
  const reason = assessment.changes[0]?.reason_code ?? haltRejection(assessment.halt_flags);
  return {
    status: 'stop',
    halt_flags: assessment.halt_flags,
    changes: assessment.changes,
    cancel_targets: cancelTargets,
    kept_reduce_orders: activeCount - cancelTargets.length,
    reason_code: reason,
  };
}

/**
 * 恢复后信号资格（负向防护）：仅当 `received_at` 与 `watermark` 均可解析且严格
 * `received_at > watermark` 时为真；相等、早于、不可解析一律 `false`。
 */
export function isSignalEligibleAfterResume(received_at: string, watermark: string): boolean {
  const received = riskTime(received_at);
  const mark = riskTime(watermark);
  if (!Number.isFinite(received) || !Number.isFinite(mark)) return false;
  return received > mark;
}
