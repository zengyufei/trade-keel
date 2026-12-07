/**
 * 渲染进程桥的 API 表面：**只暴露具名方法**。
 *
 * 纪律（ADR-0009 §2、契约文档 §2/§3）：
 * - 不暴露 `ipcRenderer` 本体；
 * - 不提供通用 `invoke(channel, ...)` / `send(channel, ...)` 逃生口；
 * - 通道名唯一事实源是 `src/main/ipc-manifest.ts`，本文件不写字面量通道名；
 * - 暴露的方法集合必须与清单的 renderer 可调用集合**双向相等**（由 test/preload-contract.test.mjs 断言）。
 *
 * 本模块**刻意不 import electron**：`host-api.ts` 依赖的是抽象 bridge，
 * Electron 能力只存在于 `preload.ts` 的适配层。这样「被暴露的 API」与「Electron 能力」
 * 在模块层面就是分离的，静态扫描可以直接对 `host-api.ts` 断言「零 electron 依赖」。
 */

import type { HostSnapshot } from '../host/types';
import { IPC_CHANNELS, toRendererIpcError } from '../main/ipc-manifest';

/** preload 内部使用的最小 bridge 能力（由 preload.ts 用 ipcRenderer 实现）。 */
export interface HostApiBridge {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  on(channel: string, listener: (payload: unknown) => void): void;
}

/** 渲染进程能看到的全部能力；与清单的 preloadMethod 一一对应。 */
export interface TradeKeelHostApi {
  getSnapshot(): Promise<HostSnapshot>;
  onSnapshot(listener: (snapshot: HostSnapshot) => void): void;
  requestExplicitQuit(): void;
  hideWindow(): void;
  getLaunchAtLogin(): Promise<boolean>;
  setLaunchAtLogin(enabled: boolean): Promise<boolean>;
}

export function createHostApi(bridge: HostApiBridge): TradeKeelHostApi {
  return {
    getSnapshot: () => invoke<HostSnapshot>(bridge, IPC_CHANNELS.snapshot),
    onSnapshot: listener => {
      bridge.on(IPC_CHANNELS.state, payload => {
        listener(payload as HostSnapshot);
      });
    },
    requestExplicitQuit: () => {
      bridge.send(IPC_CHANNELS.explicitQuit);
    },
    hideWindow: () => {
      bridge.send(IPC_CHANNELS.hideWindow);
    },
    getLaunchAtLogin: () => invoke<boolean>(bridge, IPC_CHANNELS.launchAtLoginGet),
    setLaunchAtLogin: (enabled: boolean) =>
      invoke<boolean>(bridge, IPC_CHANNELS.launchAtLoginSet, enabled),
  };
}

/**
 * invoke 包装：跨 IPC 的错误统一归一成「稳定码 + 固定短句」，
 * 渲染进程拿不到主进程堆栈、路径或被拒参数。
 */
async function invoke<T>(
  bridge: HostApiBridge,
  channel: string,
  ...args: unknown[]
): Promise<T> {
  try {
    return (await bridge.invoke(channel, ...args)) as T;
  } catch (error) {
    throw toRendererIpcError(error);
  }
}
