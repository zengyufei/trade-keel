/**
 * 策略 B v0.1 入场接线（REQ-T4-04 / FN-5.6，#58 契约 v1）。
 *
 * 结构镜像 `StrategyAEntry`，但只负责「策略 B 这一侧」：
 *
 * - 入场前先读唯一自动开仓所有者，非 `strategy_b` 只返回 `display_only`，零副作用；
 * - 复用 A 已用的同一批函数：同币占用、`admitStrategyIntent` 准入、账户风险链、
 *   `CapitalBudgetBook`、`checkBudgetAvailability`、同一 `risk_state` 行；
 * - B v0.1 固定使用 `swing` 桶，不新建独立账本 / 独立额度 / 第二套阈值；
 * - 订单 / 持仓归属靠 `source='strategy_b'` 与 `strategy_version='B-v0.1'`，不改表结构；
 * - 只提交本地沙盘撮合，`submit_local` 注入点与 A 对齐。
 *
 * 所有拒绝 `reason_code` 只取契约 G-03 既有领域码；显示态原因只出现在回执 / trace。
 */

import {
  CapitalBudgetBook,
  checkBudgetAvailability,
  toRiskStateRow,
  type BudgetBucket,
  type BudgetSnapshot,
  type CapitalBudgetOptions,
  type RiskStateRiskFields,
} from './capital-budget';
import { Decimal } from './decimal';
import {
  assessAccountHalt,
  calculateAccountRiskBase,
  evaluateAccountRisk,
  normalizeHaltFlags,
  riskReference,
  riskTime,
} from './account-risk';
import {
  resolveRiskAnchors,
  riskDecimal,
  verifyAccountRiskObservation,
  type StrategyRiskEvidencePort,
} from './account-risk-input';
import { wasRiskChangeApplied, writeRiskChanges } from './account-risk-state';
import { AutoOpenOwnerStore, type AutoOpenOwner } from './auto-open-owner';
import { TradeError } from './errors';
import {
  ADMISSION_CONFIG_VERSION,
  ADMISSION_SNAPSHOT_SCHEMA_VERSION,
  ADMISSION_SNAPSHOT_SOURCE,
  admitStrategyIntent,
  createRepositoryAdmissionSink,
  type AdmissionIntent,
  type AdmissionProtectionCoverageFact,
  type AdmissionPositionFact,
  type AdmissionSnapshot,
  type IntentAdmissionContext,
} from './intent-admission';
import type { LedgerEntryDraft } from './ledger';
import { makeScope, type TradeScope } from './modes';
import {
  assertTimestamp,
  isResolvedState,
  makeClientIntentId,
  OrderIntentManager,
  OrderIntentStore,
  type IntentOrderPlan,
  type IntentSubmitAck,
  type IntentSubmitRequest,
  type OrderIntentReasonCode,
  type OrderIntentReportInput,
  type OrderIntentResumeReport,
} from './order-intent';
import { TradingArmGate } from './recovery';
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
  deriveBaseCcy,
  deriveProduct,
  readSameCoinOccupancy,
  type SameCoinAttribution,
  type SameCoinDecisionReason,
  type SameCoinOccupancy,
} from './same-coin-priority';
import { STRATEGY_B_RULE_VERSION } from './strategy-b-params';

/** 策略 B 一次触发信号的入场计划（桶固定 `swing`）。 */
export interface SandboxBEntryPlan {
  readonly instrument: SandboxInstrument;
  readonly product: 'spot' | 'perp';
  readonly direction: 'long' | 'short';
  readonly close_price: string;
  readonly quote: { readonly price: string; readonly observed_at: string };
  readonly sizing: EntrySizingSuccess;
  readonly bucket: BudgetBucket;
}

export interface StrategyBEntryInput extends SandboxBEntryPlan {
  readonly trigger_close_at: string;
  readonly now: string;
  readonly request_id: string;
  readonly intent_suffix: string;
}

export type StrategyBEntryResult =
  | { readonly kind: 'display_only'; readonly reason: string }
  | StrategyBEntryEvidence;

export interface StrategyBEntryEvidence extends OrderIntentResumeReport {
  readonly kind: 'intent';
  readonly order: OrderRow | null;
  readonly fills: readonly FillRow[];
}

export interface StrategyBEntryOptions {
  readonly capital?: Pick<CapitalBudgetOptions, 'initial_capital' | 'reserve_ratio'>;
  readonly initial_risk_state: Omit<RiskStateRiskFields, 'updated_at'>;
  readonly risk_evidence?: StrategyRiskEvidencePort;
  /** 武装闸门；缺省为未武装（fail closed）。 */
  readonly arm_gate?: TradingArmGate;
  /** 可装饰本地执行器以模拟回报丢失。生产缺省使用 SandboxExecutor。 */
  readonly submit_local?: (input: SandboxExecutionInput, execute: () => IntentSubmitAck) => IntentSubmitAck;
  /** 时间禁入门禁（#38 G-03）：必填，编译层强制接线。 */
  readonly time_gate: (now: string) => TimeGateResult;
}

type BEntryReceipt =
  | { readonly kind: 'display_only'; readonly reason: string }
  | { readonly kind: 'intent'; readonly client_intent_id: string; readonly reservation: BReservation | null };

interface BReservation {
  readonly bucket: BudgetBucket;
  readonly amount: string;
}

function parseReservation(value: unknown): BReservation | null {
  if (value === null) return null;
  if (typeof value !== 'object' || !('bucket' in value) || !('amount' in value) ||
      (value.bucket !== 'day' && value.bucket !== 'swing') || typeof value.amount !== 'string' ||
      !Decimal.parse(value.amount).isPositive()) {
    throw new TradeError('trade_invalid_argument', '持久化入场预留无效', {});
  }
  return { bucket: value.bucket, amount: value.amount };
}

function parseReceipt(text: string): BEntryReceipt {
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

/** 同币占用归属 → 既有同币码；仅引用既有码，不新增。 */
function occupancyReason(occupancy: SameCoinOccupancy): SameCoinDecisionReason | null {
  if (!occupancy.occupied) return null;
  const position = occupancy.positions[0];
  if (position !== undefined) {
    return reasonForAttribution(position.attribution, 'position');
  }
  const intent = occupancy.intents[0];
  if (intent !== undefined) {
    return reasonForAttribution(intent.attribution, 'intent');
  }
  return null;
}

function reasonForAttribution(
  attribution: SameCoinAttribution,
  kind: 'position' | 'intent',
): SameCoinDecisionReason {
  if (attribution === 'manual') {
    return kind === 'position' ? 'occupied_by_manual_position' : 'occupied_by_manual_order';
  }
  if (attribution === 'external') {
    return kind === 'position' ? 'occupied_by_external_position' : 'occupied_by_external_order';
  }
  if (attribution === 'strategy_a' || attribution === 'strategy_b') {
    return kind === 'position' ? 'occupied_by_position' : 'occupied_by_intent';
  }
  return 'occupied_by_unknown_attribution';
}

interface AdmissionFacts {
  readonly snapshot: AdmissionSnapshot;
  readonly budget: BudgetSnapshot;
  readonly context: IntentAdmissionContext;
}

export class StrategyBEntry {
  private readonly scope: TradeScope;
  private readonly store: OrderIntentStore;
  private readonly repository: TradeRepository;
  private readonly executor: SandboxExecutor;
  private readonly intents: OrderIntentManager;
  private readonly owner: AutoOpenOwnerStore;
  private readonly armGate: TradingArmGate;
  private readonly timeGate: (now: string) => TimeGateResult;

  constructor(
    private readonly db: TradeTransactionalPort,
    scope: TradeScope,
    private readonly options: StrategyBEntryOptions,
  ) {
    if (scope.mode !== 'sandbox') {
      throw new TradeError('trade_mode_not_executable', '策略 B 入场接线仅支持本地沙盘', {});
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
    this.armGate = options.arm_gate ?? new TradingArmGate(this.scope);
    this.timeGate = options.time_gate;
  }

  /** 当前解析到的自动开仓所有者（展示与 trace 用，不参与判定）。 */
  currentOwner(): AutoOpenOwner {
    return this.owner.resolve();
  }

  enter(input: StrategyBEntryInput): StrategyBEntryResult {
    assertTimestamp(input.trigger_close_at, 'trigger_close_at');
    assertTimestamp(input.now, 'now');
    const closeMs = Date.parse(input.trigger_close_at);
    const base = input.instrument.base_ccy.trim().toUpperCase();
    if (Date.parse(input.now) < closeMs || base === '' ||
        typeof input.request_id !== 'string' || !input.request_id.trim()) {
      throw new TradeError('trade_invalid_argument', '入场收盘时间、基础币或请求标识无效', {});
    }
    const eventId = `evt_b_entry:${base}:${closeMs}`;
    const attempt = this.db.writeTransaction(() => {
      const previous = this.readReceipt(eventId);
      if (previous !== undefined) return { receipt: previous };

      // 唯一自动开仓所有者：非 strategy_b 时只展示，零意图 / 零订单 / 零账本变更。
      if (this.owner.resolve() !== 'strategy_b') {
        const receipt: BEntryReceipt = { kind: 'display_only', reason: 'auto_open_owner_not_strategy_b' };
        this.recordReceipt(eventId, input, receipt, null);
        return { receipt };
      }

      // #38 G-03：时间禁入门禁插在 owner 闸之后、同币占用之前；阻断只展示并撤未成交入场单。
      const gate = this.timeGate(input.now);
      if (gate.blocked) {
        this.cancelPendingEntries(input.now);
        const receipt: BEntryReceipt = { kind: 'display_only', reason: gate.reason };
        this.recordReceipt(eventId, input, receipt, gate.domain_code);
        return { receipt };
      }

      const occupancy = readSameCoinOccupancy(this.db, this.scope, base);
      const blocked = occupancyReason(occupancy);
      if (blocked !== null) {
        const receipt: BEntryReceipt = { kind: 'display_only', reason: blocked };
        this.recordReceipt(eventId, input, receipt, null);
        return { receipt };
      }

      const plan = this.orderPlan(input, new Date(closeMs).toISOString());
      const clientIntentId = makeClientIntentId(this.scope, input.intent_suffix);
      if (this.intents.get(clientIntentId) !== undefined) {
        throw new TradeError('trade_duplicate_id', '新收盘触发须使用未被占用的意图后缀', {});
      }
      const manager = new OrderIntentManager(this.store, {
        submit: { submit: request => this.submitLocal(request, input) },
      });
      let reservation: BReservation | null = null;
      const prepared = manager.prepareSubmission({
        scope: this.scope,
        client_intent_id: clientIntentId,
        request_id: input.request_id,
        source: 'strategy_b',
        strategy_version: STRATEGY_B_RULE_VERSION,
        plan,
        now: input.now,
      }, () => {
        const quoteRejection = this.checkQuote(input, plan);
        if (quoteRejection !== null) return quoteRejection;

        const breakdown = input.sizing.budget_breakdown;
        const perUnit = Decimal.max(
          Decimal.parse(breakdown.sub_budget_occupancy_per_unit),
          Decimal.parse(breakdown.available_balance_requirement_per_unit),
        );
        const amount = perUnit.multiply(Decimal.parse(plan.quantity)).roundToScale(8, 'ceil');
        if (!amount.isPositive()) {
          throw new TradeError('trade_invalid_argument', '尺寸结果缺少正数预留金额', {});
        }
        const candidate: { bucket: BudgetBucket; amount: string } = { bucket: 'swing', amount: amount.toString() };

        // 准入闸门：与 A/B/手动共用同一判定入口（授权 / 时间窗 / 预算 / 武装 / 阈值 / 保护覆盖）。
        const admission = this.admit(input, plan, candidate, clientIntentId);
        if (admission !== null) return admission;

        const risk = this.assessRisk(input, plan, eventId);
        if (risk.kind === 'rejected') return risk.rejection;
        const { book, state } = risk;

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
      const receipt: BEntryReceipt = { kind: 'intent', client_intent_id: clientIntentId, reservation };
      this.recordReceipt(eventId, input, receipt,
        prepared.kind === 'finished' ? prepared.result.reason_code : null);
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

  resume(clientIntentId: string): StrategyBEntryEvidence {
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

  private orderPlan(input: StrategyBEntryInput, closeAt: string): IntentOrderPlan {
    const { instrument, sizing, product, direction } = input;
    if (instrument.base_ccy.trim().toUpperCase() !== deriveBaseCcy(instrument.instId) ||
        instrument.quote_ccy !== 'USDT' || deriveProduct(instrument.instId) !== product ||
        sizing.ok !== true || sizing.product !== product || sizing.side !== direction ||
        !Decimal.parse(sizing.quantity).isPositive() || !Decimal.parse(sizing.planned_risk).isPositive()) {
      throw new TradeError('trade_invalid_argument', '已触发信号与已核准的尺寸或标的不一致', {});
    }
    const close = Decimal.parse(input.close_price);
    const tick = Decimal.parse(instrument.tick_size);
    const isLong = direction === 'long';
    const limit = isLong ? buildBuyLimitPrice(close, tick) : buildSellLimitPrice(close, tick);
    return {
      instId: instrument.instId,
      side: isLong ? 'buy' : 'sell',
      order_type: 'limit',
      limit_price: limit.toString(),
      quantity: sizing.quantity,
      reduce_only: false,
      reserved_risk: sizing.planned_risk,
      trigger_close_at: closeAt,
    };
  }

  private checkQuote(input: StrategyBEntryInput, plan: IntentOrderPlan):
    { reason_code: OrderIntentReasonCode; detail: string } | null {
    assertTimestamp(input.quote.observed_at, 'quote.observed_at');
    const age = Date.parse(input.now) - Date.parse(input.quote.observed_at);
    if (age < 0 || age > 2000) {
      return { reason_code: 'stale_market_data', detail: '可成交报价超过新鲜度上限' };
    }
    const price = Decimal.parse(input.quote.price);
    const limit = Decimal.parse(plan.limit_price ?? '0');
    const stop = Decimal.parse(input.sizing.stop_price);
    if (!price.isPositive() || (plan.side === 'buy'
      ? price.compare(stop) <= 0 || price.compare(limit) > 0
      : price.compare(stop) >= 0 || price.compare(limit) < 0)) {
      return { reason_code: 'exchange_rejected', detail: '可成交报价越过限价或初始止损' };
    }
    return null;
  }

  /**
   * 准入闸门：构造合成快照 + 上下文，走 `admitStrategyIntent(..., 'strategy_b', ...)`。
   *
   * 拒绝时返回既有领域码；通过返回 `null`。判定只读，写库由后续风险链与预算占用完成。
   */
  private admit(
    input: StrategyBEntryInput,
    plan: IntentOrderPlan,
    candidate: { bucket: BudgetBucket; amount: string },
    clientIntentId: string,
  ): { reason_code: OrderIntentReasonCode; detail: string } | null {
    const facts = this.admissionFacts(input, plan);
    const intent: Omit<AdmissionIntent, 'source'> = {
      intent_id: clientIntentId,
      kind: 'place',
      instId: plan.instId,
      side: plan.side === 'sell' ? 'sell' : 'buy',
      order_type: plan.order_type,
      quantity: plan.quantity,
      reduce_only: plan.reduce_only,
      reserved_risk: plan.reserved_risk,
      budget: { bucket: candidate.bucket, amount: candidate.amount },
      correlation_id: input.request_id,
    };
    const decision = admitStrategyIntent(intent, 'strategy_b', facts.snapshot, facts.context);
    return decision.result === 'rejected'
      ? { reason_code: decision.reason_code as OrderIntentReasonCode, detail: decision.safe_reason }
      : null;
  }

  private admissionFacts(input: StrategyBEntryInput, plan: IntentOrderPlan): AdmissionFacts {
    const saved = this.repository.getRiskState(this.scope);
    const normalized = normalizeHaltFlags(saved ? saved.halt_flags : this.options.initial_risk_state.halt_flags);
    const haltFlags = normalized.kind === 'valid' ? normalized.halt_flags : null;

    const positions = this.db.all<Pick<PositionRow, 'position_id' | 'instId' | 'ownership' | 'direction' | 'quantity' | 'quote_ccy'>>(
      `SELECT position_id, instId, ownership, direction, quantity, quote_ccy FROM positions
        WHERE mode = ? AND account_id = ? AND state <> 'closed'`,
      [this.scope.mode, this.scope.account_id],
    );
    const observation = positions.length === 0 ? null
      : this.options.risk_evidence?.snapshot({ ...this.scope, at: input.now, instId: plan.instId, positions }) ?? null;
    const positionFacts = this.admissionPositions(positions, observation);

    const retained = this.intents.list().filter(intent => intent.occupancy_retained && intent.source === 'strategy_b');
    const { book } = this.loadBudget(input.now, input.request_id, undefined, this.readBudgetLedger(), saved);
    const budget = book.snapshot(this.scope);
    const context: IntentAdmissionContext = {
      scope: this.scope,
      now: input.now,
      actor: 'strategy_b',
      budget,
      allowlist: this.store.authorization,
      sink: createRepositoryAdmissionSink(this.repository, this.scope),
    };
    const snapshot: AdmissionSnapshot = {
      source: ADMISSION_SNAPSHOT_SOURCE,
      schema_version: ADMISSION_SNAPSHOT_SCHEMA_VERSION,
      as_of: input.now,
      account: haltFlags === null
        ? { state: 'unknown', value: null }
        : { state: 'known', value: { halt_flags: haltFlags } },
      positions: positionFacts,
      pending_entries: { state: 'known', value: retained.map(intent => intent.occupied_risk) },
      config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: this.armGate.isArmed } },
      protection_coverage: this.protectionCoverage(positions),
    };
    return { snapshot, budget, context };
  }

  private admissionPositions(
    positions: readonly Pick<PositionRow, 'position_id' | 'instId' | 'ownership' | 'direction' | 'quantity'>[],
    observation: ReturnType<NonNullable<StrategyRiskEvidencePort['snapshot']>> | null,
  ): AdmissionSnapshot['positions'] {
    if (positions.length === 0) return { state: 'known', value: [] };
    if (observation === null) return { state: 'unknown', value: null };
    const stopRisk = new Map<string, string>();
    for (const product of observation.products) {
      for (const item of product.positions) stopRisk.set(item.position_id, item.stop_risk);
    }
    const facts: AdmissionPositionFact[] = [];
    for (const position of positions) {
      const stop = stopRisk.get(position.position_id);
      if (stop === undefined || (position.ownership !== 'strategy' && position.ownership !== 'external')) {
        return { state: 'unknown', value: null };
      }
      facts.push({
        instId: position.instId,
        side: position.direction === 'short' ? 'short' : 'long',
        quantity: position.quantity,
        stop_risk: stop,
        ownership: position.ownership,
      });
    }
    return { state: 'known', value: facts };
  }

  private protectionCoverage(
    positions: readonly Pick<PositionRow, 'position_id' | 'instId' | 'ownership' | 'quantity'>[],
  ): AdmissionSnapshot['protection_coverage'] {
    const strategyPositions = positions.filter(position => position.ownership === 'strategy');
    if (strategyPositions.length === 0) return { state: 'known', value: [] };
    const rows = this.db.all<{ position_id: string; quantity: string }>(
      `SELECT position_id, quantity FROM protections
        WHERE mode = ? AND account_id = ? AND kind = 'stop_loss' AND state = 'active'
        ORDER BY updated_at ASC`,
      [this.scope.mode, this.scope.account_id],
    );
    const covered = new Map<string, string>();
    for (const row of rows) covered.set(row.position_id, row.quantity);
    const facts: AdmissionProtectionCoverageFact[] = strategyPositions.map(position => ({
      instId: position.instId,
      filled_quantity: position.quantity,
      covered_quantity: covered.get(position.position_id) ?? '0',
    }));
    return { state: 'known', value: facts };
  }

  private submitLocal(request: IntentSubmitRequest, input: StrategyBEntryInput): IntentSubmitAck {
    const execution: SandboxExecutionInput = {
      scope: request.scope,
      intent_id: request.client_intent_id,
      client_order_id: request.client_order_id,
      instrument: input.instrument,
      intentSource: 'strategy_b',
      request: {
        client_order_id: request.client_order_id,
        instId: request.plan.instId,
        side: request.plan.side,
        order_type: request.plan.order_type,
        limit_price: request.plan.limit_price ?? undefined,
        quantity: request.plan.quantity,
        reference_price: input.quote.price,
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
    return { occurred_at: occurredAt, request_id: requestId, actor: 'strategy_b' };
  }

  private assessRisk(input: StrategyBEntryInput, plan: IntentOrderPlan, eventId: string) {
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
    const retained = this.intents.list().filter(intent => intent.occupancy_retained && intent.source === 'strategy_b');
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
      if (order.source === 'strategy_b') this.releaseAfterReconcile(this.intents.reconcile(order.intent_id, now).intent, now);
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
    context: ReturnType<StrategyBEntry['budgetContext']>) {
    const book = new CapitalBudgetBook(this.scope, saved === undefined ? this.options.capital : {
      initial_capital: saved.base_equity, reserve_ratio: saved.ratio,
    });
    for (const row of ledger) book.applyLedgerEntry(this.scope, row, context);
    return book;
  }

  private loadBudget(now: string, requestId: string, release?: BReservation, ledger = this.readBudgetLedger(),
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

  private readReceipt(eventId: string): BEntryReceipt | undefined {
    const row = this.db.get<{ after_state: string }>(
      `SELECT after_state FROM audit_events WHERE mode = ? AND account_id = ? AND event_id = ?`,
      [this.scope.mode, this.scope.account_id, eventId],
    );
    return row === undefined ? undefined : parseReceipt(row.after_state);
  }

  private recordReceipt(
    eventId: string,
    input: Pick<StrategyBEntryInput, 'now' | 'request_id'>,
    receipt: BEntryReceipt,
    reason: string | null,
  ) {
    this.repository.appendAuditEvent(this.scope, {
      event_id: eventId,
      occurred_at: input.now,
      actor: 'strategy_b',
      action: reason !== null || receipt.kind === 'display_only' ? 'risk.reject' : 'order_intent.submit',
      entity_type: 'order_intent',
      entity_id: receipt.kind === 'intent' ? receipt.client_intent_id : eventId,
      request_id: input.request_id,
      before_state: null,
      after_state: JSON.stringify(receipt),
      reason_code: reason,
      payload: null,
    });
  }

  private recordRiskRejection(input: Pick<StrategyBEntryInput, 'now' | 'request_id'>, reason: string | null,
    detail: string, eventId: string): void {
    this.repository.appendAuditEvent(this.scope, {
      event_id: `${eventId}:risk.reject`,
      occurred_at: input.now,
      actor: 'strategy_b',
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
    if (intent.source !== 'strategy_b' || intent.trigger_close_at === null) return;
    const eventId = `evt_b_entry:${intent.instId.split('-')[0]?.trim().toUpperCase()}:${Date.parse(intent.trigger_close_at)}`;
    const receipt = this.readReceipt(eventId);
    if (receipt?.kind === 'intent' && receipt.client_intent_id === intent.client_intent_id) {
      this.releaseIfNoExposure(receipt, eventId, now);
    }
  }

  private releaseIfNoExposure(receipt: Extract<BEntryReceipt, { kind: 'intent' }>, eventId: string, now: string) {
    if (receipt.reservation === null) return;
    const intent = this.intents.get(receipt.client_intent_id);
    if (intent === undefined || !isResolvedState(intent.state) ||
        intent.exposure_handover || intent.occupancy_retained) return;
    const releaseId = `${eventId}:released`;
    if (this.readReceipt(releaseId) !== undefined) return;
    const { book } = this.loadBudget(now, intent.request_id, receipt.reservation);
    const budget = book.snapshot(this.scope);
    this.db.run(`UPDATE risk_state SET day_reserved = ?, swing_reserved = ?, total_equity = ?, realized_pnl = ?,
      net_deposit = ? WHERE mode = ? AND account_id = ?`,
    [budget.occupancy.day_occupied.toString(), budget.occupancy.swing_occupied.toString(),
      budget.capital_base.total.toString(), budget.capital_base.realized_pnl.toString(),
      budget.capital_base.net_deposit.subtract(budget.capital_base.net_withdrawal).toString(), this.scope.mode, this.scope.account_id]);
    this.recordReceipt(releaseId, { now, request_id: intent.request_id }, { ...receipt, reservation: null }, null);
  }
}
