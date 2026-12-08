/**
 * v0.1 分批退出计划、reduce-only 数量与零头对账（REQ-T2-17）。
 *
 * 本模块只回答四个问题：
 * 1. `+1R` 首次分批应按**原始 Q0** 卖多少（向下取交易单位，不按余仓反复减半）；
 * 2. 余仓/全平时应卖多少，低于最小量时哪些是可平数量、哪些是零头；
 * 3. 同一退出计划的已确认成交量是多少、还缺多少（只补确认缺量）；
 * 4. 退出计划自身的状态（`active → completed/canceled`）。
 *
 * 资金口径（`R_trade` / `+nR` / 扣费保本价）不在这里另算：调用方必须直接使用
 * `r-trade.ts` 的 `computeRTrade` / `netGainPerUnit` / `feeBreakevenPrice`。
 * 本模块只处理数量、状态与对账。
 */

import { Decimal } from './decimal';
import { floorToGrid } from './rounding';
import { reconcileFills, type FillEvidence, type OrderEvidence } from './protection';
import type { SandboxFillSlice } from './sandbox-match';

/** 退出类型（v0.1 冻结；v0.2 不使用本模块的 +1R 减半语义）。 */
export type ExitPlanKind = 'stop_loss' | 'plus_1R' | 'plus_3R' | 'time_limit';

/** 计划状态（契约 §7 `exit_plan`）。 */
export type ExitPlanStateName = 'draft' | 'active' | 'completed' | 'canceled';

export interface ExitSizingSpec {
  readonly lot_size: string;
  readonly min_qty: string;
}

export interface PlannedExitQuantity {
  /** 本次应提交的数量（十进制字符串）。 */
  readonly quantity: string;
  /** 计划执行方式：分批 / 全平 / 不可交易。 */
  readonly mode: 'partial' | 'full_close' | 'none';
  /** 数量低于最小量（只有全平/reduce-only 收尾允许）。 */
  readonly below_min_qty: boolean;
  /** 无法进入订单的零头（低于交易单位的部分）。 */
  readonly dust_quantity: string;
}

export interface ExitPlanRecord {
  readonly plan_id: string;
  readonly kind: ExitPlanKind;
  readonly target_quantity: string;
  readonly order_ids: readonly string[];
  readonly confirmed_filled_quantity: string;
  /** 订单已在库、但订单回报尚未与成交对清的数量；> 0 时不得继续补量。 */
  readonly unreconciled_quantity: string;
  readonly state: ExitPlanStateName;
  readonly close_position: boolean;
  readonly below_min_qty: boolean;
  /** 交易所最小量无法承接、永远不会再补的确认缺量。 */
  readonly blocked_quantity: string;
}

export interface PlanFillReconciliation {
  readonly confirmed_quantity: string;
  readonly unreconciled_quantity: string;
  readonly confirmed_orders: number;
  readonly unreconciled_orders: number;
}

export interface DustEntry {
  readonly reason: 'sub_lot_remainder' | 'exit_below_min_qty' | 'unfilled_exit';
  readonly quantity: string;
  readonly plan_id: string | null;
}

function positive(value: Decimal): Decimal {
  return value.isNegative() ? value.abs() : value;
}

function lotAndMin(spec: ExitSizingSpec): { readonly lot: Decimal; readonly min: Decimal } {
  const lot = Decimal.parse(spec.lot_size);
  const min = Decimal.parse(spec.min_qty);
  if (!lot.isPositive() || !min.isPositive()) {
    throw new Error('交易单位与最小量必须为正数');
  }
  return { lot, min };
}

/** 把数量拆成「交易单位整数倍」与「低于交易单位的零头」。 */
export function splitLotDust(
  quantity: Decimal,
  lot: Decimal,
): { readonly tradable: Decimal; readonly dust: Decimal } {
  const owned = positive(quantity);
  const tradable = floorToGrid(owned, lot);
  return {
    tradable: tradable.isPositive() ? tradable : Decimal.ZERO,
    dust: owned.subtract(tradable.isPositive() ? tradable : Decimal.ZERO),
  };
}

/**
 * `+1R` 首次分批的数量：以**原始 Q0** 为基数，向下取交易单位。
 *
 * - 目标量 ≥ 最小量：卖 `floor(Q0/2)` 到交易单位；
 * - 目标量 < 最小量但整仓可交易：改为全平可交易余仓（`full_close`）；
 * - 整仓本身不足最小量：全部是零头，不发单。
 */
export function planFirstTargetQuantity(
  q0: Decimal,
  spec: ExitSizingSpec,
): PlannedExitQuantity {
  const owned = positive(q0);
  const { lot, min } = lotAndMin(spec);
  const split = splitLotDust(owned, lot);
  const half = floorToGrid(owned.divide(Decimal.parse('2'), 'floor'), lot);

  if (half.compare(min) >= 0) {
    return {
      quantity: half.toString(),
      mode: 'partial',
      below_min_qty: false,
      dust_quantity: split.dust.toString(),
    };
  }
  if (split.tradable.compare(min) >= 0) {
    return {
      quantity: split.tradable.toString(),
      mode: 'full_close',
      below_min_qty: false,
      dust_quantity: split.dust.toString(),
    };
  }
  return {
    quantity: Decimal.ZERO.toString(),
    mode: 'none',
    below_min_qty: true,
    dust_quantity: owned.toString(),
  };
}

/**
 * 全平/余仓退出数量：向下取交易单位。
 *
 * 全平是 reduce-only 收尾，允许低于最小量（交易所的 close-only 语义）；
 * 低于交易单位的部分仍然无法下单，单列为零头。
 */
export function planFullExitQuantity(
  remaining: Decimal,
  spec: ExitSizingSpec,
): PlannedExitQuantity {
  const owned = positive(remaining);
  const { lot, min } = lotAndMin(spec);
  const split = splitLotDust(owned, lot);
  if (!split.tradable.isPositive()) {
    return {
      quantity: Decimal.ZERO.toString(),
      mode: 'none',
      below_min_qty: true,
      dust_quantity: split.dust.toString(),
    };
  }
  if (split.tradable.compare(owned) !== 0) {
    // 有低于交易单位的零头无法下单；可平部分仍按全平意图提交。
    return {
      quantity: split.tradable.toString(),
      mode: 'full_close',
      below_min_qty: split.tradable.compare(min) < 0,
      dust_quantity: split.dust.toString(),
    };
  }
  return {
    quantity: split.tradable.toString(),
    mode: 'full_close',
    below_min_qty: split.tradable.compare(min) < 0,
    dust_quantity: Decimal.ZERO.toString(),
  };
}

/**
 * 把报价里为「完整订单」准备的成交计划裁到本次实际补量。
 *
 * 同一退出计划在部分成交后只补确认缺量；原 `fill_plan` 可能比缺量大，
 * 直接复用会被撮合层判定超量。这里按顺序裁剪，保留偏移/费率/流动性标签。
 */
export function trimFillPlanToQuantity(
  fillPlan: readonly SandboxFillSlice[] | undefined,
  quantity: Decimal,
  lot: Decimal,
): readonly SandboxFillSlice[] | undefined {
  if (fillPlan === undefined || fillPlan.length === 0) {
    return fillPlan;
  }
  const budget = floorToGrid(positive(quantity), lot);
  if (!budget.isPositive()) {
    return [];
  }
  const result: SandboxFillSlice[] = [];
  let remaining = budget;
  for (const slice of fillPlan) {
    if (!remaining.isPositive()) {
      break;
    }
    const sliceQuantity = floorToGrid(positive(Decimal.parse(slice.quantity)), lot);
    if (!sliceQuantity.isPositive()) {
      continue;
    }
    const take = Decimal.min(sliceQuantity, remaining);
    result.push({ ...slice, quantity: take.toString() });
    remaining = remaining.subtract(take);
  }
  if (result.length === 0) {
    // 报价里的分片都小于一个交易单位时，不能退回「整单量」默认撮合，
    // 否则会超出本次确认缺量。按第一个分片的费率/流动性标签补足整笔缺量。
    const first = fillPlan[0];
    return [{ ...first, quantity: budget.toString() }];
  }
  return result;
}

/** 只把已与订单回报对清的成交计入退出计划的确认量。 */
export function reconcilePlanFills(
  orderIds: readonly string[],
  fills: readonly FillEvidence[],
  orders: readonly OrderEvidence[],
): PlanFillReconciliation {
  const wanted = new Set(orderIds);
  const planFills = fills.filter(fill => wanted.has(fill.client_order_id));
  const planOrders = orders.filter(order => wanted.has(order.client_order_id));
  const reconciliation = reconcileFills(planFills, planOrders);
  const confirmed = reconciliation.reconciled.reduce(
    (sum, fill) => sum.add(Decimal.parse(fill.quantity)),
    Decimal.ZERO,
  );
  const unreconciled = reconciliation.unreconciled.reduce(
    (sum, fill) => sum.add(Decimal.parse(fill.quantity)),
    Decimal.ZERO,
  );
  return {
    confirmed_quantity: confirmed.toString(),
    unreconciled_quantity: unreconciled.toString(),
    confirmed_orders: reconciliation.by_order.filter(order => order.reconciled).length,
    unreconciled_orders: reconciliation.by_order.filter(order => !order.reconciled).length,
  };
}

interface MutablePlan {
  plan_id: string;
  kind: ExitPlanKind;
  target_quantity: string;
  order_ids: string[];
  confirmed_filled_quantity: string;
  seed_confirmed_quantity: string;
  unreconciled_quantity: string;
  state: ExitPlanStateName;
  close_position: boolean;
  below_min_qty: boolean;
  blocked_quantity: string;
}

function freezePlan(plan: MutablePlan): ExitPlanRecord {
  return {
    plan_id: plan.plan_id,
    kind: plan.kind,
    target_quantity: plan.target_quantity,
    order_ids: [...plan.order_ids],
    confirmed_filled_quantity: plan.confirmed_filled_quantity,
    unreconciled_quantity: plan.unreconciled_quantity,
    state: plan.state,
    close_position: plan.close_position,
    below_min_qty: plan.below_min_qty,
    blocked_quantity: plan.blocked_quantity,
  };
}

/**
 * v0.1 退出计划账本。
 *
 * 只保留两条计划：首次分批 `half` 与全平 `full`。一旦有全平意图，
 * `half` 立即取消，之后不会再发分批单（契约 §7「有全平意图就不再发分批」）。
 */
export class ExitPlanBook {
  private readonly q0: Decimal;
  private readonly spec: ExitSizingSpec;
  private readonly sampleId: string;
  private halfPlan: MutablePlan | null = null;
  private fullPlan: MutablePlan | null = null;

  constructor(input: {
    readonly q0: Decimal;
    readonly lot_size: string;
    readonly min_qty: string;
    readonly sample_id: string;
  }) {
    this.q0 = positive(input.q0);
    this.spec = { lot_size: input.lot_size, min_qty: input.min_qty };
    this.sampleId = input.sample_id;
  }

  get q0Quantity(): Decimal {
    return this.q0;
  }

  get half(): ExitPlanRecord | null {
    return this.halfPlan === null ? null : freezePlan(this.halfPlan);
  }

  get full(): ExitPlanRecord | null {
    return this.fullPlan === null ? null : freezePlan(this.fullPlan);
  }

  get dustEntryList(): readonly DustEntry[] {
    const entries: DustEntry[] = [];
    if (this.halfPlan !== null && Decimal.parse(this.halfPlan.blocked_quantity).isPositive()) {
      entries.push({
        reason: 'exit_below_min_qty',
        quantity: this.halfPlan.blocked_quantity,
        plan_id: this.halfPlan.plan_id,
      });
    }
    if (this.fullPlan !== null && Decimal.parse(this.fullPlan.blocked_quantity).isPositive()) {
      entries.push({
        reason: 'exit_below_min_qty',
        quantity: this.fullPlan.blocked_quantity,
        plan_id: this.fullPlan.plan_id,
      });
    }
    return entries;
  }

  beginFirstTarget(): ExitPlanRecord {
    if (this.fullPlan !== null) {
      throw new Error('已有全平意图，不得发首次分批');
    }
    // 首次分批只允许一次：active 返回原计划；completed/canceled 也原样返回，
    // 绝不以余仓重新计算另一次减半。
    if (this.halfPlan !== null) {
      return freezePlan(this.halfPlan);
    }
    const planned = planFirstTargetQuantity(this.q0, this.spec);
    const plan: MutablePlan = {
      plan_id: `${this.sampleId}-exit-plan-plus-1r`,
      kind: 'plus_1R',
      target_quantity: planned.quantity,
      order_ids: [],
      confirmed_filled_quantity: Decimal.ZERO.toString(),
      seed_confirmed_quantity: Decimal.ZERO.toString(),
      unreconciled_quantity: Decimal.ZERO.toString(),
      state: planned.mode === 'none' ? 'canceled' : 'active',
      close_position: planned.mode === 'full_close',
      below_min_qty: planned.below_min_qty,
      blocked_quantity:
        planned.mode === 'none' ? planned.dust_quantity : Decimal.ZERO.toString(),
    };
    this.halfPlan = plan;
    return freezePlan(plan);
  }

  /**
   * 重启后承接已经确认的首次分批成交量。
   *
   * 原始 `Q0` 由成交回放给出，因此后续只补这次分批的确认缺量，绝不再拿余仓
   * 做一次 50% 减半。种子确认量与之后新订单的确认量相加，不会被 `reconcile` 重置。
   */
  adoptPriorHalfExit(confirmed: Decimal): ExitPlanRecord | null {
    if (!confirmed.isPositive()) {
      return this.half;
    }
    if (this.fullPlan !== null) {
      throw new Error('已有全平意图，不得承接首次分批');
    }
    const created = this.beginFirstTarget();
    if (created.state === 'canceled') {
      return created;
    }
    const plan = this.halfPlan;
    if (plan === null) {
      return null;
    }
    const target = Decimal.parse(plan.target_quantity);
    const seed = Decimal.min(confirmed, target);
    plan.seed_confirmed_quantity = seed.toString();
    plan.confirmed_filled_quantity = seed.toString();
    plan.state = seed.compare(target) >= 0 ? 'completed' : 'active';
    return freezePlan(plan);
  }

  beginFullExit(kind: Exclude<ExitPlanKind, 'plus_1R'>, remaining: Decimal): ExitPlanRecord {
    if (this.fullPlan !== null) {
      return freezePlan(this.fullPlan);
    }
    if (this.halfPlan !== null && this.halfPlan.state === 'active') {
      this.halfPlan.state = 'canceled';
    }
    const planned = planFullExitQuantity(remaining, this.spec);
    const plan: MutablePlan = {
      plan_id: `${this.sampleId}-exit-plan-${kind}`,
      kind,
      target_quantity: planned.quantity,
      order_ids: [],
      confirmed_filled_quantity: Decimal.ZERO.toString(),
      seed_confirmed_quantity: Decimal.ZERO.toString(),
      unreconciled_quantity: Decimal.ZERO.toString(),
      state: planned.mode === 'none' ? 'canceled' : 'active',
      close_position: planned.mode === 'full_close',
      below_min_qty: planned.below_min_qty,
      blocked_quantity:
        planned.mode === 'none' ? planned.dust_quantity : Decimal.ZERO.toString(),
    };
    this.fullPlan = plan;
    return freezePlan(plan);
  }

  /** 记录一次真实提交的订单号；只追加，不重复。 */
  recordOrderAttempt(planId: string, clientOrderId: string): ExitPlanRecord {
    const plan = this.requirePlan(planId);
    if (!plan.order_ids.includes(clientOrderId)) {
      plan.order_ids.push(clientOrderId);
    }
    return freezePlan(plan);
  }

  reconcile(
    fills: readonly FillEvidence[],
    orders: readonly OrderEvidence[],
  ): { readonly half: ExitPlanRecord | null; readonly full: ExitPlanRecord | null } {
    if (this.halfPlan !== null) {
      const result = reconcilePlanFills(this.halfPlan.order_ids, fills, orders);
      this.halfPlan.confirmed_filled_quantity = Decimal.parse(
        this.halfPlan.seed_confirmed_quantity,
      )
        .add(Decimal.parse(result.confirmed_quantity))
        .toString();
      this.halfPlan.unreconciled_quantity = result.unreconciled_quantity;
      if (this.halfPlan.state === 'active' && this.planReachedTarget(this.halfPlan)) {
        this.halfPlan.state = 'completed';
      }
    }
    if (this.fullPlan !== null) {
      const result = reconcilePlanFills(this.fullPlan.order_ids, fills, orders);
      this.fullPlan.confirmed_filled_quantity = result.confirmed_quantity;
      this.fullPlan.unreconciled_quantity = result.unreconciled_quantity;
      if (this.fullPlan.state === 'active' && this.planReachedTarget(this.fullPlan)) {
        this.fullPlan.state = 'completed';
      }
    }
    return { half: this.half, full: this.full };
  }

  /**
   * 当前应补的确认缺量。
   *
   * `remaining` 是当前已对清的可平余仓；结果永远不会超过它，因此不会多卖或反手。
   * 缺量低于最小量且不是全平收尾时，标记为 `blocked` 并停止补量（零头对账）。
   */
  missingQuantity(
    planId: string,
    remaining: Decimal,
  ): {
    readonly missing: Decimal;
    readonly blocked: boolean;
    readonly close_position: boolean;
  } {
    const plan = this.requirePlan(planId);
    if (plan.state !== 'active') {
      return { missing: Decimal.ZERO, blocked: false, close_position: false };
    }
    const owned = positive(remaining);
    const target = Decimal.parse(plan.target_quantity);
    const confirmed = Decimal.parse(plan.confirmed_filled_quantity);
    const stillWanted = Decimal.max(Decimal.ZERO, target.subtract(confirmed));
    const missing = Decimal.min(stillWanted, owned);
    if (!missing.isPositive()) {
      return { missing: Decimal.ZERO, blocked: false, close_position: false };
    }
    const { lot, min } = lotAndMin(this.spec);
    const split = splitLotDust(missing, lot);
    const ownedSplit = splitLotDust(owned, lot);
    const closePosition =
      missing.equals(owned) ||
      (ownedSplit.tradable.isPositive() && missing.equals(ownedSplit.tradable));
    if (!split.tradable.isPositive()) {
      plan.blocked_quantity = missing.toString();
      plan.state = 'completed';
      return { missing: Decimal.ZERO, blocked: true, close_position: false };
    }
    if (split.tradable.compare(min) < 0 && !closePosition) {
      plan.blocked_quantity = split.tradable.toString();
      plan.state = 'completed';
      return { missing: Decimal.ZERO, blocked: true, close_position: false };
    }
    return {
      missing: split.tradable,
      blocked: false,
      close_position: closePosition && split.tradable.isPositive(),
    };
  }

  markCompleted(planId: string): ExitPlanRecord {
    const plan = this.requirePlan(planId);
    plan.state = 'completed';
    return freezePlan(plan);
  }

  markCanceled(planId: string): ExitPlanRecord {
    const plan = this.requirePlan(planId);
    plan.state = 'canceled';
    return freezePlan(plan);
  }

  /** 已完成/取消的分批计划不会再触发减半。 */
  get firstTargetConsumed(): boolean {
    return this.halfPlan !== null && this.halfPlan.state !== 'active';
  }

  private planReachedTarget(plan: MutablePlan): boolean {
    return Decimal.parse(plan.confirmed_filled_quantity).compare(
      Decimal.parse(plan.target_quantity),
    ) >= 0;
  }

  private requirePlan(planId: string): MutablePlan {
    if (this.halfPlan !== null && this.halfPlan.plan_id === planId) {
      return this.halfPlan;
    }
    if (this.fullPlan !== null && this.fullPlan.plan_id === planId) {
      return this.fullPlan;
    }
    throw new Error(`退出计划不存在: ${planId}`);
  }
}
