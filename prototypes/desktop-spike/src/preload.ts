import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('spike', {
  snapshot: () => ipcRenderer.invoke('spike:snapshot'),
  quit: () => ipcRenderer.invoke('spike:quit'),
  onEvent: (callback: (event: Record<string, unknown>) => void) => {
    const listener = (_event: unknown, payload: Record<string, unknown>): void => callback(payload);
    ipcRenderer.on('spike:event', listener);
    return () => ipcRenderer.removeListener('spike:event', listener);
  },
});
