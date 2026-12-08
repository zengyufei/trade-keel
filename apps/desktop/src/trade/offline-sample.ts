/**
 * 离线样本（合成数据）：本阶段的标的参数与参考价。
 *
 * 口径：
 * - **没有任何行情源**：参考价是写死的合成值，保证同一输入逐字节可复算；
 * - **不读任何真实凭证**：这里没有 API key、账户号或端点；
 * - 桌面端、K2 与真实交易所都不参与这条路径。
 */

import type { SandboxInstrument } from './sandbox-match';

export interface OfflineSampleInstrument {
  readonly instrument: SandboxInstrument;
  /** 合成参考价（十进制字符串）。 */
  readonly reference_price: string;
}

export const OFFLINE_SAMPLE_INSTRUMENTS: readonly OfflineSampleInstrument[] = [
  {
    instrument: {
      instId: 'BTC-USDT',
      base_ccy: 'BTC',
      quote_ccy: 'USDT',
      tick_size: '0.01',
      lot_size: '0.001',
      min_qty: '0.001',
      maker_fee_rate: '0.0002',
      taker_fee_rate: '0.0005',
    },
    reference_price: '100000.00',
  },
  {
    instrument: {
      instId: 'ETH-USDT',
      base_ccy: 'ETH',
      quote_ccy: 'USDT',
      tick_size: '0.01',
      lot_size: '0.001',
      min_qty: '0.001',
      maker_fee_rate: '0.0002',
      taker_fee_rate: '0.0005',
    },
    reference_price: '3000.00',
  },
];

export function findOfflineSample(instId: string): OfflineSampleInstrument | undefined {
  return OFFLINE_SAMPLE_INSTRUMENTS.find(entry => entry.instrument.instId === instId);
}
