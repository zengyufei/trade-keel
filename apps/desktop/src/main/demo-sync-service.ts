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
  runDemoSync,
  type FakeDemoDataset,
  type DemoSyncResult,
} from '../trade/demo-sync';
import { makeScope, type TradeScope } from '../trade/modes';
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

  /**
   * 跑一次同步 + 恢复对账。
   *
   * 顺序固定：同步（fail-closed，不一致即不写）→ 读订单状态事实 → #40 恢复对账
   * （喂入同一份已确认成交证据）→ 比对规则 2 的两个结论。
   */
  async syncOnce(): Promise<DemoSyncRunOutcome> {
    const scope = this.scope;
    // 端口注入方 = 主进程 trade 服务层（唯一）；fake-only 合成快照，无写入口。
    const query = new FakeDemoReadOnlyQueryPort(this.dataset);
    const sync = await runDemoSync({
      scope,
      repository: this.repository,
      query,
      now: this.now(),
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
