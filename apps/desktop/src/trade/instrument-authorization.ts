import { TradeError } from './errors';
import type { TradeScope } from './modes';
import type { TradeRepository } from './repository';

export type InstrumentProduct = 'spot' | 'perp';

export interface AuthorizedInstrument {
  readonly base_ccy: string;
  readonly product: InstrumentProduct;
}

const FIXED_COMBINATIONS: readonly AuthorizedInstrument[] = [
  { base_ccy: 'BTC', product: 'spot' }, { base_ccy: 'BTC', product: 'perp' },
  { base_ccy: 'ETH', product: 'spot' }, { base_ccy: 'ETH', product: 'perp' },
];

export function parseInstrument(instId: string): AuthorizedInstrument | null {
  const spot = /^([A-Z0-9]+)-[A-Z0-9]+$/.exec(instId);
  if (spot?.[1]) return { base_ccy: spot[1], product: 'spot' };
  const perp = /^([A-Z0-9]+)-[A-Z0-9]+-SWAP$/.exec(instId);
  if (perp?.[1]) return { base_ccy: perp[1], product: 'perp' };
  return null;
}

export class InstrumentAuthorization {
  constructor(private readonly repository: TradeRepository, private readonly scope: TradeScope) {}

  assertRiskIncrease(instId: string, side: 'buy' | 'sell', reduceOnly = false): void {
    if (reduceOnly) return;
    const instrument = parseInstrument(instId);
    if (!instrument || (instrument.product === 'spot' && side === 'sell') ||
        !this.repository.hasInstrumentAuthorization(this.scope, instrument.base_ccy, instrument.product)) {
      throw new TradeError(instrument?.product === 'spot' && side === 'sell' ? 'short_not_supported' : 'product_unauthorized', '目标产品未获准新增风险', {
        base_ccy: instrument?.base_ccy ?? 'unknown', product: instrument?.product ?? 'unknown',
      });
    }
  }

  change(instrument: AuthorizedInstrument, authorized: boolean, actor: string, requestId: string, occurredAt: string): void {
    if (!/^[A-Z0-9]+$/.test(instrument.base_ccy)) throw new TradeError('trade_invalid_argument', '基础币格式无效');
    const fixed = FIXED_COMBINATIONS.some(item => item.base_ccy === instrument.base_ccy && item.product === instrument.product);
    const before = this.repository.hasInstrumentAuthorization(this.scope, instrument.base_ccy, instrument.product);
    const decision = this.repository.writeTransaction(() => {
      if (!authorized && fixed) {
        this.audit(instrument, false, true, actor, requestId, occurredAt, 'whitelist_denied');
        return false;
      }
      this.repository.setInstrumentAuthorization(this.scope, instrument.base_ccy, instrument.product, authorized, occurredAt);
      this.audit(instrument, before, authorized, actor, requestId, occurredAt, null);
      return true;
    });
    if (!decision) throw new TradeError('whitelist_denied', '固定授权不可移除');
  }

  private audit(instrument: AuthorizedInstrument, before: boolean, after: boolean, actor: string, requestId: string, occurredAt: string, reason: string | null): void {
    this.repository.appendAuditEvent(this.scope, {
      event_id: `evt_auth_${requestId}`, occurred_at: occurredAt, actor,
      action: 'config.change', entity_type: 'instrument_authorization',
      entity_id: `${instrument.base_ccy}:${instrument.product}`, request_id: requestId,
      before_state: JSON.stringify({ authorized: before }), after_state: JSON.stringify({ authorized: after }),
      reason_code: reason, payload: JSON.stringify({ base_ccy: instrument.base_ccy, product: instrument.product }),
    });
  }
}
