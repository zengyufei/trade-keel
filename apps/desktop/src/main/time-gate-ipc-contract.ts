/**
 * `trade:time-gate-set` 的跨 IPC 载荷类型（#188 / REQ-T2-05 · FN-6.4）。
 *
 * 冻结依据：`docs/architecture/desktop-ipc-contract.md` §3 / §5 / §10.6
 * 与 `docs/adr/0009-desktop-ipc-boundary.md`。
 *
 * 本模块**只承载类型**：不 import electron、不 import node 内置模块，
 * preload 可以在 `sandbox: true` 下安全地按类型引用它。
 *
 * 纪律：
 * - 字段白名单是**精确集合**：未知字段一律 `ipc_bad_args`（解析在 `ipc-boundary.ts`）；
 * - 只用逻辑标识，**不传**路径、凭证、环境变量与 DSN；
 * - 失败原因不回显被拒值。
 */

/**
 * 时钟证据（协议只开放 4 个字段，缺项按 `null` 处理）。
 *
 * 与领域侧 `TrustedClockEvidence` 的差异：领域类型另有 `synced_at`，
 * 协议未开放该字段（渲染进程无从证明同步时刻），由主进程按观测时刻归一。
 */
export interface TradeTimeGateSetEvidence {
  readonly source: string | null;
  readonly observed_at: string | null;
  readonly sync_healthy: boolean | null;
  readonly offset_ms: number | null;
}

/** `trade:time-gate-set` 的入参载荷（白名单精确集合）。 */
export interface TradeTimeGateSetRequest {
  /** `true` = 启用（协议保留，界面首版不提供该入口）；`false` = 关闭。 */
  readonly enabled: boolean;
  /** 操作主体：逻辑标识，非空、非凭证、非路径。 */
  readonly actor: string;
  /** 请求标识：主进程按它幂等（同一 `request_id` 同结果视为成功）。 */
  readonly request_id: string;
  /** 发生时间：RFC3339，可被 `parseTrustedInstant` 解析。 */
  readonly occurred_at: string;
  /** 本次开关变更所依据的时钟证据；缺省 `null`。 */
  readonly evidence: TradeTimeGateSetEvidence | null;
}

/**
 * `trade:time-gate-set` 的返回载荷。
 *
 * 字段与 `config.change` 审计事件（`entity_type = 'time_gate'`）一一对应：
 * 审计动作、主体、发生时间、请求标识、前后状态与载荷。
 */
export interface TradeTimeGateSetResult {
  readonly action: 'config.change';
  readonly entity_type: 'time_gate';
  readonly entity_id: 'time_gate';
  readonly request_id: string;
  readonly occurred_at: string;
  readonly actor: string;
  /** 变更前的开关值。 */
  readonly before_state: { readonly enabled: boolean };
  /** 变更后的生效值（= 入参 `enabled`）。 */
  readonly after_state: { readonly enabled: boolean };
  /** 审计载荷：入参证据，缺项 `null`。 */
  readonly payload: {
    readonly source: string | null;
    readonly observed_at: string | null;
    readonly sync_healthy: boolean | null;
    readonly offset_ms: number | null;
  };
}
