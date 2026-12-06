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

test('关闭窗口：非退出态只隐藏，explicit_quit 发起后才允许真正关闭', () => {
  assert.equal(resolveWindowCloseAction({ quitting: false }), 'hide');
  assert.equal(resolveWindowCloseAction({ quitting: true }), 'allow-quit');
});
