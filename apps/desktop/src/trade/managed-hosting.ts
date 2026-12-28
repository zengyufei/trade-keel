/**
 * 托管启停状态机（#224 / 契约 v1.1 §5，**领域纯函数**，零 IO）。
 *
 * 五态唯一真值即本模块的 {@link MANAGED_HOSTING_TRANSITIONS}：9 个允许组合、
 * 其余组合一律 `managed_hosting_state_conflict`。状态不落库、无定时器、无自动转换；
 * 只有显式入口（`enable` / `disable` / `estop` / `halt` / `resume`）改变状态。
 *
 * 纯 TypeScript：不 import 存储、主进程、时钟或任何第三方包
 * （受 `scripts/scan-trade-boundary.mjs` 锁定）。
 */

export const MANAGED_HOSTING_STATES = [
  'disabled',
  'enabled',
  'stopped',
  'estop',
  'pending_recovery',
] as const;

export type ManagedHostingState = (typeof MANAGED_HOSTING_STATES)[number];

export const MANAGED_HOSTING_EVENTS = [
  'enable',
  'disable',
  'estop',
  'halt_stop',
  'halt_unknown',
  'halt_none',
  'resume_settled',
] as const;

export type ManagedHostingEvent = (typeof MANAGED_HOSTING_EVENTS)[number];

/** 非法转换的稳定拒绝原因（状态不变、零写、不调下游）。 */
export const MANAGED_HOSTING_STATE_CONFLICT = 'managed_hosting_state_conflict' as const;

/** 本服务自写的转换审计 `payload.kind`（契约 §7.1，五行）。 */
export const MANAGED_HOSTING_AUDIT_KINDS = [
  'managed_hosting_enable',
  'managed_hosting_disable',
  'managed_hosting_estop',
  'managed_hosting_halt',
  'managed_hosting_settled',
] as const;

export type ManagedHostingAuditKind = (typeof MANAGED_HOSTING_AUDIT_KINDS)[number];

export interface ManagedHostingTransition {
  readonly from: ManagedHostingState;
  readonly event: ManagedHostingEvent;
  readonly to: ManagedHostingState;
  /** 对应转换审计的 `payload.kind`；`halt_none` 无写，故为 `null`。 */
  readonly kind: ManagedHostingAuditKind | null;
}

/** 9 个允许组合（契约 §5 转换表逐行）；顺序即文档顺序。 */
export const MANAGED_HOSTING_TRANSITIONS: readonly ManagedHostingTransition[] = [
  { from: 'disabled', event: 'enable', to: 'enabled', kind: 'managed_hosting_enable' },
  { from: 'enabled', event: 'disable', to: 'stopped', kind: 'managed_hosting_disable' },
  { from: 'enabled', event: 'estop', to: 'estop', kind: 'managed_hosting_estop' },
  { from: 'enabled', event: 'halt_stop', to: 'stopped', kind: 'managed_hosting_halt' },
  { from: 'enabled', event: 'halt_unknown', to: 'pending_recovery', kind: 'managed_hosting_halt' },
  { from: 'enabled', event: 'halt_none', to: 'enabled', kind: null },
  { from: 'stopped', event: 'resume_settled', to: 'disabled', kind: 'managed_hosting_settled' },
  { from: 'estop', event: 'resume_settled', to: 'disabled', kind: 'managed_hosting_settled' },
  { from: 'pending_recovery', event: 'resume_settled', to: 'disabled', kind: 'managed_hosting_settled' },
];

/** 运行时可判别的状态取值（非法输入不给第五态外的值）。 */
export function isManagedHostingState(value: unknown): value is ManagedHostingState {
  return typeof value === 'string' && (MANAGED_HOSTING_STATES as readonly string[]).includes(value);
}

/** 运行时可判别的事件取值。 */
export function isManagedHostingEvent(value: unknown): value is ManagedHostingEvent {
  return typeof value === 'string' && (MANAGED_HOSTING_EVENTS as readonly string[]).includes(value);
}

/**
 * 状态转换（唯一判定入口）：
 * - 命中 {@link MANAGED_HOSTING_TRANSITIONS} → 返回目标态；
 * - 非法状态 / 事件 / 组合 → `managed_hosting_state_conflict`，不猜测、不兜底。
 */
export function nextManagedHostingState(
  state: ManagedHostingState,
  event: ManagedHostingEvent,
): { readonly ok: true; readonly state: ManagedHostingState }
  | { readonly ok: false; readonly reason: typeof MANAGED_HOSTING_STATE_CONFLICT } {
  if (!isManagedHostingState(state) || !isManagedHostingEvent(event)) {
    return { ok: false, reason: MANAGED_HOSTING_STATE_CONFLICT };
  }
  for (const transition of MANAGED_HOSTING_TRANSITIONS) {
    if (transition.from === state && transition.event === event) {
      return { ok: true, state: transition.to };
    }
  }
  return { ok: false, reason: MANAGED_HOSTING_STATE_CONFLICT };
}
