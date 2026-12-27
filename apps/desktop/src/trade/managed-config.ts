/**
 * 实盘托管配置的领域纯函数（REQ-T8-02 / #72，契约 v1.2 §4 / §6）。
 *
 * 本模块零 IO：不读时钟、不碰存储、不写审计，只负责
 * - 七个字段的取值校验（非法 → `trade_invalid_argument`）；
 * - 规范化配置文本（二次确认摘要的输入）；
 * - 完整性判定与缺项清单（只给字段名，不给值）。
 *
 * 单一真值：
 * - `whitelist` 只引用既有 `instrument_authorizations`，本模块不定义任何白名单表/列；
 * - `budget` 复用 `assertReserveRatio` 的 `0 ≤ r ≤ 0.329` 口径，不复制字面量；
 * - `strategy` / `leverage` / `on_disconnect` 的取值集合只在下方常量里定义一次。
 */

import { assertReserveRatio } from './capital-budget';
import { Decimal } from './decimal';
import { TradeError } from './errors';
import { ACCOUNT_ID_PATTERN } from './modes';

/** 完整性与缺项清单使用的七个字段名，顺序固定（契约 §4）。 */
export const MANAGED_CONFIG_FIELDS = [
  'account',
  'mode',
  'strategy',
  'whitelist',
  'budget',
  'leverage',
  'on_disconnect',
] as const;

export type ManagedConfigField = (typeof MANAGED_CONFIG_FIELDS)[number];

/** 策略标识：与 #71 所有者同形，本模块只记录、不判定冲突。 */
export const MANAGED_STRATEGIES = ['strategy_a', 'strategy_b'] as const;
export type ManagedStrategy = (typeof MANAGED_STRATEGIES)[number];

/** 杠杆取值：十进制字符串，避免金额类字段用 `number` / `bigint`。 */
export const MANAGED_LEVERAGES = ['1', '2', '3'] as const;
export type ManagedLeverage = (typeof MANAGED_LEVERAGES)[number];

/** 失联行为：本期只定义「失联即停机」，其它取值拒写。 */
export const MANAGED_ON_DISCONNECT = ['halt'] as const;
export type ManagedOnDisconnect = (typeof MANAGED_ON_DISCONNECT)[number];

/** 配置输入：`account` / `mode` 来自作用域，不在此重复。 */
export interface ManagedConfigInput {
  /** `budget` 字段：底牌比例，十进制字符串，8 位小数、`0 ≤ r ≤ 0.329`。 */
  readonly reserve_ratio: string;
  readonly strategy: ManagedStrategy;
  readonly leverage: ManagedLeverage;
  readonly on_disconnect: ManagedOnDisconnect;
}

/** 持久化形态：在输入之上补作用域与更新时间。 */
export interface ManagedConfigRecord extends ManagedConfigInput {
  readonly mode: string;
  readonly account_id: string;
  readonly updated_at: string;
}

export interface ManagedConfigCompleteness {
  readonly complete: boolean;
  readonly missing: readonly ManagedConfigField[];
}

/** 白名单条目形状：与 `instrument_authorizations` 读取结果对齐。 */
export interface ManagedConfigWhitelistEntry {
  readonly base_ccy: string;
  readonly product: string;
}

function includesValue(values: readonly string[], value: unknown): boolean {
  return typeof value === 'string' && values.includes(value);
}

/** 底牌比例合法性：复用 `assertReserveRatio`，非法一律按「缺项」处理，不上抛。 */
function isReserveRatioValid(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    assertReserveRatio(Decimal.parse(value));
    return true;
  } catch {
    return false;
  }
}

/** 规范化比例文本（8 位小数）；无法解析时返回原值，保证文本总可生成。 */
function normalizedReserveRatio(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    return Decimal.parse(value).toString();
  } catch {
    return value;
  }
}

/**
 * 全字段校验：非法入参 → `trade_invalid_argument`（`detail.field` 只带字段名）。
 *
 * 校验范围只覆盖输入自带的四个字段；`account` / `mode` / `whitelist` 由作用域与
 * `instrument_authorizations` 决定，写入路径不接收外部值。
 */
export function assertManagedConfigInput(input: ManagedConfigInput): ManagedConfigInput {
  if (input === null || typeof input !== 'object') {
    throw new TradeError('trade_invalid_argument', '托管配置输入必须是对象', {
      field: 'managed_config_input',
    });
  }
  const candidate = input as unknown as Record<string, unknown>;
  if (!isReserveRatioValid(candidate.reserve_ratio)) {
    throw new TradeError('trade_invalid_argument', '托管配置 budget（reserve_ratio）非法', {
      field: 'budget',
    });
  }
  if (!includesValue(MANAGED_STRATEGIES, candidate.strategy)) {
    throw new TradeError('trade_invalid_argument', '托管配置 strategy 非法', { field: 'strategy' });
  }
  if (!includesValue(MANAGED_LEVERAGES, candidate.leverage)) {
    throw new TradeError('trade_invalid_argument', '托管配置 leverage 非法', { field: 'leverage' });
  }
  if (!includesValue(MANAGED_ON_DISCONNECT, candidate.on_disconnect)) {
    throw new TradeError('trade_invalid_argument', '托管配置 on_disconnect 非法', {
      field: 'on_disconnect',
    });
  }
  return input;
}

/** 白名单规范化为稳定顺序（去重前先按 `base_ccy:product` 排序）。 */
function canonicalWhitelist(
  whitelist: readonly ManagedConfigWhitelistEntry[],
): string[] {
  return whitelist
    .map(entry => `${entry.base_ccy}:${entry.product}`)
    .slice()
    .sort();
}

/**
 * 规范化配置文本：二次确认摘要（sha256）的唯一输入。
 *
 * 键顺序固定为 {@link MANAGED_CONFIG_FIELDS}；比例按 8 位小数归一；白名单按
 * `base_ccy:product` 排序——三者任一变化都会改变文本，从而改变摘要。
 */
export function canonicalManagedConfigText(
  record: ManagedConfigRecord,
  whitelist: readonly ManagedConfigWhitelistEntry[],
): string {
  const snapshot = {
    account: record.account_id,
    mode: record.mode,
    strategy: record.strategy,
    whitelist: canonicalWhitelist(whitelist),
    budget: normalizedReserveRatio(record.reserve_ratio),
    leverage: record.leverage,
    on_disconnect: record.on_disconnect,
  };
  return JSON.stringify(snapshot);
}

/**
 * 完整性判定：有行且七字段全部合法 → `complete=true`；否则给出缺项字段名。
 *
 * 缺行 → 七项全缺（不建默认行）。缺项与非法同列，且**只报字段名、不回显值**。
 * 记录里的字段在存储层可为 `NULL`（用于表达缺项），因此这里一律先做运行时类型检查。
 */
export function evaluateManagedConfigCompleteness(
  record: ManagedConfigRecord | null,
  whitelist: readonly ManagedConfigWhitelistEntry[],
): ManagedConfigCompleteness {
  if (record === null) {
    return { complete: false, missing: [...MANAGED_CONFIG_FIELDS] };
  }
  const fields = record as unknown as Record<string, unknown>;
  const missing: ManagedConfigField[] = [];
  if (typeof fields.account_id !== 'string' || !ACCOUNT_ID_PATTERN.test(fields.account_id)) {
    missing.push('account');
  }
  if (fields.mode !== 'live') {
    missing.push('mode');
  }
  if (!includesValue(MANAGED_STRATEGIES, fields.strategy)) {
    missing.push('strategy');
  }
  if (!Array.isArray(whitelist) || whitelist.length < 1) {
    missing.push('whitelist');
  }
  if (!isReserveRatioValid(fields.reserve_ratio)) {
    missing.push('budget');
  }
  if (!includesValue(MANAGED_LEVERAGES, fields.leverage)) {
    missing.push('leverage');
  }
  if (!includesValue(MANAGED_ON_DISCONNECT, fields.on_disconnect)) {
    missing.push('on_disconnect');
  }
  return { complete: missing.length === 0, missing };
}
