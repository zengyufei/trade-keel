/**
 * 主进程交易会话：当前模式与账户、只读快照与手动执行入口。
 *
 * 口径：
 * - **模式与账户由主进程当前会话决定**（`TRADEKEEL_TRADE_MODE` / `TRADEKEEL_TRADE_ACCOUNT`），
 *   渲染进程只读当前会话；切换模式 = 换一个会话并**按新命名空间重新读取**。
 * - **只有沙盘有本地模拟执行入口**：`demo` / `live` 的会话只有只读快照，
 *   提交 / 撤单 / 平仓一律被拒（`trade_mode_not_executable`）。
 * - **不产生任何交易所写请求**：执行路径只走 `SandboxExecutor`（本地纯函数撮合），
 *   传输通道是 `DisabledExchangeTransport`。
 * - 本进程持有数据库路径；渲染进程拿不到路径、凭证或堆栈。
 */

import { randomUUID } from 'node:crypto';

import { SqliteDriver } from '../storage';
import { describeError, redact } from '../host/redact';
import { buildLocalDemoDataset, LOCAL_DEMO_CANCEL_TIMEOUT, LOCAL_DEMO_EXCHANGE_ORDER_ID, LOCAL_DEMO_ORDER_ID } from './demo-sync-fixture';
import { DemoSyncService, type DemoExitAssessment, type DemoSyncRunOutcome } from './demo-sync-service';
import type { LocalDemoCancelTimeout } from './demo-sync-fixture';
import { FakeDemoReadOnlyQueryPort, type DemoReadOnlyQueryPort } from '../trade/demo-sync';
import { TradeError } from '../trade/errors';
import { normalizeHaltFlags } from '../trade/account-risk';
import {
  MANUAL_ORDER_ID_PREFIX,
  ManualDesk,
  deriveManualAttributions,
} from '../trade/manual-desk';
import type { ManualOperation } from '../trade/manual-audit';
import { describeModeAccount } from '../trade/mode-account';
import { OFFLINE_SAMPLE_INSTRUMENTS, findOfflineSample } from '../trade/offline-sample';
import { buildPositionViewRows } from '../trade/position-view';
import { makeClientIntentId } from '../trade/order-intent';
import { TradeRepository } from '../trade/repository';
import { SandboxExecutor } from '../trade/sandbox-executor';
import { makeScope } from '../trade/modes';
import type { TradingMode, TradeScope } from '../trade/modes';
import {
  TimeGateService,
  TimeGateSettings,
  type TimeGateResult,
  type TimeGateSetEnabledOptions,
} from '../trade/time-gate-service';
import { createSyntheticClockEvidence, type TrustedClockEvidence } from '../trade/trusted-clock';
import type {
  TradeBudgetView,
  TradeIntentCancelRequest,
  TradeIntentRequest,
  TradeIntentResult,
  TradeOrderView,
  TradePositionCloseRequest,
  TradeSnapshot,
  TradeStateResult,
} from '../trade/trade-ipc-contract';

/** 环境变量名：当前模式与当前账户。 */
export const TRADE_MODE_ENV = 'TRADEKEEL_TRADE_MODE';
export const TRADE_ACCOUNT_ENV = 'TRADEKEEL_TRADE_ACCOUNT';

/** 三种模式各自的默认账户标识（逻辑标识，不是账户号）。 */
export const DEFAULT_ACCOUNT_BY_MODE: Readonly<Record<TradingMode, string>> = {
  sandbox: 'acct_sandbox_local',
  demo: 'acct_demo_local',
  live: 'acct_live_local',
};

export interface TradeSessionOptions {
  readonly mode: TradingMode;
  readonly accountId: string;
  /** 本机状态库路径（主进程内部，渲染进程拿不到）。 */
  readonly databaseFilePath: string;
  /** 时间来源；缺省取当前 UTC。 */
  readonly now?: () => string;
  /** 退出核对的 fake-only 只读快照替身。 */
  readonly demoExitQuery?: DemoReadOnlyQueryPort;
  /** 本地显式合成的已发撤单超时事实，与行情快照分离。 */
  readonly demoCancelTimeoutFacts?: readonly LocalDemoCancelTimeout[];
  /** 宿主注入的可信时钟证据；沙盘缺省合成 synthetic_fixture，demo/live 缺省不可用（fail closed）。 */
  readonly clockEvidence?: () => TrustedClockEvidence | null;
  /** 时间禁入清扫节拍（毫秒）：缺省 30_000，0 关闭节拍。 */
  readonly timeGateTickMs?: number;
  /**
   * 手动入口的真实请求标识生成器（#208）：缺省 `req_manual:<uuid v4>`。
   *
   * 仅用于确定性测试注入；生产路径使用真实随机值，一次手动调用一个、不复用。
   */
  readonly newRequestId?: () => string;
}

/** 主进程默认接线使用的本地合成已发撤单超时事实（与行情快照分离）。 */
export function demoCancelTimeoutFactsFor(
  mode: TradingMode,
  accountId: string,
): readonly LocalDemoCancelTimeout[] {
  return mode === 'demo'
    ? [{ ...LOCAL_DEMO_CANCEL_TIMEOUT, scope: { mode: 'demo', account_id: accountId } }]
    : [];
}

/**
 * 时间禁入开关写入的结果（IPC 层据此组装 `TradeTimeGateSetResult`）。
 *
 * `before_enabled` 是**变更前**的开关值；`after_enabled` 是生效值。
 */
export interface TimeGateSetEnabledOutcome {
  readonly before_enabled: boolean;
  readonly after_enabled: boolean;
}

/** IPC 层用到的会话能力（主进程实现，渲染进程不可见）。 */
export interface TradeSessionPort {
  snapshot(): TradeSnapshot;
  submitIntent(request: TradeIntentRequest): TradeIntentResult;
  cancelIntent(request: TradeIntentCancelRequest): TradeStateResult;
  closePosition(request: TradePositionCloseRequest): TradeStateResult;
  /** 当前命名空间（逻辑标识；写通道据此做作用域一致性校验）。 */
  readonly scope: TradeScope;
  /**
   * 写入时间禁入开关（#188 `trade:time-gate-set`）。
   *
   * 作用域不一致 → `trade_scope_violation`；`enabled` 非布尔 → `trade_invalid_argument`；
   * 同一 `request_id` 同结果视为成功（幂等，不重复写审计），不同结果 → `trade_duplicate_id`。
   */
  setTimeGateEnabled(
    scope: TradeScope,
    enabled: boolean,
    options: TimeGateSetEnabledOptions,
  ): TimeGateSetEnabledOutcome;
}

/**
 * 交易会话：绑定一个命名空间（模式 + 账户）。
 */
export class TradeSession implements TradeSessionPort {
  readonly mode: TradingMode;
  readonly accountId: string;
  /** 时间禁入清扫节拍；0 表示关闭节拍（宿主不再启动定时器）。 */
  readonly timeGateTickMs: number;
  private readonly driver: SqliteDriver;
  private readonly repository: TradeRepository;
  private readonly desk: ManualDesk;
  private readonly timeGate: TimeGateService;
  private readonly timeGateSettings: TimeGateSettings;
  private readonly now: () => string;
  private readonly newRequestId: () => string;
  private readonly demoExitQuery?: DemoReadOnlyQueryPort;
  private readonly demoCancelTimeoutFacts: readonly LocalDemoCancelTimeout[];

  constructor(options: TradeSessionOptions) {
    this.mode = options.mode;
    this.accountId = options.accountId;
    this.now = options.now ?? (() => new Date().toISOString());
    // #208：每次手动入口由宿主生成真实请求标识；缺省 `req_manual:<uuid v4>`。
    this.newRequestId = options.newRequestId ?? (() => `req_manual:${randomUUID()}`);
    const tick = options.timeGateTickMs ?? 30_000;
    this.timeGateTickMs = Number.isFinite(tick) && tick >= 0 ? Math.floor(tick) : 30_000;
    this.demoExitQuery = options.demoExitQuery;
    this.demoCancelTimeoutFacts = options.demoCancelTimeoutFacts ??
      demoCancelTimeoutFactsFor(options.mode, options.accountId);
    this.driver = new SqliteDriver({ filePath: options.databaseFilePath });
    this.driver.open();
    const scope = makeScope(options.mode, options.accountId);
    this.repository = new TradeRepository(this.driver, scope);
    // 沙盘缺省合成 synthetic_fixture 证据；demo/live 缺证据即不可用（fail closed）。
    const clockEvidence = options.clockEvidence ?? (options.mode === 'sandbox'
      ? () => createSyntheticClockEvidence(this.now())
      : () => null);
    this.timeGate = new TimeGateService({ database: this.driver, scope, clock: clockEvidence });
    this.timeGateSettings = new TimeGateSettings(this.driver, scope);
    this.desk = new ManualDesk({
      repository: this.repository,
      executor: new SandboxExecutor(this.repository),
      scope,
      instruments: OFFLINE_SAMPLE_INSTRUMENTS.map(entry => entry.instrument),
      now: options.now,
      time_gate: now => this.timeGate.evaluate(now),
    });
  }

  /** 当前命名空间。 */
  get scope(): { readonly mode: TradingMode; readonly account_id: string } {
    return { mode: this.mode, account_id: this.accountId };
  }
  get recoveryRepository(): TradeRepository { return this.repository; }

  /** 只读快照：模式 / 账户 / 持仓 / 委托 / 预算 / 停机状态。 */
  snapshot(): TradeSnapshot {
    const scope = this.scope;
    const account = this.repository.getTradingAccount(scope) ?? defaultAccount(this.mode);
    const identity = describeModeAccount({ scope, account });
    const positions = this.repository.listPositions(scope);
    const protections = this.repository.listProtections(scope);
    const attributions = deriveManualAttributions(this.repository, scope);
    const consistency = this.desk.verifyConsistency();
    const riskState = this.repository.getRiskState(scope);

    const budget: TradeBudgetView = {
      // SQLite risk_state 的列叫 base_equity / total_equity；这里只在 IPC 边界映射成
      // #166 冻结的领域字段 initial_capital / capital_base，不改库表、不另算预算口径。
      initial_capital: riskState?.base_equity ?? '0.00000000',
      capital_base: riskState?.total_equity ?? '0.00000000',
      net_deposit: riskState?.net_deposit ?? '0.00000000',
      day_occupied: riskState?.day_reserved ?? '0.00000000',
      swing_occupied: riskState?.swing_reserved ?? '0.00000000',
      high_water: riskState?.high_water ?? '0.00000000',
      reserved_margin: consistency.reserved_margin,
      realized_pnl: riskState?.realized_pnl ?? '0.00000000',
    };

    const normalizedHaltFlags = normalizeHaltFlags(riskState?.halt_flags ?? null);
    const haltFlags = normalizedHaltFlags.kind === 'valid' ? normalizedHaltFlags.halt_flags : 'drawdown_stop';
    const consistencyIssues = consistency.issues.map(issue => `${issue.kind}: ${issue.detail}`);
    if (normalizedHaltFlags.kind === 'invalid') consistencyIssues.push('halt_flags: risk state requires reconciliation');
    // #38：快照只 evaluate，不清扫、不写库；observed_at 取时钟证据，不用 new Date() 冒充。
    const gate = this.timeGate.evaluate(this.now());

    return {
      mode: identity.mode,
      mode_label: identity.mode_label,
      mode_description: identity.mode_description,
      account_id: identity.account_id,
      account_display_name: identity.account_display_name,
      venue: identity.venue,
      connection_state: identity.connection_state,
      connection_label: identity.connection_label,
      executable: identity.executable,
      execution_label: identity.execution_label,
      namespace: identity.namespace,
      updated_at: this.nowIso(),
      positions: buildPositionViewRows({ positions, protections, attributions }).map(row => ({
        position_id: row.position_id,
        inst_id: row.instId,
        direction: row.direction,
        state: row.state,
        quantity: row.quantity,
        average_entry_price: row.average_entry_price,
        margin: row.margin,
        source: row.source,
        source_label: row.source_label,
        strategy_known: row.strategy_known,
        strategy_id: row.strategy_id,
        strategy_label: row.strategy_label,
        auto_managed: row.auto_managed,
        auto_managed_label: row.auto_managed_label,
        protection_status: row.protection_status,
        protection_label: row.protection_label,
        protection_detail: row.protection_detail,
        // 只有同仓混合来源才有这个字段；缺失时不写属性，响应结构保持不变。
        ...(row.protection_sources === undefined
          ? {}
          : { protection_sources: row.protection_sources.map(source => ({
              source: source.source,
              status: source.status,
              label: source.label,
              detail: source.detail,
            })) }),
      })),
      orders: this.repository.listOrders(scope).map(toOrderView),
      budget,
      halted: haltFlags !== 'none',
      halt_flags: haltFlags,
      ledger_entry_count: consistency.ledger_entry_count,
      consistency_ok: consistency.ok && normalizedHaltFlags.kind === 'valid',
      consistency_issues: consistencyIssues,
      time_gate: {
        enabled: gate.enabled,
        blocked: gate.blocked,
        reason: gate.reason,
        unlock_at_beijing: gate.unlock_at_beijing,
        clock_status: gate.clock.status,
        clock_source: gate.clock.source,
        observed_at: gate.clock.observed_at,
        domain_code: gate.domain_code,
      },
    };
  }

  /** 提交一笔手动委托（只有沙盘可执行）。 */
  submitIntent(request: TradeIntentRequest): TradeIntentResult {
    this.assertSessionMatches(request.mode, request.account_id);
    const sample = findOfflineSample(request.inst_id);
    if (!sample) {
      throw new TradeError('trade_instrument_incomplete', '标的不在离线样本内，拒绝发单', {
        instId_length: request.inst_id.length,
      });
    }
    const clientIntentId = this.nextIntentId();
    const result = this.desk.submit({
      client_intent_id: clientIntentId,
      client_order_id: `${MANUAL_ORDER_ID_PREFIX}${clientIntentId}`,
      instId: request.inst_id,
      side: request.side,
      order_type: request.order_type,
      limit_price: request.limit_price,
      quantity: request.quantity,
      reference_price: sample.reference_price,
      slippage_rate: request.slippage_rate,
    }, this.nextManualOperation());
    return {
      client_intent_id: result.client_intent_id,
      state: result.state,
      message: result.message,
    };
  }

  /**
   * #197 接线：虚拟盘只读同步（**仅 demo 模式**）。
   *
   * 调用方在主进程 trade 服务层内：注入本地 fake-only 合成快照端口，
   * **不新增渲染侧 IPC 通道**（渲染进程不触发同步），也不新增任何下单 / 撤单入口。
   */
  async syncDemoSnapshot(): Promise<DemoSyncRunOutcome | null> {
    if (this.mode !== 'demo') return null;
    const now = new Date(this.now()).toISOString();
    const dataset = this.localDemoDataset(now);
    return this.runDemoSync(now, dataset, new FakeDemoReadOnlyQueryPort(dataset));
  }

  async assessDemoExit(): Promise<DemoExitAssessment | null> {
    if (this.mode !== 'demo') return null;
    const now = new Date(this.now()).toISOString();
    const dataset = this.localDemoDataset(now);
    const query = this.demoExitQuery ?? new FakeDemoReadOnlyQueryPort(dataset);
    const service = new DemoSyncService({ driver: this.driver, repository: this.repository, dataset, now: () => now });
    return service.assessExit(this.demoCancelTimeoutFacts, query);
  }

  async evaluateDemoExit(): Promise<'clear' | 'pending' | 'unknown' | null> {
    return (await this.assessDemoExit())?.decision ?? null;
  }

  private localDemoDataset(now: string) {
    const scope = this.scope;
    const storedOrder = this.repository.getOrder(scope, LOCAL_DEMO_ORDER_ID);
    const factAt = storedOrder?.exchange_order_id === LOCAL_DEMO_EXCHANGE_ORDER_ID
      ? storedOrder.created_at
      : undefined;
    return buildLocalDemoDataset(scope, now, factAt);
  }

  private async runDemoSync(
    now = new Date(this.now()).toISOString(),
    dataset = this.localDemoDataset(now),
    query?: DemoReadOnlyQueryPort,
  ): Promise<DemoSyncRunOutcome> {
    const service = new DemoSyncService({ driver: this.driver, repository: this.repository, dataset, now: () => now });
    return service.syncOnce(query);
  }

  /**
   * 时间禁入清扫（#38 G-06）：取一次可信时钟 → 判定 → 仅在阻断时清扫手动入场单。
   *
   * 只改订单状态，不碰持仓 / 保护 / 退出计划；策略来源由各自入口处理。
   */
  refreshTimeGate(): { readonly result: TimeGateResult; readonly canceled: string[] } {
    return this.timeGate.refresh(this.now());
  }

  /**
   * 写入时间禁入开关（#188 `trade:time-gate-set`）。
   *
   * 幂等口径：同一 `request_id` 已在审计里且结果相同 → 返回生效值且**不再写审计**；
   * 结果不同 → `trade_duplicate_id`。作用域不一致 → `trade_scope_violation`。
   */
  setTimeGateEnabled(
    scope: TradeScope,
    enabled: boolean,
    options: TimeGateSetEnabledOptions,
  ): TimeGateSetEnabledOutcome {
    // 先断言作用域：命名空间不符时连读都不做。
    this.repository.assertScope(scope);
    this.ensureTradingAccount(scope, options.occurred_at);
    const existing = this.repository.findAuditEventByRequest(
      this.scope,
      options.request_id,
      'config.change',
      'time_gate',
    );
    // 重放同一 request_id 时，变更前的值取**首次**那条审计的 before_state，
    // 保证幂等重放与首次调用返回同一结果。
    const before = existing === undefined
      ? this.timeGateSettings.isEnabled(scope)
      : readAuditEnabled(existing.before_state);
    const after = this.timeGateSettings.setEnabled(scope, enabled, options);
    return { before_enabled: before ?? after, after_enabled: after };
  }

  /**
   * 写 `time_gate_config` 前补建缺失的交易账户行。
   *
   * 迁移 007 给 `time_gate_config` 加了指向 `trading_accounts` 的外键，
   * 而账户行在首笔非减仓委托之前是**惰性登记**的（见 `ensureDefaultSandboxAccountInTransaction`）。
   * 没有账户行时，合法的时间禁入关闭请求会以 `storage_sql_error` 收场。
   * 这里按快照本来就在用的 `defaultAccount` 口径补建（展示与库行一致），不新增表、不改口径。
   */
  private ensureTradingAccount(scope: TradeScope, occurredAt: string): void {
    if (this.repository.getTradingAccount(scope) !== undefined) {
      return;
    }
    const account = defaultAccount(this.mode);
    this.repository.writeTransaction(() => {
      this.repository.upsertTradingAccountInTransaction(scope, {
        display_name: account.display_name,
        venue: account.venue,
        connection_state: account.connection_state,
        base_currency: account.base_currency,
        created_at: occurredAt,
        updated_at: occurredAt,
      });
    });
  }

  /** 撤销未成交完的委托（只有沙盘可执行）。 */
  cancelIntent(request: TradeIntentCancelRequest): TradeStateResult {
    const result = this.desk.cancel(request.client_intent_id, this.nextManualOperation());
    return { state: result.state, message: result.message };
  }

  /** 减仓 / 平仓（只有沙盘可执行）。 */
  closePosition(request: TradePositionCloseRequest): TradeStateResult {
    const result = this.desk.closePosition({
      position_id: request.position_id,
      fraction: request.fraction,
    }, this.nextManualOperation());
    return { state: result.state, message: result.message };
  }

  /** #208：为一次手动入口生成真实请求标识（`req_manual:<uuid v4>`）。 */
  private nextManualOperation(): ManualOperation {
    return { request_id: this.newRequestId() };
  }

  close(): void {
    this.driver.close();
  }

  appendForceExitAudit(requestId: string, reconcile: 'pending' | 'unknown'): void {
    if (this.mode !== 'demo') {
      throw new TradeError('trade_mode_not_executable', '该模式不支持虚拟盘强退审计', { mode: this.mode });
    }
    this.repository.appendAuditEvent(this.scope, {
      event_id: `host.toggle:${requestId}`,
      occurred_at: new Date(this.now()).toISOString(),
      actor: 'user',
      action: 'host.toggle',
      entity_type: 'risk_state',
      entity_id: `${this.mode}:${this.accountId}`,
      request_id: requestId,
      before_state: JSON.stringify({ exit_requested: true, reconcile }),
      after_state: JSON.stringify({ force_exit_authorized: true }),
      reason_code: reconcile === 'unknown' ? 'unknown_state_reconcile_required' : null,
      payload: JSON.stringify({ accepted_unmanaged_fill_risk: true }),
    }, { idempotent: true });
  }

  private assertSessionMatches(mode: string, accountId: string): void {
    if (mode !== this.mode || accountId !== this.accountId) {
      throw new TradeError('trade_scope_violation', '模式或账户与当前会话不一致', {
        expected_mode: this.mode,
        actual_mode: mode,
      });
    }
  }

  private nextIntentId(): string {
    // 复用 #32 冻结的意图标识生成器（契约 §3）：`intent_<mode>_<account_id>_<suffix>`。
    // 后缀取随机 26 位（取自固定的 Crockford base32 字母表），满足 #32 的 6–64 位形态；
    // 不用会话内自增序号，重启后不会从同一个后缀重排。
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const bytes = new Uint8Array(26);
    crypto.getRandomValues(bytes);
    const suffix = Array.from(bytes, value => alphabet[value % alphabet.length]).join('');
    return makeClientIntentId(this.scope, suffix);
  }

  private nowIso(): string {
    return new Date().toISOString();
  }
}

export interface TimeGateTicker {
  /** 实际节拍（毫秒）；0 表示未启动定时器。 */
  readonly interval_ms: number;
  /** 停止定时器（退出 / 关闭会话时调用）。 */
  stop(): void;
}

export interface TimeGateTickerOptions {
  readonly tick_ms: number;
  readonly refresh: () => { readonly result: TimeGateResult; readonly canceled: readonly string[] };
  readonly log: (
    level: 'info' | 'warn' | 'error',
    message: string,
    fields?: Readonly<Record<string, unknown>>,
  ) => void;
}

/**
 * 启动时间禁入清扫节拍（#38 G-06）。
 *
 * - `tick_ms <= 0`：不启动定时器，返回 no-op；
 * - 定时器 `unref()`，不阻止进程退出；
 * - 同一时刻最多一个清扫在跑（布尔护栏）；
 * - 异常经脱敏日志记录，不输出凭证 / 路径。
 */
export function startTimeGateTicker(options: TimeGateTickerOptions): TimeGateTicker {
  if (!Number.isFinite(options.tick_ms) || options.tick_ms <= 0) {
    return { interval_ms: 0, stop() {} };
  }
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    try {
      options.refresh();
    } catch (error) {
      options.log('error', '时间禁入清扫失败', { detail: redact(describeError(error)) });
    } finally {
      running = false;
    }
  }, options.tick_ms);
  (timer as { unref?: () => void }).unref?.();
  return {
    interval_ms: options.tick_ms,
    stop() {
      clearInterval(timer);
    },
  };
}

function toOrderView(order: {
  readonly client_order_id: string;
  readonly intent_id: string;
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
}): TradeOrderView {
  return {
    client_order_id: order.client_order_id,
    client_intent_id: order.intent_id,
    inst_id: order.instId,
    side: order.side,
    order_type: order.order_type,
    state: order.state,
    price: order.price,
    quantity: order.quantity,
    filled_quantity: order.filled_quantity,
    average_price: order.average_price,
    fee_total: order.fee_total,
    currency: order.currency,
    cancelable: order.state === 'new' || order.state === 'open' || order.state === 'partially_filled',
  };
}

/**
 * 从审计的 `before_state` / `after_state` 文本里读出开关值。
 *
 * 不可解析时返回 `null`（宁可按「结果不同」处理，也不臆测前值）。
 */
function readAuditEnabled(state: string | null): boolean | null {
  if (state === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(state);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'enabled' in parsed &&
      typeof (parsed as { enabled: unknown }).enabled === 'boolean'
    ) {
      return (parsed as { enabled: boolean }).enabled;
    }
  } catch {
    // 审计状态不可解析：按「结果不同」处理。
  }
  return null;
}

/** 没有登记账户行时的兜底展示：沙盘是本地模拟，虚拟盘 / 实盘是未接入的禁用连接。 */
function defaultAccount(mode: TradingMode): {
  readonly mode: string;
  readonly account_id: string;
  readonly display_name: string;
  readonly venue: string;
  readonly connection_state: string;
  readonly base_currency: string;
  readonly created_at: string;
  readonly updated_at: string;
} {
  const now = new Date().toISOString();
  if (mode === 'sandbox') {
    return {
      mode,
      account_id: DEFAULT_ACCOUNT_BY_MODE.sandbox,
      display_name: '本地沙盘账户',
      venue: 'sandbox_sim',
      connection_state: 'connected',
      base_currency: 'USDT',
      created_at: now,
      updated_at: now,
    };
  }
  return {
    mode,
    account_id: DEFAULT_ACCOUNT_BY_MODE[mode],
    display_name: mode === 'demo' ? '虚拟盘账户（未接入）' : '实盘账户（未接入）',
    venue: mode === 'demo' ? 'okx_demo' : 'okx_live',
    connection_state: 'disabled',
    base_currency: 'USDT',
    created_at: now,
    updated_at: now,
  };
}
