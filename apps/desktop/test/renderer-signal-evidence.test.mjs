import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { createHostApi } from '../dist/preload/host-api.js';
import {
  findSignalEvidenceSample,
  SIGNAL_EVIDENCE_SAMPLES,
} from '../dist/trade/signal-evidence-catalog.js';
import { createFakeBridge } from './ipc-helpers.mjs';
import { createFakeDom, readProjectFile } from './fake-dom.mjs';

/**
 * A1–A10 的可观察断言：把真实渲染进程产物（dist/renderer/renderer.js）跑在
 * fake DOM 上，逐样本断言面板文本、徽章、按钮与回查预览行为。
 *
 * 「全页」在本票内指**信号证据面板作用域**：既有「手动模拟下单」等面板属于
 * #57 范围外的既有界面（契约 §1.3 明确不改交易入口），不在 A8/A10 的按钮扫描内。
 */

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..', '..');

const PANEL_IDS = [
  'signal-evidence-panel',
  'signal-evidence-heading',
  'signal-evidence-record-id',
  'signal-freeze-banner',
  'signal-verdict',
  'signal-trigger',
  'signal-evidence-stack',
  'signal-reasons',
  'signal-version',
  'signal-evidence-status',
];

const FORBIDDEN_WORDS = [
  '胜率',
  '收益率',
  '概率',
  '期望',
  '置信度',
  '评分',
  '已验证最优',
  '已批准默认',
  '推荐参数',
  '买入建议',
];

function hostSnapshot() {
  return {
    host_state: 'ready',
    startup_error: null,
    services: [],
    sequence: 1,
    updated_at: '2026-12-23T00:00:00.000Z',
  };
}

function emptyTradeSnapshot() {
  return {
    mode: 'sandbox',
    mode_label: '沙盘',
    mode_description: '本地模拟撮合',
    account_id: 'acct_issue_57',
    account_display_name: '只读样本账户',
    venue: 'sandbox_sim',
    connection_state: 'offline_sample',
    connection_label: '离线样本（不可交易连接）',
    executable: true,
    execution_label: '本地模拟执行入口（仅沙盘）',
    namespace: 'sandbox/acct_issue_57',
    updated_at: '2026-12-23T00:00:00.000Z',
    positions: [],
    orders: [],
    budget: {
      initial_capital: '10000.00',
      capital_base: '10000.00',
      net_deposit: '10000.00',
      day_occupied: '0.00',
      swing_occupied: '0.00',
      high_water: '10000.00',
      reserved_margin: '0.00',
      realized_pnl: '0.00',
    },
    halted: false,
    halt_flags: '',
    ledger_entry_count: 0,
    consistency_ok: true,
    consistency_issues: [],
  };
}

/** 在 fake DOM 里跑真实渲染产物；`signalResponder` 可编排成功/失败。 */
async function renderWith(signalResponder) {
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);

  const bridge = createFakeBridge({
    [IPC_CHANNELS.snapshot]: hostSnapshot(),
    [IPC_CHANNELS.launchAtLoginGet]: false,
    [IPC_CHANNELS.tradeSnapshot]: emptyTradeSnapshot(),
    [IPC_CHANNELS.signalEvidence]: signalResponder,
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
  return { document };
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

async function renderSample(recordId) {
  const { document } = await renderWith(findSignalEvidenceSample(recordId));
  await settle();
  return document;
}

/** 面板作用域内的全部元素（fake DOM 不保留静态骨架的父子关系，故从各 id 向下遍历）。 */
function panelElements(document) {
  const seen = new Set();
  const walk = node => {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return;
    }
    seen.add(node);
    for (const child of node.childNodes ?? []) {
      walk(child);
    }
  };
  for (const id of PANEL_IDS) {
    walk(document.getElementById(id));
  }
  return [...seen];
}

function panelText(document) {
  return panelElements(document)
    .map(element => element.textContent ?? '')
    .join('\n');
}

function panelButtons(document) {
  return panelElements(document).filter(element => element.tagName === 'button');
}

function elementsWithin(node) {
  const seen = new Set();
  const walk = element => {
    if (!element || typeof element !== 'object' || seen.has(element)) {
      return;
    }
    seen.add(element);
    for (const child of element.childNodes ?? []) {
      walk(child);
    }
  };
  walk(node);
  return [...seen];
}

function sectionByReason(document, reasonId) {
  return panelElements(document).find(element => element.dataset?.reason === reasonId);
}

function missingCells(document) {
  return panelElements(document).filter(element => element.dataset?.missing === 'true');
}

test('加载三态：bootstrap 立即显示 loading，成功后清空；错误态可重试并渲染记录', async () => {
  const { document } = await renderWith(findSignalEvidenceSample('S57-S16'));
  // bootstrap() 同步调用 loadSignalEvidence，promise 落地前应处于 loading。
  assert.ok(document.textOf('signal-evidence-status').includes('正在读取信号记录…'));

  await settle();
  assert.equal(document.textOf('signal-evidence-status'), '');
  assert.ok(panelText(document).includes('满足入场条件：已触发'));
});

test('错误态显示脱敏文案与重试按钮；重试成功后正常渲染', async () => {
  let attempts = 0;
  const responder = () => {
    attempts += 1;
    if (attempts === 1) {
      return Promise.reject(new Error('synthetic read failure'));
    }
    return findSignalEvidenceSample('S57-S11');
  };
  const { document } = await renderWith(responder);
  await settle();

  assert.ok(document.textOf('signal-evidence-status').includes('信号记录读取失败'));
  const retry = panelButtons(document).find(button => button.textContent === '重试');
  assert.ok(retry, '错误态必须有重试按钮');

  retry.dispatch('click');
  await settle();
  assert.equal(document.textOf('signal-evidence-status'), '');
  assert.ok(panelText(document).includes('无 MACD 背离（硬条件未满足）→ 不可入场'));
});

test('A1：S57-S16 证据、阈值、触发时点与回查按钮齐全', async () => {
  const document = await renderSample('S57-S16');
  const text = panelText(document);

  for (const expected of [
    '前一 UTC 日低点',
    '1d',
    '2026-01-01 00:00 UTC',
    '2026-01-02 00:00 UTC',
    '94.50000000',
    '2.00000000',
    '94.00000000',
    '95.00000000',
    '-0.8969',
    '-0.8094',
    '14.3241',
    '14.6480',
    '1000.00000000',
    '800.00000000',
    '900.00000000',
    '94.57820000',
    '94.6000',
    '2026-01-02 01:45 UTC',
    '2026-01-02 01:50 UTC',
    '第 12 根 / 共 12 根',
  ]) {
    assert.ok(text.includes(expected), `A1 缺少「${expected}」`);
  }

  // DIF 4 位小数展示，title 留原串。
  const rawDif = panelElements(document).find(
    element => element.textContent === '-0.8969' && element.title === '-0.8968766387278322',
  );
  assert.ok(rawDif, 'DIF 必须以 4 位小数显示且 title 保留原值');

  // 每个有值时点至少一个回查按钮。
  const signal = findSignalEvidenceSample('S57-S16').output.signal;
  const expectedAnchors = [
    signal.zone.source_time,
    signal.zone.confirm_time,
    signal.zone.available_at,
    signal.previous_extreme.center_open_time,
    signal.previous_extreme.confirm_time,
    signal.new_extreme.center_open_time,
    signal.new_extreme.confirm_time,
    signal.trigger_open_time,
  ];
  for (const openTime of expectedAnchors) {
    const anchor = panelButtons(document).find(button => button.dataset?.klineOpenTime === openTime);
    assert.ok(anchor, `A1 时点 ${openTime} 缺少回查按钮`);
    assert.ok(!anchor.disabled, `A1 时点 ${openTime} 的回查按钮不应禁用`);
  }
});

test('A2：回查点击展开只读预览（zone 1d / 触发 5m）；NOT-RUN 禁用并写明原因', async () => {
  const document = await renderSample('S57-S16');

  const zoneAnchor = panelButtons(document).find(
    button => button.dataset?.klineOpenTime === '2026-01-02T00:00:00Z' && button.dataset?.klineBar === '1d',
  );
  assert.ok(zoneAnchor);
  zoneAnchor.dispatch('click');
  const zoneText = panelText(document);
  assert.ok(zoneText.includes('回查目标：BTC-USDT（合成样本标的） · 1d · 2026-01-02 00:00 UTC'));
  assert.ok(zoneText.includes('查询参数：start=2026-01-02T00:00:00Z end=2026-01-03T00:00:00Z only_closed=true'));

  const triggerAnchor = panelButtons(document).find(
    button => button.dataset?.klineOpenTime === '2026-01-02T01:45:00Z' && button.dataset?.klineBar === '5m',
  );
  assert.ok(triggerAnchor);
  triggerAnchor.dispatch('click');
  const triggerText = panelText(document);
  assert.ok(triggerText.includes('回查目标：BTC-USDT（合成样本标的） · 5m · 2026-01-02 01:45 UTC'));
  assert.ok(triggerText.includes('查询参数：start=2026-01-02T01:45:00Z end=2026-01-02T01:50:00Z only_closed=true'));

  const notRun = await renderSample('S57-NOT-RUN');
  const notRunText = panelText(notRun);
  assert.ok(notRunText.includes('不可回查：缺少标的或周期'));
  const disabledAnchors = panelButtons(notRun).filter(button => button.disabled === true);
  assert.ok(disabledAnchors.length >= 1, 'NOT-RUN 的回查按钮必须保留可见且禁用');
});

test('A3：S57-OBS 距离/根数/到期文案精确；S11 缺观察时不给 0 距离', async () => {
  const obsText = panelText(await renderSample('S57-OBS'));
  assert.ok(obsText.includes('距 23.6% 阈值还差 0.3782（0.3999%）'));
  assert.ok(obsText.includes('第 6 根 / 共 12 根 · 剩余 6 根'));
  assert.ok(obsText.includes('最后可触发根 2026-01-02 01:45 UTC'));

  const s11Text = panelText(await renderSample('S57-S11'));
  assert.ok(s11Text.includes('不可计算（后端尚未提供）'));
  assert.ok(!s11Text.includes('距 23.6% 阈值还差 0'), 'S11 不得用 0 伪造距离');
});

test('A4：S57-S11 结论含「不可入场」，无正向入场字样，辅助条件有辅标', async () => {
  const document = await renderSample('S57-S11');
  const text = panelText(document);

  assert.ok(text.includes('未成立 · 无 MACD 背离（硬条件未满足）→ 不可入场'));
  assert.ok(!text.includes('已触发'));
  assert.ok(!text.includes('满足入场条件'));
  // 「不可入场」含「可入场」子串；去掉否定式后再查正向字样。
  assert.ok(!text.replaceAll('不可入场', '').includes('可入场'));
  assert.ok(text.includes('RSI 背离（辅助）'));
  assert.ok(text.includes('量能走弱（辅助）'));
});

test('A5：S57-MISSING 至少两处缺项徽章，缺项单元不含 0 / — / 空串', async () => {
  const document = await renderSample('S57-MISSING');
  const text = panelText(document);
  assert.ok(text.split('缺项 · 不可计算').length - 1 >= 2, '缺项徽章至少 2 处');

  const cells = missingCells(document);
  assert.ok(cells.length >= 2, '缺项值单元至少 2 个');
  for (const cell of cells) {
    assert.equal(cell.textContent, '缺项 · 不可计算 · 数据不足或不可计算');
    assert.ok(!cell.textContent.includes('0'), '缺项单元不得显示 0');
    assert.ok(!cell.textContent.includes('—'), '缺项单元不得显示 —');
  }
  assert.ok(!text.includes('胜率'));
  assert.ok(!text.includes('概率'));
});

test('A6：S57-S17 R2 失效卡完整且无 R1', async () => {
  const document = await renderSample('S57-S17');
  const r2 = sectionByReason(document, 'R2');
  assert.ok(r2, '必须有 R2 失效分区');
  const r2Text = r2.textContent;
  assert.ok(r2Text.includes('失效原因（过程原因 · 非拒单）'));
  assert.ok(r2Text.includes('等待超时（12 根 5m 内未触发）'));
  assert.ok(r2Text.includes('2026-01-02 01:50 UTC'));
  assert.ok(r2Text.includes('2026-01-02 01:45 UTC'));
  assert.ok(r2Text.includes('309'));
  assert.equal(sectionByReason(document, 'R1'), undefined, 'S17 不得出现 R1 拒单分区');
  assert.ok(panelText(document).includes('已失效（非拒单）'));
});

test('A7：S57-S21 R1（拒单）与 R3（过程原因）分区独立', async () => {
  const document = await renderSample('S57-S21');
  const r1 = sectionByReason(document, 'R1');
  const r3 = sectionByReason(document, 'R3');
  assert.ok(r1 && r3);
  assert.notEqual(r1, r3, 'R1 与 R3 必须是不同容器');

  assert.ok(r1.textContent.includes('拒单原因（领域码 · §9.2）'));
  assert.ok(r1.textContent.includes('risk_stop_too_wide'));
  assert.ok(r1.textContent.includes('风险'));
  assert.ok(r1.textContent.includes('止损距离过宽'));
  assert.ok(r3.textContent.includes('过程 / 决策原因（汇总 · 非拒单 · 非当前状态判定）'));
  assert.ok(!r3.textContent.includes('拒单原因'), 'R3 标题不得叫拒单原因');
  assert.ok(panelText(document).includes('未成交（无成交时点）'));
});

test('A8：三种冻结态横幅与页脚徽章同源；面板按钮仅回查/重试', async () => {
  const cases = [
    ['S57-S16', 'research_baseline_not_frozen', '研究快照 · 未冻结', '研究快照 · 未冻结 — 仅用于研究核对'],
    ['S57-FROZEN-OWNER', 'owner_confirmed', 'owner 已确认 · 已冻结', '参数版本：owner 已确认 · 已冻结'],
    ['S57-FREEZE-UNKNOWN', 'research_baseline_not_frozen', '冻结状态未知 · 按未冻结', '冻结状态未知 — 按未冻结展示，不构成入场依据。'],
  ];

  for (const [recordId, dataState, badgeText, bannerText] of cases) {
    const document = await renderSample(recordId);
    const banner = document.getElementById('signal-freeze-banner');
    assert.equal(banner.dataset.state, dataState, `${recordId} 横幅 data-state`);
    assert.ok(banner.textContent.includes(badgeText), `${recordId} 横幅徽章文案`);
    assert.ok(banner.textContent.includes(bannerText), `${recordId} 横幅文案`);

    const versionBadge = elementsWithin(document.getElementById('signal-version')).find(
      element => element.dataset?.freezeState === dataState &&
        element.textContent === badgeText,
    );
    assert.ok(versionBadge, `${recordId} 页脚冻结徽章必须与横幅同源`);

    if (recordId === 'S57-FROZEN-OWNER') {
      assert.ok(banner.textContent.includes('zengyufei/trade-keel#55#issuecomment-7976687311'));
      const links = panelElements(document).filter(element => element.tagName === 'a');
      assert.equal(links.length, 0, '非 http(s) 引用不得渲染成外链');
    }

    for (const button of panelButtons(document)) {
      assert.match(button.textContent, /回查 K 线|重试/, `${recordId} 出现非只读按钮：${button.textContent}`);
    }
    const text = panelText(document);
    for (const word of ['已批准默认', '已验证最优', '推荐参数']) {
      assert.ok(!text.includes(word), `${recordId} 不得出现「${word}」`);
    }
  }
});

test('A9：11 条样本全部可渲染；CONFLICT 有冲突提示且无「满足入场条件」', async () => {
  const records = new Map(SIGNAL_EVIDENCE_SAMPLES.map(record => [record.record_id, record]));
  for (const record of SIGNAL_EVIDENCE_SAMPLES) {
    const document = await renderSample(record.record_id);
    assert.ok(panelText(document).includes('记录档案：'), `${record.record_id} 必须渲染身份行`);
    assert.ok(document.getElementById('signal-freeze-banner').dataset.state);
  }

  const conflictText = panelText(await renderSample('S57-CONFLICT'));
  assert.ok(conflictText.includes('数据不一致：信号记录与硬条件结论冲突，按未成立展示'));
  assert.ok(!conflictText.includes('满足入场条件'));

  // catalog ↔ output/issue-57/samples/*.json 深相等（生成物不得漂移）。
  for (const [recordId, record] of records) {
    const filePath = path.join(repoRoot, 'output', 'issue-57', 'samples', `sample-${recordId}.json`);
    const fromDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(fromDisk, JSON.parse(JSON.stringify(record)), `${recordId} JSON 漂移`);
  }
});

test('A10：面板文本无禁词；面板按钮无交易动作词', async () => {
  const document = await renderSample('S57-S16');
  const text = panelText(document);

  for (const word of FORBIDDEN_WORDS) {
    assert.ok(!text.includes(word), `A10 面板不得出现「${word}」`);
  }

  for (const button of panelButtons(document)) {
    assert.doesNotMatch(button.textContent, /买|卖|下单|平仓|撤单|确认入场|提交委托/, `A10 交易按钮：${button.textContent}`);
  }
});

test('渲染进程一次加载后不随交易快照刷新（panel 内容稳定）', async () => {
  const document = await renderSample('S57-S16');
  const before = panelText(document);

  // 触发交易面板自己的「重新读取快照」：信号面板不应被重新渲染或改动。
  document.getElementById('trade-refresh').dispatch('click');
  await settle();
  assert.equal(panelText(document), before);
});
