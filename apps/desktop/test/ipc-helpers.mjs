/**
 * IPC 测试辅助：假 ipcMain、假 sender frame、假 bridge。
 *
 * 全部测试都不依赖真实 Electron 窗口：假 ipcMain 复刻 Electron 的语义——
 * 未注册通道**没有** handler，调用时抛「no handler registered」，不会误接到别的 handler。
 */

export function createFakeIpcMain() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handlers,
    listeners,
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    on(channel, listener) {
      listeners.set(channel, listener);
    },
    /** 模拟 ipcRenderer.invoke：未注册通道直接失败。 */
    async invoke(channel, event, ...args) {
      const handler = handlers.get(channel);
      if (!handler) {
        throw new Error(`Error invoking remote method '${channel}': no handler registered`);
      }
      return handler(event, ...args);
    },
    /** 模拟 ipcRenderer.send：未注册通道直接失败。 */
    emit(channel, event, ...args) {
      const listener = listeners.get(channel);
      if (!listener) {
        throw new Error(`no listener registered for '${channel}'`);
      }
      return listener(event, ...args);
    },
  };
}

/** 假 WebFrameMain：顶层 frame 的 top 自引用。 */
export function createFrame(url) {
  const frame = { url, top: null };
  frame.top = frame;
  return frame;
}

/** 假子 frame：top 指向另一个 frame。 */
export function createChildFrame(url, top) {
  return { url, top };
}

export function createEvent(senderFrame) {
  return { senderFrame };
}

/** 记录调用并可编排返回值的假 bridge（preload 侧）。 */
export function createFakeBridge(responders = {}) {
  const calls = [];
  const subscriptions = new Map();
  return {
    calls,
    subscriptions,
    async invoke(channel, ...args) {
      calls.push({ kind: 'invoke', channel, args });
      const responder = responders[channel];
      if (typeof responder === 'function') {
        return responder(...args);
      }
      return responder;
    },
    send(channel, ...args) {
      calls.push({ kind: 'send', channel, args });
    },
    on(channel, listener) {
      calls.push({ kind: 'on', channel, args: [] });
      subscriptions.set(channel, listener);
    },
  };
}

/** 收集主进程日志行（内容必须已脱敏）。 */
export function createIpcLog() {
  const lines = [];
  return {
    lines,
    log(level, message, fields) {
      lines.push({ level, message, ...(fields ?? {}) });
    },
    get text() {
      return lines.map(line => JSON.stringify(line)).join('\n');
    },
  };
}
