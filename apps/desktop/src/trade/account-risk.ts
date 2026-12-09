import { Decimal } from './decimal';
import type { TradeScope } from './modes';

export const HALT_FLAGS = ['daily_stop', 'weekly_stop', 'drawdown_stop'] as const;
export type HaltFlag = typeof HALT_FLAGS[number];
export type HaltFlags = 'none' | HaltFlag | `${HaltFlag},${HaltFlag}` | `${HaltFlag},${HaltFlag},${HaltFlag}`;
export type RiskReason = 'risk_daily_stop' | 'risk_weekly_stop' | 'risk_drawdown_stop';
const HALT_REASONS: Readonly<Record<HaltFlag, RiskReason>> = {
  daily_stop: 'risk_daily_stop', weekly_stop: 'risk_weekly_stop', drawdown_stop: 'risk_drawdown_stop',
};

export type HaltNormalization =
  | { readonly kind: 'valid'; readonly halt_flags: HaltFlags }
  | { readonly kind: 'invalid' };

export function normalizeHaltFlags(value: unknown): HaltNormalization {
  if (value === null || value === '' || value === '0' || value === '[]') {
    return { kind: 'valid', halt_flags: 'none' };
  }
  if (typeof value !== 'string') return { kind: 'invalid' };
  if (value === 'none') return { kind: 'valid', halt_flags: 'none' };
  const flags = value.split(',');
  if (flags.some(flag => !(HALT_FLAGS as readonly string[]).includes(flag)) || new Set(flags).size !== flags.length) {
    return { kind: 'invalid' };
  }
  const ordered = HALT_FLAGS.filter(flag => flags.includes(flag));
  return { kind: 'valid', halt_flags: ordered.join(',') as HaltFlags };
}

export interface AccountRiskBaseInput {
  readonly day_budget: string;
  readonly swing_budget: string;
  readonly equity_ex_unrealized: string;
}

export function calculateAccountRiskBase(input: AccountRiskBaseInput): string {
  const budget = Decimal.parse(input.day_budget).add(Decimal.parse(input.swing_budget));
  return Decimal.max(Decimal.ZERO, Decimal.min(budget, Decimal.parse(input.equity_ex_unrealized))).toString();
}

export function requireNormalizedHaltFlags(value: unknown): HaltFlags {
  const normalized = normalizeHaltFlags(value);
  if (normalized.kind === 'invalid') throw new Error('risk_state halt_flags requires reconciliation');
  return normalized.halt_flags;
}

export interface AccountRiskGateInput {
  readonly action: 'increase_risk' | 'reduce_risk' | 'close' | 'cancel' | 'protection_maintenance' | 'reconcile';
  readonly halt_flags: unknown;
  readonly risk_base?: string;
  readonly position_risk?: readonly (string | null)[];
  readonly pending_entry_risk?: readonly (string | null)[];
  readonly planned_risk?: string;
  readonly single_trade_risk_rate?: string;
  readonly known_positions?: boolean;
}

export type AccountRiskRejection = RiskReason | 'unknown_state_reconcile_required' |
  'risk_unknown_position' | 'trade_invalid_argument' | 'risk_trade_limit' | 'risk_total_limit';

export type AccountRiskGateDecision = ({
  readonly allowed: true;
  readonly reason_code: null;
} | {
  readonly allowed: false;
  readonly reason_code: AccountRiskRejection;
}) & {
  readonly detail: string;
};

function reject(reason_code: AccountRiskRejection, detail: string): AccountRiskGateDecision {
  return { allowed: false, reason_code, detail };
}

export function haltRejection(value: unknown): RiskReason | 'unknown_state_reconcile_required' | null {
  const normalized = normalizeHaltFlags(value);
  if (normalized.kind === 'invalid') return 'unknown_state_reconcile_required';
  const flag = HALT_FLAGS.find(candidate => normalized.halt_flags.split(',').includes(candidate));
  return flag === undefined ? null : HALT_REASONS[flag];
}

export function evaluateAccountRisk(input: AccountRiskGateInput): AccountRiskGateDecision {
  if (input.action !== 'increase_risk') return { allowed: true, reason_code: null, detail: 'risk-reducing action' };
  const reason = haltRejection(input.halt_flags);
  if (reason) return reject(reason, reason === 'unknown_state_reconcile_required'
    ? '停机状态待核对' : '账户停机锁有效');
  if (input.known_positions === false) return reject('risk_unknown_position', 'account contains unverified position risk');
  if (input.risk_base === undefined || input.planned_risk === undefined) return reject('trade_invalid_argument', 'risk base and planned risk are required');
  const base = Decimal.parse(input.risk_base);
  const planned = Decimal.parse(input.planned_risk);
  const rate = Decimal.parse(input.single_trade_risk_rate ?? '0.005');
  const hardRate = Decimal.parse('0.01');
  if (base.isNegative() || rate.isNegative() || rate.compare(hardRate) > 0 || planned.isNegative()) {
    return reject('trade_invalid_argument', 'risk rates and amounts must be non-negative and capped');
  }
  if (planned.compare(base.multiply(rate)) > 0) return reject('risk_trade_limit', 'planned risk exceeds per-trade limit');
  const aggregate = [...(input.position_risk ?? []), ...(input.pending_entry_risk ?? [])];
  let occupied = Decimal.ZERO;
  for (const value of aggregate) {
    if (value === null) return reject('risk_unknown_position', 'account risk cannot be attributed');
    const risk = Decimal.parse(value);
    if (risk.isNegative()) return reject('risk_unknown_position', 'account risk cannot be attributed');
    occupied = occupied.add(risk);
  }
  if (occupied.add(planned).compare(base.multiply(Decimal.parse('0.015'))) > 0) {
    return reject('risk_total_limit', 'aggregate stop risk exceeds account limit');
  }
  return { allowed: true, reason_code: null, detail: 'account risk accepted' };
}

export interface HaltAssessmentInput {
  readonly at: string;
  readonly halt_flags: unknown;
  readonly locked_r: string;
  readonly high_water: string;
  readonly adjusted_equity: string;
  readonly day: { readonly period: string; readonly opening_e: string; readonly net_pnl: string };
  readonly week: { readonly period: string; readonly opening_e: string; readonly net_pnl: string };
}

export interface HaltChange {
  readonly flag: HaltFlag;
  readonly reason_code: RiskReason;
  readonly threshold: string;
  readonly observed: string;
}

export function shanghaiRiskPeriods(at: string): { readonly day: string; readonly week: string } {
  const instant = new Date(at);
  if (!Number.isFinite(instant.getTime())) throw new RangeError('invalid risk timestamp');
  const shifted = new Date(instant.getTime() + 8 * 60 * 60 * 1000);
  const day = shifted.toISOString().slice(0, 10);
  const weekday = shifted.getUTCDay();
  const daysSinceMonday = (weekday + 6) % 7;
  const monday = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() - daysSinceMonday));
  return { day, week: monday.toISOString().slice(0, 10) };
}

export function assessAccountHalt(input: HaltAssessmentInput): {
  readonly halt_flags: HaltFlags;
  readonly changes: readonly HaltChange[];
} {
  const normalized = normalizeHaltFlags(input.halt_flags);
  if (normalized.kind === 'invalid') throw new Error('risk_state halt_flags requires reconciliation');
  const periods = shanghaiRiskPeriods(input.at);
  const active = new Set(normalized.halt_flags === 'none' ? [] : normalized.halt_flags.split(','));
  const lockedRisk = Decimal.parse(input.locked_r);
  const highWater = Decimal.parse(input.high_water);
  const dailyLimit = Decimal.min(Decimal.parse(input.day.opening_e).multiply(Decimal.parse('0.015')),
    lockedRisk.multiply(Decimal.parse('3')));
  const weeklyLimit = Decimal.min(Decimal.parse(input.week.opening_e).multiply(Decimal.parse('0.03')),
    lockedRisk.multiply(Decimal.parse('6')));
  const dayLoss = Decimal.parse(input.day.net_pnl).negate();
  const weekLoss = Decimal.parse(input.week.net_pnl).negate();
  const drawdownLimit = highWater.multiply(Decimal.parse('0.05'));
  const drawdown = highWater.subtract(Decimal.parse(input.adjusted_equity));
  const checks: readonly [HaltFlag, boolean, Decimal, Decimal][] = [
    ['daily_stop', periods.day === input.day.period, dailyLimit, dayLoss],
    ['weekly_stop', periods.week === input.week.period, weeklyLimit, weekLoss],
    ['drawdown_stop', highWater.isPositive(), drawdownLimit, drawdown],
  ];
  const changes: HaltChange[] = [];
  for (const [flag, applicable, threshold, observed] of checks) {
    if (applicable && observed.isPositive() && observed.compare(threshold) >= 0 && !active.has(flag)) {
      active.add(flag);
      changes.push({ flag, reason_code: HALT_REASONS[flag], threshold: threshold.toPlainString(), observed: observed.toPlainString() });
    }
  }
  const flags = HALT_FLAGS.filter(flag => active.has(flag));
  return { halt_flags: flags.length === 0 ? 'none' : flags.join(',') as HaltFlags, changes };
}

export interface RiskAnchor {
  readonly period_start: string;
  readonly e: string;
}

export function riskTime(value: string): number {
  const pattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const day = pattern.exec(value)?.[1];
  return day !== undefined && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day ? Date.parse(value) : NaN;
}

export function parseRiskAnchor(text: unknown): RiskAnchor | null {
  if (typeof text !== 'string') return null;
  const match = /^\{"period_start":"(\d{4}-\d{2}-\d{2}T00:00:00\+08:00)","e":"((?:0|[1-9]\d*)\.\d{8})"\}$/.exec(text);
  const period_start = match?.[1];
  const e = match?.[2];
  return period_start && e && Number.isFinite(riskTime(period_start)) ? { period_start, e } : null;
}

export function matchesRiskScope(observed: TradeScope, expected: TradeScope): boolean {
  return observed.mode === expected.mode && observed.account_id === expected.account_id;
}

export function riskReference(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(value);
}
