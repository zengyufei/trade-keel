import { Decimal } from './decimal';

interface DemoRecoveryOutcome {
  readonly sync: { readonly status: string; readonly rule_checks_evaluated: boolean };
  readonly rule_2_agrees: boolean | null;
  readonly recovery: {
    readonly unknown_state: boolean;
    readonly positions: readonly { readonly ownership: string; readonly uncovered_quantity: string }[];
    readonly orders: readonly { readonly state: string }[];
  };
}

export type DemoExitDecision = 'clear' | 'pending' | 'unknown';

export function evaluateDemoExit(outcome: DemoRecoveryOutcome | null): DemoExitDecision {
  if (outcome === null || outcome.sync.status !== 'consistent' ||
      !outcome.sync.rule_checks_evaluated || outcome.rule_2_agrees !== true ||
      outcome.recovery.unknown_state) return 'unknown';
  if (outcome.recovery.positions.some(position => position.ownership === 'strategy' &&
      Decimal.parse(position.uncovered_quantity).isPositive())) return 'pending';
  if (outcome.recovery.orders.some(order =>
      order.state === 'new' || order.state === 'open' || order.state === 'partially_filled')) return 'pending';
  return 'clear';
}
