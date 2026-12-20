/**
 * demo-sync 接线（#197 / R3）：**主进程 trade 服务层**里的同步编排。
 *
 * 调用方契约（三项，架构已定，实现照做）：
 *
 * 1. **端口注入方**：唯一注入方是主进程 trade 服务层（本类）；注入的是
 *    `FakeDemoReadOnlyQueryPort` —— 本地 fake-only 合成快照，
 *    **不接真实虚拟盘适配器、不连 API/外网、不读环境变量或真实凭证**。
 *    端口上**没有**下单 / 撤单方法（类型层面就不存在重发入口）。
 * 2. **写路径唯一所有者**：demo-sync 只经既有仓储（`orders` / `fills` / `positions` /
 *    `ledger_entries`）的幂等与 append-only 路径写入；下单 / 撤单的唯一所有者仍是既有的
 *    `trade:intent-submit` / `trade:intent-cancel` 路径，本类**不新增任何写入口**，
 *    也不改写 #59 `FakeDemoTransport`。
 * 3. **写入与意图建立的先后与幂等**：顺序沿用 #61 现状 —— 先建最小意图关联行
 *    （`order_intents`，仅满足外键，状态机不改），再写订单行；成交与手续费账本条目
 *    按既有幂等键（`fill_id` / `<fill_id>-fee`）追加，重复同步不新增行。
 *
 * R1：订单状态的事实来源是**已确认快照**写下的订单行，读取路径见
 * `./trade/order-state-facts`；意图行只是最小关联行，不是订单状态来源。
 *
 * R2：规则 2 的判据统一为「快照已确认成交」——本类把 **#61 已校验通过的同一份**
 * 已确认成交证据（`runDemoSync` 的闸门 3 产物 `sync.confirmed_fills`）交给 #40 恢复对账，
 * 因此 #40 与 #61 在规则 2 上得出同一结论（未校验的原始快照成交不得作为证据）。
 */

import type { SqliteDriver } from '../storage';
import {
  FakeDemoReadOnlyQueryPort,
  resolveTimedOutOrder,
  runDemoSync,
  type FakeDemoDataset,
  type DemoReadOnlyQueryPort,
  type DemoSyncResult,
  type DemoSyncSnapshot,
  type ExchangeConfirmedOrder,
  type TimedOutQueryResult,
} from '../trade/demo-sync';
import { Decimal } from '../trade/decimal';
import { TradeError } from '../trade/errors';
import { evaluateDemoExit, type DemoExitDecision } from '../trade/demo-recovery-policy';
import { assertScope, makeScope, type TradeScope } from '../trade/modes';
import type { LocalDemoCancelTimeout } from './demo-sync-fixture';
import { readOrderStateFacts, type OrderStateFact } from '../trade/order-state-facts';
import type { FillEvidence } from '../trade/protection';
import { recoverAfterRestart, type RecoveryReport } from '../trade/recovery';
import type { TradeRepository } from '../trade/repository';

export interface DemoSyncServiceOptions {
  /** 主进程持有的本机状态库（#40 恢复对账的只读入口）。 */
  readonly driver: SqliteDriver;
  /** 绑定到同一命名空间的仓储（demo-sync 的唯一写入口）。 */
  readonly repository: TradeRepository;
  /** 本地合成的虚拟盘快照（fake-only）。 */
  readonly dataset: FakeDemoDataset;
  /** 判定时刻；缺省取当前 UTC。 */
  readonly now?: () => string;
}

export interface DemoSyncRunOutcome {
  readonly scope: { readonly mode: string; readonly account_id: string };
  /** demo-sync 本身的结果（未知态即 fail-closed）。 */
  readonly sync: DemoSyncResult;
  /** R1：订单状态事实（来自订单行，不来自意图行）。 */
  readonly order_facts: readonly OrderStateFact[];
  /** #40 恢复对账报告（喂入同一份已确认成交证据）。 */
  readonly recovery: RecoveryReport;
  /** 规则 2：两侧都完成实际规则检查且结论相同；早退时为 `null`（未比较）。 */
  readonly rule_2_agrees: boolean | null;
  /** #61 侧规则 2 结论：`true` / `false`；早退时为 `null`（未比较）。 */
  readonly rule_2_sync_unknown: boolean | null;
  /** #40 侧规则 2 结论：`true` / `false`；早退时为 `null`（未比较）。 */
  readonly rule_2_recovery_unknown: boolean | null;
}

// 固定 resolver 和完整同步的读能力；新增任何方法（含通用传输口）都会使 typecheck 失败。
type ReadOnlyPort<T extends true> = T;
type ResolverPort = Parameters<typeof resolveTimedOutOrder>[2];
type SyncPort = Parameters<typeof runDemoSync>[0]['query'];
type ReadKeys = 'name' | 'writable' | 'queryOrders' | 'queryFills' | 'queryPositions' | 'queryAccountReport';
export type DemoExitReadOnlyCheck = ReadOnlyPort<
  [ResolverPort['writable'], SyncPort['writable']] extends [false, false]
    ? Exclude<keyof ResolverPort | keyof SyncPort, ReadKeys> extends never ? true : false
    : false
>;

export interface DemoExitAssessment {
  readonly decision: DemoExitDecision;
  readonly evidence: string;
}

function sameQuantity(left: string, right: string): boolean {
  return Decimal.parse(left).equals(Decimal.parse(right));
}

function matchesCurrentOrder(
  result: TimedOutQueryResult,
  snapshot: DemoSyncSnapshot<ExchangeConfirmedOrder> | undefined,
): boolean {
  const order = snapshot?.entities.find(row => row.client_order_id === result.client_order_id);
  return result.resolution === 'confirmed' && result.order_state !== null && result.filled_quantity !== null &&
    order?.confirmation === 'confirmed' && order.state === result.order_state &&
    sameQuantity(order.filled_quantity, result.filled_quantity);
}

function matchesOrderState(
  result: TimedOutQueryResult,
  order: { readonly state: string; readonly filled_quantity: string },
): boolean {
  return result.resolution === 'confirmed' && result.order_state === order.state && result.filled_quantity !== null &&
    sameQuantity(result.filled_quantity, order.filled_quantity);
}

export class DemoSyncService {
  private readonly driver: SqliteDriver;
  private readonly repository: TradeRepository;
  private readonly dataset: FakeDemoDataset;
  private readonly now: () => string;

  constructor(options: DemoSyncServiceOptions) {
    this.driver = options.driver;
    this.repository = options.repository;
    this.dataset = options.dataset;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 同步所在命名空间（与注入快照、仓储绑定同一命名空间）。 */
  get scope(): TradeScope {
    return makeScope(this.dataset.mode, this.dataset.account_id);
  }

  /** 退出核对：先查超时目标，再读完整快照；两次读取共用同一判定时刻。 */
  async assessExit(
    facts: readonly LocalDemoCancelTimeout[],
    query: DemoReadOnlyQueryPort = new FakeDemoReadOnlyQueryPort(this.dataset),
  ): Promise<DemoExitAssessment> {
    const scope = this.scope;
    const now = this.now();
    const snapshots: unknown[] = [];
    const read = async <T>(next: Promise<DemoSyncSnapshot<T>>): Promise<DemoSyncSnapshot<T>> => {
      const snapshot = await next;
      if (snapshot) {
        if (snapshot.mode !== scope.mode || snapshot.account_id !== scope.account_id) {
          throw new TradeError('trade_scope_violation', '虚拟盘快照的命名空间与请求不一致', {});
        }
        snapshots.push([snapshot.source, Array.isArray(snapshot.entities) ? snapshot.entities.map(entity => {
          // 观测时间会随重查改变，不是告警所依据的业务事实。
          const { observed_at: _observedAt, updated_at: _updatedAt, ...risk } = entity as {
            observed_at?: string; updated_at?: string;
          };
          return risk;
        }) : null]);
      }
      return snapshot;
    };
    const observed: DemoReadOnlyQueryPort = {
      name: query.name,
      writable: false,
      queryOrders: bound => read(query.queryOrders(bound)),
      queryFills: bound => read(query.queryFills(bound)),
      queryPositions: bound => read(query.queryPositions(bound)),
      queryAccountReport: bound => read(query.queryAccountReport(bound)),
    };
    const preliminary: TimedOutQueryResult[] = [];
    for (const fact of facts) {
      assertScope(fact.scope, scope);
      if (fact.action !== 'cancel' || fact.issued !== true || fact.result !== 'timeout') {
        throw new Error('未决的合成撤单事实格式无效');
      }
      preliminary.push(await resolveTimedOutOrder(scope, fact.client_order_id, observed, now));
    }

    let orders: DemoSyncSnapshot<ExchangeConfirmedOrder> | undefined;
    const outcome = await this.syncOnce({
      ...observed,
      queryOrders: async bound => orders = await observed.queryOrders(bound),
      queryAccountReport: async bound => {
        const account = await observed.queryAccountReport(bound);
        if (preliminary.some(result => !matchesCurrentOrder(result, orders))) {
          // 四份快照已读取，但与预查无法互证。沿用 #61 的证据不可用路径，不落库，
          // #40 也不得把这批成交当成 #62 覆盖核对的已确认证据。
          throw new Error('撤单超时证据未决');
        }
        return account;
      },
    }, now);

    let decision = evaluateDemoExit(outcome);
    if (decision !== 'unknown') {
      for (const result of preliminary) {
        const order = outcome.recovery.orders.find(row => row.client_order_id === result.client_order_id);
        const fact = outcome.order_facts.find(row => row.client_order_id === result.client_order_id);
        if (!order || !fact?.recorded_matches_reported || fact.source !== 'exchange_confirmed_snapshot' ||
            !sameQuantity(order.recorded_quantity, order.filled_quantity) ||
            !matchesOrderState(result, order) || !matchesOrderState(result, fact)) {
          decision = 'unknown';
          break;
        }
        // 仅 canceled 表示撤销；filled 是成交。拒绝状态不是撤销成功。
        if (order.state !== 'canceled' && order.state !== 'filled') decision = 'pending';
      }
    }
    return {
      decision,
      evidence: JSON.stringify({
        scope, facts, preliminary, snapshots,
        syncUnknowns: outcome.sync.unknowns,
        orderFacts: outcome.order_facts,
        recovery: outcome.recovery,
      }),
    };
  }

  /**
   * 跑一次同步 + 恢复对账。
   *
   * 顺序固定：同步（fail-closed，不一致即不写）→ 读订单状态事实 → #40 恢复对账
   * （喂入同一份已确认成交证据）→ 比对规则 2 的两个结论。
   */
  async syncOnce(query: DemoReadOnlyQueryPort = new FakeDemoReadOnlyQueryPort(this.dataset), now = this.now()): Promise<DemoSyncRunOutcome> {
    const scope = this.scope;
    const sync = await runDemoSync({
      scope,
      repository: this.repository,
      query,
      now,
    });
    const orderFacts = readOrderStateFacts(this.repository, scope);
    // R2 的证据来源：**#61 已校验通过的那一份已确认成交**（`runDemoSync` 的闸门 3 产物），
    // 不是未校验的原始快照成交 —— 否则某条成交被 #61 判未知时，#40 仍会把它当成
    // 已确认证据，两侧就可能得出相反结论（契约 v1.2 ① 的前提）。
    const recovery = recoverAfterRestart(this.driver, scope, {
      confirmed_evidence: sync.rule_checks_evaluated
        ? { available: true, fills: toFillEvidence(sync.confirmed_fills) }
        : { available: false },
    });
    // 只有两侧都实际完成规则 2 判定时才比较；早退 = 证据不完整，不伪装成
    // agrees=true/false 的业务结论。这里用 null 明确表达「未比较」。
    const rule2SyncUnknown = sync.rule_checks_evaluated
      ? sync.unknowns.some(row => row.diagnostic === 'protection_without_fills')
      : null;
    const rule2RecoveryUnknown = sync.rule_checks_evaluated
      ? recovery.unknowns.some(row => row.rule === 2)
      : null;
    const rule2Agrees = rule2SyncUnknown === null || rule2RecoveryUnknown === null
      ? null
      : rule2SyncUnknown === rule2RecoveryUnknown;
    return {
      scope: { mode: scope.mode, account_id: scope.account_id },
      sync,
      order_facts: orderFacts,
      recovery,
      rule_2_agrees: rule2Agrees,
      rule_2_sync_unknown: rule2SyncUnknown,
      rule_2_recovery_unknown: rule2RecoveryUnknown,
    };
  }
}

/** 快照已确认成交 → #40 规则 2 的判据证据（与 #61 用同一份已校验数据）。 */
function toFillEvidence(
  fills: readonly FakeDemoDataset['fills'][number][],
): readonly FillEvidence[] {
  return fills.map(fill => ({
    fill_id: fill.fill_id,
    client_order_id: fill.client_order_id,
    instId: fill.instId,
    side: fill.side,
    quantity: fill.quantity,
    price: fill.price,
    filled_at: fill.filled_at,
  }));
}
