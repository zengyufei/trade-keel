/**
 * 契约 §7.3 的三个原语：`R_trade`、`net_gain_per_unit`、`fee_breakeven_price`。
 *
 * **唯一事实源**：`docs/architecture/t2-execution-contract.md` §7.3。
 * v0.1 回放（本仓）、v0.2 回放（#43）与分批退出 / 移动保护（#46）一律复用本实现，
 * **不得另写一份**（契约 §7.3 原文：「实现、脚本与回放一律按本节执行，不得另算一套」）。
 *
 * 单位口径：每**标的单位**（perp 不乘 `contract_value`）。对照 sizing 的两个字段注释：
 * - `price_distance` 是「每单位标的的价差 abs(P_plan − S)」，永续时是每 1 个标的不是每张；
 * - `per_unit_loss` 是「每订单单位的计划亏损」，永续时乘 `contract_value` 换成每张。
 * 本节 `R_trade` 与 `price_distance` 同口径，**不经过** `basePerOrderUnit`。
 *
 * 全部为纯函数：无时钟、无随机、无 I/O；价格 / 金额 / 费率一律定点 `Decimal`。
 */

import { Decimal } from './decimal';
import { roundInwardPrice } from './rounding';
import { STOP_SLIPPAGE_RATE, type SizingProduct } from './sizing';

/** §7.3 的方向口径（多头 `bid`、空头 `ask` 的可成交方向报价）。 */
export type RTradeDirection = 'long' | 'short';

/** `R_trade` 的输入。所有金额都是「每标的单位、报价币计价」。 */
export interface RTradeInput {
  /** 实际成交均价 `P`（按实际成交价与成交量加权），**不是** `P_plan`。 */
  readonly actual_average_price: Decimal;
  /** 按 tick 向风险更不利方向取整后的初始止损价 `S`。 */
  readonly initial_stop_price: Decimal;
  /** 单边吃单费率（预计平仓吃单费按 `X × taker` 计算）。 */
  readonly taker_fee_rate: Decimal;
  /** 产品口径；现货不计永续资金费缓冲。 */
  readonly product: SizingProduct;
  /** 永续资金费单次预留费率；现货忽略。 */
  readonly funding_rate?: Decimal;
  /** 最长持有期内的资金费结算次数；现货忽略。 */
  readonly funding_settlements?: number;
}

/** `R_trade` 的逐分量拆解，供 `+nR` 评估与证据复用。 */
export interface RTradeBreakdown extends RTradeCosts {
  /** 价差 `abs(P − S)`。 */
  readonly price_distance: Decimal;
  /** 每标的单位的止损滑点缓冲 `S × 0.1%`。 */
  readonly stop_slippage_per_unit: Decimal;
  /** 每标的单位的预计平仓吃单费 `S × taker`（按止损价 S 估）。 */
  readonly exit_fee_per_unit: Decimal;
  /** §7.3 的 `R_trade`（每标的单位）。 */
  readonly r_trade: Decimal;
}

/** `+nR` 评估与扣费保本价共用的每标的单位费用分量。 */
export interface RTradeCosts {
  /** 单边吃单费率。 */
  readonly taker_fee_rate: Decimal;
  /** 每标的单位的入场费分摊 `P × taker`。 */
  readonly entry_fee_per_unit: Decimal;
  /** 每标的单位的永续资金费缓冲；现货为 0。 */
  readonly funding_buffer_per_unit: Decimal;
}

function settlementCount(input: RTradeInput): number {
  if (input.product !== 'perp') {
    return 0;
  }
  const count = input.funding_settlements ?? 0;
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** 与 sizing 一致：每个分量按 8 位小数取整，避免标度无限增长。 */
function round8(value: Decimal): Decimal {
  return value.roundToScale(8, 'half_up');
}

/**
 * 契约 §7.3 的 `R_trade`（每标的单位，入场回报对账后锁定一次）：
 *
 * ```text
 * R_trade = |P − S| + 入场费分摊 + 预计平仓吃单费(S) + 止损滑点缓冲(0.1% × S) + 永续资金费缓冲
 * ```
 *
 * 注意：`R_trade` 里的「预计平仓吃单费」按止损价 `S` 估（量的是走到止损的计划亏损）；
 * `+nR` 逐报价评估里的平仓费才按候选报价 `X` 估（见 `netGainPerUnit`）。
 */
export function computeRTrade(input: RTradeInput): RTradeBreakdown {
  const priceDistance = round8(input.actual_average_price.subtract(input.initial_stop_price).abs());
  const entryFeePerUnit = round8(input.actual_average_price.multiply(input.taker_fee_rate));
  const exitFeePerUnit = round8(input.initial_stop_price.multiply(input.taker_fee_rate));
  const stopSlippagePerUnit = round8(
    input.initial_stop_price.multiply(Decimal.parse(STOP_SLIPPAGE_RATE)),
  );
  const fundingBufferPerUnit =
    input.product === 'perp'
      ? round8(
          input.actual_average_price
            .multiply(input.funding_rate ?? Decimal.ZERO)
            .multiply(Decimal.fromInteger(BigInt(settlementCount(input)))),
        )
      : Decimal.ZERO;
  const rTrade = round8(
    priceDistance
      .add(entryFeePerUnit)
      .add(exitFeePerUnit)
      .add(stopSlippagePerUnit)
      .add(fundingBufferPerUnit),
  );
  return {
    taker_fee_rate: input.taker_fee_rate,
    entry_fee_per_unit: entryFeePerUnit,
    funding_buffer_per_unit: fundingBufferPerUnit,
    price_distance: priceDistance,
    stop_slippage_per_unit: stopSlippagePerUnit,
    exit_fee_per_unit: exitFeePerUnit,
    r_trade: rTrade,
  };
}

/**
 * 契约 §7.3 的 `net_gain_per_unit`（逐报价评估，每标的单位）：
 *
 * ```text
 * 净收益(X) = 方向 × (X − P) − 入场费分摊 − 预计平仓吃单费(X) − 资金费缓冲
 * ```
 *
 * 预计平仓吃单费按候选报价 `X × taker`，**不得**用 `S` 估算。
 */
export function netGainPerUnit(
  direction: RTradeDirection,
  quotePrice: Decimal,
  actualAveragePrice: Decimal,
  costs: RTradeCosts,
): Decimal {
  const signed =
    direction === 'long'
      ? quotePrice.subtract(actualAveragePrice)
      : actualAveragePrice.subtract(quotePrice);
  const exitFeePerUnit = round8(quotePrice.multiply(costs.taker_fee_rate));
  return round8(
    signed
      .subtract(costs.entry_fee_per_unit)
      .subtract(exitFeePerUnit)
      .subtract(costs.funding_buffer_per_unit),
  );
}

/**
 * `netGainPerUnit = targetNet` 的解（未按 tick 取整）。
 *
 * `targetNet = 0` 即扣费保本价；`targetNet = n × R_trade` 即 `+nR` 门槛对应的报价。
 * 多头 `X = (P + 入场费 + 资金费缓冲 + target) / (1 − taker)`；
 * 空头 `X = (P − 入场费 − 资金费缓冲 − target) / (1 + taker)`。
 */
export function quoteForTargetNet(
  direction: RTradeDirection,
  actualAveragePrice: Decimal,
  costs: RTradeCosts,
  targetNet: Decimal,
): Decimal {
  const numerator =
    direction === 'long'
      ? actualAveragePrice
          .add(costs.entry_fee_per_unit)
          .add(costs.funding_buffer_per_unit)
          .add(targetNet)
      : actualAveragePrice
          .subtract(costs.entry_fee_per_unit)
          .subtract(costs.funding_buffer_per_unit)
          .subtract(targetNet);
  const denominator =
    direction === 'long'
      ? Decimal.ONE.subtract(costs.taker_fee_rate)
      : Decimal.ONE.add(costs.taker_fee_rate);
  return numerator.divide(denominator, 'half_up');
}

/**
 * 契约 §7.3 的 `fee_breakeven_price`（扣费保本价，`net_gain_per_unit = 0` 的解）：
 * 按 tick 向**收紧**方向取整（多头向上、空头向下），取整后在该价位平仓的净收益 ≥ 0。
 * **不得**沿用初始止损 `roundStopPrice` 的「向风险不利方向」，那对保本价正好是放宽。
 */
export function feeBreakevenPrice(
  direction: RTradeDirection,
  actualAveragePrice: Decimal,
  costs: RTradeCosts,
  tickSize: Decimal,
): Decimal {
  const raw = quoteForTargetNet(direction, actualAveragePrice, costs, Decimal.ZERO);
  return roundInwardPrice(raw, tickSize, direction);
}
