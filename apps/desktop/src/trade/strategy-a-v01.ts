/**
 * Strategy A v0.1 deterministic replay (REQ-T2-11).
 *
 * This module owns orchestration only. Indicators, sizing, matching, protection,
 * recovery, and decimal rounding remain in their existing modules.
 */
import { computeAtTarget, computeSeries, type CandleInput, type IndicatorPoint } from './indicators';
import { Decimal } from './decimal';
import { buildBuyLimitPrice, buildSellLimitPrice, roundStopPrice } from './rounding';
import {
  ProtectionManager,
  createSqlProtectionEvidence,
  protectionIntentId,
  reconcileFills,
  replayFills,
  type ProtectionKind,
} from './protection';
import {
  SandboxExecutor,
} from './sandbox-executor';
import {
  matchSandboxOrder as matchOrder,
  type SandboxFillSlice,
  type SandboxInstrument,
  type SandboxMatchRequest,
  type SandboxMatchResult,
} from './sandbox-match';
import {
  recoverAfterRestart,
  TradingArmGate,
  type RiskGateDecision,
  type RecoveryReport,
} from './recovery';
import {
  planEntry,
  MIN_FUNDING_RATE,
  type EntrySizingOutcome,
  type EntrySizingRequest,
} from './sizing';
import { TradeRepository, type TradeSqlPort, type PositionRow } from './repository';
import type { TradeScope } from './modes';
import {
  computeRTrade,
  feeBreakevenPrice,
  netGainPerUnit,
  quoteForTargetNet,
  type RTradeInput,
} from './r-trade';
import {
  ExitPlanBook,
  splitLotDust,
  trimFillPlanToQuantity,
  type DustEntry,
  type ExitPlanRecord,
} from './exit-plan';

export type ReplayDirection = 'long' | 'short';
export type ReplayConclusion = 'PASS' | 'FAIL' | 'NOT RUN';
export type ReplaySetupState =
  | 'waiting_pullback'
  | 'triggered'
  | 'entry_reconciled'
  | 'managing_position'
  | 'completed'
  | 'ended';

export interface ReplayCandle extends CandleInput {
  readonly source?: string;
}

export interface ReplayQuote {
  readonly event_time: string;
  readonly bid?: string;
  readonly ask?: string;
  readonly reference_price: string;
  readonly fill_plan?: readonly SandboxFillSlice[];
  readonly slippage_rate?: string;
  readonly source: string;
}

export interface ReplayBlockFact {
  readonly event_time: string;
  readonly blocked: boolean;
  readonly reason: string;
  readonly expected_unlock: string | null;
}

export interface ReplayFixture {
  readonly sample_id: string;
  readonly scope: TradeScope;
  readonly instrument: SandboxInstrument;
  readonly candles: Readonly<{
    readonly '5m': readonly ReplayCandle[];
    readonly '1h': readonly ReplayCandle[];
    readonly '4h': readonly ReplayCandle[];
  }>;
  readonly quotes: readonly ReplayQuote[];
  readonly blocks?: readonly ReplayBlockFact[];
  readonly submit_offset_seconds?: number;
  readonly direction: ReplayDirection;
  readonly sizing: Omit<
    EntrySizingRequest,
    'side' | 'product' | 'plan_price' | 'stop_price' | 'tick_size' | 'lot_size' | 'min_qty' | 'max_holding_hours'
  > & {
    readonly product: EntrySizingRequest['product'];
    readonly side?: EntrySizingRequest['side'];
  };
  readonly database: TradeSqlPort;
  /** Set when the fixture represents an IOC whose protection cannot be confirmed. */
  readonly protection_unconfirmed?: boolean;
  /** Set when the sample models a restart after the entry order. */
  readonly restart_after_entry?: boolean;
}

export interface ReplaySignal {
  readonly t0: string;
  readonly trigger_open_time: string;
  readonly trigger_close_time: string;
  readonly trigger_index: number;
  readonly direction: ReplayDirection;
  readonly close: string;
  readonly swing_price: string;
  readonly stop_price: string;
  readonly submit_time: string;
}

export interface ReplayEntry {
  readonly order: SandboxMatchResult | null;
  readonly sizing: EntrySizingOutcome | null;
  readonly quantity: string | null;
  readonly average_price: string | null;
  readonly protection: {
    readonly state: string;
    readonly covered_quantity: string;
    readonly uncovered_quantity: string;
    readonly reason_code: string | null;
  } | null;
  readonly gate: RiskGateDecision | null;
}

export interface ReplayExit {
  readonly event_time: string;
  readonly kind: 'stop_loss' | 'plus_1R' | 'plus_3R' | 'time_limit';
  readonly result: 'executed' | 'not_executed';
  readonly order: SandboxMatchResult | null;
  readonly detail: string;
  /** 本次补量所属的退出计划。 */
  readonly plan_id: string;
  /** 本次计划应补的确认缺量。 */
  readonly planned_quantity: string;
  /** 是否 reduce-only / 现货仅卖归属可卖数量。 */
  readonly reduce_only: boolean;
  /** 是否整仓收尾（允许低于最小量的 close-only 语义）。 */
  readonly close_position: boolean;
  /** 本次委托低于交易所最小量。 */
  readonly below_min_qty: boolean;
  /** 本次确认成交后仍无法进入订单的零头。 */
  readonly dust_quantity: string;
}

/**
 * 契约 §7.3 的 `R_trade` 锁定结果与逐分量拆解（每标的单位、报价币计价）。
 *
 * `plus_1r_threshold_price` / `plus_3r_threshold_price` / `fee_breakeven_price` 只用于
 * 证据与诊断；`+nR` 的判定路径是逐报价调 `netGainPerUnit` 与 `n × R_trade` 比较，
 * **不反解价位**（契约 §7.3）。
 */
export interface ReplayRiskMetrics {
  readonly actual_average_price: string;
  readonly initial_stop_price: string;
  readonly taker_fee_rate: string;
  readonly funding_rate_used: string;
  readonly funding_settlements: number;
  readonly price_distance: string;
  readonly entry_fee_per_unit: string;
  readonly exit_fee_per_unit: string;
  readonly stop_slippage_per_unit: string;
  readonly funding_buffer_per_unit: string;
  readonly r_trade: string;
  readonly plus_1r_threshold_price: string;
  readonly plus_3r_threshold_price: string;
  readonly fee_breakeven_price: string;
}

export interface ReplayExitPlanSummary {
  readonly exit_plan_id: string;
  readonly state: string;
  readonly target_price: string;
  readonly planned_fraction: string;
  readonly time_limit_at: string;
  readonly q0: string;
  readonly half_target_quantity: string;
  readonly half_confirmed_quantity: string;
  readonly half_unreconciled_quantity: string;
  readonly half_state: string | null;
  readonly full_exit_kind: string | null;
  readonly full_target_quantity: string;
  readonly full_confirmed_quantity: string;
  readonly full_unreconciled_quantity: string;
  readonly full_state: string | null;
}

export interface ReplayDustReport {
  readonly q0: string;
  /** 已确认卖出（成交表口径），不把未成交零头算进来。 */
  readonly sold_quantity: string;
  readonly remaining_quantity: string;
  /** 无法进入订单的零头（低于交易单位，或被最小量挡住）。 */
  readonly dust_quantity: string;
  /** 仍可交易但退出计划尚未完成的余量。 */
  readonly unfilled_exit_quantity: string;
  readonly reconciled: boolean;
  readonly entries: readonly DustEntry[];
}

export interface ReplayOutput {
  readonly sample_id: string;
  readonly conclusion: ReplayConclusion;
  readonly state: ReplaySetupState;
  readonly signal: ReplaySignal | null;
  readonly rejection_reason: string | null;
  readonly entry: ReplayEntry;
  readonly exits: readonly ReplayExit[];
  readonly same_bar_stop_first: boolean;
  readonly risk_metrics: ReplayRiskMetrics | null;
  readonly exit_plan: ReplayExitPlanSummary | null;
  readonly dust: ReplayDustReport;
  readonly not_run_reasons: readonly string[];
  readonly rule_trace: readonly string[];
  readonly database_dump: readonly ReplayDumpRow[];
}

export interface ReplayDumpRow {
  readonly table: string;
  readonly row: Readonly<Record<string, unknown>>;
}

interface Candidate {
  readonly candle: ReplayCandle;
  readonly point: IndicatorPoint;
  readonly index: number;
}

const CLOSE_TIME_OFFSET_MS = 30_000;
const QUOTE_MAX_AGE_MS = 2_000;
/** v0.1 最长持有 24h（契约 §10.2 / §10.1 的资金费结算次数口径）。 */
const V01_MAX_HOLDING_HOURS = 24;

function toEpochMs(timestamp: string): number {
  return new Date(timestamp).getTime();
}

function sorted<T extends { readonly open_time?: string; readonly event_time?: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((left, right) => {
    const a = left.open_time ?? left.event_time ?? '';
    const b = right.open_time ?? right.event_time ?? '';
    const aMs = toEpochMs(a);
    const bMs = toEpochMs(b);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
      return aMs - bMs;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function candleValue(candle: ReplayCandle, key: 'open' | 'high' | 'low' | 'close'): Decimal {
  return Decimal.parse(candle[key]);
}

function pointValue(point: IndicatorPoint, key: 'ema20' | 'ema50' | 'atr14' | 'adx14'): number | null {
  return point[key];
}

function validTrend(point: IndicatorPoint, previous: IndicatorPoint | undefined, direction: ReplayDirection): boolean {
  const ema20 = pointValue(point, 'ema20');
  const ema50 = pointValue(point, 'ema50');
  const previousEma20 = previous === undefined ? null : pointValue(previous, 'ema20');
  const adx = pointValue(point, 'adx14');
  if (ema20 === null || ema50 === null || previousEma20 === null || adx === null) {
    return false;
  }
  const aligned = direction === 'long' ? ema20 > ema50 : ema20 < ema50;
  const moving = direction === 'long' ? ema20 > previousEma20 : ema20 < previousEma20;
  return aligned && moving && adx > 20;
}

function findLatest4h(candles: readonly ReplayCandle[], target: string): ReplayCandle | undefined {
  const targetMs = toEpochMs(target);
  return sorted(candles).filter(candle => toEpochMs(candle.close_time) <= targetMs && candle.state === 'closed').at(-1);
}

function activeBlockAt(fixture: ReplayFixture, eventTime: string): ReplayBlockFact | undefined {
  if (fixture.blocks === undefined || fixture.blocks.length === 0) {
    return undefined;
  }
  const targetMs = toEpochMs(eventTime);
  const ordered = sorted(fixture.blocks);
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
    if (fact.expected_unlock === null || targetMs < toEpochMs(fact.expected_unlock) || factMs === targetMs) {
      active = fact;
    } else {
      active = undefined;
    }
  }
  return active;
}

function quoteAtOrBefore(quotes: readonly ReplayQuote[], eventTime: string): ReplayQuote | undefined {
  const targetMs = toEpochMs(eventTime);
  return sorted(quotes.map(quote => ({ ...quote, open_time: quote.event_time })))
    .filter(quote => toEpochMs(quote.event_time) <= targetMs)
    .at(-1);
}

function toDecimalText(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return value.toFixed(8);
}

function checkFourHourTrend(
  fixture: ReplayFixture,
  four: readonly ReplayCandle[],
  fourCandle: ReplayCandle,
): boolean {
  const fourResult = computeAtTarget({
    inst_id: fixture.instrument.instId,
    bar: '4h',
    target_open_time: fourCandle.open_time,
    candles: four,
  });
  if (fourResult.status !== 'ok' || fourResult.point.ema50 === null || fourResult.point.index < 3) {
    return false;
  }
  const fourSeries = computeSeries({
    inst_id: fixture.instrument.instId,
    bar: '4h',
    target_open_time: fourCandle.open_time,
    candles: four,
  });
  if (fourSeries.status !== 'ok') {
    return false;
  }
  const fourPastPoint = fourSeries.series[fourResult.point.index - 3];
  if (fourPastPoint === undefined || fourPastPoint.ema50 === null) {
    return false;
  }
  const fourClose = candleValue(fourCandle, 'close');
  const fourEma = Decimal.parse(toDecimalText(fourResult.point.ema50));
  const fourPastEma = Decimal.parse(toDecimalText(fourPastPoint.ema50));
  return fixture.direction === 'long'
    ? fourClose.compare(fourEma) > 0 && fourEma.compare(fourPastEma) > 0
    : fourClose.compare(fourEma) < 0 && fourEma.compare(fourPastEma) < 0;
}

function checkOneHourTrend(
  fixture: ReplayFixture,
  one: readonly ReplayCandle[],
  oneCandle: ReplayCandle,
): { readonly ok: boolean; readonly point: IndicatorPoint | null } {
  const oneResult = computeSeries({
    inst_id: fixture.instrument.instId,
    bar: '1h',
    target_open_time: oneCandle.open_time,
    candles: one,
  });
  if (oneResult.status !== 'ok') {
    return { ok: false, point: null };
  }
  const onePoint = oneResult.point;
  const onePrevious = oneResult.series[onePoint.index - 3];
  if (onePrevious === undefined || !validTrend(onePoint, onePrevious, fixture.direction)) {
    return { ok: false, point: onePoint };
  }
  return { ok: true, point: onePoint };
}

function findCandidate(fixture: ReplayFixture): {
  signal: ReplaySignal | null;
  reason: string | null;
  stateWhenNoSignal: ReplaySetupState;
  trace: string[];
} {
  const five = sorted(fixture.candles['5m']);
  const one = sorted(fixture.candles['1h']);
  const four = sorted(fixture.candles['4h']);
  const trace: string[] = [];
  let hasValidIndicatorWindow = false;
  let sawInvalidation = false;
  let lastSetupOutcome: 'none' | 'expired' | 'live' = 'none';
  let activeLockUntilMs: number | null = null;

  for (const oneCandle of one) {
    const oneCloseMs = toEpochMs(oneCandle.close_time);
    if (activeLockUntilMs !== null && oneCloseMs <= activeLockUntilMs) {
      continue;
    }
    const oneResult = computeSeries({ inst_id: fixture.instrument.instId, bar: '1h', target_open_time: oneCandle.open_time, candles: one });
    if (oneResult.status !== 'ok') {
      continue;
    }
    const fourCandle = findLatest4h(four, oneCandle.close_time);
    if (fourCandle === undefined) {
      continue;
    }
    const fourWindowCheck = computeSeries({
      inst_id: fixture.instrument.instId,
      bar: '4h',
      target_open_time: fourCandle.open_time,
      candles: four,
    });
    if (fourWindowCheck.status === 'ok') {
      const latestFiveAtT0 = five.filter(candle => toEpochMs(candle.close_time) <= oneCloseMs && candle.state === 'closed').at(-1);
      if (latestFiveAtT0 !== undefined) {
        const fiveWindowCheck = computeAtTarget({
          inst_id: fixture.instrument.instId,
          bar: '5m',
          target_open_time: latestFiveAtT0.open_time,
          candles: five,
        });
        if (fiveWindowCheck.status === 'ok') {
          hasValidIndicatorWindow = true;
        }
      }
    }
    const onePoint = oneResult.point;
    const onePrevious = oneResult.series[onePoint.index - 3];
    if (onePrevious === undefined || !validTrend(onePoint, onePrevious, fixture.direction)) {
      continue;
    }
    const fourTrend = checkFourHourTrend(fixture, four, fourCandle);
    if (!fourTrend || onePoint.ema20 === null || onePoint.ema50 === null) {
      continue;
    }
    const frozenEma50 = Decimal.parse(toDecimalText(onePoint.ema50));
    const low = candleValue(oneCandle, 'low');
    const high = candleValue(oneCandle, 'high');
    const bandLow = Decimal.parse(toDecimalText(Math.min(onePoint.ema20, onePoint.ema50)));
    const bandHigh = Decimal.parse(toDecimalText(Math.max(onePoint.ema20, onePoint.ema50)));
    const intersects = low.compare(bandHigh) <= 0 && high.compare(bandLow) >= 0;
    const close = candleValue(oneCandle, 'close');
    const sideOfBand = fixture.direction === 'long' ? close.compare(frozenEma50) > 0 : close.compare(frozenEma50) < 0;
    if (!intersects || !sideOfBand) {
      continue;
    }
    lastSetupOutcome = 'live';
    const setupIntake = `intake:1h:${oneCandle.close_time}`;
    if (!trace.includes(setupIntake)) {
      trace.push(setupIntake);
    }
    const afterT0 = five.filter(candle => toEpochMs(candle.open_time) > oneCloseMs && candle.state === 'closed');
    let lastEvaluatedHighPeriodMs = oneCloseMs;
    let setupEndedMs: number | null = null;

    for (let index = 0; index < Math.min(afterT0.length, 13); index += 1) {
      const trigger = afterT0[index];
      if (trigger === undefined) {
        continue;
      }
      const triggerCloseMs = toEpochMs(trigger.close_time);
      const triggerResult = computeAtTarget({ inst_id: fixture.instrument.instId, bar: '5m', target_open_time: trigger.open_time, candles: five });
      if (triggerResult.status !== 'ok' || triggerResult.point.atr14 === null) {
        continue;
      }
      hasValidIndicatorWindow = true;

      // §3.1.1 same-time close fixed order:
      // 1) intake all newly closed required high-period candles (4h, 1h) up to trigger.close_time
      // 2) invalidation check
      // 3) priority handling (active t0 setup holds slot without timer refresh)
      // 4) 5m trigger / expiry check
      const newlyClosedFour = four.filter(
        candle =>
          candle.state === 'closed' &&
          toEpochMs(candle.close_time) > lastEvaluatedHighPeriodMs &&
          toEpochMs(candle.close_time) <= triggerCloseMs,
      );
      const newlyClosedOne = one.filter(
        candle =>
          candle.state === 'closed' &&
          toEpochMs(candle.close_time) > lastEvaluatedHighPeriodMs &&
          toEpochMs(candle.close_time) <= triggerCloseMs,
      );
      const hasNewHighPeriodClose = newlyClosedFour.length > 0 || newlyClosedOne.length > 0;
      for (const fourBar of newlyClosedFour) {
        trace.push(`intake:4h:${fourBar.close_time}`);
      }
      for (const oneBar of newlyClosedOne) {
        trace.push(`intake:1h:${oneBar.close_time}`);
      }

      if (hasNewHighPeriodClose) {
        let invalidatedAtMs: number | null = null;
        for (const fourBar of newlyClosedFour) {
          if (!checkFourHourTrend(fixture, four, fourBar)) {
            trace.push(`invalidation:4h:${fourBar.close_time}`);
            invalidatedAtMs = toEpochMs(fourBar.close_time);
            break;
          }
        }
        if (invalidatedAtMs === null) {
          for (const oneBar of newlyClosedOne) {
            const oneBarClose = candleValue(oneBar, 'close');
            const respectsFrozenEma50 =
              fixture.direction === 'long'
                ? oneBarClose.compare(frozenEma50) > 0
                : oneBarClose.compare(frozenEma50) < 0;
            const oneTrendOk = checkOneHourTrend(fixture, one, oneBar).ok;
            if (!respectsFrozenEma50 || !oneTrendOk) {
              trace.push(`invalidation:1h:${oneBar.close_time}`);
              invalidatedAtMs = toEpochMs(oneBar.close_time);
              break;
            }
          }
        }
        lastEvaluatedHighPeriodMs = triggerCloseMs;
        if (invalidatedAtMs !== null) {
          sawInvalidation = true;
          setupEndedMs = invalidatedAtMs;
          break;
        }
        trace.push(`invalidation:pass:${trigger.close_time}`);
        trace.push(`priority:active_setup:${oneCandle.close_time}`);
      }

      if (index >= 12) {
        // 契约 §10.4：第 13 根 5m 仍未触发只结束**该 setup**，不结束本轮扫描。
        // 锁只回到本 setup 的 t0，因此 setup 存续期内已纳入的 1h 收盘
        // 仍可作为下一个 setup 的起点（新 setup 必须来自新的 1h 收盘）。
        trace.push(`expired:${trigger.open_time}`);
        lastSetupOutcome = 'expired';
        setupEndedMs = oneCloseMs;
        break;
      }
      setupEndedMs = triggerCloseMs;
      const previous = afterT0[index - 1];
      if (previous === undefined) {
        continue;
      }
      const centerLimit = index - 2;
      const swings: Candidate[] = [];
      for (let centerIndex = 2; centerIndex <= centerLimit; centerIndex += 1) {
        const center = afterT0[centerIndex];
        const leftTwo = afterT0[centerIndex - 2];
        const left = afterT0[centerIndex - 1];
        const right = afterT0[centerIndex + 1];
        const rightTwo = afterT0[centerIndex + 2];
        if (
          center === undefined ||
          leftTwo === undefined ||
          left === undefined ||
          right === undefined ||
          rightTwo === undefined ||
          toEpochMs(rightTwo.close_time) >= triggerCloseMs
        ) {
          continue;
        }
        const centerValue = fixture.direction === 'long' ? candleValue(center, 'high') : candleValue(center, 'low');
        const leftTwoValue = fixture.direction === 'long' ? candleValue(leftTwo, 'high') : candleValue(leftTwo, 'low');
        const leftValue = fixture.direction === 'long' ? candleValue(left, 'high') : candleValue(left, 'low');
        const rightValue = fixture.direction === 'long' ? candleValue(right, 'high') : candleValue(right, 'low');
        const rightTwoValue = fixture.direction === 'long' ? candleValue(rightTwo, 'high') : candleValue(rightTwo, 'low');
        const swing =
          fixture.direction === 'long'
            ? centerValue.compare(leftTwoValue) > 0 &&
              centerValue.compare(leftValue) > 0 &&
              centerValue.compare(rightValue) > 0 &&
              centerValue.compare(rightTwoValue) > 0
            : centerValue.compare(leftTwoValue) < 0 &&
              centerValue.compare(leftValue) < 0 &&
              centerValue.compare(rightValue) < 0 &&
              centerValue.compare(rightTwoValue) < 0;
        if (swing) {
          swings.push({ candle: center, point: triggerResult.point, index: centerIndex });
        }
      }
      const recent = swings.at(-1);
      if (recent === undefined) {
        continue;
      }
      const swingPrice = fixture.direction === 'long' ? candleValue(recent.candle, 'high') : candleValue(recent.candle, 'low');
      const triggerOpen = candleValue(trigger, 'open');
      const triggerClose = candleValue(trigger, 'close');
      const crossed = fixture.direction === 'long'
        ? triggerClose.compare(triggerOpen) > 0 && candleValue(previous, 'close').compare(swingPrice) <= 0 && triggerClose.compare(swingPrice) > 0
        : triggerClose.compare(triggerOpen) < 0 && candleValue(previous, 'close').compare(swingPrice) >= 0 && triggerClose.compare(swingPrice) < 0;
      if (!crossed) {
        continue;
      }
      trace.push(`trigger:${trigger.close_time}`);
      const buffer = Decimal.parse(toDecimalText(triggerResult.point.atr14 * 0.2));
      const lows = [oneCandle, ...afterT0.slice(0, index + 1)].map(candle => candleValue(candle, 'low'));
      const highs = [oneCandle, ...afterT0.slice(0, index + 1)].map(candle => candleValue(candle, 'high'));
      const extreme = (values: readonly Decimal[], mode: 'min' | 'max'): Decimal => values.reduce((current, value) => mode === 'min' ? Decimal.min(current, value) : Decimal.max(current, value));
      const rawStop = fixture.direction === 'long' ? extreme(lows, 'min').subtract(buffer) : extreme(highs, 'max').add(buffer);
      const stop = roundStopPrice(rawStop, Decimal.parse(fixture.instrument.tick_size), fixture.direction);
      const offset = fixture.submit_offset_seconds ?? 1;
      const submitTime = new Date(new Date(trigger.close_time).getTime() + offset * 1000).toISOString();
      return {
        signal: {
          t0: oneCandle.close_time,
          trigger_open_time: trigger.open_time,
          trigger_close_time: trigger.close_time,
          trigger_index: index + 1,
          direction: fixture.direction,
          close: trigger.close,
          swing_price: swingPrice.toString(),
          stop_price: stop.toString(),
          submit_time: submitTime,
        },
        reason: null,
        stateWhenNoSignal: 'triggered',
        trace,
      };
    }

    if (setupEndedMs !== null) {
      activeLockUntilMs =
        activeLockUntilMs === null ? setupEndedMs : Math.max(activeLockUntilMs, setupEndedMs);
    }
  }
  if (!hasValidIndicatorWindow) {
    return { signal: null, reason: 'observable_only', stateWhenNoSignal: 'waiting_pullback', trace };
  }
  if (lastSetupOutcome === 'expired') {
    return { signal: null, reason: 'setup_expired', stateWhenNoSignal: 'ended', trace };
  }
  return {
    signal: null,
    reason: null,
    stateWhenNoSignal: sawInvalidation ? 'ended' : 'waiting_pullback',
    trace,
  };
}

function dumpDatabase(database: TradeSqlPort, scope: TradeScope): ReplayDumpRow[] {
  const tables = [
    'orders',
    'fills',
    'positions',
    'protections',
    'exit_plans',
    'ledger_entries',
    'risk_state',
  ];
  const rows: ReplayDumpRow[] = [];
  for (const table of tables) {
    const tableRows = database.all<Readonly<Record<string, unknown>>>(`SELECT * FROM ${table} WHERE mode = ? AND account_id = ? ORDER BY rowid ASC`, [scope.mode, scope.account_id]);
    for (const row of tableRows) {
      rows.push({ table, row });
    }
  }
  return rows;
}

function gateFor(database: TradeSqlPort, fixture: ReplayFixture, position: PositionRow | undefined, unconfirmed: boolean): { protection: ReplayEntry['protection']; gate: RiskGateDecision; report: RecoveryReport } {
  const report = recoverAfterRestart(database, fixture.scope);
  const gate = new TradingArmGate(fixture.scope);
  if (!unconfirmed && !fixture.restart_after_entry) {
    gate.arm();
  }
  const decision = gate.evaluate(report, 'increase_risk');
  const positionReport = position === undefined ? undefined : report.positions.find(item => item.position_id === position.position_id);
  return {
    protection: positionReport === undefined ? null : {
      state: positionReport.protections.find(item => item.kind === 'stop_loss')?.state ?? 'none',
      covered_quantity: positionReport.covered_quantity,
      uncovered_quantity: positionReport.uncovered_quantity,
      reason_code: positionReport.protections.find(item => item.kind === 'stop_loss')?.reason_code ?? null,
    },
    gate: decision,
    report,
  };
}

function isReduceSideForPosition(position: PositionRow | undefined, side: string): boolean {
  if (position === undefined || position.state === 'closed') {
    return false;
  }
  const entrySide = position.direction === 'short' ? 'sell' : 'buy';
  return side !== entrySide;
}

function isReduceIntentPayload(
  payload: string,
  openPositionByInst: ReadonlyMap<string, PositionRow>,
): boolean {
  try {
    const parsed = JSON.parse(payload) as { readonly instId?: unknown; readonly side?: unknown };
    if (typeof parsed.instId === 'string' && typeof parsed.side === 'string') {
      return isReduceSideForPosition(openPositionByInst.get(parsed.instId), parsed.side);
    }
  } catch {
    return false;
  }
  return false;
}

function cancelOpenEntriesForBlock(
  fixture: ReplayFixture,
  repository: TradeRepository,
  updatedAt: string,
  trace: string[],
): void {
  repository.writeTransaction(() => {
    const openPositions = repository
      .listPositions(fixture.scope)
      .filter(pos => pos.state !== 'closed' && Decimal.parse(pos.quantity).isPositive());
    const openPositionByInst = new Map<string, PositionRow>();
    for (const pos of openPositions) {
      openPositionByInst.set(pos.instId, pos);
    }

    const openOrders = fixture.database.all<{
      readonly client_order_id: string;
      readonly intent_id: string;
      readonly instId: string;
      readonly side: string;
    }>(
      `SELECT client_order_id, intent_id, instId, side FROM orders WHERE mode = ? AND account_id = ? AND state IN ('new', 'open') ORDER BY rowid ASC`,
      [fixture.scope.mode, fixture.scope.account_id],
    );

    for (const order of openOrders) {
      if (isReduceSideForPosition(openPositionByInst.get(order.instId), order.side)) {
        continue;
      }
      fixture.database.run(
        `UPDATE orders SET state = 'canceled', reason_code = 'time_window_blocked', updated_at = ? WHERE mode = ? AND account_id = ? AND client_order_id = ?`,
        [updatedAt, fixture.scope.mode, fixture.scope.account_id, order.client_order_id],
      );
      fixture.database.run(
        `UPDATE order_intents SET state = 'canceled', updated_at = ? WHERE mode = ? AND account_id = ? AND client_intent_id = ? AND state != 'canceled'`,
        [updatedAt, fixture.scope.mode, fixture.scope.account_id, order.intent_id],
      );
      trace.push(`cancel_order:${order.client_order_id}`);
      trace.push(`cancel_intent:${order.intent_id}`);
    }

    const pendingIntents = fixture.database.all<{
      readonly client_intent_id: string;
      readonly payload: string;
    }>(
      `SELECT client_intent_id, payload FROM order_intents WHERE mode = ? AND account_id = ? AND state NOT IN ('canceled', 'completed', 'filled', 'rejected') AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.mode = order_intents.mode AND o.account_id = order_intents.account_id AND o.intent_id = order_intents.client_intent_id) ORDER BY rowid ASC`,
      [fixture.scope.mode, fixture.scope.account_id],
    );

    for (const intent of pendingIntents) {
      if (isReduceIntentPayload(intent.payload, openPositionByInst)) {
        continue;
      }
      fixture.database.run(
        `UPDATE order_intents SET state = 'canceled', updated_at = ? WHERE mode = ? AND account_id = ? AND client_intent_id = ?`,
        [updatedAt, fixture.scope.mode, fixture.scope.account_id, intent.client_intent_id],
      );
      trace.push(`cancel_intent:${intent.client_intent_id}`);
    }
  });
}

function computeTrailingSwingStopCandidate(
  fixture: ReplayFixture,
  direction: ReplayDirection,
  openedAtMs: number,
  asOfMs: number,
): Decimal | null {
  const five = sorted(fixture.candles['5m']).filter(candle => candle.state === 'closed');
  const postOpen = five.filter(
    candle => toEpochMs(candle.open_time) >= openedAtMs && toEpochMs(candle.close_time) <= asOfMs,
  );
  if (postOpen.length < 5) {
    return null;
  }
  for (let centerIdx = postOpen.length - 3; centerIdx >= 2; centerIdx -= 1) {
    const center = postOpen[centerIdx];
    const leftOne = postOpen[centerIdx - 1];
    const leftTwo = postOpen[centerIdx - 2];
    const rightOne = postOpen[centerIdx + 1];
    const rightTwo = postOpen[centerIdx + 2];
    if (
      center === undefined ||
      leftOne === undefined ||
      leftTwo === undefined ||
      rightOne === undefined ||
      rightTwo === undefined
    ) {
      continue;
    }
    const key = direction === 'long' ? 'low' : 'high';
    const centerVal = candleValue(center, key);
    const neighbors = [leftTwo, leftOne, rightOne, rightTwo].map(bar => candleValue(bar, key));
    const isSwing =
      direction === 'long'
        ? neighbors.every(val => centerVal.compare(val) < 0)
        : neighbors.every(val => centerVal.compare(val) > 0);
    if (!isSwing) {
      continue;
    }
    const atrAtConfirm = computeAtTarget({
      inst_id: fixture.instrument.instId,
      bar: '5m',
      target_open_time: rightTwo.open_time,
      candles: five,
    });
    if (atrAtConfirm.status !== 'ok' || atrAtConfirm.point.atr14 === null) {
      continue;
    }
    const buffer = Decimal.parse(toDecimalText(atrAtConfirm.point.atr14 * 0.2));
    const rawCandidate = direction === 'long' ? centerVal.subtract(buffer) : centerVal.add(buffer);
    const rounded = roundStopPrice(rawCandidate, Decimal.parse(fixture.instrument.tick_size), direction);
    if (rounded.isPositive()) {
      return rounded;
    }
  }
  return null;
}

interface EvaluatedExitQuote {
  readonly quote: ReplayQuote;
  readonly directionQuote: string;
  readonly price: Decimal;
}

function bestDirectionQuote(
  quotes: readonly EvaluatedExitQuote[],
  direction: ReplayDirection,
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

function emptyDustReport(): ReplayDustReport {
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

function blockedExitPlan(
  plan: ExitPlanRecord,
  eventTime: string,
  detail: string,
): ReplayExit {
  return {
    event_time: eventTime,
    kind: plan.kind,
    result: 'not_executed',
    order: null,
    detail,
    plan_id: plan.plan_id,
    planned_quantity: Decimal.ZERO.toString(),
    reduce_only: true,
    close_position: false,
    below_min_qty: true,
    dust_quantity: plan.blocked_quantity,
  };
}

function buildDustReport(input: {
  readonly q0: Decimal;
  readonly remaining: Decimal;
  readonly book: ExitPlanBook;
  readonly lot: Decimal;
}): ReplayDustReport {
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
    reconciled:
      sold.add(remaining).equals(q0) && dustTotal.add(unfilled).equals(remaining),
    entries,
  };
}

function executeExitPlan(input: {
  readonly fixture: ReplayFixture;
  readonly repository: TradeRepository;
  readonly position: PositionRow;
  readonly plan: ExitPlanRecord;
  readonly selected: EvaluatedExitQuote;
  readonly missing: Decimal;
  readonly closePosition: boolean;
  readonly belowMin: boolean;
  readonly eventTime: string;
  readonly index: number;
  readonly recordOrder: (clientOrderId: string) => void;
}): ReplayExit {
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
  const clientOrderId = `${fixture.sample_id}-exit-${plan.kind}-${String(index).padStart(3, '0')}`;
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
  if (match.filled_quantity === '0.00000000') {
    return {
      event_time: eventTime,
      kind: plan.kind,
      result: 'not_executed',
      order: match,
      detail: '退出报价未成交',
      plan_id: plan.plan_id,
      planned_quantity: missing.toString(),
      reduce_only: true,
      close_position: closePosition,
      below_min_qty: belowMin,
      dust_quantity: Decimal.ZERO.toString(),
    };
  }
  recordOrder(clientOrderId);
  const result = new SandboxExecutor(repository).execute({
    scope: fixture.scope,
    intent_id: `${fixture.sample_id}-exit-intent-${plan.kind}-${String(index).padStart(3, '0')}`,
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
    plan_id: plan.plan_id,
    planned_quantity: missing.toString(),
    reduce_only: true,
    close_position: closePosition,
    below_min_qty: belowMin,
    dust_quantity: Decimal.ZERO.toString(),
  };
}

/**
 * 资金费预留口径（契约 §10.1：`max(0.01%, |最近已结算|, |当前预计|) × 结算次数`）。
 *
 * 入场尺寸计算跑过时直接取 `EntrySizingSuccess.funding_rate_used` /
 * `funding_settlements`（契约 §7.3 要求「不得另算一套」）；只有在本次回放没有
 * 尺寸结果（既有持仓、入场被拦）时才按同一规则从 fixture 的资金费输入兜底。
 */
function resolveFundingTerms(
  fixture: ReplayFixture,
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
  return {
    rate,
    settlements: Math.floor(V01_MAX_HOLDING_HOURS / funding.interval_hours) + 1,
  };
}

export function replayStrategyAV01(fixture: ReplayFixture): ReplayOutput {
  const candidate = findCandidate(fixture);
  const trace = [...candidate.trace];
  if (candidate.signal === null) {
    return {
      sample_id: fixture.sample_id,
      conclusion: candidate.reason === 'observable_only' ? 'NOT RUN' : 'PASS',
      state: candidate.reason === 'setup_expired' ? 'ended' : candidate.stateWhenNoSignal,
      signal: null,
      rejection_reason: candidate.reason,
      entry: { order: null, sizing: null, quantity: null, average_price: null, protection: null, gate: null },
      exits: [],
      same_bar_stop_first: false,
      risk_metrics: null,
      exit_plan: null,
      dust: emptyDustReport(),
      not_run_reasons: candidate.reason === 'observable_only' ? ['指标窗口不足或不可观察'] : [],
      rule_trace: trace,
      database_dump: dumpDatabase(fixture.database, fixture.scope),
    };
  }
  const signal = candidate.signal;
  const repository = new TradeRepository(fixture.database, fixture.scope);
  const entryBlock = activeBlockAt(fixture, signal.trigger_close_time) ?? activeBlockAt(fixture, signal.submit_time);
  const quote = quoteAtOrBefore(fixture.quotes, signal.submit_time);
  const traceWithSignal = [...trace, `signal:${signal.trigger_close_time}`, `submit:${signal.submit_time}`];
  const notRunReasons: string[] = [];
  let rejectionReason: string | null = null;
  let entryOrder: SandboxMatchResult | null = null;
  let entrySizing: EntrySizingOutcome | null = null;
  let entryQuantity: string | null = null;
  let entryAveragePrice: string | null = null;
  let entryProtection: ReplayEntry['protection'] = null;
  let entryGate: RiskGateDecision | null = null;
  let entryNotRunState: ReplaySetupState | null = null;
  let newEntryExecuted = false;

  if (toEpochMs(signal.submit_time) - toEpochMs(signal.trigger_close_time) >= CLOSE_TIME_OFFSET_MS) {
    rejectionReason = 'intent_expired';
  } else if (entryBlock !== undefined) {
    rejectionReason = 'time_window_blocked';
    traceWithSignal.push(`blocked:${entryBlock.reason}`);
    cancelOpenEntriesForBlock(fixture, repository, entryBlock.event_time, traceWithSignal);
  } else {
    const preEntryReport = recoverAfterRestart(fixture.database, fixture.scope);
    const preEntryUncovered = preEntryReport.positions.find(
      item => item.uncovered_quantity !== '0.00000000',
    );
    const existingOpenPosition = repository.findPositionByInstrument(
      fixture.scope,
      fixture.instrument.instId,
      'strategy',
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
    } else if (
      existingOpenPosition !== undefined &&
      existingOpenPosition.state !== 'closed' &&
      Decimal.parse(existingOpenPosition.quantity).isPositive()
    ) {
      rejectionReason = 'duplicate_intent';
      traceWithSignal.push(`priority:existing_position:${existingOpenPosition.position_id}`);
      traceWithSignal.push(`existing_position:${existingOpenPosition.position_id}`);
    } else if (quote === undefined) {
      notRunReasons.push(`缺少提交时点报价:${signal.submit_time}`);
      entryNotRunState = 'triggered';
    } else {
      const quoteAge = toEpochMs(signal.submit_time) - toEpochMs(quote.event_time);
      if (quoteAge > QUOTE_MAX_AGE_MS || quoteAge < 0) {
        rejectionReason = 'stale_market_data';
      } else {
        const requiredField = fixture.direction === 'long' ? 'ask' : 'bid';
        const executable = fixture.direction === 'long' ? quote.ask : quote.bid;
        if (executable === undefined || executable.trim() === '') {
          notRunReasons.push(`缺少入场可成交方向报价(${requiredField}):${quote.event_time}`);
          traceWithSignal.push(`entry_quote_missing_${requiredField}:${quote.event_time}`);
          entryNotRunState = 'triggered';
        } else {
          const close = Decimal.parse(signal.close);
          const tick = Decimal.parse(fixture.instrument.tick_size);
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
          } else {
            const sizingRequest: EntrySizingRequest = {
              ...fixture.sizing,
              side: fixture.direction === 'long' ? 'long' : 'short',
              product: fixture.sizing.product,
              plan_price: limit.toString(),
              stop_price: signal.stop_price,
              tick_size: fixture.instrument.tick_size,
              lot_size: fixture.instrument.lot_size,
              min_qty: fixture.instrument.min_qty,
              max_holding_hours: 24,
            };
            const sizing = planEntry(sizingRequest);
            entrySizing = sizing;
            if (!sizing.ok) {
              rejectionReason = sizing.reason_code;
            } else {
              const clientOrderId = `${fixture.sample_id}-entry`;
              const request: SandboxMatchRequest = {
                client_order_id: clientOrderId,
                instId: fixture.instrument.instId,
                side: fixture.direction === 'long' ? 'buy' : 'sell',
                order_type: 'limit',
                limit_price: limit.toString(),
                quantity: sizing.quantity,
                reference_price: executable,
                slippage_rate: quote.slippage_rate,
                matched_at: signal.submit_time,
                fill_plan: quote.fill_plan,
                liquidity: 'taker',
              };
              const entryResult = new SandboxExecutor(repository).execute({
                scope: fixture.scope,
                intent_id: `${fixture.sample_id}-intent`,
                client_order_id: clientOrderId,
                instrument: fixture.instrument,
                request,
              });
              entryOrder = entryResult.match;
              newEntryExecuted = Decimal.parse(entryResult.match.filled_quantity).isPositive();
              entryQuantity = newEntryExecuted ? entryResult.match.filled_quantity : null;
              entryAveragePrice = entryResult.match.average_price;
              const enteredPosition = repository.findPositionByInstrument(
                fixture.scope,
                fixture.instrument.instId,
                'strategy',
              );
              if (enteredPosition !== undefined && !fixture.protection_unconfirmed) {
                const manager = new ProtectionManager(
                  repository,
                  createSqlProtectionEvidence(fixture.database),
                );
                manager.ensure({
                  scope: fixture.scope,
                  position: enteredPosition,
                  kind: 'stop_loss' satisfies ProtectionKind,
                  trigger_price: signal.stop_price,
                  now: signal.submit_time,
                  // 审计上下文：策略 A 显式给出操作者；请求标识缺失，
                  // 按 G6 用该持仓开仓订单的已建立意图标识兜底。
                  audit: {
                    actor: 'strategy_a',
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
              }
            }
          }
        }
      }
    }
  }

  const exits: ReplayExit[] = [];
  let sameBarStopFirst = false;
  let managedPosition = false;
  let riskMetrics: ReplayRiskMetrics | null = null;
  let exitPlanSummary: ReplayExitPlanSummary | null = null;
  let dustReport: ReplayDustReport = emptyDustReport();
  let lastEventTime = signal.submit_time;
  let currentPosition = repository.findPositionByInstrument(
    fixture.scope,
    fixture.instrument.instId,
    'strategy',
  );
  const activePositionOpen =
    currentPosition !== undefined &&
    currentPosition.state !== 'closed' &&
    Decimal.parse(currentPosition.quantity).isPositive();
  const activeProtection =
    !activePositionOpen || currentPosition === undefined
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
  const reduceSide = currentPosition?.direction === 'short' ? 'buy' : 'sell';
  const outstandingExitOrders =
    activePositionOpen && currentPosition !== undefined
      ? instrumentOrders.filter(
          order =>
            order.side === reduceSide &&
            (order.state === 'new' ||
              order.state === 'open' ||
              order.state === 'partially_filled'),
        )
      : [];
  const reconciliationBlocked =
    activePositionOpen &&
    (unreconciledQuantity.isPositive() || outstandingExitOrders.length > 0);
  if (activePositionOpen && unreconciledQuantity.isPositive()) {
    notRunReasons.push(`成交回报未对清:${fixture.instrument.instId}`);
    traceWithSignal.push(`exit_unreconciled_setup:${fixture.instrument.instId}`);
  }
  if (outstandingExitOrders.length > 0) {
    notRunReasons.push(`存在未完成退出订单:${fixture.instrument.instId}`);
    traceWithSignal.push(`exit_order_open_setup:${fixture.instrument.instId}`);
  }
  const reconciledFillReplay = replayFills(instrumentReconciliation.reconciled);

  if (
    activePositionOpen &&
    currentPosition !== undefined &&
    activeProtection !== null &&
    activeProtection.uncovered_quantity === '0.00000000' &&
    !reconciliationBlocked
  ) {
    managedPosition = true;
    const positionDirection: ReplayDirection =
      currentPosition.direction === 'short' ? 'short' : 'long';
    const evidence = exitEvidence;
    const manager = new ProtectionManager(repository, evidence);
    const stopAssessment = manager.assess(
      fixture.scope,
      currentPosition,
      'stop_loss' satisfies ProtectionKind,
    );
    const activeStopRow = evidence
      .listProtections(fixture.scope)
      .find(
        row =>
          row.protection_id === stopAssessment.protection_id &&
          row.state === 'active',
      );
    let currentStop = Decimal.parse(activeStopRow?.trigger_price ?? signal.stop_price);
    const initialStop = currentStop;
    // 契约 §7.3：`R_trade` 在入场回报对账完成后锁定一次，此后不再重算。
    // 只有本次回放真正成交时才用本次入场事实（实际成交均价 `P` 与 sizing 锁定的 `S`）；
    // 既有持仓回放（入场被拦 / 重启）退回持仓成交均价与当前生效止损。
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
    const rTradeInput: RTradeInput = {
      actual_average_price: actualAveragePrice,
      initial_stop_price: initialStopForRTrade,
      taker_fee_rate: Decimal.parse(fixture.instrument.taker_fee_rate),
      product: fixture.sizing.product,
      funding_rate: fundingTerms.rate,
      funding_settlements: fundingTerms.settlements,
    };
    const rTrade = computeRTrade(rTradeInput);
    const rTradeOneTarget = rTrade.r_trade;
    const rTradeThreeTarget = rTrade.r_trade.multiply(Decimal.parse('3')).roundToScale(8, 'half_up');
    const tickSize = Decimal.parse(fixture.instrument.tick_size);
    const lotSize = Decimal.parse(fixture.instrument.lot_size);
    const minQty = Decimal.parse(fixture.instrument.min_qty);
    riskMetrics = {
      actual_average_price: actualAveragePrice.toString(),
      initial_stop_price: initialStopForRTrade.toString(),
      taker_fee_rate: rTradeInput.taker_fee_rate.toString(),
      funding_rate_used: fundingTerms.rate.toString(),
      funding_settlements: fundingTerms.settlements,
      price_distance: rTrade.price_distance.toString(),
      entry_fee_per_unit: rTrade.entry_fee_per_unit.toString(),
      exit_fee_per_unit: rTrade.exit_fee_per_unit.toString(),
      stop_slippage_per_unit: rTrade.stop_slippage_per_unit.toString(),
      funding_buffer_per_unit: rTrade.funding_buffer_per_unit.toString(),
      r_trade: rTrade.r_trade.toString(),
      // 下面三行只用于证据/诊断；判定路径是逐报价 `netGainPerUnit`（契约 §7.3）。
      plus_1r_threshold_price: quoteForTargetNet(
        positionDirection,
        actualAveragePrice,
        rTrade,
        rTradeOneTarget,
      ).toString(),
      plus_3r_threshold_price: quoteForTargetNet(
        positionDirection,
        actualAveragePrice,
        rTrade,
        rTradeThreeTarget,
      ).toString(),
      fee_breakeven_price: feeBreakevenPrice(
        positionDirection,
        actualAveragePrice,
        rTrade,
        tickSize,
      ).toString(),
    };
    const openedAtMs = toEpochMs(currentPosition.opened_at);
    const expiryMs = openedAtMs + 24 * 60 * 60 * 1000;
    const expiryAt = new Date(expiryMs).toISOString();
    const q0FromFills = Decimal.parse(reconciledFillReplay.entry_quantity);
    const q0 =
      newEntryExecuted && entryQuantity !== null
        ? Decimal.parse(entryQuantity)
        : q0FromFills.isPositive()
          ? q0FromFills
          : Decimal.parse(currentPosition.quantity);
    const priorClosed = newEntryExecuted
      ? Decimal.ZERO
      : Decimal.parse(reconciledFillReplay.closed_quantity);
    const exitBook = new ExitPlanBook({
      q0,
      lot_size: fixture.instrument.lot_size,
      min_qty: fixture.instrument.min_qty,
      sample_id: fixture.sample_id,
    });
    if (!newEntryExecuted && priorClosed.isPositive()) {
      const adopted = exitBook.adoptPriorHalfExit(priorClosed);
      if (adopted !== null) {
        traceWithSignal.push(
          `exit_adopt_half:${adopted.confirmed_filled_quantity}:${adopted.state}`,
        );
      }
    }
    const positionIdForExit = currentPosition.position_id;
    const exitPlanId = `${positionIdForExit}-v01-exit`;
    const finalTargetPrice = quoteForTargetNet(
      positionDirection,
      actualAveragePrice,
      rTrade,
      rTradeThreeTarget,
    ).toString();
    let exitPlanRowState = 'draft';
    const writeExitPlanRow = (state: string, now: string): void => {
      repository.upsertExitPlan(fixture.scope, {
        mode: fixture.scope.mode,
        account_id: fixture.scope.account_id,
        exit_plan_id: exitPlanId,
        position_id: positionIdForExit,
        state,
        target_price: finalTargetPrice,
        planned_fraction: '0.5',
        time_limit_at: expiryAt,
        created_at: signal.submit_time,
        updated_at: now,
      });
      exitPlanRowState = state;
    };
    writeExitPlanRow('draft', signal.submit_time);
    let lastFillPrice =
      reconciledFillReplay.last_fill_price !== null
        ? Decimal.parse(reconciledFillReplay.last_fill_price)
        : actualAveragePrice;

    const reconcileExitBook = (): void => {
      exitBook.reconcile(
        evidence.listFills(fixture.scope),
        evidence.listOrders(fixture.scope),
      );
    };

    const settleAfterExit = (
      exit: ReplayExit,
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
            actor: 'strategy_a',
            intent_id:
              protectionIntentId(repository, fixture.scope, positionIdForExit) ?? undefined,
          },
        });
        currentPosition = reloaded;
        reconcileExitBook();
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
          actor: 'strategy_a',
          intent_id:
            protectionIntentId(repository, fixture.scope, reloaded.position_id) ?? undefined,
        },
      });
      currentStop = Decimal.parse(ensured.trigger_price);
      reconcileExitBook();
      return false;
    };

    const tightenAfterFirstTarget = (eventTime: string): void => {
      const half = exitBook.half;
      if (half === null || half.state !== 'completed') {
        return;
      }
      const candidates: Decimal[] = [];
      const breakeven = feeBreakevenPrice(
        positionDirection,
        actualAveragePrice,
        rTrade,
        tickSize,
      );
      if (breakeven.isPositive()) {
        candidates.push(breakeven);
      }
      const swing = computeTrailingSwingStopCandidate(
        fixture,
        positionDirection,
        openedAtMs,
        toEpochMs(eventTime),
      );
      if (swing !== null) {
        candidates.push(swing);
      }
      const valid = candidates.filter(candidate => {
        const tighter =
          positionDirection === 'long'
            ? candidate.compare(currentStop) > 0
            : candidate.compare(currentStop) < 0;
        const correctSide =
          positionDirection === 'long'
            ? candidate.compare(lastFillPrice) < 0
            : candidate.compare(lastFillPrice) > 0;
        return tighter && correctSide;
      });
      if (valid.length === 0) {
        return;
      }
      let best = valid[0] as Decimal;
      for (const candidate of valid.slice(1)) {
        if (
          positionDirection === 'long'
            ? candidate.compare(best) > 0
            : candidate.compare(best) < 0
        ) {
          best = candidate;
        }
      }
      const outcome = manager.tighten({
        scope: fixture.scope,
        position_id: positionIdForExit,
        kind: 'stop_loss',
        direction: positionDirection,
        candidate_trigger_price: best.toString(),
        now: eventTime,
        audit: {
          actor: 'strategy_a',
          intent_id:
            protectionIntentId(repository, fixture.scope, positionIdForExit) ?? undefined,
        },
      });
      if (outcome.trigger_price !== null) {
        currentStop = Decimal.parse(outcome.trigger_price);
      }
      traceWithSignal.push(
        `tighten:${positionDirection}:${outcome.decision}:${eventTime}`,
      );
    };

    const postOpenQuotes = sorted(
      fixture.quotes.map(item => ({ ...item, open_time: item.event_time })),
    ).filter(item =>
      newEntryExecuted
        ? toEpochMs(item.event_time) > openedAtMs
        : toEpochMs(item.event_time) >= openedAtMs,
    );
    const quoteGroups: { readonly eventTime: string; readonly quotes: ReplayQuote[] }[] = [];
    for (const item of postOpenQuotes) {
      const lastGroup = quoteGroups.at(-1);
      if (lastGroup !== undefined && toEpochMs(lastGroup.eventTime) === toEpochMs(item.event_time)) {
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
        cancelOpenEntriesForBlock(fixture, repository, groupEventTime, traceWithSignal);
      }
      const requiredExitField = positionDirection === 'long' ? 'bid' : 'ask';
      const evaluatedQuotes: {
        readonly quote: ReplayQuote;
        readonly directionQuote: string;
        readonly price: Decimal;
      }[] = [];
      let missingQuoteTime: string | null = null;
      for (const candidateQuote of group.quotes) {
        const rawDirectionQuote = positionDirection === 'long' ? candidateQuote.bid : candidateQuote.ask;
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
        notRunReasons.push(`缺少退出可成交方向报价(${requiredExitField}):${missingQuoteTime}`);
        traceWithSignal.push(`exit_quote_missing_${requiredExitField}:${missingQuoteTime}`);
        break;
      }

      if (exitPlanRowState === 'draft') {
        writeExitPlanRow('active', groupEventTime);
      }
      reconcileExitBook();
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

      // 契约 §7.3：`+nR` 按逐报价评估判定，不反解价位。对每个候选报价 `X`
      // 调 `netGainPerUnit`，与 `n × R_trade` 比大小。
      const evaluatedWithNet = evaluatedQuotes.map(item => ({
        ...item,
        net_gain: netGainPerUnit(positionDirection, item.price, actualAveragePrice, rTrade),
      }));
      const stopCandidates = evaluatedWithNet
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
      const threeCandidates = evaluatedWithNet
        .filter(item => item.net_gain.compare(rTradeThreeTarget) >= 0)
        .sort((left, right) => right.net_gain.compare(left.net_gain));
      const oneCandidates = evaluatedWithNet
        .filter(item => item.net_gain.compare(rTradeOneTarget) >= 0)
        .sort((left, right) => right.net_gain.compare(left.net_gain));
      const stopCandidate = stopCandidates[0];
      const threeCandidate = threeCandidates[0];
      const oneCandidate = oneCandidates[0];
      const stopHit = stopCandidate !== undefined;
      const threeHit = threeCandidate !== undefined;
      const oneHit = oneCandidate !== undefined;
      const timeExpired = toEpochMs(groupEventTime) >= expiryMs;

      // 已有全平意图：先补完同一退出计划的确认缺量，不再发分批或重新触发。
      const activeFull = exitBook.full;
      if (activeFull !== null) {
        if (activeFull.state !== 'active') {
          // 全平意图一旦存在就不再新建分批，也不对只剩零头的仓位重复发起全平。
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
            exits.push(
              blockedExitPlan(blocked, groupEventTime, '全平余量低于最小量或交易单位'),
            );
          }
          notRunReasons.push(`退出计划被最小量挡住:${activeFull.kind}:${groupEventTime}`);
          break;
        }
        if (!info.missing.isPositive()) {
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
        if (exit.result === 'not_executed') {
          notRunReasons.push(`退出报价未成交:${activeFull.kind}:${groupEventTime}`);
          continue;
        }
        if (settleAfterExit(exit, activeFull.kind === 'stop_loss', groupEventTime)) {
          break;
        }
        continue;
      }

      if (stopHit && stopCandidate !== undefined) {
        sameBarStopFirst = threeHit || oneHit;
        const plan = exitBook.beginFullExit('stop_loss', remaining);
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
          if (exit.result === 'not_executed') {
            notRunReasons.push(`退出报价未成交:stop_loss:${groupEventTime}`);
          } else if (settleAfterExit(exit, true, groupEventTime)) {
            break;
          }
        }
        continue;
      }
      if (timeExpired) {
        const selected = bestDirectionQuote(evaluatedQuotes, positionDirection);
        if (selected !== null) {
          const plan = exitBook.beginFullExit('time_limit', remaining);
          if (plan.state === 'canceled') {
            exits.push(blockedExitPlan(plan, groupEventTime, '到期余量低于最小量或交易单位'));
            notRunReasons.push(`到期退出被最小量挡住:${groupEventTime}`);
            break;
          }
          const info = exitBook.missingQuantity(plan.plan_id, remaining);
          if (info.blocked) {
            const blocked = exitBook.full;
            if (blocked !== null) {
              exits.push(blockedExitPlan(blocked, groupEventTime, '到期退出余量低于最小量'));
            }
            notRunReasons.push(`到期退出被最小量挡住:${groupEventTime}`);
            break;
          }
          if (info.missing.isPositive()) {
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
                exitBook.recordOrderAttempt(plan.plan_id, clientOrderId),
            });
            exits.push(exit);
            if (exit.result === 'not_executed') {
              notRunReasons.push(`退出报价未成交:time_limit:${groupEventTime}`);
            } else if (settleAfterExit(exit, false, groupEventTime)) {
              break;
            }
          }
        }
        continue;
      }
      if (threeHit && threeCandidate !== undefined) {
        const plan = exitBook.beginFullExit('plus_3R', remaining);
        if (plan.state === 'canceled') {
          exits.push(blockedExitPlan(plan, groupEventTime, '最终目标余量低于最小量或交易单位'));
          notRunReasons.push(`最终目标退出被最小量挡住:${groupEventTime}`);
          break;
        }
        const info = exitBook.missingQuantity(plan.plan_id, remaining);
        if (info.blocked) {
          const blocked = exitBook.full;
          if (blocked !== null) {
            exits.push(blockedExitPlan(blocked, groupEventTime, '最终目标余量低于最小量'));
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
          if (exit.result === 'not_executed') {
            notRunReasons.push(`退出报价未成交:plus_3R:${groupEventTime}`);
          } else if (settleAfterExit(exit, false, groupEventTime)) {
            break;
          }
        }
        continue;
      }

      const halfPlan = exitBook.full === null ? exitBook.half : null;
      const halfActive = halfPlan !== null && halfPlan.state === 'active';
      if (oneHit || halfActive) {
        const plan = oneHit ? exitBook.beginFirstTarget() : halfPlan;
        if (plan !== null && plan.state === 'active') {
          const selected =
            oneHit && oneCandidate !== undefined
              ? oneCandidate
              : bestDirectionQuote(evaluatedQuotes, positionDirection);
          if (selected !== null) {
            const info = exitBook.missingQuantity(plan.plan_id, remaining);
            if (info.blocked) {
              const blocked = exitBook.half;
              if (blocked !== null) {
                exits.push(
                  blockedExitPlan(blocked, groupEventTime, '首次分批余量低于最小量'),
                );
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
                  exitBook.recordOrderAttempt(plan.plan_id, clientOrderId),
              });
              exits.push(exit);
              if (exit.result === 'not_executed') {
                notRunReasons.push(`退出报价未成交:plus_1R:${groupEventTime}`);
              } else if (settleAfterExit(exit, false, groupEventTime)) {
                break;
              }
            }
          }
        } else if (
          plan !== null &&
          plan.state === 'canceled' &&
          !exits.some(exit => exit.plan_id === plan.plan_id)
        ) {
          exits.push(
            blockedExitPlan(plan, groupEventTime, '可交易余量低于最小量或交易单位'),
          );
          notRunReasons.push(`首次分批被最小量挡住:${groupEventTime}`);
        }
      }
      tightenAfterFirstTarget(groupEventTime);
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
    const finalRemaining = stillOpen
      ? Decimal.parse(finalPosition.quantity)
      : Decimal.ZERO;
    if (!stillOpen) {
      manager.retire({
        scope: fixture.scope,
        position_id: positionIdForExit,
        kind: 'stop_loss' satisfies ProtectionKind,
        to: 'canceled',
        now: lastEventTime,
        audit: {
          actor: 'strategy_a',
          intent_id:
            protectionIntentId(repository, fixture.scope, positionIdForExit) ?? undefined,
        },
      });
    }
    const finalRowState = stillOpen
      ? exitPlanRowState === 'draft'
        ? 'draft'
        : 'active'
      : 'completed';
    writeExitPlanRow(finalRowState, lastEventTime);
    const planRow = repository.getExitPlan(fixture.scope, exitPlanId);
    const halfRecord = exitBook.half;
    const fullRecord = exitBook.full;
    exitPlanSummary =
      planRow === undefined
        ? null
        : {
            exit_plan_id: planRow.exit_plan_id,
            state: planRow.state,
            target_price: planRow.target_price,
            planned_fraction: planRow.planned_fraction,
            time_limit_at: planRow.time_limit_at ?? expiryAt,
            q0: q0.toString(),
            half_target_quantity:
              halfRecord?.target_quantity ?? Decimal.ZERO.toString(),
            half_confirmed_quantity:
              halfRecord?.confirmed_filled_quantity ?? Decimal.ZERO.toString(),
            half_unreconciled_quantity:
              halfRecord?.unreconciled_quantity ?? Decimal.ZERO.toString(),
            half_state: halfRecord?.state ?? null,
            full_exit_kind: fullRecord?.kind ?? null,
            full_target_quantity:
              fullRecord?.target_quantity ?? Decimal.ZERO.toString(),
            full_confirmed_quantity:
              fullRecord?.confirmed_filled_quantity ?? Decimal.ZERO.toString(),
            full_unreconciled_quantity:
              fullRecord?.unreconciled_quantity ?? Decimal.ZERO.toString(),
            full_state: fullRecord?.state ?? null,
          };
    dustReport = buildDustReport({
      q0,
      remaining: finalRemaining,
      book: exitBook,
      lot: lotSize,
    });
  }

  const conclusion: ReplayConclusion =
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
  const finalState: ReplaySetupState =
    finalPositionOpen && (newEntryExecuted || managedPosition)
      ? 'managing_position'
      : exits.some(exit => exit.result === 'executed') && !finalPositionOpen
        ? 'completed'
        : entryNotRunState !== null && !managedPosition
          ? entryNotRunState
          : newEntryExecuted || managedPosition
            ? 'managing_position'
            : 'ended';

  return {
    sample_id: fixture.sample_id,
    conclusion,
    state: finalState,
    signal,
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
    risk_metrics: riskMetrics,
    exit_plan: exitPlanSummary,
    dust: dustReport,
    not_run_reasons: notRunReasons,
    rule_trace: traceWithSignal,
    database_dump: dumpDatabase(fixture.database, fixture.scope),
  };
}

export const replay = replayStrategyAV01;
