/**
 * 策略 B v0.1 确定性本地沙盘回放（REQ-T4-01 / 契约 §2–§5）。
 *
 * 纯 TypeScript 领域编排：不 import Electron / Node API，不读环境变量、时钟或网络。
 * 关键区、背离、触发与失效由本模块编排；尺寸、取整、撮合、保护、退出数量与
 * 扣费保本价一律复用既有原语。所有价格/数量/金额走 `Decimal`，输出确定可复算。
 */

import { Decimal } from './decimal';
import {
  buildBuyLimitPrice,
  buildSellLimitPrice,
  ceilToGrid,
  floorToGrid,
  roundStopPrice,
  stopDistanceRatio,
} from './rounding';
import {
  ProtectionManager,
  createSqlProtectionEvidence,
  protectionIntentId,
  reconcileFills,
  replayFills,
  type ProtectionKind,
} from './protection';
import { SandboxExecutor } from './sandbox-executor';
import {
  matchSandboxOrder as matchOrder,
  type SandboxInstrument,
  type SandboxMatchRequest,
  type SandboxMatchResult,
} from './sandbox-match';
import {
  recoverAfterRestart,
  TradingArmGate,
  type RecoveryReport,
  type RiskGateDecision,
} from './recovery';
import {
  planEntry,
  MIN_FUNDING_RATE,
  type EntrySizingOutcome,
  type EntrySizingRequest,
} from './sizing';
import {
  TradeRepository,
  type PositionRow,
  type TradeSqlPort,
} from './repository';
import type { TradeScope } from './modes';
import {
  computeRTrade,
  feeBreakevenPrice,
} from './r-trade';
import {
  planFirstTargetQuantity,
  planFullExitQuantity,
  reconcilePlanFills,
  splitLotDust,
  trimFillPlanToQuantity,
  type DustEntry,
} from './exit-plan';
import { deriveBaseCcy, readSameCoinOccupancy } from './same-coin-priority';
import {
  computeStrategyBIndicators,
  detectConfirmedSwings,
  evaluateVolumeWeakening,
  type BConfirmedSwing,
  type BIndicatorPoint,
  type StrategyBIndicatorOutcome,
} from './strategy-b-indicators';
import {
  STRATEGY_B_PARAMETER_STATUS,
  STRATEGY_B_RESEARCH_PARAMS_V01,
  STRATEGY_B_RULE_VERSION,
  STRATEGY_B_SEMANTICS_VERSION,
  STRATEGY_B_SNAPSHOT_ID,
  type StrategyBKeyZoneSource,
  type StrategyBParameterStatus,
  type StrategyBParams,
} from './strategy-b-params';
import type {
  ReplayBlockFact,
  ReplayCandle,
  ReplayDirection,
  ReplayDumpRow,
  ReplayEntry,
  ReplayQuote,
} from './strategy-a-v01';

export type BReplayDirection = ReplayDirection;

export interface BReplayCandle extends ReplayCandle {
  /** 5m 必填十进制成交量字符串；1h/1d 不使用。 */
  readonly volume?: string;
}

export type BReplayQuote = ReplayQuote;
export type BReplayBlockFact = ReplayBlockFact;
export type BReplayDumpRow = ReplayDumpRow;

export type BStrategyBSizing = Omit<
  EntrySizingRequest,
  | 'side'
  | 'product'
  | 'plan_price'
  | 'stop_price'
  | 'tick_size'
  | 'lot_size'
  | 'min_qty'
  | 'max_holding_hours'
> & {
  readonly product: EntrySizingRequest['product'];
  readonly side?: EntrySizingRequest['side'];
  readonly max_holding_hours?: number;
};

export interface StrategyBReplayFixture {
  readonly sample_id: string;
  readonly scope: TradeScope;
  readonly instrument: SandboxInstrument;
  readonly candles: Readonly<{
    readonly '5m': readonly BReplayCandle[];
    readonly '1h': readonly BReplayCandle[];
    readonly '1d': readonly BReplayCandle[];
  }>;
  readonly quotes: readonly ReplayQuote[];
  readonly blocks?: readonly ReplayBlockFact[];
  readonly submit_offset_seconds?: number;
  readonly direction: ReplayDirection;
  readonly sizing: BStrategyBSizing;
  readonly database: TradeSqlPort;
  /** 测试夹具模拟保护无法确认；默认 false。 */
  readonly protection_unconfirmed?: boolean;
  /** 测试夹具模拟入场后重启；默认 false。 */
  readonly restart_after_entry?: boolean;
}

export type BReplayConclusion = 'PASS' | 'NOT RUN';
export type BReplayState =
  | 'waiting_trigger'
  | 'triggered'
  | 'entry_reconciled'
  | 'managing_position'
  | 'completed'
  | 'invalidated'
  | 'ended';

/** 决策/过程原因（非领域码；不得写入 reason_code 或审计 reason_code）。 */
export type BDecisionReason =
  | 'observable_only'
  | 'no_key_zone_touch'
  | 'no_confirmed_extreme_in_key_zone'
  | 'no_macd_divergence'
  | 'rsi_divergence_absent'
  | 'volume_weakening_absent'
  | 'waiting_trigger'
  | 'triggered'
  | 'invalidated_new_extreme'
  | 'invalidated_left_key_zone'
  | 'invalidated_wait_timeout'
  | 'superseded_by_newer_setup';

export type BSignalGrade =
  | 'macd_only'
  | 'macd_plus_rsi'
  | 'macd_plus_volume'
  | 'macd_plus_rsi_volume';

export interface BZoneEvidence {
  readonly source: StrategyBKeyZoneSource;
  readonly timeframe: '1h' | '1d';
  readonly source_time: string;
  readonly confirm_time: string;
  readonly available_at: string;
  readonly center_price: string;
  readonly atr_1h: string;
  readonly lower: string;
  readonly upper: string;
}

export interface BExtremeEvidence {
  readonly kind: 'low' | 'high';
  readonly center_open_time: string;
  readonly center_close_time: string;
  readonly confirm_time: string;
  readonly price: string;
  readonly dif: number | null;
  readonly rsi: number | null;
  readonly volume: string | null;
}

export interface BMacdDivergenceEvidence {
  readonly direction: 'bottom' | 'top';
  readonly previous_extreme: BExtremeEvidence;
  readonly new_extreme: BExtremeEvidence;
  readonly previous_price: string;
  readonly new_price: string;
  readonly previous_dif: number | null;
  readonly new_dif: number | null;
  readonly price_condition: boolean;
  readonly dif_condition: boolean;
  readonly satisfied: boolean;
}

export interface BRsiDivergenceEvidence {
  readonly direction: 'bottom' | 'top';
  readonly previous_rsi: number | null;
  readonly new_rsi: number | null;
  readonly satisfied: boolean;
}

export interface BVolumeWeaknessEvidence {
  readonly lookback_bars: number;
  readonly previous_volume: string;
  readonly new_volume: string;
  readonly median_20: string | null;
  readonly threshold_ratio: string;
  readonly threshold: string | null;
  readonly satisfied: boolean;
}

export interface BSignal {
  readonly setup_confirm_time: string;
  readonly trigger_open_time: string;
  readonly trigger_close_time: string;
  readonly trigger_index: number;
  readonly wait_bar_index: number;
  readonly submit_time: string;
  readonly fill_time: string | null;
  readonly direction: BReplayDirection;
  readonly zone: BZoneEvidence;
  readonly previous_extreme: BExtremeEvidence;
  readonly new_extreme: BExtremeEvidence;
  readonly macd_divergence: BMacdDivergenceEvidence;
  readonly rsi_divergence: BRsiDivergenceEvidence;
  readonly volume_weakening: BVolumeWeaknessEvidence;
  readonly signal_grade: BSignalGrade;
  readonly fib_anchor_a: string;
  readonly fib_anchor_b: string;
  readonly fib_range: string;
  readonly fib_23_6: string;
  readonly fib_38_2: string;
  readonly fib_66_7: string;
  readonly trigger_threshold: string;
  readonly target_38_2: string;
  readonly target_66_7: string;
  readonly extreme_price: string;
  readonly swing_price: string;
  readonly close: string;
  readonly atr_5m: string;
  readonly stop_buffer: string;
  readonly stop_raw: string;
  readonly stop_price: string;
  readonly limit_price: string;
  readonly stop_distance_ratio: string;
}

export type BInvalidationType =
  | 'invalidated_new_extreme'
  | 'invalidated_left_key_zone'
  | 'invalidated_wait_timeout';

export interface BInvalidation {
  readonly type: BInvalidationType;
  readonly time: string;
  readonly bar: string;
  readonly bar_index: number;
}

export type BExitKind =
  | 'stop_loss'
  | 'trailing_stop'
  | 'first_target_38_2'
  | 'final_target_66_7';

export interface BExit {
  readonly event_time: string;
  readonly kind: BExitKind;
  readonly result: 'executed' | 'not_executed';
  readonly order: SandboxMatchResult | null;
  readonly detail: string;
  readonly reason: string;
  readonly plan_id: string;
  readonly planned_quantity: string;
  readonly confirmed_quantity: string;
  readonly reduce_only: boolean;
  readonly close_position: boolean;
  readonly below_min_qty: boolean;
  readonly dust_quantity: string;
}

export interface BTrailingMove {
  readonly event_time: string;
  readonly source: 'fee_breakeven' | 'confirmed_swing';
  readonly candidate_price: string;
  readonly previous_stop: string;
  readonly decision: string;
  readonly applied: boolean;
  readonly trigger_price: string;
  readonly reason: string;
  readonly swing_center_open_time: string | null;
  readonly swing_confirm_time: string | null;
  readonly atr_5m: string | null;
}

export interface BDustReport {
  readonly q0: string;
  readonly sold_quantity: string;
  readonly remaining_quantity: string;
  readonly dust_quantity: string;
  readonly unfilled_exit_quantity: string;
  readonly reconciled: boolean;
  readonly entries: readonly DustEntry[];
}

export interface StrategyBReplayOutput {
  readonly sample_id: string;
  readonly rule_version: string;
  readonly semantics_version: string;
  readonly snapshot_id: string;
  readonly parameter_status: StrategyBParameterStatus;
  readonly params: Readonly<StrategyBParams>;
  readonly conclusion: BReplayConclusion;
  readonly state: BReplayState;
  readonly signal: BSignal | null;
  readonly invalidation: BInvalidation | null;
  readonly decision_reasons: readonly BDecisionReason[];
  readonly rejection_reason: string | null;
  readonly entry: ReplayEntry;
  readonly exits: readonly BExit[];
  readonly same_bar_stop_first: boolean;
  readonly trailing_moves: readonly BTrailingMove[];
  readonly dust: BDustReport;
  readonly rule_trace: readonly string[];
  readonly not_run_reasons: readonly string[];
  readonly database_dump: readonly BReplayDumpRow[];
}

interface BZoneCandidate {
  readonly evidence: BZoneEvidence;
  readonly center: Decimal;
  readonly lower: Decimal;
  readonly upper: Decimal;
  readonly availableAtMs: number;
  readonly stableKey: string;
}

interface BSetupInternal {
  readonly direction: BReplayDirection;
  readonly zone: BZoneEvidence;
  readonly zoneLower: Decimal;
  readonly zoneUpper: Decimal;
  readonly previousSwing: BConfirmedSwing;
  readonly newSwing: BConfirmedSwing;
  readonly previousExtreme: BExtremeEvidence;
  readonly newExtreme: BExtremeEvidence;
  readonly macd: BMacdDivergenceEvidence;
  readonly rsiEvidence: BRsiDivergenceEvidence;
  readonly volumeEvidence: BVolumeWeaknessEvidence;
  readonly grade: BSignalGrade;
  readonly anchorA: Decimal;
  readonly anchorB: Decimal;
  readonly range: Decimal;
  readonly threshold: Decimal;
  readonly fibFirst: Decimal;
  readonly fibFinal: Decimal;
  readonly targetFirst: Decimal;
  readonly targetFinal: Decimal;
  readonly confirmIndex: number;
  readonly setupConfirmTime: string;
  readonly extremePrice: Decimal;
}

interface BScanResult {
  readonly signal: BSignal | null;
  readonly invalidation: BInvalidation | null;
  readonly decisionReasons: readonly BDecisionReason[];
  readonly trace: readonly string[];
  readonly stateWhenNoSignal: BReplayState;
  readonly observableOnly: boolean;
}

interface EvaluatedExitQuote {
  readonly quote: ReplayQuote;
  readonly directionQuote: string;
  readonly price: Decimal;
}

const QUOTE_MAX_AGE_MS = 2_000;
const CLOSE_TIME_OFFSET_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SUBMIT_OFFSET_SECONDS = 1;

function toEpochMs(timestamp: string): number {
  return Date.parse(timestamp);
}

function toDecimalText(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return value.toFixed(8);
}

function sortClosedCandles<T extends BReplayCandle>(candles: readonly T[]): T[] {
  return candles
    .map((candle, index) => ({ candle, index, openMs: toEpochMs(candle.open_time) }))
    .filter(entry => entry.candle.state === 'closed')
    .sort((left, right) => {
      if (left.openMs !== right.openMs) {
        return left.openMs - right.openMs;
      }
      return left.index - right.index;
    })
    .map(entry => entry.candle);
}

function sortedQuotes(quotes: readonly ReplayQuote[]): ReplayQuote[] {
  return quotes
    .map((quote, index) => ({ quote, index, ms: toEpochMs(quote.event_time) }))
    .sort((left, right) => {
      if (left.ms !== right.ms) {
        return left.ms - right.ms;
      }
      return left.index - right.index;
    })
    .map(entry => entry.quote);
}

function activeBlockAt(
  fixture: StrategyBReplayFixture,
  eventTime: string,
): ReplayBlockFact | undefined {
  if (fixture.blocks === undefined || fixture.blocks.length === 0) {
    return undefined;
  }
  const targetMs = toEpochMs(eventTime);
  const ordered = [...fixture.blocks].sort((left, right) => {
    const diff = toEpochMs(left.event_time) - toEpochMs(right.event_time);
    if (diff !== 0) {
      return diff;
    }
    return left.event_time < right.event_time ? -1 : left.event_time > right.event_time ? 1 : 0;
  });
  let active: ReplayBlockFact | undefined;
  for (const fact of ordered) {
    const factMs = toEpochMs(fact.event_time);
    if (factMs > targetMs) {
      break;
    }
    if (!fact.blocked) {
      active = undefined;
      continue;
    }
    if (
      fact.expected_unlock === null ||
      targetMs < toEpochMs(fact.expected_unlock) ||
      factMs === targetMs
    ) {
      active = fact;
    } else {
      active = undefined;
    }
  }
  return active;
}

function quoteAtOrBefore(
  quotes: readonly ReplayQuote[],
  eventTime: string,
): ReplayQuote | undefined {
  const targetMs = toEpochMs(eventTime);
  return sortedQuotes(quotes)
    .filter(quote => toEpochMs(quote.event_time) <= targetMs)
    .at(-1);
}

function dumpDatabase(database: TradeSqlPort, scope: TradeScope): BReplayDumpRow[] {
  const tables = [
    'orders',
    'fills',
    'positions',
    'protections',
    'exit_plans',
    'ledger_entries',
    'risk_state',
  ];
  const rows: BReplayDumpRow[] = [];
  for (const table of tables) {
    const tableRows = database.all<Readonly<Record<string, unknown>>>(
      `SELECT * FROM ${table} WHERE mode = ? AND account_id = ? ORDER BY rowid ASC`,
      [scope.mode, scope.account_id],
    );
    for (const row of tableRows) {
      rows.push({ table, row: { ...row } });
    }
  }
  return rows;
}

function gateFor(
  database: TradeSqlPort,
  fixture: StrategyBReplayFixture,
  position: PositionRow | undefined,
  unconfirmed: boolean,
): {
  readonly protection: ReplayEntry['protection'];
  readonly gate: RiskGateDecision;
  readonly report: RecoveryReport;
} {
  const report = recoverAfterRestart(database, fixture.scope);
  const gate = new TradingArmGate(fixture.scope);
  if (!unconfirmed && !fixture.restart_after_entry) {
    gate.arm();
  }
  const decision = gate.evaluate(report, 'increase_risk');
  const positionReport =
    position === undefined
      ? undefined
      : report.positions.find(item => item.position_id === position.position_id);
  const stopReport = positionReport?.protections.find(item => item.kind === 'stop_loss');
  return {
    protection:
      positionReport === undefined
        ? null
        : {
            state: stopReport?.state ?? 'none',
            covered_quantity: positionReport.covered_quantity,
            uncovered_quantity: positionReport.uncovered_quantity,
            reason_code: stopReport?.reason_code ?? null,
          },
    gate: decision,
    report,
  };
}

function resolveFundingTerms(
  fixture: StrategyBReplayFixture,
  sizing: EntrySizingOutcome | null,
): { readonly rate: Decimal; readonly settlements: number } {
  if (sizing !== null && sizing.ok) {
    return {
      rate: Decimal.parse(sizing.funding_rate_used),
      settlements: sizing.funding_settlements,
    };
  }
  const funding = fixture.sizing.funding;
  if (
    fixture.sizing.product !== 'perp' ||
    funding === undefined ||
    funding === null ||
    !Number.isSafeInteger(funding.interval_hours) ||
    funding.interval_hours <= 0
  ) {
    return { rate: Decimal.ZERO, settlements: 0 };
  }
  const rate = Decimal.max(
    Decimal.parse(MIN_FUNDING_RATE),
    Decimal.max(
      Decimal.parse(funding.rate_latest_settled).abs(),
      Decimal.parse(funding.rate_estimated).abs(),
    ),
  );
  const horizonHours = fixture.sizing.max_holding_hours ?? 24;
  return {
    rate,
    settlements: Math.floor(horizonHours / funding.interval_hours) + 1,
  };
}

function emptyDustReport(): BDustReport {
  return {
    q0: Decimal.ZERO.toString(),
    sold_quantity: Decimal.ZERO.toString(),
    remaining_quantity: Decimal.ZERO.toString(),
    dust_quantity: Decimal.ZERO.toString(),
    unfilled_exit_quantity: Decimal.ZERO.toString(),
    reconciled: true,
    entries: [],
  };
}

interface MutableBPlan {
  plan_id: string;
  kind: BExitKind;
  target_quantity: string;
  order_ids: string[];
  confirmed_filled_quantity: string;
  unreconciled_quantity: string;
  state: 'active' | 'completed' | 'canceled';
  close_position: boolean;
  below_min_qty: boolean;
  blocked_quantity: string;
}

export interface BExitPlanRecord {
  readonly plan_id: string;
  readonly kind: BExitKind;
  readonly target_quantity: string;
  readonly order_ids: readonly string[];
  readonly confirmed_filled_quantity: string;
  readonly unreconciled_quantity: string;
  readonly state: 'active' | 'completed' | 'canceled';
  readonly close_position: boolean;
  readonly below_min_qty: boolean;
  readonly blocked_quantity: string;
}

function freezeBPlan(plan: MutableBPlan): BExitPlanRecord {
  return {
    plan_id: plan.plan_id,
    kind: plan.kind,
    target_quantity: plan.target_quantity,
    order_ids: [...plan.order_ids],
    confirmed_filled_quantity: plan.confirmed_filled_quantity,
    unreconciled_quantity: plan.unreconciled_quantity,
    state: plan.state,
    close_position: plan.close_position,
    below_min_qty: plan.below_min_qty,
    blocked_quantity: plan.blocked_quantity,
  };
}

/** 策略 B 的 38.2% 分批 / 全平计划账本；数量口径全部复用 exit-plan 原语。 */
class StrategyBExitBook {
  private readonly q0: Decimal;
  private readonly lot: Decimal;
  private readonly min: Decimal;
  private readonly sampleId: string;
  private halfPlan: MutableBPlan | null = null;
  private fullPlan: MutableBPlan | null = null;

  constructor(input: {
    readonly q0: Decimal;
    readonly lot_size: string;
    readonly min_qty: string;
    readonly sample_id: string;
  }) {
    this.q0 = input.q0.isNegative() ? input.q0.abs() : input.q0;
    this.lot = Decimal.parse(input.lot_size);
    this.min = Decimal.parse(input.min_qty);
    this.sampleId = input.sample_id;
  }

  get q0Quantity(): Decimal {
    return this.q0;
  }

  get half(): BExitPlanRecord | null {
    return this.halfPlan === null ? null : freezeBPlan(this.halfPlan);
  }

  get full(): BExitPlanRecord | null {
    return this.fullPlan === null ? null : freezeBPlan(this.fullPlan);
  }

  get dustEntryList(): readonly DustEntry[] {
    const entries: DustEntry[] = [];
    for (const plan of [this.halfPlan, this.fullPlan]) {
      if (plan !== null && Decimal.parse(plan.blocked_quantity).isPositive()) {
        entries.push({
          reason: 'exit_below_min_qty',
          quantity: plan.blocked_quantity,
          plan_id: plan.plan_id,
        });
      }
    }
    return entries;
  }

  beginHalf(): BExitPlanRecord {
    if (this.fullPlan !== null) {
      throw new Error('已有全平意图，不得发首次分批');
    }
    if (this.halfPlan !== null) {
      return freezeBPlan(this.halfPlan);
    }
    const planned = planFirstTargetQuantity(this.q0, {
      lot_size: this.lot.toString(),
      min_qty: this.min.toString(),
    });
    const plan: MutableBPlan = {
      plan_id: `${this.sampleId}-b-exit-first-38-2`,
      kind: 'first_target_38_2',
      target_quantity: planned.quantity,
      order_ids: [],
      confirmed_filled_quantity: Decimal.ZERO.toString(),
      unreconciled_quantity: Decimal.ZERO.toString(),
      state: planned.mode === 'none' ? 'canceled' : 'active',
      close_position: planned.mode === 'full_close',
      below_min_qty: planned.below_min_qty,
      blocked_quantity:
        planned.mode === 'none' ? planned.dust_quantity : Decimal.ZERO.toString(),
    };
    this.halfPlan = plan;
    return freezeBPlan(plan);
  }

  beginFull(kind: Exclude<BExitKind, 'first_target_38_2'>, remaining: Decimal): BExitPlanRecord {
    if (this.fullPlan !== null) {
      return freezeBPlan(this.fullPlan);
    }
    if (this.halfPlan !== null && this.halfPlan.state === 'active') {
      this.halfPlan.state = 'canceled';
    }
    const planned = planFullExitQuantity(remaining, {
      lot_size: this.lot.toString(),
      min_qty: this.min.toString(),
    });
    const plan: MutableBPlan = {
      plan_id: `${this.sampleId}-b-exit-${kind}`,
      kind,
      target_quantity: planned.quantity,
      order_ids: [],
      confirmed_filled_quantity: Decimal.ZERO.toString(),
      unreconciled_quantity: Decimal.ZERO.toString(),
      state: planned.mode === 'none' ? 'canceled' : 'active',
      close_position: planned.mode === 'full_close',
      below_min_qty: planned.below_min_qty,
      blocked_quantity:
        planned.mode === 'none' ? planned.dust_quantity : Decimal.ZERO.toString(),
    };
    this.fullPlan = plan;
    return freezeBPlan(plan);
  }

  recordOrderAttempt(planId: string, clientOrderId: string): BExitPlanRecord {
    const plan = this.requirePlan(planId);
    if (!plan.order_ids.includes(clientOrderId)) {
      plan.order_ids.push(clientOrderId);
    }
    return freezeBPlan(plan);
  }

  reconcile(
    fills: readonly Parameters<typeof reconcilePlanFills>[1][number][],
    orders: readonly Parameters<typeof reconcilePlanFills>[2][number][],
  ): { readonly half: BExitPlanRecord | null; readonly full: BExitPlanRecord | null } {
    for (const plan of [this.halfPlan, this.fullPlan]) {
      if (plan === null) {
        continue;
      }
      const result = reconcilePlanFills(plan.order_ids, fills, orders);
      plan.confirmed_filled_quantity = result.confirmed_quantity;
      plan.unreconciled_quantity = result.unreconciled_quantity;
      if (
        plan.state === 'active' &&
        Decimal.parse(plan.confirmed_filled_quantity).compare(
          Decimal.parse(plan.target_quantity),
        ) >= 0
      ) {
        plan.state = 'completed';
      }
    }
    return { half: this.half, full: this.full };
  }

  missingQuantity(
    planId: string,
    remaining: Decimal,
  ): {
    readonly missing: Decimal;
    readonly blocked: boolean;
    readonly close_position: boolean;
  } {
    const plan = this.requirePlan(planId);
    if (plan.state !== 'active') {
      return { missing: Decimal.ZERO, blocked: false, close_position: false };
    }
    const owned = remaining.isNegative() ? remaining.abs() : remaining;
    const target = Decimal.parse(plan.target_quantity);
    const confirmed = Decimal.parse(plan.confirmed_filled_quantity);
    const stillWanted = Decimal.max(Decimal.ZERO, target.subtract(confirmed));
    const missing = Decimal.min(stillWanted, owned);
    if (!missing.isPositive()) {
      return { missing: Decimal.ZERO, blocked: false, close_position: false };
    }
    const split = splitLotDust(missing, this.lot);
    const ownedSplit = splitLotDust(owned, this.lot);
    const closePosition =
      missing.equals(owned) ||
      (ownedSplit.tradable.isPositive() && missing.equals(ownedSplit.tradable));
    if (!split.tradable.isPositive()) {
      plan.blocked_quantity = missing.toString();
      plan.state = 'completed';
      return { missing: Decimal.ZERO, blocked: true, close_position: false };
    }
    if (split.tradable.compare(this.min) < 0 && !closePosition) {
      plan.blocked_quantity = split.tradable.toString();
      plan.state = 'completed';
      return { missing: Decimal.ZERO, blocked: true, close_position: false };
    }
    return {
      missing: split.tradable,
      blocked: false,
      close_position: closePosition && split.tradable.isPositive(),
    };
  }

  private requirePlan(planId: string): MutableBPlan {
    if (this.halfPlan !== null && this.halfPlan.plan_id === planId) {
      return this.halfPlan;
    }
    if (this.fullPlan !== null && this.fullPlan.plan_id === planId) {
      return this.fullPlan;
    }
    throw new Error(`退出计划不存在: ${planId}`);
  }
}

function blockedExitPlan(plan: BExitPlanRecord, eventTime: string, detail: string): BExit {
  return {
    event_time: eventTime,
    kind: plan.kind,
    result: 'not_executed',
    order: null,
    detail,
    reason: detail,
    plan_id: plan.plan_id,
    planned_quantity: Decimal.ZERO.toString(),
    confirmed_quantity: Decimal.ZERO.toString(),
    reduce_only: true,
    close_position: false,
    below_min_qty: true,
    dust_quantity: plan.blocked_quantity,
  };
}

function buildDustReport(input: {
  readonly q0: Decimal;
  readonly remaining: Decimal;
  readonly book: StrategyBExitBook;
  readonly lot: Decimal;
}): BDustReport {
  const q0 = input.q0;
  const remaining = input.remaining.isPositive() ? input.remaining : Decimal.ZERO;
  const sold = Decimal.max(Decimal.ZERO, q0.subtract(remaining));
  if (!remaining.isPositive()) {
    return {
      q0: q0.toString(),
      sold_quantity: sold.toString(),
      remaining_quantity: Decimal.ZERO.toString(),
      dust_quantity: Decimal.ZERO.toString(),
      unfilled_exit_quantity: Decimal.ZERO.toString(),
      reconciled: sold.equals(q0),
      entries: [],
    };
  }
  const split = splitLotDust(remaining, input.lot);
  const entries: DustEntry[] = [];
  let accountable = remaining;
  if (split.dust.isPositive()) {
    entries.push({
      reason: 'sub_lot_remainder',
      quantity: split.dust.toString(),
      plan_id: null,
    });
    accountable = accountable.subtract(split.dust);
  }
  let blockedTotal = Decimal.ZERO;
  for (const entry of input.book.dustEntryList) {
    if (!accountable.isPositive()) {
      break;
    }
    const take = Decimal.min(Decimal.parse(entry.quantity), accountable);
    if (!take.isPositive()) {
      continue;
    }
    entries.push({ ...entry, quantity: take.toString() });
    blockedTotal = blockedTotal.add(take);
    accountable = accountable.subtract(take);
  }
  const unfilled = accountable.isPositive() ? accountable : Decimal.ZERO;
  if (unfilled.isPositive()) {
    entries.push({
      reason: 'unfilled_exit',
      quantity: unfilled.toString(),
      plan_id: null,
    });
  }
  const dustTotal = split.dust.add(blockedTotal);
  return {
    q0: q0.toString(),
    sold_quantity: sold.toString(),
    remaining_quantity: remaining.toString(),
    dust_quantity: dustTotal.toString(),
    unfilled_exit_quantity: unfilled.toString(),
    reconciled: sold.add(remaining).equals(q0) && dustTotal.add(unfilled).equals(remaining),
    entries,
  };
}

function bestDirectionQuote(
  quotes: readonly EvaluatedExitQuote[],
  direction: BReplayDirection,
): EvaluatedExitQuote | null {
  let best: EvaluatedExitQuote | null = null;
  for (const candidate of quotes) {
    if (
      best === null ||
      (direction === 'long'
        ? candidate.price.compare(best.price) > 0
        : candidate.price.compare(best.price) < 0)
    ) {
      best = candidate;
    }
  }
  return best;
}

function executeExitPlan(input: {
  readonly fixture: StrategyBReplayFixture;
  readonly repository: TradeRepository;
  readonly position: PositionRow;
  readonly plan: BExitPlanRecord;
  readonly selected: EvaluatedExitQuote;
  readonly missing: Decimal;
  readonly closePosition: boolean;
  readonly belowMin: boolean;
  readonly eventTime: string;
  readonly index: number;
  readonly recordOrder: (clientOrderId: string) => void;
}): BExit {
  const {
    fixture,
    repository,
    position,
    plan,
    selected,
    missing,
    closePosition,
    belowMin,
    eventTime,
    index,
    recordOrder,
  } = input;
  const suffix = String(index).padStart(3, '0');
  const clientOrderId = `${fixture.sample_id}-exit-${plan.kind}-${suffix}`;
  const request: SandboxMatchRequest = {
    client_order_id: clientOrderId,
    instId: fixture.instrument.instId,
    side: position.direction === 'long' ? 'sell' : 'buy',
    order_type: 'market',
    quantity: missing.toString(),
    reference_price: selected.directionQuote,
    slippage_rate: selected.quote.slippage_rate,
    matched_at: eventTime,
    fill_plan: trimFillPlanToQuantity(
      selected.quote.fill_plan,
      missing,
      Decimal.parse(fixture.instrument.lot_size),
    ),
    liquidity: 'taker',
    reduce_only: true,
    close_position: closePosition,
  };
  const match = matchOrder(request, fixture.instrument);
  if (match.filled_quantity === Decimal.ZERO.toString()) {
    return {
      event_time: eventTime,
      kind: plan.kind,
      result: 'not_executed',
      order: match,
      detail: '退出报价未成交',
      reason: '退出报价未成交',
      plan_id: plan.plan_id,
      planned_quantity: missing.toString(),
      confirmed_quantity: Decimal.ZERO.toString(),
      reduce_only: true,
      close_position: closePosition,
      below_min_qty: belowMin,
      dust_quantity: Decimal.ZERO.toString(),
    };
  }
  recordOrder(clientOrderId);
  const result = new SandboxExecutor(repository).execute({
    scope: fixture.scope,
    intent_id: `${fixture.sample_id}-exit-intent-${plan.kind}-${suffix}`,
    client_order_id: request.client_order_id,
    instrument: fixture.instrument,
    request,
  });
  return {
    event_time: eventTime,
    kind: plan.kind,
    result: 'executed',
    order: result.match,
    detail: '退出已落库',
    reason: '退出已落库',
    plan_id: plan.plan_id,
    planned_quantity: missing.toString(),
    confirmed_quantity: result.match.filled_quantity,
    reduce_only: true,
    close_position: closePosition,
    below_min_qty: belowMin,
    dust_quantity: Decimal.ZERO.toString(),
  };
}

function makeSignalFromSetup(
  setup: BSetupInternal,
  triggerBar: BReplayCandle,
  triggerIndex: number,
  waitBarIndex: number,
  fixture: StrategyBReplayFixture,
): BSignal {
  const params = STRATEGY_B_RESEARCH_PARAMS_V01;
  const tick = Decimal.parse(fixture.instrument.tick_size);
  const atrOutcome = computeStrategyBIndicators({
    inst_id: fixture.instrument.instId,
    bar: '5m',
    target_open_time: triggerBar.open_time,
    candles: fixture.candles['5m'],
  });
  if (atrOutcome.status !== 'ok' || atrOutcome.point.atr14 === null) {
    throw new Error('触发 K 线 ATR(14,5m) 未定义');
  }
  const atrValue = Decimal.parse(toDecimalText(atrOutcome.point.atr14));
  const stopBuffer = atrValue
    .multiply(Decimal.parse(params.stop_atr_multiple))
    .roundToScale(8, 'half_up');
  const stopRaw =
    setup.direction === 'long'
      ? setup.extremePrice.subtract(stopBuffer)
      : setup.extremePrice.add(stopBuffer);
  const stopPrice = roundStopPrice(stopRaw, tick, setup.direction);
  const triggerClose = Decimal.parse(triggerBar.close);
  const limitPrice =
    setup.direction === 'long'
      ? buildBuyLimitPrice(triggerClose, tick)
      : buildSellLimitPrice(triggerClose, tick);
  const offsetSeconds = fixture.submit_offset_seconds ?? DEFAULT_SUBMIT_OFFSET_SECONDS;
  const submitMs =
    toEpochMs(triggerBar.close_time) +
    (Number.isFinite(offsetSeconds) ? offsetSeconds : DEFAULT_SUBMIT_OFFSET_SECONDS) * 1000;
  const submitTime = new Date(submitMs).toISOString();
  return {
    setup_confirm_time: setup.setupConfirmTime,
    trigger_open_time: triggerBar.open_time,
    trigger_close_time: triggerBar.close_time,
    trigger_index: triggerIndex,
    wait_bar_index: waitBarIndex,
    submit_time: submitTime,
    fill_time: null,
    direction: setup.direction,
    zone: setup.zone,
    previous_extreme: setup.previousExtreme,
    new_extreme: setup.newExtreme,
    macd_divergence: setup.macd,
    rsi_divergence: setup.rsiEvidence,
    volume_weakening: setup.volumeEvidence,
    signal_grade: setup.grade,
    fib_anchor_a: setup.anchorA.toString(),
    fib_anchor_b: setup.anchorB.toString(),
    fib_range: setup.range.toString(),
    fib_23_6: setup.threshold.toString(),
    fib_38_2: setup.fibFirst.toString(),
    fib_66_7: setup.fibFinal.toString(),
    trigger_threshold: setup.threshold.toString(),
    target_38_2: setup.targetFirst.toString(),
    target_66_7: setup.targetFinal.toString(),
    extreme_price: setup.extremePrice.toString(),
    swing_price: setup.extremePrice.toString(),
    close: triggerBar.close,
    atr_5m: atrValue.toString(),
    stop_buffer: stopBuffer.toString(),
    stop_raw: stopRaw.toString(),
    stop_price: stopPrice.toString(),
    limit_price: limitPrice.toString(),
    stop_distance_ratio: stopDistanceRatio(limitPrice, stopPrice).toString(),
  };
}

/**
 * 扫描 K 线形成 setup、等待/触发/失效；首次触发后锁定唯一信号。
 */
function scanStrategyB(fixture: StrategyBReplayFixture): BScanResult {
  const params = STRATEGY_B_RESEARCH_PARAMS_V01;
  const direction = fixture.direction;
  const tick = Decimal.parse(fixture.instrument.tick_size);
  const fiveClosed = sortClosedCandles(fixture.candles['5m']);
  const oneHourClosed = sortClosedCandles(fixture.candles['1h']);
  const oneDayClosed = sortClosedCandles(fixture.candles['1d']);

  const trace: string[] = [];
  const reasons = new Set<BDecisionReason>();
  const addReason = (reason: BDecisionReason): void => {
    reasons.add(reason);
  };
  const observableDetails: string[] = [];
  let usableIndicatorSeen = false;
  const recordObservable = (detail: string): void => {
    addReason('observable_only');
    observableDetails.push(detail);
    trace.push(`observable:${detail}`);
  };

  if (fiveClosed.length < 200 || oneHourClosed.length < 200) {
    recordObservable(
      `warmup_insufficient:5m=${fiveClosed.length}:1h=${oneHourClosed.length}:need=200`,
    );
  }

  const fiveIndicatorsCache = new Map<string, StrategyBIndicatorOutcome>();
  const oneHourIndicatorsCache = new Map<string, StrategyBIndicatorOutcome>();
  const indicatorsAt5m = (targetOpenTime: string): StrategyBIndicatorOutcome => {
    const cached = fiveIndicatorsCache.get(targetOpenTime);
    if (cached !== undefined) {
      return cached;
    }
    const outcome = computeStrategyBIndicators({
      inst_id: fixture.instrument.instId,
      bar: '5m',
      target_open_time: targetOpenTime,
      candles: fixture.candles['5m'],
    });
    fiveIndicatorsCache.set(targetOpenTime, outcome);
    if (outcome.status === 'observable_only') {
      recordObservable(`5m:${outcome.reason}:${targetOpenTime}`);
    } else {
      usableIndicatorSeen = true;
    }
    return outcome;
  };
  const indicatorsAt1h = (targetOpenTime: string): StrategyBIndicatorOutcome => {
    const cached = oneHourIndicatorsCache.get(targetOpenTime);
    if (cached !== undefined) {
      return cached;
    }
    const outcome = computeStrategyBIndicators({
      inst_id: fixture.instrument.instId,
      bar: '1h',
      target_open_time: targetOpenTime,
      candles: fixture.candles['1h'],
    });
    oneHourIndicatorsCache.set(targetOpenTime, outcome);
    if (outcome.status === 'observable_only') {
      recordObservable(`1h:${outcome.reason}:${targetOpenTime}`);
    } else {
      usableIndicatorSeen = true;
    }
    return outcome;
  };
  const latestClosed1hAsOf = (timeMs: number): BReplayCandle | undefined => {
    let latest: BReplayCandle | undefined;
    for (const candle of oneHourClosed) {
      if (toEpochMs(candle.close_time) <= timeMs) {
        latest = candle;
      } else {
        break;
      }
    }
    return latest;
  };
  const atr1hAt = (
    timeMs: number,
  ): { readonly atr: Decimal | null; readonly atr_1h: string | null } => {
    const bar = latestClosed1hAsOf(timeMs);
    if (bar === undefined) {
      return { atr: null, atr_1h: null };
    }
    const outcome = indicatorsAt1h(bar.open_time);
    if (outcome.status !== 'ok' || outcome.point.atr14 === null) {
      return { atr: null, atr_1h: null };
    }
    const atr = Decimal.parse(toDecimalText(outcome.point.atr14));
    return { atr, atr_1h: atr.toString() };
  };

  const oneHourSwings = detectConfirmedSwings(oneHourClosed, {
    left_bars: params.swing_left_bars,
    right_bars: params.swing_right_bars,
    strict: params.swing_strict,
  });
  const oneDaySwings = detectConfirmedSwings(oneDayClosed, {
    left_bars: params.swing_left_bars,
    right_bars: params.swing_right_bars,
    strict: params.swing_strict,
  });
  const fiveSwings = detectConfirmedSwings(fiveClosed, {
    left_bars: params.swing_left_bars,
    right_bars: params.swing_right_bars,
    strict: params.swing_strict,
  });
  const relevantSwingKind: 'low' | 'high' = direction === 'long' ? 'low' : 'high';
  const relevantFiveSwings = fiveSwings.filter(swing => swing.kind === relevantSwingKind);
  const swingByConfirm = new Map<number, BConfirmedSwing>();
  for (const swing of relevantFiveSwings) {
    swingByConfirm.set(swing.confirm_index, swing);
  }

  const listZoneCandidates = (
    extremeCenterCloseMs: number,
  ): BZoneCandidate[] => {
    const candidates: BZoneCandidate[] = [];
    const pushCandidate = (
      source: StrategyBKeyZoneSource,
      timeframe: '1h' | '1d',
      center: Decimal,
      sourceTime: string,
      confirmTime: string,
      availableAt: string,
      availableAtMs: number,
    ): void => {
      const atrOutcome = atr1hAt(availableAtMs);
      if (atrOutcome.atr === null || atrOutcome.atr_1h === null) {
        return;
      }
      const width = atrOutcome.atr
        .multiply(Decimal.parse(params.key_zone_width_atr_multiple))
        .roundToScale(8, 'half_up');
      const lower = center.subtract(width);
      const upper = center.add(width);
      const evidence: BZoneEvidence = {
        source,
        timeframe,
        source_time: sourceTime,
        confirm_time: confirmTime,
        available_at: availableAt,
        center_price: center.toString(),
        atr_1h: atrOutcome.atr_1h,
        lower: lower.toString(),
        upper: upper.toString(),
      };
      const stableKey = [
        evidence.source,
        evidence.timeframe,
        evidence.source_time,
        evidence.confirm_time,
        evidence.available_at,
        evidence.center_price,
        evidence.lower,
        evidence.upper,
      ].join('|');
      candidates.push({
        evidence,
        center,
        lower: Decimal.parse(evidence.lower),
        upper: Decimal.parse(evidence.upper),
        availableAtMs,
        stableKey,
      });
    };

    const swingSource: StrategyBKeyZoneSource =
      direction === 'long' ? 'confirmed_swing_low' : 'confirmed_swing_high';
    for (const swing of oneHourSwings) {
      if (swing.kind !== relevantSwingKind) {
        continue;
      }
      const confirmMs = toEpochMs(swing.confirm_time);
      if (confirmMs > extremeCenterCloseMs) {
        continue;
      }
      pushCandidate(
        swingSource,
        '1h',
        Decimal.parse(swing.price),
        swing.center_close_time,
        swing.confirm_time,
        swing.confirm_time,
        confirmMs,
      );
    }
    for (const swing of oneDaySwings) {
      if (swing.kind !== relevantSwingKind) {
        continue;
      }
      const confirmMs = toEpochMs(swing.confirm_time);
      if (confirmMs > extremeCenterCloseMs) {
        continue;
      }
      pushCandidate(
        swingSource,
        '1d',
        Decimal.parse(swing.price),
        swing.center_close_time,
        swing.confirm_time,
        swing.confirm_time,
        confirmMs,
      );
    }

    const currentDayStartMs = Math.floor(extremeCenterCloseMs / DAY_MS) * DAY_MS;
    const previousDay = oneDayClosed.find(
      candle =>
        toEpochMs(candle.open_time) === currentDayStartMs - DAY_MS &&
        toEpochMs(candle.close_time) === currentDayStartMs,
    );
    if (previousDay !== undefined) {
      const previousDaySource: StrategyBKeyZoneSource =
        direction === 'long' ? 'previous_utc_day_low' : 'previous_utc_day_high';
      const centerText = direction === 'long' ? previousDay.low : previousDay.high;
      pushCandidate(
        previousDaySource,
        '1d',
        Decimal.parse(centerText),
        previousDay.open_time,
        previousDay.close_time,
        previousDay.close_time,
        currentDayStartMs,
      );
    }
    return candidates;
  };

  const selectZone = (
    extreme: Decimal,
    extremeCenterCloseTime: string,
  ): {
    readonly selected: BZoneCandidate | null;
    readonly candidateCount: number;
  } => {
    const centerMs = toEpochMs(extremeCenterCloseTime);
    const candidates = listZoneCandidates(centerMs).filter(
      candidate => candidate.availableAtMs <= centerMs,
    );
    if (candidates.length === 0) {
      return { selected: null, candidateCount: 0 };
    }
    const matching = candidates.filter(
      candidate =>
        extreme.compare(candidate.lower) >= 0 && extreme.compare(candidate.upper) <= 0,
    );
    if (matching.length === 0) {
      return { selected: null, candidateCount: candidates.length };
    }
    const sorted = [...matching].sort((left, right) => {
      const distanceDiff = extreme
        .subtract(left.center)
        .abs()
        .compare(extreme.subtract(right.center).abs());
      if (distanceDiff !== 0) {
        return distanceDiff;
      }
      if (left.availableAtMs !== right.availableAtMs) {
        return right.availableAtMs - left.availableAtMs;
      }
      return left.stableKey < right.stableKey ? -1 : left.stableKey > right.stableKey ? 1 : 0;
    });
    return { selected: sorted[0] ?? null, candidateCount: candidates.length };
  };

  const extremeEvidence = (
    swing: BConfirmedSwing,
    point: BIndicatorPoint | null,
    volume: string | null,
  ): BExtremeEvidence => ({
    kind: swing.kind,
    center_open_time: swing.center_open_time,
    center_close_time: swing.center_close_time,
    confirm_time: swing.confirm_time,
    price: Decimal.parse(swing.price).toString(),
    dif: point?.dif ?? null,
    rsi: point?.rsi14 ?? null,
    volume,
  });

  const buildPriceConditions = (
    previous: BConfirmedSwing,
    current: BConfirmedSwing,
    previousPoint: BIndicatorPoint | null,
    currentPoint: BIndicatorPoint | null,
  ): {
    readonly priceCondition: boolean;
    readonly difCondition: boolean;
  } => {
    const previousPrice = Decimal.parse(previous.price);
    const currentPrice = Decimal.parse(current.price);
    const priceCondition =
      direction === 'long'
        ? currentPrice.compare(previousPrice) < 0
        : currentPrice.compare(previousPrice) > 0;
    const previousDif = previousPoint?.dif ?? null;
    const currentDif = currentPoint?.dif ?? null;
    const difCondition =
      previousDif !== null &&
      currentDif !== null &&
      (direction === 'long' ? currentDif > previousDif : currentDif < previousDif);
    return { priceCondition, difCondition };
  };

  const previousRelevant: BConfirmedSwing[] = [];
  let activeSetup: BSetupInternal | null = null;
  let triggeredSignal: BSignal | null = null;
  let lastInvalidation: BInvalidation | null = null;
  let sawInvalidation = false;

  for (let index = 0; index < fiveClosed.length; index += 1) {
    const bar = fiveClosed[index];
    if (bar === undefined) {
      continue;
    }
    let invalidatedThisBar = false;

    if (activeSetup !== null) {
      const waitBar = index - activeSetup.confirmIndex;
      if (waitBar >= 1 && waitBar <= params.wait_max_5m_bars) {
        const currentLow = Decimal.parse(bar.low);
        const currentHigh = Decimal.parse(bar.high);
        const currentClose = Decimal.parse(bar.close);
        const newExtremeHit =
          direction === 'long'
            ? currentLow.compare(activeSetup.extremePrice) < 0
            : currentHigh.compare(activeSetup.extremePrice) > 0;

        const atr = atr1hAt(toEpochMs(bar.close_time));
        let leftZoneHit = false;
        if (atr.atr === null) {
          recordObservable(`invalid_left_zone_atr_unavailable:${bar.close_time}`);
        } else {
          const leaveBuffer = atr.atr.multiply(
            Decimal.parse(params.invalidation_zone_leave_atr_multiple),
          );
          leftZoneHit =
            direction === 'long'
              ? currentClose.compare(activeSetup.zoneLower.subtract(leaveBuffer)) < 0
              : currentClose.compare(activeSetup.zoneUpper.add(leaveBuffer)) > 0;
        }

        if (newExtremeHit || leftZoneHit) {
          // 收盘离开关键区超过 1×ATR 时价格必然也已越出极值；该形态按
          // 「离开关键区」归类，仅影线越出极值但收盘仍在区内才归入再创新极值。
          const invalidationType: BInvalidationType = leftZoneHit
            ? 'invalidated_left_key_zone'
            : 'invalidated_new_extreme';
          const invalidation: BInvalidation = {
            type: invalidationType,
            time: bar.close_time,
            bar: bar.open_time,
            bar_index: index,
          };
          lastInvalidation = invalidation;
          sawInvalidation = true;
          invalidatedThisBar = true;
          addReason(invalidationType);
          trace.push(`invalidate:${invalidationType}:${bar.close_time}`);
          activeSetup = null;
        } else {
          const previousBar = index > 0 ? fiveClosed[index - 1] : undefined;
          let triggered = false;
          if (previousBar !== undefined) {
            const previousClose = Decimal.parse(previousBar.close);
            const crossed =
              direction === 'long'
                ? previousClose.compare(activeSetup.threshold) <= 0 &&
                  currentClose.compare(activeSetup.threshold) > 0
                : previousClose.compare(activeSetup.threshold) >= 0 &&
                  currentClose.compare(activeSetup.threshold) < 0;
            if (crossed) {
              const atrOutcome = indicatorsAt5m(bar.open_time);
              if (atrOutcome.status !== 'ok' || atrOutcome.point.atr14 === null) {
                recordObservable(`trigger_atr_unavailable:${bar.close_time}`);
              } else {
                const signal = makeSignalFromSetup(
                  activeSetup,
                  bar,
                  index,
                  waitBar,
                  fixture,
                );
                triggeredSignal = signal;
                triggered = true;
                addReason('triggered');
                trace.push(`signal:${signal.trigger_close_time}`);
              }
            }
          }
          if (triggered) {
            break;
          }
          if (waitBar === params.wait_max_5m_bars) {
            const invalidationType: BInvalidationType = 'invalidated_wait_timeout';
            lastInvalidation = {
              type: invalidationType,
              time: bar.close_time,
              bar: bar.open_time,
              bar_index: index,
            };
            sawInvalidation = true;
            invalidatedThisBar = true;
            addReason(invalidationType);
            trace.push(`invalidate:${invalidationType}:${bar.close_time}`);
            activeSetup = null;
          }
        }
      }
    }

    if (triggeredSignal !== null) {
      break;
    }

    const currentSwing = swingByConfirm.get(index);
    if (currentSwing !== undefined) {
      trace.push(
        `swing_confirm:5m:${currentSwing.kind}:${currentSwing.center_open_time}:${currentSwing.confirm_time}`,
      );
      const previousSwing =
        previousRelevant.length === 0 ? null : previousRelevant[previousRelevant.length - 1] ?? null;
      previousRelevant.push(currentSwing);

      if (previousSwing === null) {
        addReason('no_macd_divergence');
        trace.push(
          `divergence_${direction === 'long' ? 'bottom' : 'top'}:fail_closed:no_previous:${currentSwing.confirm_time}`,
        );
      } else {
        const currentExtremePrice = Decimal.parse(currentSwing.price);
        const zoneSelection = selectZone(currentExtremePrice, currentSwing.center_close_time);
        if (zoneSelection.selected === null) {
          addReason(
            zoneSelection.candidateCount === 0
              ? 'no_key_zone_touch'
              : 'no_confirmed_extreme_in_key_zone',
          );
          trace.push(`zone:none:${currentSwing.center_close_time}`);
        } else {
          const zone = zoneSelection.selected;
          trace.push(
            `zone:${zone.evidence.source}:${zone.evidence.timeframe}:${zone.evidence.source_time}:${zone.evidence.confirm_time}:${zone.evidence.available_at}:${zone.evidence.atr_1h}:${zone.evidence.lower}:${zone.evidence.center_price}:${zone.evidence.upper}`,
          );
          const currentOutcome = indicatorsAt5m(currentSwing.center_open_time);
          const previousOutcome = indicatorsAt5m(previousSwing.center_open_time);
          const currentPoint =
            currentOutcome.status === 'ok' ? currentOutcome.point : null;
          const previousPoint =
            previousOutcome.status === 'ok' ? previousOutcome.point : null;
          const conditions = buildPriceConditions(
            previousSwing,
            currentSwing,
            previousPoint,
            currentPoint,
          );
          if (
            currentPoint === null ||
            previousPoint === null ||
            currentPoint.dif === null ||
            previousPoint.dif === null
          ) {
            // fail closed：前一个极值 DIF 未定义不跳过它去找更早极值。
            addReason('no_macd_divergence');
            trace.push(
              `divergence_${direction === 'long' ? 'bottom' : 'top'}:fail_closed:dif_undefined:${currentSwing.confirm_time}`,
            );
          } else {
            const macdSatisfied = conditions.priceCondition && conditions.difCondition;
            const previousBarForVolume = fiveClosed[previousSwing.center_index];
            const currentBarForVolume = fiveClosed[currentSwing.center_index];
            const previousVolumeText =
              previousBarForVolume?.volume !== undefined && previousBarForVolume.volume.trim() !== ''
                ? previousBarForVolume.volume
                : null;
            const currentVolumeText =
              currentBarForVolume?.volume !== undefined && currentBarForVolume.volume.trim() !== ''
                ? currentBarForVolume.volume
                : null;

            const rsiSatisfied =
              previousPoint.rsi14 !== null &&
              currentPoint.rsi14 !== null &&
              conditions.priceCondition &&
              (direction === 'long'
                ? currentPoint.rsi14 > previousPoint.rsi14
                : currentPoint.rsi14 < previousPoint.rsi14);
            if (!rsiSatisfied) {
              addReason('rsi_divergence_absent');
            }

            const priorVolumes: string[] =
              currentSwing.center_index >= params.volume_lookback_bars
                ? fiveClosed
                    .slice(
                      currentSwing.center_index - params.volume_lookback_bars,
                      currentSwing.center_index,
                    )
                    .map(candle => candle.volume ?? '')
                : [];
            const volumeOutcome = evaluateVolumeWeakening({
              previous_volume: previousVolumeText ?? '',
              new_volume: currentVolumeText ?? '',
              prior_volumes: priorVolumes,
              median_ratio: params.volume_median_ratio,
            });
            if (volumeOutcome.status === 'observable_only') {
              recordObservable(`volume:${volumeOutcome.reason}:${currentSwing.confirm_time}`);
            }
            const volumeSatisfied = volumeOutcome.status === 'ok' && volumeOutcome.weaker;
            if (!volumeSatisfied) {
              addReason('volume_weakening_absent');
            }

            if (!macdSatisfied) {
              addReason('no_macd_divergence');
              trace.push(
                `divergence_${direction === 'long' ? 'bottom' : 'top'}:${String(currentPoint.dif)}:${String(previousPoint.dif)}:price=${String(conditions.priceCondition)}:dif=${String(conditions.difCondition)}:${currentSwing.confirm_time}`,
              );
            } else {
              const previousExtreme = extremeEvidence(
                previousSwing,
                previousPoint,
                previousVolumeText !== null ? Decimal.parse(previousVolumeText).toString() : null,
              );
              const newExtreme = extremeEvidence(
                currentSwing,
                currentPoint,
                currentVolumeText !== null ? Decimal.parse(currentVolumeText).toString() : null,
              );
              const macdEvidence: BMacdDivergenceEvidence = {
                direction: direction === 'long' ? 'bottom' : 'top',
                previous_extreme: previousExtreme,
                new_extreme: newExtreme,
                previous_price: previousExtreme.price,
                new_price: newExtreme.price,
                previous_dif: previousPoint.dif,
                new_dif: currentPoint.dif,
                price_condition: conditions.priceCondition,
                dif_condition: conditions.difCondition,
                satisfied: true,
              };
              const rsiEvidence: BRsiDivergenceEvidence = {
                direction: direction === 'long' ? 'bottom' : 'top',
                previous_rsi: previousPoint.rsi14,
                new_rsi: currentPoint.rsi14,
                satisfied: rsiSatisfied,
              };
              const volumeEvidence: BVolumeWeaknessEvidence = {
                lookback_bars: params.volume_lookback_bars,
                previous_volume: volumeOutcome.previous_volume ?? Decimal.ZERO.toString(),
                new_volume: volumeOutcome.new_volume ?? Decimal.ZERO.toString(),
                median_20: volumeOutcome.median,
                threshold_ratio: volumeOutcome.threshold_ratio ?? params.volume_median_ratio,
                threshold: volumeOutcome.threshold,
                satisfied: volumeSatisfied,
              };
              const grade: BSignalGrade = rsiSatisfied
                ? volumeSatisfied
                  ? 'macd_plus_rsi_volume'
                  : 'macd_plus_rsi'
                : volumeSatisfied
                  ? 'macd_plus_volume'
                  : 'macd_only';
              trace.push(
                `grade:${grade}:${currentSwing.confirm_time}`,
              );

              const startIndex = Math.min(previousSwing.center_index, currentSwing.center_index);
              const endIndex = Math.max(previousSwing.center_index, currentSwing.center_index);
              const intervalBars = fiveClosed.slice(startIndex, endIndex + 1);
              let anchorA: Decimal;
              let anchorB: Decimal;
              if (direction === 'long') {
                let highest = Decimal.parse(currentExtremePrice.toString());
                for (const intervalBar of intervalBars) {
                  const high = Decimal.parse(intervalBar.high);
                  if (high.compare(highest) > 0) {
                    highest = high;
                  }
                }
                anchorA = highest;
                anchorB = currentExtremePrice;
              } else {
                let lowest = Decimal.parse(currentExtremePrice.toString());
                for (const intervalBar of intervalBars) {
                  const low = Decimal.parse(intervalBar.low);
                  if (low.compare(lowest) < 0) {
                    lowest = low;
                  }
                }
                anchorA = lowest;
                anchorB = currentExtremePrice;
              }
              const range =
                direction === 'long'
                  ? anchorA.subtract(anchorB)
                  : anchorB.subtract(anchorA);
              const levelAt = (ratio: string): Decimal => {
                const fraction = Decimal.parse(ratio);
                return direction === 'long'
                  ? anchorB.add(fraction.multiply(range))
                  : anchorB.subtract(fraction.multiply(range));
              };
              const threshold = levelAt(params.fib_trigger_ratio);
              const fibFirst = levelAt(params.fib_first_target_ratio);
              const fibFinal = levelAt(params.fib_final_target_ratio);
              const targetFirst =
                direction === 'long' ? ceilToGrid(fibFirst, tick) : floorToGrid(fibFirst, tick);
              const targetFinal =
                direction === 'long' ? ceilToGrid(fibFinal, tick) : floorToGrid(fibFinal, tick);
              const setup: BSetupInternal = {
                direction,
                zone: zone.evidence,
                zoneLower: zone.lower,
                zoneUpper: zone.upper,
                previousSwing,
                newSwing: currentSwing,
                previousExtreme,
                newExtreme,
                macd: macdEvidence,
                rsiEvidence,
                volumeEvidence,
                grade,
                anchorA,
                anchorB,
                range,
                threshold,
                fibFirst,
                fibFinal,
                targetFirst,
                targetFinal,
                confirmIndex: currentSwing.confirm_index,
                setupConfirmTime: currentSwing.confirm_time,
                extremePrice: currentExtremePrice,
              };
              if (activeSetup !== null) {
                addReason('superseded_by_newer_setup');
                trace.push(`replace_setup:${currentSwing.confirm_time}`);
              }
              activeSetup = setup;
              addReason('waiting_trigger');
              trace.push(`setup_confirm:${currentSwing.confirm_time}`);
            }
          }
        }
      }
    }
    if (invalidatedThisBar) {
      // 历史失效保留在 trace / invalidation；同根可继续扫描新 setup。
    }
  }

  if (triggeredSignal !== null) {
    return {
      signal: triggeredSignal,
      invalidation: lastInvalidation,
      decisionReasons: [...reasons],
      trace,
      stateWhenNoSignal: 'waiting_trigger',
      observableOnly: false,
    };
  }
  const finalState: BReplayState =
    activeSetup !== null ? 'waiting_trigger' : sawInvalidation ? 'invalidated' : 'waiting_trigger';
  const observableOnly = observableDetails.length > 0 && !usableIndicatorSeen;
  if (activeSetup === null && sawInvalidation && lastInvalidation === null) {
    // 理论上不会发生；保持 deterministic fallback。
  }
  return {
    signal: null,
    invalidation: lastInvalidation,
    decisionReasons: [...reasons],
    trace,
    stateWhenNoSignal: finalState,
    observableOnly,
  };
}

/**
 * 策略 B v0.1 确定性回放入口。
 *
 * 同一夹具、同一快照、同一新库重复运行输出逐字节一致；不使用时钟/随机数，
 * 所有时间来自夹具 K 线与报价。
 */
export function replayStrategyBV01(fixture: StrategyBReplayFixture): StrategyBReplayOutput {
  const params = STRATEGY_B_RESEARCH_PARAMS_V01;
  const scan = scanStrategyB(fixture);
  const trace = [...scan.trace];
  const notRunReasons: string[] = [];

  if (scan.signal === null) {
    const observableNotRun = scan.observableOnly;
    if (observableNotRun) {
      notRunReasons.push('指标窗口不足或不可观察');
    }
    return {
      sample_id: fixture.sample_id,
      rule_version: STRATEGY_B_RULE_VERSION,
      semantics_version: STRATEGY_B_SEMANTICS_VERSION,
      snapshot_id: STRATEGY_B_SNAPSHOT_ID,
      parameter_status: STRATEGY_B_PARAMETER_STATUS,
      params,
      conclusion: observableNotRun ? 'NOT RUN' : 'PASS',
      state: scan.stateWhenNoSignal,
      signal: null,
      invalidation: scan.invalidation,
      decision_reasons: scan.decisionReasons,
      rejection_reason: null,
      entry: {
        order: null,
        sizing: null,
        quantity: null,
        average_price: null,
        protection: null,
        gate: null,
      },
      exits: [],
      same_bar_stop_first: false,
      trailing_moves: [],
      dust: emptyDustReport(),
      rule_trace: trace,
      not_run_reasons: notRunReasons,
      database_dump: dumpDatabase(fixture.database, fixture.scope),
    };
  }

  const triggerSignal = scan.signal;
  const repository = new TradeRepository(fixture.database, fixture.scope);
  const entryBlock =
    activeBlockAt(fixture, triggerSignal.trigger_close_time) ??
    activeBlockAt(fixture, triggerSignal.submit_time);
  const quote = quoteAtOrBefore(fixture.quotes, triggerSignal.submit_time);
  const traceWithSignal = [
    ...trace,
    `submit:${triggerSignal.submit_time}`,
  ];

  let rejectionReason: string | null = null;
  let entryOrder: SandboxMatchResult | null = null;
  let entrySizing: EntrySizingOutcome | null = null;
  let entryQuantity: string | null = null;
  let entryAveragePrice: string | null = null;
  let entryProtection: ReplayEntry['protection'] = null;
  let entryGate: RiskGateDecision | null = null;
  let entryNotRunState: BReplayState | null = null;
  let newEntryExecuted = false;

  if (
    toEpochMs(triggerSignal.submit_time) - toEpochMs(triggerSignal.trigger_close_time) >=
    CLOSE_TIME_OFFSET_MS
  ) {
    rejectionReason = 'intent_expired';
    traceWithSignal.push(`entry_reject:intent_expired:${triggerSignal.submit_time}`);
  } else if (entryBlock !== undefined) {
    rejectionReason = 'time_window_blocked';
    traceWithSignal.push(`blocked:${entryBlock.reason}:${triggerSignal.submit_time}`);
    traceWithSignal.push(`entry_reject:time_window_blocked:${triggerSignal.submit_time}`);
  } else {
    const preEntryReport = recoverAfterRestart(fixture.database, fixture.scope);
    const preEntryUncovered = preEntryReport.positions.find(item =>
      Decimal.parse(item.uncovered_quantity).isPositive(),
    );
    const occupancy = readSameCoinOccupancy(
      fixture.database,
      fixture.scope,
      deriveBaseCcy(fixture.instrument.instId),
    );
    if (preEntryUncovered !== undefined) {
      const gate = new TradingArmGate(fixture.scope);
      const decision = gate.evaluate(preEntryReport, 'increase_risk');
      rejectionReason = decision.reason_code;
      entryProtection = {
        state: 'unconfirmed',
        covered_quantity: preEntryUncovered.covered_quantity,
        uncovered_quantity: preEntryUncovered.uncovered_quantity,
        reason_code: 'protection_unconfirmed',
      };
      entryGate = decision;
      traceWithSignal.push('protection_unconfirmed:blocked_before_entry');
      traceWithSignal.push(
        `entry_reject:${rejectionReason ?? 'protection_unconfirmed'}:${triggerSignal.submit_time}`,
      );
    } else if (occupancy.occupied) {
      rejectionReason = 'duplicate_intent';
      traceWithSignal.push(`occupancy:occupied:${occupancy.base_ccy}`);
      traceWithSignal.push(`entry_reject:duplicate_intent:${triggerSignal.submit_time}`);
    } else if (quote === undefined) {
      notRunReasons.push(`缺少提交时点报价:${triggerSignal.submit_time}`);
      entryNotRunState = 'triggered';
      traceWithSignal.push(`entry_quote_missing:${triggerSignal.submit_time}`);
    } else {
      const quoteAge = toEpochMs(triggerSignal.submit_time) - toEpochMs(quote.event_time);
      if (quoteAge > QUOTE_MAX_AGE_MS || quoteAge < 0) {
        rejectionReason = 'stale_market_data';
        traceWithSignal.push(`entry_reject:stale_market_data:${triggerSignal.submit_time}`);
      } else {
        const requiredField = fixture.direction === 'long' ? 'ask' : 'bid';
        const executable = fixture.direction === 'long' ? quote.ask : quote.bid;
        if (executable === undefined || executable.trim() === '') {
          notRunReasons.push(
            `缺少入场可成交方向报价(${requiredField}):${quote.event_time}`,
          );
          entryNotRunState = 'triggered';
          traceWithSignal.push(
            `entry_quote_missing_${requiredField}:${quote.event_time}`,
          );
        } else {
          const tick = Decimal.parse(fixture.instrument.tick_size);
          const close = Decimal.parse(triggerSignal.close);
          const limit =
            fixture.direction === 'long'
              ? buildBuyLimitPrice(close, tick)
              : buildSellLimitPrice(close, tick);
          const outsideLimit =
            fixture.direction === 'long'
              ? Decimal.parse(executable).compare(limit) > 0
              : Decimal.parse(executable).compare(limit) < 0;
          if (outsideLimit) {
            rejectionReason = 'exchange_rejected';
            traceWithSignal.push(`entry_reject:exchange_rejected:${triggerSignal.submit_time}`);
          } else {
            const sizingRequest: EntrySizingRequest = {
              ...fixture.sizing,
              side: fixture.direction === 'long' ? 'long' : 'short',
              product: fixture.sizing.product,
              plan_price: limit.toString(),
              stop_price: triggerSignal.stop_price,
              tick_size: fixture.instrument.tick_size,
              lot_size: fixture.instrument.lot_size,
              min_qty: fixture.instrument.min_qty,
              single_trade_risk_rate: params.default_risk_per_trade_rate,
              max_holding_hours: fixture.sizing.max_holding_hours ?? 24,
            };
            const sizing = planEntry(sizingRequest);
            entrySizing = sizing;
            if (!sizing.ok) {
              rejectionReason = sizing.reason_code;
              traceWithSignal.push(
                `entry_reject:${sizing.reason_code}:${triggerSignal.submit_time}`,
              );
            } else {
              const clientOrderId = `${fixture.sample_id}-entry`;
              const intentId = `${fixture.sample_id}-intent`;
              const request: SandboxMatchRequest = {
                client_order_id: clientOrderId,
                instId: fixture.instrument.instId,
                side: fixture.direction === 'long' ? 'buy' : 'sell',
                order_type: 'limit',
                limit_price: limit.toString(),
                quantity: sizing.quantity,
                reference_price: executable,
                slippage_rate: quote.slippage_rate,
                matched_at: triggerSignal.submit_time,
                fill_plan: quote.fill_plan,
                liquidity: 'taker',
              };
              // 先写入策略 B 的意图 payload；SandboxExecutor 的 ensureOrderIntent 为
              // ON CONFLICT DO NOTHING，因此后续执行不会覆盖策略版本与来源。
              repository.ensureOrderIntent(
                fixture.scope,
                intentId,
                JSON.stringify({
                  strategy_version: STRATEGY_B_RULE_VERSION,
                  source: 'strategy_b',
                  sample_id: fixture.sample_id,
                  client_order_id: clientOrderId,
                  instId: fixture.instrument.instId,
                  side: request.side,
                  order_type: 'limit',
                  reduce_only: false,
                  plan_price: limit.toString(),
                  stop_price: triggerSignal.stop_price,
                }),
                triggerSignal.submit_time,
              );
              const entryResult = new SandboxExecutor(repository).execute({
                scope: fixture.scope,
                intent_id: intentId,
                client_order_id: clientOrderId,
                instrument: fixture.instrument,
                request,
                intentSource: 'strategy_b',
              });
              entryOrder = entryResult.match;
              newEntryExecuted = Decimal.parse(entryResult.match.filled_quantity).isPositive();
              entryQuantity = newEntryExecuted ? entryResult.match.filled_quantity : null;
              entryAveragePrice = entryResult.match.average_price;
              traceWithSignal.push(
                `entry_order:${entryResult.match.order_state}:${entryResult.match.filled_quantity}`,
              );
              const enteredPosition = repository.findPositionByInstrument(
                fixture.scope,
                fixture.instrument.instId,
                'strategy',
              );
              if (!newEntryExecuted) {
                notRunReasons.push(
                  `入场订单未成交:${entryResult.match.order_state}:${triggerSignal.submit_time}`,
                );
                entryNotRunState = 'triggered';
                traceWithSignal.push(
                  `entry_unfilled:${entryResult.match.order_state}:${triggerSignal.submit_time}`,
                );
              } else {
                if (enteredPosition !== undefined && !fixture.protection_unconfirmed) {
                  const manager = new ProtectionManager(
                    repository,
                    createSqlProtectionEvidence(fixture.database),
                  );
                  manager.ensure({
                    scope: fixture.scope,
                    position: enteredPosition,
                    kind: 'stop_loss' satisfies ProtectionKind,
                    trigger_price: triggerSignal.stop_price,
                    now: triggerSignal.submit_time,
                    // 审计上下文：策略 B 显式给出操作者；请求标识缺失，
                    // 按 G6 用该持仓开仓订单的已建立意图标识兜底。
                    audit: {
                      actor: 'strategy_b',
                      intent_id:
                        protectionIntentId(repository, fixture.scope, enteredPosition.position_id) ??
                        undefined,
                    },
                  });
                }
                if (enteredPosition !== undefined) {
                  const gated = gateFor(
                    fixture.database,
                    fixture,
                    enteredPosition,
                    fixture.protection_unconfirmed === true,
                  );
                  entryProtection = gated.protection;
                  entryGate = gated.gate;
                  if (fixture.restart_after_entry) {
                    traceWithSignal.push(`restart:${gated.report.new_risk_reason_code}`);
                  }
                  if (!gated.gate.allowed) {
                    if (gated.gate.reason_code !== null) {
                      rejectionReason = gated.gate.reason_code;
                    }
                    if (
                      gated.protection?.reason_code === 'protection_unconfirmed' ||
                      gated.protection?.uncovered_quantity !== '0.00000000'
                    ) {
                      traceWithSignal.push('protection_unconfirmed:blocked_after_entry');
                      notRunReasons.push('保护未确认或入场回报未对清');
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const signal: BSignal =
    newEntryExecuted && entryOrder !== null
      ? { ...triggerSignal, fill_time: entryOrder.matched_at }
      : { ...triggerSignal, fill_time: null };

  const exits: BExit[] = [];
  const trailingMoves: BTrailingMove[] = [];
  let sameBarStopFirst = false;
  let managedPosition = false;
  let processedExitEvent = false;
  let exitBookForDust: StrategyBExitBook | null = null;
  let q0ForDust = Decimal.ZERO;
  let dustReport: BDustReport = emptyDustReport();
  let currentPosition = repository.findPositionByInstrument(
    fixture.scope,
    fixture.instrument.instId,
    'strategy',
  );
  let lastEventTime = signal.submit_time;
  let sawObservableDuringExit = false;

  const entryPositionOpen =
    currentPosition !== undefined &&
    currentPosition.state !== 'closed' &&
    Decimal.parse(currentPosition.quantity).isPositive();
  const initialActiveProtection =
    !entryPositionOpen || currentPosition === undefined
      ? null
      : newEntryExecuted
        ? entryProtection
        : gateFor(
            fixture.database,
            fixture,
            currentPosition,
            fixture.protection_unconfirmed === true,
          ).protection;
  const exitEvidence = createSqlProtectionEvidence(fixture.database);
  const instrumentFills = exitEvidence
    .listFills(fixture.scope)
    .filter(fill => fill.instId === fixture.instrument.instId);
  const instrumentOrders = exitEvidence
    .listOrders(fixture.scope)
    .filter(order => order.instId === fixture.instrument.instId);
  const instrumentReconciliation = reconcileFills(instrumentFills, instrumentOrders);
  const unreconciledQuantity = instrumentReconciliation.unreconciled.reduce(
    (sum, fill) => sum.add(Decimal.parse(fill.quantity)),
    Decimal.ZERO,
  );
  const reconciliationBlocked =
    entryPositionOpen && unreconciledQuantity.isPositive();
  if (entryPositionOpen && unreconciledQuantity.isPositive()) {
    notRunReasons.push(`成交回报未对清:${fixture.instrument.instId}`);
    traceWithSignal.push(`exit_unreconciled_setup:${fixture.instrument.instId}`);
  }
  const reconciledFillReplay = replayFills(instrumentReconciliation.reconciled);

  if (
    newEntryExecuted &&
    entryPositionOpen &&
    currentPosition !== undefined &&
    initialActiveProtection !== null &&
    initialActiveProtection.uncovered_quantity === '0.00000000' &&
    !reconciliationBlocked
  ) {
    managedPosition = true;
    const positionDirection: BReplayDirection =
      currentPosition.direction === 'short' ? 'short' : 'long';
    const manager = new ProtectionManager(repository, exitEvidence);
    const stopAssessment = manager.assess(
      fixture.scope,
      currentPosition,
      'stop_loss' satisfies ProtectionKind,
    );
    const activeStopRow = exitEvidence
      .listProtections(fixture.scope)
      .find(
        row =>
          row.protection_id === stopAssessment.protection_id && row.state === 'active',
      );
    let currentStop = Decimal.parse(activeStopRow?.trigger_price ?? signal.stop_price);
    const initialStop = currentStop;
    let stopTightened = false;
    const actualAveragePriceText =
      newEntryExecuted && entryOrder !== null && entryOrder.average_price !== null
        ? entryOrder.average_price
        : currentPosition.average_entry_price;
    const actualAveragePrice = Decimal.parse(actualAveragePriceText);
    const sizingForRTrade =
      newEntryExecuted && entrySizing !== null && entrySizing.ok ? entrySizing : null;
    const initialStopForRTrade =
      sizingForRTrade === null ? initialStop : Decimal.parse(sizingForRTrade.stop_price);
    const fundingTerms = resolveFundingTerms(fixture, sizingForRTrade);
    const takerFeeRate = Decimal.parse(fixture.instrument.taker_fee_rate);
    const rTradeInput = {
      actual_average_price: actualAveragePrice,
      initial_stop_price: initialStopForRTrade,
      taker_fee_rate: takerFeeRate,
      product: fixture.sizing.product,
      funding_rate: fundingTerms.rate,
      funding_settlements: fundingTerms.settlements,
    };
    const rTrade = computeRTrade(rTradeInput);
    const tickSize = Decimal.parse(fixture.instrument.tick_size);
    const lotSize = Decimal.parse(fixture.instrument.lot_size);
    const minQty = Decimal.parse(fixture.instrument.min_qty);
    const fillTimeMs =
      entryOrder !== null ? toEpochMs(entryOrder.matched_at) : toEpochMs(currentPosition.opened_at);
    const openedAtMs = toEpochMs(currentPosition.opened_at);
    const q0FromFills = Decimal.parse(reconciledFillReplay.entry_quantity);
    const q0 =
      newEntryExecuted && entryQuantity !== null
        ? Decimal.parse(entryQuantity)
        : q0FromFills.isPositive()
          ? q0FromFills
          : Decimal.parse(currentPosition.quantity);
    const exitBook = new StrategyBExitBook({
      q0,
      lot_size: fixture.instrument.lot_size,
      min_qty: fixture.instrument.min_qty,
      sample_id: fixture.sample_id,
    });
    exitBookForDust = exitBook;
    q0ForDust = q0;
    const positionIdForExit = currentPosition.position_id;
    let lastFillPrice =
      reconciledFillReplay.last_fill_price !== null
        ? Decimal.parse(reconciledFillReplay.last_fill_price)
        : actualAveragePrice;

    const syncPlanRow = (
      plan: BExitPlanRecord,
      now: string,
      overrideStop: Decimal = currentStop,
    ): void => {
      const targetPrice =
        plan.kind === 'first_target_38_2'
          ? signal?.target_38_2 ?? overrideStop.toString()
          : plan.kind === 'final_target_66_7'
            ? signal?.target_66_7 ?? overrideStop.toString()
            : overrideStop.toString();
      const plannedFraction =
        plan.kind === 'first_target_38_2' ? params.first_target_reduce_fraction : '1';
      repository.upsertExitPlan(fixture.scope, {
        mode: fixture.scope.mode,
        account_id: fixture.scope.account_id,
        exit_plan_id: plan.plan_id,
        position_id: positionIdForExit,
        state: plan.state,
        target_price: targetPrice,
        planned_fraction: plannedFraction,
        time_limit_at: null,
        created_at: signal?.submit_time ?? lastEventTime,
        updated_at: now,
      });
    };
    const syncAllPlans = (now: string): void => {
      const half = exitBook.half;
      if (half !== null) {
        syncPlanRow(half, now);
      }
      const full = exitBook.full;
      if (full !== null) {
        syncPlanRow(full, now);
      }
    };
    const reconcileExitBook = (now: string): void => {
      exitBook.reconcile(exitEvidence.listFills(fixture.scope), exitEvidence.listOrders(fixture.scope));
      syncAllPlans(now);
    };

    const settleAfterExit = (
      exit: BExit,
      riskExit: boolean,
      now: string,
    ): boolean => {
      if (exit.result !== 'executed') {
        return false;
      }
      if (exit.order !== null && exit.order.average_price !== null) {
        lastFillPrice = Decimal.parse(exit.order.average_price);
      }
      const reloaded = repository.findPositionByInstrument(
        fixture.scope,
        fixture.instrument.instId,
        'strategy',
      );
      if (
        reloaded === undefined ||
        reloaded.state === 'closed' ||
        !Decimal.parse(reloaded.quantity).isPositive()
      ) {
        manager.retire({
          scope: fixture.scope,
          position_id: positionIdForExit,
          kind: 'stop_loss' satisfies ProtectionKind,
          to: riskExit ? 'triggered' : 'canceled',
          now,
          audit: {
            actor: 'strategy_b',
            intent_id:
              protectionIntentId(repository, fixture.scope, positionIdForExit) ?? undefined,
          },
        });
        currentPosition = reloaded;
        reconcileExitBook(now);
        return true;
      }
      currentPosition = reloaded;
      const ensured = manager.ensure({
        scope: fixture.scope,
        position: reloaded,
        kind: 'stop_loss' satisfies ProtectionKind,
        trigger_price: currentStop.toString(),
        now,
        audit: {
          actor: 'strategy_b',
          intent_id:
            protectionIntentId(repository, fixture.scope, reloaded.position_id) ?? undefined,
        },
      });
      if (Decimal.parse(ensured.trigger_price).isPositive()) {
        currentStop = Decimal.parse(ensured.trigger_price);
      }
      reconcileExitBook(now);
      return false;
    };

    const applyTrailingCandidate = (
      eventTime: string,
      source: 'fee_breakeven' | 'confirmed_swing',
      candidate: Decimal,
      meta: {
        readonly swingCenterOpenTime: string | null;
        readonly swingConfirmTime: string | null;
        readonly atr5m: string | null;
      },
    ): void => {
      const previousStop = currentStop;
      const correctSide =
        positionDirection === 'long'
          ? candidate.compare(lastFillPrice) < 0
          : candidate.compare(lastFillPrice) > 0;
      if (!candidate.isPositive() || !correctSide) {
        const decision = !candidate.isPositive() ? 'rejected_invalid_price' : 'rejected_wrong_side';
        trailingMoves.push({
          event_time: eventTime,
          source,
          candidate_price: candidate.toString(),
          previous_stop: previousStop.toString(),
          decision,
          applied: false,
          trigger_price: previousStop.toString(),
          reason: decision,
          swing_center_open_time: meta.swingCenterOpenTime,
          swing_confirm_time: meta.swingConfirmTime,
          atr_5m: meta.atr5m,
        });
        traceWithSignal.push(`tighten:${positionDirection}:${decision}:${source}:${eventTime}`);
        return;
      }
      const outcome = manager.tighten({
        scope: fixture.scope,
        position_id: positionIdForExit,
        kind: 'stop_loss',
        direction: positionDirection,
        candidate_trigger_price: candidate.toString(),
        now: eventTime,
        audit: {
          actor: 'strategy_b',
          intent_id:
            protectionIntentId(repository, fixture.scope, positionIdForExit) ?? undefined,
        },
      });
      const applied = outcome.applied;
      if (applied && outcome.trigger_price !== null) {
        currentStop = Decimal.parse(outcome.trigger_price);
        stopTightened = true;
      }
      trailingMoves.push({
        event_time: eventTime,
        source,
        candidate_price: candidate.toString(),
        previous_stop: previousStop.toString(),
        decision: outcome.decision,
        applied,
        trigger_price: outcome.trigger_price ?? previousStop.toString(),
        reason: outcome.decision,
        swing_center_open_time: meta.swingCenterOpenTime,
        swing_confirm_time: meta.swingConfirmTime,
        atr_5m: meta.atr5m,
      });
      traceWithSignal.push(
        `tighten:${positionDirection}:${outcome.decision}:${source}:${eventTime}`,
      );
    };

    const tightenAfterHalf = (eventTime: string): void => {
      const half = exitBook.half;
      if (
        half === null ||
        half.state !== 'completed' ||
        !params.breakeven_after_first_target
      ) {
        return;
      }
      const breakeven = feeBreakevenPrice(
        positionDirection,
        actualAveragePrice,
        rTrade,
        tickSize,
      );
      applyTrailingCandidate(eventTime, 'fee_breakeven', breakeven, {
        swingCenterOpenTime: null,
        swingConfirmTime: null,
        atr5m: null,
      });

      const eventMs = toEpochMs(eventTime);
      const exitFiveClosed = sortClosedCandles(fixture.candles['5m']);
      const trailingSwingKind: 'low' | 'high' = positionDirection === 'long' ? 'low' : 'high';
      const exitRelevantSwings = detectConfirmedSwings(exitFiveClosed, {
        left_bars: params.swing_left_bars,
        right_bars: params.swing_right_bars,
        strict: params.swing_strict,
      }).filter(swing => swing.kind === trailingSwingKind);
      let latestSwing: BConfirmedSwing | null = null;
      for (const swing of exitRelevantSwings) {
        if (toEpochMs(swing.center_open_time) < fillTimeMs) {
          continue;
        }
        if (toEpochMs(swing.confirm_time) > eventMs) {
          continue;
        }
        if (
          latestSwing === null ||
          toEpochMs(swing.confirm_time) > toEpochMs(latestSwing.confirm_time) ||
          (toEpochMs(swing.confirm_time) === toEpochMs(latestSwing.confirm_time) &&
            swing.center_index > latestSwing.center_index)
        ) {
          latestSwing = swing;
        }
      }
      if (latestSwing === null) {
        return;
      }
      const confirmBar = exitFiveClosed[latestSwing.confirm_index];
      if (confirmBar === undefined) {
        return;
      }
      const atrOutcome = computeStrategyBIndicators({
        inst_id: fixture.instrument.instId,
        bar: '5m',
        target_open_time: confirmBar.open_time,
        candles: fixture.candles['5m'],
      });
      if (atrOutcome.status !== 'ok' || atrOutcome.point.atr14 === null) {
        sawObservableDuringExit = true;
        notRunReasons.push(`移动止盈指标不可观察:${latestSwing.confirm_time}`);
        trailingMoves.push({
          event_time: eventTime,
          source: 'confirmed_swing',
          candidate_price: Decimal.ZERO.toString(),
          previous_stop: currentStop.toString(),
          decision: 'observable_only',
          applied: false,
          trigger_price: currentStop.toString(),
          reason: 'observable_only',
          swing_center_open_time: latestSwing.center_open_time,
          swing_confirm_time: latestSwing.confirm_time,
          atr_5m: null,
        });
        return;
      }
      const atr5m = Decimal.parse(toDecimalText(atrOutcome.point.atr14));
      const buffer = atr5m
        .multiply(Decimal.parse(params.trailing_atr_multiple))
        .roundToScale(8, 'half_up');
      const centerPrice = Decimal.parse(latestSwing.price);
      const rawCandidate =
        positionDirection === 'long' ? centerPrice.subtract(buffer) : centerPrice.add(buffer);
      const rounded = roundStopPrice(rawCandidate, tickSize, positionDirection);
      applyTrailingCandidate(eventTime, 'confirmed_swing', rounded, {
        swingCenterOpenTime: latestSwing.center_open_time,
        swingConfirmTime: latestSwing.confirm_time,
        atr5m: atr5m.toString(),
      });
    };

    const postFillQuotes = sortedQuotes(fixture.quotes).filter(item =>
      newEntryExecuted
        ? toEpochMs(item.event_time) > fillTimeMs
        : toEpochMs(item.event_time) >= openedAtMs,
    );
    const quoteGroups: { readonly eventTime: string; readonly quotes: ReplayQuote[] }[] = [];
    for (const item of postFillQuotes) {
      const lastGroup = quoteGroups[quoteGroups.length - 1];
      if (
        lastGroup !== undefined &&
        toEpochMs(lastGroup.eventTime) === toEpochMs(item.event_time)
      ) {
        lastGroup.quotes.push(item);
      } else {
        quoteGroups.push({ eventTime: item.event_time, quotes: [item] });
      }
    }

    for (const group of quoteGroups) {
      const groupEventTime = group.eventTime;
      lastEventTime = groupEventTime;
      const quoteBlock = activeBlockAt(fixture, groupEventTime);
      if (quoteBlock !== undefined) {
        traceWithSignal.push(`block_allows_exit:${quoteBlock.reason}:${groupEventTime}`);
      }
      const requiredExitField = positionDirection === 'long' ? 'bid' : 'ask';
      const evaluatedQuotes: EvaluatedExitQuote[] = [];
      let missingQuoteTime: string | null = null;
      for (const candidateQuote of group.quotes) {
        const rawDirectionQuote =
          positionDirection === 'long' ? candidateQuote.bid : candidateQuote.ask;
        if (rawDirectionQuote === undefined || rawDirectionQuote.trim() === '') {
          missingQuoteTime = candidateQuote.event_time;
          break;
        }
        evaluatedQuotes.push({
          quote: candidateQuote,
          directionQuote: rawDirectionQuote,
          price: Decimal.parse(rawDirectionQuote),
        });
      }
      if (missingQuoteTime !== null) {
        notRunReasons.push(
          `缺少退出可成交方向报价(${requiredExitField}):${missingQuoteTime}`,
        );
        traceWithSignal.push(
          `exit_quote_missing_${requiredExitField}:${missingQuoteTime}`,
        );
        break;
      }
      processedExitEvent = true;
      reconcileExitBook(groupEventTime);
      currentPosition = repository.findPositionByInstrument(
        fixture.scope,
        fixture.instrument.instId,
        'strategy',
      );
      if (
        currentPosition === undefined ||
        currentPosition.state === 'closed' ||
        !Decimal.parse(currentPosition.quantity).isPositive()
      ) {
        break;
      }
      const remaining = Decimal.parse(currentPosition.quantity);
      const unreconciledPlan =
        exitBook.full !== null &&
        Decimal.parse(exitBook.full.unreconciled_quantity).isPositive()
          ? exitBook.full
          : exitBook.half !== null &&
              Decimal.parse(exitBook.half.unreconciled_quantity).isPositive()
            ? exitBook.half
            : null;
      if (unreconciledPlan !== null) {
        notRunReasons.push(
          `退出成交回报未对清:${unreconciledPlan.kind}:${groupEventTime}`,
        );
        traceWithSignal.push(
          `exit_unreconciled:${unreconciledPlan.kind}:${groupEventTime}`,
        );
        break;
      }

      // 每次报价事件顺序：1. 38.2% 半仓确认完成后先收紧止损。
      tightenAfterHalf(groupEventTime);

      const stopCandidates = evaluatedQuotes
        .filter(item =>
          positionDirection === 'long'
            ? item.price.compare(currentStop) <= 0
            : item.price.compare(currentStop) >= 0,
        )
        .sort((left, right) =>
          positionDirection === 'long'
            ? left.price.compare(right.price)
            : right.price.compare(left.price),
        );
      const targetFirst = Decimal.parse(signal.target_38_2);
      const targetFinal = Decimal.parse(signal.target_66_7);
      const oneCandidates = evaluatedQuotes.filter(item =>
        positionDirection === 'long'
          ? item.price.compare(targetFirst) >= 0
          : item.price.compare(targetFirst) <= 0,
      );
      const threeCandidates = evaluatedQuotes.filter(item =>
        positionDirection === 'long'
          ? item.price.compare(targetFinal) >= 0
          : item.price.compare(targetFinal) <= 0,
      );
      const stopCandidate = stopCandidates[0];
      const oneCandidate = bestDirectionQuote(oneCandidates, positionDirection);
      const threeCandidate = bestDirectionQuote(threeCandidates, positionDirection);
      const stopHit = stopCandidate !== undefined;
      const oneHit = oneCandidate !== null;
      const threeHit = threeCandidate !== null;

      const activeFull = exitBook.full;
      if (activeFull !== null) {
        if (activeFull.state !== 'active') {
          break;
        }
        if (Decimal.parse(activeFull.unreconciled_quantity).isPositive()) {
          notRunReasons.push(`退出成交回报未对清:${activeFull.kind}:${groupEventTime}`);
          traceWithSignal.push(`exit_unreconciled:${activeFull.kind}:${groupEventTime}`);
          break;
        }
        const selected = bestDirectionQuote(evaluatedQuotes, positionDirection);
        if (selected === null) {
          notRunReasons.push(`缺少可成交方向报价:${groupEventTime}`);
          break;
        }
        const info = exitBook.missingQuantity(activeFull.plan_id, remaining);
        if (info.blocked) {
          const blocked = exitBook.full;
          if (blocked !== null) {
            exits.push(blockedExitPlan(blocked, groupEventTime, '全平余量低于最小量或交易单位'));
            syncPlanRow(blocked, groupEventTime);
          }
          notRunReasons.push(`退出计划被最小量挡住:${activeFull.kind}:${groupEventTime}`);
          break;
        }
        if (!info.missing.isPositive()) {
          syncAllPlans(groupEventTime);
          break;
        }
        const exit = executeExitPlan({
          fixture,
          repository,
          position: currentPosition,
          plan: activeFull,
          selected,
          missing: info.missing,
          closePosition: info.close_position,
          belowMin: info.missing.compare(minQty) < 0,
          eventTime: groupEventTime,
          index: exits.length,
          recordOrder: clientOrderId =>
            exitBook.recordOrderAttempt(activeFull.plan_id, clientOrderId),
        });
        exits.push(exit);
        syncAllPlans(groupEventTime);
        if (exit.result === 'not_executed') {
          notRunReasons.push(`退出报价未成交:${activeFull.kind}:${groupEventTime}`);
          continue;
        }
        const riskExit = activeFull.kind === 'stop_loss' || activeFull.kind === 'trailing_stop';
        if (settleAfterExit(exit, riskExit, groupEventTime)) {
          break;
        }
        continue;
      }

      if (stopHit && stopCandidate !== undefined) {
        sameBarStopFirst = threeHit || oneHit;
        if (sameBarStopFirst) {
          traceWithSignal.push(`same_bar_stop_first:${groupEventTime}`);
        }
        const kind: Exclude<BExitKind, 'first_target_38_2'> = stopTightened
          ? 'trailing_stop'
          : 'stop_loss';
        const plan = exitBook.beginFull(kind, remaining);
        syncPlanRow(plan, groupEventTime);
        if (plan.state === 'canceled') {
          exits.push(blockedExitPlan(plan, groupEventTime, '可平余量低于最小量或交易单位'));
          notRunReasons.push(`风险退出被最小量挡住:${groupEventTime}`);
          break;
        }
        const info = exitBook.missingQuantity(plan.plan_id, remaining);
        if (info.blocked) {
          const blocked = exitBook.full;
          if (blocked !== null) {
            exits.push(blockedExitPlan(blocked, groupEventTime, '风险退出余量低于最小量'));
            syncPlanRow(blocked, groupEventTime);
          }
          notRunReasons.push(`风险退出被最小量挡住:${groupEventTime}`);
          break;
        }
        if (info.missing.isPositive()) {
          const exit = executeExitPlan({
            fixture,
            repository,
            position: currentPosition,
            plan,
            selected: stopCandidate,
            missing: info.missing,
            closePosition: info.close_position,
            belowMin: info.missing.compare(minQty) < 0,
            eventTime: groupEventTime,
            index: exits.length,
            recordOrder: clientOrderId =>
              exitBook.recordOrderAttempt(plan.plan_id, clientOrderId),
          });
          exits.push(exit);
          syncAllPlans(groupEventTime);
          if (exit.result === 'not_executed') {
            notRunReasons.push(`退出报价未成交:${kind}:${groupEventTime}`);
          } else if (settleAfterExit(exit, true, groupEventTime)) {
            break;
          }
        }
        continue;
      }

      if (threeHit && threeCandidate !== null) {
        const plan = exitBook.beginFull('final_target_66_7', remaining);
        syncPlanRow(plan, groupEventTime);
        if (plan.state === 'canceled') {
          exits.push(
            blockedExitPlan(plan, groupEventTime, '最终目标余量低于最小量或交易单位'),
          );
          notRunReasons.push(`最终目标退出被最小量挡住:${groupEventTime}`);
          break;
        }
        const info = exitBook.missingQuantity(plan.plan_id, remaining);
        if (info.blocked) {
          const blocked = exitBook.full;
          if (blocked !== null) {
            exits.push(blockedExitPlan(blocked, groupEventTime, '最终目标余量低于最小量'));
            syncPlanRow(blocked, groupEventTime);
          }
          notRunReasons.push(`最终目标退出被最小量挡住:${groupEventTime}`);
          break;
        }
        if (info.missing.isPositive()) {
          const exit = executeExitPlan({
            fixture,
            repository,
            position: currentPosition,
            plan,
            selected: threeCandidate,
            missing: info.missing,
            closePosition: info.close_position,
            belowMin: info.missing.compare(minQty) < 0,
            eventTime: groupEventTime,
            index: exits.length,
            recordOrder: clientOrderId =>
              exitBook.recordOrderAttempt(plan.plan_id, clientOrderId),
          });
          exits.push(exit);
          syncAllPlans(groupEventTime);
          if (exit.result === 'not_executed') {
            notRunReasons.push(`退出报价未成交:final_target_66_7:${groupEventTime}`);
          } else if (settleAfterExit(exit, false, groupEventTime)) {
            break;
          }
        }
        continue;
      }

      const existingHalf = exitBook.half;
      const halfActive = existingHalf !== null && existingHalf.state === 'active';
      if (oneHit || halfActive) {
        let plan: BExitPlanRecord | null = existingHalf;
        if (plan === null && oneHit) {
          plan = exitBook.beginHalf();
          syncPlanRow(plan, groupEventTime);
        }
        if (plan !== null && plan.state === 'active') {
          const selected =
            oneHit && oneCandidate !== null
              ? oneCandidate
              : bestDirectionQuote(evaluatedQuotes, positionDirection);
          if (selected !== null) {
            const info = exitBook.missingQuantity(plan.plan_id, remaining);
            if (info.blocked) {
              const blocked = exitBook.half;
              if (blocked !== null) {
                exits.push(blockedExitPlan(blocked, groupEventTime, '首次分批余量低于最小量'));
                syncPlanRow(blocked, groupEventTime);
              }
              notRunReasons.push(`首次分批被最小量挡住:${groupEventTime}`);
            } else if (info.missing.isPositive()) {
              const exit = executeExitPlan({
                fixture,
                repository,
                position: currentPosition,
                plan,
                selected,
                missing: info.missing,
                closePosition: info.close_position,
                belowMin: info.missing.compare(minQty) < 0,
                eventTime: groupEventTime,
                index: exits.length,
                recordOrder: clientOrderId =>
                  exitBook.recordOrderAttempt(plan?.plan_id ?? '', clientOrderId),
              });
              exits.push(exit);
              syncAllPlans(groupEventTime);
              if (exit.result === 'not_executed') {
                notRunReasons.push(`退出报价未成交:first_target_38_2:${groupEventTime}`);
              } else if (settleAfterExit(exit, false, groupEventTime)) {
                break;
              }
            }
          }
        } else if (
          plan !== null &&
          plan.state === 'canceled' &&
          oneHit &&
          !exits.some(exit => exit.plan_id === plan?.plan_id)
        ) {
          exits.push(
            blockedExitPlan(plan, groupEventTime, '可交易余量低于最小量或交易单位'),
          );
          notRunReasons.push(`首次分批被最小量挡住:${groupEventTime}`);
        }
        continue;
      }
    }

    const finalPosition = repository.findPositionByInstrument(
      fixture.scope,
      fixture.instrument.instId,
      'strategy',
    );
    const stillOpen =
      finalPosition !== undefined &&
      finalPosition.state !== 'closed' &&
      Decimal.parse(finalPosition.quantity).isPositive();
    const finalRemaining = stillOpen ? Decimal.parse(finalPosition.quantity) : Decimal.ZERO;
    if (!stillOpen) {
      manager.retire({
        scope: fixture.scope,
        position_id: positionIdForExit,
        kind: 'stop_loss' satisfies ProtectionKind,
        to: 'canceled',
        now: lastEventTime,
        audit: {
          actor: 'strategy_b',
          intent_id:
            protectionIntentId(repository, fixture.scope, positionIdForExit) ?? undefined,
        },
      });
    }
    syncAllPlans(lastEventTime);
    dustReport = buildDustReport({
      q0,
      remaining: finalRemaining,
      book: exitBook,
      lot: lotSize,
    });
  }

  const conclusion: BReplayConclusion =
    notRunReasons.length > 0 || exits.some(exit => exit.result === 'not_executed')
      ? 'NOT RUN'
      : 'PASS';
  const finalPosition = repository.findPositionByInstrument(
    fixture.scope,
    fixture.instrument.instId,
    'strategy',
  );
  const finalPositionOpen =
    finalPosition !== undefined &&
    finalPosition.state !== 'closed' &&
    Decimal.parse(finalPosition.quantity).isPositive();
  let finalState: BReplayState;
  if (finalPositionOpen) {
    if (managedPosition && processedExitEvent) {
      finalState = 'managing_position';
    } else if (newEntryExecuted) {
      finalState = 'entry_reconciled';
    } else if (managedPosition) {
      finalState = 'managing_position';
    } else {
      finalState = 'ended';
    }
  } else if (exits.some(exit => exit.result === 'executed')) {
    finalState = 'completed';
  } else if (entryNotRunState !== null) {
    finalState = entryNotRunState;
  } else if (newEntryExecuted) {
    finalState = 'completed';
  } else {
    finalState = 'ended';
  }

  if (exitBookForDust !== null && dustReport.q0 === Decimal.ZERO.toString()) {
    const finalRemaining =
      finalPositionOpen && finalPosition !== undefined
        ? Decimal.parse(finalPosition.quantity)
        : Decimal.ZERO;
    dustReport = buildDustReport({
      q0: q0ForDust,
      remaining: finalRemaining,
      book: exitBookForDust,
      lot: Decimal.parse(fixture.instrument.lot_size),
    });
  }
  void sawObservableDuringExit;

  return {
    sample_id: fixture.sample_id,
    rule_version: STRATEGY_B_RULE_VERSION,
    semantics_version: STRATEGY_B_SEMANTICS_VERSION,
    snapshot_id: STRATEGY_B_SNAPSHOT_ID,
    parameter_status: STRATEGY_B_PARAMETER_STATUS,
    params,
    conclusion,
    state: finalState,
    signal,
    invalidation: scan.invalidation,
    decision_reasons: scan.decisionReasons,
    rejection_reason: rejectionReason,
    entry: {
      order: entryOrder,
      sizing: entrySizing,
      quantity: entryQuantity,
      average_price: entryAveragePrice,
      protection: entryProtection,
      gate: entryGate,
    },
    exits,
    same_bar_stop_first: sameBarStopFirst,
    trailing_moves: trailingMoves,
    dust: dustReport,
    rule_trace: traceWithSignal,
    not_run_reasons: notRunReasons,
    database_dump: dumpDatabase(fixture.database, fixture.scope),
  };
}

export const replayStrategyB = replayStrategyBV01;
