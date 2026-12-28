/**
 * 审计事件写入口的**单一规则源**（#39 · G4）。
 *
 * 背景：审计事件有两个写入口——
 *
 * - 强入口 `TradeRepository.appendAuditEvent`（领域层，生产路径全部走它）；
 * - 弱入口 `LocalStore.appendAuditEvent`（存储层公开面，目前只有测试在用）。
 *
 * 两者原本口径不一致（弱入口缺时间可解析校验、缺标识安全校验、缺 JSON 脱敏）。
 * 本模块把「同一输入必须得到同一结论」的三条规则抽出来，两个入口各自调用，
 * 补齐弱入口到与强入口等价。
 *
 * 两条硬纪律：
 *
 * 1. **零 import**：本模块不引入任何依赖（连类型 import 也没有），因此既不碰
 *    Node / Electron 能力，也不跨层依赖存储层或领域层。
 * 2. **错误类型分层**：本模块不自己造错误类型。失败一律通过注入的 `fail`
 *    抛出——存储层注入 `storage_invalid_argument`，领域层注入
 *    `trade_invalid_argument`，谁调用谁负责。
 */

/** 审计事件的必填要素（字段名与 `audit_events` 表列名一致）。 */
export interface AuditEventRequiredFields {
  readonly event_id: string;
  readonly occurred_at: string;
  readonly actor: string;
  readonly action: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly request_id: string;
  readonly before_state: string | null;
  readonly after_state: string | null;
}

/** 失败回调：抛错并终止写入，由调用层决定错误类型。 */
export type AuditEventFail = (message: string, field: string) => never;

/** 必填的非空字符串字段。 */
const REQUIRED_TEXT_FIELDS = [
  'event_id',
  'occurred_at',
  'actor',
  'action',
  'entity_type',
  'entity_id',
  'request_id',
] as const;

/** 必须**显式存在**（允许显式 `null`，不允许缺字段）的状态字段。 */
const REQUIRED_STATE_FIELDS = ['before_state', 'after_state'] as const;

/**
 * 必填要素校验：缺任一必填字段、时间不可解析、前后状态未显式提供，都拒写。
 *
 * - 必填字符串字段：非空（去掉首尾空白后仍非空）。
 * - `occurred_at`：必须可解析（`Date.parse` 得到有限值），否则时间线排序无意义。
 * - `before_state` / `after_state`：字段必须存在；显式 `null` 表示「无状态可记」，
 *   缺字段表示调用方没想清楚，两者不能混同。
 */
export function assertAuditEventRequired(
  input: Partial<AuditEventRequiredFields>,
  fail: AuditEventFail,
): void {
  for (const field of REQUIRED_TEXT_FIELDS) {
    const value = input[field];
    if (typeof value !== 'string' || value.trim() === '') {
      return fail(`审计事件字段 ${field} 缺失或为空`, field);
    }
  }
  const occurredAt = input.occurred_at;
  if (typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) {
    return fail('审计事件时间无效', 'occurred_at');
  }
  for (const field of REQUIRED_STATE_FIELDS) {
    if (input[field] === undefined) {
      return fail(`审计事件字段 ${field} 必须显式提供`, field);
    }
  }
}

/**
 * 标识安全校验：全部标识类字符串逐个过注入的 `assertSafe`。
 *
 * 标识是「可被检索、可被回显」的字段，一旦粘进凭证或敏感内容就会顺着
 * 日志、索引和检索结果外泄。任一标识被拒即整体拒写（不留半条记录）。
 */
export function assertAuditEventIdentifiers(
  values: readonly (string | null | undefined)[],
  assertSafe: (value: string) => void,
): void {
  for (const value of values) {
    if (typeof value !== 'string') {
      continue;
    }
    assertSafe(value);
  }
}

/** 单个受检标识：字段名（与 `audit_events` 表列名一致）+ 待检值。 */
export interface AuditIdentifierEntry {
  readonly field: string;
  readonly value: string | null | undefined;
}

/**
 * 标识字符校验：C0 控制字符与 DEL 一律拒写（#257 · Q-210-5 · 甲方）。
 *
 * 只拒绝两类字符，保持判定可预测：
 *
 * - C0 控制字符：U+0000 – U+001F（含 `\t`、`\n`、`\r`）；
 * - DEL：U+007F。
 *
 * 放行：空格（U+0020）、非 ASCII（含中文）及其余 U+0080 以上可打印字符。
 * `null` / `undefined` / 非字符串跳过（与 `assertAuditEventIdentifiers` 现状一致）。
 * 命中即按注入的 `fail` 抛错并终止——不落半条记录。
 */
export function assertAuditEventIdentifierChars(
  entries: readonly { readonly field: string; readonly value: string | null | undefined }[],
  fail: AuditEventFail,
): void {
  for (const { field, value } of entries) {
    if (typeof value !== 'string') {
      continue;
    }
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code <= 0x1f || code === 0x7f) {
        return fail(`审计标识字段 ${field} 含控制字符`, field);
      }
    }
  }
}

/**
 * `request_id_kind` 的合法取值集合（#39 · G6）。
 *
 * 该键只表达「本次写入用的 `request_id` 是真实请求标识（`request`）还是
 * 意图标识兜底（`intent_fallback`）」，不表达业务结果。除这两个取值外
 * 一律拒写（fail closed），不降级为警告、不静默丢弃。
 */
export const AUDIT_REQUEST_ID_KINDS = ['request', 'intent_fallback'] as const;

/** `request_id_kind` 的 payload 顶层键名。 */
export const AUDIT_REQUEST_ID_KIND_KEY = 'request_id_kind';

/**
 * payload 键白名单校验（#39 · G6）：payload 顶层若含 `request_id_kind`，
 * 取值必须是 `'request'` 或 `'intent_fallback'`，否则拒写。
 *
 * - payload 缺失 / 非 JSON / 不是 JSON 对象：不由此规则处理——JSON 合法性
 *   由 `sanitizeAuditEventJson` 负责拒写（错误类型分层不变）。
 * - payload 不含该键（历史事件或其它写入点）：直接放行，语义为「未标注 / 未知」，
 *   不得推断为 `'request'`。
 * - 取值非法：整体拒写，不落库（不留半条记录）。
 */
export function assertAuditEventPayloadKeys(
  payloadText: string | null | undefined,
  fail: AuditEventFail,
): void {
  if (payloadText === null || payloadText === undefined) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return;
  }
  const record = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, AUDIT_REQUEST_ID_KIND_KEY)) {
    return;
  }
  const kind = record[AUDIT_REQUEST_ID_KIND_KEY];
  if (!(AUDIT_REQUEST_ID_KINDS as readonly unknown[]).includes(kind)) {
    return fail(
      `审计事件 payload 键 ${AUDIT_REQUEST_ID_KIND_KEY} 取值必须是 request 或 intent_fallback`,
      `payload.${AUDIT_REQUEST_ID_KIND_KEY}`,
    );
  }
}

/**
 * JSON 字段脱敏：解析 → 注入的 `sanitize`（脱敏 + 已登记凭证拦截）→ 序列化。
 *
 * - `null` / `undefined` → `null`（无内容可记）。
 * - 非法 JSON 或不是 JSON 对象 → 拒写（错误类型由各层的 `fail` 决定）。
 * - `sanitize` 返回的就是落库文本：脱敏后的值，敏感标记被替换为占位值。
 */
export function sanitizeAuditEventJson(
  value: string | null | undefined,
  sanitize: (parsed: object) => string,
  fail: AuditEventFail,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return fail('审计事件 JSON 字段必须是 JSON 对象文本', 'json');
  }
  if (parsed === null || typeof parsed !== 'object') {
    return fail('审计事件 JSON 字段必须是 JSON 对象文本', 'json');
  }
  return sanitize(parsed);
}
