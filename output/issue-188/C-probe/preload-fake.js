/**
 * 切面 C 假桥 preload：只暴露与真实 TradeKeelHostApi 同名的具名方法，全部转给探针主进程。
 */
const { contextBridge, ipcRenderer } = require('electron');

const api = {
  getSnapshot: () => ipcRenderer.invoke('fake:getSnapshot'),
  onSnapshot: listener => {
    ipcRenderer.on('fake:state', (_event, payload) => listener(payload));
  },
  requestExplicitQuit: () => ipcRenderer.send('fake:explicitQuit'),
  hideWindow: () => ipcRenderer.send('fake:hideWindow'),
  getLaunchAtLogin: () => ipcRenderer.invoke('fake:getLaunchAtLogin'),
  setLaunchAtLogin: enabled => ipcRenderer.invoke('fake:setLaunchAtLogin', enabled),
  getTradeSnapshot: () => ipcRenderer.invoke('fake:getTradeSnapshot'),
  submitTradeIntent: request => ipcRenderer.invoke('fake:submitTradeIntent', request),
  cancelTradeIntent: request => ipcRenderer.invoke('fake:cancelTradeIntent', request),
  closeTradePosition: request => ipcRenderer.invoke('fake:closeTradePosition', request),
  getSignalEvidence: () => ipcRenderer.invoke('fake:getSignalEvidence'),
  setTradeTimeGate: request => ipcRenderer.invoke('fake:setTradeTimeGate', request),
};

contextBridge.exposeInMainWorld('tradeKeelHost', api);
