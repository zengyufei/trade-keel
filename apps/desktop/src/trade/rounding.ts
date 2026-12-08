/**
 * 交易单位的取整口径（契约 §2「数值与取整」）。
 *
 * 契约冻结的规则（逐条对应）：
 * - 数量向**下**取交易单位：`floor(qty / lot) * lot`；
 * - 买入限价 `C × 1.001` **向下**取 tick；卖开限价 `C × 0.999` **向上**取 tick；
 * - 止损按 tick 向风险更不利方向取整：多头向下、空头向上；
 * - 压力目标向上取 tick；
 * - 止损距离校验用**取整后的**止损 `S` 与 `P_plan`：`abs(P_plan - S) / P_plan <= 1%`，超限弃单。
 *
 * 所有网格运算都在定点整数上完成（`bigint`），不经过浮点。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';

/** 价格吸附方向。 */
export type TickDirection = 'up' | 'down' | 'nearest';

/** 止损距离硬上限：计划价格的 1%（契约 §2）。 */
export const STOP_DISTANCE_LIMIT = '0.01';

/** 买入限价系数：`C × 1.001`。 */
export const BUY_LIMIT_RATIO = '1.001';

/** 卖开限价系数：`C × 0.999`。 */
export const SELL_LIMIT_RATIO = '0.999';

interface GridPosition {
  /** 向下取整后的整数倍个数。 */
  readonly count: bigint;
  /** 余数（与 `denominator` 同标度，恒为非负）。 */
  readonly remainder: bigint;
  /** 余数的分母。 */
  readonly denominator: bigint;
}

function assertPositiveGrid(name: string, grid: Decimal): void {
  if (!grid.isPositive()) {
    throw new TradeError('trade_invalid_argument', `${name} 必须为正数`, { name });
  }
}

function gridPosition(value: Decimal, grid: Decimal): GridPosition {
  assertPositiveGrid('网格步长', grid);
  const numerator = value.units * 10n ** BigInt(grid.scale);
  const denominator = grid.units * 10n ** BigInt(value.scale);
  const quotient = numerator / denominator;
  const remainder = numerator - quotient * denominator;
  const negativeRemainder = remainder < 0n;
  const count = negativeRemainder ? quotient - 1n : quotient;
  return {
    count,
    remainder: negativeRemainder ? remainder + denominator : remainder,
    denominator,
  };
}

function gridAt(grid: Decimal, count: bigint): Decimal {
  return Decimal.fromScaledUnits(grid.units * count, grid.scale);
}

/** 向下吸附到网格：结果 ≤ 原值，且已在网格上时**不移动**。 */
export function floorToGrid(value: Decimal, grid: Decimal): Decimal {
  return gridAt(grid, gridPosition(value, grid).count);
}

/** 向上吸附到网格：结果 ≥ 原值，且已在网格上时**不移动**。 */
export function ceilToGrid(value: Decimal, grid: Decimal): Decimal {
  const position = gridPosition(value, grid);
  return gridAt(grid, position.remainder === 0n ? position.count : position.count + 1n);
}

/** 最近网格点（四舍五入，恰好一半时进位）。 */
export function nearestToGrid(value: Decimal, grid: Decimal): Decimal {
  const position = gridPosition(value, grid);
  const up = position.remainder * 2n >= position.denominator;
  return gridAt(grid, up ? position.count + 1n : position.count);
}

/** 价格按 tick 取整。 */
export function roundToTick(price: Decimal, tick: Decimal, direction: TickDirection): Decimal {
  if (direction === 'down') {
    return floorToGrid(price, tick);
  }
  if (direction === 'up') {
    return ceilToGrid(price, tick);
  }
  return nearestToGrid(price, tick);
}

/**
 * 数量向下取交易单位：`floor(qty / lot) * lot`。
 *
 * 取整后数量为 0 时抛 `trade_below_min_qty`（由调用方补充最小量上下文）。
 */
export function floorToLot(quantity: Decimal, lot: Decimal): Decimal {
  assertPositiveGrid('交易单位', lot);
  const floored = floorToGrid(quantity, lot);
  if (floored.isZero()) {
    throw new TradeError('trade_below_min_qty', '数量向下取交易单位后为 0', {});
  }
  return floored;
}

/** 买入限价：`C × 1.001` 后向下取 tick。 */
export function buildBuyLimitPrice(close: Decimal, tick: Decimal, ratio: string = BUY_LIMIT_RATIO): Decimal {
  const raw = close.multiply(Decimal.parse(ratio)).roundToScale(8, 'half_up');
  return floorToGrid(raw, tick);
}

/** 卖开限价：`C × 0.999` 后向上取 tick。 */
export function buildSellLimitPrice(close: Decimal, tick: Decimal, ratio: string = SELL_LIMIT_RATIO): Decimal {
  const raw = close.multiply(Decimal.parse(ratio)).roundToScale(8, 'half_up');
  return ceilToGrid(raw, tick);
}

/** 止损按 tick 向风险更不利方向取整：多头向下、空头向上。 */
export function roundStopPrice(stop: Decimal, tick: Decimal, side: 'long' | 'short'): Decimal {
  return side === 'long' ? floorToGrid(stop, tick) : ceilToGrid(stop, tick);
}

/**
 * 扣费保本价按 tick 向**收紧**方向取整（契约 §7.3）：多头向上、空头向下。
 * 取整后在该价位平仓的净收益 ≥ 0；与 `roundStopPrice` 的「向风险不利方向」相反。
 */
export function roundInwardPrice(price: Decimal, tick: Decimal, side: 'long' | 'short'): Decimal {
  return side === 'long' ? ceilToGrid(price, tick) : floorToGrid(price, tick);
}

/** 压力目标向上取 tick。 */
export function roundStressTarget(price: Decimal, tick: Decimal): Decimal {
  return ceilToGrid(price, tick);
}

/** 止损距离比：`abs(P_plan - S) / P_plan`（`S` 必须是**取整后**的止损）。 */
export function stopDistanceRatio(planPrice: Decimal, stopPrice: Decimal): Decimal {
  if (!planPrice.isPositive()) {
    throw new TradeError('trade_invalid_argument', '计划价格必须为正数', {});
  }
  return planPrice.subtract(stopPrice).abs().divide(planPrice, 'half_up');
}

/**
 * 止损距离校验：`abs(P_plan - S) / P_plan <= 1%`。
 * 超限**直接弃单**：不缩量、不缩窄止损。
 */
export function withinStopDistance(
  planPrice: Decimal,
  stopPrice: Decimal,
  limit: string = STOP_DISTANCE_LIMIT,
): boolean {
  return stopDistanceRatio(planPrice, stopPrice).compare(Decimal.parse(limit)) <= 0;
}
