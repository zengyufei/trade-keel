/**
 * 定点十进制（契约 §2「数值与取整」）。
 *
 * 契约要求：**价格、数量、金额、费率一律不得用浮点 `number`**。
 * 本模块用「整数 + 标度」实现定点数：
 * - 内部值是 `bigint`（`units`）加一个十进制标度（`scale`），值 = `units / 10^scale`；
 * - 对外（JSON / SQLite）一律是**十进制字符串**，标度固定 8 位；
 * - `number` 在本模块里只用于「标度」「计数」这类与金额无关的量。
 *
 * 取整规则集中在 `rounding.ts`；本模块只提供精确的加减乘除、比较与按标度舍入。
 */

import { TradeError } from './errors';

/** 对外十进制标度：8 位小数（契约 §2）。 */
export const DECIMAL_SCALE = 8;

/** 内部允许的最大标度：乘法最多把 8+8 放大到 16 位，再乘就会失控。 */
const MAX_SCALE = 24;

const SCALE_FACTOR = 10n ** BigInt(DECIMAL_SCALE);

/**
 * 舍入模式：
 * - `floor`：向 −∞ 取整（「向下取」）。
 * - `ceil`：向 +∞ 取整（「向上取」）。
 * - `trunc`：向 0 截断。
 * - `half_up`：四舍五入，恰好一半时**远离零**。
 * - `half_even`：四舍六入五成双（银行家舍入）。
 */
export type RoundingMode = 'floor' | 'ceil' | 'trunc' | 'half_up' | 'half_even';

/** 十进制字面量：可选符号 + 整数 + 可选小数部分；不接受指数、空串、`NaN`。 */
const DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?$/;

export class Decimal {
  /** 定点值的有符号整数部分；真实值 = `units / 10^scale`。 */
  readonly units: bigint;
  /** 十进制标度（小数位数）。 */
  readonly scale: number;

  private constructor(units: bigint, scale: number) {
    this.units = units;
    this.scale = scale;
  }

  static readonly ZERO: Decimal = new Decimal(0n, DECIMAL_SCALE);
  static readonly ONE: Decimal = new Decimal(SCALE_FACTOR, DECIMAL_SCALE);

  /**
   * 解析十进制字符串。
   *
   * 只接受「纯十进制」形态：最多 8 位小数。指数写法、`NaN`、空串、
   * 超过 8 位小数一律拒绝——解析口径必须唯一，否则复算会出现歧义。
   */
  static parse(text: string): Decimal {
    if (typeof text !== 'string') {
      throw new TradeError('trade_invalid_decimal', '十进制输入必须是字符串', { kind: 'type' });
    }
    const trimmed = text.trim();
    const matched = DECIMAL_PATTERN.exec(trimmed);
    if (!matched) {
      throw new TradeError('trade_invalid_decimal', '十进制字面量格式非法', { length: trimmed.length });
    }
    const sign = matched[1] === '-' ? -1n : 1n;
    const integerPart = matched[2] as string;
    const fractionPart = matched[3] ?? '';
    if (fractionPart.length > DECIMAL_SCALE) {
      throw new TradeError('trade_invalid_decimal', '十进制小数位超过 8 位', {
        decimals: fractionPart.length,
      });
    }
    const digits = `${integerPart}${fractionPart.padEnd(DECIMAL_SCALE, '0')}`;
    return new Decimal(sign * BigInt(digits), DECIMAL_SCALE);
  }

  /** 由定点整数与标度构造（网格运算内部使用）。 */
  static fromScaledUnits(units: bigint, scale: number): Decimal {
    if (!Number.isInteger(scale) || scale < 0 || scale > MAX_SCALE) {
      throw new TradeError('trade_invalid_argument', '十进制标度非法', { scale: String(scale) });
    }
    return new Decimal(units, scale);
  }

  /** 由整数构造（标度固定 8 位）。 */
  static fromInteger(value: bigint): Decimal {
    return new Decimal(value * SCALE_FACTOR, DECIMAL_SCALE);
  }

  static min(left: Decimal, right: Decimal): Decimal {
    return left.compare(right) <= 0 ? left : right;
  }

  static max(left: Decimal, right: Decimal): Decimal {
    return left.compare(right) >= 0 ? left : right;
  }

  /** 对外十进制字符串：固定 8 位小数（四舍五入，远离零）。 */
  toString(): string {
    return this.roundToScale(DECIMAL_SCALE, 'half_up').toScaledString(DECIMAL_SCALE);
  }

  /** 指定标度的十进制字符串。 */
  toScaledString(scale: number): string {
    const rounded = this.roundToScale(scale, 'half_up');
    const negative = rounded.units < 0n;
    const magnitude = negative ? -rounded.units : rounded.units;
    const divisor = 10n ** BigInt(scale);
    const integerPart = magnitude / divisor;
    const fractionPart = magnitude % divisor;
    const fractionText = scale === 0 ? '' : `.${fractionPart.toString().padStart(scale, '0')}`;
    return `${negative ? '-' : ''}${integerPart.toString()}${fractionText}`;
  }

  /** 去掉多余零的十进制字符串（展示用；对外存储仍用 `toString()`）。 */
  toPlainString(): string {
    const fixed = this.toString();
    if (!fixed.includes('.')) {
      return fixed;
    }
    const trimmed = fixed.replace(/0+$/, '').replace(/\.$/, '');
    return trimmed === '-0' ? '0' : trimmed;
  }

  add(other: Decimal): Decimal {
    const aligned = this.align(other);
    return new Decimal(aligned.left + aligned.right, aligned.scale);
  }

  subtract(other: Decimal): Decimal {
    const aligned = this.align(other);
    return new Decimal(aligned.left - aligned.right, aligned.scale);
  }

  /** 精确乘法（标度相加，不丢精度；对外输出时再按 8 位舍入）。 */
  multiply(other: Decimal): Decimal {
    const scale = this.scale + other.scale;
    if (scale > MAX_SCALE) {
      throw new TradeError('trade_invalid_argument', '十进制乘法标度溢出', { scale: String(scale) });
    }
    return new Decimal(this.units * other.units, scale);
  }

  /** 除法：结果固定为 8 位标度，舍入模式由调用方指定（默认四舍五入）。 */
  divide(other: Decimal, mode: RoundingMode = 'half_up'): Decimal {
    if (other.units === 0n) {
      throw new TradeError('trade_invalid_decimal', '十进制除数为零');
    }
    const numerator = this.units * 10n ** BigInt(other.scale) * SCALE_FACTOR;
    const denominator = other.units * 10n ** BigInt(this.scale);
    return new Decimal(divideUnits(numerator, denominator, mode), DECIMAL_SCALE);
  }

  negate(): Decimal {
    return new Decimal(-this.units, this.scale);
  }

  abs(): Decimal {
    return this.units < 0n ? this.negate() : this;
  }

  compare(other: Decimal): -1 | 0 | 1 {
    const aligned = this.align(other);
    if (aligned.left < aligned.right) {
      return -1;
    }
    if (aligned.left > aligned.right) {
      return 1;
    }
    return 0;
  }

  equals(other: Decimal): boolean {
    return this.compare(other) === 0;
  }

  isZero(): boolean {
    return this.units === 0n;
  }

  isNegative(): boolean {
    return this.units < 0n;
  }

  isPositive(): boolean {
    return this.units > 0n;
  }

  /** 按目标标度舍入；目标标度大于当前标度时是精确放大。 */
  roundToScale(scale: number, mode: RoundingMode = 'half_up'): Decimal {
    if (!Number.isInteger(scale) || scale < 0 || scale > MAX_SCALE) {
      throw new TradeError('trade_invalid_argument', '十进制标度非法', { scale: String(scale) });
    }
    if (scale >= this.scale) {
      return new Decimal(this.units * 10n ** BigInt(scale - this.scale), scale);
    }
    const divisor = 10n ** BigInt(this.scale - scale);
    return new Decimal(divideUnits(this.units, divisor, mode), scale);
  }

  private align(other: Decimal): { left: bigint; right: bigint; scale: number } {
    const scale = Math.max(this.scale, other.scale);
    return {
      left: this.units * 10n ** BigInt(scale - this.scale),
      right: other.units * 10n ** BigInt(scale - other.scale),
      scale,
    };
  }
}

/**
 * 定点整数除法 + 舍入。
 *
 * `floor` / `ceil` 按**数学意义**取整（floor 向 −∞、ceil 向 +∞），
 * `half_up` 恰好一半时远离零，`half_even` 一半时取偶。
 */
export function divideUnits(
  numerator: bigint,
  denominator: bigint,
  mode: RoundingMode = 'half_up',
): bigint {
  if (denominator === 0n) {
    throw new TradeError('trade_invalid_decimal', '十进制除数为零');
  }
  const negative = numerator < 0n !== denominator < 0n;
  const absNumerator = numerator < 0n ? -numerator : numerator;
  const absDenominator = denominator < 0n ? -denominator : denominator;
  const quotient = absNumerator / absDenominator;
  const remainder = absNumerator % absDenominator;
  let increment = 0n;
  if (mode === 'trunc') {
    increment = 0n;
  } else if (mode === 'floor') {
    increment = negative && remainder !== 0n ? 1n : 0n;
  } else if (mode === 'ceil') {
    increment = !negative && remainder !== 0n ? 1n : 0n;
  } else if (mode === 'half_up') {
    increment = remainder * 2n >= absDenominator ? 1n : 0n;
  } else if (mode === 'half_even') {
    const twice = remainder * 2n;
    if (twice > absDenominator) {
      increment = 1n;
    } else if (twice === absDenominator) {
      increment = quotient % 2n === 0n ? 0n : 1n;
    }
  }
  const magnitude = quotient + increment;
  return negative ? -magnitude : magnitude;
}
