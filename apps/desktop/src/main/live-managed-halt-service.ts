/**
 * #74 / REQ-T8-04 / REQ-T8-05 主进程编排：托管停机 / 人工急停判定、撤单执行与恢复。
 *
 * 本模块只做**编排**：读只读观测 → 调领域层纯函数 → 落旗标与审计 → 经注入端口撤单。
 * 零 IPC、零 UI、零定时器；不新增表、端口、action 或 `reason_code`。
 *
 * 硬纪律（契约 §4 / §7）：
 *
 * 1. 停机触发顺序 fail-closed：①先 `disarm`（同步、零 IO）②落旗标（`writeRiskChanges`
 *    单事务）③撤入场单计划执行 ④写审计；任何一步异常不得让闸门回到 armed；
 * 2. 决策 + 落库 + commit 在同一**同步临界区**内；读观测（可 await）之后用作用域内
 *    单调版本号校验，期间发生过任何 halt/resume 事件即放弃本次（稳定原因，零写）；
 * 3. `resume` 只写 `host.toggle`（`kind='manual_resume'`），拒绝路径**零审计**；
 *    `config.change` / `live_reconcile` 只由对账执行步骤（#67 `recordReconcile`）写；
 * 4. 审计 `entity_id` = `<mode>:<account_masked>`，payload 只含计数与状态；
 * 5. 保护单只经 `LiveProtectionReadOnlyPort` 只读，永不写；撤单只经注入的
 *    `ExchangeTransport`，`writable !== true` 时零调用、`cancel_status='unconfirmed'`。
 */

import {
  assessAccountHalt,
  haltRejection,
  normalizeHaltFlags,
  riskTime,
  type HaltAssessmentInput,
  type HaltFlag,
  type HaltFlags,
  type RiskAnchor,
} from '../trade/account-risk';
import {
  resolveRiskAnchors,
  riskDecimal,
  verifyAccountRiskObservation,
  type StrategyRiskEvidencePort,
} from '../trade/account-risk-input';
import { writeRiskChanges } from '../trade/account-risk-state';
import { Decimal } from '../trade/decimal';
import { TradeError } from '../trade/errors';
import { isReconcileSuccess } from '../trade/live-recovery';
import type {
  LiveHaltControl,
  LiveProtectionOrder,
  LiveProtectionReadOnlyPort,
  LiveProtectionReport,
} from '../trade/live-safety';
import {
  LIVE_SYNC_MAX_DATA_AGE_MS,
  LIVE_SYNC_SNAPSHOT_SOURCE,
  type LiveAccountReport,
  type LiveOrder,
  type LivePosition,
  type LiveReadOnlyQueryPort,
} from '../trade/live-sync';
import {
  evaluateManagedHalt,
  planEntryCancellations,
  type ManagedCancelStatus,
  type ManagedCancelTarget,
  type ManagedHaltDecision,
  type ManagedHaltStatus,
  type ManagedHaltTrigger,
} from '../trade/managed-halt';
import { makeScope, type TradeScope } from '../trade/modes';
import type { RecoveryGateReasonCode, RecoveryReport, TradingArmGate } from '../trade/recovery';
import type {
  AuditEventRow,
  RiskStateRow,
  TradeRepository,
  TradeTransactionalPort,
} from '../trade/repository';
import type { ExchangeTransport } from '../trade/transport';
import { maskLiveAccountId } from './live-health-view';

// ============================================================ 常量

/** `actor` / `request_id` 形态（与 #67 `live-safety-service.ts` 同口径）。 */
const CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/;

const ARM_GATE_ENTITY_TYPE = 'trading_arm_gate';
const MANAGED_HALT_ENTITY_TYPE = 'managed_halt';

const ACTIVE_ORDER_STATES: ReadonlySet<string> = new Set(['new', 'open', 'partially_filled']);
const ORDER_STATES: ReadonlySet<string> = new Set([
  'new',
  'open',
  'partially_filled',
  'filled',
  'canceled',
  'rejected',
]);
const POSITION_STATES: ReadonlySet<string> = new Set([
  'opening',
  'open',
  'closing',
  'closed',
  'external',
]);

/** 审计 payload 的 `kind`（§7，逐字）。 */
const HALT_KIND = 'managed_halt';
const RESUME_KIND = 'manual_resume';
const CANCEL_KIND = 'managed_halt_cancel';
const UNKNOWN_KIND = 'managed_halt_unknown';

// ============================================================ 构造与上下文

export interface LiveManagedHaltServiceOptions {
  /** scope 绑定 live：审计写入、旗标读取与幂等查重。 */
  readonly repository: TradeRepository;
  /** 既有端口：旗标持久化经 `writeRiskChanges(database, …)`（v1.2 §6）。 */
  readonly database: TradeTransactionalPort;
  /** 装配层缓存的同一闸门实例。 */
  readonly gate: TradingArmGate;
  /** #67 既有急停控制（同一闸门）。 */
  readonly halt: LiveHaltControl;
  /** 既有只读查询端口（委托 / 持仓 / 账户报告）。 */
  readonly ordersPort: LiveReadOnlyQueryPort;
  /** 既有只读保护端口（类型上无写方法）。 */
  readonly protectionPort: LiveProtectionReadOnlyPort;
  /** 注入的交易所写通道；默认装配为 `DisabledExchangeTransport`。 */
  readonly transport: ExchangeTransport;
  /** 既有 #34 风险观测端口。 */
  readonly evidence: StrategyRiskEvidencePort;
  /** `live:health` 呈现字段（`isReconcileSuccess` 的唯一输入）。 */
  readonly health: () => { readonly level: string; readonly has_reconcile_result: boolean } | null;
  readonly now: () => string;
}

export interface ManagedHaltContext {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
  /** `assess`（默认，日/周/回撤判定）或 `manual_estop`（人工急停，不改旗标）。 */
  readonly trigger?: 'assess' | 'manual_estop';
  /** 停机判定时刻；缺省 `occurred_at`。 */
  readonly at?: string;
}

export interface ManagedResumeContext {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
  readonly at?: string;
  /** 组装层已按 §4 口径构造的停机评估输入（复用 `HaltAssessmentInput` 形状）。 */
  readonly halt_inputs: Omit<HaltAssessmentInput, 'at'>;
  readonly report: RecoveryReport;
  readonly protection: LiveProtectionReport;
}

export interface ManagedHaltOutcome {
  readonly status: ManagedHaltStatus;
  readonly halt_flags: HaltFlags;
  readonly trigger: ManagedHaltTrigger | null;
  /** 本次调用是否把闸门由 armed 切到 disarmed。 */
  readonly changed: boolean;
  readonly armed: boolean;
  readonly cancel_status: ManagedCancelStatus | null;
  readonly cancel_targets: readonly ManagedCancelTarget[];
  readonly cancelled_count: number;
  readonly kept_count: number;
  readonly pending_count: number;
  readonly protection_orders: number;
  readonly reason_code: RecoveryGateReasonCode | null;
  readonly audit_event_id: string;
  readonly audit_event_ids: readonly string[];
  /** 同一 `request_id` 重放（返回首次结论，不重复落库、不重复撤单）。 */
  readonly duplicate: boolean;
  /** 临界区内检测到并发 halt/resume 事件，本次放弃（零写）。 */
  readonly abandoned: boolean;
}

export interface ManagedResumeOutcome {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly armed: boolean;
  readonly reason_code: RecoveryGateReasonCode | null;
  /** 恢复水印 = 恢复请求 `occurred_at`；拒绝时为 `null`。 */
  readonly watermark: string | null;
  readonly audit_event_id: string;
  readonly duplicate: boolean;
}

// ============================================================ 校验与只读快照

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function assertContext(context: ManagedHaltContext | ManagedResumeContext): void {
  if (typeof context.actor !== 'string' || !CONTEXT_IDENTIFIER.test(context.actor)) {
    throw new TradeError('trade_invalid_argument', 'actor 必须是安全引用形态', { field: 'actor' });
  }
  if (typeof context.request_id !== 'string' || !CONTEXT_IDENTIFIER.test(context.request_id)) {
    throw new TradeError('trade_invalid_argument', 'request_id 必须是安全引用形态', {
      field: 'request_id',
    });
  }
  if (typeof context.occurred_at !== 'string' || !Number.isFinite(Date.parse(context.occurred_at))) {
    throw new TradeError('trade_invalid_argument', 'occurred_at 必须是可解析时间', {
      field: 'occurred_at',
    });
  }
}

/**
 * 只读快照信封校验：命名空间、来源、观测新鲜度、逐实体确认状态。
 * 任一不成立返回 `null`（调用方按证据不可用 / 观测缺失处理，不抛出）。
 */
function readSnapshotEntities<T>(
  snapshot: unknown,
  scope: TradeScope,
  atMs: number,
): readonly T[] | null {
  if (!isRecord(snapshot)) return null;
  if (snapshot.mode !== scope.mode || snapshot.account_id !== scope.account_id) return null;
  if (snapshot.source !== LIVE_SYNC_SNAPSHOT_SOURCE) return null;
  const observed = typeof snapshot.observed_at === 'string' ? riskTime(snapshot.observed_at) : NaN;
  if (!Number.isFinite(observed) || observed > atMs || atMs - observed > LIVE_SYNC_MAX_DATA_AGE_MS) {
    return null;
  }
  if (!Array.isArray(snapshot.entities)) return null;
  for (const entity of snapshot.entities) {
    if (!isRecord(entity) || entity.confirmation !== 'confirmed') return null;
  }
  return snapshot.entities as readonly T[];
}

/** 账户报告：只取 `total_equity`（§4 写死口径）。 */
function readAccountEquity(snapshot: unknown, scope: TradeScope, atMs: number): string | null {
  const entities = readSnapshotEntities<LiveAccountReport>(snapshot, scope, atMs);
  if (entities === null || entities.length !== 1) return null;
  const report = entities[0];
  if (report === undefined || !Number.isFinite(riskTime(report.observed_at))) return null;
  const equity = riskDecimal(report.total_equity);
  return equity === null ? null : equity.toString();
}

function asLiveOrders(entities: readonly unknown[]): LiveOrder[] | null {
  const orders: LiveOrder[] = [];
  for (const entity of entities) {
    if (!isRecord(entity)) return null;
    const { entity_id, client_order_id, instId, side, state } = entity;
    if (typeof entity_id !== 'string' || typeof client_order_id !== 'string' || typeof instId !== 'string') {
      return null;
    }
    if (side !== 'buy' && side !== 'sell') return null;
    if (typeof state !== 'string' || !ORDER_STATES.has(state)) return null;
    orders.push(entity as unknown as LiveOrder);
  }
  return orders;
}

function asLivePositions(entities: readonly unknown[]): LivePosition[] | null {
  const positions: LivePosition[] = [];
  for (const entity of entities) {
    if (!isRecord(entity)) return null;
    const { entity_id, position_id, instId, direction, state, quantity, ownership } = entity;
    if (typeof entity_id !== 'string' || typeof position_id !== 'string' || typeof instId !== 'string') {
      return null;
    }
    if (direction !== 'long' && direction !== 'short') return null;
    if (typeof state !== 'string' || !POSITION_STATES.has(state)) return null;
    if (ownership !== 'strategy' && ownership !== 'external') return null;
    if (typeof quantity !== 'string' || riskDecimal(quantity) === null) return null;
    positions.push(entity as unknown as LivePosition);
  }
  return positions;
}

// ============================================================ 观测装配

interface RiskSourceEvidence {
  readonly instId: string;
  readonly source: string;
  readonly observed_at: string;
  readonly mark: string;
  readonly pnl: string;
}

interface AnchorEvidence {
  readonly period: 'day' | 'week';
  readonly anchor: RiskAnchor;
  readonly basis: object;
}

interface HaltAssessmentEvidence {
  readonly halt_inputs: Omit<HaltAssessmentInput, 'at'>;
  readonly risk_state: RiskStateRow;
  readonly day_anchor: RiskAnchor;
  readonly week_anchor: RiskAnchor;
  readonly anchor_evidence: readonly AnchorEvidence[];
  readonly sources: readonly RiskSourceEvidence[];
}

interface HaltObservation {
  readonly orders: readonly LiveOrder[];
  readonly positions: readonly LivePosition[];
  readonly cancel_available: boolean;
  readonly protection: LiveProtectionReport;
  readonly assessment: HaltAssessmentEvidence | null;
  readonly stored_flags: HaltFlags;
}

interface CancelExecution {
  readonly cancel_status: ManagedCancelStatus;
  readonly cancelled_count: number;
  readonly kept_count: number;
  readonly pending_count: number;
}

/** 不可用证据路径的占位输入：`evaluateManagedHalt` 只看 `halt_flags`，不会用到阈值字段。 */
function unavailableHaltInputs(haltFlags: HaltFlags): Omit<HaltAssessmentInput, 'at'> {
  return {
    halt_flags: haltFlags,
    locked_r: '0',
    high_water: '0',
    adjusted_equity: '0',
    day: { period: '', opening_e: '0', net_pnl: '0' },
    week: { period: '', opening_e: '0', net_pnl: '0' },
  };
}

// ============================================================ 服务

export class LiveManagedHaltService {
  private readonly repository: TradeRepository;
  private readonly options: LiveManagedHaltServiceOptions;
  private readonly scope: TradeScope;
  /** 作用域内单调状态版本号（内存态）：每次 halt/resume 落库或闸门切换即 +1。 */
  private stateVersion = 0;

  constructor(options: LiveManagedHaltServiceOptions) {
    this.options = options;
    this.repository = options.repository;
    this.scope = makeScope(options.repository.scope.mode, options.repository.scope.account_id);
  }

  /** 停机 / 急停判定 + 撤单 + 审计。 */
  async applyHalt(input: ManagedHaltContext): Promise<ManagedHaltOutcome> {
    assertContext(input);
    const trigger = input.trigger ?? 'assess';
    if (trigger !== 'assess' && trigger !== 'manual_estop') {
      throw new TradeError('trade_invalid_argument', '未知停机触发类别', { field: 'trigger' });
    }
    const at = input.at ?? input.occurred_at;
    if (!Number.isFinite(riskTime(at))) {
      throw new TradeError('trade_invalid_argument', '停机判定时刻不可解析', { field: 'at' });
    }

    // 幂等键按 `payload.kind` 分域（R-74-1）：`host.toggle` 与 `resume` 共用
    // `(request_id, 'host.toggle', 'trading_arm_gate')`，若不看 kind 会跨类冒充
    // （停机 fail-open / 恢复 fail-open）。判定必须先于急停的零 IO 快返回。
    const togglePrior = this.findHostTogglePrior(input.request_id);
    if (togglePrior !== undefined) {
      const kind = this.hostToggleKind(togglePrior);
      const toggle = this.hostToggleDirection(togglePrior);
      if (kind !== 'managed_halt' && !(kind === 'manual_halt' && toggle === 'disengage')) {
        throw this.duplicateIdError(input.request_id);
      }
      return this.replayOutcome(input.request_id);
    }
    const prior = this.findManagedPrior(input.request_id);
    if (prior !== undefined) return this.replayOutcome(input.request_id);

    // 人工急停且闸门已关闭：changed=false、零新审计（MH-04），不产生任何 IO。
    if (trigger === 'manual_estop' && !this.options.gate.isArmed) {
      return {
        status: 'stop',
        halt_flags: this.storedFlags(),
        trigger: 'manual_estop',
        changed: false,
        armed: false,
        cancel_status: null,
        cancel_targets: [],
        cancelled_count: 0,
        kept_count: 0,
        pending_count: 0,
        protection_orders: 0,
        reason_code: null,
        audit_event_id: '',
        audit_event_ids: [],
        duplicate: false,
        abandoned: false,
      };
    }

    const versionAtRead = this.stateVersion;
    const observation = await this.readHaltObservation(at);
    return this.commitHalt(input, trigger, at, versionAtRead, observation);
  }

  /** 用户显式恢复（闸门判定同步完成；拒绝路径零审计）。 */
  resume(input: ManagedResumeContext): ManagedResumeOutcome {
    assertContext(input);
    const at = input.at ?? input.occurred_at;
    if (!Number.isFinite(riskTime(at))) {
      throw new TradeError('trade_invalid_argument', '恢复判定时刻不可解析', { field: 'at' });
    }
    // 幂等键同样按 `payload.kind` 分域（R-74-1）：只有本服务 `manual_resume` 或
    // #67 `manual_halt`+`reengage` 算重放；`managed_halt`（任何 trigger）与
    // `manual_halt`+`disengage`、以及无法解析/无 kind 一律拒绝。
    const togglePrior = this.findHostTogglePrior(input.request_id);
    if (togglePrior !== undefined) {
      const kind = this.hostToggleKind(togglePrior);
      const toggle = this.hostToggleDirection(togglePrior);
      if (kind !== 'manual_resume' && !(kind === 'manual_halt' && toggle === 'reengage')) {
        throw this.duplicateIdError(input.request_id);
      }
      return {
        ok: true,
        changed: false,
        armed: this.options.gate.isArmed,
        reason_code: null,
        watermark: input.occurred_at,
        audit_event_id: togglePrior.event_id,
        duplicate: true,
      };
    }

    // ② 对账：isReconcileSuccess + 保护 confirmed + 旗标重评估 none。
    const health = this.options.health();
    if (health === null || !isReconcileSuccess(health)) {
      return this.resumeRejected('unknown_state_reconcile_required');
    }
    if (input.protection.status !== 'confirmed') {
      return this.resumeRejected('protection_unconfirmed');
    }
    const stored = this.repository.getRiskState(this.scope);
    if (stored === undefined) {
      return this.resumeRejected('unknown_state_reconcile_required');
    }
    const normalized = normalizeHaltFlags(stored.halt_flags);
    if (normalized.kind !== 'valid') {
      return this.resumeRejected('unknown_state_reconcile_required');
    }
    if (normalized.halt_flags !== 'none') {
      return this.resumeRejected(haltRejection(normalized.halt_flags) ?? 'unknown_state_reconcile_required');
    }
    let reassessment: { readonly halt_flags: HaltFlags };
    try {
      reassessment = assessAccountHalt({ ...input.halt_inputs, halt_flags: normalized.halt_flags, at });
    } catch {
      return this.resumeRejected('unknown_state_reconcile_required');
    }
    if (reassessment.halt_flags !== 'none') {
      return this.resumeRejected(haltRejection(reassessment.halt_flags) ?? 'unknown_state_reconcile_required');
    }

    // ③ 用户显式 reengage：propose 通过才 commit。
    const proposal = this.options.halt.propose(input.report, input.protection, 'reengage');
    if (!proposal.result.ok) return this.resumeRejected(proposal.result.reason_code);

    // ---- 同步临界区：版本校验 → 审计 → commit ----
    const versionAtSection = this.stateVersion;
    if (this.stateVersion !== versionAtSection) {
      return this.resumeRejected('unknown_state_reconcile_required');
    }
    if (proposal.result.changed) {
      const eventId = `host.toggle:${input.request_id}`;
      this.repository.writeTransaction(() =>
        this.repository.appendAuditEvent(this.scope, this.resumeRow(input, eventId)),
      );
      this.options.halt.commit(proposal);
      this.bumpVersion();
      return {
        ok: true,
        changed: true,
        armed: this.options.gate.isArmed,
        reason_code: null,
        watermark: input.occurred_at,
        audit_event_id: eventId,
        duplicate: false,
      };
    }
    // 已 armed：幂等 no-op，不写审计；仍记为一次 resume 事件（版本号 +1）。
    this.options.halt.commit(proposal);
    this.bumpVersion();
    return {
      ok: true,
      changed: false,
      armed: this.options.gate.isArmed,
      reason_code: null,
      watermark: input.occurred_at,
      audit_event_id: '',
      duplicate: false,
    };
  }

  // ---------------------------------------------------------- 临界区

  private async commitHalt(
    input: ManagedHaltContext,
    trigger: 'assess' | 'manual_estop',
    at: string,
    versionAtRead: number,
    observation: HaltObservation,
  ): Promise<ManagedHaltOutcome> {
    // 临界区开始前校验：读观测期间发生过任何 halt/resume 事件 → 放弃本次（零写）。
    if (this.stateVersion !== versionAtRead) {
      return {
        status: 'unknown',
        halt_flags: observation.stored_flags,
        trigger: null,
        changed: false,
        armed: this.options.gate.isArmed,
        cancel_status: null,
        cancel_targets: [],
        cancelled_count: 0,
        kept_count: 0,
        pending_count: 0,
        protection_orders: observation.protection.orders.length,
        reason_code: 'unknown_state_reconcile_required',
        audit_event_id: '',
        audit_event_ids: [],
        duplicate: false,
        abandoned: true,
      };
    }

    const wasArmed = this.options.gate.isArmed;
    const decision = this.decide(trigger, at, observation);

    if (decision.status === 'none') {
      return {
        status: 'none',
        halt_flags: 'none',
        trigger: null,
        changed: false,
        armed: this.options.gate.isArmed,
        cancel_status: null,
        cancel_targets: [],
        cancelled_count: 0,
        kept_count: 0,
        pending_count: 0,
        protection_orders: observation.protection.orders.length,
        reason_code: null,
        audit_event_id: '',
        audit_event_ids: [],
        duplicate: false,
        abandoned: false,
      };
    }

    if (decision.status === 'unknown') {
      // fail-closed：先 disarm，再写恰一条 risk.reject；不撤单、不声称计数。
      if (wasArmed) this.options.gate.disarm();
      const eventId = `risk.reject:managed_halt:${input.request_id}`;
      this.repository.writeTransaction(() =>
        this.repository.appendAuditEvent(this.scope, this.unknownRow(input, eventId)),
      );
      this.bumpVersion();
      return {
        status: 'unknown',
        halt_flags: decision.halt_flags,
        trigger: null,
        changed: wasArmed,
        armed: this.options.gate.isArmed,
        cancel_status: null,
        cancel_targets: [],
        cancelled_count: 0,
        kept_count: 0,
        pending_count: 0,
        protection_orders: observation.protection.orders.length,
        reason_code: 'unknown_state_reconcile_required',
        audit_event_id: eventId,
        audit_event_ids: [eventId],
        duplicate: false,
        abandoned: false,
      };
    }

    // ---- stop：① disarm（同步、零 IO）② 旗标与审计同事务 ③ 撤单 ④ 撤单审计 ----
    this.options.gate.disarm();
    const triggerKind: ManagedHaltTrigger =
      trigger === 'manual_estop' ? 'manual_estop' : this.triggerOf(decision);
    const auditIds: string[] = [];
    let toggleId = '';
    const persistFlags = trigger === 'assess' && decision.changes.length > 0 && observation.assessment !== null;

    const persist = (): void => {
      if (persistFlags && observation.assessment !== null) {
        const assessment = observation.assessment;
        const after: RiskStateRow = {
          ...assessment.risk_state,
          halt_flags: decision.halt_flags,
          high_water: Decimal.max(
            Decimal.parse(assessment.risk_state.high_water),
            Decimal.parse(assessment.halt_inputs.adjusted_equity),
          ).toString(),
          day_anchor: JSON.stringify(assessment.day_anchor),
          week_anchor: JSON.stringify(assessment.week_anchor),
          updated_at: input.occurred_at,
        };
        writeRiskChanges(
          this.options.database,
          this.scope,
          { actor: input.actor, request_id: input.request_id, occurred_at: input.occurred_at },
          {
            halt_flags: assessment.risk_state.halt_flags,
            day_anchor: assessment.risk_state.day_anchor,
            week_anchor: assessment.risk_state.week_anchor,
          },
          after,
          this.riskChanges(decision, assessment),
        );
        for (let index = 0; index < decision.changes.length; index += 1) {
          auditIds.push(`risk_state:${index}:${input.request_id}`);
        }
      }
      if (wasArmed) {
        toggleId = `host.toggle:${input.request_id}`;
        this.repository.appendAuditEvent(this.scope, this.haltRow(input, triggerKind, toggleId));
        auditIds.unshift(toggleId);
      }
    };
    if (persistFlags || wasArmed) {
      this.repository.writeTransaction(persist);
      this.bumpVersion();
    }

    let cancelStatus: ManagedCancelStatus | null = null;
    let cancelledCount = 0;
    let keptCount = decision.kept_reduce_orders;
    let pendingCount = 0;
    if (observation.cancel_available) {
      const execution = await this.executeCancellations(
        decision.cancel_targets,
        observation.positions,
        decision.kept_reduce_orders,
      );
      cancelStatus = execution.cancel_status;
      cancelledCount = execution.cancelled_count;
      keptCount = execution.kept_count;
      pendingCount = execution.pending_count;
      const cancelId = `config.change:managed_halt:${input.request_id}`;
      this.repository.writeTransaction(() =>
        this.repository.appendAuditEvent(this.scope, this.cancelRow(input, cancelId, execution)),
      );
      auditIds.push(cancelId);
    }

    return {
      status: 'stop',
      halt_flags: decision.halt_flags,
      trigger: triggerKind,
      changed: wasArmed,
      armed: this.options.gate.isArmed,
      cancel_status: cancelStatus,
      cancel_targets: decision.cancel_targets,
      cancelled_count: cancelledCount,
      kept_count: keptCount,
      pending_count: pendingCount,
      protection_orders: observation.protection.orders.length,
      reason_code: decision.reason_code,
      audit_event_id: toggleId !== '' ? toggleId : auditIds[0] ?? '',
      audit_event_ids: auditIds,
      duplicate: false,
      abandoned: false,
    };
  }

  private decide(
    trigger: 'assess' | 'manual_estop',
    at: string,
    observation: HaltObservation,
  ): ManagedHaltDecision {
    if (trigger === 'manual_estop') {
      const targets = observation.cancel_available
        ? planEntryCancellations(observation.orders, observation.positions)
        : [];
      const active = observation.cancel_available
        ? observation.orders.filter(order => ACTIVE_ORDER_STATES.has(order.state)).length
        : 0;
      return {
        status: 'stop',
        halt_flags: observation.stored_flags,
        changes: [],
        cancel_targets: targets,
        kept_reduce_orders: active - targets.length,
        reason_code: null,
      };
    }
    return evaluateManagedHalt({
      at,
      halt_inputs: observation.assessment?.halt_inputs ?? unavailableHaltInputs(observation.stored_flags),
      orders: observation.orders,
      positions: observation.positions,
      evidence_available: observation.assessment !== null,
    });
  }

  // ---------------------------------------------------------- 观测读取

  private async querySafe<T>(query: () => Promise<T>): Promise<T | null> {
    try {
      return await query();
    } catch {
      return null;
    }
  }

  private async readHaltObservation(at: string): Promise<HaltObservation> {
    const scope = this.scope;
    const atMs = riskTime(at);
    const [accountSnapshot, positionsSnapshot, ordersSnapshot] = await Promise.all([
      this.querySafe(() => this.options.ordersPort.queryAccountReport(scope)),
      this.querySafe(() => this.options.ordersPort.queryPositions(scope)),
      this.querySafe(() => this.options.ordersPort.queryOrders(scope)),
    ]);
    const protection = await this.readProtection();

    const account = accountSnapshot === null ? null : readAccountEquity(accountSnapshot, scope, atMs);
    const positionEntities =
      positionsSnapshot === null ? null : readSnapshotEntities<unknown>(positionsSnapshot, scope, atMs);
    const positions = positionEntities === null ? null : asLivePositions(positionEntities);
    const orderEntities =
      ordersSnapshot === null ? null : readSnapshotEntities<unknown>(ordersSnapshot, scope, atMs);
    const orders = orderEntities === null ? null : asLiveOrders(orderEntities);

    const stored = this.repository.getRiskState(scope);
    const normalized = normalizeHaltFlags(stored?.halt_flags ?? null);
    const storedFlags: HaltFlags = normalized.kind === 'valid' ? normalized.halt_flags : 'none';
    const cancelAvailable = positions !== null && orders !== null;
    const assessment =
      cancelAvailable && account !== null && stored !== undefined
        ? this.buildAssessment(at, account, positions as LivePosition[], orders as LiveOrder[], stored)
        : null;

    return {
      orders: orders ?? [],
      positions: positions ?? [],
      cancel_available: cancelAvailable,
      protection,
      assessment,
      stored_flags: storedFlags,
    };
  }

  private buildAssessment(
    at: string,
    accountEquity: string,
    positions: readonly LivePosition[],
    orders: readonly LiveOrder[],
    stored: RiskStateRow,
  ): HaltAssessmentEvidence | null {
    const scope = this.scope;
    const normalized = normalizeHaltFlags(stored.halt_flags);
    if (normalized.kind !== 'valid') return null;
    const highWater = riskDecimal(stored.high_water);
    if (highWater === null || highWater.isNegative()) return null;

    let locked: Decimal | null = null;
    try {
      const raw = this.options.evidence.lockedRisk(scope);
      locked = raw === null ? null : riskDecimal(raw);
    } catch {
      locked = null;
    }
    if (locked === null || !locked.isPositive()) return null;

    let anchors: ReturnType<typeof resolveRiskAnchors> | null = null;
    try {
      anchors = resolveRiskAnchors({
        scope,
        at,
        day_anchor: stored.day_anchor,
        week_anchor: stored.week_anchor,
        boundary: (boundaryScope, periodStart) =>
          this.options.evidence.boundary(boundaryScope, periodStart),
      });
    } catch {
      anchors = null;
    }
    if (anchors === null) return null;
    const day = anchors.day;
    const week = anchors.week;
    if (day === null || week === null) return null;

    const activePositions = positions.filter(
      position => position.state !== 'closed' && (riskDecimal(position.quantity)?.isPositive() ?? false),
    );
    const activeOrder = orders.find(order => ACTIVE_ORDER_STATES.has(order.state));
    const instId = activePositions[0]?.instId ?? activeOrder?.instId ?? orders[0]?.instId ?? null;
    if (instId === null) return null;
    const activePositionFacts = activePositions.map(position => ({
      position_id: position.position_id,
      instId: position.instId,
      quantity: position.quantity,
      ownership: position.ownership,
    }));

    let verified: ReturnType<typeof verifyAccountRiskObservation> = null;
    try {
      verified = verifyAccountRiskObservation({
        scope,
        at,
        instId,
        positions: activePositionFacts,
        max_age_ms: this.options.evidence.max_age_ms,
        snapshot: this.options.evidence.snapshot({ ...scope, at, instId, positions: activePositionFacts }),
      });
    } catch {
      verified = null;
    }
    if (verified === null) return null;

    const anchorEvidence: AnchorEvidence[] = [];
    if (day.changed && day.evidence !== null) {
      anchorEvidence.push({ period: 'day', anchor: day.anchor, basis: day.evidence });
    }
    if (week.changed && week.evidence !== null) {
      anchorEvidence.push({ period: 'week', anchor: week.anchor, basis: week.evidence });
    }

    return {
      halt_inputs: {
        halt_flags: normalized.halt_flags,
        locked_r: locked.toString(),
        high_water: highWater.toString(),
        adjusted_equity: accountEquity,
        day: {
          period: anchors.periods.day,
          opening_e: day.anchor.e,
          net_pnl: verified.net_pnl.toString(),
        },
        week: {
          period: anchors.periods.week,
          opening_e: week.anchor.e,
          net_pnl: verified.net_pnl.toString(),
        },
      },
      risk_state: stored,
      day_anchor: day.anchor,
      week_anchor: week.anchor,
      anchor_evidence: anchorEvidence,
      sources: verified.sources,
    };
  }

  private async readProtection(): Promise<LiveProtectionReport> {
    try {
      const snapshot = await this.options.protectionPort.queryProtectionOrders(this.scope);
      if (!isRecord(snapshot) || !Array.isArray(snapshot.entities)) {
        return { status: 'unread', orders: [] };
      }
      const orders: LiveProtectionOrder[] = [];
      for (const entity of snapshot.entities) {
        if (!isRecord(entity)) return { status: 'unread', orders: [] };
        orders.push({ ...entity } as unknown as LiveProtectionOrder);
      }
      const confirmed =
        orders.length > 0 && orders.every(order => order.confirmation === 'confirmed');
      return { status: confirmed ? 'confirmed' : 'unconfirmed', orders };
    } catch {
      return { status: 'unread', orders: [] };
    }
  }

  // ---------------------------------------------------------- 撤单执行

  private async executeCancellations(
    targets: readonly ManagedCancelTarget[],
    positions: readonly LivePosition[],
    keptCount: number,
  ): Promise<CancelExecution> {
    if (this.options.transport.writable !== true) {
      // 无写通道：零调用、不声称归零、不放宽闸门。
      return {
        cancel_status: 'unconfirmed',
        cancelled_count: 0,
        kept_count: keptCount,
        pending_count: targets.length,
      };
    }
    for (const target of targets) {
      try {
        await this.options.transport.cancelOrder({ exchange_order_id: target.entity_id });
      } catch {
        // 失败单逐条只记计数：不重试放大、不放宽闸门。
      }
    }

    let requery: readonly LiveOrder[] | null = null;
    const nowMs = riskTime(this.options.now());
    if (Number.isFinite(nowMs)) {
      try {
        const snapshot = await this.options.ordersPort.queryOrders(this.scope);
        const entities = readSnapshotEntities<unknown>(snapshot, this.scope, nowMs);
        requery = entities === null ? null : asLiveOrders(entities);
      } catch {
        requery = null;
      }
    }
    if (requery === null) {
      return {
        cancel_status: 'unconfirmed',
        cancelled_count: 0,
        kept_count: keptCount,
        pending_count: targets.length,
      };
    }
    const remaining = planEntryCancellations(requery, positions);
    const targetIds = new Set(targets.map(target => target.entity_id));
    const stillActive = remaining.filter(target => targetIds.has(target.entity_id)).length;
    const cancelled = targets.length - stillActive;
    const pending = remaining.length;
    return {
      cancel_status: pending === 0 ? 'confirmed' : 'partial',
      cancelled_count: cancelled,
      kept_count: keptCount,
      pending_count: pending,
    };
  }

  // ---------------------------------------------------------- 审计行

  private entityId(): string {
    return `${this.scope.mode}:${maskLiveAccountId(this.scope.account_id)}`;
  }

  private riskChanges(decision: ManagedHaltDecision, assessment: HaltAssessmentEvidence) {
    return decision.changes.map((change, index) => ({
      reason_code: change.reason_code,
      evidence: {
        ...change,
        unit: 'USDT',
        locked_r: assessment.halt_inputs.locked_r,
        sources: assessment.sources,
        ...(index === 0 && assessment.anchor_evidence.length > 0
          ? { anchors: assessment.anchor_evidence }
          : {}),
      },
    }));
  }

  private haltRow(
    input: ManagedHaltContext,
    trigger: ManagedHaltTrigger,
    eventId: string,
  ): Omit<AuditEventRow, keyof TradeScope> {
    return {
      event_id: eventId,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: 'host.toggle',
      entity_type: ARM_GATE_ENTITY_TYPE,
      entity_id: this.entityId(),
      request_id: input.request_id,
      before_state: JSON.stringify({ armed: true }),
      after_state: JSON.stringify({ armed: false }),
      reason_code: null,
      payload: JSON.stringify({ kind: HALT_KIND, trigger }),
    };
  }

  private resumeRow(
    input: ManagedResumeContext,
    eventId: string,
  ): Omit<AuditEventRow, keyof TradeScope> {
    return {
      event_id: eventId,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: 'host.toggle',
      entity_type: ARM_GATE_ENTITY_TYPE,
      entity_id: this.entityId(),
      request_id: input.request_id,
      before_state: JSON.stringify({ armed: false }),
      after_state: JSON.stringify({ armed: true }),
      reason_code: null,
      payload: JSON.stringify({ kind: RESUME_KIND, watermark: input.occurred_at }),
    };
  }

  private unknownRow(
    input: ManagedHaltContext,
    eventId: string,
  ): Omit<AuditEventRow, keyof TradeScope> {
    return {
      event_id: eventId,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: 'risk.reject',
      entity_type: MANAGED_HALT_ENTITY_TYPE,
      entity_id: this.entityId(),
      request_id: input.request_id,
      before_state: null,
      after_state: null,
      reason_code: 'unknown_state_reconcile_required',
      payload: JSON.stringify({ kind: UNKNOWN_KIND }),
    };
  }

  private cancelRow(
    input: ManagedHaltContext,
    eventId: string,
    execution: CancelExecution,
  ): Omit<AuditEventRow, keyof TradeScope> {
    return {
      event_id: eventId,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: 'config.change',
      entity_type: MANAGED_HALT_ENTITY_TYPE,
      entity_id: this.entityId(),
      request_id: input.request_id,
      before_state: null,
      after_state: JSON.stringify({ cancel_status: execution.cancel_status }),
      reason_code: null,
      payload: JSON.stringify({
        kind: CANCEL_KIND,
        cancel_status: execution.cancel_status,
        cancelled_count: execution.cancelled_count,
        kept_count: execution.kept_count,
        pending_count: execution.pending_count,
      }),
    };
  }

  // ---------------------------------------------------------- 幂等与辅助

  private triggerOf(decision: ManagedHaltDecision): ManagedHaltTrigger {
    const flag = decision.changes[0]?.flag ?? this.firstActiveFlag(decision.halt_flags);
    switch (flag) {
      case 'daily_stop':
        return 'daily_stop';
      case 'weekly_stop':
        return 'weekly_stop';
      case 'drawdown_stop':
        return 'drawdown_stop';
      default:
        // stop 决策必有旗标；落到 manual_estop 只为保持返回值有确定类型。
        return 'manual_estop';
    }
  }

  private firstActiveFlag(haltFlags: HaltFlags): HaltFlag | undefined {
    if (haltFlags === 'none') return undefined;
    const flag = haltFlags.split(',')[0];
    return flag === 'daily_stop' || flag === 'weekly_stop' || flag === 'drawdown_stop'
      ? flag
      : undefined;
  }

  private storedFlags(): HaltFlags {
    const normalized = normalizeHaltFlags(this.repository.getRiskState(this.scope)?.halt_flags ?? null);
    return normalized.kind === 'valid' ? normalized.halt_flags : 'none';
  }

  private bumpVersion(): void {
    this.stateVersion += 1;
  }

  private resumeRejected(reason: RecoveryGateReasonCode): ManagedResumeOutcome {
    return {
      ok: false,
      changed: false,
      armed: this.options.gate.isArmed,
      reason_code: reason,
      watermark: null,
      audit_event_id: '',
      duplicate: false,
    };
  }

  private findHostTogglePrior(requestId: string): AuditEventRow | undefined {
    return this.repository.findAuditEventByRequest(
      this.scope,
      requestId,
      'host.toggle',
      ARM_GATE_ENTITY_TYPE,
    );
  }

  /** 同一 `applyHalt` 请求的其余落库行（未知拒绝 / 撤单结果 / 旗标变化）。 */
  private findManagedPrior(requestId: string): AuditEventRow | undefined {
    const scope = this.scope;
    const managed =
      this.repository.findAuditEventByRequest(scope, requestId, 'risk.reject', MANAGED_HALT_ENTITY_TYPE) ??
      this.repository.findAuditEventByRequest(scope, requestId, 'config.change', MANAGED_HALT_ENTITY_TYPE);
    if (managed !== undefined) return managed;
    // R-74-2：同 `request_id` 的 `config.change`/`risk_state` 行可能由其它
    // `writeRiskChanges` 调用方产生，不属本服务的 applyHalt 重放。认重放会返回
    // `status:'stop'` 却不落旗标、不切闸门、零新审计（停机 fail-open）。
    if (this.repository.findAuditEventByRequest(scope, requestId, 'config.change', 'risk_state') !== undefined) {
      throw this.duplicateIdError(requestId, '请求标识已用于其它风险状态变更');
    }
    return undefined;
  }

  /**
   * 闸门切换审计的语义类别（R-74-1）：只认三个已知 `kind`；无法解析或缺失
   * 一律 `unknown`，按跨类处理，不得视为重放。
   */
  private hostToggleKind(row: AuditEventRow): 'managed_halt' | 'manual_halt' | 'manual_resume' | 'unknown' {
    const kind = this.parsePayload(row.payload)?.kind;
    return kind === 'managed_halt' || kind === 'manual_halt' || kind === 'manual_resume'
      ? kind
      : 'unknown';
  }

  private hostToggleDirection(row: AuditEventRow): string | null {
    const toggle = this.parsePayload(row.payload)?.toggle;
    return typeof toggle === 'string' ? toggle : null;
  }

  private duplicateIdError(
    requestId: string,
    message = '请求标识已用于不同语义的闸门切换',
  ): TradeError {
    return new TradeError('trade_duplicate_id', message, { request_id: requestId });
  }

  /** 同一 `request_id` 重放：返回首次结论与 `event_id`，不再读端口、不再撤单、不写审计。 */
  private replayOutcome(requestId: string): ManagedHaltOutcome {
    const scope = this.scope;
    const toggle = this.repository.findAuditEventByRequest(scope, requestId, 'host.toggle', ARM_GATE_ENTITY_TYPE);
    const reject = this.repository.findAuditEventByRequest(scope, requestId, 'risk.reject', MANAGED_HALT_ENTITY_TYPE);
    const cancel = this.repository.findAuditEventByRequest(scope, requestId, 'config.change', MANAGED_HALT_ENTITY_TYPE);
    const riskChange = this.repository.findAuditEventByRequest(scope, requestId, 'config.change', 'risk_state');
    const cancelPayload = this.parsePayload(cancel?.payload ?? null);
    const togglePayload = this.parsePayload(toggle?.payload ?? null);
    const riskPayload = this.parsePayload(riskChange?.payload ?? null);
    const status: ManagedHaltStatus = reject !== undefined ? 'unknown' : 'stop';
    const haltFlags = this.storedFlags();
    // R-74-3：重放的 reason_code 与首次结论对齐——未知拒绝行 → 旗标审计行 → 由
    // 实时旗标推导；不改 payload、不读端口。
    const reasonCode =
      this.recoveryReason(reject?.reason_code ?? riskChange?.reason_code ?? null) ??
      haltRejection(haltFlags);
    const trigger =
      this.triggerFromPayload(togglePayload) ?? this.triggerFromFlag(riskPayload?.flag);
    return {
      status,
      halt_flags: haltFlags,
      trigger,
      changed: false,
      armed: this.options.gate.isArmed,
      cancel_status: this.cancelStatusFromPayload(cancelPayload),
      cancel_targets: [],
      cancelled_count: this.countFromPayload(cancelPayload, 'cancelled_count'),
      kept_count: this.countFromPayload(cancelPayload, 'kept_count'),
      pending_count: this.countFromPayload(cancelPayload, 'pending_count'),
      protection_orders: 0,
      reason_code: reasonCode,
      audit_event_id:
        toggle?.event_id ?? reject?.event_id ?? riskChange?.event_id ?? cancel?.event_id ?? '',
      audit_event_ids: [riskChange?.event_id, toggle?.event_id, reject?.event_id, cancel?.event_id].filter(
        (eventId): eventId is string => eventId !== undefined,
      ),
      duplicate: true,
      abandoned: false,
    };
  }

  private parsePayload(payload: string | null): Record<string, unknown> | null {
    if (payload === null) return null;
    try {
      const parsed: unknown = JSON.parse(payload);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private triggerFromPayload(payload: Record<string, unknown> | null): ManagedHaltTrigger | null {
    const trigger = payload?.trigger;
    return trigger === 'daily_stop' ||
      trigger === 'weekly_stop' ||
      trigger === 'drawdown_stop' ||
      trigger === 'manual_estop'
      ? trigger
      : null;
  }

  /** 无 `host.toggle` 的停机（闸门已 disarmed 时）从旗标审计的 `flag` 还原 trigger。 */
  private triggerFromFlag(value: unknown): ManagedHaltTrigger | null {
    switch (value) {
      case 'daily_stop':
      case 'weekly_stop':
      case 'drawdown_stop':
        return value;
      default:
        return null;
    }
  }

  private cancelStatusFromPayload(payload: Record<string, unknown> | null): ManagedCancelStatus | null {
    const status = payload?.cancel_status;
    return status === 'confirmed' || status === 'partial' || status === 'unconfirmed' ? status : null;
  }

  private countFromPayload(payload: Record<string, unknown> | null, key: string): number {
    const value = payload?.[key];
    return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
  }

  /** 审计行里的 `reason_code` 是开放字符串；重放时只认已声明的稳定码，其余按 null。 */
  private recoveryReason(value: string | null | undefined): RecoveryGateReasonCode | null {
    switch (value) {
      case 'unknown_state_reconcile_required':
      case 'protection_unconfirmed':
      case 'risk_trading_disarmed':
      case 'risk_daily_stop':
      case 'risk_weekly_stop':
      case 'risk_drawdown_stop':
        return value;
      default:
        return null;
    }
  }
}
