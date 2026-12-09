import { Decimal } from './decimal';
import {
  calculateAccountRiskBase, matchesRiskScope, parseRiskAnchor, riskReference, riskTime, shanghaiRiskPeriods,
  type AccountRiskBaseInput, type RiskAnchor,
} from './account-risk';
import type { TradeScope } from './modes';
import type { PositionRow } from './repository';

type ActivePosition = Pick<PositionRow, 'position_id' | 'instId' | 'quantity' | 'ownership'>;

interface PositionRiskObservation {
  readonly position_id: string;
  readonly ownership: string;
  readonly quantity: string;
  readonly stop_price: string;
  readonly stop_reference: string;
  readonly calculation_reference: string;
  readonly stop_risk: string;
}

export interface ProductRiskObservation extends TradeScope {
  readonly instId: string;
  readonly observed_at: string;
  readonly source: string;
  readonly mark: { readonly price: string; readonly unit: 'USDT/base'; readonly reference: string };
  readonly positions: readonly PositionRiskObservation[];
  readonly pnl: {
    readonly unit: 'USDT';
    readonly reference: string;
    readonly fee_basis: 'unbooked_only';
    readonly gross: string;
    readonly unbooked_fee: string;
    readonly unbooked_funding: string;
  };
}

export interface AccountRiskObservation extends TradeScope {
  readonly evaluated_at: string;
  readonly products: readonly ProductRiskObservation[];
  readonly stop_risk_unit: 'USDT';
}

export interface RiskBoundaryObservation extends TradeScope, AccountRiskBaseInput {
  readonly at: string;
  readonly source: string;
  readonly reference: string;
  readonly unit: 'USDT';
}

export interface StrategyRiskEvidencePort {
  readonly max_age_ms: number;
  snapshot(input: TradeScope & {
    readonly at: string;
    readonly instId: string;
    readonly positions: readonly ActivePosition[];
  }): AccountRiskObservation | null;
  boundary(scope: TradeScope, periodStart: string): RiskBoundaryObservation | null;
  lockedRisk(scope: TradeScope): string | null;
}

export function riskDecimal(value: string): Decimal | null {
  return typeof value === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d{1,8})?$/.test(value)
    ? Decimal.parse(value) : null;
}

export function verifyAccountRiskObservation(input: {
  readonly scope: TradeScope;
  readonly at: string;
  readonly instId: string;
  readonly positions: readonly ActivePosition[];
  readonly snapshot: AccountRiskObservation | null;
  readonly max_age_ms: number;
}) {
  const { scope, snapshot, positions } = input;
  const now = riskTime(input.at);
  if (!snapshot || !matchesRiskScope(snapshot, scope) || !Number.isFinite(now) ||
      riskTime(snapshot.evaluated_at) !== now || snapshot.stop_risk_unit !== 'USDT' ||
      !Number.isSafeInteger(input.max_age_ms) || input.max_age_ms < 0 || !Array.isArray(snapshot.products)) return null;
  const required = new Set([input.instId, ...positions.map(position => position.instId)]);
  const positionRisk: string[] = [];
  const sources: { instId: string; source: string; observed_at: string; mark: string; pnl: string }[] = [];
  let observedAt: number | undefined;
  let netPnl = Decimal.ZERO;
  for (const product of snapshot.products) {
    if (!product || !Array.isArray(product.positions)) return null;
    const instant = riskTime(product.observed_at);
    if (!matchesRiskScope(product, scope) || !required.delete(product.instId) ||
        !Number.isFinite(instant) || instant > now || now - instant > input.max_age_ms ||
        (observedAt !== undefined && observedAt !== instant) ||
        !riskReference(product.source) || product.mark?.unit !== 'USDT/base' ||
        !riskReference(product.mark.reference) || !riskDecimal(product.mark.price)?.isPositive() ||
        product.pnl?.unit !== 'USDT' || product.pnl.fee_basis !== 'unbooked_only' ||
        !riskReference(product.pnl.reference)) return null;
    observedAt = instant;
    const remaining = new Map(positions.filter(position => position.instId === product.instId)
      .map(position => [position.position_id, position]));
    for (const observed of product.positions) {
      if (!observed) return null;
      const position = remaining.get(observed.position_id);
      const stopRisk = riskDecimal(observed.stop_risk);
      if (!position || !remaining.delete(position.position_id) ||
          !['strategy', 'manual', 'external'].includes(observed.ownership) || observed.ownership !== position.ownership ||
          !riskDecimal(observed.quantity)?.equals(Decimal.parse(position.quantity)) ||
          !riskReference(observed.stop_reference) || !riskReference(observed.calculation_reference) ||
          !riskDecimal(observed.stop_price)?.isPositive() || !stopRisk || stopRisk.isNegative()) return null;
      positionRisk.push(stopRisk.toString());
    }
    const gross = riskDecimal(product.pnl.gross);
    const fee = riskDecimal(product.pnl.unbooked_fee);
    const funding = riskDecimal(product.pnl.unbooked_funding);
    if (remaining.size || !gross || !fee || fee.isNegative() || !funding) return null;
    netPnl = netPnl.add(gross).subtract(fee).add(funding);
    sources.push({ instId: product.instId, source: product.source, observed_at: product.observed_at,
      mark: product.mark.reference, pnl: product.pnl.reference });
  }
  return required.size ? null : { position_risk: positionRisk, net_pnl: netPnl, sources };
}

export function resolveRiskAnchors(input: {
  readonly scope: TradeScope;
  readonly at: string;
  readonly day_anchor: unknown;
  readonly week_anchor: unknown;
  readonly boundary: StrategyRiskEvidencePort['boundary'];
}) {
  const periods = shanghaiRiskPeriods(input.at);
  const evidence = new Map<string, RiskBoundaryObservation | null>();
  function resolve(stored: unknown, date: string) {
    const start = `${date}T00:00:00+08:00`;
    const anchor = parseRiskAnchor(stored);
    if (anchor?.period_start === start) return { anchor, changed: false, evidence: null };
    if (!evidence.has(start)) evidence.set(start, input.boundary(input.scope, start));
    const value = evidence.get(start);
    if (!value || !matchesRiskScope(value, input.scope) || riskTime(value.at) !== riskTime(start) ||
        value.unit !== 'USDT' || !riskReference(value.source) || !riskReference(value.reference) ||
        ![value.day_budget, value.swing_budget].every(amount => riskDecimal(amount)?.isNegative() === false) ||
        !riskDecimal(value.equity_ex_unrealized)) return null;
    return { anchor: { period_start: start, e: calculateAccountRiskBase(value) } satisfies RiskAnchor,
      changed: true, evidence: { source: value.source, reference: value.reference, day_budget: value.day_budget,
        swing_budget: value.swing_budget, equity_ex_unrealized: value.equity_ex_unrealized, unit: value.unit } };
  }
  return { day: resolve(input.day_anchor, periods.day), week: resolve(input.week_anchor, periods.week), periods };
}
