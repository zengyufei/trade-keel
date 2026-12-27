/**
 * 电源生命周期端口（#68 / REQ-T7-05，契约 v1.1 §3 A1 / §6）。
 *
 * 电源事件在 CI 与离屏测试中无法真实触发，因此把能力收口成**可注入端口**：
 *
 * - 真实实现 `createElectronPowerLifecyclePort`：调用方注入 `powerMonitor`，
 *   本文件**不 import `electron`**；只能在 `app.whenReady()` 之后构造（由 `index.ts` 保证）。
 * - 假实现 `createFakePowerLifecyclePort`：测试 / 演练用，`emit(kind)` 驱动，
 *   `listenerCount` 只读观测。
 *
 * 硬纪律：
 *
 * 1. 端口成员白名单固定 `{ name, writable, subscribe }`（扫描器按此判违规）；
 * 2. `writable: false` 与类型级只读断言并存（`POWER_LIFECYCLE_PORT_IS_READ_ONLY` 必须为 true）；
 * 3. `subscribe` 成对注册 `suspend` / `resume`，返回的退订函数**一次调用移除两者**、
 *    可重复调用无损失（移除后不留监听）。
 */

export interface PowerLifecycleEvent {
  readonly kind: 'suspend' | 'resume';
  readonly occurred_at: string;
}

/** 只读电源生命周期端口（成员白名单见扫描脚本）。 */
export interface PowerLifecyclePort {
  readonly name: string;
  readonly writable: false;
  subscribe(listener: (event: PowerLifecycleEvent) => void): () => void;
}

/**
 * 端口「无写方法」的类型级断言：白名单之外的成员必须为 `never`。
 *
 * 多出任何成员（例如 `placeOrder` / `cancelOrder`）都会让本类型变成 `false`，
 * 使下行的 `POWER_LIFECYCLE_PORT_IS_READ_ONLY: ... = true` 无法通过类型检查。
 */
export type PowerLifecyclePortIsReadOnly = Exclude<
  keyof PowerLifecyclePort,
  'name' | 'writable' | 'subscribe'
> extends never
  ? true
  : false;

export const POWER_LIFECYCLE_PORT_IS_READ_ONLY: PowerLifecyclePortIsReadOnly = true;

/** `powerMonitor` 的最小结构（只为注入，不引入 electron 依赖）。 */
export interface PowerMonitorLike {
  on(event: 'suspend' | 'resume', listener: () => void): unknown;
  off(event: 'suspend' | 'resume', listener: () => void): unknown;
}

export interface ElectronPowerLifecycleOptions {
  /** `electron` 的 `powerMonitor`（必须在 app ready 之后注入）。 */
  readonly powerMonitor: PowerMonitorLike;
  /** 事件时刻来源（ISO 8601 文本）。 */
  readonly now: () => string;
}

export interface FakePowerLifecycleOptions {
  readonly now: () => string;
}

/** 假端口的只读观测面（`emit` 与 `listenerCount` 只供测试 / 演练）。 */
export interface FakePowerLifecyclePort extends PowerLifecyclePort {
  emit(kind: PowerLifecycleEvent['kind']): void;
  readonly listenerCount: number;
}

/** 秒级 ISO 8601（`occurred_at` 口径：去掉毫秒）。 */
function secondIso(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return `${new Date(Math.floor(parsed / 1000) * 1000).toISOString().slice(0, 19)}Z`;
}

/**
 * 真实实现：成对注册 `suspend` / `resume`。
 *
 * 退订函数一次调用移除两者；重复调用不做事、不报错。
 */
export function createElectronPowerLifecyclePort(
  options: ElectronPowerLifecycleOptions,
): PowerLifecyclePort {
  const now = options.now;
  const monitor = options.powerMonitor;

  return {
    name: 'electron_power_monitor',
    writable: false,
    subscribe(listener: (event: PowerLifecycleEvent) => void): () => void {
      const onSuspend = (): void => {
        listener({ kind: 'suspend', occurred_at: now() });
      };
      const onResume = (): void => {
        listener({ kind: 'resume', occurred_at: now() });
      };
      try {
        monitor.on('suspend', onSuspend);
        monitor.on('resume', onResume);
      } catch (error) {
        // 注册失败不得留下半对监听。
        monitor.off('suspend', onSuspend);
        monitor.off('resume', onResume);
        throw error;
      }
      let active = true;
      return (): void => {
        if (!active) return;
        active = false;
        monitor.off('suspend', onSuspend);
        monitor.off('resume', onResume);
      };
    },
  };
}

/**
 * 假实现：测试 / 演练用。
 *
 * `emit(kind)` 把事件推给当前全部监听者；`occurred_at` 取 `now()` 的秒级 ISO；
 * `listenerCount` 只读。
 */
export function createFakePowerLifecyclePort(
  options: FakePowerLifecycleOptions,
): FakePowerLifecyclePort {
  const listeners = new Set<(event: PowerLifecycleEvent) => void>();
  return {
    name: 'fake_power_lifecycle',
    writable: false,
    subscribe(listener: (event: PowerLifecycleEvent) => void): () => void {
      listeners.add(listener);
      let active = true;
      return (): void => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },
    emit(kind: PowerLifecycleEvent['kind']): void {
      const occurredAt = secondIso(options.now());
      for (const listener of [...listeners]) {
        listener({ kind, occurred_at: occurredAt });
      }
    },
    get listenerCount(): number {
      return listeners.size;
    },
  };
}
