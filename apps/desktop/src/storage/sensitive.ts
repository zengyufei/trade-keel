/**
 * 敏感值防线：凭证、代理认证原值、模型凭证**一律不入库**。
 *
 * 三道防线（互相独立，任意一道单独失效都不会让凭证落盘）：
 *
  1. **键名拦截**：键名命中凭证形态（`api_key` / `secret` / `token` / `password` /
 *     `proxy_auth` / `model_key` …）直接拒绝写入。
  2. **值拦截**：值里出现**已登记**的敏感值（`registerSecretValue`）直接拒绝写入；
 *     值在被拒绝前**不会**进入任何 SQL 语句。
  3. **事后扫描**：库文件 / WAL 字节里若出现已登记的敏感值，`scanDatabaseForSecrets`
 *     能把它找出来（启动期可选校验、测试期硬断言）。
 *
 * 关键顺序保证：**先判定，后执行 SQL**。被拒绝的值既不会写进主库，也不会写进 WAL。
 */

import fs from 'node:fs';
import { containsRegisteredSecretValue, registeredSecretValues } from '../host/redact';
import { StorageError } from './errors';

/**
 * 合成敏感标记：只用于验证脱敏链路，绝不是真实凭证。
 *
 * 与 `host/redact.ts` 的 `SYNTHETIC_SECRET_CANARY` 并列存在：
 * 前者是通用脱敏链路的 canary，本标记专门用于「凭证不入库」这条防线的验证。
 */
export const SYNTHETIC_SECRET_MARKER = 'TK_TEST_SECRET_MARKER';

/** 凭证类键名形态。命中即拒绝写入 `app_config`。 */
const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|secret|token|passw(or)?d|pwd|credential|authorization|cookie|session|private[_-]?key|signature|access[_-]?key|model[_-]?key|proxy[_-]?auth|passphrase|mnemonic|seed)/i;

/** 领域标识符：模式取值（契约 §3）。 */
export const TRADING_MODES = ['sandbox', 'demo', 'live'] as const;
export type TradingMode = (typeof TRADING_MODES)[number];

/**
 * `account_id` 形态：契约 §3 的字面量是 `acct_...`。
 *
 * `account_id` 是逻辑标识，不得是 API key、UID 明文或路径，因此这里强制前缀与字符集。
 * T2 若需要别的形态，必须先改契约文档，再改这一处常量。
 */
export const ACCOUNT_ID_PATTERN = /^acct_[A-Za-z0-9_-]{1,64}$/;

export function isSensitiveConfigKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

/** 键名拦截：命中凭证形态就拒绝，错误消息只回显键名（键名本身不是凭证）。 */
export function assertNonSensitiveConfigKey(key: string): void {
  if (isSensitiveConfigKey(key)) {
    throw new StorageError(
      'storage_sensitive_key_rejected',
      `拒绝写入凭证类配置键：${key}`,
      { key },
    );
  }
}

/**
 * 值拦截：值里出现已登记的敏感值就拒绝。
 *
 * 注意：这里**不**把值写进错误消息，也不把它写进日志字段。
 */
export function assertNoRegisteredSecretValue(scope: string, value: string): void {
  if (containsRegisteredSecretValue(value)) {
    throw new StorageError(
      'storage_sensitive_value_rejected',
      `拒绝写入疑似凭证值（${scope}）`,
      { scope },
    );
  }
}

export function assertTradingMode(mode: string): asserts mode is TradingMode {
  if (!(TRADING_MODES as readonly string[]).includes(mode)) {
    // 只回显长度，不回显原值：模式字段虽是自由文本，
    // 但误粘凭证进来的可能性不为零，回显就会把凭证带进日志与错误摘要。
    throw new StorageError('storage_invalid_argument', '未知的交易模式', {
      mode_length: mode.length,
    });
  }
}

export function assertAccountId(accountId: string): void {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new StorageError(
      'storage_invalid_argument',
      'account_id 必须是 acct_<字母数字下划线连字符> 形态的逻辑标识',
      // 只回显长度，不回显原值：`account_id` 是自由文本字段，
      // 万一有人误把凭证粘进来，回显就会把凭证写进日志与错误摘要。
      { account_id_length: accountId.length },
    );
  }
}

export interface SecretScanHit {
  /** 命中的字节偏移。 */
  readonly offset: number;
  /** 命中的敏感值长度（不回显内容）。 */
  readonly length: number;
}

/**
 * 在二进制文件里找已登记的敏感值。
 *
 * 只回显偏移与长度，**不回显命中的值本身**——扫描结果也要能安全地写进日志。
 */
export function scanFileForRegisteredSecrets(filePath: string): SecretScanHit[] {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch {
    return [];
  }
  const hits: SecretScanHit[] = [];
  for (const secret of registeredSecretValues()) {
    const needle = Buffer.from(secret, 'utf8');
    let from = 0;
    for (;;) {
      const offset = bytes.indexOf(needle, from);
      if (offset === -1) {
        break;
      }
      hits.push({ offset, length: needle.length });
      from = offset + 1;
    }
  }
  return hits;
}

/**
 * 扫描一个数据库及其 WAL / SHM 边车文件里是否残留已登记的敏感值。
 *
 * 正常情况下应返回空数组：被拒绝的值从未进入 SQLite，主库与 WAL 都不该有它。
 */
export function scanDatabaseForSecrets(databaseFilePath: string): {
  readonly files: readonly { readonly file: string; readonly hits: number }[];
  readonly totalHits: number;
} {
  const files = [databaseFilePath, `${databaseFilePath}-wal`, `${databaseFilePath}-shm`];
  const scanned = files.map(file => ({ file, hits: scanFileForRegisteredSecrets(file).length }));
  return {
    files: scanned,
    totalHits: scanned.reduce((sum, entry) => sum + entry.hits, 0),
  };
}

