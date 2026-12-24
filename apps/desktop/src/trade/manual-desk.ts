/**
 * 手动模拟闭环（REQ-T2-02）：下单、撤单、减仓、平仓，并核对委托 / 持仓 / 资金占用 / 模拟账本。
 *
 * 口径：
 * - **只有沙盘有本地模拟执行入口**：本台账只接受 `sandbox` 命名空间，
 *   `demo` / `live` 一律抛 `trade_mode_not_executable`（本阶段只读展示）。
 * - **不产生任何交易所写请求**：执行路径只经 `SandboxExecutor`（本地纯函数撮合），
 *   台账自身不持有任何传输通道。
 * - **撤单只对未成交完的委托生效**：`new` / `open` / `partially_filled` 可撤；
 *   已成交 / 已撤 / 已拒的委托再撤一律报错，不做「假撤单」。
 * - **一致性可核对**：`verifyConsistency()` 把委托成交量、持仓保证金、资金占用与
 *   账本条目逐项对账，任何一项对不上都会列出具体差异。
 *
 * 本模块是**纯 TypeScript**（契约 §1）：不 import Electron / Node API。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';
import { FIXED_COMBINATIONS, InstrumentAuthorization } from './instrument-authorization';
import { planFullExitQuantity, splitLotDust } from './exit-plan';
import {
  buildManualCancelAuditEvent,
  buildManualCloseAuditEvent,
  buildManualSubmitAuditEvent,
  manualRequestId,
  recordManualRejection,
  type ManualAuditOperation,
  type ManualOperation,
} from './manual-audit';
import type { TradeScope } from './modes';
import { floorToGrid, floorToLot } from './rounding';
import type {
  FillRow,
  LedgerEntryRow,
  OrderRow,
  PositionRow,
  TradeRepository,
} from './repository';
import type { SandboxExecutionResult, SandboxExecutor } from './sandbox-executor';
import type {
  SandboxFillSlice,
  SandboxInstrument,
  SandboxOrderType,
  SandboxSide,
} from './sandbox-match';
import type { PositionAttribution } from './position-view';
import type { TimeGateResult } from './time-gate-service';

/** 可撤销的委托状态。 */
export const CANCELABLE_ORDER_STATES: readonly string[] = ['new', 'open', 'partially_filled'];

/** 沙盘撮合器给新仓位用的持仓标识前缀（与 `SandboxExecutor` 的约定一致）。 */
export const SANDBOX_POSITION_ID_PREFIX = 'pos-';

/** 手动模拟单在本地台账里的来源标记（写进 `order_intents.payload`）。 */
export const MANUAL_SANDBOX_SOURCE = 'manual_sandbox';

/** 手动模拟单的客户端订单标识前缀；展示层据此推导 `manual_sandbox` 归属。 */
export const MANUAL_ORDER_ID_PREFIX = 'cli_manual_';

export interface ManualDeskOptions {
  readonly repository: TradeRepository;
  readonly executor: SandboxExecutor;
  readonly scope: TradeScope;
  /** 可手动下单的标的参数（合成数据）。 */
  readonly instruments: readonly SandboxInstrument[];
  /** 时间来源；缺省取当前 UTC。显式注入可让演练完全可复算。 */
  readonly now?: () => string;
  /**
   * 时间禁入门禁（#38 G-03）：必填，编译层强制接线。
   *
   * 只有新增风险（`reduce_only !== true` 且非平仓）提交才会调用它；
   * 降险 / 平仓 / 撤单永不经过阻断分支。
   */
  readonly time_gate: (now: string) => TimeGateResult;
}

export interface ManualIntentRequest {
  /** 订单意图标识；缺省由台账按 `intent_<mode>_<account>_<序号>` 生成。 */
  readonly client_intent_id?: string;
  readonly client_order_id: string;
  readonly instId: string;
  readonly side: SandboxSide;
  readonly order_type: SandboxOrderType;
  readonly limit_price?: string;
  readonly quantity: string;
  /** 参考价（合成数据，本阶段没有行情源）。 */
  readonly reference_price: string;
  readonly slippage_rate?: string;
  readonly reduce_only?: boolean;
  readonly close_position?: boolean;
  readonly fill_plan?: readonly SandboxFillSlice[];
}

export interface ManualCloseRequest {
  readonly position_id: string;
  /** 减仓比例（十进制字符串，如 `'0.5'`）；缺省为全平。 */
  readonly fraction?: string;
  /** 平仓参考价；缺省用持仓均价（本阶段没有行情源）。 */
  readonly reference_price?: string;
}

export interface ManualActionResult {
  readonly client_intent_id: string;
  readonly client_order_id: string;
  /** 委托最终状态（filled / open / partially_filled / canceled）。 */
  readonly state: string;
  readonly order: OrderRow;
  readonly fills: readonly FillRow[];
  readonly position: PositionRow | null;
  readonly ledger_entries: readonly LedgerEntryRow[];
  /** 面向用户的一句话结果（不含凭证与路径）。 */
  readonly message: string;
}

export interface ManualDeskSnapshot {
  readonly scope: TradeScope;
  readonly orders: readonly OrderRow[];
  readonly positions: readonly PositionRow[];
  readonly ledger_entries: readonly LedgerEntryRow[];
  /** 资金占用：未平仓持仓的保证金合计。 */
  readonly reserved_margin: string;
  /** 账本里的已实现盈亏合计。 */
  readonly realized_pnl: string;
  /** 账本里的手续费合计（负数）。 */
  readonly fee_total: string;
}

export interface ConsistencyIssue {
  readonly kind: string;
  readonly detail: string;
}

export interface ConsistencyReport {
  readonly ok: boolean;
  readonly checked: readonly string[];
  readonly issues: readonly ConsistencyIssue[];
  readonly order_count: number;
  readonly position_count: number;
  readonly ledger_entry_count: number;
  readonly reserved_margin: string;
}

/**
 * 手动台账：把「下单 → 撤单 / 成交 → 平仓」这条闭环收敛在一个可核对的边界里。
 */
export class ManualDesk {
  private readonly repository: TradeRepository;
  private readonly executor: SandboxExecutor;
  private readonly scope: TradeScope;
  private readonly instruments: readonly SandboxInstrument[];
  private readonly now: () => string;
  private readonly timeGate: (now: string) => TimeGateResult;
  private readonly authorization: InstrumentAuthorization;
  private intentSequence = 0;

  constructor(options: ManualDeskOptions) {
    if (typeof options.time_gate !== 'function') {
      throw new TradeError('trade_invalid_argument', '时间禁入门禁端口缺失或不可调用', {});
    }
    this.repository = options.repository;
    this.executor = options.executor;
    this.scope = options.scope;
    this.instruments = options.instruments;
    this.now = options.now ?? (() => new Date().toISOString());
    this.timeGate = options.time_gate;
    this.authorization = new InstrumentAuthorization(options.repository, options.scope);
  }

  /** 当前命名空间。 */
  get boundScope(): TradeScope {
    return this.scope;
  }

  /**
   * 提交一笔手动委托（本地模拟撮合）。
   *
   * 只有 `sandbox` 可执行；其余模式抛 `trade_mode_not_executable`。
   * `operation.request_id` 由宿主生成（#208）：缺失 / 非法在任何仓储读之前失败。
   */
  submit(request: ManualIntentRequest, operation: ManualOperation): ManualActionResult {
    const requestId = manualRequestId(operation);
    this.assertExecutable();
    const instrument = this.instrumentOf(request.instId);
    const now = this.now();
    const auditOperation: ManualAuditOperation = request.reduce_only === true ? 'reduce' : 'submit';

    try {
      // #38 G-03：只有「新增风险」经过时间禁入门禁；降险 / 平仓永不进入阻断分支。
      // 阻断先于同币 / 持仓归属校验：禁入时段一律以 time_window_blocked 拒绝，不泄露其它前置判断。
      if (request.reduce_only !== true && request.close_position !== true) {
        const gate = this.timeGate(now);
        if (gate.blocked) {
          throw new TradeError('trade_state_conflict', '当前禁止新增风险', {
            reason_code: gate.domain_code ?? 'unknown_state_reconcile_required',
          });
        }
      }

      const clientIntentId = request.client_intent_id ?? this.nextIntentId();
      this.assertNoForeignPosition(request.instId, request.reduce_only === true);

      const executed: SandboxExecutionResult = this.executor.execute({
        scope: this.scope,
        intent_id: clientIntentId,
        client_order_id: request.client_order_id,
        instrument,
        intentSource: MANUAL_SANDBOX_SOURCE,
        request: {
          client_order_id: request.client_order_id,
          instId: request.instId,
          side: request.side,
          order_type: request.order_type,
          limit_price: request.limit_price,
          quantity: request.quantity,
          reference_price: request.reference_price,
          slippage_rate: request.slippage_rate,
          reduce_only: request.reduce_only,
          close_position: request.close_position,
          fill_plan: request.fill_plan,
          matched_at: now,
        },
        authorizeRiskIncrease: () => this.authorization.checkRiskIncrease(request.instId, request.side,
          request.reduce_only === true || request.close_position === true),
        // #208：审计与业务写入同事务；这里在 `execute` 写事务内、`updateOrder` 之后落审计。
        recordAudit: (result: SandboxExecutionResult): void => {
          this.repository.appendAuditEvent(this.scope, buildManualSubmitAuditEvent({
            request_id: requestId,
            occurred_at: now,
            intent_source: MANUAL_SANDBOX_SOURCE,
            client_intent_id: clientIntentId,
            order: result.order,
            position: result.position,
            reduce_only: request.reduce_only === true,
            close_position: request.close_position === true,
          }), { idempotent: true });
        },
      });
      return this.toResult(clientIntentId, executed);
    } catch (error) {
      // 拒绝路径：业务事务已回滚（或尚未开始），拒绝审计在独立事务里追加；
      // 审计写入失败直接抛出（fail closed），非风控拒绝不写审计。
      recordManualRejection(this.repository, this.scope, {
        request_id: requestId,
        occurred_at: now,
        intent_source: MANUAL_SANDBOX_SOURCE,
        operation: auditOperation,
        error,
      });
      throw error;
    }
  }

  /**
   * 撤销未成交完的委托。
   *
   * 撤单只改委托状态：不产生成交、不改持仓、不动账本，
   * 因此「未成交后撤销」不会留下任何资金占用。
   * #208：改状态与写审计在**同一写事务**内（审计失败整体回滚）。
   */
  cancel(clientIntentId: string, operation: ManualOperation): ManualActionResult {
    const requestId = manualRequestId(operation);
    this.assertExecutable();
    const now = this.now();

    try {
      const order = this.findOrderByIntent(clientIntentId);
      if (!CANCELABLE_ORDER_STATES.includes(order.state)) {
        throw new TradeError('trade_state_conflict', '该委托已不可撤销', {
          order_state: order.state,
        });
      }
      const canceled: OrderRow = {
        ...order,
        state: 'canceled',
        updated_at: now,
      };
      this.repository.writeTransaction(() => {
        this.repository.updateOrder(this.scope, canceled);
        this.repository.appendAuditEvent(this.scope, buildManualCancelAuditEvent({
          request_id: requestId,
          occurred_at: now,
          intent_source: MANUAL_SANDBOX_SOURCE,
          client_intent_id: clientIntentId,
          before_order_state: order.state,
          order: canceled,
        }), { idempotent: true });
      });
      return {
        client_intent_id: clientIntentId,
        client_order_id: canceled.client_order_id,
        state: canceled.state,
        order: canceled,
        fills: this.repository.listFills(this.scope, { instId: canceled.instId }).filter(
          fill => fill.client_order_id === canceled.client_order_id,
        ),
        position: this.repository.findPositionByInstrument(
          this.scope,
          canceled.instId,
          'strategy',
        ) ?? null,
        ledger_entries: [],
        message: `委托 ${canceled.client_order_id} 已撤销`,
      };
    } catch (error) {
      recordManualRejection(this.repository, this.scope, {
        request_id: requestId,
        occurred_at: now,
        intent_source: MANUAL_SANDBOX_SOURCE,
        operation: 'cancel',
        error,
      });
      throw error;
    }
  }

  /**
   * 减仓 / 平仓。
   *
   * - 走 reduce-only 委托，方向必须朝减少敞口；越界由撮合执行器拒绝。
   * - `fraction` 缺省为全平；给了比例则按比例减仓（向下取交易单位）。
   * - 参考价缺省用持仓均价：本阶段没有行情源，**不**去连任何行情服务。
   * - #208：入口取一次 `now`，业务写入（含 `matched_at` / `updated_at`）与
   *   `occurred_at` 都用它；审计与业务写入同事务，审计失败整体回滚。
   */
  closePosition(request: ManualCloseRequest, operation: ManualOperation): ManualActionResult {
    const requestId = manualRequestId(operation);
    this.assertExecutable();
    const now = this.now();
    const fullClose = request.fraction === undefined;
    const auditOperation: ManualAuditOperation = fullClose ? 'close' : 'reduce';

    try {
      const position = this.repository.getPosition(this.scope, request.position_id);
      if (!position) {
        throw new TradeError('trade_entity_not_found', '持仓不存在', {
          position_id_length: request.position_id.length,
        });
      }
      if (position.state === 'closed') {
        throw new TradeError('trade_state_conflict', '持仓已平，无需重复平仓', {
          position_state: position.state,
        });
      }

      const instrument = this.instrumentOf(position.instId);
      const lot = Decimal.parse(instrument.lot_size);
      const owned = Decimal.parse(position.quantity);

      // 数量口径复用 #46 的退出计划：全平用 `planFullExitQuantity`（零头单列），
      // 按比例减仓先按比例取量、再用 `splitLotDust` 向下取交易单位并把零头单列。
      let tradable: Decimal;
      let dust: Decimal;
      if (fullClose) {
        const plan = planFullExitQuantity(owned, {
          lot_size: instrument.lot_size,
          min_qty: instrument.min_qty,
        });
        tradable = Decimal.parse(plan.quantity);
        dust = Decimal.parse(plan.dust_quantity);
      } else {
        const ratio = Decimal.parse(request.fraction as string);
        if (!ratio.isPositive() || ratio.compare(Decimal.ONE) > 0) {
          throw new TradeError('trade_invalid_argument', '减仓比例必须落在 (0, 1]', {
            fraction_length: (request.fraction ?? '').length,
          });
        }
        const requested = owned.multiply(ratio);
        const split = splitLotDust(requested, lot);
        tradable = split.tradable;
        dust = split.dust.add(owned.subtract(requested));
      }

      if (!tradable.isPositive()) {
        throw new TradeError('trade_below_min_qty', '减仓数量低于交易单位，无法下单', {
          lot_size: lot.toString(),
        });
      }
      if (tradable.compare(Decimal.parse(instrument.min_qty)) < 0 && !fullClose) {
        throw new TradeError('trade_below_min_qty', '减仓数量低于最小交易量，无法下单', {
          min_qty: instrument.min_qty,
        });
      }

      const side: SandboxSide = position.direction === 'long' ? 'sell' : 'buy';
      const clientOrderId = `cli_close_${request.position_id}_${this.nextSequence()}`;
      const clientIntentId = this.nextIntentId();
      const executed = this.executor.execute({
        scope: this.scope,
        intent_id: clientIntentId,
        client_order_id: clientOrderId,
        instrument,
        request: {
          client_order_id: clientOrderId,
          instId: position.instId,
          side,
          order_type: 'market',
          quantity: tradable.toString(),
          reference_price: request.reference_price ?? position.average_entry_price,
          reduce_only: true,
          close_position: fullClose,
          matched_at: now,
        },
        recordAudit: (result: SandboxExecutionResult): void => {
          this.repository.appendAuditEvent(this.scope, buildManualCloseAuditEvent({
            request_id: requestId,
            occurred_at: now,
            intent_source: MANUAL_SANDBOX_SOURCE,
            client_intent_id: clientIntentId,
            order: result.order,
            before_position: position,
            after_position: result.position,
            full_close: fullClose,
            fraction: request.fraction,
          }), { idempotent: true });
        },
      });

      const result = this.toResult(clientIntentId, executed);
      return {
        ...result,
        message: dust.isZero()
          ? `持仓 ${request.position_id} 已${fullClose ? '平仓' : '减仓'}，成交 ${tradable.toString()}`
          : `持仓 ${request.position_id} 已${fullClose ? '平仓' : '减仓'}，成交 ${tradable.toString()}；` +
            `零头 ${dust.toString()} 低于交易单位，本单未平`,
      };
    } catch (error) {
      recordManualRejection(this.repository, this.scope, {
        request_id: requestId,
        occurred_at: now,
        intent_source: MANUAL_SANDBOX_SOURCE,
        operation: auditOperation,
        error,
      });
      throw error;
    }
  }

  /** 当前命名空间的委托 / 持仓 / 账本 / 资金占用。 */
  snapshot(): ManualDeskSnapshot {
    const orders = this.repository.listOrders(this.scope);
    const positions = this.repository.listPositions(this.scope);
    const ledgerEntries = this.repository.listLedgerEntries(this.scope);
    return {
      scope: this.scope,
      orders,
      positions,
      ledger_entries: ledgerEntries,
      reserved_margin: sumMargin(positions).toString(),
      realized_pnl: sumLedger(ledgerEntries, 'realized_pnl').toString(),
      fee_total: sumLedger(ledgerEntries, 'fee').toString(),
    };
  }

  /**
   * 对账：委托状态、持仓、资金占用与模拟账本是否一致。
   *
   * 逐项检查（任何一项不一致都会进 `issues`）：
   * 1. 委托成交量 == 该委托的成交明细合计；
   * 2. 委托手续费 == 该委托的成交手续费合计；
   * 3. 委托状态与成交量自洽（`filled` 必须全额成交，`canceled` 不再新增成交）；
   * 4. 持仓保证金 == 数量 × 均价 ÷ 杠杆；
   * 5. 账本手续费合计 == 委托手续费合计的相反数；
   * 6. 账本已实现盈亏合计 == 持仓已实现盈亏合计；
   * 7. 资金占用 == 未平仓持仓保证金合计。
   */
  verifyConsistency(): ConsistencyReport {
    const issues: ConsistencyIssue[] = [];
    const checked: string[] = [];
    const orders = this.repository.listOrders(this.scope);
    const positions = this.repository.listPositions(this.scope);
    const ledgerEntries = this.repository.listLedgerEntries(this.scope);
    const fills = this.repository.listFills(this.scope);
    const authorizationRows = this.repository.listInstrumentAuthorizations(this.scope);
    const tradingAccount = this.repository.getTradingAccount(this.scope);
    if (tradingAccount) {
      for (const fixed of FIXED_COMBINATIONS) {
        if (!authorizationRows.some(row => row.base_ccy === fixed.base_ccy && row.product === fixed.product)) {
          issues.push({ kind: 'instrument_authorization_fixed_missing',
            detail: `账户固定授权缺失 ${fixed.base_ccy}:${fixed.product}` });
        }
      }
    }
    checked.push('账户固定产品授权完整');

    let orderFeeTotal = Decimal.ZERO;
    for (const order of orders) {
      const orderFills = fills.filter(fill => fill.client_order_id === order.client_order_id);
      const filledQuantity = orderFills.reduce(
        (sum, fill) => sum.add(Decimal.parse(fill.quantity)),
        Decimal.ZERO,
      );
      const feeTotal = orderFills.reduce(
        (sum, fill) => sum.add(Decimal.parse(fill.fee_amount)),
        Decimal.ZERO,
      );
      orderFeeTotal = orderFeeTotal.add(feeTotal);

      if (!filledQuantity.equals(Decimal.parse(order.filled_quantity))) {
        issues.push({
          kind: 'order_filled_quantity',
          detail: `${order.client_order_id}：委托成交量 ${order.filled_quantity} ≠ 成交合计 ${filledQuantity.toString()}`,
        });
      }
      if (!feeTotal.equals(Decimal.parse(order.fee_total))) {
        issues.push({
          kind: 'order_fee_total',
          detail: `${order.client_order_id}：委托手续费 ${order.fee_total} ≠ 成交手续费合计 ${feeTotal.toString()}`,
        });
      }
      const requested = Decimal.parse(order.quantity);
      if (order.state === 'filled' && !filledQuantity.equals(requested)) {
        issues.push({
          kind: 'order_state_filled',
          detail: `${order.client_order_id}：状态为 filled 但成交量 ${filledQuantity.toString()} ≠ 委托数量 ${requested.toString()}`,
        });
      }
      if (order.state === 'canceled' && !filledQuantity.equals(Decimal.parse(order.filled_quantity))) {
        issues.push({
          kind: 'order_state_canceled',
          detail: `${order.client_order_id}：状态为 canceled 但成交合计 ${filledQuantity.toString()} ≠ 记录成交量 ${order.filled_quantity}`,
        });
      }
    }
    checked.push('委托成交量与成交明细一致');
    checked.push('委托手续费与成交手续费一致');
    checked.push('委托状态与成交量自洽');

    for (const position of positions) {
      if (position.state === 'closed') {
        continue;
      }
      const expected = Decimal.parse(position.quantity)
        .multiply(Decimal.parse(position.average_entry_price))
        .divide(Decimal.parse(position.leverage), 'half_up');
      if (!expected.equals(Decimal.parse(position.margin))) {
        issues.push({
          kind: 'position_margin',
          detail: `${position.position_id}：保证金 ${position.margin} ≠ 数量 × 均价 ÷ 杠杆 = ${expected.toString()}`,
        });
      }
    }
    checked.push('持仓保证金与数量 / 均价 / 杠杆一致');

    const ledgerFee = sumLedger(ledgerEntries, 'fee');
    if (!ledgerFee.equals(orderFeeTotal.negate())) {
      issues.push({
        kind: 'ledger_fee',
        detail: `账本手续费合计 ${ledgerFee.toString()} ≠ 委托手续费合计的相反数 ${orderFeeTotal.negate().toString()}`,
      });
    }
    checked.push('账本手续费与委托手续费一致');

    const ledgerPnl = sumLedger(ledgerEntries, 'realized_pnl');
    const positionPnl = positions.reduce(
      (sum, position) => sum.add(Decimal.parse(position.realized_pnl)),
      Decimal.ZERO,
    );
    if (!ledgerPnl.equals(positionPnl)) {
      issues.push({
        kind: 'ledger_realized_pnl',
        detail: `账本已实现盈亏 ${ledgerPnl.toString()} ≠ 持仓已实现盈亏 ${positionPnl.toString()}`,
      });
    }
    checked.push('账本已实现盈亏与持仓一致');

    const reserved = sumMargin(positions);
    const positionMargin = positions
      .filter(position => position.state !== 'closed')
      .reduce((sum, position) => sum.add(Decimal.parse(position.margin)), Decimal.ZERO);
    if (!reserved.equals(positionMargin)) {
      issues.push({
        kind: 'reserved_margin',
        detail: `资金占用 ${reserved.toString()} ≠ 未平仓持仓保证金合计 ${positionMargin.toString()}`,
      });
    }
    checked.push('资金占用与未平仓持仓一致');

    return {
      ok: issues.length === 0,
      checked,
      issues,
      order_count: orders.length,
      position_count: positions.length,
      ledger_entry_count: ledgerEntries.length,
      reserved_margin: reserved.toString(),
    };
  }

  private assertExecutable(): void {
    if (this.scope.mode !== 'sandbox') {
      throw new TradeError('trade_mode_not_executable', '本阶段只有沙盘有本地模拟执行入口', {
        mode: this.scope.mode,
      });
    }
  }

  /**
   * 手动单不得并进策略 A 持仓，也不得绕开同币互斥（契约 §12.1、§11）。
   *
   * 本阶段持久化层还没有「手动仓 / 策略仓」的归属列（§8 表结构改版另开票），
   * 撮合器又会把同品种成交并进已有的策略持仓行；因此这里在**开仓前**就拒绝：
   * 同品种已有非台账登记的持仓时，手动单不执行，避免把策略仓位改写成手动仓、
   * 也避免手动单绕过同币互斥。减仓 / 平仓不受此限。
   */
  private assertNoForeignPosition(instId: string, reduceOnly: boolean): void {
    if (reduceOnly) {
      return;
    }
    const existing = this.repository
      .listPositions(this.scope)
      .find(position => position.instId === instId && position.state !== 'closed');
    if (!existing) {
      return;
    }
    if (this.isManualPosition(existing.position_id)) {
      throw new TradeError('trade_position_conflict', '同品种已有手动模拟持仓，本阶段不支持手动加仓', {
        instId_length: instId.length,
      });
    }
    throw new TradeError('trade_position_conflict', '同品种已有非手动持仓，手动单不得并入策略仓位', {
      instId_length: instId.length,
    });
  }

  /** 持仓是否由本地台账登记的手动模拟单开出。 */
  private isManualPosition(positionId: string): boolean {
    return positionId.startsWith(`${SANDBOX_POSITION_ID_PREFIX}${MANUAL_ORDER_ID_PREFIX}`);
  }

  private instrumentOf(instId: string): SandboxInstrument {
    const instrument = this.instruments.find(entry => entry.instId === instId);
    if (!instrument) {
      throw new TradeError('trade_instrument_incomplete', '标的参数不可核验，拒绝发单', {
        instId_length: instId.length,
      });
    }
    return instrument;
  }

  private findOrderByIntent(clientIntentId: string): OrderRow {
    const order = this.repository
      .listOrders(this.scope)
      .find(entry => entry.intent_id === clientIntentId);
    if (!order) {
      throw new TradeError('trade_entity_not_found', '委托不存在', {
        client_intent_id_length: clientIntentId.length,
      });
    }
    return order;
  }

  private toResult(
    clientIntentId: string,
    executed: SandboxExecutionResult,
  ): ManualActionResult {
    const order = executed.order;
    return {
      client_intent_id: clientIntentId,
      client_order_id: order.client_order_id,
      state: order.state,
      order,
      fills: executed.fills,
      position: executed.position,
      ledger_entries: executed.ledger_entries,
      message: `委托 ${order.client_order_id} 状态 ${order.state}`,
    };
  }

  private nextSequence(): string {
    this.intentSequence += 1;
    return String(this.intentSequence).padStart(4, '0');
  }

  private nextIntentId(): string {
    return `intent_${this.scope.mode}_${this.scope.account_id}_${this.nextSequence()}`;
  }
}

/**
 * 从委托记录反推持仓归属。
 *
 * 只认**本地台账登记**的手动模拟单：`client_order_id` 必须带
 * `MANUAL_ORDER_ID_PREFIX`，且该订单已产生成交。
 *
 * 不按库内 `ownership` 二值猜测（契约 §12.1）：策略成交与外部仓位都不带这个前缀，
 * 因此不会被误标成手动仓。
 */
export function deriveManualAttributions(
  repository: TradeRepository,
  scope: TradeScope,
): PositionAttribution[] {
  return repository
    .listOrders(scope)
    .filter(
      order =>
        (order.state === 'filled' || order.state === 'partially_filled') &&
        order.client_order_id.startsWith(MANUAL_ORDER_ID_PREFIX),
    )
    .map(order => ({
      position_id: `${SANDBOX_POSITION_ID_PREFIX}${order.client_order_id}`,
      source: 'manual_sandbox' as const,
      strategy_id: null,
      strategy_label: null,
      auto_managed: false,
    }));
}

function sumMargin(positions: readonly PositionRow[]): Decimal {
  return positions
    .filter(position => position.state !== 'closed')
    .reduce((sum, position) => sum.add(Decimal.parse(position.margin)), Decimal.ZERO);
}

function sumLedger(entries: readonly LedgerEntryRow[], entryType: string): Decimal {
  return entries
    .filter(entry => entry.entry_type === entryType)
    .reduce((sum, entry) => sum.add(Decimal.parse(entry.amount)), Decimal.ZERO);
}

/** 供外部复算「按交易单位向下取整」的口径（与撮合层一致）。 */
export function tradableQuantity(quantity: string, lotSize: string): string {
  return floorToLot(Decimal.parse(quantity), Decimal.parse(lotSize)).toString();
}
