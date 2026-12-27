/**
 * 电源生命周期端口测试（#68 / REQ-T7-05，契约 v1.2 §3 A1 / §8 A-15、A-16）。
 *
 * 覆盖：成员白名单、类型级只读断言、成对注册与成对退订、注册失败不留半对监听、
 * 假端口事件驱动与秒级 ISO 时刻。全部离线：不联网、不读凭证、不落库。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  POWER_LIFECYCLE_PORT_IS_READ_ONLY,
  createElectronPowerLifecyclePort,
  createFakePowerLifecyclePort,
} from '../dist/main/power-lifecycle-bridge.js';
import { stripComments } from '../scripts/scan-trade-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const NOW = '2026-12-27T00:00:00Z';
const FAKE_NOW = '2026-12-27T00:00:00.750Z';

/** 记录式 powerMonitor 替身：只提供 on / off / 触发。 */
function createFakePowerMonitor({ failOn } = {}) {
  const listeners = { suspend: new Set(), resume: new Set() };
  return {
    on(event, listener) {
      if (failOn === event) throw new Error('probe registration failure');
      listeners[event].add(listener);
    },
    off(event, listener) {
      listeners[event].delete(listener);
    },
    emit(event) {
      for (const listener of [...listeners[event]]) listener();
    },
    counts() {
      return { suspend: listeners.suspend.size, resume: listeners.resume.size };
    },
  };
}

test('真实端口：成员白名单只有 name / writable / subscribe，writable=false，类型级只读断言为 true', () => {
  const port = createElectronPowerLifecyclePort({
    powerMonitor: createFakePowerMonitor(),
    now: () => NOW,
  });
  assert.deepEqual(Object.keys(port).sort(), ['name', 'subscribe', 'writable']);
  assert.equal(port.name, 'electron_power_monitor');
  assert.equal(port.writable, false);
  assert.equal(POWER_LIFECYCLE_PORT_IS_READ_ONLY, true);

  const source = stripComments(
    fs.readFileSync(path.join(projectRoot, 'src/main/power-lifecycle-bridge.ts'), 'utf8'),
  );
  // 只取 PowerLifecyclePort 接口块内的成员。
  const block = /interface\s+PowerLifecyclePort\s*\{([\s\S]*?)\n\}/.exec(source);
  assert.ok(block !== null, 'PowerLifecyclePort 接口必须存在');
  const portMembers = [...block[1].matchAll(/^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[?:(]/gm)]
    .map(matched => matched[1]);
  assert.deepEqual(portMembers.sort(), ['name', 'subscribe', 'writable']);
  assert.equal(
    /export\s+const\s+POWER_LIFECYCLE_PORT_IS_READ_ONLY[^=]*=\s*true\b/.test(source),
    true,
    '只读断言必须是 true',
  );
});

test('真实端口：subscribe 成对注册 suspend / resume，一次退订移除两者（A-15）', () => {
  const monitor = createFakePowerMonitor();
  const port = createElectronPowerLifecyclePort({ powerMonitor: monitor, now: () => NOW });
  const events = [];
  const unsubscribe = port.subscribe(event => events.push(event));

  assert.deepEqual(monitor.counts(), { suspend: 1, resume: 1 });
  monitor.emit('suspend');
  monitor.emit('resume');
  assert.deepEqual(events, [
    { kind: 'suspend', occurred_at: NOW },
    { kind: 'resume', occurred_at: NOW },
  ]);

  unsubscribe();
  assert.deepEqual(monitor.counts(), { suspend: 0, resume: 0 }, '一次退订两端事件都停');
  monitor.emit('suspend');
  monitor.emit('resume');
  assert.equal(events.length, 2, '退订后不再投递事件');

  unsubscribe();
  assert.deepEqual(monitor.counts(), { suspend: 0, resume: 0 }, '重复退订无损失');
});

test('真实端口：多个订阅者互不影响，退订只移除自己那对监听', () => {
  const monitor = createFakePowerMonitor();
  const port = createElectronPowerLifecyclePort({ powerMonitor: monitor, now: () => NOW });
  const first = [];
  const second = [];
  const unsubscribeFirst = port.subscribe(event => first.push(event));
  port.subscribe(event => second.push(event));
  assert.deepEqual(monitor.counts(), { suspend: 2, resume: 2 });

  unsubscribeFirst();
  assert.deepEqual(monitor.counts(), { suspend: 1, resume: 1 });
  monitor.emit('suspend');
  assert.equal(first.length, 0);
  assert.equal(second.length, 1);
});

test('真实端口：注册失败不留半对监听', () => {
  const monitor = createFakePowerMonitor({ failOn: 'resume' });
  const port = createElectronPowerLifecyclePort({ powerMonitor: monitor, now: () => NOW });
  assert.throws(() => port.subscribe(() => undefined));
  assert.deepEqual(monitor.counts(), { suspend: 0, resume: 0 }, '失败后必须回滚已注册的 suspend');
});

test('假端口：emit 驱动事件、occurred_at 为秒级 ISO、listenerCount 只读（A-15）', () => {
  const port = createFakePowerLifecyclePort({ now: () => FAKE_NOW });
  assert.deepEqual(Object.keys(port).sort(), ['emit', 'listenerCount', 'name', 'subscribe', 'writable']);
  assert.equal(port.name, 'fake_power_lifecycle');
  assert.equal(port.writable, false);
  assert.equal(port.listenerCount, 0);

  const events = [];
  const unsubscribe = port.subscribe(event => events.push(event));
  assert.equal(port.listenerCount, 1);

  port.emit('suspend');
  port.emit('resume');
  assert.deepEqual(events, [
    { kind: 'suspend', occurred_at: NOW },
    { kind: 'resume', occurred_at: NOW },
  ]);

  unsubscribe();
  assert.equal(port.listenerCount, 0);
  port.emit('suspend');
  assert.equal(events.length, 2, '退订一次两个事件都停');
  unsubscribe();
  assert.equal(port.listenerCount, 0, '重复退订无损失');
});
