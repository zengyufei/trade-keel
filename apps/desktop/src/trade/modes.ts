/**
 * 三模式与账户命名空间（契约 §3「模式与命名空间」）。
 *
 * - 模式只有 `sandbox`（实盘行情沙盘）/ `demo`（OKX 虚拟盘）/ `live`（OKX 实盘）三个取值；
 * - 所有持久化实体都带 `(mode, account_id)`，跨模式 / 跨账户读写一律拒绝；
 * - `account_id` 是**逻辑标识**，不得是 API key、UID 明文或路径。
 *
 * 这里刻意不 import `src/storage/sensitive.ts`：那一层带文件与脱敏依赖，
 * 而 T2 领域代码必须保持纯 TypeScript（契约 §1）。
 */

import { TradeError } from './errors';

/** 契约 §3 冻结的三个模式。 */
export const TRADING_MODES = ['sandbox', 'demo', 'live'] as const;

export type TradingMode = (typeof TRADING_MODES)[number];

/**
 * 三种模式的中文名（沙盘 / 虚拟盘 / 实盘）。
 *
 * 展示与日志一律用它（契约 §2 L6）：虚拟盘文案不得被误读成实盘，
 * 且「虚拟盘」相关文案里不得出现「已由交易所确认」「已确认」字样。
 */
export const MODE_LABELS: Readonly<Record<TradingMode, string>> = {
  sandbox: '沙盘',
  demo: '虚拟盘',
  live: '实盘',
};

/**
 * `account_id` 形态：契约 §3 的字面量是 `acct_...`。
 *
 * 字符集里没有 `/`、`\`、`.`、`:`，因此路径形态的入参必然被拒。
 */
export const ACCOUNT_ID_PATTERN = /^acct_[A-Za-z0-9_-]{1,64}$/;

/** 疑似密钥 / 哈希的十六进制长串（≥32 位十六进制）判定。 */
const HEX_SECRET_LIKE = /^[0-9a-fA-F]{32,}$/;

export interface TradeScope {
  readonly mode: TradingMode;
  readonly account_id: string;
}

export function isTradingMode(value: string): value is TradingMode {
  return (TRADING_MODES as readonly string[]).includes(value);
}

export function assertTradingMode(mode: string): asserts mode is TradingMode {
  if (!isTradingMode(mode)) {
    // 只回显长度：模式字段虽是自由文本，但误粘凭证进来的可能性不为零。
    throw new TradeError('trade_invalid_mode', '未知交易模式', { mode_length: mode.length });
  }
}

export function assertAccountId(accountId: string): void {
  if (typeof accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new TradeError(
      'trade_invalid_account_id',
      'account_id 必须是 acct_<字母数字下划线连字符> 形态的逻辑标识',
      { account_id_length: typeof accountId === 'string' ? accountId.length : 0 },
    );
  }
  const body = accountId.slice('acct_'.length);
  if (HEX_SECRET_LIKE.test(body)) {
    // 十六进制长串更像被误粘进来的密钥 / 签名，而不是逻辑账户号。
    throw new TradeError('trade_invalid_account_id', 'account_id 疑似密钥或签名形态，拒绝使用', {
      account_id_length: accountId.length,
    });
  }
}

/** 构造并校验一个命名空间。 */
export function makeScope(mode: string, accountId: string): TradeScope {
  assertTradingMode(mode);
  assertAccountId(accountId);
  return { mode, account_id: accountId };
}

export function scopeEquals(left: TradeScope, right: TradeScope): boolean {
  return left.mode === right.mode && left.account_id === right.account_id;
}

/**
 * 命名空间越界断言。
 *
 * 错误消息只说「模式不一致 / 账户不一致」，不回显账户号本身。
 */
export function assertScope(actual: TradeScope, expected: TradeScope): void {
  if (actual.mode !== expected.mode) {
    throw new TradeError('trade_scope_violation', '跨交易模式的读写一律拒绝', {
      expected_mode: expected.mode,
      actual_mode: actual.mode,
    });
  }
  if (actual.account_id !== expected.account_id) {
    throw new TradeError('trade_scope_violation', '跨账户的读写一律拒绝', {
      mode: actual.mode,
      account_id_length: actual.account_id.length,
    });
  }
}

/**
 * 展示 / 日志用的命名空间标签（契约 §2 L6）。
 *
 * 只带**模式中文名**与**账户号长度**，不带账户号内容：账户号是逻辑标识，
 * 但标签进入界面与日志后不应原样回显，避免被误粘的凭证类文本借名混入。
 */
export function scopeLabel(scope: TradeScope): string {
  return `${MODE_LABELS[scope.mode]}/acct#${scope.account_id.length}`;
}
