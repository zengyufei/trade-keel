/**
 * Strategy A v0.2 deterministic replay (REQ-T2-12, REQ-T2-13).
 *
 * 口径来源：`交易策略与产品方案.md` §3.1.3 与
 * `docs/architecture/t2-execution-contract.md` §10.3。退出里的 `R_trade`、
 * `+nR` 与扣费保本价一律走 §7.3 的 `r-trade.ts` 原语，本模块不复制公式。
 *
 * 本模块只做回放：不联网、不发交易所请求、不读环境变量。所有订单都落在
 * 本地 `sandbox_sim` 数据库。
 */
import { computeAtTarget } from './indicators';
import { Decimal } from './decimal';
import {
  buildBuyLimitPrice,
  floorToGrid,
  roundStopPrice,
  roundStressTarget,
} from './rounding';
import {
  ProtectionManager,
  createSqlProtectionEvidence,
  protectionIntentId,
  type ProtectionKind,
  type ProtectionTightenDecision,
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
import type {
  ReplayBlockFact,
  ReplayCandle,
  ReplayConclusion,
  ReplayDumpRow,
  ReplayEntry,
  ReplayQuote,
  ReplayRiskMetrics,
  ReplaySetupState,
} from './strategy-a-v01';

/** v0.2 的规则版本标识；参数变更必须另建版本，不重写历史信号。 */
export const STRATEGY_A_V02_RULE_VERSION = 'A-v0.2';

/**
 * 契约 §10.3 冻结参数。输出里逐策略回放携带一份，便于区分历史信号口径。
 */
export const STRATEGY_A_V02_PARAMS = Object.freeze({
  anchor_lookback_days: 180,
  anchor_confirm_bars: 3,
  anchor_min_day_gap: 5,
  breakout_threshold_atr_multiple: '0.25',
  pullback_zone_half_width_atr_multiple: '0.25',
  trigger_min_atr_multiple: '0.1',
  stop_atr_multiple: '0.2',
  target_atr_multiple: '0.25',
  min_target_to_planned_risk: '1.5',
  waiting_window_hours: 720,
  max_holding_hours: 72,
  first_target_reduce_fraction: '0.5',
  trailing_swing_confirm_bars: 2,
  line_rounding: 'half_up@8',
  quote_max_age_seconds: 2,
  submit_max_delay_seconds: 30,
});

export type V02V01State = 'absent' | 'pending_trigger' | 'filled';
export type V02SetupOutcome =
  | 'waiting'
  | 'triggered'
  | 'cancelled_breakout_extension'
  | 'cancelled_daily_close'
  | 'expired_window'
  | 'anchor_used'
  | 'no_setup';

export type V02AdmissionOutcome =
  | 'accepted'
  | 'rejected_no_target_above_plan'
  | 'rejected_target_not_above_plan'
  | 'rejected_target_below_1_5r';

export interface V02TargetAdmission {
  readonly outcome: V02AdmissionOutcome;
  readonly first_target_price: string | null;
  readonly target_swing_day: string | null;
  readonly target_swing_high: string | null;
  readonly latest_daily_atr: string | null;
  readonly planned_risk_per_unit: string;
  readonly planned_net_gain_per_unit: string;
  readonly target_to_risk_ratio: string;
  readonly required_ratio: string;
}

export interface V02Signal {
  readonly direction: 'long';
  readonly breakout_day_open_time: string;
  readonly breakout_day_close_time: string;
  readonly breakout_high: string;
  readonly older_anchor_open_time: string;
  readonly newer_anchor_open_time: string;
  readonly older_anchor_high: string;
  readonly newer_anchor_high: string;
  readonly day_gap: number;
  readonly anchor_key: string;
  readonly a0: string;
  readonly b: string;
  readonly pullback_zone_low: string;
  readonly pullback_zone_high: string;
  readonly lower_edge: string;
  readonly first_touch_close_time: string;
  readonly trigger_open_time: string;
  readonly trigger_close_time: string;
  readonly trigger_index: number;
  readonly close: string;
  readonly stop_price: string;
  readonly plan_price: string;
  readonly first_target_price: string | null;
  readonly submit_time: string;
  readonly target_admission: V02TargetAdmission;
}

export interface V02SetupSummary {
  readonly breakout_day_open_time: string;
  readonly breakout_day_close_time: string;
  readonly anchor_key: string;
  readonly older_anchor_open_time: string;
  readonly newer_anchor_open_time: string;
  readonly a0: string;
  readonly b: string;
  readonly pullback_zone_low: string;
  readonly pullback_zone_high: string;
  readonly lower_edge: string;
  readonly first_touch_close_time: string | null;
  readonly outcome: V02SetupOutcome;
}

/** `+1R` 只上移止损；它不是退出，单独记在 `protection_moves`。 */
export type V02ProtectionMoveKind = 'plus_1R_breakeven' | 'post_target_swing';

export interface V02ProtectionMove {
  readonly event_time: string;
  readonly kind: V02ProtectionMoveKind;
  readonly candidate_trigger_price: string;
  readonly previous_trigger_price: string | null;
  readonly effective_trigger_price: string | null;
  readonly decision: ProtectionTightenDecision | 'rejected_wrong_side';
  readonly applied: boolean;
}

export type V02ExitKind =
  | 'stop_loss'
  | 'plus_3R'
  | 'first_target'
  | 'trendline_invalidation'
  | 'time_limit';

export interface V02ReplayExit {
  readonly event_time: string;
  readonly kind: V02ExitKind;
  readonly result: 'executed' | 'not_executed';
  readonly order: SandboxMatchResult | null;
  readonly detail: string;
}

export interface V02PriorityResolution {
  readonly winner: 'v0.1' | 'v0.2' | 'none';
  readonly v02_action: 'inactive' | 'take_slot' | 'display_only';
  readonly invalidate_v01_pending: boolean;
  readonly v01_requires_new_1h_pullback: boolean;
  readonly reason: string;
}

export interface V02ReplayOutput {
  readonly sample_id: string;
  readonly rule_version: string;
  readonly params: Readonly<Record<string, string | number>>;
  readonly conclusion: ReplayConclusion;
  readonly state: ReplaySetupState;
  readonly setup: V02SetupSummary | null;
  readonly signal: V02Signal | null;
  readonly rejection_reason: string | null;
  readonly priority: V02PriorityResolution;
  readonly entry: ReplayEntry;
  readonly exits: readonly V02ReplayExit[];
  readonly protection_moves: readonly V02ProtectionMove[];
  readonly same_bar_stop_first: boolean;
  readonly risk_metrics: ReplayRiskMetrics | null;
  readonly not_run_reasons: readonly string[];
  readonly rule_trace: readonly string[];
  readonly database_dump: readonly ReplayDumpRow[];
}

export interface V02ReplayFixture {
  readonly sample_id: string;
  readonly scope: TradeScope;
  readonly instrument: SandboxInstrument;
  readonly candles: Readonly<{
    readonly '1d': readonly ReplayCandle[];
    readonly '1h': readonly ReplayCandle[];
  }>;
  readonly quotes: readonly ReplayQuote[];
  readonly blocks?: readonly ReplayBlockFact[];
  readonly submit_offset_seconds?: number;
  readonly sizing: Omit<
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
  };
  readonly database: TradeSqlPort;
  /** Set when the sample represents an IOC whose protection cannot be confirmed. */
  readonly protection_unconfirmed?: boolean;
  /** v0.1 在同一币种同一时刻的状态（契约 §11 优先级输入）。 */
  readonly v01_state?: V02V01State;
  /** 跨回放复用的“已用锚点”台账；缺省时只在本轮回放内记账。 */
  readonly used_anchor_pairs?: readonly string[];
}

interface DailySwing {
  readonly index: number;
  readonly candle: ReplayCandle;
  readonly high: Decimal;
}

interface AnchorPair {
  readonly older: DailySwing;
  readonly newer: DailySwing;
  readonly key: string;
  readonly dayGap: number;
}

interface RawV02Signal {
  readonly breakoutDay: ReplayCandle;
  readonly anchors: AnchorPair;
  readonly a0: Decimal;
  readonly b: Decimal;
  readonly pullbackZoneLow: Decimal;
  readonly pullbackZoneHigh: Decimal;
  readonly lowerEdge: Decimal;
  readonly firstTouch: ReplayCandle;
  readonly trigger: ReplayCandle;
  readonly triggerIndex: number;
  readonly stopPrice: Decimal;
  readonly planPrice: Decimal;
  readonly submitTime: string;
}

interface TargetSelection {
  readonly observable: boolean;
  readonly price: Decimal | null;
  readonly swing: DailySwing | null;
  readonly latestDailyAtr: Decimal | null;
  readonly outcome: V02AdmissionOutcome;
}

interface ScanResult {
  readonly rawSignal: RawV02Signal | null;
  readonly state: ReplaySetupState;
  readonly setup: V02SetupSummary | null;
  readonly observable: boolean;
  readonly hadConfirmedBreakout: boolean;
  readonly outcome: V02SetupOutcome;
  readonly trace: string[];
  readonly notRunReasons: string[];
}

const QUOTE_MAX_AGE_MS = 2_000;
const CLOSE_TIME_OFFSET_MS = 30_000;
const WAITING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_HOLDING_HOURS = 72;
const MAX_HOLDING_MS = MAX_HOLDING_HOURS * 60 * 60 * 1000;
const DAILY_MS = 24 * 60 * 60 * 1000;
const P_010 = Decimal.parse('0.1');
const P_020 = Decimal.parse('0.2');
const P_025 = Decimal.parse('0.25');
const P_15 = Decimal.parse('1.5');
const P_3 = Decimal.parse('3');

function toEpochMs(timestamp: string): number {
  return new Date(timestamp).getTime();
}

function sorted<T extends { readonly open_time?: string; readonly event_time?: string }>(
  rows: readonly T[],
): T[] {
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

function extreme(values: readonly Decimal[], mode: 'min' | 'max'): Decimal {
  return values.reduce((current, value) =>
    mode === 'min' ? Decimal.min(current, value) : Decimal.max(current, value),
  );
}

function toDecimalText(value: number): string {
  return Number.isFinite(value) ? value.toFixed(8) : '0';
}

function dayNumber(openTime: string): number {
  return Math.floor(toEpochMs(openTime) / DAILY_MS);
}

function atrAt(
  fixture: V02ReplayFixture,
  bar: '1d' | '1h',
  candles: readonly ReplayCandle[],
  targetOpenTime: string,
): Decimal | null {
  const result = computeAtTarget({
    inst_id: fixture.instrument.instId,
    bar,
    target_open_time: targetOpenTime,
    candles,
  });
  if (result.status !== 'ok' || result.point.atr14 === null) {
    return null;
  }
  return Decimal.parse(toDecimalText(result.point.atr14));
}

function lineAt(anchors: AnchorPair, dayOpenTime: string): Decimal {
  const olderDay = dayNumber(anchors.older.candle.open_time);
  const newerDay = dayNumber(anchors.newer.candle.open_time);
  const targetDay = dayNumber(dayOpenTime);
  const slope = anchors.newer.high
    .subtract(anchors.older.high)
    .divide(Decimal.fromInteger(BigInt(newerDay - olderDay)));
  return anchors.older.high.add(slope.multiply(Decimal.fromInteger(BigInt(targetDay - olderDay))));
}

function confirmedDailySwingHighs(
  daily: readonly ReplayCandle[],
  lastIndex: number,
): DailySwing[] {
  const swings: DailySwing[] = [];
  for (let center = 0; center <= lastIndex - 3; center += 1) {
    const candle = daily[center];
    const leftThree = daily[center - 3];
    const leftTwo = daily[center - 2];
    const leftOne = daily[center - 1];
    const rightOne = daily[center + 1];
    const rightTwo = daily[center + 2];
    const rightThree = daily[center + 3];
    if (
      candle === undefined ||
      leftThree === undefined ||
      leftTwo === undefined ||
      leftOne === undefined ||
      rightOne === undefined ||
      rightTwo === undefined ||
      rightThree === undefined
    ) {
      continue;
    }
    const high = candleValue(candle, 'high');
    const neighbors = [leftThree, leftTwo, leftOne, rightOne, rightTwo, rightThree].map(bar =>
      candleValue(bar, 'high'),
    );
    if (neighbors.every(neighbor => high.compare(neighbor) > 0)) {
      swings.push({ index: center, candle, high });
    }
  }
  return swings;
}

/**
 * 最近 180 根日线里取最近两个已确认摆动高点；不跳过最近锚点去凑线。
 */
function selectAnchorPair(daily: readonly ReplayCandle[], breakoutIndex: number): AnchorPair | null {
  const windowStart = Math.max(0, breakoutIndex - 179);
  const swings = confirmedDailySwingHighs(daily, breakoutIndex).filter(
    swing => swing.index >= windowStart,
  );
  const newer = swings.at(-1);
  const older = swings.at(-2);
  if (newer === undefined || older === undefined) {
    return null;
  }
  const dayGap = dayNumber(newer.candle.open_time) - dayNumber(older.candle.open_time);
  if (dayGap < 5 || newer.high.compare(older.high) >= 0) {
    return null;
  }
  return {
    older,
    newer,
    key: `${older.candle.open_time}:${older.high.toString()}->${newer.candle.open_time}:${newer.high.toString()}`,
    dayGap,
  };
}

function setupSummary(
  raw: Pick<
    RawV02Signal,
    'breakoutDay' | 'anchors' | 'a0' | 'b' | 'pullbackZoneLow' | 'pullbackZoneHigh' | 'lowerEdge'
  >,
  outcome: V02SetupOutcome,
  firstTouch: ReplayCandle | null,
): V02SetupSummary {
  return {
    breakout_day_open_time: raw.breakoutDay.open_time,
    breakout_day_close_time: raw.breakoutDay.close_time,
    anchor_key: raw.anchors.key,
    older_anchor_open_time: raw.anchors.older.candle.open_time,
    newer_anchor_open_time: raw.anchors.newer.candle.open_time,
    a0: raw.a0.toString(),
    b: raw.b.toString(),
    pullback_zone_low: raw.pullbackZoneLow.toString(),
    pullback_zone_high: raw.pullbackZoneHigh.toString(),
    lower_edge: raw.lowerEdge.toString(),
    first_touch_close_time: firstTouch?.close_time ?? null,
    outcome,
  };
}

function emptySetupSummary(outcome: V02SetupOutcome): V02SetupSummary {
  return {
    breakout_day_open_time: '',
    breakout_day_close_time: '',
    anchor_key: '',
    older_anchor_open_time: '',
    newer_anchor_open_time: '',
    a0: '0',
    b: '0',
    pullback_zone_low: '0',
    pullback_zone_high: '0',
    lower_edge: '0',
    first_touch_close_time: null,
    outcome,
  };
}

function firstClosedAtOrAfter(
  candles: readonly ReplayCandle[],
  eventMs: number,
): number {
  return candles.findIndex(
    candle => candle.state === 'closed' && toEpochMs(candle.open_time) >= eventMs,
  );
}

/**
 * 扫描日线突破与等待窗口。只读取目标时点已经收盘的数据：
 * 日线摆动点要求右侧 3 根已收盘；1h 触发只看已收盘 1h。
 */
function scanV02Setup(fixture: V02ReplayFixture): ScanResult {
  const daily = sorted(fixture.candles['1d']);
  const hourly = sorted(fixture.candles['1h']);
  const trace: string[] = [];
  const notRunReasons: string[] = [];
  const usedAnchors = new Set(fixture.used_anchor_pairs ?? []);
  const reportedUsedAnchors = new Set<string>();
  let observable = false;
  let hadConfirmedBreakout = false;
  let lastOutcome: V02SetupOutcome = 'no_setup';
  let lastSetup: V02SetupSummary | null = null;
  let skipDailyThroughMs = Number.NEGATIVE_INFINITY;

  for (let index = 0; index < daily.length; index += 1) {
    const day = daily[index];
    if (day === undefined || day.state !== 'closed') {
      continue;
    }
    if (toEpochMs(day.close_time) <= skipDailyThroughMs) {
      continue;
    }
    const dayAtr = atrAt(fixture, '1d', daily, day.open_time);
    if (dayAtr === null) {
      continue;
    }
    observable = true;
    if (index < 1) {
      continue;
    }
    const previousDay = daily[index - 1];
    if (previousDay === undefined || previousDay.state !== 'closed') {
      continue;
    }
    const previousAtr = atrAt(fixture, '1d', daily, previousDay.open_time);
    if (previousAtr === null) {
      continue;
    }
    const anchors = selectAnchorPair(daily, index);
    if (anchors === null) {
      continue;
    }
    if (usedAnchors.has(anchors.key)) {
      if (!reportedUsedAnchors.has(anchors.key)) {
        reportedUsedAnchors.add(anchors.key);
        trace.push(`anchor_used:${anchors.key}`);
      }
      lastOutcome = 'anchor_used';
      continue;
    }
    const previousThreshold = Decimal.max(
      lineAt(anchors, previousDay.open_time).add(previousAtr.multiply(P_025)),
      anchors.newer.high,
    );
    const dayThreshold = Decimal.max(
      lineAt(anchors, day.open_time).add(dayAtr.multiply(P_025)),
      anchors.newer.high,
    );
    // 盘中刺穿不算：这里只比较日收盘与前一日收盘。
    if (candleValue(previousDay, 'close').compare(previousThreshold) > 0) {
      continue;
    }
    if (candleValue(day, 'close').compare(dayThreshold) <= 0) {
      continue;
    }

    hadConfirmedBreakout = true;
    const a0 = dayAtr;
    const lineAtBreakout = lineAt(anchors, day.open_time);
    const b = lineAtBreakout.add(a0.multiply(P_025));
    const pullbackZoneLow = b.subtract(a0.multiply(P_025));
    const pullbackZoneHigh = b.add(a0.multiply(P_025));
    const raw = {
      breakoutDay: day,
      anchors,
      a0,
      b,
      pullbackZoneLow,
      pullbackZoneHigh,
      lowerEdge: pullbackZoneLow,
    };
    lastSetup = setupSummary(raw, 'waiting', null);
    lastOutcome = 'waiting';
    trace.push(
      `breakout:${day.open_time}`,
      `anchors:${anchors.key}`,
      `a0:${a0.toString()}`,
      `b:${b.toString()}`,
      `zone:${pullbackZoneLow.toString()}..${pullbackZoneHigh.toString()}`,
    );
    if (fixture.v01_state === 'pending_trigger') {
      trace.push(`priority:v02_takes_slot:${day.close_time}`);
      trace.push(`priority:v01_pending_invalidated:${day.close_time}`);
    }

    const breakoutCloseMs = toEpochMs(day.close_time);
    const deadlineMs = breakoutCloseMs + WAITING_WINDOW_MS;
    const breakoutHigh = candleValue(day, 'high');
    const extensionLimit = breakoutHigh.add(a0);
    let firstTouch: ReplayCandle | null = null;
    let firstTouchIndex = -1;
    let lastDailyCheckMs = breakoutCloseMs;
    let endedAtMs: number | null = null;
    let endedOutcome: V02SetupOutcome | null = null;
    const startIndex = firstClosedAtOrAfter(hourly, breakoutCloseMs);

    if (startIndex >= 0) {
      for (let candleIndex = startIndex; candleIndex < hourly.length; candleIndex += 1) {
        const bar = hourly[candleIndex];
        if (bar === undefined || bar.state !== 'closed') {
          continue;
        }
        const barCloseMs = toEpochMs(bar.close_time);

        // 契约 §10.3：日线失效与 1h 触发同刻时先取消。
        const newlyClosedDaily = daily.filter(
          candle =>
            candle.state === 'closed' &&
            toEpochMs(candle.close_time) > lastDailyCheckMs &&
            toEpochMs(candle.close_time) <= barCloseMs,
        );
        for (const dailyBar of newlyClosedDaily) {
          trace.push(`intake:1d:${dailyBar.close_time}`);
        }
        const invalidatingDaily = newlyClosedDaily.find(
          candle => candleValue(candle, 'close').compare(pullbackZoneLow) < 0,
        );
        for (const dailyBar of newlyClosedDaily) {
          lastDailyCheckMs = Math.max(lastDailyCheckMs, toEpochMs(dailyBar.close_time));
        }
        if (invalidatingDaily !== undefined) {
          trace.push(`cancel:daily_close_below_edge:${invalidatingDaily.open_time}`);
          endedAtMs = barCloseMs;
          endedOutcome = 'cancelled_daily_close';
          break;
        }

        // 首次触及前，1h high 越过突破日 high + A0 即取消；
        // 同一根同时回踩 + 冲高也在这里按取消处理。
        if (firstTouch === null && candleValue(bar, 'high').compare(extensionLimit) > 0) {
          trace.push(`cancel:breakout_high_extension:${bar.close_time}`);
          endedAtMs = barCloseMs;
          endedOutcome = 'cancelled_breakout_extension';
          break;
        }

        if (firstTouch === null) {
          const low = candleValue(bar, 'low');
          const high = candleValue(bar, 'high');
          const intersects = low.compare(pullbackZoneHigh) <= 0 && high.compare(pullbackZoneLow) >= 0;
          if (intersects) {
            firstTouch = bar;
            firstTouchIndex = candleIndex;
            trace.push(`pullback:${bar.close_time}`);
          }
        }

        if (firstTouch !== null) {
          const oneHourAtr = atrAt(fixture, '1h', hourly, bar.open_time);
          if (oneHourAtr === null) {
            notRunReasons.push(`缺少 1h ATR 窗口:${bar.open_time}`);
            continue;
          }
          const triggerThreshold = b.add(oneHourAtr.multiply(P_010));
          const close = candleValue(bar, 'close');
          const open = candleValue(bar, 'open');
          if (close.compare(open) > 0 && close.compare(triggerThreshold) > 0) {
            const offset = fixture.submit_offset_seconds ?? 1;
            const submitMs = barCloseMs + offset * 1000;
            if (submitMs >= deadlineMs) {
              trace.push(`expired:window:${bar.close_time}`);
              endedAtMs = deadlineMs;
              endedOutcome = 'expired_window';
              break;
            }
            const range = hourly
              .slice(firstTouchIndex, candleIndex + 1)
              .filter(candle => candle.state === 'closed');
            const lowestLow = extreme(range.map(candle => candleValue(candle, 'low')), 'min');
            const stopPrice = roundStopPrice(
              lowestLow.subtract(oneHourAtr.multiply(P_020)),
              Decimal.parse(fixture.instrument.tick_size),
              'long',
            );
            const planPrice = buildBuyLimitPrice(
              close,
              Decimal.parse(fixture.instrument.tick_size),
            );
            trace.push(`trigger:${bar.close_time}`);
            return {
              rawSignal: {
                breakoutDay: day,
                anchors,
                a0,
                b,
                pullbackZoneLow,
                pullbackZoneHigh,
                lowerEdge: pullbackZoneLow,
                firstTouch,
                trigger: bar,
                triggerIndex: candleIndex - startIndex + 1,
                stopPrice,
                planPrice,
                submitTime: new Date(submitMs).toISOString(),
              },
              state: 'triggered',
              setup: setupSummary(raw, 'triggered', firstTouch),
              observable: true,
              hadConfirmedBreakout: true,
              outcome: 'triggered',
              trace,
              notRunReasons,
            };
          }
        }

        if (barCloseMs >= deadlineMs) {
          trace.push(`expired:window:${bar.close_time}`);
          endedAtMs = deadlineMs;
          endedOutcome = 'expired_window';
          break;
        }
      }
    }

    if (endedOutcome === 'cancelled_breakout_extension' || endedOutcome === 'cancelled_daily_close') {
      usedAnchors.add(anchors.key);
      lastOutcome = endedOutcome;
      lastSetup = setupSummary(raw, endedOutcome, firstTouch);
      skipDailyThroughMs = endedAtMs ?? breakoutCloseMs;
      trace.push(`setup_end:${endedOutcome}:${anchors.key}`);
      continue;
    }
    if (endedOutcome === 'expired_window') {
      usedAnchors.add(anchors.key);
      lastOutcome = endedOutcome;
      lastSetup = setupSummary(raw, endedOutcome, firstTouch);
      skipDailyThroughMs = endedAtMs ?? deadlineMs;
      trace.push(`setup_end:${endedOutcome}:${anchors.key}`);
      continue;
    }

    // 数据在等待窗口内结束：保留当前 setup 的等待态。
    return {
      rawSignal: null,
      state: 'waiting_pullback',
      setup: setupSummary(raw, 'waiting', firstTouch),
      observable: true,
      hadConfirmedBreakout: true,
      outcome: 'waiting',
      trace,
      notRunReasons,
    };
  }

  if (!observable) {
    return {
      rawSignal: null,
      state: 'waiting_pullback',
      setup: null,
      observable: false,
      hadConfirmedBreakout,
      outcome: 'no_setup',
      trace,
      notRunReasons: ['指标窗口不足或不可观察'],
    };
  }
  return {
    rawSignal: null,
    state: hadConfirmedBreakout ? 'ended' : 'waiting_pullback',
    setup: lastSetup ?? emptySetupSummary(lastOutcome),
    observable: true,
    hadConfirmedBreakout,
    outcome: hadConfirmedBreakout ? lastOutcome : 'no_setup',
    trace,
    notRunReasons,
  };
}

/**
 * 第一目标：信号时已知 180 根日线摆动高点中 `P_plan` 上方最近一处（同价取较新），
 * 减 `0.25 × 最新日线 ATR`，向上取 tick。
 */
function selectFirstTarget(
  fixture: V02ReplayFixture,
  dailyInput: readonly ReplayCandle[],
  triggerCloseTime: string,
  planPrice: Decimal,
): TargetSelection {
  const daily = sorted(dailyInput).filter(
    candle =>
      candle.state === 'closed' && toEpochMs(candle.close_time) <= toEpochMs(triggerCloseTime),
  );
  const latestDaily = daily.at(-1);
  if (latestDaily === undefined) {
    return {
      observable: false,
      price: null,
      swing: null,
      latestDailyAtr: null,
      outcome: 'rejected_no_target_above_plan',
    };
  }
  const latestDailyAtr = atrAt(fixture, '1d', daily, latestDaily.open_time);
  if (latestDailyAtr === null) {
    return {
      observable: false,
      price: null,
      swing: null,
      latestDailyAtr: null,
      outcome: 'rejected_no_target_above_plan',
    };
  }
  const windowStart = Math.max(0, daily.length - 180);
  const swings = confirmedDailySwingHighs(daily, daily.length - 1).filter(
    swing => swing.index >= windowStart && swing.high.compare(planPrice) > 0,
  );
  if (swings.length === 0) {
    return {
      observable: true,
      price: null,
      swing: null,
      latestDailyAtr,
      outcome: 'rejected_no_target_above_plan',
    };
  }
  const nearest = [...swings].sort((left, right) => {
    const byHigh = left.high.compare(right.high);
    if (byHigh !== 0) {
      return byHigh;
    }
    return right.index - left.index;
  })[0];
  if (nearest === undefined) {
    return {
      observable: true,
      price: null,
      swing: null,
      latestDailyAtr,
      outcome: 'rejected_no_target_above_plan',
    };
  }
  const rawTarget = nearest.high.subtract(latestDailyAtr.multiply(P_025));
  const price = roundStressTarget(rawTarget, Decimal.parse(fixture.instrument.tick_size));
  return {
    observable: true,
    price: price.compare(planPrice) > 0 ? price : null,
    swing: nearest,
    latestDailyAtr,
    outcome:
      price.compare(planPrice) > 0
        ? 'accepted'
        : 'rejected_target_not_above_plan',
  };
}

/**
 * 资金费预留口径：入场尺寸计算跑过时直接取它的 `funding_rate_used` /
 * `funding_settlements`（契约 §7.3「不得另算一套」）；只有在没有尺寸结果时才按
 * 同一规则从 fixture 的资金费输入兜底。
 */
function resolveFundingTerms(
  fixture: V02ReplayFixture,
  sizing: EntrySizingOutcome | null = null,
): {
  readonly rate: Decimal;
  readonly settlements: number;
} {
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
    !Number.isSafeInteger(funding.interval_hours) ||
    funding.interval_hours <= 0
  ) {
    return { rate: Decimal.ZERO, settlements: 0 };
  }
  return {
    rate: Decimal.max(
      Decimal.parse(MIN_FUNDING_RATE),
      Decimal.max(
        Decimal.parse(funding.rate_latest_settled).abs(),
        Decimal.parse(funding.rate_estimated).abs(),
      ),
    ),
    settlements: Math.floor(MAX_HOLDING_HOURS / funding.interval_hours) + 1,
  };
}

function plannedRTrade(
  fixture: V02ReplayFixture,
  planPrice: Decimal,
  stopPrice: Decimal,
): ReturnType<typeof computeRTrade> {
  const funding = resolveFundingTerms(fixture);
  return computeRTrade({
    actual_average_price: planPrice,
    initial_stop_price: stopPrice,
    taker_fee_rate: Decimal.parse(fixture.instrument.taker_fee_rate),
    product: fixture.sizing.product,
    funding_rate: funding.rate,
    funding_settlements: funding.settlements,
  });
}

function evaluateTargetAdmission(
  fixture: V02ReplayFixture,
  target: TargetSelection,
  planPrice: Decimal,
  stopPrice: Decimal,
): V02TargetAdmission {
  const planned = plannedRTrade(fixture, planPrice, stopPrice);
  const required = planned.r_trade.multiply(P_15);
  const netAtTarget =
    target.price === null
      ? Decimal.ZERO
      : netGainPerUnit('long', target.price, planPrice, planned);
  const ratio = planned.r_trade.isPositive()
    ? netAtTarget.divide(planned.r_trade)
    : Decimal.ZERO;
  let outcome = target.outcome;
  if (
    (outcome === 'accepted' || outcome === 'rejected_target_not_above_plan') &&
    target.price !== null &&
    netAtTarget.compare(required) < 0
  ) {
    outcome = 'rejected_target_below_1_5r';
  }
  return {
    outcome,
    first_target_price: target.price?.toString() ?? null,
    target_swing_day: target.swing?.candle.open_time ?? null,
    target_swing_high: target.swing?.high.toString() ?? null,
    latest_daily_atr: target.latestDailyAtr?.toString() ?? null,
    planned_risk_per_unit: planned.r_trade.toString(),
    planned_net_gain_per_unit: netAtTarget.toString(),
    target_to_risk_ratio: ratio.toString(),
    required_ratio: P_15.toString(),
  };
}

function buildSignal(
  fixture: V02ReplayFixture,
  raw: RawV02Signal,
  daily: readonly ReplayCandle[],
): { readonly signal: V02Signal; readonly observable: boolean } | null {
  const target = selectFirstTarget(fixture, daily, raw.trigger.close_time, raw.planPrice);
  if (!target.observable) {
    return null;
  }
  const admission = evaluateTargetAdmission(fixture, target, raw.planPrice, raw.stopPrice);
  return {
    observable: true,
    signal: {
      direction: 'long',
      breakout_day_open_time: raw.breakoutDay.open_time,
      breakout_day_close_time: raw.breakoutDay.close_time,
      breakout_high: raw.breakoutDay.high,
      older_anchor_open_time: raw.anchors.older.candle.open_time,
      newer_anchor_open_time: raw.anchors.newer.candle.open_time,
      older_anchor_high: raw.anchors.older.high.toString(),
      newer_anchor_high: raw.anchors.newer.high.toString(),
      day_gap: raw.anchors.dayGap,
      anchor_key: raw.anchors.key,
      a0: raw.a0.toString(),
      b: raw.b.toString(),
      pullback_zone_low: raw.pullbackZoneLow.toString(),
      pullback_zone_high: raw.pullbackZoneHigh.toString(),
      lower_edge: raw.lowerEdge.toString(),
      first_touch_close_time: raw.firstTouch.close_time,
      trigger_open_time: raw.trigger.open_time,
      trigger_close_time: raw.trigger.close_time,
      trigger_index: raw.triggerIndex,
      close: raw.trigger.close,
      stop_price: raw.stopPrice.toString(),
      plan_price: raw.planPrice.toString(),
      first_target_price: target.price?.toString() ?? null,
      submit_time: raw.submitTime,
      target_admission: admission,
    },
  };
}

/**
 * 同币同刻优先级（契约 §11）：v0.2 已确认突破并进入等待回踩/1h 确认时优先；
 * v0.1 待触发状态作废；v0.1 已成交则 v0.2 只展示。
 */
export function resolveSameCoinPriority(input: {
  readonly v02_state: 'no_setup' | 'waiting_pullback' | 'triggered' | 'ended';
  readonly v01_state: V02V01State;
  readonly v02_had_confirmed_breakout?: boolean;
}): V02PriorityResolution {
  if (input.v01_state === 'filled') {
    return {
      winner: 'v0.1',
      v02_action: 'display_only',
      invalidate_v01_pending: false,
      v01_requires_new_1h_pullback: false,
      reason: 'v01_already_filled',
    };
  }
  if (input.v02_state === 'waiting_pullback' || input.v02_state === 'triggered') {
    return {
      winner: 'v0.2',
      v02_action: 'take_slot',
      invalidate_v01_pending: input.v01_state === 'pending_trigger',
      v01_requires_new_1h_pullback: false,
      reason: 'v02_confirmed_breakout_priority',
    };
  }
  if (input.v02_had_confirmed_breakout === true) {
    const pending = input.v01_state === 'pending_trigger';
    return {
      winner: pending ? 'v0.2' : 'none',
      v02_action: 'inactive',
      invalidate_v01_pending: pending,
      v01_requires_new_1h_pullback: pending,
      reason: pending ? 'v02_ended_v01_must_restart' : 'v02_ended',
    };
  }
  if (input.v01_state === 'pending_trigger') {
    return {
      winner: 'v0.1',
      v02_action: 'inactive',
      invalidate_v01_pending: false,
      v01_requires_new_1h_pullback: false,
      reason: 'v01_pending_holds_slot',
    };
  }
  return {
    winner: 'none',
    v02_action: 'inactive',
    invalidate_v01_pending: false,
    v01_requires_new_1h_pullback: false,
    reason: 'no_active_setup',
  };
}

function activeBlockAt(
  fixture: V02ReplayFixture,
  eventTime: string,
): ReplayBlockFact | undefined {
  if (fixture.blocks === undefined || fixture.blocks.length === 0) {
    return undefined;
  }
  const targetMs = toEpochMs(eventTime);
  let active: ReplayBlockFact | undefined;
  for (const fact of sorted(fixture.blocks)) {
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
  return sorted(quotes.map(quote => ({ ...quote, open_time: quote.event_time })))
    .filter(quote => toEpochMs(quote.event_time) <= targetMs)
    .at(-1);
}

function dumpDatabase(database: TradeSqlPort, scope: TradeScope): ReplayDumpRow[] {
  const tables = ['orders', 'fills', 'positions', 'protections', 'ledger_entries', 'risk_state'];
  const rows: ReplayDumpRow[] = [];
  for (const table of tables) {
    const tableRows = database.all<Readonly<Record<string, unknown>>>(
      `SELECT * FROM ${table} WHERE mode = ? AND account_id = ? ORDER BY rowid ASC`,
      [scope.mode, scope.account_id],
    );
    for (const row of tableRows) {
      rows.push({ table, row });
    }
  }
  return rows;
}

function gateFor(
  database: TradeSqlPort,
  fixture: V02ReplayFixture,
  position: PositionRow | undefined,
  unconfirmed: boolean,
): {
  readonly protection: ReplayEntry['protection'];
  readonly gate: RiskGateDecision;
  readonly report: RecoveryReport;
} {
  const report = recoverAfterRestart(database, fixture.scope);
  const gate = new TradingArmGate(fixture.scope);
  if (!unconfirmed) {
    gate.arm();
  }
  const decision = gate.evaluate(report, 'increase_risk');
  const positionReport =
    position === undefined
      ? undefined
      : report.positions.find(item => item.position_id === position.position_id);
  return {
    protection:
      positionReport === undefined
        ? null
        : {
            state:
              positionReport.protections.find(item => item.kind === 'stop_loss')?.state ??
              'none',
            covered_quantity: positionReport.covered_quantity,
            uncovered_quantity: positionReport.uncovered_quantity,
            reason_code:
              positionReport.protections.find(item => item.kind === 'stop_loss')?.reason_code ??
              null,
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
  fixture: V02ReplayFixture,
  repository: TradeRepository,
  updatedAt: string,
  trace: string[],
): void {
  repository.writeTransaction(() => {
    const openPositions = repository
      .listPositions(fixture.scope)
      .filter(position => position.state !== 'closed' && Decimal.parse(position.quantity).isPositive());
    const openPositionByInst = new Map<string, PositionRow>();
    for (const position of openPositions) {
      openPositionByInst.set(position.instId, position);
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

function executeExit(
  fixture: V02ReplayFixture,
  repository: TradeRepository,
  position: PositionRow,
  quote: ReplayQuote,
  directionQuote: string,
  quantity: string,
  eventTime: string,
  kind: V02ExitKind,
  index: number,
): V02ReplayExit {
  const request: SandboxMatchRequest = {
    client_order_id: `${fixture.sample_id}-exit-${index}`,
    instId: fixture.instrument.instId,
    side: position.direction === 'long' ? 'sell' : 'buy',
    order_type: 'market',
    quantity,
    reference_price: directionQuote,
    slippage_rate: quote.slippage_rate,
    matched_at: eventTime,
    fill_plan: quote.fill_plan,
    liquidity: 'taker',
  };
  const match = matchOrder(request, fixture.instrument);
  if (match.filled_quantity === '0.00000000') {
    return {
      event_time: eventTime,
      kind,
      result: 'not_executed',
      order: match,
      detail: '退出报价未成交',
    };
  }
  const result = new SandboxExecutor(repository).execute({
    scope: fixture.scope,
    intent_id: `${fixture.sample_id}-exit-intent-${index}`,
    client_order_id: request.client_order_id,
    instrument: fixture.instrument,
    request,
  });
  return {
    event_time: eventTime,
    kind,
    result: 'executed',
    order: result.match,
    detail: '退出已落库',
  };
}

interface TrailingCandidate {
  readonly candle: ReplayCandle;
  readonly price: Decimal;
}

/**
 * 第一目标减仓确认后，用已确认 1h 摆动低点（左右各 2 根、中心收盘在首笔成交后）
 * 减 `0.2 × ATR(14,1h)` 生成收紧候选。
 */
function trailingSwingCandidate(
  fixture: V02ReplayFixture,
  openedAtMs: number,
  asOfMs: number,
): TrailingCandidate | null {
  const hourly = sorted(fixture.candles['1h']).filter(
    candle => candle.state === 'closed' && toEpochMs(candle.close_time) <= asOfMs,
  );
  for (let centerIndex = hourly.length - 3; centerIndex >= 2; centerIndex -= 1) {
    const center = hourly[centerIndex];
    const leftTwo = hourly[centerIndex - 2];
    const leftOne = hourly[centerIndex - 1];
    const rightOne = hourly[centerIndex + 1];
    const rightTwo = hourly[centerIndex + 2];
    if (
      center === undefined ||
      leftTwo === undefined ||
      leftOne === undefined ||
      rightOne === undefined ||
      rightTwo === undefined ||
      toEpochMs(center.close_time) <= openedAtMs
    ) {
      continue;
    }
    const centerLow = candleValue(center, 'low');
    const neighbors = [leftTwo, leftOne, rightOne, rightTwo].map(bar => candleValue(bar, 'low'));
    if (!neighbors.every(low => centerLow.compare(low) < 0)) {
      continue;
    }
    const atr = atrAt(fixture, '1h', hourly, rightTwo.open_time);
    if (atr === null) {
      continue;
    }
    const price = roundStopPrice(
      centerLow.subtract(atr.multiply(P_020)),
      Decimal.parse(fixture.instrument.tick_size),
      'long',
    );
    return { candle: center, price };
  }
  return null;
}

export function replayStrategyAV02(fixture: V02ReplayFixture): V02ReplayOutput {
  const scan = scanV02Setup(fixture);
  const trace = [...scan.trace];
  const daily = sorted(fixture.candles['1d']);
  const built =
    scan.rawSignal === null ? null : buildSignal(fixture, scan.rawSignal, daily);
  const signal = built?.signal ?? null;
  const setupState: ReplaySetupState =
    signal !== null ? 'triggered' : scan.state;
  const priority = resolveSameCoinPriority({
    v02_state:
      signal !== null
        ? 'triggered'
        : scan.hadConfirmedBreakout
          ? scan.state === 'waiting_pullback'
            ? 'waiting_pullback'
            : 'ended'
          : 'no_setup',
    v01_state: fixture.v01_state ?? 'absent',
    v02_had_confirmed_breakout: scan.hadConfirmedBreakout,
  });
  const notRunReasons = [...scan.notRunReasons];

  if (scan.rawSignal !== null && built === null) {
    notRunReasons.push('缺少信号时点的日线 ATR 窗口');
  }

  if (signal === null) {
    return {
      sample_id: fixture.sample_id,
      rule_version: STRATEGY_A_V02_RULE_VERSION,
      params: { ...STRATEGY_A_V02_PARAMS },
      conclusion: scan.observable && notRunReasons.length === 0 ? 'PASS' : 'NOT RUN',
      state: scan.state,
      setup: scan.setup,
      signal: null,
      rejection_reason: scan.observable ? null : 'observable_only',
      priority,
      entry: {
        order: null,
        sizing: null,
        quantity: null,
        average_price: null,
        protection: null,
        gate: null,
      },
      exits: [],
      protection_moves: [],
      same_bar_stop_first: false,
      risk_metrics: null,
      not_run_reasons: notRunReasons,
      rule_trace: trace,
      database_dump: dumpDatabase(fixture.database, fixture.scope),
    };
  }

  const signalTrace = [
    ...trace,
    `signal:${signal.trigger_close_time}`,
    `submit:${signal.submit_time}`,
    `target:${signal.first_target_price ?? 'none'}`,
  ];

  if (priority.v02_action === 'display_only') {
    signalTrace.push(`priority:display_only:${priority.reason}`);
    return {
      sample_id: fixture.sample_id,
      rule_version: STRATEGY_A_V02_RULE_VERSION,
      params: { ...STRATEGY_A_V02_PARAMS },
      conclusion: 'PASS',
      state: setupState,
      setup: scan.setup,
      signal,
      rejection_reason: null,
      priority,
      entry: {
        order: null,
        sizing: null,
        quantity: null,
        average_price: null,
        protection: null,
        gate: null,
      },
      exits: [],
      protection_moves: [],
      same_bar_stop_first: false,
      risk_metrics: null,
      not_run_reasons: notRunReasons,
      rule_trace: signalTrace,
      database_dump: dumpDatabase(fixture.database, fixture.scope),
    };
  }

  if (signal.target_admission.outcome !== 'accepted') {
    signalTrace.push(`reject:${signal.target_admission.outcome}`);
    const rejectedPriority = resolveSameCoinPriority({
      v02_state: 'ended',
      v01_state: fixture.v01_state ?? 'absent',
      v02_had_confirmed_breakout: true,
    });
    return {
      sample_id: fixture.sample_id,
      rule_version: STRATEGY_A_V02_RULE_VERSION,
      params: { ...STRATEGY_A_V02_PARAMS },
      conclusion: 'PASS',
      state: 'ended',
      setup: scan.setup,
      signal,
      rejection_reason: null,
      priority: rejectedPriority,
      entry: {
        order: null,
        sizing: null,
        quantity: null,
        average_price: null,
        protection: null,
        gate: null,
      },
      exits: [],
      protection_moves: [],
      same_bar_stop_first: false,
      risk_metrics: null,
      not_run_reasons: notRunReasons,
      rule_trace: signalTrace,
      database_dump: dumpDatabase(fixture.database, fixture.scope),
    };
  }

  const repository = new TradeRepository(fixture.database, fixture.scope);
  const entryBlock =
    activeBlockAt(fixture, signal.trigger_close_time) ??
    activeBlockAt(fixture, signal.submit_time);
  const quote = quoteAtOrBefore(fixture.quotes, signal.submit_time);
  const traceWithSignal = [...signalTrace];
  let rejectionReason: string | null = null;
  let entryOrder: SandboxMatchResult | null = null;
  let entrySizing: EntrySizingOutcome | null = null;
  let entryQuantity: string | null = null;
  let entryAveragePrice: string | null = null;
  let entryProtection: ReplayEntry['protection'] = null;
  let entryGate: RiskGateDecision | null = null;
  let entryNotRunState: ReplaySetupState | null = null;
  let newEntryExecuted = false;

  if (
    toEpochMs(signal.submit_time) - toEpochMs(signal.trigger_close_time) >=
    CLOSE_TIME_OFFSET_MS
  ) {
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
    } else if (quote === undefined) {
      notRunReasons.push(`缺少提交时点报价:${signal.submit_time}`);
      entryNotRunState = 'triggered';
    } else {
      const quoteAge = toEpochMs(signal.submit_time) - toEpochMs(quote.event_time);
      if (quoteAge > QUOTE_MAX_AGE_MS || quoteAge < 0) {
        rejectionReason = 'stale_market_data';
      } else {
        const executable = quote.ask;
        if (executable === undefined || executable.trim() === '') {
          notRunReasons.push(`缺少入场可成交方向报价(ask):${quote.event_time}`);
          traceWithSignal.push(`entry_quote_missing_ask:${quote.event_time}`);
          entryNotRunState = 'triggered';
        } else if (Decimal.parse(executable).compare(Decimal.parse(signal.plan_price)) > 0) {
          rejectionReason = 'exchange_rejected';
        } else {
          const sizingRequest: EntrySizingRequest = {
            ...fixture.sizing,
            side: 'long',
            product: fixture.sizing.product,
            plan_price: signal.plan_price,
            stop_price: signal.stop_price,
            tick_size: fixture.instrument.tick_size,
            lot_size: fixture.instrument.lot_size,
            min_qty: fixture.instrument.min_qty,
            max_holding_hours: MAX_HOLDING_HOURS,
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
              side: 'buy',
              order_type: 'limit',
              limit_price: signal.plan_price,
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
            if (enteredPosition !== undefined && fixture.protection_unconfirmed !== true) {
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
            }
          }
        }
      }
    }
  }

  const exits: V02ReplayExit[] = [];
  const protectionMoves: V02ProtectionMove[] = [];
  let sameBarStopFirst = false;
  let firstTargetDone = false;
  let breakevenSettled = false;
  let riskMetrics: ReplayRiskMetrics | null = null;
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
        : null;

  if (
    newEntryExecuted &&
    activePositionOpen &&
    currentPosition !== undefined &&
    activeProtection !== null &&
    activeProtection.uncovered_quantity === '0.00000000'
  ) {
    const evidence = createSqlProtectionEvidence(fixture.database);
    const manager = new ProtectionManager(repository, evidence);
    const activeStopRow = evidence
      .listProtections(fixture.scope)
      .find(
        row =>
          row.position_id === currentPosition!.position_id &&
          row.kind === 'stop_loss' &&
          row.state === 'active',
      );
    let currentStop = Decimal.parse(activeStopRow?.trigger_price ?? signal.stop_price);
    const actualAveragePrice = Decimal.parse(
      entryOrder !== null && entryOrder.average_price !== null
        ? entryOrder.average_price
        : currentPosition.average_entry_price,
    );
    const initialStop = Decimal.parse(signal.stop_price);
    const funding = resolveFundingTerms(fixture, entrySizing);
    const rTradeInput: RTradeInput = {
      actual_average_price: actualAveragePrice,
      initial_stop_price: initialStop,
      taker_fee_rate: Decimal.parse(fixture.instrument.taker_fee_rate),
      product: fixture.sizing.product,
      funding_rate: funding.rate,
      funding_settlements: funding.settlements,
    };
    const rTrade = computeRTrade(rTradeInput);
    const plusOneTarget = rTrade.r_trade;
    const plusThreeTarget = rTrade.r_trade.multiply(P_3).roundToScale(8, 'half_up');
    const tickSize = Decimal.parse(fixture.instrument.tick_size);
    riskMetrics = {
      actual_average_price: actualAveragePrice.toString(),
      initial_stop_price: initialStop.toString(),
      taker_fee_rate: rTradeInput.taker_fee_rate.toString(),
      funding_rate_used: funding.rate.toString(),
      funding_settlements: funding.settlements,
      price_distance: rTrade.price_distance.toString(),
      entry_fee_per_unit: rTrade.entry_fee_per_unit.toString(),
      exit_fee_per_unit: rTrade.exit_fee_per_unit.toString(),
      stop_slippage_per_unit: rTrade.stop_slippage_per_unit.toString(),
      funding_buffer_per_unit: rTrade.funding_buffer_per_unit.toString(),
      r_trade: rTrade.r_trade.toString(),
      plus_1r_threshold_price: quoteForTargetNet(
        'long',
        actualAveragePrice,
        rTrade,
        plusOneTarget,
      ).toString(),
      plus_3r_threshold_price: quoteForTargetNet(
        'long',
        actualAveragePrice,
        rTrade,
        plusThreeTarget,
      ).toString(),
      fee_breakeven_price: feeBreakevenPrice(
        'long',
        actualAveragePrice,
        rTrade,
        tickSize,
      ).toString(),
    };
    const openedAtMs = toEpochMs(currentPosition.opened_at);
    const expiryMs = openedAtMs + MAX_HOLDING_MS;
    const firstTargetPrice =
      signal.first_target_price === null ? null : Decimal.parse(signal.first_target_price);
    const lowerEdge = Decimal.parse(signal.lower_edge);
    const postOpenQuotes = sorted(
      fixture.quotes.map(item => ({ ...item, open_time: item.event_time })),
    ).filter(item => toEpochMs(item.event_time) > openedAtMs);
    const quoteGroups: { readonly eventTime: string; readonly quotes: ReplayQuote[] }[] = [];
    for (const item of postOpenQuotes) {
      const lastGroup = quoteGroups.at(-1);
      if (
        lastGroup !== undefined &&
        toEpochMs(lastGroup.eventTime) === toEpochMs(item.event_time)
      ) {
        lastGroup.quotes.push(item);
      } else {
        quoteGroups.push({ eventTime: item.event_time, quotes: [item] });
      }
    }

    let lastDailyCheckMs = openedAtMs;
    for (const group of quoteGroups) {
      const groupEventTime = group.eventTime;
      const groupMs = toEpochMs(groupEventTime);
      const quoteBlock = activeBlockAt(fixture, groupEventTime);
      if (quoteBlock !== undefined) {
        traceWithSignal.push(`block_allows_exit:${quoteBlock.reason}:${groupEventTime}`);
        cancelOpenEntriesForBlock(fixture, repository, groupEventTime, traceWithSignal);
      }
      const evaluatedQuotes: {
        readonly quote: ReplayQuote;
        readonly directionQuote: string;
        readonly price: Decimal;
      }[] = [];
      let missingQuoteTime: string | null = null;
      for (const candidateQuote of group.quotes) {
        const rawDirectionQuote = candidateQuote.bid;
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
        notRunReasons.push(`缺少退出可成交方向报价(bid):${missingQuoteTime}`);
        traceWithSignal.push(`exit_quote_missing_bid:${missingQuoteTime}`);
        break;
      }

      const newlyClosedDaily = daily.filter(
        candle =>
          candle.state === 'closed' &&
          toEpochMs(candle.close_time) > lastDailyCheckMs &&
          toEpochMs(candle.close_time) <= groupMs,
      );
      for (const dailyBar of newlyClosedDaily) {
        traceWithSignal.push(`intake:1d:${dailyBar.close_time}`);
      }
      const invalidatingDaily = newlyClosedDaily.find(
        candle => candleValue(candle, 'close').compare(lowerEdge) < 0,
      );
      for (const dailyBar of newlyClosedDaily) {
        lastDailyCheckMs = Math.max(lastDailyCheckMs, toEpochMs(dailyBar.close_time));
      }

      const evaluatedWithNet = evaluatedQuotes.map(item => ({
        ...item,
        net_gain: netGainPerUnit('long', item.price, actualAveragePrice, rTrade),
      }));
      const stopCandidates = evaluatedWithNet
        .filter(item => item.price.compare(currentStop) <= 0)
        .sort((left, right) => left.price.compare(right.price));
      const threeCandidates = evaluatedWithNet
        .filter(item => item.net_gain.compare(plusThreeTarget) >= 0)
        .sort((left, right) => right.net_gain.compare(left.net_gain));
      const oneCandidates = evaluatedWithNet
        .filter(item => item.net_gain.compare(plusOneTarget) >= 0)
        .sort((left, right) => right.net_gain.compare(left.net_gain));
      const targetCandidates =
        firstTargetPrice === null
          ? []
          : evaluatedWithNet
              .filter(item => item.price.compare(firstTargetPrice) >= 0)
              .sort((left, right) => right.price.compare(left.price));
      const stopCandidate = stopCandidates[0];
      const threeCandidate = threeCandidates[0];
      const oneCandidate = oneCandidates[0];
      const targetCandidate = targetCandidates[0];
      const stopHit = stopCandidate !== undefined;
      const threeHit = threeCandidate !== undefined;
      const oneHit = oneCandidate !== undefined;
      const targetHit = targetCandidate !== undefined && !firstTargetDone;
      const timeExpired = groupMs >= expiryMs;
      const structuralHit = invalidatingDaily !== undefined;

      // 契约 §7 末段顺序：保护止损/风险退出 → 结构失效或到期全平 →
      // 最终目标全平 → 首次分批 → 止损上移。
      if (stopHit && stopCandidate !== undefined) {
        sameBarStopFirst = threeHit || oneHit || targetHit;
        const exitOutcome = executeExit(
          fixture,
          repository,
          currentPosition,
          stopCandidate.quote,
          stopCandidate.directionQuote,
          currentPosition.quantity,
          groupEventTime,
          'stop_loss',
          exits.length,
        );
        exits.push(exitOutcome);
        if (exitOutcome.result === 'not_executed') {
          notRunReasons.push(`退出报价未成交:stop_loss:${groupEventTime}`);
        }
        break;
      }
      if (timeExpired || structuralHit) {
        const kind: V02ExitKind = structuralHit ? 'trendline_invalidation' : 'time_limit';
        if (structuralHit && invalidatingDaily !== undefined) {
          traceWithSignal.push(`exit:trendline_invalidation:${invalidatingDaily.open_time}`);
        }
        if (timeExpired) {
          traceWithSignal.push(`exit:time_limit:${groupEventTime}`);
        }
        const exitQuote = evaluatedWithNet[0];
        if (exitQuote !== undefined) {
          const exitOutcome = executeExit(
            fixture,
            repository,
            currentPosition,
            exitQuote.quote,
            exitQuote.directionQuote,
            currentPosition.quantity,
            groupEventTime,
            kind,
            exits.length,
          );
          exits.push(exitOutcome);
          if (exitOutcome.result === 'not_executed') {
            notRunReasons.push(`退出报价未成交:${kind}:${groupEventTime}`);
          }
        }
        break;
      }
      if (threeHit && threeCandidate !== undefined) {
        const exitOutcome = executeExit(
          fixture,
          repository,
          currentPosition,
          threeCandidate.quote,
          threeCandidate.directionQuote,
          currentPosition.quantity,
          groupEventTime,
          'plus_3R',
          exits.length,
        );
        exits.push(exitOutcome);
        if (exitOutcome.result === 'not_executed') {
          notRunReasons.push(`退出报价未成交:plus_3R:${groupEventTime}`);
        }
        break;
      }
      if (targetHit && targetCandidate !== undefined) {
        firstTargetDone = true;
        const half = Decimal.parse(currentPosition.quantity).divide(Decimal.parse('2'), 'floor');
        const flooredHalf = floorToGrid(half, Decimal.parse(fixture.instrument.lot_size));
        const quantity =
          flooredHalf.compare(Decimal.parse(fixture.instrument.min_qty)) < 0
            ? currentPosition.quantity
            : flooredHalf.toString();
        const exitOutcome = executeExit(
          fixture,
          repository,
          currentPosition,
          targetCandidate.quote,
          targetCandidate.directionQuote,
          quantity,
          groupEventTime,
          'first_target',
          exits.length,
        );
        exits.push(exitOutcome);
        if (exitOutcome.result === 'not_executed') {
          notRunReasons.push(`退出报价未成交:first_target:${groupEventTime}`);
          break;
        }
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
        const ensured = manager.ensure({
          scope: fixture.scope,
          position: currentPosition,
          kind: 'stop_loss' satisfies ProtectionKind,
          trigger_price: currentStop.toString(),
          now: groupEventTime,
          audit: {
            actor: 'strategy_a',
            intent_id:
              protectionIntentId(repository, fixture.scope, currentPosition.position_id) ?? undefined,
          },
        });
        currentStop = Decimal.parse(ensured.trigger_price);
      }

      if (oneHit && oneCandidate !== undefined && !breakevenSettled) {
        const breakevenCandidate = feeBreakevenPrice(
          'long',
          actualAveragePrice,
          rTrade,
          tickSize,
        );
        const previousStopText = currentStop.toString();
        const bestBid = oneCandidate.price;
        if (breakevenCandidate.compare(currentStop) <= 0) {
          breakevenSettled = true;
          protectionMoves.push({
            event_time: groupEventTime,
            kind: 'plus_1R_breakeven',
            candidate_trigger_price: breakevenCandidate.toString(),
            previous_trigger_price: previousStopText,
            effective_trigger_price: currentStop.toString(),
            decision: 'unchanged',
            applied: false,
          });
          traceWithSignal.push(`protection_move:plus_1R:unchanged:${groupEventTime}`);
        } else if (breakevenCandidate.compare(bestBid) >= 0) {
          // §7.1：候选价必须仍在最新成交价的正确一侧；错误一侧拒写，原保护不动。
          protectionMoves.push({
            event_time: groupEventTime,
            kind: 'plus_1R_breakeven',
            candidate_trigger_price: breakevenCandidate.toString(),
            previous_trigger_price: previousStopText,
            effective_trigger_price: currentStop.toString(),
            decision: 'rejected_wrong_side',
            applied: false,
          });
          traceWithSignal.push(`protection_move:plus_1R:rejected_wrong_side:${groupEventTime}`);
        } else {
          const tightened = manager.tighten({
            scope: fixture.scope,
            position_id: currentPosition.position_id,
            kind: 'stop_loss' satisfies ProtectionKind,
            direction: 'long',
            candidate_trigger_price: breakevenCandidate.toString(),
            now: groupEventTime,
            audit: {
              actor: 'strategy_a',
              intent_id:
                protectionIntentId(repository, fixture.scope, currentPosition.position_id) ??
                undefined,
            },
          });
          if (tightened.trigger_price !== null) {
            currentStop = Decimal.parse(tightened.trigger_price);
          }
          if (tightened.applied || tightened.decision === 'unchanged') {
            breakevenSettled = true;
          }
          protectionMoves.push({
            event_time: groupEventTime,
            kind: 'plus_1R_breakeven',
            candidate_trigger_price: breakevenCandidate.toString(),
            previous_trigger_price: previousStopText,
            effective_trigger_price: currentStop.toString(),
            decision: tightened.decision,
            applied: tightened.applied,
          });
          traceWithSignal.push(
            `protection_move:plus_1R:${tightened.decision}:${groupEventTime}`,
          );
        }
      }

      if (firstTargetDone) {
        const swingCandidate = trailingSwingCandidate(fixture, openedAtMs, groupMs);
        if (swingCandidate !== null) {
          const previousStopText = currentStop.toString();
          const bestBid = extreme(evaluatedWithNet.map(item => item.price), 'max');
          if (swingCandidate.price.compare(currentStop) > 0) {
            if (swingCandidate.price.compare(bestBid) >= 0) {
              protectionMoves.push({
                event_time: groupEventTime,
                kind: 'post_target_swing',
                candidate_trigger_price: swingCandidate.price.toString(),
                previous_trigger_price: previousStopText,
                effective_trigger_price: currentStop.toString(),
                decision: 'rejected_wrong_side',
                applied: false,
              });
              traceWithSignal.push(
                `protection_move:post_target_swing:rejected_wrong_side:${groupEventTime}`,
              );
            } else {
              const tightened = manager.tighten({
                scope: fixture.scope,
                position_id: currentPosition.position_id,
                kind: 'stop_loss' satisfies ProtectionKind,
                direction: 'long',
                candidate_trigger_price: swingCandidate.price.toString(),
                now: groupEventTime,
                audit: {
                  actor: 'strategy_a',
                  intent_id:
                    protectionIntentId(repository, fixture.scope, currentPosition.position_id) ??
                    undefined,
                },
              });
              if (tightened.trigger_price !== null) {
                currentStop = Decimal.parse(tightened.trigger_price);
              }
              protectionMoves.push({
                event_time: groupEventTime,
                kind: 'post_target_swing',
                candidate_trigger_price: swingCandidate.price.toString(),
                previous_trigger_price: previousStopText,
                effective_trigger_price: currentStop.toString(),
                decision: tightened.decision,
                applied: tightened.applied,
              });
              traceWithSignal.push(
                `protection_move:post_target_swing:${tightened.decision}:${groupEventTime}`,
              );
            }
          }
        }
      }
    }
  }

  const conclusion: ReplayConclusion =
    notRunReasons.length > 0 || exits.some(exit => exit.result === 'not_executed')
      ? 'NOT RUN'
      : 'PASS';
  const finalState: ReplaySetupState =
    exits.length > 0
      ? 'completed'
      : entryNotRunState !== null && !newEntryExecuted
        ? entryNotRunState
        : newEntryExecuted
          ? 'managing_position'
          : 'ended';
  const finalPriority = resolveSameCoinPriority({
    v02_state: newEntryExecuted && exits.length === 0 ? 'triggered' : 'ended',
    v01_state: fixture.v01_state ?? 'absent',
    v02_had_confirmed_breakout: true,
  });

  return {
    sample_id: fixture.sample_id,
    rule_version: STRATEGY_A_V02_RULE_VERSION,
    params: { ...STRATEGY_A_V02_PARAMS },
    conclusion,
    state: finalState,
    setup: scan.setup,
    signal,
    rejection_reason: rejectionReason,
    priority: finalPriority,
    entry: {
      order: entryOrder,
      sizing: entrySizing,
      quantity: entryQuantity,
      average_price: entryAveragePrice,
      protection: entryProtection,
      gate: entryGate,
    },
    exits,
    protection_moves: protectionMoves,
    same_bar_stop_first: sameBarStopFirst,
    risk_metrics: riskMetrics,
    not_run_reasons: notRunReasons,
    rule_trace: traceWithSignal,
    database_dump: dumpDatabase(fixture.database, fixture.scope),
  };
}
