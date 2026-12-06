import assert from 'node:assert/strict';
import test from 'node:test';

import { installSingleInstance } from '../dist/main/single-instance.js';

function createFakeApp(lockAcquired) {
  const listeners = [];
  const exits = [];
  return {
    listeners,
    exits,
    requestSingleInstanceLock: () => lockAcquired,
    on(event, listener) {
      listeners.push({ event, listener });
    },
    exit(code) {
      exits.push(code);
    },
  };
}

test('已有实例：新实例立刻退出，不注册 second-instance，不创建第二个 desktop_host', () => {
  const app = createFakeApp(false);
  let focused = 0;
  const events = [];

  const isPrimary = installSingleInstance({
    app,
    focusExistingWindow: () => {
      focused += 1;
    },
    onSecondaryDetected: () => events.push('secondary-detected'),
  });

  assert.equal(isPrimary, false);
  assert.deepEqual(app.exits, [0]);
  assert.deepEqual(app.listeners, []);
  assert.equal(focused, 0);
  assert.deepEqual(events, ['secondary-detected'], '退出前必须给出「已有实例」的说明');
});

test('首个实例：持有锁并注册 second-instance，收到重复启动时聚焦已有窗口', () => {
  const app = createFakeApp(true);
  let focused = 0;

  const isPrimary = installSingleInstance({
    app,
    focusExistingWindow: () => {
      focused += 1;
    },
  });

  assert.equal(isPrimary, true);
  assert.deepEqual(app.exits, []);
  assert.equal(app.listeners.length, 1);
  assert.equal(app.listeners[0]?.event, 'second-instance');

  app.listeners[0]?.listener({}, ['/Applications/TradeKeel.app'], '/');
  assert.equal(focused, 1);
});
