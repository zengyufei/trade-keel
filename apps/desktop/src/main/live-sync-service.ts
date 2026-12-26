/**
 * 实盘只读同步接线（#65 / REQ-T7-02）：**主进程**侧的同步编排。
 *
 * 调用边界（契约 v1 §3.1）：
 *
 * 1. **领域层不认识凭证**：只读端口由本层注入，领域层只看到四类只读数据与命名空间；
 *    凭证值既不进入领域层，也不进入返回结构。
 * 2. **凭证按需取用**：默认路径只用本地合成替身，**不读任何凭证文件**；
 *    只有在装配真实只读端口时，才按 `live` 槽读取，且只交 `okx` 连接器。
 * 3. **零写接口**：本层没有任何写入口；同步结论只以 `LiveSyncResult` 与
 *    主进程侧脱敏日志呈现，**不进 IPC、不进 SQLite**。
 *
 * 与 #61 的虚拟盘同步接线**完全独立**：不共享抽象层，不互相 import。
 */

import { loadCredentialVault } from '../config/credential-vault';
import type { CredentialField } from '../config/credential-profile';
import { redact } from '../host/redact';
import { TradeError } from '../trade/errors';
import { runLiveSync, type LiveReadOnlyQueryPort, type LiveSyncResult } from '../trade/live-sync';
import { makeScope, scopeLabel, type TradeScope } from '../trade/modes';
import { buildLocalLiveDataset, FakeLiveReadOnlyQueryPort, type LiveDataset } from './live-sync-fixture';

export interface LiveSyncServiceOptions {
  /** 同步所在命名空间（只接受实盘）。 */
  readonly scope: TradeScope;
  /** 合成数据集；缺省按判定时刻现场合成。 */
  readonly dataset?: LiveDataset;
  /** 只读端口；缺省用本地合成端口。 */
  readonly query?: LiveReadOnlyQueryPort;
  /** 判定时刻；缺省取当前 UTC。 */
  readonly now?: () => string;
}

export interface LiveSyncRunOutcome {
  readonly scope: { readonly mode: string; readonly account_id: string };
  /** 只读同步结论（未知态即 fail-closed）。 */
  readonly sync: LiveSyncResult;
  /** 主进程脱敏日志行（不含凭证、账户号明文、价格与数量）。 */
  readonly log_line: string;
}

/**
 * 实盘只读同步服务。
 *
 * 默认路径**不读凭证文件、不联网、不落库**：只跑本地合成替身 + 交叉对账。
 */
export class LiveSyncService {
  private readonly boundScope: TradeScope;
  private readonly dataset: LiveDataset | undefined;
  private readonly query: LiveReadOnlyQueryPort | undefined;
  private readonly now: () => string;

  constructor(options: LiveSyncServiceOptions) {
    this.boundScope = makeScope(options.scope.mode, options.scope.account_id);
    this.dataset = options.dataset;
    this.query = options.query;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 同步所在命名空间。 */
  get scope(): TradeScope {
    return this.boundScope;
  }

  /**
   * 跑一次只读同步 + 交叉对账。
   *
   * 顺序与领域层一致：取四类只读快照 → 校验 → 交叉对账 → 风险闸门 → 输出结论。
   * 任一步不通过即结论 `unknown`，未知条目全部列出，**不写任何行**。
   */
  async syncOnce(
    query?: LiveReadOnlyQueryPort,
    now: string = this.now(),
  ): Promise<LiveSyncRunOutcome> {
    const scope = this.boundScope;
    const dataset = this.dataset ?? buildLocalLiveDataset(scope, now);
    const port = query ?? this.query ?? new FakeLiveReadOnlyQueryPort(dataset);
    const sync = await runLiveSync({ scope, query: port, now });
    return {
      scope: { mode: scope.mode, account_id: scope.account_id },
      sync,
      log_line: buildSyncLogLine(scope, sync),
    };
  }
}

/**
 * 主进程脱敏日志行：只带命名空间标签、结论与计数。
 *
 * 不回显账户号明文、价格、数量与任何凭证内容。
 */
function buildSyncLogLine(scope: TradeScope, sync: LiveSyncResult): string {
  return redact(
    `[live-readonly-sync] ${scopeLabel(scope)} status=${sync.status} ` +
      `unknowns=${sync.unknowns.length} pending=${sync.pending.length} ` +
      `persisted=${String(sync.persisted)} new_risk_allowed=${String(sync.new_risk_allowed)} ` +
      `reason_code=${sync.new_risk_reason_code}`,
  );
}

// ============================================================ 凭证按需取用

/**
 * 凭证授予：只暴露 `okx` 连接器的字段读取。
 *
 * 字段值**不进入**领域层，也**不进入**任何返回结构；未知字段按凭证层既有码拒绝。
 */
export interface LiveCredentialGrant {
  readonly connector: 'okx';
  read(field: string): string;
}

/**
 * 主进程按需读取 `live` 槽凭证。
 *
 * - 槽位**不回退**：`live` 槽缺失即拒（不回退 `demo` 槽）；
 * - 只交 `okx` 连接器：其他连接器按凭证层既有码拒绝；
 * - 一次只读所需字段：字段值由调用方按需读取，不预取、不缓存。
 */
export function loadLiveCredentialGrant(profilePath: string): LiveCredentialGrant {
  const vault = loadCredentialVault(profilePath, 'live');
  const connector = vault.forConnector('okx');
  return {
    connector: 'okx',
    read: (field: string) => connector.read(field as CredentialField),
  };
}

/**
 * 装配真实只读端口（按需读凭证）。
 *
 * 真实适配器由调用方注入 `connect`；本函数只负责**按需取用凭证**并校验端口的只读声明。
 * 默认路径不使用本函数，因此默认不读任何凭证文件。
 */
export async function createLiveReadOnlyPort(
  profilePath: string,
  connect: (grant: LiveCredentialGrant) => Promise<LiveReadOnlyQueryPort>,
): Promise<LiveReadOnlyQueryPort> {
  const grant = loadLiveCredentialGrant(profilePath);
  const port = await connect(grant);
  if (port === null || port === undefined || port.writable !== false) {
    throw new TradeError('trade_invalid_argument', '只读端口必须声明 writable=false', {});
  }
  return port;
}
