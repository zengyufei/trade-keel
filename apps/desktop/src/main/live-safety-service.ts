/**
 * T7 密钥轮换演练 + 人工急停 / 解除 + 恢复对账的**主进程编排**（REQ-T7-04 / #67）。
 *
 * 本模块交付的是「只读模式下的安全演练与闸门就绪件」：
 *
 * - **轮换演练**：用两份占位 profile（A / B）与一份「旧凭证失效」占位 profile（stale）
 *   走演练流程；旧凭证失效时只读同步结论为 `unknown`（fail-closed）。本模块**不新增**
 *   任何凭证写入 / 轮换 API，只读 `loadCredentialVault(profilePath, 'live')`。
 * - **人工急停 / 解除**：调用领域层 `LiveHaltControl`，把结果写成审计事件。急停只切
 *   交易 arm 闸门，不改 `HALT_FLAGS`、不新增 `halt_flags` 值。
 * - **恢复对账**：把对账结论写成 `config.change` / `live_reconcile` 事件。
 *
 * 硬纪律：
 *
 * 1. 审计**只走** `TradeRepository.appendAuditEvent`（禁裸 SQL 写 `audit_events`）；
 *    需要时复用调用方已有事务（`inTransaction()`，#209 口径）。
 * 2. `request_id` 幂等：同一 `request_id` 重放返回首次结果，不重复落库。
 * 3. payload 与 before / after **不含**任何凭证值、账户号明文、价格与数量。
 * 4. 不调用任何交易写方法，不新增 IPC / UI，不创建托管任务。
 */

import { loadCredentialVault } from '../config/credential-vault';
import {
  CREDENTIAL_PROFILE_VERSION,
  FIELDS,
  type CredentialField,
} from '../config/credential-profile';
import { Decimal } from '../trade/decimal';
import { TradeError } from '../trade/errors';
import {
  LiveHaltControl,
  type HaltToggle,
  type LiveHaltResult,
  type LiveProtectionOrder,
  type LiveProtectionReadOnlyPort,
  type LiveProtectionReport,
} from '../trade/live-safety';
import {
  runLiveSync,
  type LiveReadOnlyQueryPort,
} from '../trade/live-sync';
import { makeScope, type TradeScope } from '../trade/modes';
import type { RecoveryReport } from '../trade/recovery';
import type { AuditEventRow, TradeRepository } from '../trade/repository';
import {
  buildLocalLiveDataset,
  FakeLiveReadOnlyQueryPort,
} from './live-sync-fixture';

/** 审计事件语义：交易 arm 闸门（不要表述为宿主启停）。 */
const ARM_GATE_ENTITY_TYPE = 'trading_arm_gate';
const CREDENTIAL_ENTITY_TYPE = 'credential_profile';
const RECONCILE_ENTITY_TYPE = 'live_reconcile';

/** `actor` / `request_id` 形态（契约 §6）。 */
const CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** 演练用的合成凭证槽位：只读 `live` 槽，不回退。 */
const DRILL_CREDENTIAL_SLOT = 'live' as const;

/**
 * 轮换事件的 `event_id` 前缀（契约 §3.2 唯一口径，R1 修订）。
 *
 * R1：原口径 `config.change:credential` 会被冻结的凭证键名脱敏规则改写
 * （`redact()` 把 `credential:<值>` 视为「键名 + 分隔符 + 值」→ `[REDACTED]`），
 * 进而被审计标识守卫拒写。ArchBot 裁定改为不含任何凭证键名的 `rotation`。
 * 此处集中为单一常量 + 单一入口，口径变化只改这一处字面量。
 */
const ROTATION_EVENT_ID_PREFIX = 'config.change:rotation';

/** 轮换事件 `event_id` 的唯一构造入口。 */
function rotationEventId(requestId: string): string {
  return `${ROTATION_EVENT_ID_PREFIX}:${requestId}`;
}

/** 合成「旧凭证在交易所侧已失效」的端口失败文案（不含任何凭证内容）。 */
const STALE_CREDENTIAL_DETAIL = '旧凭证在交易所侧已失效，只读查询被拒绝';

/** 轮换演练三份 profile 的固定引用名（契约 §3.3 / §5.2）。 */
const PROFILE_REFS = Object.freeze({
  before: 'synthetic_a',
  after: 'synthetic_b',
  stale: 'stale',
} as const);

export interface LiveSafetyContext {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
}

export interface LiveSafetyServiceOptions {
  /** 用于 `appendAuditEvent` / `findAuditEventByRequest`；同时提供命名空间。 */
  readonly repository: TradeRepository;
  readonly protectionPort?: LiveProtectionReadOnlyPort;
  readonly halt?: LiveHaltControl;
  readonly now?: () => string;
}

export interface RotationDrillOutcome {
  readonly before_readable: true;
  readonly after_readable: true;
  /** stale 端口 → 只读同步 `unknown`（旧凭证失效 fail-closed）。 */
  readonly stale_rejected: true;
  readonly active_profile_ref: 'synthetic_b';
  /** 证据 / 日志 / 审计对全部凭证值零出现。 */
  readonly values_emitted: 0;
  readonly audit_event_id: string;
}

/** 校验演练上下文（actor / request_id / occurred_at），不合格即拒。 */
function assertContext(context: LiveSafetyContext): void {
  if (typeof context.actor !== 'string' || !CONTEXT_IDENTIFIER.test(context.actor)) {
    throw new TradeError('trade_invalid_argument', 'actor 必须是安全引用形态', {
      field: 'actor',
    });
  }
  if (typeof context.request_id !== 'string' || !CONTEXT_IDENTIFIER.test(context.request_id)) {
    throw new TradeError('trade_invalid_argument', 'request_id 必须是安全引用形态', {
      field: 'request_id',
    });
  }
  if (
    typeof context.occurred_at !== 'string' ||
    !Number.isFinite(Date.parse(context.occurred_at))
  ) {
    throw new TradeError('trade_invalid_argument', 'occurred_at 必须是可解析时间', {
      field: 'occurred_at',
    });
  }
}

/** 校验保护报告形态（与领域层同口径，避免把未知结论当成已确认）。 */
function assertProtectionInput(protection: LiveProtectionReport): void {
  if (typeof protection !== 'object' || protection === null || !Array.isArray(protection.orders)) {
    throw new TradeError('trade_invalid_argument', '保护报告必须包含只读保护单数组', {
      field: 'protection',
    });
  }
  if (
    protection.status !== 'confirmed' &&
    protection.status !== 'unconfirmed' &&
    protection.status !== 'unread'
  ) {
    throw new TradeError('trade_invalid_argument', '保护报告结论不可识别', {
      field: 'protection.status',
    });
  }
}

/** 按需读取 `live` 槽三字段值（只在内存中流转，不落盘、不进日志）。 */
function readLiveProfileValues(profilePath: string): readonly string[] {
  if (typeof profilePath !== 'string' || profilePath.trim() === '') {
    throw new TradeError('trade_invalid_argument', '凭证 profile 路径不能为空', {
      field: 'profile',
    });
  }
  // 只读既有凭证入口；槽位不回退，读失败按既有凭证码抛出（不写成功事件）。
  const vault = loadCredentialVault(profilePath, DRILL_CREDENTIAL_SLOT);
  const connector = vault.forConnector('okx');
  const values: string[] = [];
  for (const field of FIELDS) {
    const value = connector.read(field as CredentialField);
    if (typeof value !== 'string' || value === '') {
      throw new TradeError('trade_invalid_argument', '凭证字段不可读', { field });
    }
    values.push(value);
  }
  return values;
}

/** 合成「旧凭证失效」只读端口：四类查询一律拒绝（不携带任何凭证内容）。 */
function createStaleCredentialPort(): LiveReadOnlyQueryPort {
  const reject = (): Promise<never> =>
    Promise.reject(
      new TradeError('trade_invalid_argument', STALE_CREDENTIAL_DETAIL, {
        step: 'stale_credential',
      }),
    );
  return {
    name: 'okx-live-stale-credential-readonly',
    writable: false,
    queryAccountReport: reject,
    queryPositions: reject,
    queryOrders: reject,
    queryFills: reject,
  };
}

/**
 * 安全演练与闸门服务。
 *
 * 命名空间来自仓储绑定作用域；只接受 `live`（本票只做只读模式演练）。
 */
export class LiveSafetyService {
  private readonly boundScope: TradeScope;
  private readonly repository: TradeRepository;
  private readonly protectionPort: LiveProtectionReadOnlyPort | undefined;
  private readonly halt: LiveHaltControl;
  private readonly now: () => string;

  constructor(options: LiveSafetyServiceOptions) {
    this.repository = options.repository;
    this.boundScope = makeScope(
      options.repository.scope.mode,
      options.repository.scope.account_id,
    );
    if (this.boundScope.mode !== 'live') {
      throw new TradeError('trade_invalid_argument', '安全演练服务只接受实盘命名空间', {
        mode_length: this.boundScope.mode.length,
      });
    }
    this.protectionPort = options.protectionPort;
    this.halt = options.halt ?? new LiveHaltControl(this.boundScope);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 演练所在命名空间。 */
  get scope(): TradeScope {
    return this.boundScope;
  }

  /**
   * 只读保护快照（R2）。
   *
   * 端口抛错 / 返回未知 → `{status:'unread', orders:[]}`，**不上抛**；只有端口成功
   * 且全部保护单 `confirmation==='confirmed'` 才给 `confirmed`，否则 `unconfirmed`。
   * 结论交给闸门 fail-closed 判定。
   */
  async protectionSnapshot(): Promise<LiveProtectionReport> {
    const port = this.protectionPort;
    if (port === undefined) return { status: 'unread', orders: [] };
    let entities: unknown;
    try {
      const snapshot = await port.queryProtectionOrders(this.boundScope);
      entities =
        typeof snapshot === 'object' && snapshot !== null ? snapshot.entities : undefined;
    } catch {
      return { status: 'unread', orders: [] };
    }
    if (!Array.isArray(entities)) return { status: 'unread', orders: [] };
    const orders: readonly LiveProtectionOrder[] = (
      entities as readonly LiveProtectionOrder[]
    ).map(order => ({ ...order }));
    const confirmed =
      orders.length > 0 &&
      orders.every(order => order.confirmation === 'confirmed');
    return { status: confirmed ? 'confirmed' : 'unconfirmed', orders };
  }

  /**
   * 人工急停 / 解除（R2 顺序：propose → 写审计 → 审计成功后 commit）。
   *
   * - `ok:true && changed:true` → 写一条 `host.toggle` 事件，成功后才改闸门；
   * - `ok:true && changed:false` → 不写事件（幂等：状态未变），`audit_event_id` 为空串；
   * - `ok:false` → 写一条 `risk.reject` 事件（fail-closed），闸门保持调用前状态。
   *
   * 审计抛错时**不 commit**、闸门保持原状并整体重抛；同一 `request_id` 重放返回
   * 首次事件与结论，不重复落库。
   */
  async toggleHalt(
    input: LiveSafetyContext & {
      toggle: HaltToggle;
      report: RecoveryReport;
      protection: LiveProtectionReport;
    },
  ): Promise<{ result: LiveHaltResult; audit_event_id: string }> {
    assertContext(input);
    if (input.toggle !== 'disengage' && input.toggle !== 'reengage') {
      throw new TradeError('trade_invalid_argument', '未知闸门切换方向', { field: 'toggle' });
    }
    assertProtectionInput(input.protection);
    const scope = this.boundScope;
    const replay = this.findPriorHaltEvent(input.request_id);
    if (replay !== undefined) {
      const result = this.rebuildHaltResult(replay, input.report, input.protection);
      return { result, audit_event_id: replay.event_id };
    }

    const proposal = this.halt.propose(input.report, input.protection, input.toggle);
    const result = proposal.result;

    if (!result.ok) {
      const eventId = `risk.reject:halt:${input.request_id}`;
      this.appendAudit({
        event_id: eventId,
        occurred_at: input.occurred_at,
        actor: input.actor,
        action: 'risk.reject',
        entity_type: ARM_GATE_ENTITY_TYPE,
        entity_id: entityIdOf(scope),
        request_id: input.request_id,
        before_state: null,
        after_state: null,
        reason_code: result.reason_code,
        payload: JSON.stringify({ kind: 'manual_halt', toggle: 'reengage' }),
      });
      this.halt.commit(proposal);
      return { result, audit_event_id: eventId };
    }
    if (!result.changed) {
      this.halt.commit(proposal);
      return { result, audit_event_id: '' };
    }

    const disengaged = input.toggle === 'disengage';
    const eventId = `host.toggle:${input.request_id}`;
    this.appendAudit({
      event_id: eventId,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: 'host.toggle',
      entity_type: ARM_GATE_ENTITY_TYPE,
      entity_id: entityIdOf(scope),
      request_id: input.request_id,
      before_state: JSON.stringify({ armed: disengaged }),
      after_state: JSON.stringify({ armed: !disengaged }),
      reason_code: null,
      payload: JSON.stringify(
        disengaged
          ? { kind: 'manual_halt', toggle: 'disengage' }
          : {
              kind: 'manual_halt',
              toggle: 'reengage',
              // 解除请求标识本身即本次对账证据的引用（契约 §5.2 固定输入，不额外引入字段）。
              reconcile_reference: input.request_id,
            },
      ),
    });
    this.halt.commit(proposal);
    return { result, audit_event_id: eventId };
  }

  /**
   * 轮换演练：A 可读 → B 可读 → stale 装配端口触发同步 `unknown` → B 装配端口同步
   * `consistent`；成功后写一条 `config.change` / `credential_profile` 事件。
   *
   * 任一步不符合预期即抛错（凭证码原样上传），**不写成功事件**。
   */
  async rotationDrill(
    input: LiveSafetyContext & {
      before: string;
      after: string;
      stale: string;
      profile_refs: { before: 'synthetic_a'; after: 'synthetic_b'; stale: 'stale' };
    },
  ): Promise<RotationDrillOutcome> {
    assertContext(input);
    assertProfileRefs(input.profile_refs);

    const scope = this.boundScope;
    const requestId = input.request_id;
    const prior = this.repository.findAuditEventByRequest(
      scope,
      requestId,
      'config.change',
      CREDENTIAL_ENTITY_TYPE,
    );
    if (prior !== undefined) {
      return {
        before_readable: true,
        after_readable: true,
        stale_rejected: true,
        active_profile_ref: 'synthetic_b',
        values_emitted: 0,
        audit_event_id: prior.event_id,
      };
    }

    const at = this.now();
    if (!Number.isFinite(Date.parse(at))) {
      throw new TradeError('trade_invalid_argument', '演练判定时刻不可解析', { field: 'now' });
    }

    // 1) A / B / stale 三份占位 profile 均可读（值只留在内存）。
    const beforeValues = readLiveProfileValues(input.before);
    const afterValues = readLiveProfileValues(input.after);
    const staleValues = readLiveProfileValues(input.stale);

    // 2) stale 装配的合成端口 → 旧凭证失效 → 同步 `unknown`（fail-closed）。
    const staleSync = await runLiveSync({ scope, query: createStaleCredentialPort(), now: at });
    if (
      staleSync.status !== 'unknown' ||
      !staleSync.unknown_state ||
      staleSync.persisted !== false ||
      staleSync.new_risk_allowed !== false
    ) {
      throw new TradeError('trade_invalid_argument', '旧凭证失效未按 fail-closed 呈现', {
        step: 'stale_sync',
      });
    }

    // 3) B 装配的合成端口 → 同步 `consistent`（仍不授予新增风险权限）。
    const dataset = buildLocalLiveDataset(scope, at);
    const afterSync = await runLiveSync({
      scope,
      query: new FakeLiveReadOnlyQueryPort(dataset),
      now: at,
    });
    if (
      afterSync.status !== 'consistent' ||
      afterSync.account_report === null ||
      afterSync.persisted !== false ||
      afterSync.new_risk_allowed !== false
    ) {
      throw new TradeError('trade_invalid_argument', '新凭证同步未得到一致结论', {
        step: 'after_sync',
      });
    }

    // 4) 组装审计事件；payload 只含引用名、版本与字段数量。
    const beforeState = JSON.stringify({ profile_ref: PROFILE_REFS.before });
    const afterState = JSON.stringify({ profile_ref: PROFILE_REFS.after });
    const payload = JSON.stringify({
      slot: DRILL_CREDENTIAL_SLOT,
      profile_version: CREDENTIAL_PROFILE_VERSION,
      fields: FIELDS.length,
      from: PROFILE_REFS.before,
      to: PROFILE_REFS.after,
    });
    assertNoCredentialEmission(
      [beforeState, afterState, payload],
      [...beforeValues, ...afterValues, ...staleValues],
    );

    const eventId = rotationEventId(requestId);
    this.appendAudit({
      event_id: eventId,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: 'config.change',
      entity_type: CREDENTIAL_ENTITY_TYPE,
      entity_id: entityIdOf(scope),
      request_id: requestId,
      before_state: beforeState,
      after_state: afterState,
      reason_code: null,
      payload,
    });
    return {
      before_readable: true,
      after_readable: true,
      stale_rejected: true,
      active_profile_ref: 'synthetic_b',
      values_emitted: 0,
      audit_event_id: eventId,
    };
  }

  /**
   * 恢复对账事件：`config.change` / `live_reconcile`。
   *
   * 同一 `request_id` 重放返回首次 `event_id`，不重复落库。
   */
  recordReconcile(
    input: LiveSafetyContext & { status: 'consistent' | 'unknown'; reference: string },
  ): string {
    assertContext(input);
    if (input.status !== 'consistent' && input.status !== 'unknown') {
      throw new TradeError('trade_invalid_argument', '未知对账结论', { field: 'status' });
    }
    if (typeof input.reference !== 'string' || !CONTEXT_IDENTIFIER.test(input.reference)) {
      throw new TradeError('trade_invalid_argument', 'reference 必须是安全引用形态', {
        field: 'reference',
      });
    }
    const scope = this.boundScope;
    const prior = this.repository.findAuditEventByRequest(
      scope,
      input.request_id,
      'config.change',
      RECONCILE_ENTITY_TYPE,
    );
    if (prior !== undefined) return prior.event_id;

    const eventId = `config.change:reconcile:${input.request_id}`;
    this.appendAudit({
      event_id: eventId,
      occurred_at: input.occurred_at,
      actor: input.actor,
      action: 'config.change',
      entity_type: RECONCILE_ENTITY_TYPE,
      entity_id: entityIdOf(scope),
      request_id: input.request_id,
      before_state: JSON.stringify({ status: null }),
      after_state: JSON.stringify({ status: input.status }),
      reason_code: null,
      payload: JSON.stringify({ status: input.status, reference: input.reference }),
    });
    return eventId;
  }

  /** 按两个动作面查同一 `request_id` 的既有闸门事件。 */
  private findPriorHaltEvent(requestId: string): AuditEventRow | undefined {
    const scope = this.boundScope;
    return (
      this.repository.findAuditEventByRequest(
        scope,
        requestId,
        'host.toggle',
        ARM_GATE_ENTITY_TYPE,
      ) ??
      this.repository.findAuditEventByRequest(
        scope,
        requestId,
        'risk.reject',
        ARM_GATE_ENTITY_TYPE,
      )
    );
  }

  /** 由既有事件重建首次结论（不改变闸门状态）。 */
  private rebuildHaltResult(
    event: AuditEventRow,
    report: RecoveryReport,
    protection: LiveProtectionReport,
  ): LiveHaltResult {
    const snapshot = this.halt.snapshot(report, protection);
    if (event.action === 'host.toggle') {
      return { ok: true, changed: false, snapshot };
    }
    if (
      event.reason_code !== 'unknown_state_reconcile_required' &&
      event.reason_code !== 'protection_unconfirmed'
    ) {
      throw new TradeError('trade_invalid_argument', '既有拒写事件原因码不可识别', {
        field: 'reason_code',
      });
    }
    return { ok: false, reason_code: event.reason_code, snapshot };
  }

  /** 审计写入：只走强入口；已在事务内则复用（避免嵌套事务）。 */
  private appendAudit(input: Omit<AuditEventRow, keyof TradeScope>): void {
    const scope = this.boundScope;
    const write = (): void => {
      this.repository.appendAuditEvent(scope, input);
    };
    if (this.repository.inTransaction()) {
      write();
      return;
    }
    this.repository.writeTransaction(write);
  }
}

// ============================================================ 演练夹具

function entityIdOf(scope: TradeScope): string {
  return `${scope.mode}:${scope.account_id}`;
}

/** 引用名必须是契约固定的三个值（不接受自由文本）。 */
function assertProfileRefs(refs: unknown): void {
  const expected = PROFILE_REFS;
  if (
    typeof refs !== 'object' ||
    refs === null ||
    (refs as Record<string, unknown>).before !== expected.before ||
    (refs as Record<string, unknown>).after !== expected.after ||
    (refs as Record<string, unknown>).stale !== expected.stale
  ) {
    throw new TradeError('trade_invalid_argument', 'profile_refs 必须是固定引用名', {
      field: 'profile_refs',
    });
  }
}

/** 凭证值零出现断言：演练产物里出现任一凭证值即整体失败。 */
function assertNoCredentialEmission(
  fragments: readonly string[],
  values: readonly string[],
): void {
  for (const value of values) {
    for (const fragment of fragments) {
      if (fragment.includes(value)) {
        throw new TradeError('trade_invalid_argument', '演练产物不得包含凭证值', {
          step: 'values_emitted',
        });
      }
    }
  }
}

/**
 * 合成自洽的恢复报告（供演练与测试复用，**不读库**）。
 *
 * 只表达闸门判定所需的三个变量：`unknown_state`、覆盖缺口、`halt_flags`。
 */
export function buildDrillRecoveryReport(
  scope: TradeScope,
  options: { unknown_state?: boolean; uncovered_quantity?: string; halt_flags?: string } = {},
): RecoveryReport {
  const bound = makeScope(scope.mode, scope.account_id);
  const unknownState = options.unknown_state === true;
  const filled = Decimal.parse('1.00000000');
  const uncoveredText = options.uncovered_quantity ?? '0.00000000';
  const uncovered = Decimal.parse(uncoveredText);
  if (uncovered.isNegative()) {
    throw new TradeError('trade_invalid_argument', '覆盖缺口不得为负', {
      field: 'uncovered_quantity',
    });
  }
  const covered = filled.subtract(uncovered);
  if (covered.isNegative()) {
    throw new TradeError('trade_invalid_argument', '覆盖缺口不得超过已成交量', {
      field: 'uncovered_quantity',
    });
  }
  const uncoveredPositive = uncovered.isPositive();
  const coveredText = covered.toString();
  return {
    mode: bound.mode,
    account_id: bound.account_id,
    positions: [
      {
        position_id: 'pos_drill_live_0001',
        inst_id: 'ETH-USDT',
        ownership: 'strategy',
        direction: 'long',
        state: 'open',
        quantity: '1.00000000',
        net_quantity: '1.00000000',
        q0_locked: true,
        entry_epoch: 1,
        filled_quantity: '1.00000000',
        covered_quantity: coveredText,
        uncovered_quantity: uncoveredText,
        protections: [
          {
            kind: 'stop_loss',
            protection_id: 'prot_drill_live_0001',
            state: uncoveredPositive ? 'pending' : 'active',
            coverage: {
              filled_quantity: '1.00000000',
              covered_quantity: coveredText,
              uncovered_quantity: uncoveredText,
            },
            reason_code: uncoveredPositive ? 'protection_unconfirmed' : null,
          },
        ],
        exit_plan: {
          present: true,
          exit_plan_id: 'exit_drill_live_0001',
          state: 'active',
        },
        pending: [],
        unknowns: [],
        planned_risk: null,
        planned_quantity: null,
        binding_constraint: null,
      },
    ],
    orders: [],
    ledger: {
      realized_pnl: '0.00000000',
      fee_total: '0.00000000',
      funding_fee_total: '0.00000000',
      deposit_total: '0.00000000',
      withdrawal_total: '0.00000000',
      net: '0.00000000',
      fill_fee_total: '0.00000000',
    },
    budget: {
      base_equity: '1000.00000000',
      ratio: '0.01000000',
      total_equity: '1000.00000000',
      day_reserved: '0.00000000',
      swing_reserved: '0.00000000',
      halt_flags: options.halt_flags ?? 'none',
      planned_risk_total: '0.00000000',
      planned_risk_by_position: [],
    },
    unknowns: unknownState
      ? [
          {
            rule: 1,
            reason_code: 'unknown_state_reconcile_required',
            entity: 'drill',
            detail: '演练合成的未知态',
          },
        ]
      : [],
    unknown_state: unknownState,
    new_risk_allowed: false,
    new_risk_reason_code: unknownState
      ? 'unknown_state_reconcile_required'
      : uncoveredPositive
        ? 'protection_unconfirmed'
        : 'risk_trading_disarmed',
    max_uncovered_quantity: uncoveredText,
  };
}
