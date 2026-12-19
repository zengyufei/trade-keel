/**
 * 重启恢复与对账闭环（REQ-T2-15；契约 §6、§7、§8「重启恢复」、§9.2.2）。
 *
 * 输入是**已打开的本机状态库**。契约 §1 规定 `src/trade` 是纯 TypeScript、
 * 不得 import 存储层，因此本模块用**结构端口**（`TradeSqlPort`）描述该库，
 * 由主进程把已打开库的 SQL 能力注入进来。
 *
 * 三条硬纪律：
 *
 * 1. **未知只认被破坏的不变量**：`new` / `open` 订单尚无成交、部分成交待继续、
 *    保护 `pending` 未确认、退出计划未完成 —— 这些都是**正常中间态**，只报告、
 *    不标 `unknown_state_reconcile_required`。只有下面六条不变量被破坏才算未知。
 * 2. **退出计划只读**：本模块只报告「退出计划缺失 / 未完成」，不改写退出计划、
 *    不实现退出顺序（顺序归后续票）。
 * 3. **恢复完成 ≠ 开仓权限恢复**：对账闭环结束后 `armed = false`，新增风险一律被拒，
 *    原因码 `risk_trading_disarmed`（契约 §9.2.2）。本票**不实现自动恢复开仓**，
 *    只留闸门与显式 `arm`。
 *
 * 本模块**只读**：不写库、不发订单、不读环境变量、不联网。
 */

import { Decimal } from './decimal';
import { haltRejection, normalizeHaltFlags, type RiskReason } from './account-risk';
import {
  PROTECTION_KINDS,
  assessProtection,
  createSqlProtectionEvidence,
  reconcileFills,
  replayFills,
  type FillEvidence,
  type ProtectionCoverage,
  type ProtectionKind,
  type ProtectionState,
} from './protection';
import type { TradeScope } from './modes';
import type { EntrySizingOutcome } from './sizing';
import type {
  ExitPlanRow,
  FillRow,
  LedgerEntryRow,
  OrderRow,
  PositionRow,
  ProtectionRow,
  RiskStateRow,
  TradeSqlPort,
} from './repository';

// ------------------------------------------------------------------ 未知规则

/** 六条被破坏的不变量（README 有逐条表格）。 */
export type RecoveryUnknownRule = 1 | 2 | 3 | 4 | 5 | 6;

/** 唯一的未知领域码（契约 §9.2 执行组）。 */
export type RecoveryUnknownReasonCode = 'unknown_state_reconcile_required';

export interface RecoveryUnknown {
  readonly rule: RecoveryUnknownRule;
  readonly reason_code: RecoveryUnknownReasonCode;
  /** 涉及的实体标识（订单 / 持仓 / 保护 / 账本）。 */
  readonly entity: string;
  /** 触发条件的人类可读描述（不含价格、数量等口径数值）。 */
  readonly detail: string;
}

// ------------------------------------------------------------------ 报告结构

/** 正常中间态的报告标签（不是原因码）。 */
export type RecoveryPendingNote =
  | 'entry_order_not_final'
  | 'partial_fill_remaining'
  | 'protection_not_confirmed_yet'
  | 'protection_row_absent'
  | 'exit_plan_missing'
  | 'exit_plan_incomplete'
  | 'rule_2_requires_confirmed_fills';

export interface RecoveryProtectionReport {
  readonly kind: ProtectionKind;
  readonly protection_id: string;
  readonly state: ProtectionState;
  readonly coverage: ProtectionCoverage;
  readonly reason_code: 'protection_unconfirmed' | null;
}

export interface RecoveryExitPlanReport {
  readonly present: boolean;
  readonly exit_plan_id: string | null;
  readonly state: string | null;
}

export interface RecoveryPositionReport {
  readonly position_id: string;
  readonly inst_id: string;
  readonly ownership: string;
  readonly direction: 'long' | 'short';
  readonly state: string;
  /** 持仓数量（库里的口径）。 */
  readonly quantity: string;
  /** 已对清成交回放出的净可平数量。 */
  readonly net_quantity: string;
  /** 净可平数量 `Q0` 是否已锁定（全部入场回报对账完成）。 */
  readonly q0_locked: boolean;
  /** 开仓轮次序号（保护标识的输入之一）。 */
  readonly entry_epoch: number;
  /** 已对清成交量（保护可覆盖的上限）。 */
  readonly filled_quantity: string;
  /** 止损口径的已覆盖数量。 */
  readonly covered_quantity: string;
  /** 止损口径的缺口。 */
  readonly uncovered_quantity: string;
  readonly protections: readonly RecoveryProtectionReport[];
  readonly exit_plan: RecoveryExitPlanReport;
  /** 正常中间态（只报告，不标未知）。 */
  readonly pending: readonly RecoveryPendingNote[];
  readonly unknowns: readonly RecoveryUnknown[];
  /** 由调用方提供的 `planEntry` 结果（原样消费，不重算）。 */
  readonly planned_risk: string | null;
  readonly planned_quantity: string | null;
  readonly binding_constraint: string | null;
}

export interface RecoveryOrderReport {
  readonly client_order_id: string;
  readonly inst_id: string;
  readonly side: string;
  readonly state: string;
  readonly quantity: string;
  readonly filled_quantity: string;
  /** 该订单已记录的成交量合计。 */
  readonly recorded_quantity: string;
  readonly reconciled: boolean;
}

export interface RecoveryLedgerReport {
  readonly realized_pnl: string;
  /** 手续费合计（绝对值口径）。 */
  readonly fee_total: string;
  readonly funding_fee_total: string;
  readonly deposit_total: string;
  readonly withdrawal_total: string;
  readonly net: string;
  /** 成交表里的费用合计（用于与账本核对）。 */
  readonly fill_fee_total: string;
}

export interface RecoveryBudgetReport {
  readonly base_equity: string | null;
  readonly ratio: string | null;
  readonly total_equity: string | null;
  readonly day_reserved: string | null;
  readonly swing_reserved: string | null;
  readonly halt_flags: string | null;
  readonly halt_state_invalid?: true;
  /** 来自调用方提供的 `planEntry` 结果的计划风险合计（不重算）。 */
  readonly planned_risk_total: string;
  readonly planned_risk_by_position: readonly {
    readonly position_id: string;
    readonly quantity: string;
    readonly planned_risk: string;
    readonly binding_constraint: string;
  }[];
}

/** 闸门原因码：三者不得互相顶替（契约 §9.2.2）。 */
export type RecoveryGateReasonCode =
  | 'unknown_state_reconcile_required'
  | 'protection_unconfirmed'
  | 'risk_trading_disarmed'
  | RiskReason;

export interface RecoveryReport {
  readonly mode: string;
  readonly account_id: string;
  readonly positions: readonly RecoveryPositionReport[];
  readonly orders: readonly RecoveryOrderReport[];
  readonly ledger: RecoveryLedgerReport;
  readonly budget: RecoveryBudgetReport;
  readonly unknowns: readonly RecoveryUnknown[];
  readonly unknown_state: boolean;
  /** 恢复完成后新增风险仍然关闭（契约 §9.2.2）。 */
  readonly new_risk_allowed: false;
  readonly new_risk_reason_code: RecoveryGateReasonCode;
  readonly max_uncovered_quantity: string;
}

// ------------------------------------------------------------------ 输入结构

export interface SizingPlanInput {
  readonly position_id: string;
  /** #37 的 `planEntry` 结果；本模块只消费，不重算数量或风险额。 */
  readonly outcome: EntrySizingOutcome;
}

/**
 * **快照已确认成交**证据（#61 demo-sync 口径）：规则 2 的唯一判据来源。
 *
 * 证据**可用性**显式表达，#40 不从「数组是否为空 / 是否存在」猜测：
 * - `available: false` → **未取得完整已确认证据**（例如 #61 在闸门 1~3 早退）：
 *   只报边界 `rule_2_requires_confirmed_fills`，**不产出规则 2 的未知结论**，
 *   也不得出相反结论（不得声称「有成交」）。
 * - `available: true` → 证据完整（`fills` 可为空 = 已确认无成交）：按集合判定规则 2。
 */
export type RecoveryConfirmedEvidence =
  | { readonly available: false }
  | { readonly available: true; readonly fills: readonly FillEvidence[] };

export interface RecoveryOptions {
  /** 各持仓的尺寸结果；缺省时预算占用里的计划风险为空。 */
  readonly sizing_plans?: readonly SizingPlanInput[];
  /**
   * 规则 2 的判据来源（契约补充说明 v1.2 ①）。
   *
   * 缺省 = 未取得完整已确认快照证据（与 `available: false` 同义）：此时**不得**
   * 据本地成交表为空判缺成交，只报边界 pending，不产出规则 2 的未知结论。
   */
  readonly confirmed_evidence?: RecoveryConfirmedEvidence;
}

// ------------------------------------------------------------------ SQL 读取

const POSITION_COLUMNS =
  'mode, account_id, position_id, instId, base_ccy, quote_ccy, ownership, direction, state, quantity, average_entry_price, realized_pnl, margin, leverage, opened_at, updated_at';
const EXIT_PLAN_COLUMNS =
  'mode, account_id, exit_plan_id, position_id, state, target_price, planned_fraction, time_limit_at, created_at, updated_at';
const LEDGER_COLUMNS =
  'mode, account_id, entry_id, entry_type, amount, currency, instId, reference_id, occurred_at, created_at';
const RISK_STATE_COLUMNS =
  'mode, account_id, base_equity, ratio, total_equity, realized_pnl, net_deposit, day_reserved, swing_reserved, day_anchor, week_anchor, high_water, halt_flags, updated_at';

function readRows<T>(database: TradeSqlPort, sql: string, scope: TradeScope): T[] {
  return database.all<T>(sql, [scope.mode, scope.account_id]);
}

// ------------------------------------------------------------------ 对账主体

/**
 * 从库里重建 `(mode, account_id)` 的执行状态，产出结构化对账报告。
 *
 * 同一份证据重复调用必然得到**逐字节一致**的报告：报告里没有任何内部生成的
 * 时间戳或随机量。
 */
export function recoverAfterRestart(
  database: TradeSqlPort,
  scope: TradeScope,
  options: RecoveryOptions = {},
): RecoveryReport {
  // 订单 / 成交 / 保护与保护管理器共用同一个证据来源，保证开仓轮次 `epoch` 一致。
  const evidence = createSqlProtectionEvidence(database);
  const orders = evidence.listOrders(scope);
  const fills = evidence.listFills(scope);
  const positions = readRows<PositionRow>(
    database,
    `SELECT ${POSITION_COLUMNS} FROM positions WHERE mode = ? AND account_id = ? ORDER BY position_id ASC`,
    scope,
  );
  const protections = evidence.listProtections(scope);
  const exitPlans = readRows<ExitPlanRow>(
    database,
    `SELECT ${EXIT_PLAN_COLUMNS} FROM exit_plans WHERE mode = ? AND account_id = ? ORDER BY exit_plan_id ASC`,
    scope,
  );
  const ledgerEntries = readRows<LedgerEntryRow>(
    database,
    `SELECT ${LEDGER_COLUMNS} FROM ledger_entries WHERE mode = ? AND account_id = ? ORDER BY occurred_at ASC, entry_id ASC`,
    scope,
  );
  const riskState = database.get<RiskStateRow>(
    `SELECT ${RISK_STATE_COLUMNS} FROM risk_state WHERE mode = ? AND account_id = ?`,
    [scope.mode, scope.account_id],
  );
  const riskFlags = normalizeHaltFlags(riskState?.halt_flags ?? null);

  const reconciliation = reconcileFills(fills, orders);
  const recordedByOrder = new Map<string, Decimal>();
  for (const fill of fills) {
    const current = recordedByOrder.get(fill.client_order_id) ?? Decimal.ZERO;
    recordedByOrder.set(fill.client_order_id, current.add(Decimal.parse(fill.quantity)));
  }

  // ------------------------------------------------------------ 订单级不变量

  const orderUnknowns: RecoveryUnknown[] = [];
  const orderReports: RecoveryOrderReport[] = [];
  for (const order of orders) {
    const recorded = recordedByOrder.get(order.client_order_id) ?? Decimal.ZERO;
    const reported = Decimal.parse(order.filled_quantity);
    const hasFills = recorded.isPositive();
    const reconciled =
      order.state !== 'new' && order.state !== 'open' && reported.compare(recorded) >= 0;

    if (reported.compare(recorded) > 0) {
      // 规则 1：订单声称的成交量没有对应成交。
      orderUnknowns.push({
        rule: 1,
        reason_code: 'unknown_state_reconcile_required',
        entity: `order:${order.client_order_id}`,
        detail: '订单声称的已成交数量没有对应成交记录',
      });
    }
    if (hasFills && (order.state === 'new' || order.state === 'open')) {
      // 规则 4：状态机滞后于事实。
      orderUnknowns.push({
        rule: 4,
        reason_code: 'unknown_state_reconcile_required',
        entity: `order:${order.client_order_id}`,
        detail: '已有成交但订单状态仍停留在未推进的阶段',
      });
    } else if (hasFills && reported.compare(recorded) < 0) {
      // 规则 4（同一条不变量的另一半）：订单回报落后于已记录成交。
      orderUnknowns.push({
        rule: 4,
        reason_code: 'unknown_state_reconcile_required',
        entity: `order:${order.client_order_id}`,
        detail: '订单回报的已成交数量落后于已记录成交',
      });
    }

    orderReports.push({
      client_order_id: order.client_order_id,
      inst_id: order.instId,
      side: order.side,
      state: order.state,
      quantity: order.quantity,
      filled_quantity: order.filled_quantity,
      recorded_quantity: recorded.toString(),
      reconciled,
    });
  }

  // -------------------------------------------------------------- 账本核对

  let realizedPnl = Decimal.ZERO;
  let feeTotal = Decimal.ZERO;
  let fundingFeeTotal = Decimal.ZERO;
  let depositTotal = Decimal.ZERO;
  let withdrawalTotal = Decimal.ZERO;
  let ledgerNet = Decimal.ZERO;
  for (const entry of ledgerEntries) {
    const amount = Decimal.parse(entry.amount);
    ledgerNet = ledgerNet.add(amount);
    switch (entry.entry_type) {
      case 'realized_pnl':
        realizedPnl = realizedPnl.add(amount);
        break;
      case 'fee':
        feeTotal = feeTotal.add(amount.abs());
        break;
      case 'funding_fee':
        fundingFeeTotal = fundingFeeTotal.add(amount.abs());
        break;
      case 'deposit':
        depositTotal = depositTotal.add(amount);
        break;
      case 'withdrawal':
        withdrawalTotal = withdrawalTotal.add(amount.abs());
        break;
      default:
        break;
    }
  }
  let fillFeeTotal = Decimal.ZERO;
  for (const fill of fills) {
    fillFeeTotal = fillFeeTotal.add(Decimal.parse(fill.fee_amount));
  }

  const ledgerUnknowns: RecoveryUnknown[] = [];
  if (!feeTotal.equals(fillFeeTotal)) {
    // 规则 6：账本与成交对不上。
    ledgerUnknowns.push({
      rule: 6,
      reason_code: 'unknown_state_reconcile_required',
      entity: 'ledger:scope',
      detail: '账本手续费合计与成交费用汇总不一致',
    });
  }

  // -------------------------------------------------------------- 逐持仓对账

  const fillsByInst = new Map<string, FillRow[]>();
  for (const fill of fills) {
    const bucket = fillsByInst.get(fill.instId) ?? [];
    bucket.push(fill);
    fillsByInst.set(fill.instId, bucket);
  }
  // 规则 2 的判据来源：显式的完整快照证据；缺省 / available:false = 证据缺失边界。
  const confirmedEvidence = options.confirmed_evidence ?? { available: false as const };
  const confirmedEvidenceAvailable = confirmedEvidence.available;
  const confirmedFillsByInst = new Map<string, FillEvidence[]>();
  for (const fill of confirmedEvidence.available ? confirmedEvidence.fills : []) {
    const bucket = confirmedFillsByInst.get(fill.instId) ?? [];
    bucket.push(fill);
    confirmedFillsByInst.set(fill.instId, bucket);
  }
  const reconciledByInst = new Map<string, FillEvidence[]>();
  for (const fill of reconciliation.reconciled) {
    const bucket = reconciledByInst.get(fill.instId) ?? [];
    bucket.push(fill);
    reconciledByInst.set(fill.instId, bucket);
  }

  const plansByPosition = new Map<string, SizingPlanInput>();
  for (const plan of options.sizing_plans ?? []) {
    plansByPosition.set(plan.position_id, plan);
  }

  const positionReports: RecoveryPositionReport[] = [];
  for (const position of positions) {
    const instFills = fillsByInst.get(position.instId) ?? [];
    const instReconciled = reconciledByInst.get(position.instId) ?? [];
    const positionProtections = protections.filter(row => row.position_id === position.position_id);
    const replay = replayFills(instFills);
    const reconciledReplay = replayFills(instReconciled);
    const filled = Decimal.parse(reconciledReplay.open_quantity);
    const positionQuantity = Decimal.parse(position.quantity);
    const direction: 'long' | 'short' = position.direction === 'short' ? 'short' : 'long';
    const unknowns: RecoveryUnknown[] = [];
    const pending: RecoveryPendingNote[] = [];

    // 规则 2 / 3 / 5：只对策略持仓判定（外部仓位的数量不来自本机成交）。
    if (position.ownership === 'strategy') {
      const hasActiveProtection = positionProtections.some(row => row.state === 'active');
      // 规则 2：判据统一为「快照已确认成交」（契约补充说明 v1.2 ①），与 #61 demo-sync 同一口径。
      // - 有已确认快照证据：按该证据判定（与 #61 得出同一结论）；
      // - 没有已确认快照证据：本地成交表为空**不得**据此判缺成交，只报边界（pending）。
      if (confirmedEvidenceAvailable) {
        const confirmed = confirmedFillsByInst.get(position.instId) ?? [];
        if (hasActiveProtection && confirmed.length === 0) {
          unknowns.push({
            rule: 2,
            reason_code: 'unknown_state_reconcile_required',
            entity: `position:${position.position_id}`,
            detail: '存在已生效保护但该持仓没有任何已确认成交记录',
          });
        }
      } else if (hasActiveProtection) {
        pending.push('rule_2_requires_confirmed_fills');
      }
      for (const protection of positionProtections) {
        if (Decimal.parse(protection.quantity).compare(positionQuantity) > 0) {
          unknowns.push({
            rule: 3,
            reason_code: 'unknown_state_reconcile_required',
            entity: `protection:${protection.protection_id}`,
            detail: '保护数量超过持仓数量',
          });
        }
      }
      if (!positionQuantity.equals(Decimal.parse(replay.open_quantity))) {
        unknowns.push({
          rule: 5,
          reason_code: 'unknown_state_reconcile_required',
          entity: `position:${position.position_id}`,
          detail: '持仓数量与「成交减平仓」的记账恒等式不一致',
        });
      }
    }

    // 逐类保护的覆盖口径。
    const protectionReports: RecoveryProtectionReport[] = [];
    let coveredQuantity = Decimal.ZERO;
    let uncoveredQuantity = Decimal.ZERO;
    for (const kind of PROTECTION_KINDS) {
      const assessment = assessProtection({
        identity: {
          mode: scope.mode,
          account_id: scope.account_id,
          position_id: position.position_id,
          kind,
          epoch: replay.epoch,
        },
        filled_quantity: filled,
        protections: positionProtections,
      });
      protectionReports.push({
        kind,
        protection_id: assessment.protection_id,
        state: assessment.state,
        coverage: assessment.coverage,
        reason_code: assessment.reason_code,
      });
      if (kind === 'stop_loss') {
        coveredQuantity = Decimal.parse(assessment.coverage.covered_quantity);
        uncoveredQuantity = Decimal.parse(assessment.coverage.uncovered_quantity);
      }
      if (assessment.state === 'pending') {
        pending.push('protection_not_confirmed_yet');
      }
      if (assessment.state === 'none' && filled.isPositive()) {
        pending.push('protection_row_absent');
      }
    }

    // Q0 是否锁定：全部入场回报对账完成。
    const entrySide = direction === 'long' ? 'buy' : 'sell';
    const entryOrders = orders.filter(
      order => order.instId === position.instId && order.side === entrySide,
    );
    const hasLiveEntryOrder = entryOrders.some(
      order => order.state === 'new' || order.state === 'open',
    );
    const hasUnreconciledFills = reconciliation.unreconciled.some(
      fill => fill.instId === position.instId,
    );
    const q0Locked = !hasLiveEntryOrder && !hasUnreconciledFills;
    if (hasLiveEntryOrder) {
      pending.push('entry_order_not_final');
    }
    for (const order of entryOrders) {
      const recorded = recordedByOrder.get(order.client_order_id) ?? Decimal.ZERO;
      const reported = Decimal.parse(order.filled_quantity);
      if (reported.compare(Decimal.parse(order.quantity)) < 0) {
        // 订单还有余量未成交：正常中间态（余量不补）。
        pending.push('partial_fill_remaining');
      }
    }

    // 退出计划只读。
    const exitPlanRow = exitPlans.find(candidate => candidate.position_id === position.position_id);
    const exitPlan: RecoveryExitPlanReport =
      exitPlanRow === undefined
        ? { present: false, exit_plan_id: null, state: null }
        : { present: true, exit_plan_id: exitPlanRow.exit_plan_id, state: exitPlanRow.state };
    if (exitPlanRow === undefined) {
      pending.push('exit_plan_missing');
    } else if (exitPlanRow.state !== 'completed' && exitPlanRow.state !== 'canceled') {
      pending.push('exit_plan_incomplete');
    }

    const plan = plansByPosition.get(position.position_id);
    const plannedRisk = plan !== undefined && plan.outcome.ok ? plan.outcome.planned_risk : null;
    const plannedQuantity = plan !== undefined && plan.outcome.ok ? plan.outcome.quantity : null;
    const bindingConstraint =
      plan !== undefined && plan.outcome.ok ? plan.outcome.budget_breakdown.binding_constraint : null;

    positionReports.push({
      position_id: position.position_id,
      inst_id: position.instId,
      ownership: position.ownership,
      direction,
      state: position.state,
      quantity: position.quantity,
      net_quantity: replay.open_quantity,
      q0_locked: q0Locked,
      entry_epoch: replay.epoch,
      filled_quantity: filled.toString(),
      covered_quantity: coveredQuantity.toString(),
      uncovered_quantity: uncoveredQuantity.toString(),
      protections: protectionReports,
      exit_plan: exitPlan,
      pending: dedupe(pending),
      unknowns,
      planned_risk: plannedRisk,
      planned_quantity: plannedQuantity,
      binding_constraint: bindingConstraint,
    });
  }

  // ------------------------------------------------------------------ 预算占用

  const plannedRiskByPosition: {
    position_id: string;
    quantity: string;
    planned_risk: string;
    binding_constraint: string;
  }[] = [];
  let plannedRiskTotal = Decimal.ZERO;
  for (const plan of options.sizing_plans ?? []) {
    if (!plan.outcome.ok) {
      continue;
    }
    plannedRiskTotal = plannedRiskTotal.add(Decimal.parse(plan.outcome.planned_risk));
    plannedRiskByPosition.push({
      position_id: plan.position_id,
      quantity: plan.outcome.quantity,
      planned_risk: plan.outcome.planned_risk,
      binding_constraint: plan.outcome.budget_breakdown.binding_constraint,
    });
  }
  plannedRiskByPosition.sort((left, right) =>
    left.position_id === right.position_id ? 0 : left.position_id < right.position_id ? -1 : 1,
  );

  const budget: RecoveryBudgetReport = {
    base_equity: riskState?.base_equity ?? null,
    ratio: riskState?.ratio ?? null,
    total_equity: riskState?.total_equity ?? null,
    day_reserved: riskState?.day_reserved ?? null,
    swing_reserved: riskState?.swing_reserved ?? null,
    halt_flags: riskState && riskFlags.kind === 'valid' ? riskFlags.halt_flags : null,
    ...(riskFlags.kind === 'invalid' ? { halt_state_invalid: true } : {}),
    planned_risk_total: plannedRiskTotal.toString(),
    planned_risk_by_position: plannedRiskByPosition,
  };

  // ------------------------------------------------------------------ 汇总

  const unknowns = [
    ...orderUnknowns,
    ...ledgerUnknowns,
    ...positionReports.flatMap(report => report.unknowns),
  ];
  const maxUncovered = positionReports.reduce((max, report) => {
    const uncovered = Decimal.parse(report.uncovered_quantity);
    return uncovered.compare(max) > 0 ? uncovered : max;
  }, Decimal.ZERO);

  const unknownState = unknowns.length > 0 || riskFlags.kind === 'invalid';
  const reasonCode: RecoveryGateReasonCode =
    unknownState
      ? 'unknown_state_reconcile_required'
      : maxUncovered.isPositive()
        ? 'protection_unconfirmed'
        : haltRejection(budget.halt_flags) ?? 'risk_trading_disarmed';

  return {
    mode: scope.mode,
    account_id: scope.account_id,
    positions: positionReports,
    orders: orderReports,
    ledger: {
      realized_pnl: realizedPnl.toString(),
      fee_total: feeTotal.toString(),
      funding_fee_total: fundingFeeTotal.toString(),
      deposit_total: depositTotal.toString(),
      withdrawal_total: withdrawalTotal.toString(),
      net: ledgerNet.toString(),
      fill_fee_total: fillFeeTotal.toString(),
    },
    budget,
    unknowns,
    unknown_state: unknownState,
    new_risk_allowed: false,
    new_risk_reason_code: reasonCode,
    max_uncovered_quantity: maxUncovered.toString(),
  };
}

function dedupe(values: readonly RecoveryPendingNote[]): RecoveryPendingNote[] {
  const output: RecoveryPendingNote[] = [];
  for (const value of values) {
    if (!output.includes(value)) {
      output.push(value);
    }
  }
  return output;
}

// ------------------------------------------------------------------ 权限闸门

/** 闸门区分的动作类别。 */
export type RiskAction =
  | 'increase_risk'
  | 'reduce_risk'
  | 'cancel'
  | 'protection_maintenance'
  | 'reconcile';

export interface RiskGateDecision {
  readonly action: RiskAction;
  readonly allowed: boolean;
  readonly reason_code: RecoveryGateReasonCode | null;
  /** 覆盖缺口（只在 `protection_unconfirmed` 时给出具体数值）。 */
  readonly uncovered_quantity: string | null;
  readonly position_id: string | null;
  /** 状态未知时需要人工核对（但不阻断降风险动作）。 */
  readonly manual_review_required: boolean;
}

/**
 * 判断某个动作在当前对账结果下是否放行（纯函数）。
 *
 * - `increase_risk`（开仓 / 加仓 / 放大敞口）：依次被
 *   `unknown_state_reconcile_required` → `protection_unconfirmed` →
 *   `risk_trading_disarmed` 拦住；三者**不得互相顶替**（契约 §9.2.2）。
 * - `reduce_risk` / `cancel` / `protection_maintenance` / `reconcile`：
 *   arm 闸门**不拦**它们（契约 §9.2.2「arm 之前允许的动作」）。
 */
export function evaluateRiskGate(
  report: RecoveryReport,
  action: RiskAction,
  armed: boolean,
): RiskGateDecision {
  const manualReviewRequired = report.unknown_state;
  if (action !== 'increase_risk') {
    return {
      action,
      allowed: true,
      reason_code: null,
      uncovered_quantity: null,
      position_id: null,
      manual_review_required: manualReviewRequired,
    };
  }
  if (report.unknown_state) {
    return {
      action,
      allowed: false,
      reason_code: 'unknown_state_reconcile_required',
      uncovered_quantity: null,
      position_id: null,
      manual_review_required: true,
    };
  }
  const uncoveredPosition = report.positions.find(position =>
    Decimal.parse(position.uncovered_quantity).isPositive(),
  );
  if (uncoveredPosition !== undefined) {
    return {
      action,
      allowed: false,
      reason_code: 'protection_unconfirmed',
      uncovered_quantity: uncoveredPosition.uncovered_quantity,
      position_id: uncoveredPosition.position_id,
      manual_review_required: manualReviewRequired,
    };
  }
  if (!armed) {
    return {
      action,
      allowed: false,
      reason_code: 'risk_trading_disarmed',
      uncovered_quantity: null,
      position_id: null,
      manual_review_required: manualReviewRequired,
    };
  }
  const haltReason = haltRejection(report.budget.halt_flags);
  if (haltReason) return {
    action, allowed: false, reason_code: haltReason, uncovered_quantity: null, position_id: null,
    manual_review_required: haltReason === 'unknown_state_reconcile_required',
  };
  return {
    action,
    allowed: true,
    reason_code: null,
    uncovered_quantity: null,
    position_id: null,
    manual_review_required: manualReviewRequired,
  };
}

/**
 * 开仓权限闸门。
 *
 * 恢复对账闭环结束后处于 `armed = false`：新增风险一律被拒，原因码
 * `risk_trading_disarmed`。**只有显式 `arm()` 才解除**，对账结果不会自动 arm，
 * 也不会随时间或跨日自动解除。
 */
export class TradingArmGate {
  readonly scope: TradeScope;
  private armed = false;

  constructor(scope: TradeScope) {
    this.scope = scope;
  }

  get isArmed(): boolean {
    return this.armed;
  }

  /** 显式 arm（用户动作）。 */
  arm(): void {
    this.armed = true;
  }

  /** 显式 disarm。 */
  disarm(): void {
    this.armed = false;
  }

  evaluate(report: RecoveryReport, action: RiskAction): RiskGateDecision {
    return evaluateRiskGate(report, action, this.armed);
  }
}
