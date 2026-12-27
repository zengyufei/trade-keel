import assert from 'node:assert/strict';
import test from 'node:test';

import { DesktopHost } from '../dist/host/desktop-host.js';
import { registerHostIpc } from '../dist/main/host-ipc.js';
import { IPC_CHANNELS, IPC_ERROR_MESSAGES } from '../dist/main/ipc-manifest.js';
import { RENDERER_CALLABLE_CHANNELS } from '../dist/main/ipc-manifest.js';
import { findSignalEvidenceSample } from '../dist/trade/signal-evidence-catalog.js';
import { makeScope } from '../dist/trade/index.js';
import { createEventLog, createTrackingServices } from './helpers.mjs';
import { createChildFrame, createEvent, createFakeIpcMain, createFrame, createIpcLog } from './ipc-helpers.mjs';

const RENDERER_ENTRY_PATH = '/Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/index.html';
const RENDERER_ENTRY_URL = `file://${RENDERER_ENTRY_PATH}`;

/** 合成标记：只用于验证脱敏链路，绝不是真实凭证。 */
const MARKER_NAME = 'TK_TEST_SECRET_MARKER';
const MARKER_VALUE = 'SYNTH_ENV_MARKER_VALUE_DO_NOT_LEAK_9f3a2c';
process.env[MARKER_NAME] = MARKER_VALUE;

function setup(options = {}) {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(options.services ?? [{ id: 'a' }], log),
  });
  const ipcMain = createFakeIpcMain();
  const calls = { explicitQuit: 0, hideWindow: 0, launchAtLogin: [] };
  const ipcLog = createIpcLog();
  let enabled = false;
  const mainFrame = createFrame(RENDERER_ENTRY_URL);

  registerHostIpc({
    ipcMain,
    senderPolicy: {
      mainFrame,
      rendererEntryPath: RENDERER_ENTRY_PATH,
      devOrigin: null,
    },
    getSnapshot: options.getSnapshot ?? (() => host.snapshot()),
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
    signalEvidenceSession: options.signalEvidenceSession,
    liveHealth: options.liveHealth,
    log: (level, message, fields) => {
      ipcLog.log(level, message, fields);
    },
  });

  return { host, ipcMain, calls, ipcLog, mainFrame };
}

test('只注册清单里的 renderer 可调用通道；host:state 不注册到 ipcMain', () => {
  const { ipcMain } = setup();
  const registered = [...ipcMain.handlers.keys(), ...ipcMain.listeners.keys()].sort();
  assert.deepEqual(registered, [...RENDERER_CALLABLE_CHANNELS].sort());
  assert.equal(registered.length, RENDERER_CALLABLE_CHANNELS.length);
  assert.ok(!registered.includes(IPC_CHANNELS.state), 'host:state 只做主进程 → 渲染进程推送');
  assert.ok(!ipcMain.handlers.has(IPC_CHANNELS.state));
  assert.ok(!ipcMain.listeners.has(IPC_CHANNELS.state));
});

test('未知通道没有 handler，也不会误接到已有 handler', async () => {
  const { ipcMain, host } = setup();
  let snapshotCalls = 0;
  ipcMain.handlers.set(IPC_CHANNELS.snapshot, () => {
    snapshotCalls += 1;
    return host.snapshot();
  });

  for (const unknown of ['host:unknown', 'host:snapshot-typo', 'host:snapshot ', 'HOST:SNAPSHOT', 'fs.readFile']) {
    assert.equal(ipcMain.handlers.has(unknown), false, `${unknown} 不得有 handler`);
    assert.equal(ipcMain.listeners.has(unknown), false, `${unknown} 不得有 listener`);
    await assert.rejects(
      () => ipcMain.invoke(unknown, createEvent(createFrame(RENDERER_ENTRY_URL))),
      /no handler registered/,
    );
  }
  assert.equal(snapshotCalls, 0, '未知通道不得触发任何已有 handler');
});

test('允许的调用：快照 / 登录启动 / 显式退出 / 隐藏窗口', async () => {
  const { ipcMain, calls, mainFrame, host } = setup();
  await host.start();
  const event = createEvent(mainFrame);

  const snapshot = await ipcMain.invoke(IPC_CHANNELS.snapshot, event);
  assert.equal(snapshot.host_state, 'ready');
  assert.equal(snapshot.services[0].service_state, 'ready');

  assert.equal(await ipcMain.invoke(IPC_CHANNELS.launchAtLoginGet, event), false);
  assert.equal(await ipcMain.invoke(IPC_CHANNELS.launchAtLoginSet, event, true), true);
  assert.equal(await ipcMain.invoke(IPC_CHANNELS.launchAtLoginGet, event), true);
  assert.deepEqual(calls.launchAtLogin, [true]);

  ipcMain.emit(IPC_CHANNELS.explicitQuit, event);
  ipcMain.emit(IPC_CHANNELS.hideWindow, event);
  assert.equal(calls.explicitQuit, 1);
  assert.equal(calls.hideWindow, 1);
});

test('错误 sender：子 frame / 其他 webContents / null 一律 ipc_forbidden 且不执行动作', async () => {
  const { ipcMain, calls, mainFrame } = setup();
  const event = createEvent(mainFrame);

  const forbidden = [
    createEvent(createChildFrame(RENDERER_ENTRY_URL, mainFrame)),
    createEvent(createFrame(RENDERER_ENTRY_URL)),
    createEvent(null),
    createEvent(undefined),
    createEvent(createFrame('file:///tmp/evil/index.html')),
    createEvent(createFrame('http://localhost:5173/index.html')),
  ];

  for (const badEvent of forbidden) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.snapshot, badEvent),
      error => {
        assert.equal(error.code, 'ipc_forbidden');
        assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_forbidden);
        assert.ok(!error.message.includes('/'), '错误不得回显路径或 URL');
        return true;
      },
    );
  }

  ipcMain.emit(IPC_CHANNELS.explicitQuit, createEvent(createFrame(RENDERER_ENTRY_URL)));
  ipcMain.emit(IPC_CHANNELS.hideWindow, createEvent(null));
  assert.equal(calls.explicitQuit, 0, '被拒的调用不得触发动作');
  assert.equal(calls.hideWindow, 0, '被拒的调用不得触发动作');
});

test('参数校验：无参通道收到任何参数即 ipc_bad_args', async () => {
  const { ipcMain, calls, mainFrame } = setup();
  const event = createEvent(mainFrame);

  for (const channel of [
    IPC_CHANNELS.snapshot,
    IPC_CHANNELS.launchAtLoginGet,
    IPC_CHANNELS.liveHealth,
  ]) {
    await assert.rejects(
      () => ipcMain.invoke(channel, event, 'extra'),
      error => {
        assert.equal(error.code, 'ipc_bad_args');
        assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_bad_args);
        assert.ok(!error.message.includes('extra'), '错误不得回显被拒参数');
        return true;
      },
    );
  }

  for (const channel of [IPC_CHANNELS.explicitQuit, IPC_CHANNELS.hideWindow]) {
    ipcMain.emit(channel, event, 'extra');
  }
  assert.equal(calls.explicitQuit, 0);
  assert.equal(calls.hideWindow, 0);
});

test('拒绝只记一条日志：不重复、不回显来源信息', async () => {
  const { ipcMain, ipcLog } = setup();
  await assert.rejects(() =>
    ipcMain.invoke(IPC_CHANNELS.snapshot, createEvent(createFrame(RENDERER_ENTRY_URL))),
  );

  const rejections = ipcLog.lines.filter(line => line.message === 'IPC 调用被拒绝');
  assert.equal(rejections.length, 1, '一次拒绝只记一条日志');
  assert.equal(rejections[0].code, 'ipc_forbidden');
  assert.equal(rejections[0].channel, IPC_CHANNELS.snapshot);
  assert.ok(!ipcLog.text.includes('file://'), '日志不得回显来源 URL');
  assert.ok(!ipcLog.text.includes('/Users/'), '日志不得回显主机路径');
});

test('参数校验：launch-at-login:set 只接受恰好一个 boolean', async () => {
  const { ipcMain, calls, mainFrame } = setup();
  const event = createEvent(mainFrame);

  assert.equal(await ipcMain.invoke(IPC_CHANNELS.launchAtLoginSet, event, true), true);
  assert.equal(await ipcMain.invoke(IPC_CHANNELS.launchAtLoginSet, event, false), false);
  assert.deepEqual(calls.launchAtLogin, [true, false]);

  const rejected = [
    [],
    ['yes'],
    [1],
    [null],
    [undefined],
    [true, false],
    [{ enabled: true }],
  ];
  for (const args of rejected) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.launchAtLoginSet, event, ...args),
      error => {
        assert.equal(error.code, 'ipc_bad_args');
        assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_bad_args);
        return true;
      },
    );
  }
  assert.deepEqual(calls.launchAtLogin, [true, false], '非法载荷不得写入登录项');
});

test('宿主内部异常只回稳定码，堆栈与内部细节不跨 IPC 边界', async () => {
  const { ipcMain, ipcLog, mainFrame } = setup({
    getSnapshot: () => {
      throw new Error(`内部故障：${MARKER_VALUE} at /Users/someone/app/main.js`);
    },
  });
  const event = createEvent(mainFrame);

  await assert.rejects(
    () => ipcMain.invoke(IPC_CHANNELS.snapshot, event),
    error => {
      assert.equal(error.code, 'ipc_internal');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
      assert.ok(!error.stack.includes('at '), '主进程堆栈不得跨 IPC 边界');
      assert.ok(!error.message.includes('/Users/'));
      assert.ok(!error.message.includes(MARKER_VALUE));
      return true;
    },
  );
  assert.ok(ipcLog.text.includes('ipc_internal'), '主进程日志必须记录稳定码');
  assert.ok(!ipcLog.text.includes(MARKER_VALUE), '主进程日志不得含合成标记');
});

test('合成标记不得出现在快照、IPC 错误与日志里', async () => {
  const log = createEventLog();
  const ipcLog = createIpcLog();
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
    log: (level, message, fields) => {
      ipcLog.log(level, message, fields);
    },
  });

  // 必须先注册边界（登记环境里的敏感值）再启动宿主，失败原因才走完整的脱敏链路。
  await host.start();
  const snapshot = await ipcMain.invoke(IPC_CHANNELS.snapshot, createEvent(mainFrame));
  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes(MARKER_VALUE), '快照不得含合成标记');
  assert.ok(serialized.includes('[REDACTED]'), '快照里的敏感值必须被替换');
  assert.ok(!ipcLog.text.includes(MARKER_VALUE), '日志不得含合成标记');

  await assert.rejects(
    () => ipcMain.invoke(IPC_CHANNELS.snapshot, createEvent(mainFrame), 'extra'),
    error => {
      assert.ok(!error.message.includes(MARKER_VALUE));
      assert.ok(!error.stack.includes(MARKER_VALUE));
      return true;
    },
  );
});

test('快照载荷只含契约 §6 字段（跨 IPC 视角）', async () => {  const { ipcMain, mainFrame, host } = setup();
  await host.start();
  const snapshot = await ipcMain.invoke(IPC_CHANNELS.snapshot, createEvent(mainFrame));

  assert.deepEqual(Object.keys(snapshot).sort(), [
    'host_state',
    'sequence',
    'services',
    'startup_error',
    'updated_at',
  ]);
  for (const service of snapshot.services) {
    assert.deepEqual(Object.keys(service).sort(), [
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
  }
  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes('/Users/'));
  assert.ok(!serialized.includes('process.env'));
});

/* -------------------------------------------------------------------------- */
/* signal:evidence（#57 / 契约 v1 §4）                                        */
/* -------------------------------------------------------------------------- */

function createSignalSessionSpy(record) {
  let calls = 0;
  return {
    calls: () => calls,
    port: {
      evidence() {
        calls += 1;
        return record;
      },
    },
  };
}

test('signal:evidence：会话未注入回 ipc_internal，不泄露细节', async () => {
  const { ipcMain, mainFrame } = setup();
  await assert.rejects(
    () => ipcMain.invoke(IPC_CHANNELS.signalEvidence, createEvent(mainFrame)),
    error => {
      assert.equal(error.code, 'ipc_internal');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
      assert.ok(!error.stack.includes('at '), '主进程堆栈不得跨 IPC 边界');
      return true;
    },
  );
});

test('signal:evidence：带任何参数即 ipc_bad_args 且不读取会话', async () => {
  const record = findSignalEvidenceSample('S57-S16');
  const spy = createSignalSessionSpy(record);
  const { ipcMain, mainFrame } = setup({ signalEvidenceSession: spy.port });

  for (const args of [['extra'], [{}], [null], [true, false]]) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.signalEvidence, createEvent(mainFrame), ...args),
      error => {
        assert.equal(error.code, 'ipc_bad_args');
        assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_bad_args);
        assert.ok(!error.message.includes('extra'), '错误不得回显被拒参数');
        return true;
      },
    );
  }
  assert.equal(spy.calls(), 0, '参数被拒时不得读取信号记录');
});

test('signal:evidence：错误 sender 回 ipc_forbidden 且不读取会话', async () => {
  const record = findSignalEvidenceSample('S57-S16');
  const spy = createSignalSessionSpy(record);
  const { ipcMain, mainFrame } = setup({ signalEvidenceSession: spy.port });

  const forbidden = [
    createEvent(createChildFrame(RENDERER_ENTRY_URL, mainFrame)),
    createEvent(createFrame(RENDERER_ENTRY_URL)),
    createEvent(null),
    createEvent(createFrame('http://localhost:5173/index.html')),
  ];
  for (const badEvent of forbidden) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.signalEvidence, badEvent),
      error => {
        assert.equal(error.code, 'ipc_forbidden');
        assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_forbidden);
        assert.ok(!error.message.includes('/'), '错误不得回显路径或 URL');
        return true;
      },
    );
  }
  assert.equal(spy.calls(), 0, 'sender 被拒时不得读取信号记录');
});

test('signal:evidence：会话就绪时原样返回固定样本记录（只读、无参数）', async () => {
  const record = findSignalEvidenceSample('S57-S16');
  const spy = createSignalSessionSpy(record);
  const { ipcMain, mainFrame } = setup({ signalEvidenceSession: spy.port });

  const payload = await ipcMain.invoke(IPC_CHANNELS.signalEvidence, createEvent(mainFrame));
  assert.deepEqual(payload, record, '返回载荷必须原样透传固定样本，不裁剪、不改写');
  assert.equal(payload.record_id, 'S57-S16');
  assert.equal(spy.calls(), 1);
});

/* -------------------------------------------------------------------------- */
/* live:health（#66 / 契约 R2 §18.1 + R4 §2）                                  */
/* -------------------------------------------------------------------------- */

const LIVE_HEALTH_VIEW_FIELDS = [
  'account_masked',
  'alerts',
  'data_source',
  'evaluated_at',
  'green_safety_allowed',
  'has_reconcile_result',
  'last_successful_reconcile_at',
  'level',
  'managed',
  'mode',
  'new_risk_allowed',
];

function liveHealthViewFixture(overrides = {}) {
  return {
    mode: 'live',
    account_masked: 'acct_******ocal',
    level: 'healthy',
    green_safety_allowed: true,
    has_reconcile_result: true,
    last_successful_reconcile_at: '2026-12-27T01:00:00Z',
    evaluated_at: '2026-12-27T01:00:10Z',
    alerts: [],
    new_risk_allowed: false,
    managed: false,
    data_source: 'synthetic',
    ...overrides,
  };
}

function createLiveHealthPortSpy(options = {}) {
  let calls = 0;
  const requestIds = [];
  const scope = makeScope(options.mode ?? 'live', 'acct_live_health_ipc');
  return {
    calls: () => calls,
    requestIds: () => requestIds,
    port: {
      scope,
      async view(requestId) {
        calls += 1;
        requestIds.push(requestId);
        if (options.fail === true) {
          throw new Error(options.failure_message ?? 'health port boom');
        }
        return options.view ?? liveHealthViewFixture();
      },
    },
  };
}

test('live:health：端口未注入 ⇒ ipc_internal，不伪造 healthy', async () => {
  const { ipcMain, mainFrame } = setup();
  await assert.rejects(
    () => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame)),
    error => {
      assert.equal(error.code, 'ipc_internal');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
      assert.ok(!error.stack.includes('at '), '主进程堆栈不得跨 IPC 边界');
      return true;
    },
  );
});

test('live:health：带任何参数 ⇒ ipc_bad_args 且不读取健康端口', async () => {
  const spy = createLiveHealthPortSpy();
  const { ipcMain, mainFrame } = setup({ liveHealth: spy.port });

  for (const args of [['extra'], [{}], [{ mode: 'live', account_id: 'acct_live_local' }], [null], [true, false]]) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame), ...args),
      error => {
        assert.equal(error.code, 'ipc_bad_args');
        assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_bad_args);
        assert.ok(!error.message.includes('extra'), '错误不得回显被拒参数');
        return true;
      },
    );
  }
  assert.equal(spy.calls(), 0, '参数被拒时不得读取健康快照');
});

test('live:health：错误 sender ⇒ ipc_forbidden 且不读取健康端口', async () => {
  const spy = createLiveHealthPortSpy();
  const { ipcMain, mainFrame } = setup({ liveHealth: spy.port });

  const forbidden = [
    createEvent(createChildFrame(RENDERER_ENTRY_URL, mainFrame)),
    createEvent(createFrame(RENDERER_ENTRY_URL)),
    createEvent(null),
    createEvent(createFrame('http://localhost:5173/index.html')),
  ];
  for (const badEvent of forbidden) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.liveHealth, badEvent),
      error => {
        assert.equal(error.code, 'ipc_forbidden');
        assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_forbidden);
        assert.ok(!error.message.includes('/'), '错误不得回显路径或 URL');
        return true;
      },
    );
  }
  assert.equal(spy.calls(), 0, 'sender 被拒时不得读取健康快照');
});

test('live:health：mode 非 live ⇒ ipc_internal，不伪造 healthy', async () => {
  const spy = createLiveHealthPortSpy({ mode: 'demo' });
  const { ipcMain, mainFrame } = setup({ liveHealth: spy.port });

  await assert.rejects(
    () => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame)),
    error => {
      assert.equal(error.code, 'ipc_internal');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
      assert.equal(error.message.includes('healthy'), false);
      return true;
    },
  );
  assert.equal(spy.calls(), 0, '非 live 命名空间不得被查询');
});

test('live:health：就绪时返回视图白名单载荷，账户无明文、无请求追踪标识', async () => {
  const view = liveHealthViewFixture();
  const spy = createLiveHealthPortSpy({ view });
  const { ipcMain, mainFrame } = setup({ liveHealth: spy.port });

  const payload = await ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame));
  assert.deepEqual(payload, view);
  assert.deepEqual(Object.keys(payload).sort(), LIVE_HEALTH_VIEW_FIELDS, '视图字段白名单');
  assert.equal(spy.calls(), 1);

  const requestId = spy.requestIds()[0];
  assert.ok(/^live-health-[0-9a-z]+-\d+$/.test(requestId), `请求标识形态异常：${requestId}`);
  assert.equal(/account_id|request_id|api[_-]?key|secret|token/i.test(requestId), false);

  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('acct_live_health_ipc'), false, '视图不得含账户标识明文');
  assert.equal(serialized.includes('request_id'), false, '视图不得含请求追踪字段');
});

test('live:health：端口异常 ⇒ ipc_internal，异常原文不进错误与日志', async () => {
  const spy = createLiveHealthPortSpy({
    fail: true,
    failure_message: `health failure ${MARKER_VALUE} at /Users/someone/app/main.js`,
  });
  const { ipcMain, mainFrame, ipcLog } = setup({ liveHealth: spy.port });

  await assert.rejects(
    () => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame)),
    error => {
      assert.equal(error.code, 'ipc_internal');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
      assert.ok(!error.stack.includes('at '), '主进程堆栈不得跨 IPC 边界');
      assert.ok(!error.message.includes(MARKER_VALUE));
      assert.ok(!error.message.includes('/Users/'));
      return true;
    },
  );
  assert.ok(ipcLog.text.includes('ipc_internal'), '主进程日志必须记录稳定码');
  assert.ok(!ipcLog.text.includes(MARKER_VALUE), '主进程日志不得含合成标记');
  assert.equal(spy.calls(), 1);
});
