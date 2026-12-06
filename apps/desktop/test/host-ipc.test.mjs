import assert from 'node:assert/strict';
import test from 'node:test';

import { DesktopHost } from '../dist/host/desktop-host.js';
import {
  HOST_IPC_ALLOWLIST,
  HOST_IPC_CHANNELS,
  HOST_IPC_RENDERER_CALLABLE,
  registerHostIpc,
} from '../dist/main/host-ipc.js';
import { createEventLog, createTrackingServices } from './helpers.mjs';

function createFakeIpcMain() {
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
  };
}

function setup() {
  const host = new DesktopHost({
    services: createTrackingServices([{ id: 'a' }], createEventLog()),
  });
  const ipcMain = createFakeIpcMain();
  const calls = { explicitQuit: 0, hideWindow: 0, launchAtLogin: [] };
  let enabled = false;

  registerHostIpc({
    ipcMain,
    getSnapshot: () => host.snapshot(),
    requestExplicitQuit: () => {
      calls.explicitQuit += 1;
    },
    hideWindow: () => {
      calls.hideWindow += 1;
    },
    getLaunchAtLogin: () => enabled,
    setLaunchAtLogin: value => {
      calls.launchAtLogin.push(value);
      enabled = value;
      return enabled;
    },
  });

  return { host, ipcMain, calls };
}

test('只注册白名单通道', () => {
  const { ipcMain } = setup();
  const registered = [...ipcMain.handlers.keys(), ...ipcMain.listeners.keys()].sort();
  assert.deepEqual(registered, [...HOST_IPC_RENDERER_CALLABLE].sort());
  assert.equal(HOST_IPC_ALLOWLIST.length, 6);
  assert.equal(HOST_IPC_RENDERER_CALLABLE.length, 5);
  assert.ok(
    !registered.includes(HOST_IPC_CHANNELS.state),
    'host:state 只做主进程 → 渲染进程推送，渲染进程不得注册或调用',
  );
});

test('host:snapshot 返回宿主快照（只读状态）', async () => {
  const { host, ipcMain } = setup();
  await host.start();
  const handler = ipcMain.handlers.get(HOST_IPC_CHANNELS.snapshot);
  assert.ok(handler);
  const snapshot = handler({});
  assert.equal(snapshot.host_state, 'ready');
  assert.equal(snapshot.services[0].service_state, 'ready');
});

test('host:explicit-quit 与 window:hide 触发对应动作', () => {
  const { ipcMain, calls } = setup();
  ipcMain.listeners.get(HOST_IPC_CHANNELS.explicitQuit)?.({});
  ipcMain.listeners.get(HOST_IPC_CHANNELS.hideWindow)?.({});
  assert.equal(calls.explicitQuit, 1);
  assert.equal(calls.hideWindow, 1);
});

test('launch_at_login：get 只读，set 仅接受 boolean', () => {
  const { ipcMain, calls } = setup();
  const get = ipcMain.handlers.get(HOST_IPC_CHANNELS.launchAtLoginGet);
  const set = ipcMain.handlers.get(HOST_IPC_CHANNELS.launchAtLoginSet);
  assert.ok(get && set);

  assert.equal(get({}), false);
  assert.equal(set({}, true), true);
  assert.equal(get({}), true);
  assert.deepEqual(calls.launchAtLogin, [true]);

  assert.throws(() => set({}, 'yes'), /boolean/);
  assert.throws(() => set({}, 1), /boolean/);
  assert.deepEqual(calls.launchAtLogin, [true], '非法载荷不得写入登录项');
});
