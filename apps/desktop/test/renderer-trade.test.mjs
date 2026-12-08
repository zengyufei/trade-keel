import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { createHostApi } from '../dist/preload/host-api.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { createFakeBridge } from './ipc-helpers.mjs';
import { createFakeDom, readProjectFile } from './fake-dom.mjs';

function budget(overrides = {}) {
  return {
    initial_capital: '10000.00',
    capital_base: '10000.00',
    net_deposit: '10000.00',
    day_occupied: '0.00',
    swing_occupied: '0.00',
    high_water: '10000.00',
    reserved_margin: '25.00',
    realized_pnl: '0.00',
    ...overrides,
  };
}

function sandboxSnapshot() {
  return {
    mode: 'sandbox',
    mode_label: '沙盘',
    mode_description: '本地模拟撮合',
    account_id: 'acct_issue_30',
    account_display_name: '手动模拟账户',
    venue: 'sandbox_sim',
    connection_state: 'offline_sample',
    connection_label: '离线样本（不可交易连接）',
    executable: true,
    execution_label: '本地模拟执行入口（仅沙盘）',
    namespace: 'sandbox/acct_issue_30',
    updated_at: '2026-12-08T02:00:00.000Z',
    positions: [
      {
        position_id: 'pos-manual-1',
        inst_id: 'BTC-USDT',
        direction: 'long',
        state: 'open',
        quantity: '0.010',
        average_entry_price: '100000.00',
        margin: '25.00',
        source: 'manual_sandbox',
        source_label: '手动（沙盘）',
        strategy_known: false,
        strategy_id: null,
        strategy_label: '归属未知（未标注策略）',
        auto_managed: false,
        auto_managed_label: '关',
        protection_status: 'unknown',
        protection_label: '未知 / 未确认',
        protection_detail: '沙盘无交易所保护单，保护状态未知。',
      },
    ],
    orders: [
      {
        client_order_id: 'coid-1',
        client_intent_id: 'intent_sandbox_acct_issue_30_1',
        inst_id: 'BTC-USDT',
        side: 'buy',
        order_type: 'market',
        state: 'filled',
        price: null,
        quantity: '0.010',
        filled_quantity: '0.010',
        average_price: '100000.00',
        fee_total: '0.50',
        currency: 'USDT',
        cancelable: false,
      },
    ],
    budget: budget(),
    halted: false,
    halt_flags: '',
    ledger_entry_count: 3,
    consistency_ok: true,
    consistency_issues: [],
  };
}

function demoSnapshot() {
  return {
    ...sandboxSnapshot(),
    mode: 'demo',
    mode_label: '虚拟盘',
    mode_description: '交易所虚拟盘（本阶段只读展示）',
    account_id: 'acct_demo',
    account_display_name: '虚拟盘账户',
    venue: 'okx',
    connection_state: 'disconnected',
    connection_label: '未连接（只读展示）',
    executable: false,
    execution_label: '仅展示，不提供执行入口',
    namespace: 'demo/acct_demo',
    updated_at: '2026-12-08T02:01:00.000Z',
    positions: [],
    orders: [],
    budget: budget({ reserved_margin: '0.00' }),
    ledger_entry_count: 0,
  };
}

async function renderWith(snapshots) {
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);

  const queue = [...snapshots];
  const bridge = createFakeBridge({
    [IPC_CHANNELS.snapshot]: {
      host_state: 'ready',
      startup_error: null,
      services: [],
      sequence: 1,
      updated_at: '2026-12-08T02:00:00.000Z',
    },
    [IPC_CHANNELS.launchAtLoginGet]: false,
    [IPC_CHANNELS.tradeSnapshot]: () => queue.length > 1 ? queue.shift() : queue[0],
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
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  return { document, bridge };
}

test('沙盘快照渲染模式横幅与持仓四要素（含未知归属与未知保护）', async () => {
  const { document } = await renderWith([sandboxSnapshot()]);

  assert.ok(document.textOf('mode-banner-label').includes('沙盘'));
  assert.ok(document.textOf('mode-banner-label').includes('sandbox'));
  assert.ok(document.textOf('mode-banner-account').includes('手动模拟账户'));
  assert.ok(document.textOf('mode-banner-namespace').includes('sandbox/acct_issue_30'));
  assert.ok(document.textOf('mode-banner-connection').includes('离线样本'));

  const row = document.textOf('position-list');
  assert.ok(row.includes('BTC-USDT'));
  assert.ok(row.includes('来源：手动（沙盘）'));
  assert.ok(row.includes('策略归属：归属未知（未标注策略）'));
  assert.ok(row.includes('自动管理：关'));
  assert.ok(row.includes('保护状态：未知 / 未确认'));
  assert.ok(row.includes('资金占用：25.00'));
  assert.ok(!row.includes('已确认安全'), '未知保护不得显示为已确认安全');

  assert.ok(document.textOf('order-list').includes('BTC-USDT'));
  assert.ok(document.textOf('trade-consistency').includes('一致'));
  assert.ok(document.textOf('trade-message').length >= 0);
});

test('切换到虚拟盘后不残留沙盘的持仓与委托（REQ-T2-19）', async () => {
  const { document } = await renderWith([sandboxSnapshot(), demoSnapshot()]);
  assert.ok(document.textOf('position-list').includes('BTC-USDT'));
  assert.ok(document.textOf('order-list').includes('BTC-USDT'));

  // 切换模式后主进程按新命名空间重读，渲染进程点「刷新」拿到另一份快照。
  document.getElementById('trade-refresh').dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(document.textOf('mode-banner-label').includes('虚拟盘'));
  assert.equal(document.textOf('position-list'), '', '切换模式后持仓不得残留');
  assert.equal(document.textOf('order-list'), '', '切换模式后委托不得残留');
  assert.ok(document.textOf('trade-updated').includes('demo/acct_demo'));
  assert.ok(document.textOf('manual-notice').includes('仅展示'));
});
