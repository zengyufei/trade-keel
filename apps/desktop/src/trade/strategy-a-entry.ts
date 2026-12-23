import {
  CapitalBudgetBook,
  checkBudgetAvailability,
  toRiskStateRow,
  type BudgetBucket,
  type CapitalBudgetOptions,
  type RiskStateRiskFields,
} from './capital-budget';
import { Decimal } from './decimal';
import { AutoOpenOwnerStore } from './auto-open-owner';
import { evaluateAccountRisk, assessAccountHalt, calculateAccountRiskBase, normalizeHaltFlags, riskTime, riskReference } from './account-risk';
import { resolveRiskAnchors, riskDecimal, verifyAccountRiskObservation, type StrategyRiskEvidencePort } from './account-risk-input';
import { wasRiskChangeApplied, writeRiskChanges } from './account-risk-state';
import { TradeError } from './errors';
import type { LedgerEntryDraft } from './ledger';
import { makeScope, type TradeScope } from './modes';
import {
  assertTimestamp,
  isResolvedState,
  makeClientIntentId,
  OrderIntentManager,
  OrderIntentStore,
  type IntentOrderPlan,
  type OrderIntentReasonCode,
  type IntentSubmitAck,
  type IntentSubmitRequest,
  type OrderIntentReportInput,
  type OrderIntentResumeReport,
} from './order-intent';
import {
  TradeRepository,
  type FillRow,
  type OrderRow,
  type PositionRow,
  type RiskStateRow,
  type TradeTransactionalPort,
} from './repository';
import { buildBuyLimitPrice, buildSellLimitPrice } from './rounding';
import { SandboxExecutor, type SandboxExecutionInput } from './sandbox-executor';
import type { SandboxInstrument } from './sandbox-match';
import type { EntrySizingSuccess } from './sizing';
import { listPendingEntryOrders, type PendingEntryOrderRow } from './pending-entry-orders';
import type { TimeGateResult } from './time-gate-service';
import {
  decideSameCoinSlot,
  deriveBaseCcy,
  deriveProduct,
  readSameCoinOccupancy,
  type SameCoinCandidate,
  type SameCoinDecision,
  type SameCoinDecisionInput,
} from './same-coin-priority';

export interface SandboxEntryPlan {
  readonly instrument: SandboxInstrument;
  readonly close_price: string;
  readonly quote: { readonly price: string; readonly observed_at: string };
  readonly sizing: EntrySizingSuccess;
  readonly bucket: BudgetBucket;
}

export type StrategyAEntryCandidate =
  | (SameCoinCandidate & { readonly state: 'triggered'; readonly entry: SandboxEntryPlan })
  | (SameCoinCandidate & { readonly state: Exclude<SameCoinCandidate['state'], 'triggered'> });

/** 调用方已完成行情、setup 更新及账户开仓准入，并一次性传入同币同收盘的完整候选集。 */
export interface StrategyAEntryInput extends Omit<SameCoinDecisionInput, 'occupancy' | 'scope' | 'candidates'> {
  readonly candidates: readonly StrategyAEntryCandidate[];
  readonly trigger_close_at: string;
  readonly now: string;
  readonly request_id: string;
  readonly intent_suffix: string;
}

export type StrategyAEntryResult =
  | { readonly kind: 'display_only'; readonly reason: string }
  | StrategyAEntryEvidence;

export interface StrategyAEntryEvidence extends OrderIntentResumeReport {
  readonly kind: 'intent';
  readonly order: OrderRow | null;
  readonly fills: readonly FillRow[];
}

export interface StrategyAEntryOptions {
  readonly capital?: Pick<CapitalBudgetOptions, 'initial_capital' | 'reserve_ratio'>;
  readonly initial_risk_state: Omit<RiskStateRiskFields, 'updated_at'>;
  readonly risk_evidence?: StrategyRiskEvidencePort;
  /** 可装饰本地执行器以模拟回报丢失。生产缺省使用 SandboxExecutor。 */
  readonly submit_local?: (input: SandboxExecutionInput, execute: () => IntentSubmitAck) => IntentSubmitAck;
  /** 时间禁入门禁（#38 G-03）：必填，编译层强制接线。 */
  readonly time_gate: (now: string) => TimeGateResult;
}

type EntryReceipt =
  | { readonly kind: 'display_only'; readonly reason: string }
  | { readonly kind: 'intent'; readonly client_intent_id: string; readonly reservation: SandboxReservation | null };

interface SandboxReservation {
  readonly bucket: BudgetBucket;
  readonly amount: string;
}

function parseReservation(value: unknown): SandboxReservation | null {
  if (value === null) return null;
  if (typeof value !== 'object' || !('bucket' in value) || !('amount' in value) ||
      (value.bucket !== 'day' && value.bucket !== 'swing') || typeof value.amount !== 'string' ||
      !Decimal.parse(value.amount).isPositive()) {
    throw new TradeError('trade_invalid_argument', '持久化入场预留无效', {});
  }
  return { bucket: value.bucket, amount: value.amount };
}

function parseReceipt(text: string): EntryReceipt {
  const value: unknown = JSON.parse(text);
  if (value !== null && typeof value === 'object' && 'kind' in value) {
    if (value.kind === 'display_only' && 'reason' in value && typeof value.reason === 'string') {
      return { kind: value.kind, reason: value.reason };
    }
    if (value.kind === 'intent' && 'client_intent_id' in value &&
        typeof value.client_intent_id === 'string' && 'reservation' in value) {
      return {
        kind: value.kind,
        client_intent_id: value.client_intent_id,
        reservation: parseReservation(value.reservation),
      };
    }
  }
  throw new TradeError('trade_invalid_argument', '持久化入场决策无效', {});
}

export class StrategyAEntry {
  private readonly scope: TradeScope;
  private readonly store: OrderIntentStore;
  private readonly repository: TradeRepository;
  private readonly executor: SandboxExecutor;
  private readonly intents: OrderIntentManager;
  private readonly owner: AutoOpenOwnerStore;
  private readonly timeGate: (now: string) => TimeGateResult;

  constructor(
    private readonly db: TradeTransactionalPort,
    scope: TradeScope,
    private readonly options: StrategyAEntryOptions,
  ) {
    if (scope.mode !== 'sandbox') {
      throw new TradeError('trade_mode_not_executable', '策略 A 入场接线仅支持本地沙盘', {});
    }
    if (typeof options.time_gate !== 'function') {
      throw new TradeError('trade_invalid_argument', '时间禁入门禁端口缺失或不可调用', {});
    }
    this.scope = makeScope(scope.mode, scope.account_id);
    this.repository = new TradeRepository(db, this.scope);
    this.store = new OrderIntentStore(db, this.scope);
    this.executor = new SandboxExecutor(this.repository);
    this.intents = new OrderIntentManager(this.store);
    this.owner = new AutoOpenOwnerStore(db, this.scope);
    this.timeGate = options.time_gate;
  }

  enter(input: StrategyAEntryInput): StrategyAEntryResult {
    assertTimestamp(input.trigger_close_at, 'trigger_close_at');
    assertTimestamp(input.now, 'now');
    const closeMs = Date.parse(input.trigger_close_at);
    const base = input.base_ccy.trim().toUpperCase();
    if (Date.parse(input.now) < closeMs || base === '' || typeof input.request_id !== 'string' || !input.request_id.trim()) {
      throw new TradeError('trade_invalid_argument', '入场收盘时间、基础币或请求标识无效', {});
    }
    const eventId = `evt_a_entry:${base}:${closeMs}`;
    const attempt = this.db.writeTransaction(() => {
      const previous = this.readReceipt(eventId);
      if (previous !== undefined) return { receipt: previous };

      // 唯一自动开仓所有者：非 strategy_a 时只展示，不建意图、不写风险、不动账本。
      if (this.owner.resolve() !== 'strategy_a') {
        const receipt: EntryReceipt = { kind: 'display_only', reason: 'auto_open_owner_not_strategy_a' };
        this.recordReceipt(eventId, input, receipt, null);
        return { receipt };
      }

      // #38 G-03：时间禁入门禁插在 owner 闸之后、同币占用之前；阻断只展示并撤未成交入场单。
      const gate = this.timeGate(input.now);
      if (gate.blocked) {
        this.cancelPendingEntries(input.now);
        const receipt: EntryReceipt = { kind: 'display_only', reason: gate.reason };
        this.recordReceipt(eventId, input, receipt, gate.domain_code);
        return { receipt };
      }

      if (!input.candidates.some(candidate => candidate.state === 'triggered')) {
        throw new TradeError('trade_invalid_argument', '入场批次须包含至少一个已触发的候选', {});
      }
      const decision = decideSameCoinSlot({
        ...input,
        base_ccy: base,
        scope: this.scope,
        occupancy: readSameCoinOccupancy(this.db, this.scope, base),
      });
      const winner = decision.slot_holder;
      if (!decision.entry_allowed || winner === null) {
        const receipt: EntryReceipt = { kind: 'display_only', reason: decision.reason };
        this.recordReceipt(eventId, input, receipt, null, decision.outcomes);
        return { receipt };
      }
      const entry = this.getWinnerEntry(input.candidates, winner);
      const plan = this.orderPlan(winner, entry, new Date(closeMs).toISOString());
      const clientIntentId = makeClientIntentId(this.scope, input.intent_suffix);
      if (this.intents.get(clientIntentId) !== undefined) {
        throw new TradeError('trade_duplicate_id', '新收盘触发须使用未被占用的意图后缀', {});
      }
      const manager = new OrderIntentManager(this.store, {
        submit: { submit: request => this.submitLocal(request, entry) },
      });
      let reservation: SandboxReservation | null = null;
      const prepared = manager.prepareSubmission({
        scope: this.scope,
        client_intent_id: clientIntentId,
        request_id: input.request_id,
        source: 'strategy_a',
        strategy_version: `A-${winner.setup}`,
        plan,
        now: input.now,
      }, () => {
        const quoteRejection = this.checkQuote(entry, plan, input.now);
        if (quoteRejection !== null) return quoteRejection;
        const admission = this.assessRisk(input, plan, eventId);
        if (admission.kind === 'rejected') return admission.rejection;
        const { book, state } = admission;

        const breakdown = entry.sizing.budget_breakdown;
        const perUnit = Decimal.max(
          Decimal.parse(breakdown.sub_budget_occupancy_per_unit),
          Decimal.parse(breakdown.available_balance_requirement_per_unit),
        );
        const amount = perUnit.multiply(Decimal.parse(plan.quantity)).roundToScale(8, 'ceil');
        if (!amount.isPositive()) {
          throw new TradeError('trade_invalid_argument', '尺寸结果缺少正数预留金额', {});
        }
        const candidate = { bucket: entry.bucket, amount: amount.toString() };
        const availability = checkBudgetAvailability(book.snapshot(this.scope), candidate);
        if (availability.reason_code !== null) return { reason_code: availability.reason_code, detail: availability.detail };

        const committed = book.commitOccupancy(this.scope, {
          ...candidate,
          commitment_id: clientIntentId,
          source: 'order',
          reference_id: clientIntentId,
          ...this.budgetContext(input.now, input.request_id),
        });
        this.repository.upsertRiskState(this.scope, toRiskStateRow(this.scope, committed, state));
        reservation = candidate;
        return null;
      });
      const receipt: EntryReceipt = { kind: 'intent', client_intent_id: clientIntentId, reservation };
      this.recordReceipt(eventId, input, receipt,
        prepared.kind === 'finished' ? prepared.result.reason_code : null, decision.outcomes);
      return { receipt, dispatch: prepared.kind === 'prepared' ? prepared.dispatch : undefined };
    });

    const { receipt, dispatch } = attempt;
    if (receipt.kind === 'display_only') return receipt;
    if (dispatch !== undefined) {
      dispatch();
      this.db.writeTransaction(() => this.releaseIfNoExposure(receipt, eventId, input.now));
    }
    return this.resume(receipt.client_intent_id);
  }

  resume(clientIntentId: string): StrategyAEntryEvidence {
    const report = this.intents.resume(clientIntentId);
    const candidate = this.store.findOrderByClientOrderId(report.intent.client_order_id);
    const order = candidate?.intent_id === clientIntentId ? candidate : null;
    return { kind: 'intent', ...report, order, fills: order ? this.store.listFillsByOrder(order.client_order_id) : [] };
  }

  reconcile(clientIntentId: string, now: string) {
    return this.db.writeTransaction(() => {
      const result = this.intents.reconcile(clientIntentId, now);
      this.releaseAfterReconcile(result.intent, now);
      return result;
    });
  }

  applyReport(input: OrderIntentReportInput) {
    return this.db.writeTransaction(() => {
      const result = this.intents.applyReport(input);
      this.releaseAfterReconcile(result.intent, input.occurred_at);
      return result;
    });
  }

  private getWinnerEntry(
    candidates: readonly StrategyAEntryCandidate[],
    winner: SameCoinCandidate,
  ): SandboxEntryPlan {
    const match = candidates.find(candidate => candidate === winner);
    if (match?.state === 'triggered') return match.entry;
    throw new TradeError('trade_invalid_argument', '胜出候选缺少入场计划', {});
  }

  private orderPlan(winner: SameCoinCandidate, entry: SandboxEntryPlan, closeAt: string): IntentOrderPlan {
    const { instrument, sizing } = entry;
    if (instrument.instId !== winner.inst_id || instrument.base_ccy !== winner.base_ccy ||
        instrument.quote_ccy !== 'USDT' || deriveProduct(instrument.instId) !== winner.product ||
        sizing.ok !== true || sizing.product !== winner.product || sizing.side !== winner.direction ||
        !Decimal.parse(sizing.quantity).isPositive() || !Decimal.parse(sizing.planned_risk).isPositive()) {
      throw new TradeError('trade_invalid_argument', '胜出候选与已核准的尺寸或标的不一致', {});
    }
    const close = Decimal.parse(entry.close_price);
    const tick = Decimal.parse(instrument.tick_size);
    const isLong = winner.direction === 'long';
    const limit = isLong ? buildBuyLimitPrice(close, tick) : buildSellLimitPrice(close, tick);
    return {
      instId: winner.inst_id,
      side: isLong ? 'buy' : 'sell',
      order_type: 'limit',
      limit_price: limit.toString(),
      quantity: sizing.quantity,
      reduce_only: false,
      reserved_risk: sizing.planned_risk,
      trigger_close_at: closeAt,
    };
  }

  private checkQuote(entry: SandboxEntryPlan, plan: IntentOrderPlan, now: string):
    { reason_code: OrderIntentReasonCode; detail: string } | null {
    assertTimestamp(entry.quote.observed_at, 'quote.observed_at');
    const age = Date.parse(now) - Date.parse(entry.quote.observed_at);
    if (age < 0 || age > 2000) {
      return { reason_code: 'stale_market_data', detail: '可成交报价超过新鲜度上限' };
    }
    const price = Decimal.parse(entry.quote.price);
    const limit = Decimal.parse(plan.limit_price ?? '0');
    const stop = Decimal.parse(entry.sizing.stop_price);
    if (!price.isPositive() || (plan.side === 'buy'
      ? price.compare(stop) <= 0 || price.compare(limit) > 0
      : price.compare(stop) >= 0 || price.compare(limit) < 0)) {
      return { reason_code: 'exchange_rejected', detail: '可成交报价越过限价或初始止损' };
    }
    return null;
  }

  private submitLocal(request: IntentSubmitRequest, entry: SandboxEntryPlan): IntentSubmitAck {
    const execution: SandboxExecutionInput = {
      scope: request.scope,
      intent_id: request.client_intent_id,
      client_order_id: request.client_order_id,
      instrument: entry.instrument,
      request: {
        client_order_id: request.client_order_id,
        instId: request.plan.instId,
        side: request.plan.side,
        order_type: request.plan.order_type,
        limit_price: request.plan.limit_price ?? undefined,
        quantity: request.plan.quantity,
        reference_price: entry.quote.price,
        matched_at: request.now,
        liquidity: 'taker',
      },
    };
    const execute = (): IntentSubmitAck => {
      const { order } = this.executor.execute(execution);
      return {
        status: 'accepted',
        order_state: order.state,
        filled_quantity: order.filled_quantity,
        exchange_order_id: order.exchange_order_id,
      };
    };
    return this.options.submit_local ? this.options.submit_local(execution, execute) : execute();
  }

  private budgetContext(occurredAt: string, requestId: string) {
    return { occurred_at: occurredAt, request_id: requestId, actor: 'strategy_a' };
  }

  private assessRisk(input: StrategyAEntryInput, plan: IntentOrderPlan, eventId: string) {
    const reject = (reason_code: OrderIntentReasonCode, detail: string) => {
      this.recordRiskRejection(input, reason_code, detail, eventId);
      return { kind: 'rejected' as const, rejection: { reason_code, detail } };
    };
    const saved = this.repository.getRiskState(this.scope);
    const normalized = normalizeHaltFlags(saved ? saved.halt_flags : this.options.initial_risk_state.halt_flags);
    if (normalized.kind === 'invalid' || !riskReference(input.request_id)) {
      return reject('unknown_state_reconcile_required', '风险状态或请求标识无法核对');
    }
    const locked = normalized.halt_flags === 'none' ? null
      : evaluateAccountRisk({ action: 'increase_risk', halt_flags: normalized.halt_flags });
    if (wasRiskChangeApplied(this.db, this.scope, input.request_id)) {
      return locked && !locked.allowed
        ? reject(locked.reason_code, locked.detail)
        : reject('unknown_state_reconcile_required', '该请求的风险状态变更已提交');
    }
    const unavailable = (reason: OrderIntentReasonCode, detail: string) => {
      if (locked && !locked.allowed) {
        this.cancelPendingEntries(input.now);
        return reject(locked.reason_code, locked.detail);
      }
      return reject(reason, detail);
    };
    const now = riskTime(input.now);
    if (!Number.isFinite(now) || (saved && !(riskTime(saved.updated_at) <= now))) {
      return unavailable('unknown_state_reconcile_required', '风险状态时点无法核对');
    }
    const ledger = this.readBudgetLedger();
    if (ledger.some(row => row.currency !== 'USDT' || !Number.isFinite(riskTime(row.occurred_at)) ||
        riskTime(row.occurred_at) > now || !riskDecimal(row.amount))) {
      return unavailable('unknown_state_reconcile_required', '风险账本时点或口径无法核对');
    }
    const { book, state } = this.loadBudget(input.now, input.request_id, undefined, ledger, saved);
    const budget = book.snapshot(this.scope);
    const baseInput = (snapshot: typeof budget) => ({
      day_budget: snapshot.allocation.day_budget.toString(), swing_budget: snapshot.allocation.swing_budget.toString(),
      equity_ex_unrealized: snapshot.capital_base.total.toString(),
    });
    const context = this.budgetContext(input.now, input.request_id);
    const port = this.options.risk_evidence;
    const checkpointAt = saved ? riskTime(saved.updated_at) : NaN;
    const anchors = resolveRiskAnchors({
      scope: this.scope, at: input.now, day_anchor: saved?.day_anchor, week_anchor: saved?.week_anchor,
      boundary: (scope, boundaryAt) => {
        if (saved && checkpointAt <= riskTime(boundaryAt)) {
          const checkpoint = this.replayBudget(saved, ledger.filter(row => riskTime(row.occurred_at) <= checkpointAt),
            context).snapshot(scope).capital_base;
          if (checkpoint.total.equals(Decimal.parse(saved.total_equity)) &&
              checkpoint.realized_pnl.equals(Decimal.parse(saved.realized_pnl)) &&
              checkpoint.net_deposit.subtract(checkpoint.net_withdrawal).equals(Decimal.parse(saved.net_deposit))) {
            const beforeBoundary = this.replayBudget(saved, ledger.filter(row => riskTime(row.occurred_at) < riskTime(boundaryAt)),
              context).snapshot(scope);
            return { ...scope, ...baseInput(beforeBoundary), at: boundaryAt, unit: 'USDT',
              source: 'risk_state_and_ledger', reference: new Date(checkpointAt).toISOString() };
          }
        }
        return port?.boundary(scope, boundaryAt) ?? null;
      },
    });
    if (!anchors.day || !anchors.week) {
      return unavailable('unknown_state_reconcile_required', '缺少可核对的上海日初或周初风险锚点');
    }
    const before = saved ?? { ...state, halt_flags: normalized.halt_flags, day_anchor: '', week_anchor: '' };
    const nextState = { ...state, halt_flags: normalized.halt_flags,
      day_anchor: JSON.stringify(anchors.day.anchor), week_anchor: JSON.stringify(anchors.week.anchor) };
    const anchorEvidence = ([['day', anchors.day], ['week', anchors.week]] as const)
      .flatMap(([period, result]) => result.changed ? [{ period, anchor: result.anchor, basis: result.evidence }] : []);
    const anchorChanges = anchorEvidence.map(evidence => ({ reason_code: null, evidence }));
    const positions = this.db.all<Pick<PositionRow, 'position_id' | 'instId' | 'ownership' | 'quote_ccy' | 'quantity'>>(
      `SELECT position_id, instId, ownership, quote_ccy, quantity FROM positions
        WHERE mode = ? AND account_id = ? AND state <> 'closed'`,
      [this.scope.mode, this.scope.account_id],
    );
    const verified = port && positions.every(position => position.quote_ccy === 'USDT' && riskDecimal(position.quantity)?.isPositive())
      ? verifyAccountRiskObservation({ scope: this.scope, at: input.now, instId: plan.instId, positions,
        max_age_ms: port.max_age_ms, snapshot: port.snapshot({ ...this.scope, at: input.now, instId: plan.instId, positions }) })
      : null;
    const lockedAmount = port?.lockedRisk(this.scope);
    const lockedRisk = lockedAmount === undefined || lockedAmount === null ? null : riskDecimal(lockedAmount);
    if (!verified || !lockedRisk?.isPositive()) {
      writeRiskChanges(this.db, this.scope, context, before, toRiskStateRow(this.scope, budget, nextState), anchorChanges);
      return !verified
        ? unavailable('risk_unknown_position', '风险快照缺失、过期或无法归属')
        : unavailable('risk_trading_disarmed', '缺少本次启用周期锁定的计划风险金额');
    }
    const pnlSince = (start: string) => ledger.filter(row => riskTime(row.occurred_at) >= riskTime(start) &&
      row.entry_type !== 'deposit' && row.entry_type !== 'withdrawal')
      .reduce((total, row) => total.add(Decimal.parse(row.amount)), verified.net_pnl).toString();
    const adjustedEquity = budget.capital_base.total.subtract(budget.capital_base.net_deposit)
      .add(budget.capital_base.net_withdrawal).add(verified.net_pnl);
    const highWater = riskDecimal(state.high_water);
    if (!highWater || highWater.isNegative()) {
      return unavailable('unknown_state_reconcile_required', '资金高水位无法核对');
    }
    const assessment = assessAccountHalt({
      at: input.now, halt_flags: normalized.halt_flags, locked_r: lockedRisk.toString(),
      high_water: highWater.toString(), adjusted_equity: adjustedEquity.toString(),
      day: { period: anchors.periods.day, opening_e: anchors.day.anchor.e, net_pnl: pnlSince(anchors.day.anchor.period_start) },
      week: { period: anchors.periods.week, opening_e: anchors.week.anchor.e, net_pnl: pnlSince(anchors.week.anchor.period_start) },
    });
    nextState.halt_flags = assessment.halt_flags;
    nextState.high_water = Decimal.max(highWater, adjustedEquity).toString();
    const changes = assessment.changes.length === 0 ? anchorChanges : assessment.changes.map((change, index) => ({
      reason_code: change.reason_code,
      evidence: { ...change, unit: 'USDT', locked_r: lockedRisk.toString(), sources: verified.sources,
        ...(index === 0 && anchorEvidence.length > 0 ? { anchors: anchorEvidence } : {}) },
    }));
    const row = toRiskStateRow(this.scope, budget, nextState);
    writeRiskChanges(this.db, this.scope, context, before, row, changes);
    if (assessment.halt_flags !== 'none') this.cancelPendingEntries(input.now);
    if (!changes.length && saved && row.high_water !== saved.high_water) this.repository.upsertRiskState(this.scope, row);
    const retained = this.intents.list().filter(intent => intent.occupancy_retained && intent.source === 'strategy_a');
    const unresolved = this.pendingOrders().some(order => order.reduce_only !== 1 &&
      !retained.some(intent => intent.client_intent_id === order.intent_id && intent.instId === order.instId));
    const entryRisk = evaluateAccountRisk({ action: 'increase_risk', halt_flags: assessment.halt_flags,
      risk_base: calculateAccountRiskBase(baseInput(budget)), planned_risk: plan.reserved_risk,
      position_risk: verified.position_risk,
      known_positions: !unresolved, pending_entry_risk: retained.map(intent => intent.occupied_risk) });
    return entryRisk.allowed ? { kind: 'accepted' as const, book, state: nextState } : reject(entryRisk.reason_code, entryRisk.detail);
  }

  private pendingOrders(): PendingEntryOrderRow[] {
    return listPendingEntryOrders(this.db, this.scope);
  }

  private cancelPendingEntries(now: string): void {
    for (const order of this.pendingOrders()) {
      if (order.reduce_only !== 0 || order.exchange_order_id !== null) continue;
      this.repository.updateOrder(this.scope, { ...order, state: 'canceled', updated_at: now });
      if (order.source === 'strategy_a') this.releaseAfterReconcile(this.intents.reconcile(order.intent_id, now).intent, now);
    }
  }

  private readBudgetLedger() {
    return this.db.all<TradeScope & LedgerEntryDraft>(
      `SELECT mode, account_id, entry_id, entry_type, amount, currency, instId, reference_id, occurred_at
         FROM ledger_entries WHERE mode = ? AND account_id = ? ORDER BY occurred_at, entry_id`,
      [this.scope.mode, this.scope.account_id],
    ).sort((left, right) => riskTime(left.occurred_at) - riskTime(right.occurred_at));
  }

  private replayBudget(saved: RiskStateRow | undefined, ledger: readonly (TradeScope & LedgerEntryDraft)[],
    context: ReturnType<StrategyAEntry['budgetContext']>) {
    const book = new CapitalBudgetBook(this.scope, saved === undefined ? this.options.capital : {
      initial_capital: saved.base_equity, reserve_ratio: saved.ratio,
    });
    for (const row of ledger) book.applyLedgerEntry(this.scope, row, context);
    return book;
  }

  private loadBudget(now: string, requestId: string, release?: SandboxReservation, ledger = this.readBudgetLedger(),
    saved = this.repository.getRiskState(this.scope)) {
    const context = this.budgetContext(now, requestId);
    const book = this.replayBudget(saved, ledger, context);
    if (saved !== undefined) {
      for (const bucket of ['day', 'swing'] satisfies BudgetBucket[]) {
        const savedAmount = Decimal.parse(bucket === 'day' ? saved.day_reserved : saved.swing_reserved);
        const amount = release?.bucket === bucket ? savedAmount.subtract(Decimal.parse(release.amount)) : savedAmount;
        book.commitOccupancy(this.scope, { ...context, bucket, amount: amount.toString(), source: 'order',
          commitment_id: `persisted_${bucket}`, reference_id: `risk_state_${bucket}` });
      }
    }
    return { book, state: { ...(saved ?? this.options.initial_risk_state), updated_at: now } };
  }

  private readReceipt(eventId: string): EntryReceipt | undefined {
    const row = this.db.get<{ after_state: string }>(
      `SELECT after_state FROM audit_events WHERE mode = ? AND account_id = ? AND event_id = ?`,
      [this.scope.mode, this.scope.account_id, eventId],
    );
    return row === undefined ? undefined : parseReceipt(row.after_state);
  }

  private recordReceipt(
    eventId: string,
    input: Pick<StrategyAEntryInput, 'now' | 'request_id'>,
    receipt: EntryReceipt,
    reason: string | null,
    outcomes?: SameCoinDecision['outcomes'],
  ) {
    this.repository.appendAuditEvent(this.scope, {
      event_id: eventId,
      occurred_at: input.now,
      actor: 'strategy_a',
      action: reason !== null || receipt.kind === 'display_only' ? 'risk.reject' : 'order_intent.submit',
      entity_type: 'order_intent',
      entity_id: receipt.kind === 'intent' ? receipt.client_intent_id : eventId,
      request_id: input.request_id,
      before_state: null,
      after_state: JSON.stringify(receipt),
      reason_code: reason,
      payload: outcomes === undefined ? null : JSON.stringify({ outcomes }),
    });
  }

  private recordRiskRejection(input: Pick<StrategyAEntryInput, 'now' | 'request_id'>, reason: string | null,
    detail: string, eventId: string): void {
    this.repository.appendAuditEvent(this.scope, {
      event_id: `${eventId}:risk.reject`,
      occurred_at: input.now,
      actor: 'strategy_a',
      action: 'risk.reject',
      entity_type: 'risk_state',
      entity_id: `${this.scope.mode}:${this.scope.account_id}`,
      request_id: input.request_id,
      before_state: null,
      after_state: null,
      reason_code: reason,
      payload: JSON.stringify({ detail }),
    });
  }

  private releaseAfterReconcile(intent: OrderIntentResumeReport['intent'], now: string) {
    if (intent.source !== 'strategy_a' || intent.trigger_close_at === null) return;
    const eventId = `evt_a_entry:${deriveBaseCcy(intent.instId)}:${Date.parse(intent.trigger_close_at)}`;
    const receipt = this.readReceipt(eventId);
    if (receipt?.kind === 'intent' && receipt.client_intent_id === intent.client_intent_id) {
      this.releaseIfNoExposure(receipt, eventId, now);
    }
  }

  private releaseIfNoExposure(receipt: Extract<EntryReceipt, { kind: 'intent' }>, eventId: string, now: string) {
    if (receipt.reservation === null) return;
    const intent = this.intents.get(receipt.client_intent_id);
    if (intent === undefined || !isResolvedState(intent.state) || intent.exposure_handover || intent.occupancy_retained) return;
    const releaseId = `${eventId}:released`;
    if (this.readReceipt(releaseId) !== undefined) return;
    const { book, state } = this.loadBudget(now, intent.request_id, receipt.reservation);
    const budget = book.snapshot(this.scope);
    this.db.run(`UPDATE risk_state SET day_reserved = ?, swing_reserved = ?, total_equity = ?, realized_pnl = ?,
      net_deposit = ? WHERE mode = ? AND account_id = ?`,
    [budget.occupancy.day_occupied.toString(), budget.occupancy.swing_occupied.toString(),
      budget.capital_base.total.toString(), budget.capital_base.realized_pnl.toString(),
      budget.capital_base.net_deposit.subtract(budget.capital_base.net_withdrawal).toString(), this.scope.mode, this.scope.account_id]);
    this.recordReceipt(releaseId, { now, request_id: intent.request_id }, { ...receipt, reservation: null }, null);
  }
}
