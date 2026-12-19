import { TradeError } from './errors';
import type { TradeScope } from './modes';
import type { TradeRepository } from './repository';

export type InstrumentProduct = 'spot' | 'perp';

export interface AuthorizedInstrument {
  readonly base_ccy: string;
  readonly product: InstrumentProduct;
}

export const FIXED_COMBINATIONS: readonly AuthorizedInstrument[] = [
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

  checkRiskIncrease(instId: string, side: 'buy' | 'sell', reduceOnly = false): AuthorizationRejection | null {
    if (reduceOnly) return null;
    const instrument = parseInstrument(instId);
    if (instrument?.product === 'spot' && side === 'sell') {
      return { reason_code: 'short_not_supported', detail: '现货不支持做空', ...instrument };
    }
    if (instrument && this.repository.hasInstrumentAuthorization(this.scope, instrument.base_ccy, instrument.product)) return null;
    const fixed = instrument && FIXED_COMBINATIONS.some(item => item.base_ccy === instrument.base_ccy && item.product === instrument.product);
    return { reason_code: 'product_unauthorized', detail: fixed ? '固定授权缺行，账户授权待核对' : '目标产品未获准新增风险',
      base_ccy: instrument?.base_ccy ?? 'unknown', product: instrument?.product ?? 'unknown' };
  }

  assertRiskIncrease(instId: string, side: 'buy' | 'sell', reduceOnly = false): void {
    const rejection = this.checkRiskIncrease(instId, side, reduceOnly);
    if (rejection) throw new TradeError(rejection.reason_code, rejection.detail, {
      base_ccy: rejection.base_ccy, product: rejection.product,
    });
  }

  recordRejection(rejection: AuthorizationRejection, actor: string, requestId: string, intentId: string, occurredAt: string): void {
    this.repository.appendAuditEvent(this.scope, {
      event_id: `risk.reject:instrument:${intentId}`,
      occurred_at: occurredAt, actor, action: 'risk.reject', entity_type: 'order_intent',
      entity_id: intentId, request_id: requestId, before_state: null, after_state: null,
      reason_code: rejection.reason_code,
      payload: JSON.stringify({ base_ccy: rejection.base_ccy, product: rejection.product, detail: rejection.detail }),
    }, { idempotent: true });
  }

  change(instrument: AuthorizedInstrument, authorized: boolean, actor: string, requestId: string, occurredAt: string): void {
    if (!/^[A-Z0-9]+$/.test(instrument.base_ccy)) throw new TradeError('trade_invalid_argument', '基础币格式无效');
    if (typeof actor !== 'string' || !actor.trim() || typeof requestId !== 'string' || !requestId.trim()) {
      throw new TradeError('trade_invalid_argument', '授权变更主体和请求标识不能为空');
    }
    const fixed = FIXED_COMBINATIONS.some(item => item.base_ccy === instrument.base_ccy && item.product === instrument.product);
    if (instrument.product !== 'spot' && instrument.product !== 'perp') throw new TradeError('trade_invalid_argument', '产品类别无效');
    const decision = this.repository.writeTransaction(() => {
      const existing = this.repository.findAuditEventByRequest(this.scope, requestId, 'config.change', 'instrument_authorization');
      if (existing) {
        if (existing.entity_id !== `${instrument.base_ccy}:${instrument.product}`) {
          throw new TradeError('trade_duplicate_id', '请求标识已用于不同的授权变更');
        }
        if (existing.reason_code === 'whitelist_denied' && !authorized && fixed) return false;
        if (existing.reason_code === null && existing.after_state === JSON.stringify({ authorized })) return true;
        throw new TradeError('trade_duplicate_id', '请求标识已用于不同的授权变更');
      }
      const before = this.repository.hasInstrumentAuthorization(this.scope, instrument.base_ccy, instrument.product);
      if (!authorized && fixed) {
        this.audit(instrument, before, before, actor, requestId, occurredAt, 'whitelist_denied');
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

export interface AuthorizationRejection {
  readonly reason_code: 'product_unauthorized' | 'short_not_supported';
  readonly detail: string;
  readonly base_ccy: string;
  readonly product: InstrumentProduct | 'unknown';
}
