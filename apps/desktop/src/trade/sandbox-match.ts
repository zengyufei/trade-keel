/**
 * 本地模拟撮合（契约 §3「实盘行情沙盘 → 本地模拟撮合」）。
 *
 * 设计约束：
 * 1. **纯函数**：不读时钟、不用随机数、不碰网络。同一输入重复运行**逐字节一致**；
 *    参考价、成交时间都由调用方显式传入。
 * 2. **可逐项复算**：每笔成交都带数量、价格、名义额、费率、费用，规则写在下面。
 * 3. **只用定点十进制**：价格 / 数量 / 费用一律十进制字符串（契约 §2）。
 *
 * 撮合口径（沙盘自洽规则，**不是**交易所撮合引擎）：
 *
 * - 参考价 `ref` 由调用方给出（合成数据；本阶段不接任何行情源）。
 * - 滑点：`slippage_rate` 对**每个成交片**生效，买入向上、卖出向下，
 *   即成交价 = `ref × (1 + 切片偏移) × (1 ± 滑点)`，再按 tick 吸附：
 *   买入**向上**取 tick、卖出**向下**取 tick（对成交方始终不占便宜）。
 * - 限价单：限价先吸附到 tick（买入向下、卖出向上，绝不越过委托价），
 *   可成交判定用**含滑点的最差市价**：
 *   买入要求 `限价 >= 最差买价`，卖出要求 `限价 <= 最差卖价`；不满足则该片不成交。
 *   成交价取 `min(限价, 最差买价)`（买）/ `max(限价, 最差卖价)`（卖）。
 * - 数量：订单数量先向下取交易单位；成交计划各片也向下取交易单位，
 *   各片之和不得超过订单数量（超出 → `trade_fill_plan_mismatch`）。
 * - 费用：`名义额 × 费率`，四舍五入到 8 位。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';
import { ceilToGrid, floorToGrid, floorToLot } from './rounding';

export type SandboxSide = 'buy' | 'sell';
export type SandboxOrderType = 'limit' | 'market';
export type SandboxLiquidity = 'maker' | 'taker';

/** 订单状态（契约 §7 的 order 状态集合）。 */
export type SandboxOrderState = 'new' | 'open' | 'partially_filled' | 'filled' | 'canceled' | 'rejected';

export interface SandboxInstrument {
  readonly instId: string;
  readonly base_ccy: string;
  readonly quote_ccy: string;
  /** 最小价格变动（tick）。 */
  readonly tick_size: string;
  /** 交易单位（lot）。 */
  readonly lot_size: string;
  /** 最小下单数量。 */
  readonly min_qty: string;
  /** 挂单方费率。 */
  readonly maker_fee_rate: string;
  /** 吃单方费率。 */
  readonly taker_fee_rate: string;
}

export interface SandboxFillSlice {
  /** 该片数量（向下取交易单位）。 */
  readonly quantity: string;
  /** 相对参考价的偏移率（正数 = 更贵）；缺省 0。 */
  readonly price_offset_rate?: string;
  /** 费率覆盖；缺省按流动性取标的费率。 */
  readonly fee_rate?: string;
  /** 流动性标签；缺省按请求缺省值（缺省 `taker`）。 */
  readonly liquidity?: SandboxLiquidity;
}

export interface SandboxMatchRequest {
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: SandboxSide;
  readonly order_type: SandboxOrderType;
  /** 限价单必填；市价单不得带。 */
  readonly limit_price?: string;
  /** 委托数量。 */
  readonly quantity: string;
  /** 参考价（合成数据）。 */
  readonly reference_price: string;
  /** 滑点率（缺省 0）。 */
  readonly slippage_rate?: string;
  /** 成交时间（RFC3339 UTC 的 `Z` 形式，不接受闰秒；显式传入以保证可重复）。 */
  readonly matched_at: string;
  /** 非空的部分成交计划；仅缺省时按单片尝试全额撮合。 */
  readonly fill_plan?: readonly SandboxFillSlice[];
  /** 缺省流动性。 */
  readonly liquidity?: SandboxLiquidity;
  /**
   * 只减仓语义（REQ-T2-17）：委托只能减少既有仓位，不得反手。
   * 由 `SandboxExecutor` 在执行前按当前持仓校验；撮合层只记录该标记。
   */
  readonly reduce_only?: boolean;
  /**
   * 全平收尾语义：允许低于最小量的 close-only 委托（只允许与 `reduce_only` 同用）。
   * 数量仍向下取交易单位；低于交易单位的部分仍不可下单。
   */
  readonly close_position?: boolean;
}

export interface SandboxFill {
  /** 后缀为计划片下标的一基序号，不是成交序号；跳号表示对应计划片未成交。 */
  readonly fill_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: SandboxSide;
  readonly quantity: string;
  readonly price: string;
  readonly notional: string;
  readonly fee_rate: string;
  readonly fee_amount: string;
  readonly fee_currency: string;
  readonly liquidity: SandboxLiquidity;
  readonly filled_at: string;
  /** 计划片的零基下标；跳过未成交片后仍保留原下标，缺省计划的单片下标为 0。 */
  readonly slice_index: number;
}

export interface SandboxMatchResult {
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: SandboxSide;
  readonly order_type: SandboxOrderType;
  readonly order_state: SandboxOrderState;
  /** 委托数量（向下取交易单位后）。 */
  readonly requested_quantity: string;
  readonly filled_quantity: string;
  readonly remaining_quantity: string;
  /** 生效限价（限价单才有）。 */
  readonly limit_price: string | null;
  /** 按片复算口径：各片已舍入至 8 位的名义额之和 ÷ 实际成交量，再舍入至 8 位；无成交时为 null。 */
  readonly average_price: string | null;
  readonly total_fee: string;
  readonly fee_currency: string;
  readonly fills: readonly SandboxFill[];
  readonly reason_code: string | null;
  readonly matched_at: string;
  readonly reduce_only: boolean;
  readonly close_position: boolean;
}

interface ResolvedInstrument {
  readonly tick: Decimal;
  readonly lot: Decimal;
  readonly minQty: Decimal;
  readonly makerFee: Decimal;
  readonly takerFee: Decimal;
}

function resolveInstrument(instrument: SandboxInstrument): ResolvedInstrument {
  const required = [
    ['tick_size', instrument.tick_size],
    ['lot_size', instrument.lot_size],
    ['min_qty', instrument.min_qty],
  ] as const;
  for (const [name, raw] of required) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      // 契约 §2：交易单位 / 最小量 / 合约面值不可核实时不发单。
      throw new TradeError('trade_instrument_incomplete', '标的参数不完整，拒绝撮合', { field: name });
    }
  }
  const tick = Decimal.parse(instrument.tick_size);
  const lot = Decimal.parse(instrument.lot_size);
  const minQty = Decimal.parse(instrument.min_qty);
  if (!tick.isPositive() || !lot.isPositive() || !minQty.isPositive()) {
    throw new TradeError('trade_instrument_incomplete', '标的参数必须为正数', {});
  }
  const makerFee = Decimal.parse(instrument.maker_fee_rate);
  const takerFee = Decimal.parse(instrument.taker_fee_rate);
  if (makerFee.isNegative() || takerFee.isNegative()) {
    throw new TradeError('trade_instrument_incomplete', '费率不得为负', {});
  }
  return { tick, lot, minQty, makerFee, takerFee };
}

function assertNonEmpty(field: string, value: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TradeError('trade_invalid_argument', `字段 ${field} 不能为空`, { field });
  }
}

function assertMatchedAt(value: string): void {
  const wholeSecond = typeof value === 'string'
    ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/.exec(value)?.[1]
    : undefined;
  if (wholeSecond !== undefined) {
    const iso = `${wholeSecond}.000Z`;
    const date = new Date(iso);
    if (Number.isFinite(date.getTime()) && date.toISOString() === iso) {
      return;
    }
  }
  throw new TradeError('trade_invalid_argument', 'matched_at 必须是有效的 RFC3339 UTC 时间（以 Z 结尾）', {
    field: 'matched_at',
  });
}

function effectiveLimitPrice(
  limitPrice: string,
  side: SandboxSide,
  tick: Decimal,
): Decimal {
  const parsed = Decimal.parse(limitPrice);
  if (!parsed.isPositive()) {
    throw new TradeError('trade_invalid_argument', '限价必须为正数', { field: 'limit_price' });
  }
  // 买入向下、卖出向上：吸附后的限价绝不比委托价更不利。
  return side === 'buy' ? floorToGrid(parsed, tick) : ceilToGrid(parsed, tick);
}

/**
 * 撮合入口：纯函数，同一输入必定同一输出。
 */
export function matchSandboxOrder(
  request: SandboxMatchRequest,
  instrument: SandboxInstrument,
): SandboxMatchResult {
  assertNonEmpty('client_order_id', request.client_order_id);
  assertNonEmpty('instId', request.instId);
  assertMatchedAt(request.matched_at);
  if (request.side !== 'buy' && request.side !== 'sell') {
    throw new TradeError('trade_invalid_argument', 'side 必须是 buy 或 sell', { field: 'side' });
  }
  if (request.order_type !== 'limit' && request.order_type !== 'market') {
    throw new TradeError('trade_invalid_argument', 'order_type 必须是 limit 或 market', {
      field: 'order_type',
    });
  }
  if (request.instId !== instrument.instId) {
    throw new TradeError('trade_invalid_argument', '委托品种与标的不一致', { field: 'instId' });
  }
  if (request.close_position === true && request.reduce_only !== true) {
    throw new TradeError('trade_invalid_argument', '全平收尾必须是 reduce-only 委托', {
      field: 'close_position',
    });
  }
  const closeOnly = request.reduce_only === true && request.close_position === true;

  const resolved = resolveInstrument(instrument);
  const reference = Decimal.parse(request.reference_price);
  if (!reference.isPositive()) {
    throw new TradeError('trade_invalid_argument', '参考价必须为正数', { field: 'reference_price' });
  }

  const slippage = Decimal.parse(request.slippage_rate ?? '0');
  if (slippage.isNegative() || slippage.compare(Decimal.parse('1')) >= 0) {
    throw new TradeError('trade_invalid_argument', '滑点率必须落在 [0, 1)', { field: 'slippage_rate' });
  }

  const requestedQuantity = Decimal.parse(request.quantity);
  if (!requestedQuantity.isPositive()) {
    throw new TradeError('trade_invalid_argument', '委托数量必须为正数', { field: 'quantity' });
  }
  const orderQuantity = floorToLot(requestedQuantity, resolved.lot);
  if (!closeOnly && orderQuantity.compare(resolved.minQty) < 0) {
    throw new TradeError('trade_below_min_qty', '委托数量低于最小交易量', {
      min_qty: resolved.minQty.toString(),
    });
  }

  let limit: Decimal | null = null;
  if (request.order_type === 'limit') {
    if (request.limit_price === undefined) {
      throw new TradeError('trade_invalid_argument', '限价单必须提供 limit_price', {
        field: 'limit_price',
      });
    }
    limit = effectiveLimitPrice(request.limit_price, request.side, resolved.tick);
  } else if (request.limit_price !== undefined) {
    throw new TradeError('trade_invalid_argument', '市价单不得携带 limit_price', {
      field: 'limit_price',
    });
  }

  const slices = request.fill_plan;
  if (slices !== undefined && (!Array.isArray(slices) || slices.length === 0)) {
    throw new TradeError('trade_invalid_argument', 'fill_plan 必须是非空数组', { field: 'fill_plan' });
  }
  const plannedSlices = slices !== undefined
    ? slices.map((slice) => {
        const sliceQuantity = floorToLot(Decimal.parse(slice.quantity), resolved.lot);
        if (!closeOnly && sliceQuantity.compare(resolved.minQty) < 0) {
          throw new TradeError('trade_below_min_qty', '成交计划分片低于最小交易量', {
            min_qty: resolved.minQty.toString(),
          });
        }
        return { slice, quantity: sliceQuantity };
      })
    : [{ slice: undefined, quantity: orderQuantity }];

  const plannedTotal = plannedSlices.reduce(
    (sum, entry) => sum.add(entry.quantity),
    Decimal.ZERO,
  );
  if (plannedTotal.compare(orderQuantity) > 0) {
    throw new TradeError('trade_fill_plan_mismatch', '成交计划数量超过委托数量', {
      planned: plannedTotal.toString(),
      requested: orderQuantity.toString(),
    });
  }

  const fills: SandboxFill[] = [];
  let filledQuantity = Decimal.ZERO;
  let filledNotional = Decimal.ZERO;
  let totalFee = Decimal.ZERO;

  plannedSlices.forEach((entry, index) => {
    const offset = Decimal.parse(entry.slice?.price_offset_rate ?? '0');
    const base = reference.multiply(Decimal.ONE.add(offset)).roundToScale(8, 'half_up');
    const slippageFactor =
      request.side === 'buy' ? Decimal.ONE.add(slippage) : Decimal.ONE.subtract(slippage);
    const raw = base.multiply(slippageFactor).roundToScale(8, 'half_up');
    const marketPrice =
      request.side === 'buy' ? ceilToGrid(raw, resolved.tick) : floorToGrid(raw, resolved.tick);
    if (!marketPrice.isPositive()) {
      throw new TradeError('trade_invalid_argument', '滑点后价格非正', { field: 'slippage_rate' });
    }

    let price = marketPrice;
    if (limit !== null) {
      const marketable =
        request.side === 'buy' ? limit.compare(marketPrice) >= 0 : limit.compare(marketPrice) <= 0;
      if (!marketable) {
        // 限价不足以覆盖含滑点的最差市价：该片不成交。
        return;
      }
      price = request.side === 'buy' ? Decimal.min(limit, marketPrice) : Decimal.max(limit, marketPrice);
    }

    const liquidity = entry.slice?.liquidity ?? request.liquidity ?? 'taker';
    const feeRate =
      entry.slice?.fee_rate !== undefined
        ? Decimal.parse(entry.slice.fee_rate)
        : liquidity === 'maker'
          ? resolved.makerFee
          : resolved.takerFee;
    const notional = entry.quantity.multiply(price).roundToScale(8, 'half_up');
    const fee = notional.multiply(feeRate).roundToScale(8, 'half_up');

    fills.push({
      fill_id: `${request.client_order_id}-f${String(index + 1).padStart(3, '0')}`,
      client_order_id: request.client_order_id,
      instId: request.instId,
      side: request.side,
      quantity: entry.quantity.toString(),
      price: price.toString(),
      notional: notional.toString(),
      fee_rate: feeRate.toString(),
      fee_amount: fee.toString(),
      fee_currency: instrument.quote_ccy,
      liquidity,
      filled_at: request.matched_at,
      slice_index: index,
    });

    filledQuantity = filledQuantity.add(entry.quantity);
    filledNotional = filledNotional.add(notional);
    totalFee = totalFee.add(fee);
  });

  const remaining = orderQuantity.subtract(filledQuantity);
  const orderState: SandboxOrderState =
    filledQuantity.compare(orderQuantity) === 0
      ? 'filled'
      : filledQuantity.isPositive()
        ? 'partially_filled'
        : 'open';
  const averagePrice = filledQuantity.isPositive()
    ? filledNotional.divide(filledQuantity, 'half_up').toString()
    : null;

  return {
    client_order_id: request.client_order_id,
    instId: request.instId,
    side: request.side,
    order_type: request.order_type,
    order_state: orderState,
    requested_quantity: orderQuantity.toString(),
    filled_quantity: filledQuantity.toString(),
    remaining_quantity: remaining.toString(),
    limit_price: limit === null ? null : limit.toString(),
    average_price: averagePrice,
    total_fee: totalFee.toString(),
    fee_currency: instrument.quote_ccy,
    fills,
    reason_code: null,
    matched_at: request.matched_at,
    reduce_only: request.reduce_only === true,
    close_position: request.close_position === true,
  };
}
