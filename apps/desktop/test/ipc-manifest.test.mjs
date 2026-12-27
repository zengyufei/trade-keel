import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALL_IPC_ERROR_CODES,
  ALL_PRELOAD_METHODS,
  IPC_CHANNELS,
  IPC_ERROR_MESSAGES,
  IPC_MANIFEST,
  IPC_MANIFEST_BY_CHANNEL,
  MAIN_TO_RENDERER_CHANNELS,
  RENDERER_CALLABLE_CHANNELS,
  RENDERER_CALLABLE_METHODS,
  findChannelSpec,
  isIpcErrorCode,
  readIpcErrorCode,
  toRendererIpcError,
} from '../dist/main/ipc-manifest.js';

/** 契约文档 §3 的通道表：顺序与内容都是冻结值。 */
const CONTRACT_CHANNELS = [
  'host:snapshot',
  'host:state',
  'host:explicit-quit',
  'window:hide',
  'launch-at-login:get',
  'launch-at-login:set',
  'trade:snapshot',
  'trade:intent-submit',
  'trade:intent-cancel',
  'trade:position-close',
  'signal:evidence',
  'trade:time-gate-set',
  'live:health',
];

test('清单通道集合与契约文档 §3 完全一致', () => {
  assert.deepEqual(IPC_MANIFEST.map(spec => spec.channel), CONTRACT_CHANNELS);
  assert.equal(new Set(CONTRACT_CHANNELS).size, CONTRACT_CHANNELS.length, '通道名不得重复');
  assert.equal(IPC_MANIFEST.length, 13);
  for (const channel of CONTRACT_CHANNELS) {
    assert.ok(findChannelSpec(channel), `清单缺少通道 ${channel}`);
    assert.equal(IPC_MANIFEST_BY_CHANNEL.get(channel)?.channel, channel);
  }
  assert.equal(findChannelSpec('host:not-in-contract'), undefined);
});

test('方向与传输形态符合契约：host:state 只主进程 → 渲染进程', () => {
  const state = findChannelSpec(IPC_CHANNELS.state);
  assert.equal(state.direction, 'main-to-renderer');
  assert.equal(state.transport, 'subscribe');
  assert.ok(!RENDERER_CALLABLE_CHANNELS.includes(IPC_CHANNELS.state));
  assert.deepEqual(MAIN_TO_RENDERER_CHANNELS, [IPC_CHANNELS.state]);

  assert.deepEqual(RENDERER_CALLABLE_CHANNELS, [
    IPC_CHANNELS.snapshot,
    IPC_CHANNELS.explicitQuit,
    IPC_CHANNELS.hideWindow,
    IPC_CHANNELS.launchAtLoginGet,
    IPC_CHANNELS.launchAtLoginSet,
    IPC_CHANNELS.tradeSnapshot,
    IPC_CHANNELS.tradeIntentSubmit,
    IPC_CHANNELS.tradeIntentCancel,
    IPC_CHANNELS.tradePositionClose,
    IPC_CHANNELS.signalEvidence,
    IPC_CHANNELS.tradeTimeGateSet,
    IPC_CHANNELS.liveHealth,
  ]);
  assert.equal(RENDERER_CALLABLE_CHANNELS.length, 12);
});

test('参数 schema 与返回类型符合契约 §3 / §5', () => {
  const expected = new Map([
    [IPC_CHANNELS.snapshot, { args: 'none', returns: 'HostSnapshot', transport: 'invoke' }],
    [IPC_CHANNELS.state, { args: 'none', returns: 'HostSnapshot', transport: 'subscribe' }],
    [IPC_CHANNELS.explicitQuit, { args: 'none', returns: 'void', transport: 'send' }],
    [IPC_CHANNELS.hideWindow, { args: 'none', returns: 'void', transport: 'send' }],
    [IPC_CHANNELS.launchAtLoginGet, { args: 'none', returns: 'boolean', transport: 'invoke' }],
    [IPC_CHANNELS.launchAtLoginSet, { args: 'exact_boolean', returns: 'boolean', transport: 'invoke' }],
    [IPC_CHANNELS.tradeSnapshot, { args: 'none', returns: 'TradeSnapshot', transport: 'invoke' }],
    [
      IPC_CHANNELS.tradeIntentSubmit,
      { args: 'trade_intent_request', returns: 'TradeIntentResult', transport: 'invoke' },
    ],
    [
      IPC_CHANNELS.tradeIntentCancel,
      { args: 'trade_intent_cancel', returns: 'TradeStateResult', transport: 'invoke' },
    ],
    [
      IPC_CHANNELS.tradePositionClose,
      { args: 'trade_position_close', returns: 'TradeStateResult', transport: 'invoke' },
    ],
    [
      IPC_CHANNELS.signalEvidence,
      { args: 'none', returns: 'SignalEvidenceRecord', transport: 'invoke' },
    ],
    [
      IPC_CHANNELS.tradeTimeGateSet,
      { args: 'trade_time_gate_set', returns: 'TradeTimeGateSetResult', transport: 'invoke' },
    ],
    [IPC_CHANNELS.liveHealth, { args: 'none', returns: 'LiveHealthView', transport: 'invoke' }],
  ]);
  for (const [channel, spec] of expected) {
    const actual = findChannelSpec(channel);
    assert.equal(actual.args, spec.args, `${channel} 参数 schema`);
    assert.equal(actual.returns, spec.returns, `${channel} 返回类型`);
    assert.equal(actual.transport, spec.transport, `${channel} 传输形态`);
  }
});

test('preload 方法名在清单内唯一，且 renderer 可调用集合与方法集合一一对应', () => {
  assert.equal(new Set(ALL_PRELOAD_METHODS).size, ALL_PRELOAD_METHODS.length);
  assert.equal(RENDERER_CALLABLE_METHODS.length, RENDERER_CALLABLE_CHANNELS.length);
  for (const method of RENDERER_CALLABLE_METHODS) {
    assert.ok(ALL_PRELOAD_METHODS.includes(method));
  }
  assert.deepEqual([...ALL_PRELOAD_METHODS].sort(), [
    'cancelTradeIntent',
    'closeTradePosition',
    'getLaunchAtLogin',
    'getLiveHealth',
    'getSignalEvidence',
    'getSnapshot',
    'getTradeSnapshot',
    'hideWindow',
    'onSnapshot',
    'requestExplicitQuit',
    'setLaunchAtLogin',
    'setTradeTimeGate',
    'submitTradeIntent',
  ]);
});

test('live:health：只读 invoke、无参数、返回 LiveHealthView、preload 方法 getLiveHealth', () => {
  const spec = findChannelSpec(IPC_CHANNELS.liveHealth);
  assert.ok(spec, '清单必须包含 live:health');
  assert.equal(spec.channel, 'live:health');
  assert.equal(spec.direction, 'renderer-to-main');
  assert.equal(spec.transport, 'invoke');
  assert.equal(spec.args, 'none');
  assert.equal(spec.returns, 'LiveHealthView');
  assert.equal(spec.preloadMethod, 'getLiveHealth');
  assert.equal(IPC_MANIFEST[IPC_MANIFEST.length - 1].channel, 'live:health', '新通道追加在清单末尾');
  assert.equal(RENDERER_CALLABLE_CHANNELS[RENDERER_CALLABLE_CHANNELS.length - 1], 'live:health');
});

test('错误码只有三个，message 是固定短句且以错误码开头', () => {
  assert.deepEqual(ALL_IPC_ERROR_CODES.slice().sort(), [
    'ipc_bad_args',
    'ipc_forbidden',
    'ipc_internal',
  ]);
  for (const code of ALL_IPC_ERROR_CODES) {
    assert.ok(isIpcErrorCode(code));
    assert.ok(IPC_ERROR_MESSAGES[code].startsWith(`${code}:`));
    assert.ok(IPC_ERROR_MESSAGES[code].length <= 60, '错误 message 必须是短句');
  }
  assert.ok(!isIpcErrorCode('ipc_whatever'));
  assert.ok(!isIpcErrorCode(42));
});

test('readIpcErrorCode 能从 Electron 加前缀的跨进程错误里读出稳定码', () => {
  const prefixed = new Error(
    "Error invoking remote method 'host:snapshot': ipc_forbidden: 调用来源不被允许",
  );
  assert.equal(readIpcErrorCode(prefixed), 'ipc_forbidden');
  assert.equal(readIpcErrorCode({ code: 'ipc_bad_args' }), 'ipc_bad_args');
  assert.equal(readIpcErrorCode('ipc_internal: 宿主内部错误'), 'ipc_internal');
  assert.equal(readIpcErrorCode(new Error('boom')), null);
  assert.equal(readIpcErrorCode(null), null);
  assert.equal(readIpcErrorCode(undefined), null);
});

test('toRendererIpcError 只输出稳定码与固定短句', () => {
  const normalized = toRendererIpcError(
    new Error("Error invoking remote method 'x': ipc_forbidden: 调用来源不被允许"),
  );
  assert.equal(normalized.code, 'ipc_forbidden');
  assert.equal(normalized.message, IPC_ERROR_MESSAGES.ipc_forbidden);

  const fallback = toRendererIpcError(new Error('some internal detail /Users/someone/secret'));
  assert.equal(fallback.code, 'ipc_internal');
  assert.equal(fallback.message, IPC_ERROR_MESSAGES.ipc_internal);
  assert.ok(!fallback.message.includes('/Users/'));
});
