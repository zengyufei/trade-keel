/**
 * 本机状态存储的数据访问层。
 *
 * 交付范围（#20）：非敏感配置、短缓存、订单意图、审计事件四张表的读写与事务边界。
 * **不实现**成交、持仓、保护、交易账户同步（契约 §13 非目标）。
 *
 * 三条硬纪律：
 * 1. **不存敏感值**：写库前先过 `sensitive.ts` 的键名/值拦截，被拒绝的值从不进入 SQL。
 * 2. **多步写入单事务**：调用方用 `writeTransaction` 把多个写操作包成一个事务。
 * 3. **只存文本**：金额、费率、时间一律文本（契约 §8）。
 */

import { redact, redactFields } from '../host/redact';
import {
  assertAuditEventIdentifierChars,
  assertAuditEventIdentifiers,
  assertAuditEventPayloadKeys,
  assertAuditEventRequired,
  sanitizeAuditEventJson,
} from '../trade/audit-event-rules';
import type { SqliteDriver } from './driver';
import { StorageError } from './errors';
import {
  assertAccountId,
  assertNoRegisteredSecretValue,
  assertNonSensitiveConfigKey,
  assertTradingMode,
  isSensitiveConfigKey,
} from './sensitive';
import type { TradingMode } from './sensitive';

export interface StorageLogger {
  log(level: 'info' | 'warn' | 'error', message: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface OrderIntentRecord {
  readonly mode: TradingMode;
  readonly account_id: string;
  readonly client_intent_id: string;
  readonly state: string;
  readonly payload: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface AuditEventRecord {
  readonly mode: TradingMode;
  readonly account_id: string;
  readonly event_id: string;
  readonly occurred_at: string;
  readonly actor: string;
  readonly action: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly request_id: string;
  readonly before_state: string | null;
  readonly after_state: string | null;
  readonly reason_code: string | null;
  readonly payload: string | null;
}

export interface AuditEventInput {
  readonly mode: string;
  readonly account_id: string;
  readonly event_id: string;
  readonly occurred_at: string;
  readonly actor: string;
  readonly action: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly request_id: string;
  readonly before_state: string | null;
  readonly after_state: string | null;
  readonly reason_code?: string | null;
  readonly payload?: string | null;
}

export interface OrderIntentInput {
  readonly mode: string;
  readonly account_id: string;
  readonly client_intent_id: string;
  readonly state: string;
  readonly payload: string;
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface ListOrderIntentsOptions {
  readonly state?: string;
  readonly limit?: number;
}

export interface ListAuditEventsOptions {
  readonly entityType?: string;
  readonly entityId?: string;
  readonly requestId?: string;
  readonly limit?: number;
}

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;

export class LocalStore {
  private readonly driver: SqliteDriver;
  private readonly logger: StorageLogger | undefined;

  constructor(driver: SqliteDriver, logger?: StorageLogger) {
    this.driver = driver;
    this.logger = logger;
  }

  // ---------------------------------------------------------------- 事务边界

  /**
   * 写事务：`BEGIN IMMEDIATE`。
   * 多步写入必须整体放进这里；异常时整体回滚，不留半截状态。
   */
  writeTransaction<T>(body: () => T): T {
    return this.driver.writeTransaction(body);
  }

  /** 只读事务：`BEGIN DEFERRED`。 */
  readTransaction<T>(body: () => T): T {
    return this.driver.readTransaction(body);
  }

  // -------------------------------------------------------------- 非敏感配置

  /** 读一个非敏感配置项；键名命中凭证形态时返回 undefined（不暴露配置面）。 */
  getConfig(key: string): string | undefined {
    if (isSensitiveConfigKey(key)) {
      return undefined;
    }
    const row = this.driver.get<{ value: string }>(`SELECT value FROM app_config WHERE key = ?`, [key]);
    return row ? String(row.value) : undefined;
  }

  /** 列出全部非敏感配置。 */
  listConfig(): Record<string, string> {
    const rows = this.driver.all<{ key: string; value: string }>(
      `SELECT key, value FROM app_config ORDER BY key ASC`,
    );
    const output: Record<string, string> = {};
    for (const row of rows) {
      if (!isSensitiveConfigKey(String(row.key))) {
        output[String(row.key)] = String(row.value);
      }
    }
    return output;
  }

  /**
   * 写一个非敏感配置项。
   *
   * 键名或值命中凭证形态时**在执行任何 SQL 之前**拒绝，值不会进入主库，也不会进入 WAL。
   */
  setConfig(key: string, value: string, now: Date = new Date()): void {
    assertNonSensitiveConfigKey(key);
    assertNoRegisteredSecretValue('app_config.value', value);
    this.driver.run(
      `INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, now.toISOString()],
    );
  }

  deleteConfig(key: string): void {
    assertNonSensitiveConfigKey(key);
    this.driver.run(`DELETE FROM app_config WHERE key = ?`, [key]);
  }

  // ---------------------------------------------------------------- 短缓存

  /** 读短缓存；已过期返回 undefined（过期行由 `purgeExpiredShortCache` 清理）。 */
  getShortCache(key: string, now: Date = new Date()): string | undefined {
    const row = this.driver.get<{ value: string; expires_at: string }>(
      `SELECT value, expires_at FROM short_cache WHERE key = ?`,
      [key],
    );
    if (!row) {
      return undefined;
    }
    if (String(row.expires_at) <= now.toISOString()) {
      return undefined;
    }
    return String(row.value);
  }

  /** 写短缓存；`ttlMs` 到期后视为不存在。 */
  setShortCache(key: string, value: string, ttlMs: number, now: Date = new Date()): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new StorageError('storage_invalid_argument', '短缓存 TTL 必须是正数毫秒', {
        ttl_ms: String(ttlMs),
      });
    }
    assertNoRegisteredSecretValue('short_cache.value', value);
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    this.driver.run(
      `INSERT INTO short_cache (key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      [key, value, expiresAt],
    );
  }

  deleteShortCache(key: string): void {
    this.driver.run(`DELETE FROM short_cache WHERE key = ?`, [key]);
  }

  /** 清理过期短缓存，返回删除行数。 */
  purgeExpiredShortCache(now: Date = new Date()): number {
    const result = this.driver.run(`DELETE FROM short_cache WHERE expires_at <= ?`, [now.toISOString()]);
    return result.changes;
  }

  // -------------------------------------------------------------- 订单意图

  getOrderIntent(
    mode: string,
    accountId: string,
    clientIntentId: string,
  ): OrderIntentRecord | undefined {
    assertTradingMode(mode);
    assertAccountId(accountId);
    const row = this.driver.get<OrderIntentRecord>(
      `SELECT mode, account_id, client_intent_id, state, payload, created_at, updated_at
       FROM order_intents
       WHERE mode = ? AND account_id = ? AND client_intent_id = ?`,
      [mode, accountId, clientIntentId],
    );
    return row ? normalizeIntent(row) : undefined;
  }

  /** 写入（存在则更新）一个订单意图。列集合固定，T2 后续只加列。 */
  upsertOrderIntent(input: OrderIntentInput): OrderIntentRecord {
    assertTradingMode(input.mode);
    assertAccountId(input.account_id);
    assertNonEmpty('client_intent_id', input.client_intent_id);
    assertNonEmpty('state', input.state);
    assertJsonPayload('order_intents.payload', input.payload);
    assertNoRegisteredSecretValue('order_intents.payload', input.payload);
    const createdAt = input.created_at ?? new Date().toISOString();
    const updatedAt = input.updated_at ?? new Date().toISOString();
    this.driver.run(
      `INSERT INTO order_intents
         (mode, account_id, client_intent_id, state, payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (mode, account_id, client_intent_id) DO UPDATE SET
         state = excluded.state,
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
      [
        input.mode,
        input.account_id,
        input.client_intent_id,
        input.state,
        input.payload,
        createdAt,
        updatedAt,
      ],
    );
    const stored = this.getOrderIntent(input.mode, input.account_id, input.client_intent_id);
    if (!stored) {
      throw new StorageError('storage_sql_error', '订单意图写入后读不回来');
    }
    return stored;
  }

  listOrderIntents(mode: string, accountId: string, options: ListOrderIntentsOptions = {}): OrderIntentRecord[] {
    assertTradingMode(mode);
    assertAccountId(accountId);
    const limit = normalizeLimit(options.limit);
    const rows = options.state
      ? this.driver.all<OrderIntentRecord>(
          `SELECT mode, account_id, client_intent_id, state, payload, created_at, updated_at
           FROM order_intents
           WHERE mode = ? AND account_id = ? AND state = ?
           ORDER BY updated_at DESC, client_intent_id ASC
           LIMIT ?`,
          [mode, accountId, options.state, limit],
        )
      : this.driver.all<OrderIntentRecord>(
          `SELECT mode, account_id, client_intent_id, state, payload, created_at, updated_at
           FROM order_intents
           WHERE mode = ? AND account_id = ?
           ORDER BY updated_at DESC, client_intent_id ASC
           LIMIT ?`,
          [mode, accountId, limit],
        );
    return rows.map(normalizeIntent);
  }

  // -------------------------------------------------------------- 审计事件

  /**
   * 追加一条审计事件。
   *
   * 契约 §9.1「五要素必须齐全」：actor / mode / occurred_at / before_state+after_state /
   * request_id 缺任一项都写入失败，不静默丢记录。`before_state` / `after_state` 允许显式为
   * `null`（表示无状态可记），但**不允许**字段缺失。
   *
   * 校验规则来自单一事实源 `src/trade/audit-event-rules.ts`（#39 · G4）：必填要素、
   * 时间可解析、标识安全、JSON 脱敏四项与领域层强入口
   * `TradeRepository.appendAuditEvent` 同规则同结论；错误类型仍归本层
   * （`storage_invalid_argument` / `storage_sensitive_value_rejected`）。
   */
  appendAuditEvent(input: AuditEventInput): AuditEventRecord {
    assertTradingMode(input.mode);
    assertAccountId(input.account_id);
    assertAuditEventRequired(input, (message: string, field: string): never => {
      throw new StorageError('storage_invalid_argument', message, { field });
    });
    // 控制字符拒写（#257 · Q-210-5 · 甲方）：先于凭证形态判定，命中带 `field`。
    assertAuditEventIdentifierChars(
      [
        { field: 'account_id', value: input.account_id },
        { field: 'event_id', value: input.event_id },
        { field: 'occurred_at', value: input.occurred_at },
        { field: 'actor', value: input.actor },
        { field: 'action', value: input.action },
        { field: 'entity_type', value: input.entity_type },
        { field: 'entity_id', value: input.entity_id },
        { field: 'request_id', value: input.request_id },
        { field: 'reason_code', value: input.reason_code ?? null },
      ],
      (message: string, field: string): never => {
        throw new StorageError('storage_invalid_argument', message, { field });
      },
    );
    assertAuditEventIdentifiers(
      [input.account_id, input.event_id, input.occurred_at, input.actor, input.action,
        input.entity_type, input.entity_id, input.request_id, input.reason_code ?? null],
      (value: string) => this.driver.assertSafeAuditIdentifier(value),
    );
    const reasonCode = input.reason_code ?? null;
    const payload = input.payload ?? null;
    // JSON 字段先脱敏再落库：合成敏感标记落库为占位值，凭证原值不进 SQL、不进 WAL。
    const sanitize = (scope: string, value: string | null): string | null =>
      sanitizeAuditEventJson(value, (parsed: object) => this.driver.sanitizeAuditJson(parsed), (): never => {
        throw new StorageError('storage_invalid_argument', `字段 ${scope} 必须是 JSON 对象文本`, { scope });
      });
    const beforeState = sanitize('audit_events.before_state', input.before_state);
    const afterState = sanitize('audit_events.after_state', input.after_state);
    const payloadText = sanitize('audit_events.payload', payload);
    // payload 键白名单（#39 · G6）：`request_id_kind` 只能是
    // `'request'` / `'intent_fallback'`，其它取值拒写（错误类型仍为 `storage_invalid_argument`）。
    assertAuditEventPayloadKeys(payloadText, (message: string, field: string): never => {
      throw new StorageError('storage_invalid_argument', message, { field });
    });
    this.driver.run(
      `INSERT INTO audit_events
         (mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id,
          request_id, before_state, after_state, reason_code, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.mode,
        input.account_id,
        input.event_id,
        input.occurred_at,
        input.actor,
        input.action,
        input.entity_type,
        input.entity_id,
        input.request_id,
        beforeState,
        afterState,
        reasonCode,
        payloadText,
      ],
    );
    return {
      mode: input.mode as TradingMode,
      account_id: input.account_id,
      event_id: input.event_id,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: input.action,
      entity_type: input.entity_type,
      entity_id: input.entity_id,
      request_id: input.request_id,
      before_state: beforeState,
      after_state: afterState,
      reason_code: reasonCode,
      payload: payloadText,
    };
  }

  listAuditEvents(mode: string, accountId: string, options: ListAuditEventsOptions = {}): AuditEventRecord[] {
    assertTradingMode(mode);
    assertAccountId(accountId);
    const limit = normalizeLimit(options.limit);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: (string | number)[] = [mode, accountId];
    if (options.entityType) {
      clauses.push('entity_type = ?');
      params.push(options.entityType);
    }
    if (options.entityId) {
      clauses.push('entity_id = ?');
      params.push(options.entityId);
    }
    if (options.requestId) {
      clauses.push('request_id = ?');
      params.push(options.requestId);
    }
    params.push(limit);
    const rows = this.driver.all<AuditEventRecord>(
      `SELECT mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id,
              request_id, before_state, after_state, reason_code, payload
       FROM audit_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY julianday(occurred_at) ASC, rowid ASC
       LIMIT ?`,
      params,
    );
    return rows.map(normalizeAuditEvent);
  }

  /** 存储层自己的日志出口：消息先过脱敏，再交给调用方。 */
  log(level: 'info' | 'warn' | 'error', message: string, fields?: Readonly<Record<string, unknown>>): void {
    if (!this.logger) {
      return;
    }
    this.logger.log(level, redact(message), fields ? redactFields(fields) : undefined);
  }
}

function assertNonEmpty(field: string, value: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new StorageError('storage_invalid_argument', `字段 ${field} 不能为空`, { field });
  }
}

function assertJsonPayload(scope: string, value: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new StorageError('storage_invalid_argument', `字段 ${scope} 必须是 JSON 对象文本`, { scope });
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new StorageError('storage_invalid_argument', `字段 ${scope} 必须是 JSON 对象文本`, { scope });
  }
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new StorageError('storage_invalid_argument', 'limit 必须是正整数', { limit: String(limit) });
  }
  return Math.min(limit, MAX_LIST_LIMIT);
}

function normalizeIntent(row: OrderIntentRecord): OrderIntentRecord {
  return {
    mode: row.mode,
    account_id: row.account_id,
    client_intent_id: row.client_intent_id,
    state: row.state,
    payload: row.payload,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeAuditEvent(row: AuditEventRecord): AuditEventRecord {
  return {
    mode: row.mode,
    account_id: row.account_id,
    event_id: row.event_id,
    occurred_at: row.occurred_at,
    actor: row.actor,
    action: row.action,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    request_id: row.request_id,
    before_state: row.before_state ?? null,
    after_state: row.after_state ?? null,
    reason_code: row.reason_code ?? null,
    payload: row.payload ?? null,
  };
}

