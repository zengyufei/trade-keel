/**
 * T2 业务表的仓储层（契约 §8「SQLite schema 与迁移」）。
 *
 * 三条硬纪律：
 *
 * 1. **命名空间绑定**：一个仓储实例只服务一个 `(mode, account_id)`。
 *    每个方法的第一个参数都是作用域；与绑定作用域不一致 → 抛 `trade_scope_violation`。
 *    写入时还会校验行自身的 `mode` / `account_id`，防止把别的命名空间的数据写进来。
 * 2. **只追加的表没有改写入口**：`fills` / `ledger_entries` 只有 append，没有 update / delete。
 * 3. **纯 SQL 端口**：本模块**不 import 任何 Node API**，数据库句柄由调用方注入
 *    （端口见 `TradeSqlPort`），因此可以被任意测试替身驱动。
 */

import {
  assertAuditEventIdentifierChars,
  assertAuditEventIdentifiers,
  assertAuditEventPayloadKeys,
  assertAuditEventRequired,
  sanitizeAuditEventJson,
} from './audit-event-rules';
import { TradeError } from './errors';
import { FIXED_COMBINATIONS } from './instrument-authorization';
import { assertScope, makeScope, scopeEquals, type TradeScope } from './modes';

/** SQLite 端口：只暴露参数化 SQL 能力，仓储层不知道底层是文件还是内存。 */
export type TradeSqlValue = null | number | bigint | string;

export interface TradeSqlPort {
  run(sql: string, params?: readonly TradeSqlValue[]): { changes: number };
  get<T = unknown>(sql: string, params?: readonly TradeSqlValue[]): T | undefined;
  all<T = unknown>(sql: string, params?: readonly TradeSqlValue[]): T[];
  sanitizeAuditJson(value: object): string;
  assertSafeAuditIdentifier(value: string): void;
}

export interface AuditEventRow extends TradeScope {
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

export interface AuditEventFilter {
  readonly request_id?: string;
  readonly intent_id?: string;
  readonly entity_type?: string;
  readonly entity_id?: string;
  readonly limit?: number;
}

/** 支持事务的端口（真实驱动满足；测试替身可以只实现读）。 */
export interface TradeTransactionalPort extends TradeSqlPort {
  writeTransaction<T>(body: () => T): T;
}

export interface TradingAccountRow {
  readonly mode: string;
  readonly account_id: string;
  readonly display_name: string;
  readonly venue: string;
  readonly connection_state: string;
  readonly base_currency: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface OrderRow {
  readonly mode: string;
  readonly account_id: string;
  readonly client_order_id: string;
  readonly intent_id: string;
  readonly exchange_order_id: string | null;
  readonly instId: string;
  readonly side: string;
  readonly order_type: string;
  readonly state: string;
  readonly price: string | null;
  readonly quantity: string;
  readonly filled_quantity: string;
  readonly average_price: string | null;
  readonly fee_total: string;
  readonly currency: string;
  readonly reason_code: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface FillRow {
  readonly mode: string;
  readonly account_id: string;
  readonly fill_id: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: string;
  readonly quantity: string;
  readonly price: string;
  readonly notional: string;
  readonly fee_rate: string;
  readonly fee_amount: string;
  readonly fee_currency: string;
  readonly liquidity: string;
  readonly filled_at: string;
}

export interface PositionRow {
  readonly mode: string;
  readonly account_id: string;
  readonly position_id: string;
  readonly instId: string;
  readonly base_ccy: string;
  readonly quote_ccy: string;
  readonly ownership: string;
  readonly direction: string;
  readonly state: string;
  readonly quantity: string;
  readonly average_entry_price: string;
  readonly realized_pnl: string;
  readonly margin: string;
  readonly leverage: string;
  readonly opened_at: string;
  readonly updated_at: string;
}

export interface ProtectionRow {
  readonly mode: string;
  readonly account_id: string;
  readonly protection_id: string;
  readonly position_id: string;
  readonly kind: string;
  readonly state: string;
  readonly quantity: string;
  readonly trigger_price: string;
  readonly confirmation_source: string;
  readonly exchange_order_id: string | null;
  readonly reason_code: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ExitPlanRow {
  readonly mode: string;
  readonly account_id: string;
  readonly exit_plan_id: string;
  readonly position_id: string;
  readonly state: string;
  readonly target_price: string;
  readonly planned_fraction: string;
  readonly time_limit_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface LedgerEntryRow {
  readonly mode: string;
  readonly account_id: string;
  readonly entry_id: string;
  readonly entry_type: string;
  readonly amount: string;
  readonly currency: string;
  readonly instId: string | null;
  readonly reference_id: string | null;
  readonly occurred_at: string;
  readonly created_at: string;
}

export interface RiskStateRow {
  readonly mode: string;
  readonly account_id: string;
  readonly base_equity: string;
  readonly ratio: string;
  readonly total_equity: string;
  readonly realized_pnl: string;
  readonly net_deposit: string;
  readonly day_reserved: string;
  readonly swing_reserved: string;
  readonly day_anchor: string;
  readonly week_anchor: string;
  readonly high_water: string;
  readonly halt_flags: string;
  readonly updated_at: string;
}

export interface InstrumentAuthorizationRow {
  readonly mode: string;
  readonly account_id: string;
  readonly base_ccy: string;
  readonly product: 'spot' | 'perp';
  readonly created_at: string;
}

export interface ListFilter {
  readonly state?: string;
  readonly instId?: string;
  readonly entry_type?: string;
  readonly limit?: number;
}

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new TradeError('trade_invalid_argument', 'limit 必须是正整数', { limit: String(limit) });
  }
  return Math.min(limit, MAX_LIST_LIMIT);
}

export class TradeRepository {
  private readonly db: TradeSqlPort;
  private readonly boundScope: TradeScope;

  constructor(db: TradeSqlPort, scope: TradeScope) {
    this.db = db;
    this.boundScope = makeScope(scope.mode, scope.account_id);
  }

  /** 本仓储绑定的命名空间。 */
  get scope(): TradeScope {
    return this.boundScope;
  }

  /** 命名空间断言：跨模式 / 跨账户访问一律拒绝。 */
  assertScope(scope: TradeScope): void {
    assertScope(scope, this.boundScope);
  }

  /** 有事务能力时包一层写事务，否则按调用方上下文执行。 */
  writeTransaction<T>(body: () => T): T {
    const port = this.db as Partial<TradeTransactionalPort>;
    if (typeof port.writeTransaction === 'function') {
      return port.writeTransaction(body);
    }
    return body();
  }

  /**
   * 当前是否已在写事务内（只读）。
   *
   * 端口具备事务能力时读驱动的 `inTransaction`（`SqliteDriver` 已暴露）；
   * 测试替身缺省视为 `false`。用途：调用方据此决定是**复用当前事务**
   * 还是**新开事务**，避免触发驱动的嵌套事务守卫（`storage_nested_transaction`）。
   */
  inTransaction(): boolean {
    const port = this.db as Partial<TradeTransactionalPort> & { readonly inTransaction?: boolean };
    return port.inTransaction === true;
  }

  /**
   * 该作用域内审计事件的**最大 `rowid`**（只读；无行时返回 0）。
   *
   * 用途：审计事件序号（`seq`）必须取「该作用域内 `max(rowid)+1`」
   * （契约 §3.4）。**不能用「作用域内条数 + 1」替代**：
   *
   * - `rowid` 是**全表**单调递增的，跨作用域之间存在间隙，因此
   *   「条数 + 1」与「`max(rowid)` + 1」在多作用域下并不相等；
   * - 条数读取受列表分页上限约束（`DEFAULT_LIST_LIMIT` / `MAX_LIST_LIMIT`），
   *   一旦触顶即被截断，序号会停滞 → 同一实体的第二次变更生成相同 `event_id`
   *   → 主键冲突 → 业务写入整体失败。
   *
   * 本方法按作用域过滤并直接取 `MAX(rowid)`，**不受任何分页上限影响**，
   * 且只读、不改 `appendAuditEvent` 语义与既有 SQL。
   */
  maxAuditEventRowId(scope: TradeScope): number {
    this.assertScope(scope);
    const row = this.db.get<{ readonly rowid: number | null }>(
      `SELECT MAX(rowid) AS rowid FROM audit_events WHERE mode = ? AND account_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
    if (row === undefined || row.rowid === null) {
      return 0;
    }
    return Number(row.rowid);
  }

  appendAuditEvent(scope: TradeScope, input: Omit<AuditEventRow, keyof TradeScope>,
    options: { readonly idempotent?: boolean } = {}): void {
    this.assertScope(scope);
    // 校验规则来自单一事实源 `audit-event-rules.ts`（#39 · G4）：
    // 存储层弱入口与本强入口对同一输入必须给出同一结论。
    assertAuditEventRequired(input, (message: string, field: string): never => {
      throw new TradeError('trade_invalid_argument', message, { field });
    });
    // 控制字符拒写（#257 · Q-210-5 · 甲方）：先于凭证形态判定，命中带 `field`。
    assertAuditEventIdentifierChars(
      [
        { field: 'account_id', value: this.boundScope.account_id },
        { field: 'event_id', value: input.event_id },
        { field: 'occurred_at', value: input.occurred_at },
        { field: 'actor', value: input.actor },
        { field: 'action', value: input.action },
        { field: 'entity_type', value: input.entity_type },
        { field: 'entity_id', value: input.entity_id },
        { field: 'request_id', value: input.request_id },
        { field: 'reason_code', value: input.reason_code },
      ],
      (message: string, field: string): never => {
        throw new TradeError('trade_invalid_argument', message, { field });
      },
    );
    assertAuditEventIdentifiers(
      [this.boundScope.account_id, input.event_id, input.occurred_at, input.actor, input.action,
        input.entity_type, input.entity_id, input.request_id, input.reason_code],
      (value: string) => this.db.assertSafeAuditIdentifier(value),
    );
    const sanitize = (value: string | null): string | null =>
      sanitizeAuditEventJson(value, (parsed: object) => this.db.sanitizeAuditJson(parsed), (): never => {
        throw new TradeError('trade_invalid_argument', '审计状态必须是 JSON 对象或显式 null', {});
      });
    const beforeState = sanitize(input.before_state);
    const afterState = sanitize(input.after_state);
    const payload = sanitize(input.payload);
    // payload 键白名单（#39 · G6）：`request_id_kind` 只能是
    // `'request'` / `'intent_fallback'`，其它取值拒写（错误类型仍为 `trade_invalid_argument`）。
    assertAuditEventPayloadKeys(payload, (message: string, field: string): never => {
      throw new TradeError('trade_invalid_argument', message, { field });
    });
    // `reason_code` 缺省（省略）时归一为 `null`（#39 · O1）：与存储层弱入口同结论，
    // 显式 `null` 与有值形态行为不变。
    const reasonCode = input.reason_code ?? null;
    this.db.run(
      `INSERT INTO audit_events (mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id, request_id, before_state, after_state, reason_code, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${options.idempotent ? ' ON CONFLICT (mode, account_id, event_id) DO NOTHING' : ''}`,
      [this.boundScope.mode, this.boundScope.account_id, input.event_id, input.occurred_at, input.actor, input.action, input.entity_type, input.entity_id, input.request_id, beforeState, afterState, reasonCode, payload],
    );
  }

  findAuditEventByRequest(scope: TradeScope, requestId: string, action: string, entityType: string): AuditEventRow | undefined {
    this.assertScope(scope);
    return this.db.get<AuditEventRow>(
      `SELECT mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id, request_id, before_state, after_state, reason_code, payload
       FROM audit_events WHERE mode = ? AND account_id = ? AND request_id = ? AND action = ? AND entity_type = ? LIMIT 1`,
      [this.boundScope.mode, this.boundScope.account_id, requestId, action, entityType],
    );
  }

  listAuditEvents(scope: TradeScope, filter: AuditEventFilter = {}): AuditEventRow[] {
    this.assertScope(scope);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    if (filter.request_id !== undefined) {
      clauses.push('request_id = ?');
      params.push(filter.request_id);
    }
    if (filter.intent_id !== undefined) {
      clauses.push("entity_type = 'order_intent'", 'entity_id = ?');
      params.push(filter.intent_id);
    }
    if (filter.entity_type !== undefined) {
      clauses.push('entity_type = ?');
      params.push(filter.entity_type);
    }
    if (filter.entity_id !== undefined) {
      clauses.push('entity_id = ?');
      params.push(filter.entity_id);
    }
    params.push(normalizeLimit(filter.limit));
    return this.db.all<AuditEventRow>(
      `SELECT mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id, request_id, before_state, after_state, reason_code, payload
       FROM audit_events WHERE ${clauses.join(' AND ')} ORDER BY julianday(occurred_at) ASC, rowid ASC LIMIT ?`,
      params,
    );
  }

  private assertRowScope(row: { mode: string; account_id: string }): void {
    const candidate = { mode: row.mode as TradeScope['mode'], account_id: row.account_id };
    if (!scopeEquals(candidate, this.boundScope)) {
      throw new TradeError('trade_scope_violation', '写入行的命名空间与仓储绑定不一致', {
        mode: this.boundScope.mode,
      });
    }
  }

  // ------------------------------------------------------------- 交易账户

  upsertTradingAccount(
    scope: TradeScope,
    row: Omit<TradingAccountRow, 'mode' | 'account_id'>,
  ): void {
    this.assertScope(scope);
    this.writeTransaction(() => this.upsertTradingAccountInTransaction(scope, row));
  }

  /** Caller must already own the transaction; creates fixed grants atomically with a new account. */
  upsertTradingAccountInTransaction(scope: TradeScope, row: Omit<TradingAccountRow, 'mode' | 'account_id'>): void {
    this.assertScope(scope);
    const isNew = this.getTradingAccount(scope) === undefined;
    this.db.run(
      `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mode, account_id) DO UPDATE SET display_name = excluded.display_name, venue = excluded.venue, connection_state = excluded.connection_state, base_currency = excluded.base_currency, updated_at = excluded.updated_at`,
      [
        this.boundScope.mode,
        this.boundScope.account_id,
        row.display_name,
        row.venue,
        row.connection_state,
        row.base_currency,
        row.created_at,
        row.updated_at,
      ],
    );
    if (isNew) {
      for (const { base_ccy, product } of FIXED_COMBINATIONS) {
        this.db.run(
          `INSERT INTO instrument_authorizations (mode, account_id, base_ccy, product, created_at) VALUES (?, ?, ?, ?, ?)`,
          [this.boundScope.mode, this.boundScope.account_id, base_ccy, product, row.created_at],
        );
      }
    }
  }

  ensureDefaultSandboxAccountInTransaction(scope: TradeScope, occurredAt: string): void {
    this.assertScope(scope);
    if (scope.mode !== 'sandbox' || this.getTradingAccount(scope) !== undefined) return;
    this.upsertTradingAccountInTransaction(scope, {
      display_name: '本地沙盘账户', venue: 'sandbox_sim', connection_state: 'connected', base_currency: 'USDT',
      created_at: occurredAt, updated_at: occurredAt,
    });
  }

  listInstrumentAuthorizations(scope: TradeScope): InstrumentAuthorizationRow[] {
    this.assertScope(scope);
    return this.db.all<InstrumentAuthorizationRow>(
      `SELECT mode, account_id, base_ccy, product, created_at FROM instrument_authorizations WHERE mode = ? AND account_id = ? ORDER BY base_ccy, product`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  hasInstrumentAuthorization(scope: TradeScope, baseCcy: string, product: 'spot' | 'perp'): boolean {
    this.assertScope(scope);
    return this.db.get<{ readonly authorized: number }>(
      `SELECT 1 AS authorized FROM instrument_authorizations WHERE mode = ? AND account_id = ? AND base_ccy = ? AND product = ?`,
      [this.boundScope.mode, this.boundScope.account_id, baseCcy, product],
    ) !== undefined;
  }

  setInstrumentAuthorization(scope: TradeScope, baseCcy: string, product: 'spot' | 'perp', authorized: boolean, createdAt: string): void {
    this.assertScope(scope);
    if (authorized) {
      this.db.run(
        `INSERT INTO instrument_authorizations (mode, account_id, base_ccy, product, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [this.boundScope.mode, this.boundScope.account_id, baseCcy, product, createdAt],
      );
    } else {
      this.db.run(
        `DELETE FROM instrument_authorizations WHERE mode = ? AND account_id = ? AND base_ccy = ? AND product = ?`,
        [this.boundScope.mode, this.boundScope.account_id, baseCcy, product],
      );
    }
  }

  getTradingAccount(scope: TradeScope): TradingAccountRow | undefined {
    this.assertScope(scope);
    return this.db.get<TradingAccountRow>(
      `SELECT mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at FROM trading_accounts WHERE mode = ? AND account_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  listTradingAccounts(scope: TradeScope): TradingAccountRow[] {
    this.assertScope(scope);
    return this.db.all<TradingAccountRow>(
      `SELECT mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at FROM trading_accounts WHERE mode = ? AND account_id = ? ORDER BY account_id ASC`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  // ------------------------------------------------------------------ 订单

  /** 写入订单；同一作用域内 `client_order_id` 重复即拒绝。 */
  insertOrder(scope: TradeScope, row: OrderRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    if (this.getOrder(scope, row.client_order_id)) {
      throw new TradeError('trade_duplicate_id', '订单标识在本作用域内重复', {
        client_order_id_length: row.client_order_id.length,
      });
    }
    this.db.run(
      `INSERT INTO orders (mode, account_id, client_order_id, intent_id, exchange_order_id, instId, side, order_type, state, price, quantity, filled_quantity, average_price, fee_total, currency, reason_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.mode,
        row.account_id,
        row.client_order_id,
        row.intent_id,
        row.exchange_order_id,
        row.instId,
        row.side,
        row.order_type,
        row.state,
        row.price,
        row.quantity,
        row.filled_quantity,
        row.average_price,
        row.fee_total,
        row.currency,
        row.reason_code,
        row.created_at,
        row.updated_at,
      ],
    );
  }

  /** 更新订单状态（成交推进用）。 */
  updateOrder(scope: TradeScope, row: OrderRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    this.db.run(
      `UPDATE orders SET state = ?, exchange_order_id = ?, price = ?, filled_quantity = ?, average_price = ?, fee_total = ?, reason_code = ?, updated_at = ? WHERE mode = ? AND account_id = ? AND client_order_id = ?`,
      [
        row.state,
        row.exchange_order_id,
        row.price,
        row.filled_quantity,
        row.average_price,
        row.fee_total,
        row.reason_code,
        row.updated_at,
        row.mode,
        row.account_id,
        row.client_order_id,
      ],
    );
  }

  getOrder(scope: TradeScope, clientOrderId: string): OrderRow | undefined {
    this.assertScope(scope);
    return this.db.get<OrderRow>(
      `SELECT mode, account_id, client_order_id, intent_id, exchange_order_id, instId, side, order_type, state, price, quantity, filled_quantity, average_price, fee_total, currency, reason_code, created_at, updated_at FROM orders WHERE mode = ? AND account_id = ? AND client_order_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, clientOrderId],
    );
  }

  listOrders(scope: TradeScope, filter: ListFilter = {}): OrderRow[] {
    this.assertScope(scope);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    if (filter.state !== undefined) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    if (filter.instId !== undefined) {
      clauses.push('instId = ?');
      params.push(filter.instId);
    }
    params.push(normalizeLimit(filter.limit));
    return this.db.all<OrderRow>(
      `SELECT mode, account_id, client_order_id, intent_id, exchange_order_id, instId, side, order_type, state, price, quantity, filled_quantity, average_price, fee_total, currency, reason_code, created_at, updated_at FROM orders WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, client_order_id ASC LIMIT ?`,
      params,
    );
  }

  // -------------------------------------------------- 对账用全量读取（无上限）

  /**
   * 对账用的**全量**读取：不设条数上限。
   *
   * `listOrders` / `listFills` / `listPositions` 是给界面读的分页入口（上限
   * `MAX_LIST_LIMIT`）。一致性对账必须看到**全部**行：超限而未读到的行会逃过
   * 「本地是否被虚拟盘确认」这类检查，把不一致当成一致。
   *
   * 这些方法只读，不改写任何既有语义，也不放宽分页入口的上限。
   */
  listAllOrders(scope: TradeScope): OrderRow[] {
    this.assertScope(scope);
    return this.db.all<OrderRow>(
      `SELECT mode, account_id, client_order_id, intent_id, exchange_order_id, instId, side, order_type, state, price, quantity, filled_quantity, average_price, fee_total, currency, reason_code, created_at, updated_at FROM orders WHERE mode = ? AND account_id = ? ORDER BY created_at ASC, client_order_id ASC`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  listAllFills(scope: TradeScope): FillRow[] {
    this.assertScope(scope);
    return this.db.all<FillRow>(
      `SELECT mode, account_id, fill_id, client_order_id, instId, side, quantity, price, notional, fee_rate, fee_amount, fee_currency, liquidity, filled_at FROM fills WHERE mode = ? AND account_id = ? ORDER BY filled_at ASC, fill_id ASC`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  listAllPositions(scope: TradeScope): PositionRow[] {
    this.assertScope(scope);
    return this.db.all<PositionRow>(
      `SELECT mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at FROM positions WHERE mode = ? AND account_id = ? ORDER BY position_id ASC`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  listAllProtections(scope: TradeScope): ProtectionRow[] {
    this.assertScope(scope);
    return this.db.all<ProtectionRow>(
      `SELECT mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at FROM protections WHERE mode = ? AND account_id = ? ORDER BY protection_id ASC`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  listAllLedgerEntries(scope: TradeScope): LedgerEntryRow[] {
    this.assertScope(scope);
    return this.db.all<LedgerEntryRow>(
      `SELECT mode, account_id, entry_id, entry_type, amount, currency, instId, reference_id, occurred_at, created_at FROM ledger_entries WHERE mode = ? AND account_id = ? ORDER BY occurred_at ASC, entry_id ASC`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  // ------------------------------------------------------------------ 成交

  /** 追加成交（只追加，不可变）。 */
  appendFill(scope: TradeScope, row: FillRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    if (this.getFill(scope, row.fill_id)) {
      throw new TradeError('trade_duplicate_id', '成交标识在本作用域内重复', {
        fill_id_length: row.fill_id.length,
      });
    }
    this.db.run(
      `INSERT INTO fills (mode, account_id, fill_id, client_order_id, instId, side, quantity, price, notional, fee_rate, fee_amount, fee_currency, liquidity, filled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.mode,
        row.account_id,
        row.fill_id,
        row.client_order_id,
        row.instId,
        row.side,
        row.quantity,
        row.price,
        row.notional,
        row.fee_rate,
        row.fee_amount,
        row.fee_currency,
        row.liquidity,
        row.filled_at,
      ],
    );
  }

  getFill(scope: TradeScope, fillId: string): FillRow | undefined {
    this.assertScope(scope);
    return this.db.get<FillRow>(
      `SELECT mode, account_id, fill_id, client_order_id, instId, side, quantity, price, notional, fee_rate, fee_amount, fee_currency, liquidity, filled_at FROM fills WHERE mode = ? AND account_id = ? AND fill_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, fillId],
    );
  }

  listFills(scope: TradeScope, filter: ListFilter = {}): FillRow[] {
    this.assertScope(scope);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    if (filter.instId !== undefined) {
      clauses.push('instId = ?');
      params.push(filter.instId);
    }
    params.push(normalizeLimit(filter.limit));
    return this.db.all<FillRow>(
      `SELECT mode, account_id, fill_id, client_order_id, instId, side, quantity, price, notional, fee_rate, fee_amount, fee_currency, liquidity, filled_at FROM fills WHERE ${clauses.join(' AND ')} ORDER BY filled_at ASC, fill_id ASC LIMIT ?`,
      params,
    );
  }

  // ------------------------------------------------------------------ 持仓

  upsertPosition(scope: TradeScope, row: PositionRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    this.db.run(
      `INSERT INTO positions (mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mode, account_id, position_id) DO UPDATE SET instId = excluded.instId, base_ccy = excluded.base_ccy, quote_ccy = excluded.quote_ccy, ownership = excluded.ownership, direction = excluded.direction, state = excluded.state, quantity = excluded.quantity, average_entry_price = excluded.average_entry_price, realized_pnl = excluded.realized_pnl, margin = excluded.margin, leverage = excluded.leverage, updated_at = excluded.updated_at`,
      [
        row.mode,
        row.account_id,
        row.position_id,
        row.instId,
        row.base_ccy,
        row.quote_ccy,
        row.ownership,
        row.direction,
        row.state,
        row.quantity,
        row.average_entry_price,
        row.realized_pnl,
        row.margin,
        row.leverage,
        row.opened_at,
        row.updated_at,
      ],
    );
  }

  getPosition(scope: TradeScope, positionId: string): PositionRow | undefined {
    this.assertScope(scope);
    return this.db.get<PositionRow>(
      `SELECT mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at FROM positions WHERE mode = ? AND account_id = ? AND position_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, positionId],
    );
  }

  findPositionByInstrument(
    scope: TradeScope,
    instId: string,
    ownership: string,
  ): PositionRow | undefined {
    this.assertScope(scope);
    return this.db.get<PositionRow>(
      `SELECT mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at FROM positions WHERE mode = ? AND account_id = ? AND instId = ? AND ownership = ?`,
      [this.boundScope.mode, this.boundScope.account_id, instId, ownership],
    );
  }

  listPositions(scope: TradeScope, filter: ListFilter = {}): PositionRow[] {
    this.assertScope(scope);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    if (filter.state !== undefined) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    if (filter.instId !== undefined) {
      clauses.push('instId = ?');
      params.push(filter.instId);
    }
    params.push(normalizeLimit(filter.limit));
    return this.db.all<PositionRow>(
      `SELECT mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at FROM positions WHERE ${clauses.join(' AND ')} ORDER BY position_id ASC LIMIT ?`,
      params,
    );
  }

  // ------------------------------------------------------------------ 保护

  upsertProtection(scope: TradeScope, row: ProtectionRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    this.db.run(
      `INSERT INTO protections (mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mode, account_id, protection_id) DO UPDATE SET position_id = excluded.position_id, kind = excluded.kind, state = excluded.state, quantity = excluded.quantity, trigger_price = excluded.trigger_price, confirmation_source = excluded.confirmation_source, exchange_order_id = excluded.exchange_order_id, reason_code = excluded.reason_code, updated_at = excluded.updated_at`,
      [
        row.mode,
        row.account_id,
        row.protection_id,
        row.position_id,
        row.kind,
        row.state,
        row.quantity,
        row.trigger_price,
        row.confirmation_source,
        row.exchange_order_id,
        row.reason_code,
        row.created_at,
        row.updated_at,
      ],
    );
  }

  getProtection(scope: TradeScope, protectionId: string): ProtectionRow | undefined {
    this.assertScope(scope);
    return this.db.get<ProtectionRow>(
      `SELECT mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at FROM protections WHERE mode = ? AND account_id = ? AND protection_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, protectionId],
    );
  }

  listProtections(scope: TradeScope, filter: ListFilter = {}): ProtectionRow[] {
    this.assertScope(scope);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    if (filter.state !== undefined) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    if (filter.instId !== undefined) {
      clauses.push('instId = ?');
      params.push(filter.instId);
    }
    params.push(normalizeLimit(filter.limit));
    return this.db.all<ProtectionRow>(
      `SELECT mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at FROM protections WHERE ${clauses.join(' AND ')} ORDER BY protection_id ASC LIMIT ?`,
      params,
    );
  }

  // -------------------------------------------------------------- 退出计划

  upsertExitPlan(scope: TradeScope, row: ExitPlanRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    this.db.run(
      `INSERT INTO exit_plans (mode, account_id, exit_plan_id, position_id, state, target_price, planned_fraction, time_limit_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mode, account_id, exit_plan_id) DO UPDATE SET position_id = excluded.position_id, state = excluded.state, target_price = excluded.target_price, planned_fraction = excluded.planned_fraction, time_limit_at = excluded.time_limit_at, updated_at = excluded.updated_at`,
      [
        row.mode,
        row.account_id,
        row.exit_plan_id,
        row.position_id,
        row.state,
        row.target_price,
        row.planned_fraction,
        row.time_limit_at,
        row.created_at,
        row.updated_at,
      ],
    );
  }

  getExitPlan(scope: TradeScope, exitPlanId: string): ExitPlanRow | undefined {
    this.assertScope(scope);
    return this.db.get<ExitPlanRow>(
      `SELECT mode, account_id, exit_plan_id, position_id, state, target_price, planned_fraction, time_limit_at, created_at, updated_at FROM exit_plans WHERE mode = ? AND account_id = ? AND exit_plan_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, exitPlanId],
    );
  }

  listExitPlans(scope: TradeScope, filter: ListFilter = {}): ExitPlanRow[] {
    this.assertScope(scope);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    if (filter.state !== undefined) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    params.push(normalizeLimit(filter.limit));
    return this.db.all<ExitPlanRow>(
      `SELECT mode, account_id, exit_plan_id, position_id, state, target_price, planned_fraction, time_limit_at, created_at, updated_at FROM exit_plans WHERE ${clauses.join(' AND ')} ORDER BY exit_plan_id ASC LIMIT ?`,
      params,
    );
  }

  // ------------------------------------------------------------------ 账本

  /** 追加账本条目（只追加）。 */
  appendLedgerEntry(scope: TradeScope, row: LedgerEntryRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    if (this.getLedgerEntry(scope, row.entry_id)) {
      throw new TradeError('trade_duplicate_id', '账本条目标识在本作用域内重复', {
        entry_id_length: row.entry_id.length,
      });
    }
    this.db.run(
      `INSERT INTO ledger_entries (mode, account_id, entry_id, entry_type, amount, currency, instId, reference_id, occurred_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.mode,
        row.account_id,
        row.entry_id,
        row.entry_type,
        row.amount,
        row.currency,
        row.instId,
        row.reference_id,
        row.occurred_at,
        row.created_at,
      ],
    );
  }

  getLedgerEntry(scope: TradeScope, entryId: string): LedgerEntryRow | undefined {
    this.assertScope(scope);
    return this.db.get<LedgerEntryRow>(
      `SELECT mode, account_id, entry_id, entry_type, amount, currency, instId, reference_id, occurred_at, created_at FROM ledger_entries WHERE mode = ? AND account_id = ? AND entry_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id, entryId],
    );
  }

  listLedgerEntries(scope: TradeScope, filter: ListFilter = {}): LedgerEntryRow[] {
    this.assertScope(scope);
    const clauses = ['mode = ?', 'account_id = ?'];
    const params: TradeSqlValue[] = [this.boundScope.mode, this.boundScope.account_id];
    if (filter.entry_type !== undefined) {
      clauses.push('entry_type = ?');
      params.push(filter.entry_type);
    }
    if (filter.instId !== undefined) {
      clauses.push('instId = ?');
      params.push(filter.instId);
    }
    params.push(normalizeLimit(filter.limit));
    return this.db.all<LedgerEntryRow>(
      `SELECT mode, account_id, entry_id, entry_type, amount, currency, instId, reference_id, occurred_at, created_at FROM ledger_entries WHERE ${clauses.join(' AND ')} ORDER BY occurred_at ASC, entry_id ASC LIMIT ?`,
      params,
    );
  }

  // -------------------------------------------------------------- 风险状态

  upsertRiskState(scope: TradeScope, row: RiskStateRow): void {
    this.assertScope(scope);
    this.assertRowScope(row);
    this.db.run(
      `INSERT INTO risk_state (mode, account_id, base_equity, ratio, total_equity, realized_pnl, net_deposit, day_reserved, swing_reserved, day_anchor, week_anchor, high_water, halt_flags, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mode, account_id) DO UPDATE SET base_equity = excluded.base_equity, ratio = excluded.ratio, total_equity = excluded.total_equity, realized_pnl = excluded.realized_pnl, net_deposit = excluded.net_deposit, day_reserved = excluded.day_reserved, swing_reserved = excluded.swing_reserved, day_anchor = excluded.day_anchor, week_anchor = excluded.week_anchor, high_water = excluded.high_water, halt_flags = excluded.halt_flags, updated_at = excluded.updated_at`,
      [
        row.mode,
        row.account_id,
        row.base_equity,
        row.ratio,
        row.total_equity,
        row.realized_pnl,
        row.net_deposit,
        row.day_reserved,
        row.swing_reserved,
        row.day_anchor,
        row.week_anchor,
        row.high_water,
        row.halt_flags,
        row.updated_at,
      ],
    );
  }

  getRiskState(scope: TradeScope): RiskStateRow | undefined {
    this.assertScope(scope);
    return this.db.get<RiskStateRow>(
      `SELECT mode, account_id, base_equity, ratio, total_equity, realized_pnl, net_deposit, day_reserved, swing_reserved, day_anchor, week_anchor, high_water, halt_flags, updated_at FROM risk_state WHERE mode = ? AND account_id = ?`,
      [this.boundScope.mode, this.boundScope.account_id],
    );
  }

  /**
   * 复用 #20 建好的 `order_intents` 最小列集合写一行意图。
   *
   * 只写行、**不改列**（契约 §8「与 #20 的边界」）：
   * `orders.intent_id` 是指向 `order_intents (mode, account_id, client_intent_id)` 的外键，
   * 因此下单前必须先有一行意图。
   */
  ensureOrderIntent(scope: TradeScope, clientIntentId: string, payload: string, now: string): void {
    this.assertScope(scope);
    this.db.run(
      `INSERT INTO order_intents (mode, account_id, client_intent_id, state, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mode, account_id, client_intent_id) DO NOTHING`,
      [
        this.boundScope.mode,
        this.boundScope.account_id,
        clientIntentId,
        'awaiting_submit',
        payload,
        now,
        now,
      ],
    );
  }
}
