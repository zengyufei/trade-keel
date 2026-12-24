/**
 * 沙盘执行器：本地模拟撮合 → 落库（订单 / 成交 / 持仓 / 账本）。
 *
 * 执行边界（契约 §3、#27 验收条件）：
 * - **只允许 `sandbox` 模式执行**；`demo` / `live` 在本阶段只能用禁用连接状态与
 *   合成数据验证隔离，不允许真的执行（抛 `trade_mode_not_executable`）。
 * - **不产生任何交易所写请求**：执行路径里没有 transport 调用点，
 *   构造时注入的通道只是为了让「调用次数为 0」这条断言可测。
 * - **命名空间绑定**：写入行的 `(mode, account_id)` 必须与仓储绑定的一致，
 *   否则抛 `trade_scope_violation`。
 * - **未实现盈亏不入已实现账**：只有平仓产生的已实现盈才写 `ledger_entries`。
 */

import { Decimal } from './decimal';
import { haltRejection } from './account-risk';
import { TradeError } from './errors';
import { buildFeeEntry, buildRealizedPnlEntry } from './ledger';
import type { TradeScope } from './modes';
import { applyFillToPosition, type PositionSnapshot } from './position-book';
import { floorToGrid } from './rounding';
import type { FillRow, LedgerEntryRow, OrderRow, PositionRow, TradeRepository } from './repository';
import {
  matchSandboxOrder,
  type SandboxFill,
  type SandboxInstrument,
  type SandboxMatchRequest,
  type SandboxMatchResult,
} from './sandbox-match';
import { DisabledExchangeTransport, type ExchangeTransport } from './transport';

export interface SandboxExecutionInput {
  readonly scope: TradeScope;
  /** 订单意图标识（`intent_<mode>_<account_id>_<ulid>`，契约 §3）。 */
  readonly intent_id: string;
  readonly client_order_id: string;
  readonly instrument: SandboxInstrument;
  readonly request: SandboxMatchRequest;
  readonly intentSource?: string;
  readonly authorizeRiskIncrease?: () => import('./instrument-authorization').AuthorizationRejection | null;
  /**
   * 可选回调（#208）：在**同一写事务**内、`updateOrder` 之后、返回之前调用，
   * 用于落审计等后续写入；抛错则整个事务回滚。不传时行为与既有调用方不变。
   */
  readonly recordAudit?: (result: SandboxExecutionResult) => void;
}

export interface SandboxExecutionResult {
  readonly order: OrderRow;
  readonly fills: readonly FillRow[];
  readonly position: PositionRow | null;
  readonly ledger_entries: readonly LedgerEntryRow[];
  readonly match: SandboxMatchResult;
}

function toSnapshot(row: PositionRow): PositionSnapshot {
  return {
    position_id: row.position_id,
    instId: row.instId,
    base_ccy: row.base_ccy,
    quote_ccy: row.quote_ccy,
    ownership: row.ownership as PositionSnapshot['ownership'],
    direction: row.direction as PositionSnapshot['direction'],
    state: row.state as PositionSnapshot['state'],
    quantity: Decimal.parse(row.quantity),
    average_entry_price: Decimal.parse(row.average_entry_price),
    realized_pnl: Decimal.parse(row.realized_pnl),
    margin: Decimal.parse(row.margin),
    leverage: Decimal.parse(row.leverage),
    opened_at: row.opened_at,
    updated_at: row.updated_at,
  };
}

function toPositionRow(snapshot: PositionSnapshot, scope: TradeScope): PositionRow {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    position_id: snapshot.position_id,
    instId: snapshot.instId,
    base_ccy: snapshot.base_ccy,
    quote_ccy: snapshot.quote_ccy,
    ownership: snapshot.ownership,
    direction: snapshot.direction,
    state: snapshot.state,
    quantity: snapshot.quantity.toString(),
    average_entry_price: snapshot.average_entry_price.toString(),
    realized_pnl: snapshot.realized_pnl.toString(),
    margin: snapshot.margin.toString(),
    leverage: snapshot.leverage.toString(),
    opened_at: snapshot.opened_at,
    updated_at: snapshot.updated_at,
  };
}

function toLedgerRow(
  draft: {
    entry_id: string;
    entry_type: string;
    amount: string;
    currency: string;
    instId: string | null;
    reference_id: string | null;
    occurred_at: string;
  },
  scope: TradeScope,
  createdAt: string,
): LedgerEntryRow {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    entry_id: draft.entry_id,
    entry_type: draft.entry_type,
    amount: draft.amount,
    currency: draft.currency,
    instId: draft.instId,
    reference_id: draft.reference_id,
    occurred_at: draft.occurred_at,
    created_at: createdAt,
  };
}

export class SandboxExecutor {
  private readonly repository: TradeRepository;
  private readonly transport: ExchangeTransport;

  constructor(repository: TradeRepository, transport: ExchangeTransport = new DisabledExchangeTransport()) {
    this.repository = repository;
    this.transport = transport;
  }

  /** 注入的交易所通道（沙盘路径**从不调用**它）。 */
  get transportName(): string {
    return this.transport.name;
  }

  /**
   * 执行一次本地模拟撮合并落库。
   *
   * 全流程在**一个写事务**里：订单、成交、持仓、账本要么全成，要么全不成。
   */
  execute(input: SandboxExecutionInput): SandboxExecutionResult {
    const scope = input.scope;
    this.repository.assertScope(scope);
    if (scope.mode !== 'sandbox') {
      throw new TradeError('trade_mode_not_executable', '本阶段只允许 sandbox 模式执行', {
        mode: scope.mode,
      });
    }

    this.assertReduceOnly(scope, input);
    const match = matchSandboxOrder(input.request, input.instrument);
    const now = input.request.matched_at;
    const clientOrderId = input.request.client_order_id;

    return this.repository.writeTransaction(() => {
      if (input.request.reduce_only !== true) this.repository.ensureDefaultSandboxAccountInTransaction(scope, now);
      if (input.request.reduce_only !== true) {
        const risk = this.repository.getRiskState(scope);
        const reason = haltRejection(risk?.halt_flags ?? null);
        if (reason) throw new TradeError('trade_state_conflict', '账户停机或风控状态待核对', { reason_code: reason });
        const authorization = input.authorizeRiskIncrease?.();
        if (authorization) throw new TradeError(authorization.reason_code, authorization.detail, {
          base_ccy: authorization.base_ccy, product: authorization.product,
        });
      }
      this.repository.ensureOrderIntent(
        scope,
        input.intent_id,
        JSON.stringify({
          source: input.intentSource ?? 'sandbox_sim',
          client_order_id: clientOrderId,
          instId: input.request.instId,
          side: input.request.side,
          order_type: input.request.order_type,
          reduce_only: input.request.reduce_only === true,
        }),
        now,
      );

      const createdOrder: OrderRow = {
        mode: scope.mode,
        account_id: scope.account_id,
        client_order_id: clientOrderId,
        intent_id: input.intent_id,
        exchange_order_id: null,
        instId: input.request.instId,
        side: input.request.side,
        order_type: input.request.order_type,
        state: 'new',
        price: match.limit_price,
        quantity: match.requested_quantity,
        filled_quantity: '0.00000000',
        average_price: null,
        fee_total: '0.00000000',
        currency: input.instrument.quote_ccy,
        reason_code: match.reason_code,
        created_at: now,
        updated_at: now,
      };
      this.repository.insertOrder(scope, createdOrder);

      const fills: FillRow[] = [];
      const ledgerEntries: LedgerEntryRow[] = [];
      let position: PositionRow | null = null;

      for (const fill of match.fills) {
        const fillRow = this.toFillRow(fill, scope);
        this.repository.appendFill(scope, fillRow);
        fills.push(fillRow);

        const existing = this.repository.findPositionByInstrument(scope, fill.instId, 'strategy');
        const application = applyFillToPosition(existing ? toSnapshot(existing) : undefined, fill, {
          position_id: existing?.position_id ?? `pos-${clientOrderId}`,
          base_ccy: input.instrument.base_ccy,
          quote_ccy: input.instrument.quote_ccy,
          updated_at: now,
        });
        const positionRow = toPositionRow(application.position, scope);
        this.repository.upsertPosition(scope, positionRow);
        position = positionRow;

        const feeEntry = toLedgerRow(buildFeeEntry(fill), scope, now);
        this.repository.appendLedgerEntry(scope, feeEntry);
        ledgerEntries.push(feeEntry);

        if (!application.closed_quantity.isZero()) {
          const pnlEntry = toLedgerRow(
            buildRealizedPnlEntry(fill, application.realized_pnl),
            scope,
            now,
          );
          this.repository.appendLedgerEntry(scope, pnlEntry);
          ledgerEntries.push(pnlEntry);
        }
      }

      const finalOrder: OrderRow = {
        ...createdOrder,
        state: match.order_state,
        filled_quantity: match.filled_quantity,
        average_price: match.average_price,
        fee_total: match.total_fee,
        updated_at: now,
      };
      this.repository.updateOrder(scope, finalOrder);

      const result: SandboxExecutionResult = {
        order: finalOrder,
        fills,
        position,
        ledger_entries: ledgerEntries,
        match,
      };
      // #208：可选审计钩子——与业务写入同事务；抛错时本事务整体回滚。
      input.recordAudit?.(result);
      return result;
    });
  }

  private toFillRow(fill: SandboxFill, scope: TradeScope): FillRow {
    return {
      mode: scope.mode,
      account_id: scope.account_id,
      fill_id: fill.fill_id,
      client_order_id: fill.client_order_id,
      instId: fill.instId,
      side: fill.side,
      quantity: fill.quantity,
      price: fill.price,
      notional: fill.notional,
      fee_rate: fill.fee_rate,
      fee_amount: fill.fee_amount,
      fee_currency: fill.fee_currency,
      liquidity: fill.liquidity,
      filled_at: fill.filled_at,
    };
  }

  /**
   * reduce-only / 现货仅卖归属可卖数量的模拟语义。
   *
   * 退出单一律带 `reduce_only`：只能朝减少既有策略仓的方向成交，数量不得超过
   * 当前确认持仓。现货卖出因此天然被限制在本策略可卖数量内；永续不会反手。
   * 该检查在执行前完成，违规时不写任何订单/成交/持仓。
   */
  private assertReduceOnly(scope: TradeScope, input: SandboxExecutionInput): void {
    if (input.request.reduce_only !== true) {
      return;
    }
    const position = this.repository.findPositionByInstrument(
      scope,
      input.request.instId,
      'strategy',
    );
    if (
      position === undefined ||
      position.state === 'closed' ||
      !Decimal.parse(position.quantity).isPositive()
    ) {
      throw new TradeError('trade_reduce_only_violation', 'reduce-only 委托没有可减仓的持仓', {
        instId: input.request.instId,
      });
    }
    const reduceSide = position.direction === 'short' ? 'buy' : 'sell';
    if (input.request.side !== reduceSide) {
      throw new TradeError('trade_reduce_only_violation', 'reduce-only 委托方向会增加敞口', {
        instId: input.request.instId,
      });
    }
    const lot = Decimal.parse(input.instrument.lot_size);
    const requested = floorToGrid(Decimal.parse(input.request.quantity), lot);
    if (
      !requested.isPositive() ||
      requested.compare(Decimal.parse(position.quantity)) > 0
    ) {
      throw new TradeError('trade_reduce_only_violation', 'reduce-only 委托超过可卖归属数量', {
        instId: input.request.instId,
      });
    }
  }
}
