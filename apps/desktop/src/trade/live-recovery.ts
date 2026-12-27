/**
 * 崩溃 / 休眠恢复的生命周期领域状态机（#68 / REQ-T7-05，契约 v1.1 §5）。
 *
 * 本模块只表达**状态与判据**，不做任何 IO：
 *
 * - 状态只有两态：`armed ∈ {true, false}`（默认 false，永不自动置 true）；
 * - `suspend` / `resume` 都落到 `armed=false`（fail-closed，见契约 §4）；
 * - 「对账成功」判据 `isReconcileSuccess()` 只用于呈现，**绝不作为 arm 条件**。
 *
 * 硬纪律（扫描器按此判定）：
 *
 * 1. 零 import（连类型 import 也没有）：不碰 Node / Electron / 网络 / 凭证；
 * 2. 零 IO：不读库、不写审计、不读环境变量、不联网；
 * 3. 没有 `arm()`：本票不提供任何生产级「重新启用」入口（契约 §2.5）。
 */

/** 电源生命周期事件类别（与本目录外的事件形状结构兼容）。 */
export type RecoveryEventKind = 'suspend' | 'resume';

export interface RecoveryLifecycleEvent {
  readonly kind: RecoveryEventKind;
  readonly occurred_at: string;
}

/** 生命周期阶段：休眠中 / 运行中。 */
export type RecoveryPhase = 'running' | 'suspended';

/** 状态机快照（纯读取，不含账户标识与任何价格 / 数量）。 */
export interface RecoverySnapshot {
  readonly armed: boolean;
  readonly phase: RecoveryPhase;
  readonly last_event_kind: RecoveryEventKind | null;
  readonly last_event_at: string | null;
  readonly suspend_count: number;
  readonly resume_count: number;
}

/** 一次事件处理的结果：是否发生 armed 由 true→false 的变化 + 处理后的快照。 */
export interface RecoveryTransition {
  readonly changed: boolean;
  readonly kind: RecoveryEventKind;
  readonly snapshot: RecoverySnapshot;
}

/** 「对账成功」判据的输入（只取 `live:health` 的两个字段）。 */
export interface ReconcileSuccessInput {
  readonly level: string;
  readonly has_reconcile_result: boolean;
}

/**
 * 「对账成功」判据（契约 §3 A3）：`level === 'healthy' && has_reconcile_result === true`。
 *
 * 只用于呈现；本模块与调用方都不得据此改动闸门（arm 只能由显式用户动作触发）。
 */
export function isReconcileSuccess(input: ReconcileSuccessInput): boolean {
  return input.level === 'healthy' && input.has_reconcile_result === true;
}

/**
 * 生命周期纯状态机。
 *
 * - 初始：`armed=false`、`phase='running'`、无事件计数；
 * - `onSuspend`：记录事件、`armed=false`、`phase='suspended'`；
 * - `onResume`：记录事件、`armed=false`、`phase='running'`；
 * - `snapshot()`：只读快照（返回新对象，外部改不动内部状态）。
 */
export class RecoveryLifecycle {
  private armedState = false;
  private phaseState: RecoveryPhase = 'running';
  private lastEventKind: RecoveryEventKind | null = null;
  private lastEventAt: string | null = null;
  private suspendCount = 0;
  private resumeCount = 0;

  onSuspend(event: RecoveryLifecycleEvent): RecoveryTransition {
    const changed = this.armedState;
    this.armedState = false;
    this.phaseState = 'suspended';
    this.lastEventKind = 'suspend';
    this.lastEventAt = event.occurred_at;
    this.suspendCount += 1;
    return { changed, kind: 'suspend', snapshot: this.snapshot() };
  }

  onResume(event: RecoveryLifecycleEvent): RecoveryTransition {
    const changed = this.armedState;
    this.armedState = false;
    this.phaseState = 'running';
    this.lastEventKind = 'resume';
    this.lastEventAt = event.occurred_at;
    this.resumeCount += 1;
    return { changed, kind: 'resume', snapshot: this.snapshot() };
  }

  snapshot(): RecoverySnapshot {
    return {
      armed: this.armedState,
      phase: this.phaseState,
      last_event_kind: this.lastEventKind,
      last_event_at: this.lastEventAt,
      suspend_count: this.suspendCount,
      resume_count: this.resumeCount,
    };
  }
}
