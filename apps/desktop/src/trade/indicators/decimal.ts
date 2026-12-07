import { IndicatorInputError } from './errors';

/**
 * 十进制字符串解析（K 线契约 §4.6：OHLC 是十进制字符串，不用浮点；不允许 NaN/科学计数法）。
 *
 * 输入侧只允许 `数字(.数字)?`，不接受符号位、科学计数法、空串与 `NaN`/`Infinity`。
 * 解析结果是 IEEE754 double：指标内部允许 number，但**不得**把它写进持久化或审计字段。
 */
const DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

export function parseDecimalString(value: unknown, field: string): number {
  if (typeof value !== 'string') {
    throw new IndicatorInputError('invalid_decimal', `${field} 必须是十进制字符串`, { field });
  }
  if (!DECIMAL_PATTERN.test(value)) {
    throw new IndicatorInputError('invalid_decimal', `${field} 不是合法十进制字符串`, {
      field,
      value,
    });
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new IndicatorInputError('invalid_decimal', `${field} 解析后不是有限数`, { field, value });
  }
  return parsed;
}
