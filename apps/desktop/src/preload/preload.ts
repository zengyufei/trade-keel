/**
 * 渲染进程桥的装配层：把 `ipcRenderer` 适配成 `HostApiBridge`，再把**具名方法**交给页面。
 *
 * 纪律（ADR-0009 §2、契约文档 §2/§3）：
 * - 暴露给页面的对象是 `createHostApi(...)` 的返回值，只含具名方法；
 * - `ipcRenderer` 本体**不**出现在暴露对象里，也没有通用 `invoke(channel, ...)` / `send(channel, ...)`；
 * - 通道名全部来自 `src/main/ipc-manifest.ts`，本文件不写字面量通道名。
 */

import { contextBridge, ipcRenderer } from 'electron';

import { createHostApi } from './host-api';
import type { HostApiBridge } from './host-api';

const bridge: HostApiBridge = {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  send: (channel, ...args) => ipcRenderer.send(channel, ...args),
  on: (channel, listener) => {
    ipcRenderer.on(channel, (_event, payload: unknown) => {
      listener(payload);
    });
  },
};

contextBridge.exposeInMainWorld('tradeKeelHost', createHostApi(bridge));
