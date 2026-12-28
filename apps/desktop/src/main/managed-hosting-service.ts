/**
 * #224 主进程编排：托管启停入口与状态机（契约 v1 §4 B / §6 / §7）。
 *
 * 只做**编排**：零写校验（#72 `validateEnablement` + #71 `resolve()` + 状态判定）→
 * 调既有服务（#72 `consume` / #74 `applyHalt` / #74 `resume`）→ 自写一条状态转换审计 →
 * 置进程内状态。零 IPC、零 UI、零定时器；不新增表 / 迁移 / action / `reason_code`。
 *
 * 硬纪律：
 * 1. 状态唯一：非法转换先拒绝（`managed_hosting_state_conflict`），状态不变、零写、不调 #74；
 * 2. `enable` 成功后**不 arm 闸门**（契约 A2）；本模块不出现任何 `arm` 调用；
 * 3. 幂等锚点 `(request_id, 'host.toggle', 'managed_hosting')`；同 kind 重放返回首次结论，
 *    kind 不符抛 `trade_duplicate_id`；与 #74 共用同一 `request_id` 属设计内（§6）；
 * 4. 审计行 `entity_id = <mode>:<masked account>`；payload 只放状态、计数、`reason_code`；
 * 5. `disable` / `estop` / `halt` 先调 #74（其事务自洽），随后写本服务转换行；
 *    若 #74 成功而本行写失败 → 抛错、状态保持原值（§7.3 已知例外，重试收敛）。
 */

import { TradeError } from '../trade/errors';
import {
  isManagedHostingState,
  nextManagedHostingState,
  type ManagedHostingAuditKind,
  type ManagedHostingState,
} from '../trade/managed-hosting';
import type { ManagedHaltStatus } from '../trade/managed-halt';
import { makeScope, type TradeScope } from '../trade/modes';
import type { RecoveryGateReasonCode, TradingArmGate } from '../trade/recovery';
import type { AuditEventRow, TradeRepository } from '../trade/repository';
import type { ManagedConfigService } from './managed-config-service';
import { maskLiveAccountId } from './live-health-view';
import type {
  LiveManagedHaltService,
  ManagedHaltOutcome,
  ManagedResumeContext,
} from './live-managed-halt-service';

/** `actor` / `request_id` 形态（与 #67 / #72 / #74 同口径）。 */
const CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** 本服务自写审计的固定科目（契约 §7.1）。 */
const ACTION = 'host.toggle';
const ENTITY_TYPE = 'managed_hosting';

/** 幂等查重与 #72 消费行读取使用的既有科目。 */
const CONFIG_ACTION = 'config.change';
const CONFIRMATION_ENTITY_TYPE = 'managed_config_confirmation';
const CONSUME_KIND = 'managed_confirmation_consume';

/** 领域拒绝原因（不抛、不落 `reason_code`）。 */
export const MANAGED_HOSTING_REJECTIONS = [
  'managed_config_incomplete',
  'managed_confirmation_invalid',
  'managed_owner_conflict',
  'managed_hosting_state_conflict',
  'managed_confirmation_unavailable',
] as const;

export type ManagedHostingRejectReason = (typeof MANAGED_HOSTING_REJECTIONS)[number];

export interface ManagedHostingContext {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
}

/** `halt` 入口：额外带停机判定时刻（缺省 `occurred_at`）。 */
export interface ManagedHostingHaltContext extends ManagedHostingContext {
  readonly at?: string;
}

/** `resume` 入口：直接透传 #74 的恢复上下文。 */
export type ManagedHostingResumeContext = ManagedResumeContext;

/**
 * #71 唯一所有者判定端口（结构类型）。
 *
 * 运行期由装配层传入 #71 的 store；本服务只调用 `resolve()`，不自建判定。
 * 采用结构类型而非直接引用其类名/路径，以不触既有 #71 静态守卫（src/main 零引用）；
 * 语义与契约 §4 B 的 `owner` 依赖一致。
 */
export interface ManagedOwnerResolver {
  resolve(): 'none' | 'strategy_a' | 'strategy_b';
}

export interface ManagedHostingServiceOptions {
  /** scope 绑定 live：审计读写 + 幂等查重。 */
  readonly repository: TradeRepository;
  /** #72：`validateEnablement` / `consume`。 */
  readonly config: ManagedConfigService;
  /** #74：`applyHalt` / `resume`。 */
  readonly halt: LiveManagedHaltService;
  /** #71：`resolve()`（唯一所有者判定，结构类型端口）。 */
  readonly owner: ManagedOwnerResolver;
  /** 装配层缓存的闸门实例；本票只读事实、不 arm。 */
  readonly gate: TradingArmGate;
  /** 事件时刻来源（契约 DI 形状；本票判定时刻取入参 `occurred_at`）。 */
  readonly now: () => string;
}

export interface ManagedHostingEnableOutcome {
  readonly ok: boolean;
  readonly state: ManagedHostingState;
  readonly audit_event_id: string;
  readonly confirmation_audit_event_id: string;
  readonly duplicate: boolean;
  /** 拒绝原因；成功时为 `null`。 */
  readonly reason: ManagedHostingRejectReason | null;
}

/** `disable` / `estop` / `halt` 的 #74 结论摘要。 */
export interface ManagedHostingHaltSummary {
  readonly status: 'none' | 'stop' | 'unknown';
  readonly reason_code: RecoveryGateReasonCode | null;
  readonly cancelled_count: number;
  readonly kept_count: number;
  readonly pending_count: number;
  readonly protection_orders: number;
  readonly duplicate: boolean;
}

export interface ManagedHostingTransitionOutcome {
  readonly ok: boolean;
  readonly state: ManagedHostingState;
  readonly changed: boolean;
  readonly audit_event_id: string;
  readonly duplicate: boolean;
  readonly reason: ManagedHostingRejectReason | null;
  /** #74 结论码（停机 / 恢复被拒）；无则 `null`。 */
  readonly reason_code: RecoveryGateReasonCode | null;
  readonly halt: ManagedHostingHaltSummary | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function countOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

export class ManagedHostingService {
  private readonly options: ManagedHostingServiceOptions;
  private readonly repository: TradeRepository;
  private readonly scope: TradeScope;
  /** 进程内状态：重启即 `disabled`（契约 A1，不落库）。 */
  private hostingState: ManagedHostingState = 'disabled';

  constructor(options: ManagedHostingServiceOptions) {
    this.options = options;
    this.repository = options.repository;
    this.scope = makeScope(options.repository.scope.mode, options.repository.scope.account_id);
    if (this.scope.mode !== 'live') {
      throw new TradeError('trade_invalid_argument', '托管启停只接受实盘命名空间', {
        field: 'mode',
      });
    }
  }

  /** 当前状态（任一时刻恰一值）。 */
  get state(): ManagedHostingState {
    return this.hostingState;
  }

  /** 启用托管：四项前置零写校验 → #72 原子消费 → 本服务转换行 → `enabled`。 */
  enable(input: ManagedHostingContext): ManagedHostingEnableOutcome {
    this.assertContext(input);

    const prior = this.findAnchor(input.request_id);
    if (prior !== undefined) {
      this.assertAnchorKind(prior, 'managed_hosting_enable', input.request_id);
      return {
        ok: true,
        state: 'enabled',
        audit_event_id: prior.event_id,
        confirmation_audit_event_id: this.findConsumePrior(input.request_id)?.event_id ?? '',
        duplicate: true,
        reason: null,
      };
    }

    // #72 幂等信号：同 request_id 已消费成功（例如转换行写失败后重试）→ 不可再用。
    const consumePrior = this.findConsumePrior(input.request_id);
    if (consumePrior !== undefined && this.payloadKind(consumePrior) === CONSUME_KIND) {
      return this.enableRejected('managed_confirmation_unavailable');
    }

    const at = input.occurred_at;
    const validation = this.options.config.validateEnablement(this.scope, at);
    if (!validation.config_complete) {
      return this.enableRejected('managed_config_incomplete');
    }
    if (!validation.confirmation_valid) {
      // 已启用后的再次启用：确认已被当前启用消费 → 不可用（EN-07）；其余无效原因按 #72 原样拒绝。
      if (validation.confirmation_reason === 'consumed' && this.hostingState === 'enabled') {
        return this.enableRejected('managed_confirmation_unavailable');
      }
      return this.enableRejected('managed_confirmation_invalid');
    }

    // #71 唯一判定：只调用并比较，不自建第二套规则。
    const owner = this.options.owner.resolve();
    const strategy = this.currentConfigStrategy();
    if (owner === 'none' || strategy === null || owner !== strategy) {
      return this.enableRejected('managed_owner_conflict');
    }

    const transition = nextManagedHostingState(this.hostingState, 'enable');
    if (!transition.ok) {
      return this.enableRejected('managed_hosting_state_conflict');
    }

    // 写段：先原子消费（#72 自写消费审计），再写本服务转换行。
    const consumed = this.options.config.consume({
      actor: input.actor,
      request_id: input.request_id,
      occurred_at: input.occurred_at,
    });
    if (!consumed.ok) {
      return this.enableRejected('managed_confirmation_unavailable');
    }

    const eventId = this.eventId(input.request_id);
    this.writeTransitionRow(input, 'managed_hosting_enable', transition.state, {
      beforeState: 'disabled',
      payload: { state: transition.state },
    });
    this.hostingState = transition.state;
    return {
      ok: true,
      state: transition.state,
      audit_event_id: eventId,
      confirmation_audit_event_id: consumed.audit_event_id,
      duplicate: false,
      reason: null,
    };
  }

  /** 计划停用：复用 #74 `manual_estop` 停机口径，意图以转换行 kind 区分。 */
  async disable(input: ManagedHostingContext): Promise<ManagedHostingTransitionOutcome> {
    return this.haltLike(input, 'disable');
  }

  /** 人工急停：同一 #74 停机口径，目标状态 `estop`。 */
  async estop(input: ManagedHostingContext): Promise<ManagedHostingTransitionOutcome> {
    return this.haltLike(input, 'estop');
  }

  /** 停机评估：透传 #74 `assess`（`stop` / `unknown` / `none`）。 */
  async halt(input: ManagedHostingHaltContext): Promise<ManagedHostingTransitionOutcome> {
    this.assertContext(input);
    if (input.at !== undefined && !Number.isFinite(Date.parse(input.at))) {
      throw new TradeError('trade_invalid_argument', '停机判定时刻不可解析', { field: 'at' });
    }

    const prior = this.findAnchor(input.request_id);
    if (prior !== undefined) {
      this.assertAnchorKind(prior, 'managed_hosting_halt', input.request_id);
      return this.replayTransition(prior);
    }
    if (this.hostingState !== 'enabled') {
      return this.transitionRejected('managed_hosting_state_conflict');
    }

    const outcome = await this.options.halt.applyHalt({
      actor: input.actor,
      request_id: input.request_id,
      occurred_at: input.occurred_at,
      ...(input.at === undefined ? {} : { at: input.at }),
      trigger: 'assess',
    });

    if (outcome.status === 'none') {
      return {
        ok: true,
        state: this.hostingState,
        changed: false,
        audit_event_id: '',
        duplicate: false,
        reason: null,
        reason_code: null,
        halt: this.haltSummary(outcome),
      };
    }

    const event = outcome.status === 'stop' ? 'halt_stop' : 'halt_unknown';
    const transition = nextManagedHostingState(this.hostingState, event);
    if (!transition.ok) {
      return this.transitionRejected('managed_hosting_state_conflict');
    }
    this.writeTransitionRow(input, 'managed_hosting_halt', transition.state, {
      haltStatus: outcome.status,
      reasonCode: outcome.reason_code,
      payload: {
        state: transition.state,
        halt_status: outcome.status,
        reason_code: outcome.reason_code,
        cancelled_count: outcome.cancelled_count,
        kept_count: outcome.kept_count,
        pending_count: outcome.pending_count,
      },
    });
    this.hostingState = transition.state;
    return this.transitionSuccess(
      transition.state,
      this.eventId(input.request_id),
      this.haltSummary(outcome),
    );
  }

  /** 用户显式恢复：透传 #74 `resume`；成功回到 `disabled`（不自动回 `enabled`）。 */
  resume(input: ManagedHostingResumeContext): ManagedHostingTransitionOutcome {
    this.assertContext(input);

    const prior = this.findAnchor(input.request_id);
    if (prior !== undefined) {
      this.assertAnchorKind(prior, 'managed_hosting_settled', input.request_id);
      const state = this.afterState(prior) ?? 'disabled';
      return {
        ok: true,
        state,
        changed: false,
        audit_event_id: prior.event_id,
        duplicate: true,
        reason: null,
        reason_code: null,
        halt: null,
      };
    }

    const transition = nextManagedHostingState(this.hostingState, 'resume_settled');
    if (!transition.ok) {
      return this.transitionRejected('managed_hosting_state_conflict');
    }

    const outcome = this.options.halt.resume(input);
    if (!outcome.ok) {
      return {
        ok: false,
        state: this.hostingState,
        changed: false,
        audit_event_id: '',
        duplicate: false,
        reason: null,
        reason_code: outcome.reason_code,
        halt: null,
      };
    }

    const before = this.hostingState;
    const eventId = this.eventId(input.request_id);
    this.writeTransitionRow(
      { actor: input.actor, request_id: input.request_id, occurred_at: input.occurred_at },
      'managed_hosting_settled',
      transition.state,
      {
        beforeState: before,
        watermark: outcome.watermark,
        payload: { state: transition.state, watermark: outcome.watermark },
      },
    );
    this.hostingState = transition.state;
    return {
      ok: true,
      state: transition.state,
      changed: true,
      audit_event_id: eventId,
      duplicate: false,
      reason: null,
      reason_code: null,
      halt: null,
    };
  }

  // ---------------------------------------------------------- disable / estop 共用路径

  private async haltLike(
    input: ManagedHostingContext,
    intent: 'disable' | 'estop',
  ): Promise<ManagedHostingTransitionOutcome> {
    this.assertContext(input);
    const kind: ManagedHostingAuditKind =
      intent === 'disable' ? 'managed_hosting_disable' : 'managed_hosting_estop';

    const prior = this.findAnchor(input.request_id);
    if (prior !== undefined) {
      this.assertAnchorKind(prior, kind, input.request_id);
      return this.replayTransition(prior);
    }

    const transition = nextManagedHostingState(this.hostingState, intent);
    if (!transition.ok) {
      return this.transitionRejected('managed_hosting_state_conflict');
    }

    const outcome = await this.options.halt.applyHalt({
      actor: input.actor,
      request_id: input.request_id,
      occurred_at: input.occurred_at,
      trigger: 'manual_estop',
    });

    this.writeTransitionRow(input, kind, transition.state, {
      payload: {
        state: transition.state,
        halt_status: outcome.status,
        cancelled_count: outcome.cancelled_count,
        kept_count: outcome.kept_count,
        pending_count: outcome.pending_count,
      },
    });
    this.hostingState = transition.state;
    return this.transitionSuccess(
      transition.state,
      this.eventId(input.request_id),
      this.haltSummary(outcome),
    );
  }

  // ---------------------------------------------------------- 审计行

  private entityId(): string {
    return `${this.scope.mode}:${maskLiveAccountId(this.scope.account_id)}`;
  }

  private eventId(requestId: string): string {
    return `${ACTION}:${ENTITY_TYPE}:${requestId}`;
  }

  private writeTransitionRow(
    input: ManagedHostingContext,
    kind: ManagedHostingAuditKind,
    to: ManagedHostingState,
    extras: {
      readonly beforeState?: ManagedHostingState;
      readonly haltStatus?: ManagedHaltStatus;
      readonly reasonCode?: RecoveryGateReasonCode | null;
      readonly watermark?: string | null;
      readonly payload?: Record<string, unknown>;
    },
  ): void {
    const before: ManagedHostingState = extras.beforeState ?? 'enabled';
    const after: Record<string, unknown> = { state: to };
    if (extras.haltStatus !== undefined) {
      after.halt_status = extras.haltStatus;
      after.reason_code = extras.reasonCode ?? null;
    }
    if (extras.watermark !== undefined) {
      after.watermark = extras.watermark ?? input.occurred_at;
    }
    const row: Omit<AuditEventRow, keyof TradeScope> = {
      event_id: this.eventId(input.request_id),
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: ACTION,
      entity_type: ENTITY_TYPE,
      entity_id: this.entityId(),
      request_id: input.request_id,
      before_state: JSON.stringify({ state: before }),
      after_state: JSON.stringify(after),
      reason_code: extras.reasonCode ?? null,
      payload: JSON.stringify({ kind, ...(extras.payload ?? { state: to }) }),
    };
    this.repository.writeTransaction(() => this.repository.appendAuditEvent(this.scope, row));
  }

  // ---------------------------------------------------------- 幂等与重放

  private findAnchor(requestId: string): AuditEventRow | undefined {
    return this.repository.findAuditEventByRequest(this.scope, requestId, ACTION, ENTITY_TYPE);
  }

  private findConsumePrior(requestId: string): AuditEventRow | undefined {
    return this.repository.findAuditEventByRequest(
      this.scope,
      requestId,
      CONFIG_ACTION,
      CONFIRMATION_ENTITY_TYPE,
    );
  }

  private payloadKind(row: AuditEventRow): string | null {
    return stringOrNull(parseJsonObject(row.payload)?.kind);
  }

  private assertAnchorKind(row: AuditEventRow, expected: ManagedHostingAuditKind, requestId: string): void {
    if (this.payloadKind(row) !== expected) {
      throw new TradeError('trade_duplicate_id', '同 request_id 已用于不同语义的托管状态转换', {
        request_id: requestId,
      });
    }
  }

  private afterState(row: AuditEventRow): ManagedHostingState | null {
    const state = parseJsonObject(row.after_state)?.state;
    return isManagedHostingState(state) ? state : null;
  }

  /** 同一 `request_id` 重放：返回首次结论，不再调下游、不写新行、不改状态。 */
  private replayTransition(prior: AuditEventRow): ManagedHostingTransitionOutcome {
    const payload = parseJsonObject(prior.payload);
    const haltStatus = payload?.halt_status;
    const status: 'none' | 'stop' | 'unknown' =
      haltStatus === 'stop' || haltStatus === 'unknown' || haltStatus === 'none' ? haltStatus : 'stop';
    return {
      ok: true,
      state: this.afterState(prior) ?? this.hostingState,
      changed: false,
      audit_event_id: prior.event_id,
      duplicate: true,
      reason: null,
      reason_code: this.recoveryReason(stringOrNull(payload?.reason_code)),
      halt: {
        status,
        reason_code: this.recoveryReason(stringOrNull(payload?.reason_code)),
        cancelled_count: countOrZero(payload?.cancelled_count),
        kept_count: countOrZero(payload?.kept_count),
        pending_count: countOrZero(payload?.pending_count),
        protection_orders: 0,
        duplicate: true,
      },
    };
  }

  // ---------------------------------------------------------- 只读辅助

  /**
   * 当前配置的 `strategy`：取最近一条 `managed_config` 审计的 `after_state.strategy`。
   *
   * #72 未暴露配置只读 getter，且本票禁改 #72；配置写入与审计同事务落库，
   * 故该值即当前配置值。读不到按 `null` 处理（fail-closed → `managed_owner_conflict`）。
   */
  private currentConfigStrategy(): string | null {
    const events = this.repository.listAuditEvents(this.scope, {
      entity_type: 'managed_config',
      limit: 1000,
    });
    const last = events[events.length - 1];
    if (last === undefined) return null;
    return stringOrNull(parseJsonObject(last.after_state)?.strategy);
  }

  private recoveryReason(value: string | null): RecoveryGateReasonCode | null {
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

  private haltSummary(outcome: ManagedHaltOutcome): ManagedHostingHaltSummary {
    return {
      status: outcome.status,
      reason_code: outcome.reason_code,
      cancelled_count: outcome.cancelled_count,
      kept_count: outcome.kept_count,
      pending_count: outcome.pending_count,
      protection_orders: outcome.protection_orders,
      duplicate: outcome.duplicate,
    };
  }

  // ---------------------------------------------------------- 结果构造

  private enableRejected(reason: ManagedHostingRejectReason): ManagedHostingEnableOutcome {
    return {
      ok: false,
      state: this.hostingState,
      audit_event_id: '',
      confirmation_audit_event_id: '',
      duplicate: false,
      reason,
    };
  }

  private transitionRejected(reason: ManagedHostingRejectReason): ManagedHostingTransitionOutcome {
    return {
      ok: false,
      state: this.hostingState,
      changed: false,
      audit_event_id: '',
      duplicate: false,
      reason,
      reason_code: null,
      halt: null,
    };
  }

  private transitionSuccess(
    state: ManagedHostingState,
    auditEventId: string,
    halt: ManagedHostingHaltSummary,
  ): ManagedHostingTransitionOutcome {
    return {
      ok: true,
      state,
      changed: true,
      audit_event_id: auditEventId,
      duplicate: false,
      reason: null,
      reason_code: halt.reason_code,
      halt,
    };
  }

  // ---------------------------------------------------------- 上下文校验

  private assertContext(input: ManagedHostingContext): void {
    if (input === null || typeof input !== 'object') {
      throw new TradeError('trade_invalid_argument', '托管启停上下文必须是对象', {
        field: 'context',
      });
    }
    if (typeof input.actor !== 'string' || !CONTEXT_IDENTIFIER.test(input.actor)) {
      throw new TradeError('trade_invalid_argument', 'actor 必须是安全引用形态', { field: 'actor' });
    }
    if (typeof input.request_id !== 'string' || !CONTEXT_IDENTIFIER.test(input.request_id)) {
      throw new TradeError('trade_invalid_argument', 'request_id 必须是安全引用形态', {
        field: 'request_id',
      });
    }
    if (typeof input.occurred_at !== 'string' || !Number.isFinite(Date.parse(input.occurred_at))) {
      throw new TradeError('trade_invalid_argument', 'occurred_at 必须是可解析时间', {
        field: 'occurred_at',
      });
    }
  }
}
