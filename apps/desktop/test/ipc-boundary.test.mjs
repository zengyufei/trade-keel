import assert from 'node:assert/strict';
import test from 'node:test';

import {
  IpcBoundaryError,
  createSenderPolicy,
  isAllowedSender,
  toIpcSnapshot,
  validateArgs,
} from '../dist/main/ipc-boundary.js';
import { IPC_CHANNELS, IPC_ERROR_CODES, IPC_ERROR_MESSAGES, IPC_MANIFEST } from '../dist/main/ipc-manifest.js';
import { createChildFrame, createEvent, createFrame } from './ipc-helpers.mjs';

const RENDERER_ENTRY_PATH = '/Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/index.html';
const RENDERER_ENTRY_URL = `file://${RENDERER_ENTRY_PATH}`;
const DEV_ORIGIN = 'http://localhost:5173';

function policyWith(overrides = {}) {
  const mainFrame = overrides.mainFrame ?? createFrame(RENDERER_ENTRY_URL);
  return {
    mainFrame,
    rendererEntryPath: RENDERER_ENTRY_PATH,
    devOrigin: null,
    ...overrides,
  };
}

test('sender 校验：主窗口顶层 frame + 本应用 renderer 入口被接受', () => {
  const mainFrame = createFrame(RENDERER_ENTRY_URL);
  const policy = policyWith({ mainFrame });
  assert.equal(isAllowedSender(createEvent(mainFrame), policy), true);
});

test('sender 校验：子 frame / 其他 webContents / null / 缺失 frame 一律拒绝', () => {
  const mainFrame = createFrame(RENDERER_ENTRY_URL);
  const policy = policyWith({ mainFrame });

  assert.equal(isAllowedSender(createEvent(createChildFrame(RENDERER_ENTRY_URL, mainFrame)), policy), false);
  assert.equal(isAllowedSender(createEvent(createFrame(RENDERER_ENTRY_URL)), policy), false);
  assert.equal(isAllowedSender(createEvent(null), policy), false);
  assert.equal(isAllowedSender(createEvent(undefined), policy), false);
  assert.equal(isAllowedSender({}, policy), false);
  assert.equal(isAllowedSender(null, policy), false);
  assert.equal(isAllowedSender(undefined, policy), false);
});

test('sender 校验：主窗口尚未建立时（mainFrame 为 null）一律拒绝', () => {
  const policy = policyWith({ mainFrame: null });
  assert.equal(isAllowedSender(createEvent(createFrame(RENDERER_ENTRY_URL)), policy), false);
});

test('sender 校验：file:// 形态必须解析后等于 renderer 入口', () => {
  const mainFrame = createFrame(RENDERER_ENTRY_URL);
  const policy = policyWith({ mainFrame });
  assert.equal(isAllowedSender(createEvent(mainFrame), policy), true);

  const foreign = createFrame('file:///tmp/evil/index.html');
  assert.equal(isAllowedSender(createEvent(foreign), policy), false);

  const sibling = createFrame('file:///Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/other.html');
  assert.equal(isAllowedSender(createEvent(sibling), policy), false);

  const encoded = createFrame('file:///Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/index.html?x=1');
  assert.equal(isAllowedSender(createEvent(encoded), policy), false);
});

test('sender 校验：dev server 形态必须是 localhost 且 origin 等于实际加载地址', () => {
  const mainFrame = createFrame(`${DEV_ORIGIN}/index.html`);
  const policy = policyWith({ mainFrame, devOrigin: DEV_ORIGIN });
  assert.equal(isAllowedSender(createEvent(mainFrame), policy), true);
  assert.equal(isAllowedSender(createEvent(createFrame(`${DEV_ORIGIN}/nested/page`)), policy), false);

  const otherPort = createFrame('http://localhost:5174/index.html');
  assert.equal(isAllowedSender(createEvent(otherPort), policy), false);

  const evil = createFrame('http://evil.test/index.html');
  assert.equal(isAllowedSender(createEvent(evil), policy), false);

  const loopback = createFrame('http://127.0.0.1:5173/index.html');
  assert.equal(isAllowedSender(createEvent(loopback), policy), false);
});

test('sender 校验：未配置 dev origin 时 http(s) 形态一律拒绝', () => {
  const mainFrame = createFrame(`${DEV_ORIGIN}/index.html`);
  const policy = policyWith({ mainFrame, devOrigin: null });
  assert.equal(isAllowedSender(createEvent(mainFrame), policy), false);
});

test('sender 校验：非法 URL 与非 http/file 协议一律拒绝', () => {
  const mainFrame = createFrame('not-a-url');
  const policy = policyWith({ mainFrame });
  assert.equal(isAllowedSender(createEvent(mainFrame), policy), false);

  const dataFrame = createFrame('data:text/html,<h1>x</h1>');
  assert.equal(isAllowedSender(createEvent(dataFrame), policy), false);
});

test('参数校验：无参通道收到任何参数即失败', () => {
  assert.equal(validateArgs('none', []).ok, true);
  assert.equal(validateArgs('none', [undefined]).ok, false);
  assert.equal(validateArgs('none', [1]).ok, false);
  assert.equal(validateArgs('none', [null]).ok, false);
  assert.equal(validateArgs('none', [{}]).ok, false);
});

test('live:health：清单声明 args=none，渲染进程传 mode/account_id 一律被拒', () => {
  const spec = IPC_MANIFEST.find(entry => entry.channel === IPC_CHANNELS.liveHealth);
  assert.ok(spec, '清单必须包含 live:health');
  assert.equal(spec.args, 'none');
  assert.equal(spec.returns, 'LiveHealthView');
  assert.equal(spec.transport, 'invoke');
  assert.equal(spec.direction, 'renderer-to-main');

  const payloads = [
    [{ mode: 'live', account_id: 'acct_live_local' }],
    [{ account_id: 'acct_live_local' }],
    [{ mode: 'demo' }],
    ['live'],
    [null],
  ];
  for (const args of payloads) {
    const result = validateArgs('none', args);
    assert.equal(result.ok, false, `live:health 必须拒绝任何参数：${JSON.stringify(args)}`);
  }
  assert.equal(validateArgs('none', []).ok, true);
});

test('参数校验：exact_boolean 只接受恰好一个 boolean', () => {
  assert.equal(validateArgs('exact_boolean', [true]).ok, true);
  assert.equal(validateArgs('exact_boolean', [false]).ok, true);
  assert.equal(validateArgs('exact_boolean', []).ok, false);
  assert.equal(validateArgs('exact_boolean', [true, false]).ok, false);
  assert.equal(validateArgs('exact_boolean', ['true']).ok, false);
  assert.equal(validateArgs('exact_boolean', [1]).ok, false);
  assert.equal(validateArgs('exact_boolean', [null]).ok, false);
  assert.equal(validateArgs('exact_boolean', [undefined]).ok, false);
});

test('边界错误：只有三个稳定码、固定短句，堆栈是固定串', () => {
  const error = new IpcBoundaryError(IPC_ERROR_CODES.forbidden);
  assert.equal(error.code, 'ipc_forbidden');
  assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_forbidden);
  assert.equal(error.stack, `IpcBoundaryError: ${IPC_ERROR_MESSAGES.ipc_forbidden}`);
  assert.ok(!error.stack.includes('at '), '主进程堆栈不得跨 IPC 边界');
});

test('快照白名单：只保留契约 §6 字段', () => {
  const raw = {
    host_state: 'ready',
    startup_error: { code: 'missing_dependency', message: '缺少依赖', service_ids: ['a'] },
    services: [
      {
        id: 'a',
        title: '服务 A',
        required: true,
        depends_on: [],
        service_state: 'ready',
        reason: null,
        reason_code: null,
        started_at: '2026-12-07T00:00:00.000Z',
        stopped_at: null,
        // 越界字段：必须被白名单丢掉
        cwd: '/Users/someone/app',
        command: 'node main.js',
        env: { API_KEY: 'secret' },
        dsn: 'postgres://user:pass@host/db',
      },
    ],
    sequence: 7,
    updated_at: '2026-12-07T00:00:01.000Z',
    // 越界字段
    hostVersion: '0.1.0',
    platform: 'darwin',
  };

  const snapshot = toIpcSnapshot(raw);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    'host_state',
    'sequence',
    'services',
    'startup_error',
    'updated_at',
  ]);
  assert.deepEqual(Object.keys(snapshot.services[0]).sort(), [
    'depends_on',
    'id',
    'reason',
    'reason_code',
    'required',
    'service_state',
    'started_at',
    'stopped_at',
    'title',
  ]);
  assert.deepEqual(Object.keys(snapshot.startup_error).sort(), ['code', 'message', 'service_ids']);

  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes('/Users/'));
  assert.ok(!serialized.includes('secret'));
  assert.ok(!serialized.includes('postgres://'));
});

test('快照白名单：startup_error 为 null 时保持 null', () => {
  const snapshot = toIpcSnapshot({
    host_state: 'stopped',
    startup_error: null,
    services: [],
    sequence: 0,
    updated_at: '2026-12-07T00:00:00.000Z',
  });
  assert.equal(snapshot.startup_error, null);
  assert.deepEqual(snapshot.services, []);
});

test('createSenderPolicy 归一化缺省值', () => {
  const policy = createSenderPolicy({
    mainFrame: null,
    rendererEntryPath: RENDERER_ENTRY_PATH,
  });
  assert.equal(policy.devOrigin, null);
  assert.equal(policy.rendererEntryPath, RENDERER_ENTRY_PATH);
});
