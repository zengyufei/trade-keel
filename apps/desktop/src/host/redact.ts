/**
 * 脱敏：所有进入渲染进程、日志与诊断文本的内容都必须先过这里。
 *
 * 目标（REQ-G-03）：凭证类值不得出现在 UI 载荷、日志、错误栈摘要或诊断包里。
 * 规则按「凭证形态」与「凭证键名」双保险，不依赖调用方自觉。
 *
 * 关键约束：匹配必须**以凭证键名为锚点**，不能用通用 `key: value` 匹配——
 * 否则一个非敏感键（例如 `Error: ...`）会把它后面的整段文本吞掉，漏掉真正的凭证。
 */

/** 合成敏感标记：只用于验证脱敏链路，绝不是真实凭证。 */
export const SYNTHETIC_SECRET_CANARY = 'SYNTH_SECRET_CANARY_DO_NOT_LOG_9f3a2c';

export const REDACTED = '[REDACTED]';

const SECRET_KEY_SOURCE =
  'api[_-]?key|secret|token|pass(?:w(?:or)?d)?|pwd|credential|authorization|cookie|session|private[_-]?key|signature';

/** 判断字段名/键名是否属于凭证类。 */
const SECRET_KEY_PATTERN = new RegExp(`(?:${SECRET_KEY_SOURCE})`, 'i');

const PEM_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const AUTH_HEADER = /\b(authorization\s*[:=]\s*)(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;

/** 凭证键名 + 引号值（值内允许空格）。 */
const QUOTED_SECRET_PAIR = new RegExp(
  `(["']?)([A-Za-z0-9_.-]{0,32}(?:${SECRET_KEY_SOURCE})[A-Za-z0-9_.-]{0,32})\\1` +
    `(\\s*[=:>]\\s*)(["'])([^"'\\n]{0,512})\\4`,
  'gi',
);

/** 凭证键名 + 非引号值。 */
const UNQUOTED_SECRET_PAIR = new RegExp(
  `([A-Za-z0-9_.-]{0,32}(?:${SECRET_KEY_SOURCE})[A-Za-z0-9_.-]{0,32})` +
    `(\\s*[=:>]\\s*)([^\\s"';,)}\\]]{1,512})`,
  'gi',
);

/** 已是脱敏占位或认证方案关键字的值不再二次改写，避免把 `Bearer [REDACTED]` 拆坏。 */
function isAlreadyRedacted(value: string): boolean {
  return value === REDACTED || value === 'Bearer' || value === 'Basic';
}

export function redact(input: string): string {
  let output = input.replace(PEM_BLOCK, '[REDACTED_PRIVATE_KEY]');
  output = output.replace(
    AUTH_HEADER,
    (_match, prefix: string, scheme: string) => `${prefix}${scheme} ${REDACTED}`,
  );
  output = output.replace(AUTH_SCHEME, (_match, scheme: string) => `${scheme} ${REDACTED}`);
  output = output.replace(
    URL_CREDENTIALS,
    (_match, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`,
  );
  output = output.replace(
    QUOTED_SECRET_PAIR,
    (
      match: string,
      keyQuote: string,
      key: string,
      separator: string,
      valueQuote: string,
      value: string,
    ) => {
      if (isAlreadyRedacted(value)) {
        return match;
      }
      return `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`;
    },
  );
  output = output.replace(
    UNQUOTED_SECRET_PAIR,
    (match: string, key: string, separator: string, value: string) => {
      if (isAlreadyRedacted(value)) {
        return match;
      }
      return `${key}${separator}${REDACTED}`;
    },
  );
  return output;
}

/** 递归脱敏日志字段：命中凭证键名的字段整体替换，字符串值按文本规则脱敏。 */
export function redactFields(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      output[key] = REDACTED;
      continue;
    }
    output[key] = redactUnknown(value);
  }
  return output;
}

function redactUnknown(value: unknown): unknown {
  if (typeof value === 'string') {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map(entry => redactUnknown(entry));
  }
  if (value !== null && typeof value === 'object') {
    return redactFields(value as Record<string, unknown>);
  }
  return value;
}

/** 错误摘要：只取 name + message，不把 stack 送进 UI 或诊断文本。 */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

export interface RedactingLoggerOptions {
  readonly sink: (line: string) => void;
  readonly scope?: string;
}

/** 包装任意输出端：message 与 fields 全部先脱敏再落盘/打印。 */
export function createRedactingLogger(options: RedactingLoggerOptions): {
  log(level: 'info' | 'warn' | 'error', message: string, fields?: Readonly<Record<string, unknown>>): void;
} {
  const scope = options.scope ?? 'desktop_host';
  return {
    log(level, message, fields) {
      const payload = {
        scope,
        level,
        message: redact(message),
        ...(fields ? redactFields(fields) : {}),
      };
      options.sink(JSON.stringify(payload));
    },
  };
}
