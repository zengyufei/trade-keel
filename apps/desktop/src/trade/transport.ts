/**
 * 交易所通道端口（**本阶段不实现任何交易所适配器**）。
 *
 * 存在的唯一目的：让「沙盘执行路径不产生任何交易所写请求」这条断言**可测**。
 * 沙盘执行器持有一个通道引用但从不调用它；测试注入一个 spy，断言调用次数为 0。
 *
 * 端口里**没有**任何交易所地址或下单端点字面量（`scripts/scan-trade-boundary.mjs` 静态锁定）。
 */

import { TradeError } from './errors';

export interface ExchangeOrderRequest {
  readonly instrument: string;
  readonly side: 'buy' | 'sell';
  readonly quantity: string;
  /** 限价；市价单为 null。 */
  readonly price: string | null;
}

export interface ExchangeOrderAck {
  readonly accepted: boolean;
  readonly exchange_order_id: string | null;
  readonly reason_code: string | null;
}

export interface ExchangeCancelRequest {
  readonly exchange_order_id: string;
}

export interface ExchangeTransport {
  readonly name: string;
  /** 是否允许写（沙盘恒为 false）。 */
  readonly writable: boolean;
  submitOrder(request: ExchangeOrderRequest): Promise<ExchangeOrderAck>;
  cancelOrder(request: ExchangeCancelRequest): Promise<ExchangeOrderAck>;
}

/**
 * 禁用的交易所通道：任何写请求直接拒绝。
 *
 * 这是本阶段的**默认**通道：`demo` / `live` 在契约 §3 下只允许用禁用连接状态
 * 与合成数据验证隔离，不允许真的连出去下单。
 */
export class DisabledExchangeTransport implements ExchangeTransport {
  readonly name = 'disabled';
  readonly writable = false;

  async submitOrder(): Promise<ExchangeOrderAck> {
    throw new TradeError('trade_transport_disabled', '交易所通道未启用，拒绝写请求', {});
  }

  async cancelOrder(): Promise<ExchangeOrderAck> {
    throw new TradeError('trade_transport_disabled', '交易所通道未启用，拒绝写请求', {});
  }
}
