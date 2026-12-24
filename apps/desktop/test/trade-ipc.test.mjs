/**
 * 交易 IPC 四通道（契约 §12 / desktop-ipc-contract §10）。
 *
 * 覆盖：通道注册、sender / 参数白名单、快照字段白名单、
 * 领域码穿边界（demo/live 写通道、模式账户不一致），以及手动闭环走真实 IPC。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeSession } from '../dist/main/trade-session.js';
import { toTradeIpcSnapshot } from '../dist/main/ipc-boundary.js';
import { TradeError } from '../dist/trade/errors.js';
import { registerHostIpc } from '../dist/main/host-ipc.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { createEvent, createFakeIpcMain, createFrame } from './ipc-helpers.mjs';
const RENDERER_ENTRY_PATH = '/Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/index.html';
const RENDERER_ENTRY_URL = `file://${RENDERER_ENTRY_PATH}`;
const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
function makeSession(mode, accountId) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-trade-ipc-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  driver.close();
  return { session: new TradeSession({ mode, accountId, databaseFilePath: filePath,
    // 固定在时间禁入窗口之外的时刻：合成时钟证据随 now 生成，避免用例受真实墙钟窗口影响。
    now: () => '2026-12-08T00:00:00Z' }), filePath };
}
function setup(session) {
  const ipcMain = createFakeIpcMain();
  const mainFrame = createFrame(RENDERER_ENTRY_URL);
  const log = {
    lines: [],
    log(level, message, fields) {
      this.lines.push({ level, message, fields });
    },
  };
  registerHostIpc({
    ipcMain,
    senderPolicy: { mainFrame, rendererEntryPath: RENDERER_ENTRY_PATH, devOrigin: null },
    getSnapshot: () => {
      throw new Error('host snapshot 不在本测试范围');
    },
    requestExplicitQuit: () => undefined,
    hideWindow: () => undefined,
    getLaunchAtLogin: () => false,
    setLaunchAtLogin: () => false,
    tradeSession: session,
    log: (level, message, fields) => log.log(level, message, fields),
  });
  return { ipcMain, mainFrame, log };
}
function intent(overrides = {}) {
  return {
    mode: 'sandbox',
    account_id: 'acct_sandbox_ipc',
    inst_id: 'BTC-USDT',
    side: 'buy',
    order_type: 'market',
    quantity: '0.002',
    ...overrides,
  };
}
test('四个交易通道都已注册；交易快照是只读白名单', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain, mainFrame } = setup(session);
  try {
    for (const channel of [
      IPC_CHANNELS.tradeSnapshot,
      IPC_CHANNELS.tradeIntentSubmit,
      IPC_CHANNELS.tradeIntentCancel,
      IPC_CHANNELS.tradePositionClose,
    ]) {
      assert.ok(ipcMain.handlers.has(channel), `${channel} 必须有 handler`);
    }
    const snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
    assert.equal(snapshot.mode, 'sandbox');
    assert.equal(snapshot.mode_label, '沙盘');
    assert.equal(snapshot.executable, true);
    assert.equal(snapshot.connection_state, 'connected');
    assert.deepEqual(Object.keys(snapshot.budget).sort(), [
      'initial_capital',
      'capital_base',
      'net_deposit',
      'day_occupied',
      'swing_occupied',
      'high_water',
      'reserved_margin',
      'realized_pnl',
    ].sort());
    assert.deepEqual(Object.keys(snapshot).sort(), [
      'account_display_name',
      'account_id',
      'budget',
      'connection_label',
      'connection_state',
      'consistency_issues',
      'consistency_ok',
      'executable',
      'execution_label',
      'halt_flags',
      'halted',
      'ledger_entry_count',
      'mode',
      'mode_description',
      'mode_label',
      'namespace',
      'orders',
      'positions',
      'updated_at',
      'venue',
      'time_gate',
    ].sort());
    assert.deepEqual(Object.keys(snapshot.time_gate).sort(), [
      'blocked',
      'clock_source',
      'clock_status',
      'domain_code',
      'enabled',
      'observed_at',
      'reason',
      'unlock_at_beijing',
    ]);
    assert.equal(snapshot.time_gate.enabled, true, '缺行默认启用');
    assert.equal(snapshot.time_gate.clock_status, 'trusted');
    assert.equal(snapshot.time_gate.clock_source, 'synthetic_fixture');
    const text = JSON.stringify(snapshot);
    assert.ok(!text.includes('/Users/'), '快照不得含家目录路径');
    assert.ok(!text.includes('sqlite'), '快照不得含数据库路径');
  } finally {
    session.close();
  }
});
test('trade:snapshot 可选来源明细经过主进程与 IPC 两级白名单透传，单来源不增加属性', () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  try {
    session.repository.upsertPosition(session.scope, {
      mode: 'sandbox', account_id: 'acct_sandbox_ipc', position_id: 'pos_contract', instId: 'BTC-USDT',
      base_ccy: 'BTC', quote_ccy: 'USDT', ownership: 'strategy', direction: 'long', state: 'open',
      quantity: '1', average_entry_price: '10', realized_pnl: '0', margin: '1', leverage: '1',
      opened_at: '2026-12-14T00:00:00Z', updated_at: '2026-12-14T00:00:00Z',
    });
    const protectionRow = (id, source) => ({
      mode: 'sandbox', account_id: 'acct_sandbox_ipc', protection_id: id, position_id: 'pos_contract',
      kind: 'stop_loss', state: 'active', quantity: '1', trigger_price: '9', confirmation_source: source,
      exchange_order_id: null, reason_code: null, created_at: '2026-12-14T00:00:00Z', updated_at: '2026-12-14T00:00:00Z',
    });
    session.repository.upsertProtection(session.scope, protectionRow('prot_exchange', 'exchange'));
    session.repository.upsertProtection(session.scope, protectionRow('prot_local', 'sandbox_sim'));

    const sessionSnapshot = session.snapshot();
    assert.equal(sessionSnapshot.positions.length, 1);
    const sources = sessionSnapshot.positions[0].protection_sources;
    assert.deepEqual(sources.map(item => item.source), ['exchange', 'sandbox_sim']);
    assert.deepEqual(toTradeIpcSnapshot(sessionSnapshot).positions[0].protection_sources, sources);

    session.repository.upsertProtection(session.scope, { ...protectionRow('prot_local', 'sandbox_sim'), state: 'canceled' });
    const singleSource = session.snapshot();
    assert.equal(Object.hasOwn(singleSource.positions[0], 'protection_sources'), false);
    assert.equal(Object.hasOwn(toTradeIpcSnapshot(singleSource).positions[0], 'protection_sources'), false);
  } finally {
    session.close();
  }
});

test('手动闭环走真实 IPC：下单成交 → 持仓行四要素 → 平仓', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain, mainFrame } = setup(session);
  try {
    const submitted = await ipcMain.invoke(
      IPC_CHANNELS.tradeIntentSubmit,
      createEvent(mainFrame),
      intent(),
    );
    assert.equal(submitted.state, 'filled');
    assert.ok(submitted.client_intent_id.startsWith('intent_sandbox_acct_sandbox_ipc_'));
    assert.match(
      submitted.client_intent_id,
      /^intent_sandbox_acct_sandbox_ipc_[0-9A-Z]{26}$/,
      '后缀必须是 #32 形态的 26 位 Crockford base32，且不是会话内自增序号',
    );
    let snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
    assert.equal(snapshot.positions.length, 1);
    const [position] = snapshot.positions;
    assert.ok(position.inst_id, '跨 IPC 字段是 inst_id');
    assert.equal(position.source, 'manual_sandbox');
    assert.equal(position.source_label, '手动模拟');
    assert.equal(position.strategy_known, false);
    assert.equal(position.strategy_label, '归属未知（未标注策略）');
    assert.equal(position.auto_managed, false);
    assert.equal(position.protection_status, 'unknown');
    assert.equal(snapshot.consistency_ok, true, JSON.stringify(snapshot.consistency_issues));
    const closed = await ipcMain.invoke(IPC_CHANNELS.tradePositionClose, createEvent(mainFrame), {
      position_id: position.position_id,
    });
    assert.equal(closed.state, 'filled');
    snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
    assert.equal(snapshot.positions[0].state, 'closed');
    assert.equal(snapshot.budget.reserved_margin, '0.00000000');
    await assert.rejects(
      () =>
        ipcMain.invoke(IPC_CHANNELS.tradePositionClose, createEvent(mainFrame), {
          position_id: position.position_id,
        }),
      error => error.code === 'trade_state_conflict',
      '重复平仓是状态冲突，不是入参形态错误',
    );
  } finally {
    session.close();
  }
});
test('未成交后撤销走真实 IPC：order open → cancel → canceled', async () => {
  const { session, filePath } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain, mainFrame } = setup(session);
  try {
    const submitted = await ipcMain.invoke(
      IPC_CHANNELS.tradeIntentSubmit,
      createEvent(mainFrame),
      intent({ order_type: 'limit', limit_price: '90000.00' }),
    );
    assert.equal(submitted.state, 'open');
    const canceled = await ipcMain.invoke(
      IPC_CHANNELS.tradeIntentCancel,
      createEvent(mainFrame),
      { client_intent_id: submitted.client_intent_id },
    );
    assert.equal(canceled.state, 'canceled');
    const snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
    assert.equal(snapshot.orders[0].state, 'canceled');
    assert.equal(snapshot.positions.length, 0);
    const auditDb = new SqliteDriver({ filePath });
    auditDb.open();
    try {
      // #208：宿主为两次手动 IPC 各生成真实请求标识，提交 / 撤单各落一条审计；
      // 请求标识不得回填成实体 ID（原「不得把实体 ID 填成请求 ID」语义保留）。
      const events = auditDb.all(
        `SELECT action, entity_type, entity_id, request_id, payload FROM audit_events
           ORDER BY julianday(occurred_at) ASC, rowid ASC`,
      );
      assert.equal(events.length, 2, '提交 + 撤单各一条审计');
      assert.deepEqual(events.map(event => event.action).sort(),
        ['order.cancel', 'order_intent.submit']);
      const submitEvent = events.find(event => event.action === 'order_intent.submit');
      const cancelEvent = events.find(event => event.action === 'order.cancel');
      assert.equal(submitEvent.entity_type, 'order_intent');
      assert.equal(submitEvent.entity_id, submitted.client_intent_id);
      assert.equal(cancelEvent.entity_type, 'order');
      assert.equal(cancelEvent.entity_id, snapshot.orders[0].client_order_id);
      for (const event of events) {
        assert.match(event.request_id, /^req_manual:/, '请求标识必须是宿主生成的 req_manual:<…>');
        assert.notEqual(event.request_id, event.entity_id, '不得把实体 ID 填成请求 ID');
        assert.equal(JSON.parse(event.payload).request_id_kind, 'request');
      }
      assert.notEqual(events[0].request_id, events[1].request_id,
        '两次独立 IPC 调用各自生成不同请求标识');
    } finally {
      auditDb.close();
    }
  } finally {
    session.close();
  }
});
test('参数白名单是精确集合：未知字段 / 非十进制数量 / 路径形态一律 ipc_bad_args', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain, mainFrame } = setup(session);
  try {
    const cases = [
      intent({ client_intent_id: 'intent_from_renderer' }),
      intent({ quantity: '1e-3' }),
      intent({ quantity: '-1' }),
      intent({ order_type: 'limit' }),
      intent({ order_type: 'market', limit_price: '90000.00' }),
      intent({ inst_id: '../../etc/passwd' }),
      intent({ extra: true }),
      { not: 'an object' },
    ];
    for (const payload of cases) {
      await assert.rejects(
        () => ipcMain.invoke(IPC_CHANNELS.tradeIntentSubmit, createEvent(mainFrame), payload),
        error => error.code === 'ipc_bad_args',
        `应拒绝：${JSON.stringify(payload)}`,
      );
    }
    await assert.rejects(
      () =>
        ipcMain.invoke(IPC_CHANNELS.tradeIntentSubmit, createEvent(mainFrame), intent(), intent()),
      error => error.code === 'ipc_bad_args',
      '多参数必须被拒',
    );
  } finally {
    session.close();
  }
});
test('重复撤销已撤委托走真实 IPC：trade_state_conflict', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain, mainFrame } = setup(session);
  try {
    const submitted = await ipcMain.invoke(
      IPC_CHANNELS.tradeIntentSubmit,
      createEvent(mainFrame),
      intent({ order_type: 'limit', limit_price: '90000.00' }),
    );
    const cancelArgs = [{ client_intent_id: submitted.client_intent_id }];
    await ipcMain.invoke(IPC_CHANNELS.tradeIntentCancel, createEvent(mainFrame), ...cancelArgs);
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.tradeIntentCancel, createEvent(mainFrame), ...cancelArgs),
      error => error.code === 'trade_state_conflict',
    );
  } finally {
    session.close();
  }
});

test('新沙盘账户自动初始化固定授权，未注册账户也可以手动交易', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_first_use');
  const { ipcMain, mainFrame } = setup(session);
  try {
    const snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
    assert.equal(snapshot.account_id, 'acct_sandbox_first_use');
    assert.equal(snapshot.consistency_ok, true);
    const submitted = await ipcMain.invoke(IPC_CHANNELS.tradeIntentSubmit, createEvent(mainFrame),
      intent({ account_id: 'acct_sandbox_first_use' }));
    assert.equal(submitted.state, 'filled');
  } finally {
    session.close();
  }
});

test('产品授权和现货做空领域码以固定短句穿过真实 IPC 边界', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain, mainFrame } = setup(session);
  try {
    await assert.rejects(() => ipcMain.invoke(IPC_CHANNELS.tradeIntentSubmit, createEvent(mainFrame), intent({ side: 'sell' })),
      error => error.code === 'short_not_supported' && error.message === 'short_not_supported: 现货不支持做空');
  } finally {
    session.close();
  }

  const { ipcMain: unauthorizedIpc, mainFrame: unauthorizedFrame } = setup({
    snapshot: () => { throw new Error('unused'); },
    submitIntent: () => { throw new TradeError('product_unauthorized', 'sensitive detail must not cross IPC'); },
    cancelIntent: () => { throw new Error('unused'); },
    closePosition: () => { throw new Error('unused'); },
  });
  await assert.rejects(() => unauthorizedIpc.invoke(IPC_CHANNELS.tradeIntentSubmit,
    createEvent(unauthorizedFrame), intent()), error =>
    error.code === 'product_unauthorized' && error.message === 'product_unauthorized: 目标产品未获准新增风险');
});

test('固定授权缺行由交易快照一致性报告显式暴露', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_missing_grant');
  const { ipcMain, mainFrame } = setup(session);
  try {
    session.repository.upsertTradingAccount(session.scope, {
      display_name: '测试沙盘账户', venue: 'sandbox_sim', connection_state: 'connected',
      base_currency: 'USDT', created_at: '2026-12-10T00:00:00Z', updated_at: '2026-12-10T00:00:00Z',
    });
    session.repository.setInstrumentAuthorization(session.scope, 'BTC', 'spot', false, '2026-12-10T00:00:00Z');
    const snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
    assert.equal(snapshot.consistency_ok, false);
    assert.ok(snapshot.consistency_issues.some(issue => issue.includes('instrument_authorization_fixed_missing') && issue.includes('BTC:spot')));
  } finally {
    session.close();
  }
});

test('sender 不在白名单：四个通道都回 ipc_forbidden', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain } = setup(session);
  try {
    const foreign = createFrame('file:///tmp/evil.html');
    const calls = [
      [IPC_CHANNELS.tradeSnapshot, []],
      [IPC_CHANNELS.tradeIntentSubmit, [intent()]],
      [IPC_CHANNELS.tradeIntentCancel, [{ client_intent_id: 'intent_x' }]],
      [IPC_CHANNELS.tradePositionClose, [{ position_id: 'pos-x' }]],
    ];
    for (const [channel, args] of calls) {
      await assert.rejects(
        () => ipcMain.invoke(channel, createEvent(foreign), ...args),
        error => error.code === 'ipc_forbidden',
      );
    }
  } finally {
    session.close();
  }
});
test('demo / live 写通道回 trade_mode_not_executable；不一致的 mode/account 回 trade_scope_violation', async () => {
  for (const mode of ['demo', 'live']) {
    const accountId = `acct_${mode}_ipc`;
    const { session } = makeSession(mode, accountId);
    const { ipcMain, mainFrame } = setup(session);
    try {
      const snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
      assert.equal(snapshot.executable, false);
      assert.equal(snapshot.connection_state, 'disabled');
      assert.ok(snapshot.execution_label.includes('仅展示'));
      await assert.rejects(
        () =>
          ipcMain.invoke(
            IPC_CHANNELS.tradeIntentSubmit,
            createEvent(mainFrame),
            intent({ mode, account_id: accountId }),
          ),
        error => error.code === 'trade_mode_not_executable',
        `${mode} 不得静默回退到 sandbox`,
      );
      await assert.rejects(
        () =>
          ipcMain.invoke(
            IPC_CHANNELS.tradeIntentSubmit,
            createEvent(mainFrame),
            intent({ mode: 'sandbox', account_id: 'acct_other_namespace' }),
          ),
        error => error.code === 'trade_scope_violation',
      );
    } finally {
      session.close();
    }
  }
});
test('consistency_ok=false 时仍返回完整字段并列出不一致项', async () => {
  const { session } = makeSession('sandbox', 'acct_sandbox_ipc');
  const { ipcMain, mainFrame } = setup(session);
  try {
    const repository = session.repository;
    repository.upsertPosition(session.scope, {
      mode: 'sandbox',
      account_id: 'acct_sandbox_ipc',
      position_id: 'pos-broken-0001',
      instId: 'ETH-USDT',
      base_ccy: 'ETH',
      quote_ccy: 'USDT',
      ownership: 'strategy',
      direction: 'long',
      state: 'open',
      quantity: '0.01000000',
      average_entry_price: '3000.00000000',
      realized_pnl: '0.00000000',
      margin: '1.00000000',
      leverage: '1.00000000',
      opened_at: '2026-12-08T00:00:00Z',
      updated_at: '2026-12-08T00:00:00Z',
    });
    const snapshot = await ipcMain.invoke(IPC_CHANNELS.tradeSnapshot, createEvent(mainFrame));
    assert.equal(snapshot.consistency_ok, false);
    assert.ok(snapshot.consistency_issues.length > 0);
    assert.equal(snapshot.positions.length, 1, '不一致时仍返回完整持仓字段');
    assert.equal(snapshot.orders.length, 0);
    assert.equal(typeof snapshot.budget.reserved_margin, 'string');
  } finally {
    session.close();
  }
});
