/**
 * 可信时钟证据端口（#38 契约 v1 G-01）。
 *
 * 本模块只做一件事：判断宿主注入的时钟证据**是否可信**。
 *
 * - 纯 TypeScript，无 Electron / Node import；
 * - 门禁只读消费，**不**自己采样、不读 `new Date()`；
 * - 任一步校验失败都返回 `null`（不可信），不抛异常给界面；
 * - 阈值是契约 v1 冻结的推断级常量，实现不得自行放宽。
 *
 * 证据字段口径：
 * - `source`：时钟来源，必须在 `TRUSTED_CLOCK_SOURCES` 内；
 * - `observed_at`：采样时刻，RFC3339 带偏移或 `Z`；
 * - `synced_at`：最近一次成功同步时刻，不得晚于采样时刻；
 * - `sync_healthy`：同步健康布尔值；
 * - `offset_ms`：有符号偏差（十进制字符串，ms）。
 */

/** 可信来源白名单；其它 source 一律不可信。 */
export const TRUSTED_CLOCK_SOURCES = ['synthetic_fixture', 'host_synced'] as const;
export type TrustedClockSource = (typeof TRUSTED_CLOCK_SOURCES)[number];

/** `observed_at` 距判定时刻超过 30 秒即过期。 */
export const CLOCK_MAX_OBSERVATION_AGE_MS = 30_000;
/** `observed_at` 超前判定时刻超过 2 秒即无效。 */
export const CLOCK_FUTURE_TOLERANCE_MS = 2_000;
/** `|offset_ms|` 超过 2 秒即不可信。 */
export const CLOCK_MAX_OFFSET_MS = 2_000;
/** `synced_at` 距判定时刻超过 5 分钟即过期。 */
export const CLOCK_MAX_SYNC_AGE_MS = 300_000;

export interface TrustedClockEvidence {
  readonly source: string;
  readonly observed_at: string;
  readonly synced_at: string;
  readonly sync_healthy: boolean;
  readonly offset_ms: string;
}

/** 宿主注入的时钟端口：按判定时刻读取一份证据；读不到返回 `null`。 */
export interface TrustedClockPort {
  read(now: string): TrustedClockEvidence | null;
}

const RFC3339 = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(?:Z|([+-])(\d\d):(\d\d))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * 严格解析 RFC3339 时刻；日历 / 时钟字段非法时返回 `null`。
 *
 * 不用裸 `Date.parse`：它会把 `2026-02-30`、`24:00` 这类非法值悄悄归一化。
 */
export function parseTrustedInstant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = RFC3339.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offsetHour = match[9] === undefined ? 0 : Number(match[9]);
  const offsetMinute = match[10] === undefined ? 0 : Number(match[10]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) ||
      hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

const SIGNED_DECIMAL_INT = /^[+-]?\d+$/;

function parseOffset(value: unknown): number | null {
  if (typeof value !== 'string' || !SIGNED_DECIMAL_INT.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * 校验一份时钟证据是否可信；可信返回原证据，否则返回 `null`。
 *
 * 校验顺序（每一步失败即返回 `null`）：
 * 1. `source` 在可信白名单内；
 * 2. 两个时间字段可解析且有序（`synced_at` 不晚于 `observed_at`）；
 * 3. `observed_at` 新鲜（≤30s）且不超前判定时刻（≤2s）；
 * 4. `sync_healthy === true`；
 * 5. `offset_ms` 可解析且 `|offset| ≤ 2s`；
 * 6. `synced_at` 距判定时刻 ≤5min。
 */
export function verifyTrustedClock(
  evidence: TrustedClockEvidence | null | undefined,
  now: string,
): TrustedClockEvidence | null {
  const judgedAt = parseTrustedInstant(now);
  if (judgedAt === null) return null;
  if (evidence === null || typeof evidence !== 'object') return null;
  if (typeof evidence.source !== 'string' ||
      !(TRUSTED_CLOCK_SOURCES as readonly string[]).includes(evidence.source)) {
    return null;
  }
  const observedAt = parseTrustedInstant(evidence.observed_at);
  const syncedAt = parseTrustedInstant(evidence.synced_at);
  if (observedAt === null || syncedAt === null || syncedAt > observedAt) return null;
  if (judgedAt - observedAt > CLOCK_MAX_OBSERVATION_AGE_MS) return null;
  if (observedAt - judgedAt > CLOCK_FUTURE_TOLERANCE_MS) return null;
  if (evidence.sync_healthy !== true) return null;
  const offset = parseOffset(evidence.offset_ms);
  if (offset === null || Math.abs(offset) > CLOCK_MAX_OFFSET_MS) return null;
  if (judgedAt - syncedAt > CLOCK_MAX_SYNC_AGE_MS) return null;
  return evidence;
}

/**
 * 沙盘宿主的缺省合成证据：`source='synthetic_fixture'`，偏差为 0。
 *
 * 仅用于 sandbox；不得在快照里伪装成 `host_synced`。
 */
export function createSyntheticClockEvidence(now: string): TrustedClockEvidence {
  return {
    source: 'synthetic_fixture',
    observed_at: now,
    synced_at: now,
    sync_healthy: true,
    offset_ms: '0',
  };
}
