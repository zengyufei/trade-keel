import assert from 'node:assert/strict';
import test from 'node:test';

import { createHostApi } from '../dist/preload/host-api.js';
import {
  ALL_PRELOAD_METHODS,
  IPC_CHANNELS,
  IPC_ERROR_MESSAGES,
  IPC_MANIFEST,
  MAIN_TO_RENDERER_CHANNELS,
  RENDERER_CALLABLE_CHANNELS,
  RENDERER_CALLABLE_METHODS,
} from '../dist/main/ipc-manifest.js';
import { createFakeBridge } from './ipc-helpers.mjs';

const FORBIDDEN_EXPOSED_NAMES = ['invoke', 'send', 'postMessage', 'emit', 'ipcRenderer'];

function setup(responders = {}) {
  const bridge = createFakeBridge(responders);
  const api = createHostApi(bridge);
  return { api, bridge };
}

test('preload 暴露的方法集合与清单双向相等（无遗漏、无多余）', () => {
  const { api } = setup();
  const exposed = Object.keys(api).sort();
  assert.deepEqual(exposed, [...ALL_PRELOAD_METHODS].sort());
  assert.equal(exposed.length, ALL_PRELOAD_METHODS.length);
  assert.equal(new Set(exposed).size, exposed.length, '不得有重复方法名');
});

test('preload 方法集合与 renderer 可调用集合双向一致', () => {
  const { api } = setup();
  const exposed = new Set(Object.keys(api));
  const expected = new Set(RENDERER_CALLABLE_METHODS);

  for (const method of expected) {
    assert.ok(exposed.has(method), `preload 缺少清单要求的方法 ${method}`);
  }
  for (const method of exposed) {
    const spec = IPC_MANIFEST.find(entry => entry.preloadMethod === method);
    assert.ok(spec, `preload 暴露了清单外的方法 ${method}`);
    if (spec.direction === 'renderer-to-main') {
      assert.ok(expected.has(method), `preload 多暴露了 renderer 不可调用的方法 ${method}`);
    }
  }
  assert.equal(expected.size, RENDERER_CALLABLE_METHODS.length);
  assert.equal(RENDERER_CALLABLE_METHODS.length, RENDERER_CALLABLE_CHANNELS.length);
});

test('preload 暴露了时间禁入写通道 setTradeTimeGate，且与清单双向一致', async () => {
  const { api, bridge } = setup({
    [IPC_CHANNELS.tradeTimeGateSet]: {
      action: 'config.change',
      entity_type: 'time_gate',
      entity_id: 'time_gate',
      request_id: 'req_preload_001',
      occurred_at: '2026-12-24T00:00:00Z',
      actor: 'local_user',
      before_state: { enabled: true },
      after_state: { enabled: false },
      payload: { source: null, observed_at: null, sync_healthy: null, offset_ms: null },
    },
  });

  assert.ok(Object.keys(api).includes('setTradeTimeGate'), 'preload 必须暴露 setTradeTimeGate');
  assert.ok(ALL_PRELOAD_METHODS.includes('setTradeTimeGate'));
  assert.ok(RENDERER_CALLABLE_METHODS.includes('setTradeTimeGate'));

  const request = {
    enabled: false,
    actor: 'local_user',
    request_id: 'req_preload_001',
    occurred_at: '2026-12-24T00:00:00Z',
    evidence: null,
  };
  const result = await api.setTradeTimeGate(request);

  assert.equal(result.action, 'config.change');
  assert.equal(result.entity_type, 'time_gate');
  assert.equal(result.after_state.enabled, false);
  const call = bridge.calls.find(entry => entry.kind === 'invoke' && entry.channel === IPC_CHANNELS.tradeTimeGateSet);
  assert.ok(call, 'setTradeTimeGate 必须走 trade:time-gate-set 通道');
  assert.deepEqual(call.args, [request]);
});

/** 只读健康视图样本（字段与契约 §10.7 白名单一致；R11 §1.5 追加第 11 字段）。 */
function liveHealthViewFixture() {
  return {
    mode: 'live',
    account_masked: 'acct_******ocal',
    level: 'healthy',
    green_safety_allowed: true,
    has_reconcile_result: true,
    last_successful_reconcile_at: '2026-12-27T00:00:00Z',
    evaluated_at: '2026-12-27T00:00:10Z',
    alerts: [],
    new_risk_allowed: false,
    managed: false,
    data_source: 'synthetic',
  };
}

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

test('preload 暴露只读健康视图 getLiveHealth：通道名从清单取、无参数、字段白名单', async () => {
  const view = liveHealthViewFixture();
  const { api, bridge } = setup({ [IPC_CHANNELS.liveHealth]: view });

  assert.ok(Object.keys(api).includes('getLiveHealth'), 'preload 必须暴露 getLiveHealth');
  assert.ok(ALL_PRELOAD_METHODS.includes('getLiveHealth'));
  assert.ok(RENDERER_CALLABLE_METHODS.includes('getLiveHealth'));

  const result = await api.getLiveHealth();
  assert.deepEqual(result, view);
  assert.deepEqual(Object.keys(result).sort(), LIVE_HEALTH_VIEW_FIELDS);
  assert.equal(JSON.stringify(result).includes('acct_live'), false, '视图不得含账户标识明文');

  const call = bridge.calls.find(
    entry => entry.kind === 'invoke' && entry.channel === IPC_CHANNELS.liveHealth,
  );
  assert.ok(call, 'getLiveHealth 必须走 live:health 通道');
  assert.deepEqual(call.args, [], '本通道不接受任何参数');
});

test('getLiveHealth 的跨进程错误同样归一成稳定码与固定短句', async () => {
  const { api } = setup({
    [IPC_CHANNELS.liveHealth]: () => {
      throw new Error("Error invoking remote method 'live:health': ipc_internal: 宿主内部错误");
    },
  });

  await assert.rejects(
    () => api.getLiveHealth(),
    error => {
      assert.equal(error.code, 'ipc_internal');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
      assert.equal(error.message.includes('live:health'), false, '渲染进程不得看到通道细节');
      return true;
    },
  );
});

test('preload 不暴露 ipcRenderer 本体，也没有通用 invoke/send 逃生口', () => {
  const { api } = setup();
  for (const name of FORBIDDEN_EXPOSED_NAMES) {
    assert.equal(api[name], undefined, `preload 不得暴露 ${name}`);
    assert.ok(!Object.keys(api).includes(name), `preload 不得暴露 ${name}`);
  }
  assert.ok(!JSON.stringify(Object.keys(api)).includes('ipcRenderer'));
});

test('每个具名方法都路由到清单里对应的通道', async () => {
  const { api, bridge } = setup({
    [IPC_CHANNELS.snapshot]: { host_state: 'ready' },
    [IPC_CHANNELS.launchAtLoginGet]: false,
    [IPC_CHANNELS.launchAtLoginSet]: true,
    [IPC_CHANNELS.liveHealth]: liveHealthViewFixture(),
    [IPC_CHANNELS.signalEvidence]: {
      record_id: 'S57-S16',
      output: {},
      observation: null,
      context: {
        instId: 'BTC-USDT',
        bar: '5m',
        instrument_provenance: 'synthetic_fixture',
        kline_jump: 'preview_only',
      },
    },
  });

  await api.getSnapshot();
  await api.getLaunchAtLogin();
  await api.setLaunchAtLogin(true);
  await api.getSignalEvidence();
  await api.getLiveHealth();
  api.requestExplicitQuit();
  api.hideWindow();
  api.onSnapshot(() => undefined);

  const routed = new Map();
  for (const call of bridge.calls) {
    routed.set(call.kind === 'on' ? 'onSnapshot' : call.channel, call);
  }

  const invokeChannels = bridge.calls.filter(call => call.kind === 'invoke').map(call => call.channel);
  const sendChannels = bridge.calls.filter(call => call.kind === 'send').map(call => call.channel);
  const onChannels = bridge.calls.filter(call => call.kind === 'on').map(call => call.channel);

  assert.deepEqual(invokeChannels.sort(), [
    IPC_CHANNELS.snapshot,
    IPC_CHANNELS.launchAtLoginGet,
    IPC_CHANNELS.launchAtLoginSet,
    IPC_CHANNELS.liveHealth,
    IPC_CHANNELS.signalEvidence,
  ]);
  assert.deepEqual(sendChannels.sort(), [IPC_CHANNELS.explicitQuit, IPC_CHANNELS.hideWindow]);
  assert.deepEqual(onChannels, [IPC_CHANNELS.state]);
  assert.deepEqual(MAIN_TO_RENDERER_CHANNELS, [IPC_CHANNELS.state]);
});

test('host:state 只以回调形式暴露，不提供 send', () => {
  const { api, bridge } = setup();
  const received = [];
  api.onSnapshot(snapshot => received.push(snapshot));
  assert.equal(bridge.subscriptions.has(IPC_CHANNELS.state), true);
  bridge.subscriptions.get(IPC_CHANNELS.state)({ host_state: 'ready' });
  assert.equal(received.length, 1);
  assert.equal(received[0].host_state, 'ready');
  assert.ok(!Object.keys(api).includes('send'));
});

test('invoke 的跨进程错误被归一成稳定码与固定短句', async () => {
  const { api } = setup({
    [IPC_CHANNELS.snapshot]: () => {
      throw new Error(
        "Error invoking remote method 'host:snapshot': Error: ipc_forbidden: 调用来源不被允许",
      );
    },
  });

  await assert.rejects(
    () => api.getSnapshot(),
    error => {
      assert.equal(error.code, 'ipc_forbidden');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_forbidden);
      assert.ok(!error.message.includes('host:snapshot'), '渲染进程不得看到主进程内部细节');
      return true;
    },
  );
});

test('invoke 的未知错误被归一成 ipc_internal，不泄露内部细节', async () => {
  const { api } = setup({
    [IPC_CHANNELS.snapshot]: () => {
      throw new Error('boom /Users/someone/app/main.js');
    },
  });

  await assert.rejects(
    () => api.getSnapshot(),
    error => {
      assert.equal(error.code, 'ipc_internal');
      assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
      assert.ok(!error.message.includes('/Users/'));
      return true;
    },
  );
});
