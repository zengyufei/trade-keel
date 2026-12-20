import assert from 'node:assert/strict';
import test from 'node:test';

import { createExplicitQuit, resolveWindowCloseAction } from '../dist/main/explicit-quit.js';

function createHarness(stopImpl) {
  const events = [];
  return {
    events,
    options: {
      host: {
        async stop(reason) {
          events.push(`host.stop:${reason}`);
          return stopImpl ? stopImpl() : undefined;
        },
      },
      closeAllWindows: () => events.push('closeAllWindows'),
      quitApp: () => events.push('quitApp'),
      log: message => events.push(`log:${message}`),
    },
  };
}

test('explicit_quit：先停止宿主（explicit_quit），再销毁窗口，最后退出应用', async () => {
  const harness = createHarness();
  const quit = createExplicitQuit(harness.options);

  assert.equal(quit.isQuitRequested(), false);
  await quit.requestExplicitQuit();

  assert.equal(quit.isQuitRequested(), true);
  assert.deepEqual(harness.events.filter(event => !event.startsWith('log:')), [
    'host.stop:explicit_quit',
    'closeAllWindows',
    'quitApp',
  ]);
});

test('explicit_quit 幂等：重复触发只停止一次、只退出一次', async () => {
  const harness = createHarness();
  const quit = createExplicitQuit(harness.options);

  await Promise.all([quit.requestExplicitQuit(), quit.requestExplicitQuit()]);
  await quit.requestExplicitQuit();

  assert.deepEqual(harness.events.filter(event => !event.startsWith('log:')), [
    'host.stop:explicit_quit',
    'closeAllWindows',
    'quitApp',
  ]);
});

test('宿主停止抛错时仍销毁窗口并退出，避免退出路径卡死', async () => {
  const harness = createHarness(() => {
    throw new Error('停止异常');
  });
  const quit = createExplicitQuit(harness.options);

  await quit.requestExplicitQuit();

  assert.ok(harness.events.includes('host.stop:explicit_quit'));
  assert.ok(harness.events.includes('closeAllWindows'));
  assert.ok(harness.events.includes('quitApp'));
});

test('未决退出默认留宿；确认 force 后先审计再停止宿主，且可重复请求', async () => {
  const harness = createHarness();
  const events = harness.events;
  let reconcileCount = 0;
  const quit = createExplicitQuit({
    ...harness.options,
    reconcile: async () => { reconcileCount += 1; return 'pending'; },
    confirmExit: async () => 'force',
    auditForceExit: async () => { events.push('audit'); },
  });

  await quit.requestExplicitQuit();
  assert.deepEqual(events.filter(event => !event.startsWith('log:')), [
    'audit', 'host.stop:explicit_quit', 'closeAllWindows', 'quitApp',
  ]);
  assert.equal(quit.isQuitRequested(), true);
  await quit.requestExplicitQuit();
  assert.equal(reconcileCount, 1);
});

test('确认 stay、审计失败或检查异常均留宿且下一次重新取证', async () => {
  let check = 0;
  const harness = createHarness();
  const quit = createExplicitQuit({
    ...harness.options,
    reconcile: async () => { check += 1; return check === 1 ? 'pending' : 'clear'; },
    confirmExit: async () => 'stay',
  });
  await quit.requestExplicitQuit();
  assert.equal(quit.isQuitRequested(), false);
  assert.deepEqual(harness.events.filter(event => !event.startsWith('log:')), []);
  await quit.requestExplicitQuit();
  assert.equal(check, 2);
  assert.equal(quit.isQuitRequested(), true);
});

test('无同作用域审计能力时不得 force 退出；审计抛错脱敏留宿', async () => {
  for (const auditForceExit of [undefined, async () => { throw new Error('secret sentinel'); }]) {
    const harness = createHarness();
    const quit = createExplicitQuit({
      ...harness.options,
      reconcile: async () => 'unknown',
      confirmExit: async () => 'force',
      auditForceExit,
    });
    await quit.requestExplicitQuit();
    assert.equal(quit.isQuitRequested(), false);
    assert.deepEqual(harness.events.filter(event => !event.startsWith('log:')), []);
    assert.ok(harness.events.every(event => !event.includes('secret sentinel')));
  }
});

test('退出在途时合并并发回调', async () => {
  let resolveCheck;
  let checks = 0;
  const harness = createHarness();
  const quit = createExplicitQuit({
    ...harness.options,
    reconcile: () => { checks += 1; return new Promise(resolve => { resolveCheck = resolve; }); },
  });
  const first = quit.requestExplicitQuit();
  const second = quit.requestExplicitQuit();
  assert.equal(checks, 1);
  assert.equal(quit.isQuitRequested(), false);
  resolveCheck('clear');
  await Promise.all([first, second]);
  assert.equal(harness.events.filter(event => event === 'quitApp').length, 1);
});

test('关闭窗口：非退出态只隐藏，explicit_quit 发起后才允许真正关闭', () => {
  assert.equal(resolveWindowCloseAction({ quitting: false }), 'hide');
  assert.equal(resolveWindowCloseAction({ quitting: true }), 'allow-quit');
});
