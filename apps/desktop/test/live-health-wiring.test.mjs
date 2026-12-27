/**
 * 实盘只读健康视图的生产装配测试（#66 切片 A+ / 契约 R9 §1.4）。
 *
 * 覆盖：无会话 / live 会话 / 同 scope 复用 / scope 切换重建 / sandbox 拒绝 / 异常归一。
 * 全部使用合成数据与假 ipcMain，不联网、不读凭证、不落库。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { IpcBoundaryError } from '../dist/main/ipc-boundary.js';
import { registerHostIpc } from '../dist/main/host-ipc.js';
import { IPC_CHANNELS, IPC_ERROR_MESSAGES } from '../dist/main/ipc-manifest.js';
import { buildConsistentLiveHealthInputs } from '../dist/main/live-health-fixture.js';
import { createLiveHealthPort } from '../dist/main/live-health-wiring.js';
import { TradeError } from '../dist/trade/errors.js';
import { makeScope } from '../dist/trade/index.js';
import { createEvent, createFakeIpcMain, createFrame, createIpcLog } from './ipc-helpers.mjs';

function scopeKeyOf(scope) {
  return `${scope.mode}|${scope.account_id}`;
}

const RENDERER_ENTRY_PATH = '/Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/index.html';
const RENDERER_ENTRY_URL = `file://${RENDERER_ENTRY_PATH}`;

/** 固定判定时刻：合成 provider 以它为 observed_at，快照恒新鲜。 */
const NOW = '2026-12-27T00:00:00Z';

const LIVE_SCOPE = makeScope('live', 'acct_live_local');
const OTHER_LIVE_SCOPE = makeScope('live', 'acct_live_other');
const SANDBOX_SCOPE = makeScope('sandbox', 'acct_demo_local');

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

/** 以既有 host-ipc 注册路径驱动 `live:health`（sender 校验走真实策略）。 */
function setup(port) {
  const ipcMain = createFakeIpcMain();
  const mainFrame = createFrame(RENDERER_ENTRY_URL);
  const ipcLog = createIpcLog();
  registerHostIpc({
    ipcMain,
    senderPolicy: { mainFrame, rendererEntryPath: RENDERER_ENTRY_PATH, devOrigin: null },
    getSnapshot: () => ({ host_state: 'ready' }),
    requestExplicitQuit: () => undefined,
    hideWindow: () => undefined,
    getLaunchAtLogin: () => false,
    setLaunchAtLogin: enabled => enabled,
    liveHealth: port,
    log: (level, message, fields) => ipcLog.log(level, message, fields),
  });
  return { ipcMain, mainFrame, ipcLog };
}

function assertIpcInternal(error) {
  assert.ok(error instanceof IpcBoundaryError, '必须是 IpcBoundaryError');
  assert.equal(error.code, 'ipc_internal');
  assert.equal(error.message, IPC_ERROR_MESSAGES.ipc_internal);
  assert.equal(error.message.includes('live:health'), false, '不得回显通道细节');
  assert.equal(/trade_[a-z_]+/.test(`${error.message}\n${error.stack}`), false, '不得出现 trade_* 领域码');
  return true;
}

/* -------------------------------------------------------------------------- */
/* R9 §1.4-1：无会话 ⇒ ipc_internal                                            */
/* -------------------------------------------------------------------------- */

test('无会话：经 registerHostIpc 调用 live:health ⇒ ipc_internal（固定短句、不含通道细节）', async () => {
  const port = createLiveHealthPort({ currentScope: () => null });
  const { ipcMain, mainFrame } = setup(port);

  await assert.rejects(() => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame)), assertIpcInternal);
});

/* -------------------------------------------------------------------------- */
/* R9 §1.4-2：live 会话 ⇒ LiveHealthView                                       */
/* -------------------------------------------------------------------------- */

test('live 会话：返回 LiveHealthView（11 字段白名单、account_masked 无明文、data_source=synthetic）', async () => {
  const port = createLiveHealthPort({ currentScope: () => LIVE_SCOPE, now: () => NOW });
  const { ipcMain, mainFrame } = setup(port);

  const view = await ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame));

  assert.deepEqual(Object.keys(view).sort(), LIVE_HEALTH_VIEW_FIELDS);
  assert.equal(view.mode, 'live');
  assert.equal(view.account_masked, 'acct_******ocal', '保留 acct_ 前缀与末 4 位、等长掩码');
  assert.equal(JSON.stringify(view).includes('acct_live'), false, '视图不得含账户标识明文');
  assert.equal(view.level, 'healthy');
  assert.equal(view.green_safety_allowed, true);
  assert.equal(view.has_reconcile_result, true);
  assert.equal(view.last_successful_reconcile_at, NOW);
  assert.equal(view.evaluated_at, NOW);
  assert.deepEqual(view.alerts, []);
  assert.equal(view.new_risk_allowed, false);
  assert.equal(view.managed, false);
  assert.equal(view.data_source, 'synthetic', '生产缺省 provider 为本地合成来源');
});

/* -------------------------------------------------------------------------- */
/* R9 §1.4-3：同一 live scope 连续两次 ⇒ 实例复用、历史保留                    */
/* -------------------------------------------------------------------------- */

test('同一 live scope 连续两次：实例被复用，第二次保住历史成功时间与对账结果', async () => {
  let factoryCalls = 0;
  let reads = 0;
  const port = createLiveHealthPort({
    currentScope: () => LIVE_SCOPE,
    now: () => NOW,
    providerFactory: () => {
      factoryCalls += 1;
      return {
        name: 'wiring-test-provider',
        writable: false,
        source: 'synthetic',
        async readHealthInputs(scope) {
          reads += 1;
          if (reads > 1) {
            // 第二次读取失败：本轮 unknown，但历史成功时间必须保留（证明实例被复用）。
            throw new Error('synthetic wiring second read failure');
          }
          return buildConsistentLiveHealthInputs(scope, NOW);
        },
      };
    },
  });

  const first = await port.view('wiring-reuse-1');
  assert.equal(first.level, 'healthy');
  assert.equal(first.has_reconcile_result, true);
  assert.equal(first.last_successful_reconcile_at, NOW);

  const second = await port.view('wiring-reuse-2');
  assert.equal(second.level, 'unknown', '第二次读取失败 ⇒ 本轮不得声称健康');
  assert.equal(second.green_safety_allowed, false);
  assert.equal(second.has_reconcile_result, true, 'tracker 历史在两次拉取间保留');
  assert.equal(second.last_successful_reconcile_at, NOW, '失败不清空历史成功时间');

  assert.equal(factoryCalls, 1, '同一 scope 只构造一次实例');
  assert.equal(reads, 2, '两次拉取各读一次端口');
});

/* -------------------------------------------------------------------------- */
/* R9 §1.4-4：scope 变化 ⇒ 实例重建、历史不迁移                                */
/* -------------------------------------------------------------------------- */

test('live scope A → live scope B：实例被重建，B 首拉无历史（has_reconcile_result=false）', async () => {
  let current = LIVE_SCOPE;
  let factoryCalls = 0;
  const port = createLiveHealthPort({
    currentScope: () => current,
    now: () => NOW,
    providerFactory: scope => {
      factoryCalls += 1;
      return {
        name: 'wiring-test-provider',
        writable: false,
        source: 'synthetic',
        // A 首拉一致（healthy）；B 首拉读取失败（不得声称健康，便于观察「无历史」）。
        readHealthInputs: async innerScope => {
          if (scopeKeyOf(innerScope) === scopeKeyOf(LIVE_SCOPE)) {
            return buildConsistentLiveHealthInputs(innerScope, NOW);
          }
          throw new Error('synthetic wiring scope-b read failure');
        },
      };
    },
  });

  const a = await port.view('wiring-scope-a');
  assert.equal(a.level, 'healthy');
  assert.equal(a.has_reconcile_result, true);
  assert.equal(a.last_successful_reconcile_at, NOW);
  assert.equal(a.account_masked, 'acct_******ocal');

  current = OTHER_LIVE_SCOPE;
  const b = await port.view('wiring-scope-b');
  assert.equal(b.mode, 'live');
  assert.equal(b.level, 'unknown');
  assert.equal(b.green_safety_allowed, false);
  assert.equal(b.has_reconcile_result, false, 'tracker 历史不跨命名空间');
  assert.equal(b.last_successful_reconcile_at, null);
  assert.equal(b.account_masked, 'acct_******ther', 'B 的掩码账户不得与 A 混用');

  assert.equal(factoryCalls, 2, 'scope 变化后实例被重建');
});

/* -------------------------------------------------------------------------- */
/* R9 §1.4-5：sandbox 会话 ⇒ ipc_internal                                      */
/* -------------------------------------------------------------------------- */

test('sandbox 会话：通道回 ipc_internal，不伪造 healthy', async () => {
  const port = createLiveHealthPort({ currentScope: () => SANDBOX_SCOPE, now: () => NOW });
  const { ipcMain, mainFrame } = setup(port);

  await assert.rejects(() => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame)), error => {
    assertIpcInternal(error);
    assert.equal(error.message.includes('healthy'), false, '不得伪造健康结论');
    return true;
  });
});

/* -------------------------------------------------------------------------- */
/* R9 §1.4-6：异常归一（绕过 host-ipc，直接调适配器）                          */
/* -------------------------------------------------------------------------- */

test('异常归一：适配器内的无会话 / 非 live / 构造期 TradeError 一律转成 ipc_internal', async () => {
  const noSession = createLiveHealthPort({ currentScope: () => null });
  assert.throws(() => noSession.scope, assertIpcInternal);
  await assert.rejects(() => noSession.view('wiring-no-session'), assertIpcInternal);

  const sandbox = createLiveHealthPort({ currentScope: () => SANDBOX_SCOPE, now: () => NOW });
  // §1.3-1：scope getter 原样返回非 live 命名空间（由 host-ipc 拒绝，适配器不伪装）。
  assert.equal(sandbox.scope.mode, 'sandbox');
  await assert.rejects(() => sandbox.view('wiring-non-live'), assertIpcInternal);

  const constructionFailure = createLiveHealthPort({
    currentScope: () => LIVE_SCOPE,
    now: () => NOW,
    providerFactory: () => {
      throw new TradeError('trade_scope_violation', '合成装配故障：命名空间不一致');
    },
  });
  await assert.rejects(() => constructionFailure.view('wiring-constructor-throw'), error => {
    assertIpcInternal(error);
    assert.equal(JSON.stringify(error).includes('trade_scope_violation'), false, '不得带出领域码');
    return true;
  });
});

/* -------------------------------------------------------------------------- */
/* A-28：来源缺失 / 非法 ⇒ 通道 fail-closed（R11 §1.2-3 / §1.5）              */
/* -------------------------------------------------------------------------- */

function syntheticProvider(extra = {}) {
  return {
    name: 'wiring-a28-provider',
    writable: false,
    async readHealthInputs(scope) {
      return buildConsistentLiveHealthInputs(scope, NOW);
    },
    ...extra,
  };
}

test('A-28 provider 缺 source / 非法 source：经 registerHostIpc 调用 ⇒ ipc_internal，不返回视图', async () => {
  for (const source of [undefined, 'other', 'ADAPTER']) {
    const port = createLiveHealthPort({
      currentScope: () => LIVE_SCOPE,
      now: () => NOW,
      providerFactory: () =>
        source === undefined ? syntheticProvider() : syntheticProvider({ source }),
    });
    const { ipcMain, mainFrame } = setup(port);

    assert.equal(port.scope.mode, 'live', 'getter 不因 provider 来源非法而改变会话语义');
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame)),
      error => {
        assertIpcInternal(error);
        assert.equal(error.message.includes('healthy'), false, '不得返回或伪造健康视图');
        return true;
      },
    );
  }
});

test('A-28 scope getter 加固：currentScope 抛 TradeError ⇒ port.scope 与通道调用均只得 ipc_internal', async () => {
  const port = createLiveHealthPort({
    currentScope: () => {
      throw new TradeError('trade_invalid_argument', '合成注入');
    },
  });

  assert.throws(() => port.scope, assertIpcInternal);

  const { ipcMain, mainFrame } = setup(port);
  await assert.rejects(
    () => ipcMain.invoke(IPC_CHANNELS.liveHealth, createEvent(mainFrame)),
    error => {
      assertIpcInternal(error);
      assert.equal(JSON.stringify(error).includes('trade_invalid_argument'), false, '不得带出领域码');
      return true;
    },
  );
});
