/**
 * #200 遗留二 · 渲染层切片：同一持仓的保护来源分列展示。
 *
 * 领域层（`src/trade/position-view.ts`）只在**同一持仓的 `active` 保护行出现多个
 * 不同实际来源**时给出可选字段 `protection_sources`；单一来源（含多条同源行）、
 * 没有 `active` 保护行时该属性根本不存在。
 *
 * 渲染层的硬口径（契约 v1.2 §2 第 4 条）：
 * - **混合来源**：整仓层面不得出现任何来源的确认结论——省略整仓 facts 里的
 *   「保护状态」条目、省略整仓 `position__detail` 段落，只呈现「保护来源明细」
 *   分区；分区之外不得出现「已确认」「交易所已确认」「已由交易所确认」「安全」
 *   「受保护」等整仓确认措辞；分区内只有 `exchange` 项可显示交易所确认，本地项
 *   保留「未获交易所确认」，未知项不得显示为安全 / 受保护。
 * - **单来源（含多条同源）与无 `active` 保护行**：节点类名序列、行与子节点的
 *   `data-*` 属性、全文字面必须与 **#62 冻结版** `renderPositionRow` 逐字一致，
 *   且分区数与分区标题数为 0（不渲染新增分区或占位标题）。
 * - **分列只由同一 `position_id` 内部的混合来源触发**，不同仓的来源不合并。
 *
 * 两类断言都在本文件里：单来源逐字一致用 `FROZEN_BASELINES`（基线取自 #62 冻结树
 * `origin/main` @ `5a10200` 的冻结 `renderPositionRow`，由一次性脚本导出后固化在此，
 * 只作为测试期望值存在，**不进生产渲染层**）；混合来源用分区外汇总节点的断言。
 *
 * 保护状态相关字段（三态标签、逐来源明细）一律取领域层真实产出的值，
 * 渲染侧与本用例都不另写中文文案常量，避免与领域口径漂移。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { createHostApi } from '../dist/preload/host-api.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import {
  CONFIRMATION_SOURCE_STATUS,
  POSITION_SOURCE_LABELS,
  PROTECTION_STATUS_LABELS,
  assessProtectionSources,
  assessProtectionStatus,
} from '../dist/trade/position-view.js';
import { createFakeBridge } from './ipc-helpers.mjs';
import { createFakeDom, readProjectFile } from './fake-dom.mjs';

/**
 * #62 冻结版基线（来源：`origin/main` @ `5a10200730c3080a1d106fb517671b3781d7b293`
 * 的冻结 `renderPositionRow`，由一次性脚本在该冻结树上渲染各场景后导出）。
 *
 * - `classes`：持仓行的直接子节点类名序列；
 * - `trail`：整棵子树的节点类名与 `data-*` 属性（文档序）；
 * - `text`：持仓行的全文字面。
 *
 * 这些字面只作为**测试期望值**存在，生产渲染层不引用任何基线文案常量。
 */
const FROZEN_BASELINES = {
  '沙盘 sandbox_sim 单条': {
    classes: ['position__head', 'position__facts', 'position__detail', 'position__actions'],
    trail: [
      { className: 'position', dataset: { positionId: 'pos-1', protectionStatus: 'local_only', strategyKnown: 'false' } },
      { className: 'position__head', dataset: {} },
      { className: 'position__title', dataset: {} },
      { className: 'badge', dataset: { state: 'open' } },
      { className: 'position__facts', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'position__detail', dataset: {} },
      { className: 'position__actions', dataset: {} },
      { className: '', dataset: {} },
      { className: '', dataset: {} },
    ],
    text: 'BTC-USDT · 多 0.010open来源：手动（沙盘）策略归属：归属未知（未标注策略）自动管理：关保护状态：仅本机在线有效资金占用：25.00均价：100000.00沙盘本地模拟确认（sandbox_sim），未获交易所确认减半全平',
  },
  '沙盘 sandbox_sim 多条同源': {
    classes: ['position__head', 'position__facts', 'position__detail', 'position__actions'],
    trail: [
      { className: 'position', dataset: { positionId: 'pos-1', protectionStatus: 'local_only', strategyKnown: 'false' } },
      { className: 'position__head', dataset: {} },
      { className: 'position__title', dataset: {} },
      { className: 'badge', dataset: { state: 'open' } },
      { className: 'position__facts', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'position__detail', dataset: {} },
      { className: 'position__actions', dataset: {} },
      { className: '', dataset: {} },
      { className: '', dataset: {} },
    ],
    text: 'BTC-USDT · 多 0.010open来源：手动（沙盘）策略归属：归属未知（未标注策略）自动管理：关保护状态：仅本机在线有效资金占用：25.00均价：100000.00沙盘本地模拟确认（sandbox_sim），未获交易所确认减半全平',
  },
  '虚拟盘 demo_sim 单条': {
    classes: ['position__head', 'position__facts', 'position__detail'],
    trail: [
      { className: 'position', dataset: { positionId: 'pos-1', protectionStatus: 'local_only', strategyKnown: 'false' } },
      { className: 'position__head', dataset: {} },
      { className: 'position__title', dataset: {} },
      { className: 'badge', dataset: { state: 'open' } },
      { className: 'position__facts', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'position__detail', dataset: {} },
    ],
    text: 'BTC-USDT · 多 0.010open来源：手动模拟策略归属：归属未知（未标注策略）自动管理：关保护状态：仅本机在线有效资金占用：25.00均价：100000.00虚拟盘本地模拟确认（demo_sim），未获交易所确认',
  },
  '虚拟盘 demo_sim 多条同源': {
    classes: ['position__head', 'position__facts', 'position__detail'],
    trail: [
      { className: 'position', dataset: { positionId: 'pos-1', protectionStatus: 'local_only', strategyKnown: 'false' } },
      { className: 'position__head', dataset: {} },
      { className: 'position__title', dataset: {} },
      { className: 'badge', dataset: { state: 'open' } },
      { className: 'position__facts', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'position__detail', dataset: {} },
    ],
    text: 'BTC-USDT · 多 0.010open来源：手动模拟策略归属：归属未知（未标注策略）自动管理：关保护状态：仅本机在线有效资金占用：25.00均价：100000.00虚拟盘本地模拟确认（demo_sim），未获交易所确认',
  },
  '无 active 保护行': {
    classes: ['position__head', 'position__facts', 'position__detail', 'position__actions'],
    trail: [
      { className: 'position', dataset: { positionId: 'pos-1', protectionStatus: 'unknown', strategyKnown: 'false' } },
      { className: 'position__head', dataset: {} },
      { className: 'position__title', dataset: {} },
      { className: 'badge', dataset: { state: 'open' } },
      { className: 'position__facts', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'position__detail', dataset: {} },
      { className: 'position__actions', dataset: {} },
      { className: '', dataset: {} },
      { className: '', dataset: {} },
    ],
    text: 'BTC-USDT · 多 0.010open来源：手动（沙盘）策略归属：归属未知（未标注策略）自动管理：关保护状态：未知 / 未确认资金占用：25.00均价：100000.00保护单状态为 triggered，未确认生效减半全平',
  },
  '单一 exchange': {
    classes: ['position__head', 'position__facts', 'position__detail', 'position__actions'],
    trail: [
      { className: 'position', dataset: { positionId: 'pos-1', protectionStatus: 'confirmed', strategyKnown: 'false' } },
      { className: 'position__head', dataset: {} },
      { className: 'position__title', dataset: {} },
      { className: 'badge', dataset: { state: 'open' } },
      { className: 'position__facts', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'position__detail', dataset: {} },
      { className: 'position__actions', dataset: {} },
      { className: '', dataset: {} },
      { className: '', dataset: {} },
    ],
    text: 'BTC-USDT · 多 0.010open来源：手动（沙盘）策略归属：归属未知（未标注策略）自动管理：关保护状态：交易所已确认保护资金占用：25.00均价：100000.00保护单已由交易所确认减半全平',
  },
  '单一未知来源': {
    classes: ['position__head', 'position__facts', 'position__detail', 'position__actions'],
    trail: [
      { className: 'position', dataset: { positionId: 'pos-1', protectionStatus: 'unknown', strategyKnown: 'false' } },
      { className: 'position__head', dataset: {} },
      { className: 'position__title', dataset: {} },
      { className: 'badge', dataset: { state: 'open' } },
      { className: 'position__facts', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'fact', dataset: {} },
      { className: 'position__detail', dataset: {} },
      { className: 'position__actions', dataset: {} },
      { className: '', dataset: {} },
      { className: '', dataset: {} },
    ],
    text: 'BTC-USDT · 多 0.010open来源：手动（沙盘）策略归属：归属未知（未标注策略）自动管理：关保护状态：未知 / 未确认资金占用：25.00均价：100000.00保护单确认来源不在已知范围内，未确认生效减半全平',
  },
};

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

/** 领域层形状的保护行（`ProtectionRow`）。 */
function protectionRow(overrides = {}) {
  return {
    mode: 'sandbox',
    account_id: 'acct_issue_200',
    protection_id: 'prot-1',
    position_id: 'pos-1',
    kind: 'stop_loss',
    state: 'active',
    quantity: '0.010',
    trigger_price: '90000.00',
    confirmation_source: 'sandbox_sim',
    exchange_order_id: null,
    reason_code: null,
    created_at: '2026-12-20T02:00:00.000Z',
    updated_at: '2026-12-20T02:00:00.000Z',
    ...overrides,
  };
}

/**
 * 构造渲染层的持仓视图：保护相关字段全部来自领域层真实产出，
 * `protection_sources` 在领域层不给出时**不写这个属性**。
 */
function positionView({ position_id = 'pos-1', protections = [], overrides = {} } = {}) {
  const assessment = assessProtectionStatus(protections);
  const sources = assessProtectionSources(protections);
  return {
    position_id,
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
    protection_status: assessment.status,
    protection_label: PROTECTION_STATUS_LABELS[assessment.status],
    protection_detail: assessment.detail,
    ...(sources === undefined ? {} : { protection_sources: sources }),
    ...overrides,
  };
}

/**
 * 虚拟盘（demo）持仓视图：领域层没有虚拟盘专属的持仓来源标签，
 * 这里沿用领域常量 `POSITION_SOURCE_LABELS.manual_sandbox`，不在用例里另写文案。
 */
function demoPositionView({ protections = [] } = {}) {
  return positionView({
    protections,
    overrides: { source_label: POSITION_SOURCE_LABELS.manual_sandbox },
  });
}

function snapshotWith(positions, overrides = {}) {
  return {
    mode: 'sandbox',
    mode_label: '沙盘',
    mode_description: '本地模拟撮合',
    account_id: 'acct_issue_200',
    account_display_name: '沙盘账户',
    venue: 'sandbox_sim',
    connection_state: 'offline_sample',
    connection_label: '离线样本（不可交易连接）',
    executable: true,
    execution_label: '本地模拟执行入口（仅沙盘）',
    namespace: 'sandbox/acct_issue_200',
    updated_at: '2026-12-20T02:00:00.000Z',
    positions,
    orders: [],
    budget: budget(),
    halted: false,
    halt_flags: '',
    ledger_entry_count: 1,
    consistency_ok: true,
    consistency_issues: [],
    ...overrides,
  };
}

/** 虚拟盘快照：只读展示（无可执行入口），持仓渲染口径与沙盘一致。 */
function demoSnapshotWith(positions) {
  return snapshotWith(positions, {
    mode: 'demo',
    mode_label: '虚拟盘',
    mode_description: '交易所虚拟盘（本阶段只读展示）',
    account_id: 'acct_demo_issue_200',
    account_display_name: '虚拟盘账户',
    venue: 'okx',
    connection_state: 'disconnected',
    connection_label: '未连接（只读展示）',
    executable: false,
    execution_label: '仅展示，不提供执行入口',
    namespace: 'demo/acct_demo_issue_200',
  });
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
      updated_at: '2026-12-20T02:00:00.000Z',
    },
    [IPC_CHANNELS.launchAtLoginGet]: false,
    [IPC_CHANNELS.tradeSnapshot]: () => (queue.length > 1 ? queue.shift() : queue[0]),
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

function descendants(node, out = []) {
  for (const child of node.childNodes ?? []) {
    out.push(child);
    descendants(child, out);
  }
  return out;
}

function byDataset(root, key) {
  return descendants(root).filter(
    element => element.dataset && Object.prototype.hasOwnProperty.call(element.dataset, key),
  );
}

/** 按 className 取子元素（最小 DOM 替身没有 classList / querySelector）。 */
function byClass(root, className) {
  return descendants(root).filter(element => element.className === className);
}

function positionRows(document) {
  return document.getElementById('position-list').childNodes;
}

function rowById(document, positionId) {
  const row = positionRows(document).find(element => element.dataset?.positionId === positionId);
  assert.ok(row, `未找到持仓行 ${positionId}`);
  return row;
}

/** 逐来源明细分区（`data-protection-source-count`）。 */
function sourceSections(root) {
  return byDataset(root, 'protectionSourceCount');
}

/** 分区标题。 */
function sourceTitles(root) {
  return byClass(root, 'position__protection-sources__title');
}

/** 分区里的单条来源明细（`data-protection-source` / `data-protection-status`）。 */
function sourceEntries(root) {
  return byDataset(root, 'protectionSource');
}

/** 持仓行的保护详情段落。 */
function detailOf(root) {
  const detail = byClass(root, 'position__detail');
  assert.equal(detail.length, 1, '持仓行必须有且只有一个保护详情段落');
  return detail[0];
}

/** 整仓 facts 的条目文本。 */
function factTexts(root) {
  const facts = byClass(root, 'position__facts');
  assert.equal(facts.length, 1, '持仓行必须有且只有一个 facts 区块');
  return facts[0].childNodes.map(child => child.textContent);
}

/** 子树里每个节点的类名与 `data-*` 属性（文档序），用于与冻结基线逐字比对。 */
function trail(node, out = []) {
  out.push({ className: node.className, dataset: { ...node.dataset } });
  for (const child of node.childNodes ?? []) {
    trail(child, out);
  }
  return out;
}

/** 剔除某个直接子节点后的行文本（用于「分区之外」的整仓断言）。 */
function textExcluding(node, excluded) {
  let text = node._text ?? '';
  for (const child of node.childNodes ?? []) {
    if (child === excluded) continue;
    text += child.textContent;
  }
  return text;
}

/**
 * 单来源 / 无 active 保护行的**逐字一致**断言：
 * 节点类名序列、行与子节点的 `data-*` 属性、全文字面必须等于 #62 冻结基线，
 * 且分区数与分区标题数为 0。
 */
function assertMatchesFrozenBaseline(row, baselineKey) {
  const baseline = FROZEN_BASELINES[baselineKey];
  assert.ok(baseline, `缺少冻结基线：${baselineKey}`);
  assert.deepEqual(
    row.childNodes.map(child => child.className),
    baseline.classes,
    `${baselineKey}：直接子节点类名序列必须与 #62 冻结版逐字一致`,
  );
  assert.deepEqual(
    trail(row),
    baseline.trail,
    `${baselineKey}：行与子节点的 data-* 属性必须与 #62 冻结版逐字一致`,
  );
  assert.equal(row.textContent, baseline.text, `${baselineKey}：全文字面必须与 #62 冻结版逐字一致`);
  assert.equal(sourceSections(row).length, 0, `${baselineKey}：不得渲染来源分区`);
  assert.equal(sourceTitles(row).length, 0, `${baselineKey}：不得渲染来源分区标题`);
}

/**
 * 混合来源的**整仓层**断言：剔除「保护来源明细」分区后，整仓行不得出现任何
 * 来源的确认结论——既没有「保护状态」条目，也没有整仓详情段落。
 */
function assertWholePositionHasNoConclusion(row, section) {
  const rest = textExcluding(row, section);
  for (const forbidden of ['已确认', '交易所已确认', '已由交易所确认', '安全', '受保护']) {
    assert.ok(!rest.includes(forbidden), `分区之外的整仓文本不得出现「${forbidden}」`);
  }
  const facts = factTexts(row);
  assert.ok(
    !facts.some(text => text.startsWith('保护状态：')),
    '整仓 facts 里不得再有「保护状态」条目',
  );
  assert.equal(byClass(row, 'position__detail').length, 0, '整仓不得再有保护详情段落');
}

/**
 * 「已获交易所确认」的判据必须是 `交易所已确认`（带「已」），
 * 不能用朴素子串 `交易所确认`——本地来源的否定文案
 * 「未获交易所确认」里就含有 `交易所确认`。
 */
function claimsExchangeConfirmation(text) {
  return text.includes('交易所已确认');
}

test('沙盘 sandbox_sim 单条 active 行：与 #62 冻结版逐字一致，不新增分区与标题', async () => {
  const view = positionView({ protections: [protectionRow()] });
  assert.equal(view.protection_status, 'local_only');
  assert.equal('protection_sources' in view, false, '单来源时领域层不得给出该字段');

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  assertMatchesFrozenBaseline(row, '沙盘 sandbox_sim 单条');

  // 冻结版语义复述：本地来源保留否定表述，且不得被识别为交易所确认。
  assert.ok(row.textContent.includes('未获交易所确认'), '否定表述必须保留');
  assert.ok(!claimsExchangeConfirmation(row.textContent), '本地来源不得被显示为交易所已确认');
  assert.ok(
    !row.textContent.includes(CONFIRMATION_SOURCE_STATUS.exchange.detail),
    '本地来源不得出现交易所确认详情文案',
  );
});

test('沙盘 sandbox_sim 多条同源 active 行：与 #62 冻结版逐字一致，不触发分列', async () => {
  const view = positionView({
    protections: [
      protectionRow({ protection_id: 'prot-1', confirmation_source: 'sandbox_sim' }),
      protectionRow({ protection_id: 'prot-2', confirmation_source: 'sandbox_sim' }),
    ],
  });
  assert.equal(view.protection_status, 'local_only');
  assert.equal('protection_sources' in view, false, '同源多行也不得给出该字段');

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  assertMatchesFrozenBaseline(row, '沙盘 sandbox_sim 多条同源');
  assert.ok(!claimsExchangeConfirmation(row.textContent));
});

test('虚拟盘 demo_sim 单条 active 行：与 #62 冻结版逐字一致，不新增分区与标题', async () => {
  const view = demoPositionView({
    protections: [protectionRow({ mode: 'demo', confirmation_source: 'demo_sim' })],
  });
  assert.equal(view.protection_status, 'local_only');
  assert.equal('protection_sources' in view, false, '单来源时领域层不得给出该字段');

  const { document } = await renderWith([demoSnapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  assertMatchesFrozenBaseline(row, '虚拟盘 demo_sim 单条');

  // 逐字等于领域层给出的虚拟盘本地模拟文案，且不得写成沙盘来源。
  assert.equal(detailOf(row).textContent, CONFIRMATION_SOURCE_STATUS.demo_sim.detail);
  assert.ok(
    !row.textContent.includes(CONFIRMATION_SOURCE_STATUS.sandbox_sim.detail),
    '虚拟盘来源不得写成沙盘来源文案',
  );
  assert.ok(row.textContent.includes('未获交易所确认'), '否定表述必须保留');
  assert.ok(!claimsExchangeConfirmation(row.textContent), '虚拟盘本地来源不得显示为交易所已确认');
});

test('虚拟盘 demo_sim 多条同源 active 行：与 #62 冻结版逐字一致，不触发分列', async () => {
  const view = demoPositionView({
    protections: [
      protectionRow({ mode: 'demo', protection_id: 'prot-1', confirmation_source: 'demo_sim' }),
      protectionRow({ mode: 'demo', protection_id: 'prot-2', confirmation_source: 'demo_sim' }),
    ],
  });
  assert.equal(view.protection_status, 'local_only');
  assert.equal('protection_sources' in view, false, '同源多行也不得给出该字段');

  const { document } = await renderWith([demoSnapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  assertMatchesFrozenBaseline(row, '虚拟盘 demo_sim 多条同源');
  assert.ok(!claimsExchangeConfirmation(row.textContent));
});

test('没有 active 保护行：与 #62 冻结版逐字一致，保持 unknown 呈现', async () => {
  const view = positionView({
    protections: [protectionRow({ state: 'triggered' })],
  });
  assert.equal(view.protection_status, 'unknown');
  assert.equal('protection_sources' in view, false);

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  assertMatchesFrozenBaseline(row, '无 active 保护行');
  assert.ok(!claimsExchangeConfirmation(row.textContent));
});

test('单一 exchange 来源：与 #62 冻结版逐字一致，仍为 confirmed 且无新增分区', async () => {
  const view = positionView({
    protections: [protectionRow({ confirmation_source: 'exchange' })],
  });
  assert.equal(view.protection_status, 'confirmed');
  assert.equal('protection_sources' in view, false);

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  assertMatchesFrozenBaseline(row, '单一 exchange');
});

test('单一未知来源：与 #62 冻结版逐字一致，仍为 unknown 且无新增分区', async () => {
  const view = positionView({
    protections: [protectionRow({ confirmation_source: 'mystery_feed' })],
  });
  assert.equal(view.protection_status, 'unknown');
  assert.equal('protection_sources' in view, false);

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  assertMatchesFrozenBaseline(row, '单一未知来源');
  assert.ok(!claimsExchangeConfirmation(row.textContent));
});

test('同仓混合来源：整仓层不出任何来源的确认结论，只有 exchange 项展示交易所确认', async () => {
  const view = positionView({
    protections: [
      protectionRow({ protection_id: 'prot-1', confirmation_source: 'sandbox_sim' }),
      protectionRow({ protection_id: 'prot-2', confirmation_source: 'exchange' }),
    ],
  });
  assert.equal(view.protection_sources.length, 2);

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  const sections = sourceSections(row);
  assert.equal(sections.length, 1, '混合来源必须渲染一个分区');
  assert.equal(sections[0].dataset.protectionSourceCount, '2');
  assert.equal(sourceTitles(row).length, 1, '混合来源渲染一个分区标题');
  assert.equal(sourceTitles(row)[0].textContent, '保护来源明细');

  // 整仓层：剔除分区后不得出现任何来源的确认结论。
  assertWholePositionHasNoConclusion(row, sections[0]);
  assert.deepEqual(
    factTexts(row),
    ['来源：手动（沙盘）', '策略归属：归属未知（未标注策略）', '自动管理：关', '资金占用：25.00', '均价：100000.00'],
    '混合来源时整仓 facts 只剩其余五条，顺序不变',
  );

  const entries = sourceEntries(row);
  assert.equal(entries.length, 2, '只渲染实际存在的来源明细');
  assert.deepEqual(
    entries.map(entry => entry.dataset.protectionSource),
    ['sandbox_sim', 'exchange'],
  );
  assert.deepEqual(
    entries.map(entry => entry.dataset.protectionStatus),
    ['local_only', 'confirmed'],
  );

  const local = entries[0];
  assert.ok(local.textContent.includes('未获交易所确认'), '本地来源必须保留否定表述');
  assert.ok(!claimsExchangeConfirmation(local.textContent), '本地来源项不得显示为交易所已确认');

  const exchange = entries[1];
  assert.ok(exchange.textContent.includes('交易所已确认保护'));
  assert.ok(exchange.textContent.includes('保护单已由交易所确认'));

  const confirming = entries.filter(entry => claimsExchangeConfirmation(entry.textContent));
  assert.equal(confirming.length, 1, '只有 exchange 项可展示交易所确认');
});

test('同仓混合来源（exchange + 本地 + 未知）：整仓无确认结论，未知项不显示为安全', async () => {
  const view = positionView({
    protections: [
      protectionRow({ protection_id: 'prot-1', confirmation_source: 'demo_sim' }),
      protectionRow({ protection_id: 'prot-2', confirmation_source: 'exchange' }),
      protectionRow({ protection_id: 'prot-3', confirmation_source: 'mystery_feed' }),
    ],
  });
  const unknown = view.protection_sources.find(entry => entry.source === 'mystery_feed');
  assert.equal(unknown.status, 'unknown');

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  const sections = sourceSections(row);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].dataset.protectionSourceCount, '3');
  assertWholePositionHasNoConclusion(row, sections[0]);

  const entries = sourceEntries(row);
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map(entry => entry.dataset.protectionSource),
    ['demo_sim', 'exchange', 'mystery_feed'],
  );

  const local = entries[0];
  assert.equal(local.dataset.protectionStatus, 'local_only');
  assert.ok(local.textContent.includes(CONFIRMATION_SOURCE_STATUS.demo_sim.detail));
  assert.ok(local.textContent.includes('未获交易所确认'));

  const exchange = entries[1];
  assert.equal(exchange.dataset.protectionStatus, 'confirmed');
  assert.ok(exchange.textContent.includes('交易所已确认保护'));

  const unknownEntry = entries[2];
  assert.equal(unknownEntry.dataset.protectionStatus, 'unknown');
  assert.ok(unknownEntry.textContent.includes(PROTECTION_STATUS_LABELS.unknown));
  assert.ok(!claimsExchangeConfirmation(unknownEntry.textContent), '未知来源不得显示为交易所已确认');
  assert.ok(!unknownEntry.textContent.includes('安全'), '未知来源不得显示为安全');
  assert.ok(!unknownEntry.textContent.includes('受保护'), '未知来源不得显示为受保护');

  const confirming = entries.filter(entry => claimsExchangeConfirmation(entry.textContent));
  assert.equal(confirming.length, 1, '只有 exchange 项可展示交易所确认');
});

test('同仓混合来源含未知来源（本地 + 未知）：未知项不显示为安全，本地项保留否定表述', async () => {
  const view = positionView({
    protections: [
      protectionRow({ protection_id: 'prot-1', confirmation_source: 'sandbox_sim' }),
      protectionRow({ protection_id: 'prot-2', confirmation_source: 'mystery_feed' }),
    ],
  });
  const unknown = view.protection_sources.find(entry => entry.source === 'mystery_feed');
  assert.equal(unknown.status, 'unknown');

  const { document } = await renderWith([snapshotWith([view])]);
  const row = rowById(document, 'pos-1');

  const sections = sourceSections(row);
  assert.equal(sections.length, 1);
  assertWholePositionHasNoConclusion(row, sections[0]);

  const entries = sourceEntries(row);
  assert.equal(entries.length, 2);

  const unknownEntry = entries.find(entry => entry.dataset.protectionSource === 'mystery_feed');
  assert.equal(unknownEntry.dataset.protectionStatus, 'unknown');
  assert.ok(unknownEntry.textContent.includes(PROTECTION_STATUS_LABELS.unknown));
  assert.ok(!claimsExchangeConfirmation(unknownEntry.textContent), '未知来源不得显示为交易所已确认');
  assert.ok(!unknownEntry.textContent.includes('安全'), '未知来源不得显示为安全');
  assert.ok(!unknownEntry.textContent.includes('受保护'), '未知来源不得显示为受保护');

  const localEntry = entries.find(entry => entry.dataset.protectionSource === 'sandbox_sim');
  assert.equal(localEntry.dataset.protectionStatus, 'local_only');
  assert.ok(localEntry.textContent.includes('未获交易所确认'));
});

test('不同仓的来源不得合并触发分列', async () => {
  const mixed = positionView({
    position_id: 'pos-mixed',
    protections: [
      protectionRow({ position_id: 'pos-mixed', confirmation_source: 'sandbox_sim' }),
      protectionRow({ position_id: 'pos-mixed', confirmation_source: 'exchange' }),
    ],
  });
  const single = positionView({
    position_id: 'pos-single',
    protections: [
      protectionRow({ position_id: 'pos-single', confirmation_source: 'sandbox_sim' }),
    ],
  });

  const { document } = await renderWith([snapshotWith([mixed, single])]);

  assert.equal(sourceSections(rowById(document, 'pos-mixed')).length, 1);
  assert.equal(sourceSections(rowById(document, 'pos-single')).length, 0);
  assert.equal(sourceTitles(rowById(document, 'pos-single')).length, 0);
  assert.equal(sourceEntries(rowById(document, 'pos-single')).length, 0);

  // 单来源的那个仓仍是 #62 冻结版的整仓呈现（有「保护状态」条目与整仓详情段落）。
  const singleRow = rowById(document, 'pos-single');
  assert.ok(factTexts(singleRow).some(text => text.startsWith('保护状态：')));
  assert.equal(byClass(singleRow, 'position__detail').length, 1);
});
