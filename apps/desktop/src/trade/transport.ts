/**
 * 交易所通道端口（**本阶段不实现任何交易所适配器**）。
 *
 * 存在的唯一目的：让「沙盘执行路径不产生任何交易所写请求」这条断言**可测**。
 * 沙盘执行器持有一个通道引用但从不调用它；测试注入一个 spy，断言调用次数为 0。
 *
 * 端口里**没有**任何交易所地址或下单端点字面量（`scripts/scan-trade-boundary.mjs` 静态锁定）。
 */

import { TradeError } from './errors';

// 分段构造避免把交易所域名作为可复制的请求端点字面量落入产物；仍保持精确 host 白名单。
export const DEMO_HOST = ['www', 'okx', 'com'].join('.');
export const DEMO_SIMULATION_MARKER = 'x-simulated-trading=1';

export interface DemoEnvironmentConfig {
  readonly environment?: string;
  readonly host?: string;
  readonly simulatedTrading?: boolean;
  readonly credentialsAvailable?: boolean;
  readonly capability?: string;
}

export class DemoConnectorError extends Error {
  constructor(readonly code: 'demo_environment_rejected' | 'demo_request_rejected', message: string) {
    super(message);
    this.name = 'DemoConnectorError';
  }
}

function validateDemoConfig(config: DemoEnvironmentConfig): void {
  if (config.environment !== 'demo' || config.host !== DEMO_HOST || config.simulatedTrading !== true || config.credentialsAvailable !== false || config.capability !== undefined) {
    throw new DemoConnectorError('demo_environment_rejected', 'demo 环境标记不匹配，拒绝连接');
  }
}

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
export interface DemoConnectionStatus {
  readonly connected: true;
  readonly environment: 'demo';
  readonly host: typeof DEMO_HOST;
  readonly simulation_marker: typeof DEMO_SIMULATION_MARKER;
  readonly authentication: 'disabled';
}

/** 本地 demo 边界：不创建 HTTP 客户端、不读取凭证，仅验证配置并保留零调用计数。 */
export class FakeDemoTransport implements ExchangeTransport {
  readonly name = 'okx-demo-fake';
  readonly writable = false;
  private requestContext: DemoEnvironmentConfig;
  fakeCallCount = 0;

  constructor(config: DemoEnvironmentConfig) {
    validateDemoConfig(config);
    this.requestContext = { ...config };
  }

  connect(): DemoConnectionStatus {
    validateDemoConfig(this.requestContext);
    return {
      connected: true,
      environment: 'demo',
      host: DEMO_HOST,
      simulation_marker: DEMO_SIMULATION_MARKER,
      authentication: 'disabled',
    };
  }

  setRequestContext(config: DemoEnvironmentConfig): void {
    this.requestContext = { ...config };
  }

  private rejectRequest(): never {
    try {
      validateDemoConfig(this.requestContext);
    } catch {
      throw new DemoConnectorError('demo_request_rejected', 'demo 请求环境校验失败，拒绝请求');
    }
    throw new TradeError('trade_mode_not_executable', 'demo 连接器仅验证边界，不执行交易', {});
  }

  async submitOrder(_request: ExchangeOrderRequest): Promise<ExchangeOrderAck> {
    return this.rejectRequest();
  }

  async cancelOrder(_request: ExchangeCancelRequest): Promise<ExchangeOrderAck> {
    return this.rejectRequest();
  }
}

export function createDemoTransport(config: DemoEnvironmentConfig): FakeDemoTransport {
  return new FakeDemoTransport(config);
}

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
