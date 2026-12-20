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

import { SqliteDriver } from '../storage';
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
import { describeModeAccount } from '../trade/mode-account';
import { OFFLINE_SAMPLE_INSTRUMENTS, findOfflineSample } from '../trade/offline-sample';
import { buildPositionViewRows } from '../trade/position-view';
import { makeClientIntentId } from '../trade/order-intent';
import { TradeRepository } from '../trade/repository';
import { SandboxExecutor } from '../trade/sandbox-executor';
import { makeScope } from '../trade/modes';
import type { TradingMode } from '../trade/modes';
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

/** IPC 层用到的会话能力（主进程实现，渲染进程不可见）。 */
export interface TradeSessionPort {
  snapshot(): TradeSnapshot;
  submitIntent(request: TradeIntentRequest): TradeIntentResult;
  cancelIntent(request: TradeIntentCancelRequest): TradeStateResult;
  closePosition(request: TradePositionCloseRequest): TradeStateResult;
}

/**
 * 交易会话：绑定一个命名空间（模式 + 账户）。
 */
export class TradeSession implements TradeSessionPort {
  readonly mode: TradingMode;
  readonly accountId: string;
  private readonly driver: SqliteDriver;
  private readonly repository: TradeRepository;
  private readonly desk: ManualDesk;
  private readonly now: () => string;
  private readonly demoExitQuery?: DemoReadOnlyQueryPort;
  private readonly demoCancelTimeoutFacts: readonly LocalDemoCancelTimeout[];

  constructor(options: TradeSessionOptions) {
    this.mode = options.mode;
    this.accountId = options.accountId;
    this.now = options.now ?? (() => new Date().toISOString());
    this.demoExitQuery = options.demoExitQuery;
    this.demoCancelTimeoutFacts = options.demoCancelTimeoutFacts ??
      demoCancelTimeoutFactsFor(options.mode, options.accountId);
    this.driver = new SqliteDriver({ filePath: options.databaseFilePath });
    this.driver.open();
    const scope = makeScope(options.mode, options.accountId);
    this.repository = new TradeRepository(this.driver, scope);
    this.desk = new ManualDesk({
      repository: this.repository,
      executor: new SandboxExecutor(this.repository),
      scope,
      instruments: OFFLINE_SAMPLE_INSTRUMENTS.map(entry => entry.instrument),
      now: options.now,
    });
  }

  /** 当前命名空间。 */
  get scope(): { readonly mode: TradingMode; readonly account_id: string } {
    return { mode: this.mode, account_id: this.accountId };
  }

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
    let result;
    try {
      result = this.desk.submit({
        client_intent_id: clientIntentId,
        client_order_id: `${MANUAL_ORDER_ID_PREFIX}${clientIntentId}`,
        instId: request.inst_id,
        side: request.side,
        order_type: request.order_type,
        limit_price: request.limit_price,
        quantity: request.quantity,
        reference_price: sample.reference_price,
        slippage_rate: request.slippage_rate,
      });
    } catch (error) {
      if (error instanceof TradeError && error.code === 'trade_state_conflict' && typeof error.detail.reason_code === 'string') {
        this.driver.run(
          `INSERT INTO audit_events (mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id,
             request_id, before_state, after_state, reason_code, payload)
           VALUES (?, ?, ?, ?, 'manual', 'risk.reject', 'risk_state', ?, ?, NULL, NULL, ?, NULL)`,
          [this.mode, this.accountId, `risk.reject:${clientIntentId}`, this.nowIso(),
            `${this.mode}:${this.accountId}`, clientIntentId, error.detail.reason_code],
        );
      }
      throw error;
    }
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

  /** 撤销未成交完的委托（只有沙盘可执行）。 */
  cancelIntent(request: TradeIntentCancelRequest): TradeStateResult {
    const result = this.desk.cancel(request.client_intent_id);
    return { state: result.state, message: result.message };
  }

  /** 减仓 / 平仓（只有沙盘可执行）。 */
  closePosition(request: TradePositionCloseRequest): TradeStateResult {
    const result = this.desk.closePosition({
      position_id: request.position_id,
      fraction: request.fraction,
    });
    return { state: result.state, message: result.message };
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
