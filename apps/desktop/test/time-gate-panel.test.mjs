/**
 * 时间禁入面板的渲染侧测试（#188 / REQ-T2-05 · 切片 B）。
 *
 * 把真实渲染产物（dist/renderer/renderer.js）跑在 fake DOM 上，用宿主替身喂快照与写通道，
 * 逐条覆盖设计契约 §7.2 的 A-01…A-13、A-17 与二次确认 D-01…D-04。
 * 静态扫描（A-14 / A-15 / A-16）在 time-gate-static.test.mjs。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { createFakeDom, readProjectFile } from './fake-dom.mjs';

/* -------------------------------------------------------------------------- */
/* 夹具与替身                                                                  */
/* -------------------------------------------------------------------------- */

function hostSnapshot() {
  return {
    host_state: 'ready',
    startup_error: null,
    services: [],
    sequence: 1,
    updated_at: '2026-12-23T00:00:00.000Z',
  };
}

/** #188 七态夹具（时间禁入只读视图 8 字段；与 output/issue-188/samples 同形，测试内联构造）。 */
const GATE = {
  daily_window: {
    enabled: true,
    blocked: true,
    reason: 'daily_window',
    unlock_at_beijing: '2026-01-13 05:15 +08:00',
    clock_status: 'trusted',
    clock_source: 'synthetic_fixture',
    observed_at: '2026-01-12T20:45:00.000Z',
    domain_code: 'time_window_blocked',
  },
  weekend_lock: {
    enabled: true,
    blocked: true,
    reason: 'weekend_lock',
    unlock_at_beijing: '2026-01-19 00:00 +08:00',
    clock_status: 'trusted',
    clock_source: 'host_synced',
    observed_at: '2026-01-16T21:00:00.000Z',
    domain_code: 'time_window_blocked',
  },
  clock_unavailable: {
    enabled: true,
    blocked: true,
    reason: 'clock_unavailable',
    unlock_at_beijing: null,
    clock_status: 'unavailable',
    clock_source: 'synthetic_fixture',
    observed_at: '2026-01-12T20:45:00.000Z',
    domain_code: 'unknown_state_reconcile_required',
  },
  open: {
    enabled: true,
    blocked: false,
    reason: 'open',
    unlock_at_beijing: null,
    clock_status: 'trusted',
    clock_source: 'host_synced',
    observed_at: '2026-01-12T22:00:00.000Z',
    domain_code: null,
  },
  disabled: {
    enabled: false,
    blocked: false,
    reason: 'disabled',
    unlock_at_beijing: null,
    clock_status: 'trusted',
    clock_source: 'host_synced',
    observed_at: '2026-01-12T22:00:00.000Z',
    domain_code: null,
  },
  unlock_missing: {
    enabled: true,
    blocked: true,
    reason: 'daily_window',
    unlock_at_beijing: null,
    clock_status: 'trusted',
    clock_source: 'synthetic_fixture',
    observed_at: '2026-01-12T20:45:00.000Z',
    domain_code: 'time_window_blocked',
  },
};

function positionView() {
  return {
    position_id: 'pos_issue_188',
    inst_id: 'BTC-USDT',
    direction: 'long',
    state: 'open',
    quantity: '0.001',
    average_entry_price: '100000.00',
    margin: '100.00',
    source: 'manual',
    source_label: '手动',
    strategy_known: true,
    strategy_id: null,
    strategy_label: '手动',
    auto_managed: false,
    auto_managed_label: '关闭',
    protection_status: 'active',
    protection_label: '保护生效',
    protection_detail: '保护单已挂',
  };
}

function orderView() {
  return {
    client_order_id: 'ord_issue_188',
    client_intent_id: 'intent_issue_188',
    inst_id: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'open',
    price: '100000.00',
    quantity: '0.001',
    filled_quantity: '0',
    average_price: null,
    fee_total: '0',
    currency: 'USDT',
    cancelable: true,
  };
}

function tradeSnapshot(gateValue) {
  const snapshot = {
    mode: 'sandbox',
    mode_label: '沙盘',
    mode_description: '本地模拟撮合',
    account_id: 'acct_issue_188',
    account_display_name: '时间禁入样本账户',
    venue: 'sandbox_sim',
    connection_state: 'offline_sample',
    connection_label: '离线样本（不可交易连接）',
    executable: true,
    execution_label: '本地模拟执行入口（仅沙盘）',
    namespace: 'sandbox/acct_issue_188',
    updated_at: '2026-12-24T00:00:00.000Z',
    positions: [positionView()],
    orders: [orderView()],
    budget: {
      initial_capital: '10000.00',
      capital_base: '10000.00',
      net_deposit: '10000.00',
      day_occupied: '0.00',
      swing_occupied: '0.00',
      high_water: '10000.00',
      reserved_margin: '100.00',
      realized_pnl: '0.00',
    },
    halted: false,
    halt_flags: '',
    ledger_entry_count: 1,
    consistency_ok: true,
    consistency_issues: [],
  };
  if (gateValue !== undefined) {
    snapshot.time_gate = gateValue;
  }
  return snapshot;
}

function successResult(request) {
  return {
    action: 'config.change',
    entity_type: 'time_gate',
    entity_id: 'time_gate',
    request_id: request.request_id,
    occurred_at: request.occurred_at,
    actor: request.actor,
    before_state: { enabled: true },
    after_state: { enabled: false },
    payload: {
      source: 'synthetic_fixture',
      observed_at: '2026-01-12T20:45:00.000Z',
      sync_healthy: true,
      offset_ms: null,
    },
  };
}

function createHostApi(options) {
  const api = {
    getSnapshot: async () => hostSnapshot(),
    onSnapshot: () => undefined,
    requestExplicitQuit: () => undefined,
    hideWindow: () => undefined,
    getLaunchAtLogin: async () => false,
    setLaunchAtLogin: async () => false,
    getTradeSnapshot: async () => options.tradeSnapshot,
    submitTradeIntent: async () => ({ client_intent_id: 'intent_x', state: 'rejected', message: '未提交' }),
    cancelTradeIntent: async () => ({ state: 'cancelled', message: '已撤单' }),
    closeTradePosition: async () => ({ state: 'closed', message: '已平仓' }),
    getSignalEvidence: async () => {
      throw new Error('no evidence in this harness');
    },
  };
  if (options.setTradeTimeGate !== undefined) {
    api.setTradeTimeGate = options.setTradeTimeGate;
  }
  return api;
}

const immediateTimeout = (fn) => {
  setImmediate(fn);
  return 0;
};

async function renderPanel(tradeSnapshotValue, options = {}) {
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);
  const api = createHostApi({ tradeSnapshot: tradeSnapshotValue, ...options });
  const context = vm.createContext({
    window: { tradeKeelHost: api },
    document,
    console,
    setTimeout: options.immediateTimeout === true ? immediateTimeout : setTimeout,
    clearTimeout,
    Promise,
    URL,
  });
  vm.runInContext(bundle, context, { filename: 'renderer.js' });
  return { document, api };
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function renderGate(gateValue, options = {}) {
  const { document } = await renderPanel(tradeSnapshot(gateValue), options);
  await settle();
  return document;
}

/* -------------------------------------------------------------------------- */
/* DOM 读取小工具                                                              */
/* -------------------------------------------------------------------------- */

function walk(node, seen) {
  if (node === null || typeof node !== 'object' || seen.has(node)) {
    return [];
  }
  seen.add(node);
  const collected = [node];
  for (const child of node.childNodes ?? []) {
    collected.push(...walk(child, seen));
  }
  return collected;
}

function panelElements(document) {
  return walk(document.getElementById('time-gate-host'), new Set());
}

function panelText(document) {
  return panelElements(document)
    .map(element => element.textContent ?? '')
    .join('\n');
}

function panelButtons(document) {
  return panelElements(document).filter(element => element.tagName === 'button');
}

function buttonByText(document, text) {
  return panelButtons(document).find(button => button.textContent === text);
}

function dialogOf(document) {
  return panelElements(document).find(element => element.dataset?.timeGateDialog === 'true');
}

function dialogBoxOf(document) {
  return walk(dialogOf(document), new Set()).find(element => element.id === 'time-gate-dialog-box');
}

function attr(element, name) {
  if (element === null || element === undefined) {
    return undefined;
  }
  const value = element[name];
  if (value !== undefined) {
    return value;
  }
  return typeof element.getAttribute === 'function' ? element.getAttribute(name) : undefined;
}

function timeGateScopeText(document) {
  return [
    document.getElementById('time-gate-status'),
    document.getElementById('time-gate-host'),
    document.getElementById('manual-time-gate-note'),
    document.getElementById('position-time-gate-note'),
    document.getElementById('order-time-gate-note'),
  ]
    .map(element => element.textContent ?? '')
    .join('\n');
}

const TIME_WORDS = ['剩余', '倒计时', '分钟后', '秒前'];
const ACTION_WORDS = ['买入', '卖出', '立即开仓', '建议', '推荐'];

/* -------------------------------------------------------------------------- */
/* A-01 … A-07：七态文案与结构                                                 */
/* -------------------------------------------------------------------------- */

test('A-01：每日禁入窗口（daily_window）文案、徽章、解锁时间与边界说明齐全', async () => {
  const document = await renderGate(GATE.daily_window);
  const text = panelText(document);

  for (const expected of [
    '每日禁入窗口内',
    '暂不可新增风险',
    '预计解锁：2026-01-13 05:15（北京时间 UTC+08:00）',
    'time_window_blocked',
    '减仓 / 平仓 / 撤单不受影响',
    '配置：启用',
    '时钟：可信',
    '固定样本时钟（synthetic_fixture）',
    '观测时刻：2026-01-12T20:45:00.000Z（UTC）',
  ]) {
    assert.ok(text.includes(expected), `A-01 缺少「${expected}」`);
  }

  const container = panelElements(document).find(element => element.dataset?.tone !== undefined);
  assert.equal(container.dataset.tone, 'blocked');
  const badge = panelElements(document).find(element => element.dataset?.state === 'waiting');
  assert.ok(badge && badge.textContent.includes('■') && badge.textContent.includes('暂不可新增风险'));
  assert.ok(!text.includes('预计解锁：不适用'));
});

test('A-02：周末锁定（weekend_lock）文案与解锁时间', async () => {
  const document = await renderGate(GATE.weekend_lock);
  const text = panelText(document);
  assert.ok(text.includes('周末锁定'));
  assert.ok(text.includes('预计解锁：2026-01-19 00:00（北京时间 UTC+08:00）'));
  assert.ok(text.includes('宿主同步时钟（host_synced）'));
});

test('A-03：时钟不可信（clock_unavailable）按 fail closed，不显示解锁时间', async () => {
  const document = await renderGate(GATE.clock_unavailable);
  const text = panelText(document);

  for (const expected of [
    '时钟不可信',
    '状态未知',
    '按 fail closed 处理',
    'unknown_state_reconcile_required',
    '预计解锁时间不可用（时钟不可信，不做推测）',
  ]) {
    assert.ok(text.includes(expected), `A-03 缺少「${expected}」`);
  }
  assert.ok(!text.includes('预计解锁：'), 'A-03 不得出现「预计解锁：」');
  const container = panelElements(document).find(element => element.dataset?.tone !== undefined);
  assert.equal(container.dataset.tone, 'unknown');
  assert.ok(panelElements(document).some(element => element.dataset?.state === 'rejected'));
});

test('A-04：开放（open）无阻断徽章；新增风险入口不被时间禁入禁用', async () => {
  const document = await renderGate(GATE.open);
  const text = panelText(document);
  assert.ok(text.includes('开放'));
  assert.ok(!text.includes('暂不可新增风险'), 'A-04 不得出现「暂不可新增风险」');
  assert.ok(!text.includes('预计解锁'), 'open 态不渲染解锁行');

  const manualSubmit = document.getElementById('manual-submit');
  assert.equal(manualSubmit.disabled, false);
  assert.equal(attr(manualSubmit, 'aria-describedby'), '');
  assert.equal(document.getElementById('manual-time-gate-note').hidden, true);
});

test('A-05：已关闭（disabled）不渲染关闭按钮，说明重新启用不在本票范围', async () => {
  const document = await renderGate(GATE.disabled);
  const text = panelText(document);
  assert.ok(text.includes('已关闭（显式配置）'));
  assert.ok(text.includes('直到显式重新启用'));
  assert.ok(!text.includes('暂不可新增风险'));
  assert.ok(!text.includes('关闭时间禁入'), 'A-05 不得出现「关闭时间禁入」按钮');
  assert.equal(buttonByText(document, '关闭时间禁入'), undefined);
  // 已关闭不是阻断：新增风险入口不被禁用。
  assert.equal(document.getElementById('manual-submit').disabled, false);
});

test('A-06：快照缺 time_gate 字段按不可用 + fail closed；关闭按钮 disabled 且有 aria-describedby', async () => {
  const document = await renderGate(undefined);
  const text = panelText(document);
  assert.ok(text.includes('不可用（快照未提供）'));
  assert.ok(text.includes('fail closed'));
  assert.ok(!text.includes('预计解锁'), 'A-06 不得出现任何解锁时间');
  assert.ok(!text.includes('时间禁入：'));

  const button = buttonByText(document, '关闭时间禁入');
  assert.ok(button, 'A-06 关闭按钮必须保留可见且禁用');
  assert.equal(button.disabled, true);
  assert.equal(attr(button, 'aria-describedby'), 'time-gate-disable-note');
  assert.ok(text.includes('状态不可用，暂不可变更配置。'));

  // 降级 fail closed：新增风险入口保留阻断。
  const manualSubmit = document.getElementById('manual-submit');
  assert.equal(manualSubmit.disabled, true);
  assert.equal(attr(manualSubmit, 'aria-describedby'), 'manual-time-gate-note');
  assert.ok(
    document.getElementById('manual-time-gate-note').textContent.includes(
      '时间禁入中，暂不可新增风险（减仓 / 平仓 / 撤单不受影响）',
    ),
  );
});

test('A-07：blocked 但解锁时间缺失 → 固定文案，不显示 0 / -- / 空串', async () => {
  const document = await renderGate(GATE.unlock_missing);
  const text = panelText(document);
  assert.ok(text.includes('预计解锁时间不可用（后端未给出）'));
  assert.ok(!text.includes('倒计时'));
  assert.ok(!text.includes('剩余'));
  const missing = panelElements(document).find(element => element.dataset?.missing === 'true');
  assert.ok(missing, '缺失解锁时间必须有缺项标记');
  assert.equal(missing.textContent, '预计解锁时间不可用（后端未给出）');
});

test('字段映射：未知时钟来源原样 + （未登记来源）；观测时刻与来源缺失写「未提供」', async () => {
  const document = await renderGate({
    ...GATE.daily_window,
    clock_source: 'mystery_clock',
    observed_at: null,
  });
  const text = panelText(document);
  assert.ok(text.includes('mystery_clock（未登记来源）'));
  assert.ok(text.includes('观测时刻：未提供'));
});

test('字段映射：clock_source=null → 「来源：未提供」；domain_code=null 不渲染原因码行', async () => {
  const document = await renderGate({
    ...GATE.clock_unavailable,
    clock_source: null,
    domain_code: null,
  });
  const text = panelText(document);
  assert.ok(text.includes('来源：未提供'));
  assert.ok(!text.includes('原因码'));
});

test('字段矛盾：blocked=true 且 reason=open → 降级为状态不可用 + 内部一致性提示', async () => {
  const document = await renderGate({ ...GATE.open, blocked: true });
  const text = panelText(document);
  assert.ok(text.includes('不可用（字段不一致）'));
  assert.ok(text.includes('状态字段不一致'));
  assert.ok(text.includes('按不可用处理'));
  assert.ok(text.includes('按 fail closed 处理'));
  const container = panelElements(document).find(element => element.dataset?.tone !== undefined);
  assert.equal(container.dataset.tone, 'unknown');
  assert.equal(document.getElementById('manual-submit').disabled, true);
});

test('未知 reason：原文照显并按状态不可用处理', async () => {
  const document = await renderGate({ ...GATE.daily_window, reason: 'brand_new_reason' });
  const text = panelText(document);
  assert.ok(text.includes('brand_new_reason'));
  assert.ok(text.includes('不可用'));
  assert.ok(text.includes('fail closed'));
});

/* -------------------------------------------------------------------------- */
/* A-08 / A-09：渲染区不出现倒计时/相对时间与行动/推荐措辞                      */
/* -------------------------------------------------------------------------- */

test('A-08：七态渲染区均无倒计时 / 相对时间词（剩余 / 倒计时 / 分钟后 / 秒前）', async () => {
  const states = [
    GATE.daily_window,
    GATE.weekend_lock,
    GATE.clock_unavailable,
    GATE.open,
    GATE.disabled,
    undefined,
    GATE.unlock_missing,
  ];
  for (const state of states) {
    const document = await renderGate(state);
    const text = timeGateScopeText(document);
    for (const word of TIME_WORDS) {
      assert.ok(!text.includes(word), `A-08 渲染区不得出现「${word}」（state=${state?.reason ?? 'missing'}）`);
    }
  }
});

test('A-09：界面区不出现「买入 / 卖出 / 立即开仓 / 建议 / 推荐」', async () => {
  const states = [GATE.daily_window, GATE.weekend_lock, GATE.clock_unavailable, GATE.open, GATE.disabled, undefined];
  for (const state of states) {
    const document = await renderGate(state);
    const pageText = document.allText();
    for (const word of ACTION_WORDS) {
      assert.ok(!pageText.includes(word), `A-09 界面区不得出现「${word}」`);
    }
    const scopeText = timeGateScopeText(document);
    for (const word of ACTION_WORDS) {
      assert.ok(!scopeText.includes(word), `A-09 时间禁入区不得出现「${word}」`);
    }
  }
});

/* -------------------------------------------------------------------------- */
/* 加载态 / 错误态 / 写通道缺失                                                 */
/* -------------------------------------------------------------------------- */

test('加载态：读取快照前显示「正在读取时间禁入状态…」且面板 aria-busy=true', async () => {
  const { document } = await renderPanel(tradeSnapshot(GATE.daily_window));
  // bootstrap() 同步渲染 loading，promise 落定前应处于 loading。
  assert.ok(document.textOf('time-gate-status').includes('正在读取时间禁入状态…'));
  assert.equal(attr(document.getElementById('time-gate-panel'), 'aria-busy'), 'true');

  await settle();
  assert.equal(document.textOf('time-gate-status'), '');
  assert.equal(attr(document.getElementById('time-gate-panel'), 'aria-busy'), 'false');
  assert.ok(panelText(document).includes('每日禁入窗口内'));
});

test('错误态：读取失败显示稳定码 + 重试；重试成功后正常渲染', async () => {
  let attempts = 0;
  const options = {
    immediateTimeout: true,
    tradeSnapshot: tradeSnapshot(GATE.daily_window),
  };
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);
  const api = createHostApi(options);
  api.getTradeSnapshot = async () => {
    attempts += 1;
    if (attempts <= 4) {
      const error = new Error('ipc_internal: 宿主内部错误');
      error.code = 'ipc_internal';
      throw error;
    }
    return tradeSnapshot(GATE.daily_window);
  };
  const context = vm.createContext({
    window: { tradeKeelHost: api },
    document,
    console,
    setTimeout: immediateTimeout,
    clearTimeout,
    Promise,
    URL,
  });
  vm.runInContext(bundle, context, { filename: 'renderer.js' });
  await settle(24);

  const status = document.getElementById('time-gate-status');
  assert.ok(status.textContent.includes('时间禁入状态读取失败：ipc_internal'));
  const retry = walk(status, new Set()).find(element => element.tagName === 'button');
  assert.ok(retry, '错误态必须有重试按钮');

  retry.dispatch('click');
  await settle(24);
  assert.ok(panelText(document).includes('每日禁入窗口内'));
  assert.equal(document.getElementById('manual-submit').disabled, true);
});

test('宿主未提供 setTradeTimeGate：按不可用降级，关闭入口禁用并给说明（不抛异常）', async () => {
  const document = await renderGate(GATE.daily_window);
  const button = buttonByText(document, '关闭时间禁入');
  assert.ok(button);
  assert.equal(button.disabled, true);
  assert.equal(attr(button, 'aria-describedby'), 'time-gate-disable-note');
  assert.ok(panelText(document).includes('宿主未提供关闭通道，暂不可变更配置。'));

  // 即使强行触发点击，也不得发起任何提交或抛未捕获异常。
  button.dispatch('click');
  await settle();
  assert.equal(dialogOf(document), undefined, '降级态不得打开确认对话框');
});

/* -------------------------------------------------------------------------- */
/* 新增风险入口联动（消费 blocked，不重新判定）                                 */
/* -------------------------------------------------------------------------- */

test('blocked=true：提交委托禁用且 aria-describedby 指向固定说明；减仓 / 平仓 / 撤单不禁用', async () => {
  const document = await renderGate(GATE.daily_window);
  const manualSubmit = document.getElementById('manual-submit');
  assert.equal(manualSubmit.disabled, true);
  assert.equal(attr(manualSubmit, 'aria-describedby'), 'manual-time-gate-note');
  const note = document.getElementById('manual-time-gate-note');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, '时间禁入中，暂不可新增风险（减仓 / 平仓 / 撤单不受影响）');

  const positionButtons = walk(document.getElementById('position-list'), new Set()).filter(
    element => element.tagName === 'button',
  );
  assert.deepEqual(positionButtons.map(button => button.textContent), ['减半', '全平']);
  for (const button of positionButtons) {
    assert.notEqual(button.disabled, true, '减仓 / 平仓不得因时间禁入禁用');
  }
  const orderButtons = walk(document.getElementById('order-list'), new Set()).filter(
    element => element.tagName === 'button',
  );
  assert.deepEqual(orderButtons.map(button => button.textContent), ['撤单']);
  assert.notEqual(orderButtons[0].disabled, true, '撤单不得因时间禁入禁用');

  assert.equal(document.getElementById('position-time-gate-note').hidden, false);
  assert.ok(document.getElementById('position-time-gate-note').textContent.includes('不受时间禁入影响'));
  assert.equal(document.getElementById('order-time-gate-note').hidden, false);
  assert.ok(document.getElementById('order-time-gate-note').textContent.includes('不受时间禁入影响'));
});

test('clock_status=unavailable 时新增风险入口也按 fail closed 禁用', async () => {
  const document = await renderGate(GATE.clock_unavailable);
  assert.equal(document.getElementById('manual-submit').disabled, true);
});

/* -------------------------------------------------------------------------- */
/* D-01 … D-04：二次确认交互                                                    */
/* -------------------------------------------------------------------------- */

test('D-01 / A-10：点击只开对话框；标题、三条影响说明、审计说明齐全；默认焦点在取消', async () => {
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async (request) => successResult(request),
  });
  const trigger = buttonByText(document, '关闭时间禁入');
  assert.ok(trigger);
  assert.equal(trigger.disabled, false);

  trigger.dispatch('click');
  await settle();
  const dialog = dialogOf(document);
  assert.ok(dialog, '点击后必须打开确认对话框');
  assert.equal(attr(dialog, 'role'), 'dialog');
  assert.equal(attr(dialog, 'aria-modal'), 'true');
  assert.equal(attr(dialog, 'aria-labelledby'), 'time-gate-dialog-title');

  const text = dialog.textContent;
  for (const expected of [
    '关闭时间禁入',
    '当前状态：每日禁入窗口内 · 预计解锁 2026-01-13 05:15（北京时间 UTC+08:00）',
    '关闭后时间禁入不再阻止新增风险，直到显式重新启用；这是持久配置，不是本次会话开关。',
    '关闭不改变其他风险约束：额度、预算、白名单、停机、策略规则仍照常生效，本操作不提供绕过它们的入口。',
    '关闭不阻止减仓 / 平仓 / 撤单，也不影响已有持仓的保护与退出。',
    '本次变更会写入一条 config.change 审计（操作人、时间、请求 ID、前后状态）。',
  ]) {
    assert.ok(text.includes(expected), `A-10 对话框缺少「${expected}」`);
  }

  const cancel = buttonByText(document, '取消');
  const confirm = buttonByText(document, '确认关闭');
  assert.ok(cancel && confirm, '对话框必须有「取消」「确认关闭」两个按钮');
  assert.equal(cancel.dataset.timeGateFocus, 'true', '默认焦点必须在「取消」');
  assert.notEqual(confirm.dataset.timeGateFocus, 'true', '「确认关闭」不是默认焦点');
  assert.notEqual(confirm.className, 'primary', '确认按钮不是主色实心按钮');
});

test('A-10：open 态摘要写「预计解锁：不适用（当前不在禁入窗口）」', async () => {
  const document = await renderGate(GATE.open, {
    setTradeTimeGate: async (request) => successResult(request),
  });
  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  assert.ok(dialogOf(document).textContent.includes('预计解锁：不适用（当前不在禁入窗口）'));
});

test('D-01 / A-17：Esc 取消、遮罩点击取消、Tab 焦点循环；关闭后焦点回到触发按钮', async () => {
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async (request) => successResult(request),
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  let dialog = dialogOf(document);
  let cancel = buttonByText(document, '取消');
  let confirm = buttonByText(document, '确认关闭');
  assert.equal(cancel.dataset.timeGateFocus, 'true');

  // Tab 焦点循环：取消 → 确认关闭 → 取消。
  dialog.dispatch('keydown', { key: 'Tab' });
  assert.equal(buttonByText(document, '确认关闭').dataset.timeGateFocus, 'true');
  assert.equal(buttonByText(document, '取消').dataset.timeGateFocus, 'false');
  dialog.dispatch('keydown', { key: 'Tab' });
  assert.equal(buttonByText(document, '取消').dataset.timeGateFocus, 'true');

  // Esc 取消 → 对话框关闭，焦点回到触发按钮。
  dialog = dialogOf(document);
  dialog.dispatch('keydown', { key: 'Escape' });
  await settle();
  assert.equal(dialogOf(document), undefined, 'Esc 必须关闭对话框');
  const trigger = buttonByText(document, '关闭时间禁入');
  assert.equal(trigger.dataset.timeGateFocus, 'true', '关闭后焦点必须回到触发按钮');

  // 遮罩点击同样取消。
  trigger.dispatch('click');
  await settle();
  dialog = dialogOf(document);
  const backdrop = walk(dialog, new Set()).find(element => element.className === 'time-gate__backdrop');
  assert.ok(backdrop, '对话框必须有遮罩层');
  backdrop.dispatch('click');
  await settle();
  assert.equal(dialogOf(document), undefined, '点击遮罩必须取消');
  assert.equal(buttonByText(document, '关闭时间禁入').dataset.timeGateFocus, 'true');
});

test('D-02 / A-11：提交中两个按钮禁用、文案「提交中…」、对话框保持打开、只提交一次', async () => {
  const calls = [];
  let resolveWrite;
  const pending = new Promise((resolve) => {
    resolveWrite = resolve;
  });
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: (request) => {
      calls.push(request);
      return pending;
    },
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  const dialog = dialogOf(document);
  assert.ok(dialog, '提交中对话框必须保持打开');
  assert.equal(dialog.dataset.phase, 'submitting');
  const buttons = walk(dialog, new Set()).filter(element => element.tagName === 'button');
  assert.equal(buttons.length, 2, '对话框内只有「取消」「提交中…」两个按钮');
  for (const button of buttons) {
    assert.equal(button.disabled, true, `提交中按钮必须禁用：${button.textContent}`);
  }
  assert.equal(buttons[0].textContent, '取消');
  assert.equal(buttons[1].textContent, '提交中…');
  assert.equal(calls.length, 1, 'A-11 一次确认只允许一次提交');

  // 提交未落定时再次触发确认，也不得发起第二次提交。
  buttonByText(document, '提交中…').dispatch('click');
  await settle();
  assert.equal(calls.length, 1, 'A-11 提交计数必须保持 1');

  // 载荷按冻结形状：enabled=false + 逻辑 actor + 短 request_id + RFC3339 occurred_at + evidence。
  const request = calls[0];
  assert.equal(request.enabled, false);
  assert.equal(typeof request.actor, 'string');
  assert.ok(request.actor.length > 0 && !request.actor.includes('/'));
  assert.match(request.request_id, /^[A-Za-z0-9_.:-]{1,120}$/);
  assert.match(request.occurred_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
  assert.deepEqual(JSON.parse(JSON.stringify(request.evidence)), {
    source: 'synthetic_fixture',
    observed_at: '2026-01-12T20:45:00.000Z',
    sync_healthy: true,
    offset_ms: null,
  });

  resolveWrite(successResult(request));
  await settle();
  assert.equal(dialogOf(document), undefined, '成功后对话框关闭');
});

test('D-03 / A-12：成功后关闭对话框，显示审计结果卡与权威提示，关闭入口在快照更新前禁用', async () => {
  let refreshCount = 0;
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async (request) => {
      refreshCount += 1;
      return {
        ...successResult(request),
        actor: 'desktop_ui',
        request_id: 'req_tg_0001',
        occurred_at: '2026-12-24T10:00:00.000Z',
        payload: { source: 'host_synced', observed_at: null, sync_healthy: true, offset_ms: null },
      };
    },
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  assert.equal(refreshCount, 1);
  assert.equal(dialogOf(document), undefined, '成功后对话框关闭');

  const text = panelText(document);
  for (const expected of [
    '审计结果',
    'config.change',
    'time_gate',
    'desktop_ui',
    'req_tg_0001',
    '2026-12-24T10:00:00.000Z（UTC）',
    'before_state.enabled=true → after_state.enabled=false',
    'source=host_synced',
    'observed_at=未提供',
    'sync_healthy=true',
    'offset_ms=未提供',
    '时间禁入已关闭，等待下一次快照更新状态。',
    '状态以服务端为准，下一次快照后刷新',
  ]) {
    assert.ok(text.includes(expected), `A-12 缺少「${expected}」`);
  }

  // 界面不本地改写 enabled：状态区仍显示快照里的「配置：启用」。
  assert.ok(text.includes('配置：启用'));
  assert.ok(text.includes('每日禁入窗口内'));

  // 关闭入口在快照更新前禁用，并给出旁注。
  const trigger = buttonByText(document, '关闭时间禁入');
  assert.ok(trigger);
  assert.equal(trigger.disabled, true, 'A-12 快照更新前关闭入口必须禁用');
  assert.equal(attr(trigger, 'aria-describedby'), 'time-gate-disable-note');
  assert.ok(text.includes('已提交关闭，等待下一次快照更新状态；快照未更新前不可再次变更配置。'));

  // 强制点击禁用的入口也不得再次打开对话框。
  trigger.dispatch('click');
  await settle();
  assert.equal(dialogOf(document), undefined);
});

test('A-12：快照更新后关闭入口按新快照恢复（disabled 态改显示说明，无按钮）', async () => {
  let current = tradeSnapshot(GATE.daily_window);
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);
  const api = createHostApi({
    getTradeSnapshot: undefined,
    setTradeTimeGate: async (request) => successResult(request),
  });
  api.getTradeSnapshot = async () => current;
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
  await settle();

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();
  assert.equal(buttonByText(document, '关闭时间禁入').disabled, true);

  // 下一次快照：后端已关闭 → 入口不再渲染按钮，改为说明。
  current = tradeSnapshot(GATE.disabled);
  document.getElementById('trade-refresh').dispatch('click');
  await settle();
  assert.equal(buttonByText(document, '关闭时间禁入'), undefined);
  assert.ok(panelText(document).includes('已关闭（显式配置）'));
  assert.ok(panelText(document).includes('重新启用由后端配置流程处理，不在本票范围。'));
});

test('D-04 / A-13：失败时对话框保持打开，内联错误含稳定码与「操作未提交」，状态徽章仍为启用', async () => {
  const calls = [];
  let failNext = true;
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async (request) => {
      calls.push(request);
      if (failNext) {
        failNext = false;
        const error = new Error('ipc_internal: 宿主内部错误');
        error.name = 'IpcBoundaryError';
        error.code = 'ipc_internal';
        throw error;
      }
      return successResult(request);
    },
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  const dialog = dialogOf(document);
  assert.ok(dialog, 'D-04 失败后对话框必须保持打开');
  assert.equal(dialog.dataset.phase, 'failed');

  const alert = walk(dialog, new Set()).find(element => attr(element, 'role') === 'alert');
  assert.ok(alert, '失败必须显示 role="alert" 内联错误');
  assert.ok(alert.textContent.includes('ipc_internal'));
  assert.ok(alert.textContent.includes('内部错误，操作未提交'));
  assert.ok(alert.textContent.includes('时间禁入仍为启用状态'));

  // 状态与文案不变：仍显示启用。
  const panel = panelText(document);
  assert.ok(panel.includes('配置：启用'));
  assert.ok(panel.includes('每日禁入窗口内'));
  assert.equal(panelElements(document).filter(element => element.dataset?.state === 'waiting').length >= 1, true);

  // 失败态按钮为「重试」「取消」。
  const buttons = panelButtons(document);
  assert.ok(buttons.some(button => button.textContent === '重试'));
  assert.ok(buttons.some(button => button.textContent === '取消'));

  // 重试复用同一 request_id（后端按 request_id 幂等），成功后对话框关闭。
  buttonByText(document, '重试').dispatch('click');
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].request_id, calls[0].request_id, '重试必须复用同一 request_id');
  assert.equal(dialogOf(document), undefined, '重试成功后对话框关闭');
  assert.ok(panelText(document).includes('审计结果'));
});

test('D-04：真实 preload 链路的错误只剩 message（无 code 字段），稳定码从冒号前缀解析', async () => {
  // Electron 会把主进程错误序列化后只保留 message（形如「ipc_bad_args: 调用参数不合法」）。
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async () => {
      const error = new Error('ipc_bad_args: 调用参数不合法');
      throw error;
    },
  });
  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  const dialog = dialogOf(document);
  assert.ok(dialog, '失败后对话框必须保持打开');
  const alert = walk(dialog, new Set()).find(element => attr(element, 'role') === 'alert');
  assert.ok(alert.textContent.includes('ipc_bad_args'), '必须从 message 前缀解析出稳定码');
  assert.ok(alert.textContent.includes('请求参数不合法，操作未提交'));
  assert.ok(alert.textContent.includes('时间禁入仍为启用状态'));
});

test('D-04：错误码文案表逐条固定（未知码显示原码 + 操作未提交）', async () => {
  const cases = [
    ['ipc_forbidden', '当前模式或账户不允许此操作，操作未提交'],
    ['ipc_bad_args', '请求参数不合法，操作未提交'],
    ['ipc_internal', '内部错误，操作未提交'],
    ['trade_invalid_argument', '参数不合法，操作未提交'],
    ['trade_duplicate_id', '相同请求 ID 的结果不一致，操作未提交'],
    ['trade_scope_violation', '与当前会话的命名空间不一致，操作未提交'],
    ['trade_something_new', 'trade_something_new，操作未提交'],
  ];
  for (const [code, message] of cases) {
    const document = await renderGate(GATE.daily_window, {
      setTradeTimeGate: async () => {
        const error = new Error(`${code}: 宿主原始消息不得显示`);
        error.code = code;
        throw error;
      },
    });
    buttonByText(document, '关闭时间禁入').dispatch('click');
    await settle();
    buttonByText(document, '确认关闭').dispatch('click');
    await settle();
    const dialog = dialogOf(document);
    assert.ok(dialog, `${code} 失败后对话框必须保持打开`);
    const alert = walk(dialog, new Set()).find(element => attr(element, 'role') === 'alert');
    assert.ok(alert.textContent.includes(code), `${code} 必须显示稳定码`);
    assert.ok(alert.textContent.includes(message), `${code} 中文文案不符`);
    assert.ok(alert.textContent.includes('时间禁入仍为启用状态'));
    assert.ok(!alert.textContent.includes('宿主原始消息'), '不得回显宿主内部消息');
  }
});

/* -------------------------------------------------------------------------- */
/* B-1 / B-2 返工：焦点陷阱与提交中不可关闭                                     */
/* -------------------------------------------------------------------------- */

test('B-1：Tab / Shift+Tab 都必须 preventDefault，且按方向循环焦点', async () => {
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async (request) => successResult(request),
  });
  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  const dialog = dialogOf(document);
  const cancel = buttonByText(document, '取消');
  const confirm = buttonByText(document, '确认关闭');
  assert.equal(cancel.dataset.timeGateFocus, 'true');

  let prevented = 0;
  const preventDefault = () => {
    prevented += 1;
  };

  // 正向：取消 → 确认关闭 → 取消。
  dialog.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault });
  assert.equal(prevented, 1, 'Tab 必须调用 preventDefault');
  assert.equal(buttonByText(document, '确认关闭').dataset.timeGateFocus, 'true');
  dialog.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault });
  assert.equal(prevented, 2);
  assert.equal(buttonByText(document, '取消').dataset.timeGateFocus, 'true');

  // 反向：Shift+Tab 从取消回到确认关闭。
  dialog.dispatch('keydown', { key: 'Tab', shiftKey: true, preventDefault });
  assert.equal(prevented, 3, 'Shift+Tab 必须调用 preventDefault');
  assert.equal(buttonByText(document, '确认关闭').dataset.timeGateFocus, 'true');
  dialog.dispatch('keydown', { key: 'Tab', shiftKey: true, preventDefault });
  assert.equal(prevented, 4);
  assert.equal(buttonByText(document, '取消').dataset.timeGateFocus, 'true');
  assert.notEqual(confirm.dataset.timeGateFocus, 'true');
});

test('B-1 / B-2：提交中焦点落在对话框容器，Tab 仍被拦截，Esc / 遮罩不关闭', async () => {
  const calls = [];
  const pending = new Promise(() => {});
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: (request) => {
      calls.push(request);
      return pending;
    },
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  const dialog = dialogOf(document);
  assert.equal(dialog.dataset.phase, 'submitting');
  const box = dialogBoxOf(document);
  assert.ok(box, '对话框容器必须存在');
  assert.equal(attr(box, 'tabindex'), '-1');
  assert.equal(box.dataset.timeGateFocus, 'true', '提交中焦点必须落在对话框容器');

  let prevented = 0;
  const preventDefault = () => {
    prevented += 1;
  };
  dialog.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault });
  assert.equal(prevented, 1, '提交中 Tab 仍必须 preventDefault');
  assert.equal(dialogBoxOf(document).dataset.timeGateFocus, 'true', '无可聚焦按钮时焦点停在容器');

  const escapePrevented = [];
  dialog.dispatch('keydown', {
    key: 'Escape',
    preventDefault: () => escapePrevented.push(1),
  });
  await settle();
  assert.equal(escapePrevented.length, 1, '提交中 Esc 也应 preventDefault');
  assert.equal(dialogOf(document)?.dataset.phase, 'submitting', '提交中 Esc 不得关闭对话框');
  assert.equal(calls.length, 1);

  const backdrop = walk(dialogOf(document), new Set()).find(
    element => element.className === 'time-gate__backdrop',
  );
  assert.ok(backdrop);
  backdrop.dispatch('click');
  await settle();
  assert.equal(dialogOf(document)?.dataset.phase, 'submitting', '提交中遮罩点击不得关闭对话框');
  assert.equal(calls.length, 1, '提交计数必须保持 1');
});

test('B-1 / N-3：失败后焦点落在「重试」，Esc 可取消并回到触发按钮', async () => {
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async () => {
      const error = new Error('ipc_internal');
      error.code = 'ipc_internal';
      throw error;
    },
  });
  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  const dialog = dialogOf(document);
  assert.equal(dialog.dataset.phase, 'failed');
  assert.equal(buttonByText(document, '重试').dataset.timeGateFocus, 'true', '失败后焦点必须落在「重试」');
  assert.notEqual(buttonByText(document, '取消').dataset.timeGateFocus, 'true');

  let prevented = 0;
  dialog.dispatch('keydown', { key: 'Escape', preventDefault: () => { prevented += 1; } });
  await settle();
  assert.equal(prevented, 1);
  assert.equal(dialogOf(document), undefined, '失败态 Esc 必须取消');
  assert.equal(buttonByText(document, '关闭时间禁入').dataset.timeGateFocus, 'true');
});

test('B-1 / N-3：成功后触发按钮已禁用，焦点落到面板标题而不是 body', async () => {
  const document = await renderGate(GATE.daily_window, {
    setTradeTimeGate: async (request) => successResult(request),
  });
  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  assert.equal(dialogOf(document), undefined);
  assert.equal(buttonByText(document, '关闭时间禁入').disabled, true);
  const heading = document.getElementById('time-gate-heading');
  assert.equal(heading.dataset.timeGateFocus, 'true', '成功后焦点必须落到面板标题');
});

test('B-2：提交中收到新快照不得清掉对话框', async () => {
  const calls = [];
  let current = tradeSnapshot(GATE.daily_window);
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);
  const api = createHostApi({
    tradeSnapshot: current,
    setTradeTimeGate: (request) => {
      calls.push(request);
      return new Promise(() => {});
    },
  });
  api.getTradeSnapshot = async () => current;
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
  await settle();

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();
  assert.equal(dialogOf(document)?.dataset.phase, 'submitting');
  assert.equal(calls.length, 1);

  // 提交中刷新快照：对话框仍必须保持，且不得出现审计结果。
  current = tradeSnapshot(GATE.open);
  document.getElementById('trade-refresh').dispatch('click');
  await settle();
  assert.equal(dialogOf(document)?.dataset.phase, 'submitting', '快照刷新不得清掉提交中的对话框');
  assert.equal(calls.length, 1, '提交计数必须保持 1');
  assert.ok(!panelText(document).includes('审计结果'));
});

test('A-17：面板 role=region + aria-labelledby；主状态行 role=status；徽章为图标 + 文字', async () => {
  const document = await renderGate(GATE.daily_window);

  // fake DOM 不解析静态 HTML 属性：面板骨架的 region 语义直接对 index.html 断言。
  const html = readProjectFile('src/renderer/index.html');
  const panelTag = html.match(/<section[^>]*id="time-gate-panel"[^>]*>/s)?.[0] ?? '';
  assert.ok(panelTag.includes('role="region"'), '面板必须是 role="region"');
  assert.ok(html.includes('aria-labelledby="time-gate-heading"'), '面板必须 aria-labelledby 指向标题');
  const headingTag = html.match(/<h2[^>]*id="time-gate-heading"[^>]*>/s)?.[0] ?? '';
  assert.ok(headingTag.includes('tabindex="-1"'), '面板标题必须可编程聚焦（tabindex="-1"）');
  assert.ok(html.includes('>时间禁入</h2>'));

  const statusLine = panelElements(document).find(element => attr(element, 'role') === 'status');
  assert.ok(statusLine, '主状态行必须有 role="status"');
  assert.equal(attr(statusLine, 'aria-live'), 'polite');
  assert.ok(statusLine.textContent.includes('每日禁入窗口内'));

  const badges = panelElements(document).filter(
    element => element.dataset?.timeGateBadge !== undefined && element.dataset.timeGateBadge !== 'config',
  );
  assert.ok(badges.length >= 2, '至少状态徽章 + 时钟徽章');
  for (const badge of badges) {
    assert.match(badge.textContent, /^[■▲○✓✕]\s*\S/, `徽章必须是图标 + 文字：${badge.textContent}`);
  }
});

/* -------------------------------------------------------------------------- */
/* §10.5：失败态在「重新读取快照」后的存续口径                                  */
/* -------------------------------------------------------------------------- */

/** 可变快照的渲染夹具：宿主每次读取返回当前 `current` 快照。 */
async function renderRefreshable(gateValue, options = {}) {
  let current = tradeSnapshot(gateValue);
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);
  const api = createHostApi({ tradeSnapshot: current, ...options });
  api.getTradeSnapshot = async () => current;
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
  await settle();
  return {
    document,
    async refresh(nextGate) {
      current = tradeSnapshot(nextGate);
      document.getElementById('trade-refresh').dispatch('click');
      await settle();
    },
  };
}

function elementById(document, id) {
  return panelElements(document).find(element => element.id === id);
}

function failingWriter(code = 'ipc_internal') {
  return async () => {
    const error = new Error(`${code}: 宿主原始消息不得显示`);
    error.code = code;
    throw error;
  };
}

test('§10.5-①：失败态遇新快照（仍为启用）——失败对话框与错误条保留，焦点不落 body', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();
  assert.equal(dialogOf(document)?.dataset.phase, 'failed', '前置：失败后对话框为失败态');

  await refresh(GATE.daily_window);

  const dialog = dialogOf(document);
  assert.ok(dialog, '新快照不得静默清掉失败对话框');
  assert.equal(dialog.dataset.phase, 'failed');
  const alert = walk(dialog, new Set()).find(element => attr(element, 'role') === 'alert');
  assert.ok(alert, '错误条必须仍在');
  assert.ok(alert.textContent.includes('ipc_internal'), '稳定码必须保留');
  assert.ok(alert.textContent.includes('操作未提交'), '「操作未提交」必须保留');
  assert.ok(alert.textContent.includes('时间禁入仍为启用状态'), '快照仍为启用时断言必须继续显示');
  assert.equal(
    buttonByText(document, '重试').dataset.timeGateFocus,
    'true',
    '刷新后焦点必须落在「重试」，不得落 body',
  );
});

test('§10.5-②：失败态遇新快照（enabled=false）——改显示替代说明，不再陈述被证伪的当前状态', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();
  assert.ok(dialogOf(document), '前置：失败后对话框保持打开');

  await refresh(GATE.disabled);

  assert.equal(dialogOf(document), undefined, '快照已证伪时失败对话框必须关闭');
  const text = panelText(document);
  assert.ok(
    text.includes('上次关闭操作未提交（ipc_internal）；当前快照显示时间禁入已关闭'),
    '必须显示替代说明',
  );
  assert.ok(!text.includes('时间禁入仍为启用状态'), '不得继续陈述被证伪的当前状态');
  assert.ok(!text.includes('仍为启用状态'), '界面不得出现「仍为启用状态」');

  const note = elementById(document, 'time-gate-superseded-note');
  assert.ok(note, '替代说明必须存在');
  assert.equal(note.dataset.timeGateFocus, 'true', '焦点必须落在替代说明，不得落 body');

  // 有效期不由刷新时间决定：再刷新一次，替代说明仍在。
  await refresh(GATE.disabled);
  assert.ok(panelText(document).includes('上次关闭操作未提交（ipc_internal）；当前快照显示时间禁入已关闭'));
});

test('§10.5-③：失败对话框保留时，「当前状态摘要」随新快照更新，错误码与「操作未提交」不变', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();
  assert.ok(dialogOf(document).textContent.includes('预计解锁 2026-01-13 05:15'), '前置：初始摘要');

  await refresh(GATE.weekend_lock);

  const dialog = dialogOf(document);
  assert.ok(dialog, '失败对话框必须保留');
  assert.ok(dialog.textContent.includes('当前状态：周末锁定（北京时间）'), '摘要必须按新快照更新');
  assert.ok(dialog.textContent.includes('预计解锁 2026-01-19 00:00'), '解锁时间必须按新快照更新');
  assert.ok(!dialog.textContent.includes('预计解锁 2026-01-13 05:15'), '不得保留旧摘要');

  const alert = walk(dialog, new Set()).find(element => attr(element, 'role') === 'alert');
  assert.ok(alert.textContent.includes('ipc_internal'), '错误码不得被快照改写');
  assert.ok(alert.textContent.includes('内部错误，操作未提交'), '「操作未提交」不得被快照改写');
});

test('§10.5-④：未提交的对话框遇新快照保留并更新摘要；快照 enabled=false 时关闭该对话框', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  let dialog = dialogOf(document);
  assert.ok(dialog, '前置：对话框已打开（尚未提交）');
  assert.equal(dialog.dataset.phase, 'idle');

  // ① 新快照仍为启用：对话框保留，摘要更新。
  await refresh(GATE.weekend_lock);
  dialog = dialogOf(document);
  assert.ok(dialog, '未提交的对话框遇刷新必须保留');
  assert.equal(dialog.dataset.phase, 'idle');
  assert.ok(dialog.textContent.includes('当前状态：周末锁定（北京时间）'), '摘要必须按新快照更新');

  // ② 新快照 enabled=false：关闭该对话框，由状态区表达「已关闭」。
  await refresh(GATE.disabled);
  assert.equal(dialogOf(document), undefined, '快照 enabled=false 时必须关闭对话框');
  const text = panelText(document);
  assert.ok(text.includes('已关闭（显式配置）'), '状态区必须表达「已关闭」');
  assert.ok(text.includes('重新启用由后端配置流程处理，不在本票范围。'));
});

/* -------------------------------------------------------------------------- */
/* v1.5 一次性返工：F-1 / F-2 / N-5·N-6·N-7 / A-18                             */
/* -------------------------------------------------------------------------- */

/** S-08：已关闭 × 时钟不可信（enabled=false + clock_status=unavailable）。 */
const S08_GATE = {
  enabled: false,
  blocked: false,
  reason: 'disabled',
  unlock_at_beijing: null,
  clock_status: 'unavailable',
  clock_source: 'synthetic_fixture',
  observed_at: '2026-01-12T20:45:00.000Z',
  domain_code: null,
};

const S08_CLOCK_NOTE = '时钟不可信，窗口与解锁时间不做判定（不适用：时间禁入已关闭）';

function cardOf(document) {
  return panelElements(document).find(element => element.dataset?.tone !== undefined);
}

function hostChildren(document) {
  return [...(document.getElementById('time-gate-host').childNodes ?? [])];
}

test('A-18：S-08（已关闭 × 时钟不可信）按「已关闭」呈现，不做 fail closed 呈现', async () => {
  const document = await renderGate(S08_GATE);
  const text = panelText(document);

  // 按「已关闭」呈现。
  assert.ok(text.includes('时间禁入：已关闭'), 'A-18 主句必须是「已关闭」');
  assert.ok(text.includes('○ 已关闭（显式配置）'));
  assert.equal(cardOf(document).dataset.tone, 'disabled');
  assert.ok(text.includes('重新启用由后端配置流程处理，不在本票范围。'), '已关闭入口改为说明');

  // 时钟如实不可信 + 「不适用」注解；不判定窗口与解锁时间。
  assert.ok(text.includes('✕ 时钟：不可信'), 'A-18 时钟行必须如实显示不可信');
  assert.ok(text.includes(S08_CLOCK_NOTE), 'A-18 必须注明「不适用：时间禁入已关闭」');
  assert.ok(!text.includes('预计解锁'), 'A-18 不得出现解锁时间');
  assert.ok(!text.includes('2026-01-13'), 'A-18 不得出现解锁时间原串');

  // 不做 fail closed 呈现。
  assert.ok(!text.includes('▲ 状态未知'), 'A-18 不得出现「▲ 状态未知」');
  assert.ok(!text.includes('暂不可新增风险'), 'A-18 不得出现「暂不可新增风险」');
  assert.ok(!text.includes('按 fail closed'), 'A-18 不得出现 fail closed 呈现');

  // 新增风险入口只消费 blocked（该组合 blocked=false）。
  assert.equal(document.getElementById('manual-submit').disabled, false, 'A-18 提交委托入口不得禁用');
});

test('A-13 F-1：enabled=false + 时钟不可信也构成证伪（失败态改显示替代说明）', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();
  assert.equal(dialogOf(document)?.dataset.phase, 'failed');

  await refresh(S08_GATE);

  // 证伪只看 enabled：时钟不可信不构成例外。
  assert.equal(dialogOf(document), undefined, '快照 enabled=false 时对话框必须关闭');
  const text = panelText(document);
  assert.ok(text.includes(`上次关闭操作未提交（ipc_internal）；当前快照显示时间禁入已关闭`));
  assert.ok(!text.includes('仍为启用状态'), '同屏不得出现「仍为启用状态」');
  assert.ok(!text.includes('暂不可新增风险'), '同屏不得出现「暂不可新增风险」');
  assert.equal(elementById(document, 'time-gate-error-bar'), undefined, '错误条不得与替代说明并存');

  // 已关闭呈现 + 时钟如实不可信 + 不适用注解。
  assert.equal(cardOf(document).dataset.tone, 'disabled');
  assert.ok(text.includes('✕ 时钟：不可信'));
  assert.ok(text.includes(S08_CLOCK_NOTE));
  assert.ok(!text.includes('预计解锁'));
  assert.equal(document.getElementById('manual-submit').disabled, false, 'A-18 提交委托入口不得禁用');

  const note = elementById(document, 'time-gate-superseded-note');
  assert.equal(note.dataset.timeGateFocus, 'true', '焦点必须落替代说明，不得落 body');
});

test('A-13 F-1：enabled=true + 时钟不可信仍是保留路径（错误条保留、fail closed 呈现）', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });

  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  await refresh(GATE.clock_unavailable);

  const dialog = dialogOf(document);
  assert.ok(dialog, 'enabled=true 时失败对话框必须保留');
  assert.equal(dialog.dataset.phase, 'failed');
  const alert = walk(dialog, new Set()).find(element => attr(element, 'role') === 'alert');
  assert.ok(alert.textContent.includes('ipc_internal'));
  assert.ok(alert.textContent.includes('时间禁入仍为启用状态'));

  // fail closed 呈现只适用于 enabled === true。
  assert.equal(cardOf(document).dataset.tone, 'unknown');
  const text = panelText(document);
  assert.ok(text.includes('按 fail closed'));
  assert.ok(text.includes('暂不可新增风险'));
  assert.equal(document.getElementById('manual-submit').disabled, true, 'enabled=true 的降级仍 fail closed');
  assert.equal(buttonByText(document, '重试').dataset.timeGateFocus, 'true');
});

test('G-09 F-2：提示行是状态卡容器的兄弟节点（卡外），且错误条与替代说明至多其一', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });
  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();

  // 对话框打开时：错误文案内联在对话框体，面板级不重复渲染。
  const dialog = dialogOf(document);
  const inlineAlert = walk(dialog, new Set()).find(element => attr(element, 'role') === 'alert');
  assert.ok(inlineAlert, '对话框内联错误必须存在');
  assert.equal(elementById(document, 'time-gate-error-bar'), undefined, '对话框打开时面板级不重复渲染');

  // 失败对话框因证伪关闭后（失败事实未到期）再遇 enabled=true：错误条落到面板级提示行。
  await refresh(GATE.disabled);
  assert.equal(dialogOf(document), undefined);
  assert.ok(elementById(document, 'time-gate-superseded-note'), '证伪后先显示替代说明');
  await refresh(GATE.daily_window);

  const card = cardOf(document);
  const bar = elementById(document, 'time-gate-error-bar');
  assert.ok(bar, '无对话框时错误条必须落到面板级提示行');
  assert.equal(attr(bar, 'role'), 'alert');
  assert.equal(attr(bar, 'tabindex'), '-1');
  assert.ok(
    bar.textContent.includes('ipc_internal') && bar.textContent.includes('操作未提交'),
    '面板级错误条必须含稳定码与「操作未提交」',
  );
  assert.ok(hostChildren(document).includes(card), '状态卡容器是面板容器的子节点');
  assert.ok(hostChildren(document).includes(bar), '提示行必须是状态卡容器的兄弟节点');
  assert.ok(!walk(card, new Set()).includes(bar), '提示行不得在状态卡内');

  // 至多一条：错误条与替代说明不并存。
  assert.equal(elementById(document, 'time-gate-superseded-note'), undefined);
  const hints = panelElements(document).filter(
    element =>
      element.id === 'time-gate-error-bar' || element.id === 'time-gate-superseded-note',
  );
  assert.equal(hints.length, 1, '同一时刻至多一条提示行');
});

test('G-09：替代说明 role=status、可聚焦，且位于状态卡外（卡下）', async () => {
  const { document, refresh } = await renderRefreshable(GATE.daily_window, {
    setTradeTimeGate: failingWriter(),
  });
  buttonByText(document, '关闭时间禁入').dispatch('click');
  await settle();
  buttonByText(document, '确认关闭').dispatch('click');
  await settle();
  await refresh(GATE.disabled);

  const card = cardOf(document);
  const note = elementById(document, 'time-gate-superseded-note');
  assert.ok(note, '替代说明必须存在');
  assert.equal(attr(note, 'role'), 'status');
  assert.equal(attr(note, 'tabindex'), '-1');
  assert.ok(hostChildren(document).includes(note), '替代说明必须是状态卡容器的兄弟节点');
  assert.ok(!walk(card, new Set()).includes(note), '替代说明不得在状态卡内');
});
