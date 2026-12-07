/**
 * 指标模块的输入错误。
 *
 * 与「只观察」是两回事：
 * - **只观察**（`observable_only`）= 数据状态问题（不足、缺口、周期不匹配、未确认收盘），
 *   调用方应等待数据、不产生可交易结论。
 * - **输入错误**（`IndicatorInputError`）= 调用方违反输入契约（非法十进制、非法时间戳、
 *   OHLC 自相矛盾、重复 K 线），必须修代码或修数据源，不能被当成「等待数据」吞掉。
 *
 * 错误消息只描述字段与问题，绝不回显凭证。
 */

export type IndicatorInputErrorCode =
  /** 周期不在 `5m/1h/4h/1d` 内。 */
  | 'invalid_bar'
  /** K 线结构不合法（缺字段、重复 `open_time`、OHLC 关系矛盾）。 */
  | 'invalid_candle_shape'
  /** 十进制字符串非法（空、NaN、科学计数法、非有限值）。 */
  | 'invalid_decimal'
  /** 时间戳不是 UTC ISO-8601 或不是合法时刻。 */
  | 'invalid_timestamp'
  /** 指标周期参数非法（非正整数）。 */
  | 'invalid_period';

export class IndicatorInputError extends Error {
  readonly code: IndicatorInputErrorCode;
  readonly detail: Readonly<Record<string, string | number>>;

  constructor(
    code: IndicatorInputErrorCode,
    message: string,
    detail: Record<string, string | number> = {},
  ) {
    super(message);
    this.name = 'IndicatorInputError';
    this.code = code;
    this.detail = { ...detail };
  }
}

export function isIndicatorInputError(value: unknown): value is IndicatorInputError {
  return value instanceof IndicatorInputError;
}
