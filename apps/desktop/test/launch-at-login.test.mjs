import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LAUNCH_AT_LOGIN_DEFAULT,
  decideInitialWindowVisibility,
  isLaunchAtLoginEnabled,
  setLaunchAtLogin,
  wasLaunchedAtLogin,
} from '../dist/main/launch-at-login.js';
import { HOST_STATES } from '../dist/host/types.js';

function createFakeApp(initial = {}) {
  const state = { openAtLogin: false, ...initial };
  const writes = [];
  return {
    state,
    writes,
    getLoginItemSettings: () => ({ ...state }),
    setLoginItemSettings(settings) {
      writes.push(settings);
      state.openAtLogin = settings.openAtLogin;
    },
  };
}

test('默认关闭：只读不写系统登录项', () => {
  assert.equal(LAUNCH_AT_LOGIN_DEFAULT, false);
  const app = createFakeApp();
  assert.equal(isLaunchAtLoginEnabled(app), false);
  assert.deepEqual(app.writes, [], '未发生用户操作时不得写登录项');
});

test('用户显式开启/关闭：写入登录项且不隐藏应用（静默到 Dock）', () => {
  const app = createFakeApp();
  setLaunchAtLogin(app, true);
  assert.deepEqual(app.writes, [{ openAtLogin: true, openAsHidden: false }]);
  assert.equal(isLaunchAtLoginEnabled(app), true);

  setLaunchAtLogin(app, false);
  assert.deepEqual(app.writes.at(-1), { openAtLogin: false, openAsHidden: false });
  assert.equal(isLaunchAtLoginEnabled(app), false);
});

test('wasLaunchedAtLogin：登录项拉起或系统隐藏拉起都算登录启动', () => {
  assert.equal(wasLaunchedAtLogin(createFakeApp({ wasOpenedAtLogin: true })), true);
  assert.equal(wasLaunchedAtLogin(createFakeApp({ wasOpenedAsHidden: true })), true);
  assert.equal(wasLaunchedAtLogin(createFakeApp()), false);
  assert.equal(wasLaunchedAtLogin(createFakeApp({ wasOpenedAtLogin: false })), false);
});

test('初始可见性：非登录启动一律显示主窗口', () => {
  for (const hostState of HOST_STATES) {
    assert.equal(decideInitialWindowVisibility({ launchedAtLogin: false, hostState }), 'show');
  }
});

test('初始可见性：登录启动静默到 Dock，唯一例外是 host_state=not_ready', () => {
  for (const hostState of HOST_STATES) {
    const visibility = decideInitialWindowVisibility({ launchedAtLogin: true, hostState });
    assert.equal(visibility, hostState === 'not_ready' ? 'show' : 'hide', `host_state=${hostState}`);
  }
});
