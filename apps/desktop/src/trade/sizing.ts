/**
 * 仓位尺寸（REQ-T2-07 / 契约 §2、§5、§10.1）。
 *
 * 本模块是**纯函数**：不读时钟、环境变量、数据库或交易所，只根据显式入参
 * 计算一次入场计划的订单数量与预算占用。它不创建订单、不检查白名单/模式，
 * 也不替代 #34 的账户级 E 计算与停机状态。
 *
 * 口径摘要（详见 `output/issue-37/README.md`）：
 *
 * - `P_plan` 是 IOC 最不利计划入场价；`S` 是**已按 tick 向不利方向取整**的
 *   结构止损。本模块仍会调用 `roundStopPrice` 再取整一次；合规调用方不会
 *   看到变化，未取整的调用方会被按更不利方向吸附。
 * - 距离硬上限 `abs(P_plan - S) / P_plan <= 1%` 先于任何预算、费用、取整
 *   计算；超限直接返回失败，**没有 quantity 字段**，不缩量、不缩窄止损。
 * - 每**订单单位**的计划亏损（现货=每 1 个基础币；永续=每 1 张合约）=
 *   价差 + 入场吃单费（按 `P_plan`）+ 退出吃单费（按 `S`）+
 *   止损滑点缓冲（`0.1% x S`）+ 永续资金费缓冲。
 *   永续的每张亏损 = 每单位标的亏损 × `contract_value`；标的数量是
 *   `base_quantity`，不是 `quantity`。
 * - 数量取以下六个上限的最小值，再向下取交易单位：
 *   单笔风险、总风险余量、子预算余量、用户名义额上限、用户数量上限、
 *   可用余额允许的最大量。`binding_constraint` 指向原始上限中最小的那个。
 * - `quantity` 的单位是**订单单位**：现货为基础币数量，永续为张数。
 *   `base_quantity` 是标的数量；永续 `base_quantity = quantity x contract_value`。
 * - 杠杆只改变永续的 `margin_required`，不改变每订单单位亏损、单笔风险上限或
 *   总风险上限；逐仓保证金与费用计入子预算/可用余额检查。
 * - 费率、合约规格、资金费字段任何一项无法解析或缺失，都返回
 *   `instrument_incomplete`，不使用默认值猜测。
 */

import { Decimal } from './decimal';
import { isTradeError } from './errors';
import { floorToLot, roundStopPrice, stopDistanceRatio, withinStopDistance } from './rounding';

export type SizingSide = 'long' | 'short';
export type SizingProduct = 'spot' | 'perp';
export type SizingLeverage = 1 | 2 | 3;
export type SizingQuantityUnit = 'base' | 'contract';

/** 单笔风险默认 0.5% x E（源方案 §5.1，`交易策略与产品方案.md:272`）。 */
export const DEFAULT_SINGLE_TRADE_RISK_RATE = '0.005';

/** 单笔风险硬上限 1% x E（源方案 §5.1，`交易策略与产品方案.md:272`）。 */
export const MAX_SINGLE_TRADE_RISK_RATE = '0.01';

/** 现有持仓 + 未成交入场单的合计止损风险上限 1.5% x E（`交易策略与产品方案.md:273`）。 */
export const TOTAL_RISK_LIMIT_RATE = '0.015';

/** 止损滑点缓冲 0.1% x S（源方案 §3.1.1，`交易策略与产品方案.md:102`）。 */
export const STOP_SLIPPAGE_RATE = '0.001';

/** 资金费单次最低预留 0.01%（源方案 §3.1.1，`交易策略与产品方案.md:102`）。 */
export const MIN_FUNDING_RATE = '0.0001';

export interface FundingInput {
  /** 最近一次已结算资金费率（带符号十进制字符串）。 */
  readonly rate_latest_settled: string;
  /** 当前预计资金费率（带符号十进制字符串）。 */
  readonly rate_estimated: string;
  /** 资金费结算间隔（小时，正整数）。 */
  readonly interval_hours: number;
}

export interface EntrySizingUserLimits {
  /** 名义仓位上限（USDT）；只限制 `notional = base_quantity x P_plan`。 */
  readonly max_notional?: string;
  /** 订单数量上限，单位与 `quantity` 相同（现货基础币 / 永续张数）。 */
  readonly max_quantity?: string;
}

/**
 * 一次入场尺寸请求。
 *
 * 所有金额、价格、数量、费率都是十进制字符串（`Decimal` 口径），不从全局
 * 或环境读取。`equity` 是源方案 §5.1 的 `E`，由调用方按
 * `E = max(0, min(day_budget + swing_budget, equity_ex_unrealized))` 计算后传入。
 */
export interface EntrySizingRequest {
  readonly side: SizingSide;
  readonly product: SizingProduct;
  /** IOC 最不利计划入场价 `P_plan`。 */
  readonly plan_price: string;
  /** **已按 tick 向不利方向取整**的结构止损 `S`。 */
  readonly stop_price: string;
  readonly tick_size: string;
  /** 订单单位步长：现货为基础币，永续为张数。 */
  readonly lot_size: string;
  /** 最小订单量，单位与 `lot_size` 相同。 */
  readonly min_qty: string;
  /** 每张永续合约对应的标的数量；仅 `product = 'perp'` 必填。 */
  readonly contract_value?: string;
  /** 单边吃单费率，例如 `0.0005`。 */
  readonly taker_fee_rate: string;
  /** 永续资金费三件套；仅 `product = 'perp'` 必填。 */
  readonly funding?: FundingInput;
  /** 账户风险基数 `E`（USDT）。 */
  readonly equity: string;
  /** 单笔风险比例，默认 `0.005`，硬上限 `0.01`。 */
  readonly single_trade_risk_rate?: string;
  /** `1.5% x E` 中尚未占用的额度（USDT）。 */
  readonly total_risk_remaining: string;
  /** 当前子预算（日内/波段）剩余（USDT）。 */
  readonly sub_budget_remaining: string;
  /** 交易所实际可用余额（USDT 等值）。 */
  readonly available_balance: string;
  readonly user_limits?: EntrySizingUserLimits;
  /** 1x / 2x / 3x；超过 3x 拒绝。 */
  readonly leverage: SizingLeverage;
  /**
   * 预期最长持有小时数，用于资金费结算次数。
   *
   * 永续必填：v0.1 最长 24h、v0.2 最长 72h（`交易策略与产品方案.md:308`），
   * 本模块不替调用方猜测策略版本。现货忽略。
   */
  readonly max_holding_hours?: number;
}

/** 六个数量上限中实际生效的那个。 */
export type SizingBindingConstraint =
  | 'single_trade_risk'
  | 'total_risk'
  | 'sub_budget'
  | 'user_max_notional'
  | 'user_max_quantity'
  | 'available_balance';

/**
 * 稳定拒绝原因码。
 *
 * 与契约 §9.2 的领域码对齐；`instrument_incomplete` 对应
 * `trade_instrument_incomplete` 的尺寸入口；`trade_invalid_argument` 只用于
 * 调用方参数形态错误（不是市场/账户风险状态），拼写与本子系统
 * `errors.ts` / `rounding.ts` 已有的 `trade_invalid_argument` 保持一致，
 * 避免同一个「参数形态错误」出现第二个领域码拼写。
 */
export type EntrySizingReasonCode =
  | 'risk_stop_too_wide'
  | 'risk_stop_direction_invalid'
  | 'risk_leverage_unsupported'
  | 'risk_trade_limit'
  | 'risk_total_limit'
  | 'risk_budget_exhausted'
  | 'risk_user_limit'
  | 'risk_insufficient_balance'
  | 'risk_below_min_qty'
  | 'short_not_supported'
  | 'instrument_incomplete'
  | 'trade_invalid_argument';

/** 拒绝明细只放计数/长度，不回显价格、数量、费率或账户内容。 */
export type EntrySizingDetail = Readonly<Record<string, number>>;

export interface EntrySizingFailure {
  readonly ok: false;
  readonly reason_code: EntrySizingReasonCode;
  readonly detail: EntrySizingDetail;
}

/**
 * 预算复算表。
 *
 * `max_quantity_by_*` 的单位与 `quantity` 相同（现货基础币 / 永续张数）；
 * 它们都是**未向下取交易单位**的原始上限。`binding_constraint` 按源方案
 * 的单笔风险 → 总风险 → 子预算 → 用户名义额 → 用户数量 → 可用余额顺序
 * 取第一个最小值，保证同一输入逐字节一致。
 */
export interface SizingBudgetBreakdown {
  readonly single_trade_risk_rate: string;
  readonly single_trade_risk_limit: string;
  readonly total_risk_limit: string;
  readonly total_risk_remaining: string;
  readonly total_risk_remaining_effective: string;
  readonly sub_budget_remaining: string;
  readonly user_max_notional: string | null;
  readonly user_max_quantity: string | null;
  readonly available_balance: string;
  readonly max_quantity_by_single_trade_risk: string;
  readonly max_quantity_by_total_risk: string;
  readonly max_quantity_by_sub_budget: string;
  readonly max_quantity_by_user_max_notional: string | null;
  readonly max_quantity_by_user_max_quantity: string | null;
  readonly max_quantity_by_available_balance: string;
  readonly notional_per_unit: string;
  /** 实际杠杆对应的保证金/订单单位。 */
  readonly margin_per_unit: string | null;
  /** 数量上限使用的保守 1x 保证金/订单单位；现货为 null。 */
  readonly budget_margin_per_unit: string | null;
  readonly sub_budget_occupancy_per_unit: string;
  readonly available_balance_requirement_per_unit: string;
  readonly binding_constraint: SizingBindingConstraint;
}

export interface EntrySizingSuccess {
  readonly ok: true;
  readonly side: SizingSide;
  readonly product: SizingProduct;
  /** 订单数量：现货基础币数量 / 永续张数。 */
  readonly quantity: string;
  readonly quantity_unit: SizingQuantityUnit;
  /** 标的数量：现货等于 `quantity`；永续等于 `quantity x contract_value`。 */
  readonly base_quantity: string;
  /** 永续张数；现货为 null。 */
  readonly contracts: string | null;
  /** 实际用于计算的有效止损（`roundStopPrice` 后的 `S`）。 */
  readonly stop_price: string;
  readonly stop_distance_ratio: string;
  /**
   * 每**单位标的**的价差 `abs(P_plan - S)`。
   *
   * 永续时这是每 1 个标的的价差，不是每张；每张的价差 =
   * `price_distance` × `contract_value`。标的数量看 `base_quantity`。
   */
  readonly price_distance: string;
  /** 本单总价差损失 `base_quantity x price_distance`。 */
  readonly price_loss: string;
  /** 本单入场吃单费总额。 */
  readonly entry_fee: string;
  /** 本单退出吃单费总额（按 `S` 计）。 */
  readonly exit_fee: string;
  /** 本单止损滑点缓冲总额（`0.1% x S x base_quantity`）。 */
  readonly stop_slippage: string;
  /** 本单永续资金费缓冲总额；现货为 0。 */
  readonly funding_buffer: string;
  /**
   * 每**订单单位**的计划亏损：现货=每 1 个基础币，永续=每 1 张合约。
   *
   * 永续的每张亏损 = 每单位标的亏损 × `contract_value`；标的数量看
   * `base_quantity`，不是 `quantity`。`planned_risk = quantity × per_unit_loss`。
   */
  readonly per_unit_loss: string;
  /** 本单计划亏损总额。 */
  readonly planned_risk: string;
  readonly notional: string;
  /** 永续逐仓保证金；现货为 null。 */
  readonly margin_required: string | null;
  readonly leverage: SizingLeverage;
  readonly taker_fee_rate: string;
  readonly funding_rate_used: string;
  readonly funding_settlements: number;
  readonly max_holding_hours: number | null;
  readonly budget_breakdown: SizingBudgetBreakdown;
}

export type EntrySizingOutcome = EntrySizingFailure | EntrySizingSuccess;

function reject(
  reasonCode: EntrySizingReasonCode,
  detail: EntrySizingDetail,
): EntrySizingFailure {
  return { ok: false, reason_code: reasonCode, detail };
}

function parseDecimalOrNull(value: unknown): Decimal | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    return Decimal.parse(value);
  } catch {
    return null;
  }
}

function isPositive(value: Decimal | null): value is Decimal {
  return value !== null && value.isPositive();
}

function isNonNegative(value: Decimal | null): value is Decimal {
  return value !== null && !value.isNegative();
}

/** 成本类金额统一向上到 8 位，避免预算/风险估算被舍入低估。 */
function round8(value: Decimal): Decimal {
  return value.roundToScale(8, 'ceil');
}

/** 风险预算统一向下到 8 位，避免实际额度超出配置预算。 */
function round8Floor(value: Decimal): Decimal {
  return value.roundToScale(8, 'floor');
}

function reasonForBinding(constraint: SizingBindingConstraint): EntrySizingReasonCode {
  switch (constraint) {
    case 'single_trade_risk':
      return 'risk_trade_limit';
    case 'total_risk':
      return 'risk_total_limit';
    case 'sub_budget':
      return 'risk_budget_exhausted';
    case 'user_max_notional':
    case 'user_max_quantity':
      return 'risk_user_limit';
    case 'available_balance':
      return 'risk_insufficient_balance';
  }
  return 'risk_budget_exhausted';
}

/**
 * 计算一次入场计划的订单数量与预算占用。
 *
 * 纯函数：同一请求返回逐字节一致的结果。所有拒绝都返回
 * `{ ok: false, reason_code, detail }`，且**不带 `quantity` 字段**。
 */
export function planEntry(request: EntrySizingRequest): EntrySizingOutcome {
  if (request === null || typeof request !== 'object') {
    return reject('trade_invalid_argument', { invalid_field_count: 1 });
  }

  const { side, product, leverage } = request;
  if (side !== 'long' && side !== 'short') {
    return reject('trade_invalid_argument', { invalid_field_count: 1 });
  }
  if (product !== 'spot' && product !== 'perp') {
    return reject('trade_invalid_argument', { invalid_field_count: 1 });
  }
  const planPrice = parseDecimalOrNull(request.plan_price);
  const rawStopPrice = parseDecimalOrNull(request.stop_price);
  if (!isPositive(planPrice) || !isPositive(rawStopPrice)) {
    return reject('trade_invalid_argument', { invalid_field_count: 1 });
  }

  // 止损方向与距离先于**任何**取整、费用、预算、lot/min 计算。
  // 入参 `S` 按契约已是取整后的值，因此这里直接检查它；后面再用
  // roundStopPrice 做一次防御性吸附，并对吸附后的更不利止损复验距离。
  const initialDirectionOk =
    side === 'long'
      ? rawStopPrice.compare(planPrice) < 0
      : rawStopPrice.compare(planPrice) > 0;
  if (
    !withinStopDistance(planPrice, rawStopPrice) ||
    rawStopPrice
      .subtract(planPrice)
      .abs()
      .compare(planPrice.multiply(Decimal.parse('0.01'))) > 0
  ) {
    return reject('risk_stop_too_wide', { limit_count: 1 });
  }
  if (!initialDirectionOk) {
    return reject('risk_stop_direction_invalid', { direction_mismatch: 1 });
  }

  if (leverage !== 1 && leverage !== 2 && leverage !== 3) {
    return reject('risk_leverage_unsupported', { unsupported_leverage_count: 1 });
  }
  if (product === 'spot' && side === 'short') {
    return reject('short_not_supported', { unsupported_side_count: 1 });
  }
  if (product === 'spot' && leverage !== 1) {
    return reject('risk_leverage_unsupported', { unsupported_leverage_count: 1 });
  }

  if (!isPositive(parseDecimalOrNull(request.tick_size))) {
    return reject('instrument_incomplete', { missing_field_count: 1 });
  }

  const tickSize = parseDecimalOrNull(request.tick_size);
  const stopPrice = isPositive(tickSize)
    ? roundStopPrice(rawStopPrice, tickSize, side)
    : rawStopPrice;
  const directionOk =
    side === 'long'
      ? stopPrice.compare(planPrice) < 0
      : stopPrice.compare(planPrice) > 0;
  if (
    !withinStopDistance(planPrice, stopPrice) ||
    stopPrice
      .subtract(planPrice)
      .abs()
      .compare(planPrice.multiply(Decimal.parse('0.01'))) > 0
  ) {
    return reject('risk_stop_too_wide', { limit_count: 1 });
  }
  if (!directionOk) {
    return reject('risk_stop_direction_invalid', { direction_mismatch: 1 });
  }
  const stopDistance = stopDistanceRatio(planPrice, stopPrice);

  const lotSize = parseDecimalOrNull(request.lot_size);
  const minQty = parseDecimalOrNull(request.min_qty);
  const takerFeeRate = parseDecimalOrNull(request.taker_fee_rate);
  let missingInstrumentFields = 0;
  if (!isPositive(tickSize)) {
    missingInstrumentFields += 1;
  }
  if (!isPositive(lotSize)) {
    missingInstrumentFields += 1;
  }
  if (!isPositive(minQty)) {
    missingInstrumentFields += 1;
  }
  if (!isNonNegative(takerFeeRate)) {
    missingInstrumentFields += 1;
  }

  let contractValue: Decimal | null = null;
  let fundingRateUsed = Decimal.ZERO;
  let fundingSettlements = 0;
  let maxHoldingHours: number | null = null;

  if (product === 'perp') {
    contractValue = parseDecimalOrNull(request.contract_value);
    if (!isPositive(contractValue)) {
      missingInstrumentFields += 1;
    }

    const funding = request.funding;
    const lastRate =
      funding !== undefined && funding !== null && typeof funding === 'object'
        ? parseDecimalOrNull(funding.rate_latest_settled)
        : null;
    const estimatedRate =
      funding !== undefined && funding !== null && typeof funding === 'object'
        ? parseDecimalOrNull(funding.rate_estimated)
        : null;
    const intervalHours =
      funding !== undefined && funding !== null && typeof funding === 'object'
        ? funding.interval_hours
        : undefined;

    if (lastRate === null || estimatedRate === null) {
      missingInstrumentFields += 1;
    }
    if (
      typeof intervalHours !== 'number' ||
      !Number.isSafeInteger(intervalHours) ||
      intervalHours <= 0
    ) {
      missingInstrumentFields += 1;
    }

    if (
      typeof request.max_holding_hours !== 'number' ||
      !Number.isFinite(request.max_holding_hours) ||
      request.max_holding_hours > Number.MAX_SAFE_INTEGER ||
      request.max_holding_hours <= 0
    ) {
      missingInstrumentFields += 1;
    }

    if (missingInstrumentFields === 0) {
      maxHoldingHours = request.max_holding_hours as number;
      const minimumRate = Decimal.parse(MIN_FUNDING_RATE);
      fundingRateUsed = Decimal.max(
        minimumRate,
        Decimal.max((lastRate as Decimal).abs(), (estimatedRate as Decimal).abs()),
      );
      fundingSettlements = Math.floor(maxHoldingHours / (intervalHours as number)) + 1;
      if (!Number.isSafeInteger(fundingSettlements) || fundingSettlements <= 0) {
        missingInstrumentFields += 1;
      }
    }
  }

  if (missingInstrumentFields > 0) {
    return reject('instrument_incomplete', { missing_field_count: missingInstrumentFields });
  }

  const equity = parseDecimalOrNull(request.equity);
  const totalRiskRemainingInput = parseDecimalOrNull(request.total_risk_remaining);
  const subBudgetRemaining = parseDecimalOrNull(request.sub_budget_remaining);
  const availableBalance = parseDecimalOrNull(request.available_balance);
  if (
    !isNonNegative(equity) ||
    !isNonNegative(totalRiskRemainingInput) ||
    !isNonNegative(subBudgetRemaining) ||
    !isNonNegative(availableBalance)
  ) {
    return reject('trade_invalid_argument', { invalid_field_count: 1 });
  }

  const configuredRiskRate =
    request.single_trade_risk_rate === undefined
      ? Decimal.parse(DEFAULT_SINGLE_TRADE_RISK_RATE)
      : parseDecimalOrNull(request.single_trade_risk_rate);
  if (!isNonNegative(configuredRiskRate)) {
    return reject('trade_invalid_argument', { invalid_field_count: 1 });
  }
  if (configuredRiskRate.compare(Decimal.parse(MAX_SINGLE_TRADE_RISK_RATE)) > 0) {
    return reject('risk_trade_limit', { limit_count: 1 });
  }

  let userMaxNotional: Decimal | null = null;
  let userMaxQuantity: Decimal | null = null;
  if (request.user_limits !== undefined) {
    if (request.user_limits === null || typeof request.user_limits !== 'object') {
      return reject('trade_invalid_argument', { invalid_field_count: 1 });
    }
    if (request.user_limits.max_notional !== undefined) {
      userMaxNotional = parseDecimalOrNull(request.user_limits.max_notional);
      if (!isNonNegative(userMaxNotional)) {
        return reject('trade_invalid_argument', { invalid_field_count: 1 });
      }
    }
    if (request.user_limits.max_quantity !== undefined) {
      userMaxQuantity = parseDecimalOrNull(request.user_limits.max_quantity);
      if (!isNonNegative(userMaxQuantity)) {
        return reject('trade_invalid_argument', { invalid_field_count: 1 });
      }
    }
  }

  const basePerOrderUnit =
    product === 'perp' ? (contractValue as Decimal) : Decimal.ONE;

  const priceDistance = round8(planPrice.subtract(stopPrice).abs());
  const entryFeePerBase = round8(planPrice.multiply(takerFeeRate as Decimal));
  const exitFeePerBase = round8(stopPrice.multiply(takerFeeRate as Decimal));
  const stopSlippagePerBase = round8(
    stopPrice.multiply(Decimal.parse(STOP_SLIPPAGE_RATE)),
  );
  const fundingBufferPerBase =
    product === 'perp'
      ? round8(
          planPrice
            .multiply(fundingRateUsed)
            .multiply(Decimal.fromInteger(BigInt(fundingSettlements))),
        )
      : Decimal.ZERO;

  const perUnitLoss = round8(
    priceDistance
      .add(entryFeePerBase)
      .add(exitFeePerBase)
      .add(stopSlippagePerBase)
      .add(fundingBufferPerBase)
      .multiply(basePerOrderUnit),
  );
  if (!perUnitLoss.isPositive()) {
    // 价格为正且滑点缓冲 > 0 时不应发生；保留稳定拒绝而不是除零。
    return reject('instrument_incomplete', { missing_field_count: 1 });
  }

  const notionalPerUnit = round8(planPrice.multiply(basePerOrderUnit));
  const entryFeePerUnit = round8(entryFeePerBase.multiply(basePerOrderUnit));
  const exitFeePerUnit = round8(exitFeePerBase.multiply(basePerOrderUnit));
  const marginPerUnit =
    product === 'perp'
      ? round8(notionalPerUnit.divide(Decimal.fromInteger(BigInt(leverage)), 'ceil'))
      : null;
  const feePerUnit = round8(
    entryFeePerUnit.add(exitFeePerUnit).add(fundingBufferPerBase.multiply(basePerOrderUnit)),
  );

  // perp 用 1x 保证金上界确定风险数量，实际杠杆只改变输出保证金；因此
  // 2x/3x 不会因为保证金降低而扩大本单风险。最终 margin_required 仍按入参杠杆计算。
  // 现货：子预算按全额名义额记；可用余额额外预留双边费用。
  // 永续：子预算与可用余额按保守 1x 保证金 + 双边交易费 + funding 预留。
  const budgetMarginPerUnit = product === 'perp' ? notionalPerUnit : null;
  const subBudgetOccupancyPerUnit =
    product === 'spot'
      ? notionalPerUnit
      : round8((budgetMarginPerUnit as Decimal).add(feePerUnit));
  const availableBalanceRequirementPerUnit =
    product === 'spot'
      ? round8(notionalPerUnit.add(feePerUnit))
      : round8((budgetMarginPerUnit as Decimal).add(feePerUnit));

  const singleTradeRiskLimit = round8Floor(equity.multiply(configuredRiskRate));
  const totalRiskLimit = round8Floor(equity.multiply(Decimal.parse(TOTAL_RISK_LIMIT_RATE)));
  const totalRiskRemainingEffective = Decimal.min(totalRiskRemainingInput, totalRiskLimit);

  const maxBySingleTradeRisk = singleTradeRiskLimit.divide(perUnitLoss, 'floor');
  const maxByTotalRisk = totalRiskRemainingEffective.divide(perUnitLoss, 'floor');
  const maxBySubBudget = subBudgetRemaining.divide(subBudgetOccupancyPerUnit, 'floor');
  const maxByUserMaxNotional =
    userMaxNotional === null ? null : userMaxNotional.divide(notionalPerUnit, 'floor');
  const maxByUserMaxQuantity = userMaxQuantity;
  const maxByAvailableBalance = availableBalance.divide(
    availableBalanceRequirementPerUnit,
    'floor',
  );

  const candidates: ReadonlyArray<{
    readonly constraint: SizingBindingConstraint;
    readonly value: Decimal;
  }> = [
    { constraint: 'single_trade_risk', value: maxBySingleTradeRisk },
    { constraint: 'total_risk', value: maxByTotalRisk },
    { constraint: 'sub_budget', value: maxBySubBudget },
    ...(maxByUserMaxNotional === null
      ? []
      : [{ constraint: 'user_max_notional' as const, value: maxByUserMaxNotional }]),
    ...(maxByUserMaxQuantity === null
      ? []
      : [{ constraint: 'user_max_quantity' as const, value: maxByUserMaxQuantity }]),
    { constraint: 'available_balance', value: maxByAvailableBalance },
  ];

  let bindingConstraint = candidates[0] as {
    readonly constraint: SizingBindingConstraint;
    readonly value: Decimal;
  };
  for (const candidate of candidates) {
    if (candidate.value.compare(bindingConstraint.value) < 0) {
      bindingConstraint = candidate;
    }
  }

  const rawQuantity = bindingConstraint.value;
  if (!rawQuantity.isPositive()) {
    return reject(reasonForBinding(bindingConstraint.constraint), {
      binding_constraint_count: 1,
    });
  }

  let quantity: Decimal;
  try {
    quantity = floorToLot(rawQuantity, lotSize as Decimal);
  } catch (error) {
    if (isTradeError(error) && error.code === 'trade_below_min_qty') {
      return reject('risk_below_min_qty', { lot_units: 0 });
    }
    throw error;
  }
  if (quantity.compare(minQty as Decimal) < 0) {
    return reject('risk_below_min_qty', { below_min_qty: 1 });
  }

  const baseQuantity =
    product === 'perp'
      ? round8(quantity.multiply(contractValue as Decimal))
      : quantity;
  const contracts = product === 'perp' ? quantity : null;

  const priceLoss = round8(baseQuantity.multiply(priceDistance));
  const entryFee = round8(baseQuantity.multiply(entryFeePerBase));
  const exitFee = round8(baseQuantity.multiply(exitFeePerBase));
  const stopSlippage = round8(baseQuantity.multiply(stopSlippagePerBase));
  const fundingBuffer = round8(baseQuantity.multiply(fundingBufferPerBase));
  const plannedRisk = round8(quantity.multiply(perUnitLoss));
  const notional = round8(baseQuantity.multiply(planPrice));
  const marginRequired =
    product === 'perp'
      ? round8(notional.divide(Decimal.fromInteger(BigInt(leverage)), 'ceil'))
      : null;

  return {
    ok: true,
    side,
    product,
    quantity: quantity.toString(),
    quantity_unit: product === 'perp' ? 'contract' : 'base',
    base_quantity: baseQuantity.toString(),
    contracts: contracts === null ? null : contracts.toString(),
    stop_price: stopPrice.toString(),
    stop_distance_ratio: stopDistance.toString(),
    price_distance: priceDistance.toString(),
    price_loss: priceLoss.toString(),
    entry_fee: entryFee.toString(),
    exit_fee: exitFee.toString(),
    stop_slippage: stopSlippage.toString(),
    funding_buffer: fundingBuffer.toString(),
    per_unit_loss: perUnitLoss.toString(),
    planned_risk: plannedRisk.toString(),
    notional: notional.toString(),
    margin_required: marginRequired === null ? null : marginRequired.toString(),
    leverage,
    taker_fee_rate: (takerFeeRate as Decimal).toString(),
    funding_rate_used: fundingRateUsed.toString(),
    funding_settlements: fundingSettlements,
    max_holding_hours: maxHoldingHours,
    budget_breakdown: {
      single_trade_risk_rate: configuredRiskRate.toString(),
      single_trade_risk_limit: singleTradeRiskLimit.toString(),
      total_risk_limit: totalRiskLimit.toString(),
      total_risk_remaining: totalRiskRemainingInput.toString(),
      total_risk_remaining_effective: totalRiskRemainingEffective.toString(),
      sub_budget_remaining: subBudgetRemaining.toString(),
      user_max_notional: userMaxNotional === null ? null : userMaxNotional.toString(),
      user_max_quantity: userMaxQuantity === null ? null : userMaxQuantity.toString(),
      available_balance: availableBalance.toString(),
      max_quantity_by_single_trade_risk: maxBySingleTradeRisk.toString(),
      max_quantity_by_total_risk: maxByTotalRisk.toString(),
      max_quantity_by_sub_budget: maxBySubBudget.toString(),
      max_quantity_by_user_max_notional:
        maxByUserMaxNotional === null ? null : maxByUserMaxNotional.toString(),
      max_quantity_by_user_max_quantity:
        maxByUserMaxQuantity === null ? null : maxByUserMaxQuantity.toString(),
      max_quantity_by_available_balance: maxByAvailableBalance.toString(),
      notional_per_unit: notionalPerUnit.toString(),
      margin_per_unit: marginPerUnit === null ? null : marginPerUnit.toString(),
      budget_margin_per_unit:
        budgetMarginPerUnit === null ? null : budgetMarginPerUnit.toString(),
      sub_budget_occupancy_per_unit: subBudgetOccupancyPerUnit.toString(),
      available_balance_requirement_per_unit:
        availableBalanceRequirementPerUnit.toString(),
      binding_constraint: bindingConstraint.constraint,
    },
  };
}
