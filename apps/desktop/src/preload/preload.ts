/**
 * 渲染进程桥：只暴露白名单通道，渲染进程不持有凭证、文件句柄或 Node API。
 */

import { contextBridge, ipcRenderer } from 'electron';

import { HOST_IPC_CHANNELS } from '../main/host-ipc';
import type { HostSnapshot } from '../host/types';

export interface TradeKeelHostApi {
  getSnapshot(): Promise<HostSnapshot>;
  onSnapshot(listener: (snapshot: HostSnapshot) => void): void;
  requestExplicitQuit(): void;
  hideWindow(): void;
  getLaunchAtLogin(): Promise<boolean>;
  setLaunchAtLogin(enabled: boolean): Promise<boolean>;
}

const api: TradeKeelHostApi = {
  getSnapshot: () => ipcRenderer.invoke(HOST_IPC_CHANNELS.snapshot) as Promise<HostSnapshot>,
  onSnapshot: listener => {
    ipcRenderer.on(HOST_IPC_CHANNELS.state, (_event, snapshot: HostSnapshot) => {
      listener(snapshot);
    });
  },
  requestExplicitQuit: () => {
    ipcRenderer.send(HOST_IPC_CHANNELS.explicitQuit);
  },
  hideWindow: () => {
    ipcRenderer.send(HOST_IPC_CHANNELS.hideWindow);
  },
  getLaunchAtLogin: () => ipcRenderer.invoke(HOST_IPC_CHANNELS.launchAtLoginGet) as Promise<boolean>,
  setLaunchAtLogin: enabled => ipcRenderer.invoke(HOST_IPC_CHANNELS.launchAtLoginSet, enabled) as Promise<boolean>,
};

contextBridge.exposeInMainWorld('tradeKeelHost', api);
