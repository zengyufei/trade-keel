/**
 * UI → 宿主 的受限 IPC（首版最小集，完整审计归 #16 / REQ-T1-04）。
 *
 * 只注册白名单通道；渲染进程拿不到凭证、文件句柄或 Node API，只能读快照与触发两个用户动作。
 */

import type { HostSnapshot } from '../host/types';

export const HOST_IPC_CHANNELS = {
  snapshot: 'host:snapshot',
  state: 'host:state',
  explicitQuit: 'host:explicit-quit',
  hideWindow: 'window:hide',
  launchAtLoginGet: 'launch-at-login:get',
  launchAtLoginSet: 'launch-at-login:set',
} as const;

export const HOST_IPC_ALLOWLIST: readonly string[] = Object.values(HOST_IPC_CHANNELS);

/** 渲染进程可主动调用的通道；host:state 是主进程 → 渲染进程的单向推送，不注册到 ipcMain。 */
export const HOST_IPC_RENDERER_CALLABLE: readonly string[] = [
  HOST_IPC_CHANNELS.snapshot,
  HOST_IPC_CHANNELS.explicitQuit,
  HOST_IPC_CHANNELS.hideWindow,
  HOST_IPC_CHANNELS.launchAtLoginGet,
  HOST_IPC_CHANNELS.launchAtLoginSet,
];

export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
}

export interface HostIpcOptions {
  readonly ipcMain: IpcMainLike;
  readonly getSnapshot: () => HostSnapshot;
  readonly requestExplicitQuit: () => void;
  readonly hideWindow: () => void;
  readonly getLaunchAtLogin: () => boolean;
  readonly setLaunchAtLogin: (enabled: boolean) => boolean;
}

export function registerHostIpc(options: HostIpcOptions): void {
  const { ipcMain } = options;

  ipcMain.handle(HOST_IPC_CHANNELS.snapshot, () => options.getSnapshot());

  ipcMain.on(HOST_IPC_CHANNELS.explicitQuit, () => {
    options.requestExplicitQuit();
  });

  ipcMain.on(HOST_IPC_CHANNELS.hideWindow, () => {
    options.hideWindow();
  });

  ipcMain.handle(HOST_IPC_CHANNELS.launchAtLoginGet, () => options.getLaunchAtLogin());

  ipcMain.handle(HOST_IPC_CHANNELS.launchAtLoginSet, (_event, ...args: unknown[]) => {
    const [enabled] = args;
    if (typeof enabled !== 'boolean') {
      throw new Error('launch-at-login:set 只接受 boolean');
    }
    return options.setLaunchAtLogin(enabled);
  });
}
