/**
 * 策略 A 共用指标模块的类型与冻结常量（#28 / REQ-T2-10）。
 *
 * 口径来源：`交易策略与产品方案.md` §3.1.1 与 `docs/architecture/t2-execution-contract.md` §10.1。
 *
 * 三条硬纪律：
 * 1. **纯函数**：本模块无 I/O、无全局可变状态，不写任何持久化/审计字段。
 * 2. **输入只用十进制字符串**（K 线契约 §4.6），内部才转成 IEEE754 number；
 *    指标值**不进入下单数值路径**，下单数值仍走 #27 的 Decimal。
 * 3. **只使用下标 ≤ 目标 K 线的数据**：调用方必须显式给出 `target_open_time`，
 *    模块永远不会自动取最后一根，也不回填任何确认时间。
 */

/** 冻结支持的 K 线周期（与 K 线服务白名单 `5m/1h/4h/1d` 一致）。 */
export type IndicatorBar = '5m' | '1h' | '4h' | '1d';

/** 全部受支持的周期，按周期从小到大。 */
export const INDICATOR_BARS: readonly IndicatorBar[] = ['5m', '1h', '4h', '1d'];

/**
 * warm-up 窗口根数：目标 K 线 + 之前 199 根（§3.1.1「每次计算取目标 K 线及之前
 * 199 根连续 K 线作为 warm-up」）。
 */
export const WARMUP_BARS = 200;

/** 冻结的 EMA 周期（§3.1.1 与 T2 契约 §10.2 门槛都用 EMA(20)/EMA(50)）。 */
export const EMA20_PERIOD = 20;
export const EMA50_PERIOD = 50;

/** 冻结的 ATR 周期（§3.1.1「ATR 以首 14 个 TR 均值初始化」）。 */
export const ATR_PERIOD = 14;

/** 冻结的 ADX 周期（§3.1.1「用 Wilder 平滑 14 期 TR/+DM/−DM」）。 */
export const ADX_PERIOD = 14;

/**
 * 一根 K 线的输入形状。
 *
 * 是 `kline.contract/v1` candle 的**结构子集**：字段名与契约逐字一致，
 * OHLC 必须是十进制字符串（契约 §4.6「不用浮点；不允许 NaN/科学计数法」），
 * 本模块内部才转成 IEEE754 number。
 */
export interface CandleInput {
  /** 周期起点，UTC ISO-8601（如 `2026-12-01T00:00:00Z`）。 */
  readonly open_time: string;
  /** 周期终点，UTC ISO-8601；契约 C4 要求等于 `open_time + 周期时长`。 */
  readonly close_time: string;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  /** 契约 §4.6：只有 `closed` 的 K 线进入指标计算（§3.1.1「只使用已确认收盘 K 线」）。 */
  readonly state: 'closed' | 'provisional';
}

/**
 * 一次指标计算的输入。
 *
 * `candles` 可以包含目标 K 线之后的数据（调用方通常持有更长的时间序列），
 * 模块只取 `open_time ≤ target_open_time` 的部分，因此未来数据不影响结果。
 */
export interface IndicatorRequest {
  /** OKX `instId`；只作为回显与日志维度，不参与数值计算。 */
  readonly inst_id: string;
  /** K 线周期；决定 UTC 对齐网格与连续性判定。 */
  readonly bar: IndicatorBar;
  /** 目标 K 线的周期起点（UTC ISO-8601）。窗口 = 目标 + 之前 199 根。 */
  readonly target_open_time: string;
  /** K 线序列，可乱序；模块按 `open_time` 升序归一。 */
  readonly candles: readonly CandleInput[];
}

/**
 * 「只观察，不产生可交易结论」的原因码。
 *
 * 数据不足/缺口/周期不匹配一律落到 `observable_only`，
 * **不得**静默用更短的窗口少算。
 */
export type ObservableReason =
  /** 目标 K 线不在输入序列里。 */
  | 'target_missing'
  /** 目标 K 线及之前的连续 K 线不足 200 根。 */
  | 'insufficient_window'
  /** 窗口内存在未确认收盘（`state != closed`）的 K 线。 */
  | 'unclosed_candle'
  /** 窗口内相邻 K 线之间有缺口（间隔大于一个周期）。 */
  | 'window_gap'
  /** 周期与声明不符（收盘时间不等于起点加周期，或相邻间隔小于一个周期）。 */
  | 'period_mismatch'
  /** 周期起点不在该周期的 UTC 对齐网格上。 */
  | 'not_utc_aligned';

/** 窗口描述（可交易观察时才有）。 */
export interface IndicatorWindowInfo {
  /** 窗口根数，恒为 `WARMUP_BARS`。 */
  readonly bars: number;
  /** 窗口首根 K 线的周期起点。 */
  readonly fromOpenTime: string;
  /** 窗口末根（即目标 K 线）的周期起点。 */
  readonly toOpenTime: string;
}

/**
 * 窗口内**逐根**的指标值。
 *
 * 未定义的值为 `null`（例如 ATR 在第 14 根之前不存在），不做 0 填充，
 * 避免下游把「还没算出来」误读成「算出来是 0」。
 */
export interface IndicatorPoint {
  /** 窗口内下标，0 = 窗口首根，199 = 目标 K 线。 */
  readonly index: number;
  readonly openTime: string;
  readonly closeTime: string;
  readonly close: number;
  /** EMA(20)，窗口首 20 根 close 的简单平均初始化。 */
  readonly ema20: number | null;
  /** EMA(50)，窗口首 50 根 close 的简单平均初始化。 */
  readonly ema50: number | null;
  /** True Range；首根无前收时取 `high − low`。 */
  readonly tr: number;
  /** ATR(14)，首 14 个 TR 均值初始化后 Wilder 递推。 */
  readonly atr14: number | null;
  /** +DM；首根无前高/前低，按 0 计。 */
  readonly plusDm: number;
  /** −DM；首根无前高/前低，按 0 计。 */
  readonly minusDm: number;
  /** Wilder 平滑 14 期 TR（与 ATR 同口径）。 */
  readonly smoothedTr: number | null;
  /** Wilder 平滑 14 期 +DM。 */
  readonly smoothedPlusDm: number | null;
  /** Wilder 平滑 14 期 −DM。 */
  readonly smoothedMinusDm: number | null;
  /** +DI = 100 × 平滑 +DM / 平滑 TR；平滑 TR 为 0 时为 0。 */
  readonly plusDi: number | null;
  /** −DI = 100 × 平滑 −DM / 平滑 TR；平滑 TR 为 0 时为 0。 */
  readonly minusDi: number | null;
  /** DX = 100 × |+DI − −DI| / (+DI + −DI)；分母为 0 时为 0。 */
  readonly dx: number | null;
  /** ADX(14)，首 14 个 DX 均值初始化后 Wilder 递推。 */
  readonly adx14: number | null;
}

/** 只观察状态（不可交易结论）。 */
export interface IndicatorObservableOnly {
  readonly status: 'observable_only';
  readonly reason: ObservableReason;
  /** 人类可读的定位信息：只含根数、下标与时间，不含任何凭证或价格敏感项。 */
  readonly detail: string;
  readonly window: null;
  readonly series: null;
  readonly point: null;
}

/** 逐根序列结果。 */
export interface IndicatorSeriesOk {
  readonly status: 'ok';
  readonly reason: null;
  readonly window: IndicatorWindowInfo;
  readonly series: readonly IndicatorPoint[];
  /** 目标 K 线那一点（= `series` 的最后一项）。 */
  readonly point: IndicatorPoint;
}

/** 单点（目标 K 线）结果。 */
export interface IndicatorTargetOk {
  readonly status: 'ok';
  readonly reason: null;
  readonly window: IndicatorWindowInfo;
  readonly series: null;
  readonly point: IndicatorPoint;
}

export type IndicatorOutcome = IndicatorSeriesOk | IndicatorObservableOnly;
export type IndicatorTargetOutcome = IndicatorTargetOk | IndicatorObservableOnly;
