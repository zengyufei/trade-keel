import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { DesktopHost } from '../dist/host/desktop-host.js';
import { createHostApi } from '../dist/preload/host-api.js';
import { registerHostIpc } from '../dist/main/host-ipc.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { createEventLog, createTrackingServices } from './helpers.mjs';
import { createEvent, createFakeBridge, createFakeIpcMain, createFrame } from './ipc-helpers.mjs';
import { createFakeDom, readProjectFile } from './fake-dom.mjs';

/** 合成标记：只用于验证脱敏链路，绝不是真实凭证。 */
const MARKER_NAME = 'TK_TEST_SECRET_MARKER';
const MARKER_VALUE = 'SYNTH_RENDERER_MARKER_VALUE_DO_NOT_LEAK_9f3a2c';
process.env[MARKER_NAME] = MARKER_VALUE;

const RENDERER_ENTRY_PATH = '/Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/index.html';
const RENDERER_ENTRY_URL = `file://${RENDERER_ENTRY_PATH}`;

/** 在 Node 里跑真实渲染进程产物，返回渲染后的 DOM。 */
async function renderInFakeDom(snapshot) {
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document, registry } = createFakeDom(html);

  const bridge = createFakeBridge({
    [IPC_CHANNELS.snapshot]: snapshot,
    [IPC_CHANNELS.launchAtLoginGet]: false,
  });
  const api = createHostApi(bridge);

  const context = vm.createContext({
    window: { tradeKeelHost: api },
    document,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    URL,
  });
  vm.runInContext(bundle, context, { filename: 'renderer.js' });

  // 等 bootstrap() 里的 promise 落定（getSnapshot / getLaunchAtLogin）。
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  return { document, registry };
}

test('渲染进程产物能真实渲染快照（DOM 断言不是空断言）', async () => {
  const snapshot = {
    host_state: 'ready',
    startup_error: null,
    services: [
      {
        id: 'state_store',
        title: '本地状态存储',
        required: true,
        depends_on: ['host_context'],
        service_state: 'ready',
        reason: null,
        reason_code: null,
        started_at: '2026-12-07T00:00:00.000Z',
        stopped_at: null,
      },
    ],
    sequence: 3,
    updated_at: '2026-12-07T00:00:01.000Z',
  };

  const { document } = await renderInFakeDom(snapshot);
  assert.ok(document.textOf('host-state-badge').includes('ready'));
  assert.ok(document.textOf('service-list').includes('本地状态存储'));
  assert.ok(document.textOf('service-list').includes('host_context'));
  assert.ok(document.textOf('snapshot-meta').includes('#3'));
});

test('DOM 文本不含合成标记；失败原因显示为已脱敏文本', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'host_context' },
        { id: 'state_store', dependsOn: ['host_context'], failStart: `连接失败：${MARKER_VALUE}` },
      ],
      log,
    ),
  });
  const ipcMain = createFakeIpcMain();
  const mainFrame = createFrame(RENDERER_ENTRY_URL);
  registerHostIpc({
    ipcMain,
    senderPolicy: { mainFrame, rendererEntryPath: RENDERER_ENTRY_PATH, devOrigin: null },
    getSnapshot: () => host.snapshot(),
    requestExplicitQuit: () => undefined,
    hideWindow: () => undefined,
    getLaunchAtLogin: () => false,
    setLaunchAtLogin: () => false,
  });

  // 先注册边界（登记环境里的敏感值）再启动宿主，失败原因才走完整的脱敏链路。
  await host.start();
  const snapshot = await ipcMain.invoke(IPC_CHANNELS.snapshot, createEvent(mainFrame));

  const { document } = await renderInFakeDom(snapshot);
  const domText = document.allText();
  assert.ok(!domText.includes(MARKER_VALUE), 'DOM 文本不得含合成标记');
  assert.ok(domText.includes('[REDACTED]'), '失败原因必须显示为已脱敏文本');
  assert.ok(domText.includes('start_failed'), '失败原因码必须可见');
});

test('渲染进程产物里没有 Node 能力入口（fs / process.env / require）', () => {
  const bundle = readProjectFile('dist/renderer/renderer.js');
  assert.ok(!/\bnode:fs\b/.test(bundle));
  assert.ok(!/\bchild_process\b/.test(bundle));
  assert.ok(!/\bprocess\s*\.\s*env\b/.test(bundle));
  assert.ok(!/\brequire\s*\(/.test(bundle));
  assert.ok(!/\bipcRenderer\b/.test(bundle));
});
