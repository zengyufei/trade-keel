/**
 * 时间禁入门禁服务（#38 契约 v1 G-02 / G-03 / G-04）。
 *
 * 唯一门禁实现：手动、策略 A、策略 B 三条「新增风险」路径都调用它。
 *
 * 判定输入只有三样：持久化的 enabled、注入的可信时钟证据、`calculateSchedule`。
 * 本模块**不**用 `new Date()` 裁决、**不**在渲染层复算窗口、**不**新增领域码。
 *
 * - 门禁结果里的 `reason` 是显示态原因，只进快照 / 回执；
 * - 拒绝原因沿用既有 §9.2 码：时间窗 `time_window_blocked`，时钟 / 日程不可用
 *   `unknown_state_reconcile_required`；
 * - `unlock_at_beijing` 只在时钟可信且日程有效时给出；时钟不可用时一律 `null`，
 *   绝不由候选开放时刻推算。
 */

import { TradeError } from './errors';
import { makeScope, type TradeScope } from './modes';
import { listPendingEntryOrders } from './pending-entry-orders';
import { TradeRepository, type TradeTransactionalPort } from './repository';
import { calculateSchedule } from './time-gate';
import { parseTrustedInstant, verifyTrustedClock, type TrustedClockEvidence } from './trusted-clock';

/** 显示态原因；只允许进快照 / 回执，不得写入 `reason_code` 或意图 payload。 */
export type TimeGateReason = 'open' | 'daily_window' | 'weekend_lock' | 'clock_unavailable' | 'disabled';

/** 本模块只引用既有 §9.2 码，不新增领域码。 */
export type TimeGateDomainCode = 'time_window_blocked' | 'unknown_state_reconcile_required';

export interface TimeGateClockView {
  readonly status: 'trusted' | 'unavailable';
  readonly source: string | null;
  readonly observed_at: string | null;
  readonly offset_ms: string | null;
}

export interface TimeGateResult {
  readonly enabled: boolean;
  readonly blocked: boolean;
  readonly reason: TimeGateReason;
  readonly domain_code: TimeGateDomainCode | null;
  /** 仅时钟可信且 schedule 有效时给出；其余一律 null。 */
  readonly unlock_at_beijing: string | null;
  readonly clock: TimeGateClockView;
}

export interface TimeGateEvaluateInput {
  readonly enabled: boolean;
  readonly now: string;
  readonly evidence: TrustedClockEvidence | null;
}

const BEIJING = 'Asia/Shanghai';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** 北京时间星期（0=周日 … 6=周六）；时区数据不可用时返回 `null`。 */
function beijingWeekday(now: string): number | null {
  const timestamp = parseTrustedInstant(now);
  if (timestamp === null) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: BEIJING, weekday: 'short' })
      .formatToParts(new Date(timestamp));
    const value = parts.find(part => part.type === 'weekday')?.value;
    const index = value === undefined ? -1 : WEEKDAYS.indexOf(value);
    return index < 0 ? null : index;
  } catch {
    // 时区数据异常：按时钟不可用处理（fail closed），不猜窗口。
    return null;
  }
}

function clockView(trusted: TrustedClockEvidence | null): TimeGateClockView {
  return trusted === null
    ? { status: 'unavailable', source: null, observed_at: null, offset_ms: null }
    : {
        status: 'trusted',
        source: trusted.source,
        observed_at: trusted.observed_at,
        offset_ms: trusted.offset_ms,
      };
}

/**
 * 纯判定：把 `enabled`、可信时钟证据与 `calculateSchedule` 映射成 `TimeGateResult`。
 *
 * 映射固定：
 * - `enabled=false` → 不阻断，`reason='disabled'`，仍回报时钟状态；
 * - 时钟不可信或日程输入无效 → 阻断，`clock_unavailable` + `unknown_state_reconcile_required`；
 * - 受限时段 → `daily_window` / `weekend_lock`（北京时间周六日优先）+ `time_window_blocked`；
 * - 开放 → `open`。
 */
export function evaluateTimeGate(input: TimeGateEvaluateInput): TimeGateResult {
  const trusted = verifyTrustedClock(input.evidence, input.now);
  const clock = clockView(trusted);

  if (!input.enabled) {
    return {
      enabled: false,
      blocked: false,
      reason: 'disabled',
      domain_code: null,
      unlock_at_beijing: null,
      clock,
    };
  }

  if (trusted === null) {
    return {
      enabled: true,
      blocked: true,
      reason: 'clock_unavailable',
      domain_code: 'unknown_state_reconcile_required',
      unlock_at_beijing: null,
      clock,
    };
  }

  const schedule = calculateSchedule(input.now);
  if (schedule.input_valid !== true) {
    return {
      enabled: true,
      blocked: true,
      reason: 'clock_unavailable',
      domain_code: 'unknown_state_reconcile_required',
      unlock_at_beijing: null,
      clock,
    };
  }

  if (schedule.matches_restricted_period !== true) {
    return {
      enabled: true,
      blocked: false,
      reason: 'open',
      domain_code: null,
      unlock_at_beijing: null,
      clock,
    };
  }

  const weekday = beijingWeekday(input.now);
  if (weekday === null) {
    return {
      enabled: true,
      blocked: true,
      reason: 'clock_unavailable',
      domain_code: 'unknown_state_reconcile_required',
      unlock_at_beijing: null,
      clock,
    };
  }

  const weekend = weekday === 6 || weekday === 0;
  return {
    enabled: true,
    blocked: true,
    reason: weekend ? 'weekend_lock' : 'daily_window',
    domain_code: 'time_window_blocked',
    unlock_at_beijing: schedule.next_open_candidate_beijing,
    clock,
  };
}

export interface TimeGateServiceOptions {
  /** 本机状态库端口（读写 `time_gate_config` 与清扫订单）。 */
  readonly database: TradeTransactionalPort;
  readonly scope: TradeScope;
  /** 宿主注入的时钟证据；读不到返回 null（fail closed）。 */
  readonly clock: () => TrustedClockEvidence | null;
}

/** 启用 / 关闭的持久化状态（缺行 = 默认启用）。 */
export class TimeGateService {
  private readonly db: TradeTransactionalPort;
  private readonly scope: TradeScope;
  private readonly repository: TradeRepository;
  private readonly clock: () => TrustedClockEvidence | null;

  constructor(options: TimeGateServiceOptions) {
    this.db = options.database;
    this.scope = makeScope(options.scope.mode, options.scope.account_id);
    this.repository = new TradeRepository(this.db, this.scope);
    this.clock = options.clock;
  }

  get boundScope(): TradeScope {
    return this.scope;
  }

  /** 读取显式持久化的开关；缺行返回 `null`。 */
  readEnabled(scope: TradeScope = this.scope): boolean | null {
    this.repository.assertScope(scope);
    const row = this.db.get<{ enabled: number }>(
      `SELECT enabled FROM time_gate_config WHERE mode = ? AND account_id = ?`,
      [this.scope.mode, this.scope.account_id],
    );
    return row === undefined ? null : row.enabled === 1;
  }

  /** 有效开关：缺行默认启用。 */
  isEnabled(scope: TradeScope = this.scope): boolean {
    return this.readEnabled(scope) ?? true;
  }

  /** 只读判定：无副作用（不清扫、不写库）。 */
  evaluate(now: string): TimeGateResult {
    return evaluateTimeGate({ enabled: this.isEnabled(), now, evidence: this.clock() });
  }

  /**
   * 清扫入口：判定后仅在 `blocked` 时撤销手动来源的未终结入场委托。
   *
   * 只改订单状态，不碰持仓 / 保护 / 退出计划；
   * 策略来源的入场单由各自入口的既有取消路径处理（保留其释放占用语义）。
   */
  refresh(now: string): { readonly result: TimeGateResult; readonly canceled: string[] } {
    const result = this.evaluate(now);
    const canceled: string[] = [];
    if (!result.blocked || parseTrustedInstant(now) === null) {
      return { result, canceled };
    }
    const pending = listPendingEntryOrders(this.db, this.scope)
      .filter(order => order.reduce_only === 0 &&
        order.exchange_order_id === null &&
        order.source?.startsWith('strategy_') !== true)
      .sort((left, right) => left.client_order_id.localeCompare(right.client_order_id));
    for (const order of pending) {
      this.repository.updateOrder(this.scope, { ...order, state: 'canceled', updated_at: now });
      canceled.push(order.client_order_id);
    }
    return { result, canceled };
  }
}

export interface TimeGateSetEnabledOptions {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
  /** 本次开关变更所依据的时钟证据；缺省按 `null` 处理。 */
  readonly evidence?: TrustedClockEvidence | null;
}

function parseAuditEnabled(afterState: string | null): boolean | null {
  if (afterState === null) return null;
  try {
    const parsed: unknown = JSON.parse(afterState);
    if (parsed !== null && typeof parsed === 'object' && 'enabled' in parsed &&
        typeof parsed.enabled === 'boolean') {
      return parsed.enabled;
    }
  } catch {
    // 审计状态不可解析时按「结果不同」处理，宁可拒绝重复请求。
  }
  return null;
}

/**
 * 启用 / 关闭持久化（G-04）。
 *
 * 单写事务内：作用域校验 → `request_id` 幂等 → 读前值 → 写表 →
 * `config.change` 审计（走 `TradeRepository.appendAuditEvent`）。任一步失败整事务回滚。
 */
export class TimeGateSettings {
  private readonly db: TradeTransactionalPort;
  private readonly scope: TradeScope;
  private readonly repository: TradeRepository;

  constructor(db: TradeTransactionalPort, scope: TradeScope) {
    this.db = db;
    this.scope = makeScope(scope.mode, scope.account_id);
    this.repository = new TradeRepository(db, this.scope);
  }

  get boundScope(): TradeScope {
    return this.scope;
  }

  readEnabled(scope: TradeScope = this.scope): boolean | null {
    this.repository.assertScope(scope);
    const row = this.db.get<{ enabled: number }>(
      `SELECT enabled FROM time_gate_config WHERE mode = ? AND account_id = ?`,
      [this.scope.mode, this.scope.account_id],
    );
    return row === undefined ? null : row.enabled === 1;
  }

  isEnabled(scope: TradeScope = this.scope): boolean {
    return this.readEnabled(scope) ?? true;
  }

  /**
   * 设置开关；返回生效值。
   *
   * 同一 `request_id` 同结果视为成功，不同结果抛 `trade_duplicate_id`。
   */
  setEnabled(scope: TradeScope, enabled: boolean, options: TimeGateSetEnabledOptions): boolean {
    this.repository.assertScope(scope);
    if (typeof enabled !== 'boolean') {
      throw new TradeError('trade_invalid_argument', '时间禁入开关必须是布尔值', {});
    }
    const actor = options?.actor;
    const requestId = options?.request_id;
    const occurredAt = options?.occurred_at;
    if (typeof actor !== 'string' || actor.trim() === '' ||
        typeof requestId !== 'string' || requestId.trim() === '' ||
        typeof occurredAt !== 'string' || parseTrustedInstant(occurredAt) === null) {
      throw new TradeError('trade_invalid_argument', '开关变更主体、请求标识与时间不能为空');
    }
    return this.repository.writeTransaction(() => {
      const existing = this.repository.findAuditEventByRequest(
        this.scope, requestId, 'config.change', 'time_gate');
      if (existing !== undefined) {
        if (parseAuditEnabled(existing.after_state) === enabled) return enabled;
        throw new TradeError('trade_duplicate_id', '请求标识已用于不同的时间禁入开关变更');
      }

      const before = this.isEnabled();
      this.db.run(
        `INSERT INTO time_gate_config (mode, account_id, enabled, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (mode, account_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
        [this.scope.mode, this.scope.account_id, enabled ? 1 : 0, occurredAt],
      );
      const evidence = options.evidence ?? null;
      this.repository.appendAuditEvent(this.scope, {
        event_id: `evt_time_gate_${requestId}`,
        occurred_at: occurredAt,
        actor,
        action: 'config.change',
        entity_type: 'time_gate',
        entity_id: 'time_gate',
        request_id: requestId,
        before_state: JSON.stringify({ enabled: before }),
        after_state: JSON.stringify({ enabled }),
        reason_code: null,
        payload: JSON.stringify({
          source: evidence?.source ?? null,
          observed_at: evidence?.observed_at ?? null,
          sync_healthy: evidence?.sync_healthy ?? null,
          offset_ms: evidence?.offset_ms ?? null,
        }),
      });
      return enabled;
    });
  }
}
