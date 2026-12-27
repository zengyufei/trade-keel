/**
 * 连接与同步健康面板的渲染层测试（#66 / REQ-T7-03 · 切片 B）。
 *
 * 两层覆盖：
 * 1. **面板渲染函数单元级**：直接调用真实构建产物 `dist/renderer/live-health-panel.js`，
 *    用测试内自带的假 DOM 注入状态，逐条复跑设计 v1.2 §9 的 `V-01…V-20`、`A-01…A-27`、
 *    `B-01`／`B-02`，以及 R11 §1.5 / 设计 v1.3 §9 的 `V-21`（来源徽章）与 `A-28` 样张侧代理；
 * 2. **接线集成级**：把真实渲染进程产物 `dist/renderer/renderer.js` 跑在 `fake-dom.mjs`
 *    上，验证三个触发点（首载 / 点击 / 可见性）、`mode` 来自既有快照状态与读取中禁用。
 *
 * 静态扫描（`A-20…A-23`、`A-26`、`V-09`、`V-12`）只扫**面板新增源码**
 * `src/renderer/live-health-panel.ts`（R6 §3.3③口径）；不扫既有 `renderer.ts`。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import panelModule from '../dist/renderer/live-health-panel.js';
import { IPC_CHANNELS, IPC_MANIFEST } from '../dist/main/ipc-manifest.js';
import { createHostApi } from '../dist/preload/host-api.js';
import { stripComments } from '../scripts/scan-trade-boundary.mjs';
import { createFakeBridge } from './ipc-helpers.mjs';
import { createFakeDom, readProjectFile } from './fake-dom.mjs';

const { renderLiveHealthPanel } = panelModule;

/* -------------------------------------------------------------------------- */
/* 夹具                                                                        */
/* -------------------------------------------------------------------------- */

const T_EVAL = '2026-12-26T09:15:02Z';
const T_RECON = '2026-12-26T09:12:33Z';
const T_ALERT = '2026-12-26T09:15:02Z';

const ACCOUNT_MASKED = 'acct_****7F3A';
const ACCOUNT_PATTERN = /acct_[A-Za-z0-9_-]{1,}/;

function alert(overrides = {}) {
  return {
    category: 'connection',
    diagnostic: 'query_failed',
    occurred_at: T_ALERT,
    detail: '实盘只读健康输入读取失败',
    entity_masked: 'invalid',
    ...overrides,
  };
}

function view(overrides = {}) {
  return {
    mode: 'live',
    account_masked: ACCOUNT_MASKED,
    level: 'healthy',
    green_safety_allowed: true,
    has_reconcile_result: true,
    last_successful_reconcile_at: T_RECON,
    evaluated_at: T_EVAL,
    alerts: [],
    new_risk_allowed: false,
    managed: false,
    data_source: 'synthetic',
    ...overrides,
  };
}

/** 13 行状态矩阵（设计 §3.1）：M-1…M-9 视图，M-10…M-13 读取中 / 失败态。 */
const M = {
  M1: view(),
  M2: view({ has_reconcile_result: false, last_successful_reconcile_at: null }),
  M3: view({
    level: 'degraded',
    green_safety_allowed: false,
    alerts: [alert({ category: 'consistency', diagnostic: 'sync.unknown', detail: '同步结论存在未知条目' })],
  }),
  M4: view({
    level: 'unknown',
    green_safety_allowed: false,
    alerts: [alert({ category: 'connection', diagnostic: 'query_failed' })],
  }),
  M5: view({
    level: 'unknown',
    green_safety_allowed: false,
    has_reconcile_result: false,
    last_successful_reconcile_at: null,
    alerts: [
      alert({
        category: 'freshness',
        diagnostic: 'snapshot_stale',
        detail: '行情快照已超过允许的新鲜度窗口。',
      }),
    ],
  }),
  M6: view({
    level: 'unknown',
    green_safety_allowed: false,
    alerts: [
      alert({
        category: 'freshness',
        diagnostic: 'snapshot_time_invalid',
        detail: '行情快照观测时间无效。',
      }),
    ],
  }),
  M7: view({
    level: 'unknown',
    green_safety_allowed: false,
    alerts: [alert({ category: 'consistency', diagnostic: 'sync.unknown', detail: '同步结论存在未知条目' })],
  }),
  M8: view({
    level: 'unknown',
    green_safety_allowed: false,
    has_reconcile_result: false,
    last_successful_reconcile_at: null,
    alerts: [
      alert({
        category: 'completeness',
        diagnostic: 'rule_checks_not_evaluated',
        detail: '本轮交叉对账未实际执行。',
      }),
    ],
  }),
  M9: view({
    level: 'unknown',
    green_safety_allowed: false,
    alerts: [
      alert({
        category: 'completeness',
        diagnostic: 'rule_checks_not_evaluated',
        occurred_at: '2026-12-26T09:15:03Z',
        detail: '本轮交叉对账未实际执行。',
      }),
      alert({ category: 'consistency', diagnostic: 'sync.unknown', occurred_at: '2026-12-26T09:15:02Z' }),
      alert({
        category: 'freshness',
        diagnostic: 'snapshot_stale',
        occurred_at: '2026-12-26T09:15:04Z',
        detail: '行情快照已超过允许的新鲜度窗口。',
      }),
      alert({
        category: 'connection',
        diagnostic: 'source_not_verified',
        occurred_at: '2026-12-26T09:15:01Z',
        detail: '只读快照来源未验证。',
      }),
    ],
  }),
};

const FAILURE_M10 = { kind: 'failure', code: 'ipc_internal', read_at: '2026-12-26T09:15:04Z', mode: 'live' };
const FAILURE_M11 = { kind: 'failure', code: 'ipc_bad_args', read_at: '2026-12-26T09:15:05Z', mode: 'live' };
const FAILURE_M12_SANDBOX = { kind: 'failure', code: 'ipc_internal', read_at: '2026-12-26T09:15:06Z', mode: 'sandbox' };
const FAILURE_M12_DEMO = { kind: 'failure', code: 'ipc_internal', read_at: '2026-12-26T09:15:07Z', mode: 'demo' };
const FAILURE_MODE_NULL = { kind: 'failure', code: 'ipc_internal', read_at: '2026-12-26T09:15:08Z', mode: null };
const LOADING = { kind: 'loading' };

const VIEW_STATES = [M.M1, M.M2, M.M3, M.M4, M.M5, M.M6, M.M7, M.M8, M.M9];
const ALL_INPUTS = [
  ...VIEW_STATES.map(value => ({ kind: 'view', view: value })),
  FAILURE_M10,
  FAILURE_M11,
  FAILURE_M12_SANDBOX,
  FAILURE_M12_DEMO,
  FAILURE_MODE_NULL,
  LOADING,
];

/* -------------------------------------------------------------------------- */
/* 测试内假 DOM（支持属性、dataset、子树与监听）                               */
/* -------------------------------------------------------------------------- */

function createElement(tagName) {
  const element = {
    tagName,
    className: '',
    id: '',
    type: '',
    role: '',
    hidden: false,
    disabled: false,
    dataset: {},
    attributes: {},
    childNodes: [],
    listeners: {},
    _text: '',
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          element._text += node;
        } else {
          element.childNodes.push(node);
        }
      }
    },
    replaceChildren(...nodes) {
      element.childNodes = [];
      element._text = '';
      element.append(...nodes);
    },
    setAttribute(name, value) {
      element.attributes[name] = String(value);
      if (name === 'id') {
        element.id = String(value);
      }
    },
    getAttribute(name) {
      return element.attributes[name];
    },
    addEventListener(type, handler) {
      if (!element.listeners[type]) {
        element.listeners[type] = [];
      }
      element.listeners[type].push(handler);
    },
    dispatch(type, event = {}) {
      for (const handler of element.listeners[type] ?? []) {
        handler(event);
      }
    },
    get textContent() {
      return element._text + element.childNodes.map(child => child.textContent).join('');
    },
    set textContent(value) {
      element._text = String(value);
      element.childNodes = [];
    },
  };
  return element;
}

function createTestDom(html) {
  const registry = new Map();
  const tagPattern = /<([a-zA-Z][\w-]*)\b[^>]*?\bid="([^"]+)"/g;
  let match = tagPattern.exec(html);
  while (match !== null) {
    const element = createElement(match[1].toLowerCase());
    element.id = match[2];
    registry.set(match[2], element);
    match = tagPattern.exec(html);
  }
  const document = {
    getElementById(id) {
      return registry.get(id) ?? null;
    },
    createElement(tagName) {
      return createElement(tagName);
    },
  };
  return { document, registry };
}

const PANEL_TEXT_IDS = [
  'live-health-mode',
  'live-health-account',
  'live-health-refresh',
  'live-health-source',
  'live-health-source-note',
  'live-health-status',
  'live-health-meta',
  'live-health-reconcile',
  'live-health-alerts',
  'live-health-alerts-empty',
  'live-health-note',
];

function walk(node, seen = new Set()) {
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

function panelNodes(dom) {
  const nodes = [];
  for (const id of PANEL_TEXT_IDS) {
    const root = dom.registry.get(id);
    if (root !== undefined) {
      nodes.push(...walk(root, new Set()));
    }
  }
  return nodes;
}

function panelText(dom) {
  return panelNodes(dom)
    .map(element => element.textContent ?? '')
    .join('\n');
}

function panelAttributeValues(dom) {
  const rows = [];
  for (const element of panelNodes(dom)) {
    for (const [name, value] of Object.entries(element.attributes ?? {})) {
      rows.push([name, String(value)]);
    }
    for (const [name, value] of Object.entries(element.dataset ?? {})) {
      rows.push([`data-${name}`, String(value)]);
    }
    if (element.id) {
      rows.push(['id', element.id]);
    }
    if (element.className) {
      rows.push(['class', element.className]);
    }
    if (element.type) {
      rows.push(['type', element.type]);
    }
    if (element.role) {
      rows.push(['role', element.role]);
    }
  }
  return rows;
}

function renderInto(dom, input) {
  globalThis.document = dom.document;
  renderLiveHealthPanel(input);
}

function makeDom() {
  return createTestDom(readProjectFile('src/renderer/index.html'));
}

function renderState(input) {
  const dom = makeDom();
  renderInto(dom, input);
  return dom;
}

function textOf(dom, id) {
  return dom.registry.get(id)?.textContent ?? '';
}

function statusTone(dom) {
  return dom.registry.get('live-health-status')?.dataset.tone;
}

function badges(dom) {
  return panelNodes(dom).filter(element => element.className === 'badge');
}

function hasGreenElement(dom) {
  return (
    statusTone(dom) === 'ok' ||
    badges(dom).some(badge => badge.dataset.state === 'ready')
  );
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ruleBody(css, selector) {
  const found = new RegExp(`${escapeRegExp(selector)}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(found, `未找到 CSS 规则 ${selector}`);
  return found[1];
}

/** 抽取 `index.html` 中指定 id 的 `<section>` 子树（按标签配对，不做 HTML 解析）。 */
function sectionHtml(html, id) {
  const idIndex = html.indexOf(`id="${id}"`);
  assert.ok(idIndex >= 0, `index.html 缺少 #${id}`);
  const start = html.lastIndexOf('<section', idIndex);
  const pattern = /<section\b[^>]*>|<\/section>/g;
  pattern.lastIndex = start;
  let depth = 0;
  let match = pattern.exec(html);
  while (match !== null) {
    depth += match[0].startsWith('</') ? -1 : 1;
    if (depth === 0) {
      return html.slice(start, match.index + match[0].length);
    }
    match = pattern.exec(html);
  }
  throw new Error(`#${id} 的 section 未闭合`);
}

/** 给定位置处的开放标签栈（只用于断言兄弟/父子关系）。 */
function tagStackAt(html, index) {
  const pattern = /<\/?([a-zA-Z][\w-]*)([^>]*)>/g;
  const stack = [];
  let match = pattern.exec(html);
  while (match !== null && match.index < index) {
    const name = match[1].toLowerCase();
    if (match[0].startsWith('</')) {
      const at = stack.lastIndexOf(name);
      if (at >= 0) {
        stack.length = at;
      }
    } else {
      stack.push(name);
    }
    match = pattern.exec(html);
  }
  return stack;
}

/** `<div>` 开放标签的配对结束位置（返回闭合标签之后的下标）。 */
function divEnd(html, start) {
  const pattern = /<div\b[^>]*>|<\/div>/g;
  pattern.lastIndex = start;
  let depth = 0;
  let match = pattern.exec(html);
  while (match !== null) {
    depth += match[0].startsWith('</') ? -1 : 1;
    if (depth === 0) {
      return match.index + match[0].length;
    }
    match = pattern.exec(html);
  }
  throw new Error('div 未闭合');
}

/* -------------------------------------------------------------------------- */
/* V-01 / V-02 / V-03 / V-20：绿色安全只在该出现时出现                         */
/* -------------------------------------------------------------------------- */

test('V-01 + A-03 + A-01 + A-11：M-1 健康且有对账结果，绿色安全与限定主句同时出现', () => {
  const dom = renderState({ kind: 'view', view: M.M1 });
  const text = panelText(dom);

  assert.equal(statusTone(dom), 'ok');
  assert.ok(text.includes('● 安全'), 'M-1 徽章必须是「● 安全」');
  assert.ok(text.includes('同步健康 · 本轮对账通过'), 'A-03：安全徽章必须与限定主句同时出现');
  assert.ok(text.includes('模式：live'), 'A-01：头部含模式原串');
  assert.ok(text.includes(`账户：${ACCOUNT_MASKED}`), 'A-02a：头部含掩码账户原串');
  assert.ok(text.includes(`本次评估：${T_EVAL}（UTC）`), 'A-11：状态区 meta 含 evaluated_at 原串 + （UTC）');
  assert.ok(!text.includes('历史记录，不代表本轮结论'), 'M-1 不追加历史括注');
});

test('V-02 + A-07：M-2 healthy 但无成功对账 ⇒ 强制不绿，主句仍按 level', () => {
  const dom = renderState({ kind: 'view', view: M.M2 });
  const text = panelText(dom);

  assert.ok(!hasGreenElement(dom), 'V-02：has_reconcile_result=false 强制不绿');
  assert.equal(statusTone(dom), 'warn');
  assert.ok(text.includes('▲ 健康 · 未确认'));
  assert.ok(text.includes('同步健康 · 本次运行内尚无成功对账记录'));
  assert.ok(text.includes('历史记录，不代表本轮结论') === false);
});

test('V-03 + A-04 + A-06 + A-10：M-3 降级显示部分未知、无绿色、历史括注', () => {
  const dom = renderState({ kind: 'view', view: M.M3 });
  const text = panelText(dom);

  assert.ok(!hasGreenElement(dom), 'A-06：green_safety_allowed=false 不得出现绿色');
  assert.equal(statusTone(dom), 'warn');
  assert.ok(text.includes('▲ 部分未知'));
  assert.ok(text.includes('同步降级 · 存在未知或未完成项'));
  assert.ok(text.includes(`最后成功对账：${T_RECON}（UTC）`));
  assert.ok(text.includes('历史记录，不代表本轮结论'), 'A-10：level≠healthy 且有历史值追加括注');
});

test('V-20：读取中同一帧无绿色元素（data-tone=ok / data-state=ready 均不出现）', () => {
  const dom = renderState(LOADING);
  assert.ok(!hasGreenElement(dom));
  assert.ok(statusTone(dom) !== 'ok');
  assert.ok(!badges(dom).some(badge => badge.dataset.state === 'ready'));
});

/* -------------------------------------------------------------------------- */
/* A-05 / A-09 / A-12…A-16：未知态文案、四类告警与字段原串                     */
/* -------------------------------------------------------------------------- */

test('A-05 + A-09 + A-10：M-4 未知 · 连接类主句、历史对账时间与括注', () => {
  const dom = renderState({ kind: 'view', view: M.M4 });
  const text = panelText(dom);

  assert.ok(!hasGreenElement(dom), 'A-06：unknown 不得出现绿色');
  assert.equal(statusTone(dom), 'bad');
  assert.ok(text.includes('▲ 状态未知'));
  assert.ok(text.includes('健康未知 · 连接或同步失败'), 'A-05：主句含「健康未知 · …」');
  assert.ok(text.includes(`最后成功对账：${T_RECON}（UTC）`), 'A-09：含 ISO 原串 + （UTC）');
  assert.ok(text.includes('历史记录，不代表本轮结论'));
});

test('V-06 + A-08：M-5 无成功对账 ⇒ 「本次运行内尚无成功对账记录」且无旧时间串', () => {
  const dom = renderState({ kind: 'view', view: M.M5 });
  const text = panelText(dom);

  assert.ok(!hasGreenElement(dom));
  assert.equal(statusTone(dom), 'bad');
  assert.ok(text.includes('健康未知 · 数据已过期'));
  assert.ok(text.includes('最后成功对账：本次运行内尚无成功对账记录'), 'A-08：含本次运行内 + 尚无成功对账记录');
  assert.ok(!text.includes(T_RECON), 'V-06：null 样张不得出现任何旧对账时间串');
});

test('A-12：四类告警样张分别出现「连接」「新鲜度」「一致性」「完整性」', () => {
  const cases = [
    [M.M4, '连接'],
    [M.M5, '新鲜度'],
    [M.M7, '一致性'],
    [M.M8, '完整性'],
  ];
  for (const [state, word] of cases) {
    const dom = renderState({ kind: 'view', view: state });
    assert.ok(panelText(dom).includes(word), `A-12：缺少类别文字「${word}」`);
  }
});

test('A-13 + A-14 + A-15 + A-16 + V-04：告警条目 diagnostic / detail / entity / occurred_at 原串齐全', () => {
  const dom = renderState({ kind: 'view', view: M.M4 });
  const text = panelText(dom);
  const item = dom.registry.get('live-health-alerts').childNodes[0];

  assert.ok(text.includes('query_failed'), 'A-13：diagnostic 原串');
  assert.ok(text.includes('实盘只读健康输入读取失败'), 'A-14：detail 原串');
  assert.ok(text.includes('invalid'), 'A-15：entity_masked 原串');
  assert.ok(text.includes(`${T_ALERT}（UTC）`), 'A-16：occurred_at 原串');

  // V-04：每条告警同时含类别文字、时间与固定文案。
  const itemText = item.textContent;
  assert.ok(itemText.includes('连接'), 'V-04：类别文字');
  assert.ok(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.test(itemText), 'V-04：时间');
  assert.ok(itemText.includes('实盘只读健康输入读取失败'), 'V-04：固定文案');
});

/* -------------------------------------------------------------------------- */
/* V-14 / V-16 / M-9：多类别并存逐条、顺序与主句                               */
/* -------------------------------------------------------------------------- */

test('V-14 + V-16：M-9 四个告警 ⇒ 4 个 <li>，逐条平铺、无汇总、无折叠', () => {
  const dom = renderState({ kind: 'view', view: M.M9 });
  const list = dom.registry.get('live-health-alerts');
  const items = list.childNodes;
  const text = panelText(dom);

  assert.equal(items.length, M.M9.alerts.length, 'V-14：alerts.length = N ⇒ N 个 <li>');
  assert.ok(items.every(item => item.tagName === 'li'));
  assert.ok(!text.includes('共 4 条'), 'V-14：不得有「共 N 条」汇总句');
  assert.ok(!text.includes('<details'), 'V-14：不得有 details / summary');
  assert.ok(!text.includes('展开'), 'V-14：不得有展开交互');

  // 排序：connection → freshness → consistency → completeness（设计 §5.4）。
  assert.ok(items[0].textContent.includes('source_not_verified'));
  assert.ok(items[1].textContent.includes('snapshot_stale'));
  assert.ok(items[2].textContent.includes('sync.unknown'));
  assert.ok(items[3].textContent.includes('rule_checks_not_evaluated'));

  // 主句取排序后首条类别（M-9）。
  assert.ok(text.includes('健康未知 · 连接或同步失败'));

  // V-16：diagnostic / detail / entity_mask 三者原串出现。
  for (const entry of M.M9.alerts) {
    assert.ok(text.includes(entry.diagnostic), `V-16 缺少 diagnostic ${entry.diagnostic}`);
    assert.ok(text.includes(entry.detail), `V-16 缺少 detail ${entry.detail}`);
    assert.ok(text.includes(entry.entity_masked), `V-16 缺少 entity_masked ${entry.entity_masked}`);
  }
});

test('V-14：M-1 无告警 ⇒ 0 个 <li>，空态用中性一行而非占位 li', () => {
  const dom = renderState({ kind: 'view', view: M.M1 });
  assert.equal(dom.registry.get('live-health-alerts').childNodes.length, 0);
  assert.equal(textOf(dom, 'live-health-alerts-empty'), '本轮无告警');
  assert.equal(dom.registry.get('live-health-alerts-empty').hidden, false);
});

/* -------------------------------------------------------------------------- */
/* V-07 / A-18 / B-02 / A-02c：失败态三要素与读取时间措辞                       */
/* -------------------------------------------------------------------------- */

test('V-07 + A-18 + B-02：M-10 失败态含健康未知 + ipc_internal + 读取时间（本机）', () => {
  const dom = renderState(FAILURE_M10);
  const text = panelText(dom);

  assert.ok(!hasGreenElement(dom), 'V-07：不得有上一次快照的绿色安全残留');
  assert.equal(statusTone(dom), 'unavailable');
  assert.ok(text.includes('健康未知'), 'A-18：主句「健康未知」');
  assert.ok(text.includes('ipc_internal'), 'A-18：稳定短码原样');
  assert.ok(
    text.includes(`读取时间（本机）：${FAILURE_M10.read_at}（UTC）`),
    'B-02 / C-5：读取时间（本机）',
  );
  assert.ok(!text.includes('评估时刻'), 'B-02：不得称为「评估时刻」');
  assert.ok(!text.includes('本次评估：'), 'B-02：失败态不出现 evaluated_at 视觉位');
  assert.equal(textOf(dom, 'live-health-meta'), '', 'B-02：状态区 meta 在失败态为空');
  for (const forbidden of ['Error', ' at ', '/Users', '/var/', 'stack']) {
    assert.ok(!text.includes(forbidden), `A-18：不得出现 ${forbidden}`);
  }
});

test('A-18 + A-02c：M-11 参数非法显示 ipc_bad_args，且无任何账户形态', () => {
  const dom = renderState(FAILURE_M11);
  const text = panelText(dom);

  assert.ok(text.includes('健康未知'));
  assert.ok(text.includes('ipc_bad_args'));
  assert.ok(text.includes('读取时间（本机）'));
  assert.ok(!ACCOUNT_PATTERN.test(text), 'A-02c：失败态不得出现任何 acct_ 形态');
  // 模式提示保留，账户不保留。
  assert.ok(text.includes('模式：live'));
  assert.equal(textOf(dom, 'live-health-account'), '');
});

test('A-19 + A-02c：M-12 sandbox / demo ⇒ 「当前模式无实盘健康语义」，无账户形态', () => {
  for (const input of [FAILURE_M12_SANDBOX, FAILURE_M12_DEMO]) {
    const dom = renderState(input);
    const text = panelText(dom);
    assert.ok(text.includes('当前模式无实盘健康语义'), 'A-19：非 live 文案');
    assert.ok(text.includes(`模式：${input.mode}`));
    assert.ok(!text.includes('健康未知'), 'M-12 不得与 M-10 文案互窜');
    assert.ok(!ACCOUNT_PATTERN.test(text), 'A-02c：失败态无 acct_ 形态');
  }
});

test('A-19：mode=null ⇒ M-10「健康未知」+「模式：未提供」，不含非 live 文案', () => {
  const dom = renderState(FAILURE_MODE_NULL);
  const text = panelText(dom);

  assert.ok(text.includes('健康未知'), 'A-19：mode=null 按 M-10');
  assert.ok(text.includes('模式：未提供'));
  assert.ok(!text.includes('当前模式无实盘健康语义'), 'A-19：两套文案不得互窜');
});

/* -------------------------------------------------------------------------- */
/* V-05 / A-02：面板子树掩码与账户明文（三段式）                               */
/* -------------------------------------------------------------------------- */

test('V-05(a) + A-02a：M-1…M-9 头部都有 mode 与 account_masked 原串', () => {
  for (const state of VIEW_STATES) {
    const dom = renderState({ kind: 'view', view: state });
    const text = panelText(dom);
    assert.ok(text.includes('模式：live'), `V-05(a) 缺少 mode：${state.level}`);
    assert.ok(text.includes(`账户：${state.account_masked}`), `V-05(a) 缺少 account_masked：${state.level}`);
  }
});

test('A-02b + V-05(b)：全部状态子树文本与全部属性值按 acct_ 正则零命中', () => {
  for (const input of ALL_INPUTS) {
    const dom = renderState(input);
    const text = panelText(dom);
    assert.ok(!ACCOUNT_PATTERN.test(text), `A-02b 文本命中：${JSON.stringify(input.kind)}`);
    for (const [name, value] of panelAttributeValues(dom)) {
      assert.ok(!ACCOUNT_PATTERN.test(value), `A-02b 属性 ${name} 命中：${value}`);
    }
    assert.ok(!text.includes('account_id'), 'A-02b：无 account_id 字段名');
    assert.ok(!text.includes('account_display_name'), 'A-02b：无 account_display_name 字段名');
  }
});

test('A-02c + V-05(c)：失败态与读取中不出现任何 acct_ 形态（含掩码占位）与旧值', () => {
  for (const input of [FAILURE_M10, FAILURE_M11, FAILURE_M12_SANDBOX, FAILURE_M12_DEMO, FAILURE_MODE_NULL, LOADING]) {
    const dom = renderState(input);
    const text = panelText(dom);
    assert.ok(!text.includes('acct_'), `A-02c：不得出现 acct_ 占位（${input.kind}）`);
    assert.ok(!ACCOUNT_PATTERN.test(text));
  }
  // 防放水第 1 条：面板子树源码文本不得含 acct_ 字面量。
  const html = sectionHtml(readProjectFile('src/renderer/index.html'), 'live-health-panel');
  assert.ok(!ACCOUNT_PATTERN.test(html), '骨架不得含 acct_ 字面量');
});

test('V-05 全页证据：全页明文命中计数只作证据输出，不进判据', () => {
  const dom = renderState({ kind: 'view', view: M.M1 });
  // 既有 trade:snapshot 账户展示不在本票治理范围（item 352）；这里只记录。
  const pageText = [...dom.registry.values()].map(element => element.textContent).join('\n');
  const hits = [...pageText.matchAll(new RegExp(ACCOUNT_PATTERN.source, 'g'))].length;
  // 面板子树只展示掩码原串（`acct_****` 不匹配账户形态正则），命中应为 0。
  assert.equal(hits, 0, `面板子树 acct_ 形态命中（证据）：${hits}`);
});

/* -------------------------------------------------------------------------- */
/* V-19 / V-20 + PMBot 读取中禁用：读取中清空全部旧值                          */
/* -------------------------------------------------------------------------- */

test('V-19 + V-20：M-1 → M-13 清空六项旧值，只留读取中主句与徽章，刷新禁用', () => {
  const dom = makeDom();
  renderInto(dom, { kind: 'view', view: M.M1 });
  const before = panelText(dom);
  assert.ok(before.includes(ACCOUNT_MASKED));
  assert.ok(before.includes('模式：live'));

  renderInto(dom, LOADING);
  const after = panelText(dom);

  for (const oldValue of [
    ACCOUNT_MASKED,
    '模式：live',
    '同步健康 · 本轮对账通过',
    T_EVAL,
    T_RECON,
    'query_failed',
    '● 安全',
  ]) {
    assert.ok(!after.includes(oldValue), `V-19：读取中不得出现旧值「${oldValue}」`);
  }
  assert.ok(after.includes('正在读取健康状态…'));
  assert.ok(after.includes('◌ 读取中'));
  assert.ok(!hasGreenElement(dom), 'V-20：读取中无绿色元素');
  assert.ok(!ACCOUNT_PATTERN.test(after));

  const refresh = dom.registry.get('live-health-refresh');
  assert.equal(refresh.disabled, true, 'PMBot：读取中刷新按钮必须 disabled');
  assert.ok(after.includes('刷新健康状态'), '控件可留，行为禁用');
});

test('V-10：同一视图重复渲染不重播状态区文本；meta 不在 aria-live 状态容器内', () => {
  const dom = renderState({ kind: 'view', view: M.M1 });
  const status = dom.registry.get('live-health-status');
  const first = status.textContent;
  renderInto(dom, { kind: 'view', view: M.M1 });
  assert.equal(status.textContent, first, 'V-10：内容未变时不重复更新状态区');
  assert.ok(status.childNodes.every(child => child.id !== 'live-health-meta'));
  assert.equal(status.childNodes.length, 2, '状态容器只含徽章与主句');

  // 刷新按钮键盘可达：有视图时可聚焦（未禁用、未设 tabindex=-1）。
  const refresh = dom.registry.get('live-health-refresh');
  assert.equal(refresh.disabled, false);
  assert.notEqual(refresh.attributes.tabindex, '-1');

  const html = sectionHtml(readProjectFile('src/renderer/index.html'), 'live-health-panel');
  assert.ok(/role="status"/.test(html) && /aria-live="polite"/.test(html), 'V-18/V-10：状态区 aria-live');
});

/* -------------------------------------------------------------------------- */
/* V-17：成功 → 失败不残留绿色与对账时间                                       */
/* -------------------------------------------------------------------------- */

test('V-17：成功样张 → 失败样张后无绿色安全元素、无成功样张的对账时间文本', () => {
  const dom = makeDom();
  renderInto(dom, { kind: 'view', view: M.M1 });
  assert.ok(panelText(dom).includes(T_RECON));

  renderInto(dom, FAILURE_M10);
  const after = panelText(dom);
  assert.ok(!hasGreenElement(dom));
  assert.ok(!after.includes(T_RECON), 'V-17：不得残留成功样张的对账时间');
  assert.ok(!after.includes(T_EVAL), 'V-17：不得残留成功样张的评估时刻');
});

/* -------------------------------------------------------------------------- */
/* V-08 / V-13 / A-25 / A-27 / A-24 / V-12：控件、禁词与时间措辞                */
/* -------------------------------------------------------------------------- */

const ACTION_WORDS = ['买入', '卖出', '开仓', '下单', '撤单', '建议', '推荐', '可交易', '托管已启用'];
const DETERMINISM_WORDS = ['从未', '历史上从未', '一直', '永久', '从来没有'];
const RELATIVE_WORDS = ['剩余', '倒计时', '分钟后', '秒前', '小时后', '实时'];

test('V-08 + V-13：面板子树唯一可聚焦控件为只读刷新按钮，无 form/input/select/textarea/a', () => {
  for (const input of ALL_INPUTS) {
    const dom = renderState(input);
    const nodes = panelNodes(dom);
    const controls = nodes.filter(element =>
      ['button', 'input', 'select', 'textarea', 'form', 'a'].includes(element.tagName),
    );
    assert.equal(controls.length, 1, `V-08：唯一控件（${input.kind}）`);
    assert.equal(controls[0].tagName, 'button');
    assert.equal(controls[0].id, 'live-health-refresh');
    assert.ok(controls[0].textContent.includes('刷新健康状态'), 'V-13：文案含「刷新健康状态」');
    assert.equal(controls[0].type, 'button', 'V-13：type=button');
  }

  const section = sectionHtml(readProjectFile('src/renderer/index.html'), 'live-health-panel');
  for (const tag of ['<form', '<input', '<select', '<textarea', '<a ']) {
    assert.ok(!section.includes(tag), `V-08：面板骨架不得含 ${tag}`);
  }
  assert.equal([...section.matchAll(/id="live-health-refresh"/g)].length, 1);
});

test('A-25 + A-27：面板全部文本无交易动作措辞与确定性禁词', () => {
  for (const input of ALL_INPUTS) {
    const text = panelText(renderState(input));
    for (const word of ACTION_WORDS) {
      assert.ok(!text.includes(word), `A-25：不得出现「${word}」（${input.kind}）`);
    }
    for (const word of DETERMINISM_WORDS) {
      assert.ok(!text.includes(word), `A-27：不得出现「${word}」（${input.kind}）`);
    }
  }
});

test('A-24 + V-12：无相对时间 / 倒计时 / 实时文案', () => {
  for (const input of ALL_INPUTS) {
    const text = panelText(renderState(input));
    for (const word of RELATIVE_WORDS) {
      assert.ok(!text.includes(word), `A-24/V-12：不得出现「${word}」`);
    }
  }
});

/* -------------------------------------------------------------------------- */
/* A-17：不显示恒 false 字段值，底部边界句存在                                  */
/* -------------------------------------------------------------------------- */

test('A-17：不出现 new_risk_allowed / managed 字段名或布尔值，底部边界句存在', () => {
  const text = panelText(renderState({ kind: 'view', view: M.M1 }));
  assert.ok(!text.includes('new_risk_allowed'));
  assert.ok(!text.includes('managed'));
  assert.ok(!text.includes('false'), 'A-17：不显示恒 false 布尔值');
  assert.ok(text.includes('本面板为只读健康信息：不提供任何交易动作，不改变风险与托管配置。'));
});

/* -------------------------------------------------------------------------- */
/* V-15：全部时间串为 ISO 8601 UTC 秒级                                        */
/* -------------------------------------------------------------------------- */

test('V-15：面板内所有时间串一律形如 YYYY-MM-DDTHH:MM:SSZ', () => {
  const states = [
    ...VIEW_STATES.map(value => ({ kind: 'view', view: value })),
    FAILURE_M10,
    FAILURE_M11,
    FAILURE_M12_DEMO,
  ];
  for (const input of states) {
    const text = panelText(renderState(input));
    const matches = [...text.matchAll(/\d{4}-\d{2}-\d{2}T[\w:.\-]+Z/g)].map(match => match[0]);
    assert.ok(matches.length > 0, '面板必有至少一个时间串');
    for (const value of matches) {
      assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, `V-15：${value}`);
    }
  }
});

test('V-15：小数秒展示归一到秒级（UTC 不变、不本地化）', () => {
  const viewWithFraction = view({ evaluated_at: '2026-12-26T09:15:02.987Z' });
  const text = panelText(renderState({ kind: 'view', view: viewWithFraction }));
  assert.ok(text.includes('本次评估：2026-12-26T09:15:02Z（UTC）'));
  assert.ok(!text.includes('.987'));
});

/* -------------------------------------------------------------------------- */
/* V-11 / V-18 / B-01：DOM 顺序、结构与告警区滚动                              */
/* -------------------------------------------------------------------------- */

test('V-11：页面 DOM 顺序 mode-banner → time-gate-panel → live-health-panel → signal-evidence-panel', () => {
  const html = readProjectFile('src/renderer/index.html');
  const order = ['id="mode-banner"', 'id="time-gate-panel"', 'id="live-health-panel"', 'id="signal-evidence-panel"'];
  let previous = -1;
  for (const token of order) {
    const index = html.indexOf(token);
    assert.ok(index > previous, `V-11：${token} 顺序不对`);
    previous = index;
  }
});

test('V-18：面板结构 role=region / aria-labelledby / 标题 tabindex=-1 / 告警 ul 无 aria-live', () => {
  const section = sectionHtml(readProjectFile('src/renderer/index.html'), 'live-health-panel');

  assert.match(section, /role="region"/);
  assert.match(section, /aria-labelledby="live-health-heading"/);
  assert.match(section, /<h2 id="live-health-heading" tabindex="-1">/);
  assert.match(section, /id="live-health-status"[^>]*role="status"/s);
  assert.match(section, /id="live-health-status"[^>]*aria-live="polite"/s);
  assert.match(section, /<ul id="live-health-alerts" class="health-alerts">/);
  const listTag = /<ul id="live-health-alerts"[^>]*>/.exec(section)[0];
  assert.ok(!listTag.includes('aria-live'), 'V-18：告警列表无 aria-live');

  // 徽章一律「图标 + 文字」：M-4 告警徽章含图标与类别文字。
  const dom = renderState({ kind: 'view', view: M.M4 });
  const alertBadge = badges(dom).find(badge => badge.textContent.includes('连接'));
  assert.ok(alertBadge);
  assert.match(alertBadge.textContent, /^[^\w\u4e00-\u9fff]\s?连接$/, 'V-18：图标 + 文字');
});

test('B-01 + B-02：头部与告警列表为兄弟节点、告警区自身滚动；失败态读取时间独立', () => {
  const html = readProjectFile('src/renderer/index.html');
  const section = sectionHtml(html, 'live-health-panel');

  const headTag = section.indexOf('<div class="panel__head">');
  const headStart = section.lastIndexOf('<div', headTag);
  assert.deepEqual(tagStackAt(section, headStart), ['section'], 'B-01：头部是 section 直接子节点');

  const ulTag = section.lastIndexOf('<ul', section.indexOf('id="live-health-alerts"'));
  assert.deepEqual(tagStackAt(section, ulTag), ['section'], 'B-01：告警列表是 section 直接子节点');
  assert.ok(ulTag > divEnd(section, headStart), 'B-01：告警列表在头部之后（兄弟，不在头部内）');
  assert.ok(!section.slice(headStart, divEnd(section, headStart)).includes('live-health-alerts'));

  const css = readProjectFile('src/renderer/renderer.css');
  const alertsBody = ruleBody(css, '.health-alerts');
  assert.match(alertsBody, /max-height:\s*240px/, 'B-01：告警区 max-height');
  assert.match(alertsBody, /overflow-y:\s*auto/, 'B-01：告警区内部纵向滚动');
  const headBody = ruleBody(css, '.panel__head');
  assert.ok(!headBody.includes('overflow'), 'B-01：头部不在滚动容器内');

  // B-02：失败态读取时刻在独立元素，状态区 meta 为空。
  const dom = renderState(FAILURE_M10);
  assert.equal(textOf(dom, 'live-health-meta'), '');
  assert.match(textOf(dom, 'live-health-reconcile'), /读取时间（本机）/);
});

/* -------------------------------------------------------------------------- */
/* V-21 / A-28 样张侧（R11 §1.3/§1.5，设计 v1.3 §3.5）：数据来源徽章            */
/* -------------------------------------------------------------------------- */

const SOURCE_TEXT = {
  synthetic: '本地合成数据（未接真实交易适配器）',
  adapter: '真实只读适配器',
};
const SOURCE_ICON = '◈';
const SOURCE_NOTE_TEXT = '绿色仅表示该数据来源链路自身健康，不代表真实账户的可信状态。';

const ADAPTER_VIEW = view({ data_source: 'adapter' });

function sourceBadgeOf(dom) {
  return dom.registry.get('live-health-source');
}

test('V-21：M-1…M-9 视图态逐字显示 synthetic 来源徽章（图标 + 文案）、限定语与同文案 aria-label', () => {
  for (const viewState of VIEW_STATES) {
    const dom = renderState({ kind: 'view', view: viewState });
    const badge = sourceBadgeOf(dom);
    assert.equal(badge.tagName, 'span', 'V-21：来源徽章是文本元素，不是 button/a/input');
    assert.equal(badge.textContent, `${SOURCE_ICON} ${SOURCE_TEXT.synthetic}`, 'V-21：synthetic 徽章逐字');
    assert.equal(
      badge.getAttribute('aria-label'),
      SOURCE_TEXT.synthetic,
      'V-21：aria-label 与可见文案逐字相同（可见文本的 ◈ 是装饰图标）',
    );
    assert.equal(badge.getAttribute('data-state'), 'plain', 'V-21：中性来源徽章 data-state=plain');
    assert.equal(badge.getAttribute('tabindex'), undefined, 'V-21：来源徽章不可聚焦');
    assert.equal(dom.registry.get('live-health-host').hidden, false, 'V-21：有视图时来源行可见');
    assert.equal(textOf(dom, 'live-health-source-note'), SOURCE_NOTE_TEXT, 'V-21：限定语逐字');
    assert.ok(!panelText(dom).includes(SOURCE_TEXT.adapter), 'V-21：synthetic 不得出现 adapter 文案');
  }
});

test('V-21（adapter 对照）：data_source=adapter ⇒「真实只读适配器」', () => {
  const dom = renderState({ kind: 'view', view: ADAPTER_VIEW });
  const badge = sourceBadgeOf(dom);
  assert.equal(badge.textContent, `${SOURCE_ICON} ${SOURCE_TEXT.adapter}`, 'V-21：adapter 文案逐字');
  assert.equal(badge.getAttribute('aria-label'), SOURCE_TEXT.adapter, 'V-21：adapter aria-label 同文案');
  assert.equal(textOf(dom, 'live-health-source-note'), SOURCE_NOTE_TEXT);
  assert.ok(!panelText(dom).includes(SOURCE_TEXT.synthetic), 'V-21：adapter 不得出现 synthetic 文案');
});

test('V-21（不显示）：M-13 / M-10 / M-11 / M-12 / mode=null 均不显示来源徽章与限定语', () => {
  for (const input of [
    LOADING,
    FAILURE_M10,
    FAILURE_M11,
    FAILURE_M12_SANDBOX,
    FAILURE_M12_DEMO,
    FAILURE_MODE_NULL,
  ]) {
    const dom = renderState(input);
    assert.equal(dom.registry.get('live-health-host').hidden, true, `V-21：来源行隐藏（${input.kind}）`);
    assert.equal(textOf(dom, 'live-health-source'), '', `V-21：徽章文本为空（${input.kind}）`);
    assert.equal(textOf(dom, 'live-health-source-note'), '', `V-21：限定语为空（${input.kind}）`);
    assert.equal(sourceBadgeOf(dom).getAttribute('aria-label'), '', `V-21：aria-label 清空（${input.kind}）`);
    const text = panelText(dom);
    for (const sourceText of [SOURCE_TEXT.synthetic, SOURCE_TEXT.adapter]) {
      assert.ok(!text.includes(sourceText), `V-21：不出现来源文案（${input.kind}）`);
    }
  }
});

test('V-21：M-1 → M-13 / M-10 清空来源行，不沿用上一次来源（与 R8 同口径）', () => {
  for (const next of [LOADING, FAILURE_M10, FAILURE_M12_SANDBOX]) {
    const dom = makeDom();
    renderInto(dom, { kind: 'view', view: M.M1 });
    assert.equal(textOf(dom, 'live-health-source'), `${SOURCE_ICON} ${SOURCE_TEXT.synthetic}`);
    renderInto(dom, next);
    assert.equal(textOf(dom, 'live-health-source'), '', `V-21：${next.kind} 不得沿用旧来源`);
    assert.equal(textOf(dom, 'live-health-source-note'), '');
  }
});

test('V-21：来源徽章不引入第二个可聚焦控件（面板内唯一可聚焦控件仍是 #live-health-refresh）', () => {
  for (const input of ALL_INPUTS) {
    const dom = renderState(input);
    const controls = panelNodes(dom).filter(element =>
      ['button', 'input', 'select', 'textarea', 'form', 'a'].includes(element.tagName),
    );
    assert.equal(controls.length, 1, `V-21：面板内唯一控件（${input.kind}）`);
    assert.equal(controls[0].id, 'live-health-refresh');
  }
  const section = sectionHtml(readProjectFile('src/renderer/index.html'), 'live-health-panel');
  const badgeTag = /<span id="live-health-source"[^>]*>/.exec(section);
  assert.ok(badgeTag, 'V-21：骨架含 #live-health-source');
  assert.ok(!/tabindex/.test(badgeTag[0]), 'V-21：来源徽章无 tabindex');
});

test('V-21：来源徽章与限定语按 acct_ 形态零命中、无禁词与交易动作词', () => {
  for (const dataSource of ['synthetic', 'adapter']) {
    const dom = renderState({ kind: 'view', view: view({ data_source: dataSource }) });
    const text = `${textOf(dom, 'live-health-source')}\n${textOf(dom, 'live-health-source-note')}`;
    assert.ok(!ACCOUNT_PATTERN.test(text), `V-21：来源行不得含 acct_ 形态（${dataSource}）`);
    for (const word of DETERMINISM_WORDS) {
      assert.ok(!text.includes(word), `V-21：来源行不得出现禁词「${word}」`);
    }
    for (const word of ACTION_WORDS) {
      assert.ok(!text.includes(word), `V-21：来源行不得出现交易动作词「${word}」`);
    }
    assert.ok(!text.includes('安全'), 'V-21：限定语刻意不含「安全」（A-03 同口径）');
  }
});

test('V-21（结构）：来源行在 panel__head 之后、状态区之前，独立一行且不在状态区内', () => {
  const section = sectionHtml(readProjectFile('src/renderer/index.html'), 'live-health-panel');
  const headTag = section.indexOf('<div class="panel__head">');
  const headEnd = divEnd(section, headTag);
  const hostStart = section.indexOf('id="live-health-host"');
  const statusStart = section.indexOf('id="live-health-status"');
  assert.ok(headEnd < hostStart, 'V-21：来源行在 panel__head 之后');
  assert.ok(hostStart < statusStart, 'V-21：来源行在状态区之前');

  const hostTag = /<div id="live-health-host"[^>]*>/.exec(section)[0];
  assert.match(hostTag, /role="note"/, 'V-21：来源行 role=note（不进 aria-live 播报）');
  assert.match(hostTag, /class="health-source"/, 'V-21：来源行 class=health-source');
  assert.match(hostTag, /hidden/, 'V-21：骨架默认隐藏（仅 M-1…M-9 渲染）');

  // 不并入等级状态区：来源徽章不在 #live-health-status 子树内。
  const statusTag = section.lastIndexOf('<div', statusStart);
  const statusEnd = divEnd(section, statusTag);
  assert.ok(!section.slice(statusTag, statusEnd).includes('live-health-source'), 'V-21：不与等级徽章同区');

  const css = readProjectFile('src/renderer/renderer.css');
  const noteBody = ruleBody(css, '.health-source__note');
  assert.match(noteBody, /var\(--text-secondary\)/, 'V-21：限定语复用既有 --muted 别名');
});

test('V-21 / A-28 样张侧：缺 data_source 或非法值 ⇒ 面板拒绝载荷，不猜来源、不显示徽章', () => {
  const missing = view();
  delete missing.data_source;
  for (const invalid of [missing, view({ data_source: undefined }), view({ data_source: null })]) {
    const dom = makeDom();
    assert.throws(() => renderInto(dom, { kind: 'view', view: invalid }), TypeError, 'V-21：缺失来源即拒绝');
    assert.equal(textOf(dom, 'live-health-source'), '');
  }
  for (const value of ['third', 'SYNTHETIC', 'Synthetic', '']) {
    const dom = makeDom();
    assert.throws(
      () => renderInto(dom, { kind: 'view', view: view({ data_source: value }) }),
      TypeError,
      `V-21：非法来源「${String(value)}」即拒绝`,
    );
    assert.equal(textOf(dom, 'live-health-source'), '');
  }
});

/* -------------------------------------------------------------------------- */
/* 静态扫描（面板新增源码）                                                    */
/* -------------------------------------------------------------------------- */

const PANEL_SOURCE = readProjectFile('src/renderer/live-health-panel.ts');
const PANEL_RUNTIME = stripComments(PANEL_SOURCE);

test('A-20 + R6 §3.3③：面板源不出现账户 / 请求追踪 / 一致性字段与交易快照锚点', () => {
  for (const token of [
    'account_id',
    'account_display_name',
    'request_id',
    'unknowns',
    'consistent',
    'unknown_state',
    'trade:snapshot',
    'getTradeSnapshot',
    'RENDERER_CALLABLE_CHANNELS',
  ]) {
    const pattern = new RegExp(`\\b${escapeRegExp(token)}\\b`);
    assert.ok(!pattern.test(PANEL_RUNTIME), `A-20：不得出现 ${token}`);
  }
});

test('A-26：面板源不引用任何写通道常量 / 方法，也不调用交易快照读取', () => {
  for (const token of [
    'tradeIntentSubmit',
    'tradeIntentCancel',
    'tradePositionClose',
    'tradeTimeGateSet',
    'launchAtLoginSet',
    'explicitQuit',
    'hideWindow',
    'submitTradeIntent',
    'cancelTradeIntent',
    'closeTradePosition',
    'setTradeTimeGate',
    'getTradeSnapshot',
  ]) {
    assert.ok(!PANEL_RUNTIME.includes(token), `A-26：不得引用 ${token}`);
  }
});

test('A-22：面板源无 ipcRenderer / contextBridge / 通用 invoke', () => {
  for (const token of ['ipcRenderer', 'contextBridge', 'invoke(']) {
    assert.ok(!PANEL_RUNTIME.includes(token), `A-22：不得出现 ${token}`);
  }
});

test('V-09 + A-21 + A-23：面板源无健康阈值常量、无 setInterval / setTimeout', () => {
  for (const token of ['30000', '30_000', 'MAX_DATA_AGE', 'LIVE_SYNC_MAX', 'setInterval', 'setTimeout']) {
    assert.ok(!PANEL_RUNTIME.includes(token), `V-09/A-21/A-23：不得出现 ${token}`);
  }
});

test('CSS：新增面板样式只复用既有语义别名，不引入新色值', () => {
  const css = readProjectFile('src/renderer/renderer.css');
  const marker = '连接与同步健康面板';
  const start = css.indexOf(marker);
  assert.ok(start >= 0, '缺少面板样式块');
  const block = css.slice(start);
  assert.ok(!/#[0-9a-fA-F]{3,8}/.test(block), '不得引入新色值');
  for (const alias of ['--state-met', '--state-waiting', '--state-rejected', '--state-missing']) {
    assert.ok(block.includes(alias), `未复用语义别名 ${alias}`);
  }
});

/* -------------------------------------------------------------------------- */
/* 接线集成：三个触发点、mode 来源、读取中禁用                                 */
/* -------------------------------------------------------------------------- */

function hostSnapshot() {
  return {
    host_state: 'ready',
    startup_error: null,
    services: [],
    sequence: 1,
    updated_at: '2026-12-26T09:00:00Z',
  };
}

function tradeSnapshot(mode) {
  return {
    mode,
    mode_label: mode === 'live' ? '实盘' : mode === 'demo' ? '虚拟盘' : '沙盘',
    mode_description: '测试用只读快照',
    account_id: 'acct_test_account_0001',
    account_display_name: '测试账户',
    venue: 'okx',
    connection_state: 'sample',
    connection_label: '样本连接',
    executable: mode === 'sandbox',
    execution_label: '样本执行入口',
    namespace: `${mode}/acct_test_account_0001`,
    updated_at: '2026-12-26T09:00:01Z',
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
    time_gate: null,
  };
}

async function settle(rounds = 12) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function fakePanelText(document) {
  return PANEL_TEXT_IDS.map(id => document.textOf(id)).join('\n');
}

function healthCalls(bridge) {
  return bridge.calls.filter(
    call => call.kind === 'invoke' && call.channel === IPC_CHANNELS.liveHealth,
  ).length;
}

async function renderBundle({ tradeMode = 'live', healthSeq = [], health } = {}) {
  const html = readProjectFile('src/renderer/index.html');
  const bundle = readProjectFile('dist/renderer/renderer.js');
  const { document } = createFakeDom(html);

  const visibilityListeners = [];
  document.visibilityState = 'visible';
  document.addEventListener = (type, listener) => {
    if (type === 'visibilitychange') {
      visibilityListeners.push(listener);
    }
  };
  document.dispatchVisibility = state => {
    document.visibilityState = state;
    for (const listener of visibilityListeners) {
      listener();
    }
  };

  const queue = [...healthSeq];
  let fallback = health;
  const bridge = createFakeBridge({
    [IPC_CHANNELS.snapshot]: hostSnapshot(),
    [IPC_CHANNELS.launchAtLoginGet]: false,
    [IPC_CHANNELS.tradeSnapshot]: tradeSnapshot(tradeMode),
    [IPC_CHANNELS.liveHealth]: () => {
      if (queue.length > 0) {
        const next = queue.shift();
        return typeof next === 'function' ? next() : next;
      }
      if (typeof fallback === 'function') {
        return fallback();
      }
      return fallback;
    },
  });
  const api = createHostApi(bridge);
  // #68 切片 B：渲染进程在 `window` 上挂 focus 监听；这里只记录并允许按需派发。
  const focusListeners = [];
  const windowStub = {
    tradeKeelHost: api,
    addEventListener: (type, listener) => {
      if (type === 'focus') {
        focusListeners.push(listener);
      }
    },
    dispatchFocus: () => {
      for (const listener of focusListeners) {
        listener();
      }
    },
  };
  const context = vm.createContext({
    window: windowStub,
    document,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    URL,
  });
  vm.runInContext(bundle, context, { filename: 'renderer.js' });
  await settle();
  return { document, bridge, api, window: windowStub };
}

test('接线：首载一次 / 点击一次 / 可见性一次，共三个触发点（无轮询）', async () => {
  const { document, bridge } = await renderBundle({ tradeMode: 'live', health: M.M1 });
  assert.equal(healthCalls(bridge), 1, '首载只触发一次健康读取');
  assert.ok(fakePanelText(document).includes('同步健康 · 本轮对账通过'));

  document.getElementById('live-health-refresh').dispatch('click');
  await settle();
  assert.equal(healthCalls(bridge), 2, '点击刷新触发一次');

  document.dispatchVisibility('hidden');
  assert.equal(healthCalls(bridge), 2, '不可见时不读取');
  document.dispatchVisibility('visible');
  await settle();
  assert.equal(healthCalls(bridge), 3, '再次可见时读取一次');
});

test('接线：读取中同帧清空旧值与禁用刷新按钮，返回后恢复', async () => {
  let release;
  const pending = new Promise(resolve => {
    release = resolve;
  });
  const { document, bridge } = await renderBundle({
    tradeMode: 'live',
    healthSeq: [M.M1, () => pending],
  });
  assert.ok(fakePanelText(document).includes(ACCOUNT_MASKED));

  document.getElementById('live-health-refresh').dispatch('click');
  await settle(2);
  const text = fakePanelText(document);
  assert.ok(text.includes('正在读取健康状态…'), '读取中主句');
  assert.ok(!text.includes(ACCOUNT_MASKED), '读取中清空掩码账户');
  assert.ok(!text.includes('同步健康 · 本轮对账通过'), '读取中清空旧主句');
  assert.equal(document.getElementById('live-health-refresh').disabled, true, '读取中禁用刷新');

  release(M.M1);
  await settle();
  assert.equal(healthCalls(bridge), 2);
  assert.ok(fakePanelText(document).includes(ACCOUNT_MASKED));
  assert.equal(document.getElementById('live-health-refresh').disabled, false);
});

test('接线：失败态 mode 来自页面上已显示的既有模式状态（sandbox ⇒ M-12）', async () => {
  const { document } = await renderBundle({
    tradeMode: 'sandbox',
    health: () => Promise.reject(Object.assign(new Error('ipc_internal: 内部错误'), { code: 'ipc_internal' })),
  });
  const text = fakePanelText(document);
  assert.ok(text.includes('当前模式无实盘健康语义'), 'M-12：非 live 文案');
  assert.ok(text.includes('模式：sandbox'), 'mode 来自既有快照状态');
  assert.ok(text.includes('读取时间（本机）'));
  assert.ok(!ACCOUNT_PATTERN.test(text), '面板无账户明文形态');
  assert.ok(!text.includes('acct_test_account_0001'), '不得泄露快照 account_id');
});

test('接线：live 模式的通道失败按 M-10，含 ipc_internal 与读取时刻', async () => {
  const { document } = await renderBundle({
    tradeMode: 'live',
    health: () => Promise.reject(Object.assign(new Error('ipc_internal: 内部错误'), { code: 'ipc_internal' })),
  });
  const text = fakePanelText(document);
  assert.ok(text.includes('健康未知'));
  assert.ok(text.includes('ipc_internal'));
  assert.ok(text.includes('读取时间（本机）'));
  assert.ok(!text.includes('当前模式无实盘健康语义'), 'M-10 与 M-12 文案不互窜');
});

/* -------------------------------------------------------------------------- */
/* 接线集成（#68 / REQ-T7-05 · 切片 B）：窗口聚焦唤醒后重拉 + V-01…V-06        */
/*                                                                            */
/* 断言口径来自实现契约 v1.1 §8「界面 V-01…V-06」。假桥计数即真实 invoke 计数； */
/* 「绿色」按面板写入口径判定：状态区 `data-tone=ok` 或任一 `data-state=ready`。 */
/* -------------------------------------------------------------------------- */

function wiringStatusTone(document) {
  return document.getElementById('live-health-status')?.dataset?.tone;
}

function wiringReadyBadges(document) {
  const status = document.getElementById('live-health-status');
  return (status?.childNodes ?? []).filter(
    node => node !== null && typeof node === 'object' && node.dataset?.state === 'ready',
  );
}

function assertNoGreen(document, label) {
  assert.notEqual(wiringStatusTone(document), 'ok', `${label}：状态区不得为绿色 ok`);
  assert.equal(wiringReadyBadges(document).length, 0, `${label}：不得出现 ready 徽章`);
}

test('V-01（#68 唤醒）：focus 重拉起步即渲染 loading，同帧清绿且不残留旧值', async () => {
  const { document, bridge, window } = await renderBundle({
    tradeMode: 'live',
    healthSeq: [M.M1, M.M4],
  });
  assert.equal(wiringStatusTone(document), 'ok', '前置：首载为绿色安全');
  assert.ok(fakePanelText(document).includes(ACCOUNT_MASKED), '前置：首载显示账户掩码');

  // 同步派发 focus：读取中状态必须在同一帧出现（此处不 await）。
  window.dispatchFocus();
  const text = fakePanelText(document);
  assert.ok(text.includes('正在读取健康状态…'), 'V-01：读取中主句同帧出现');
  assertNoGreen(document, 'V-01');
  for (const oldValue of [
    '● 安全',
    '同步健康 · 本轮对账通过',
    ACCOUNT_MASKED,
    T_EVAL,
    T_RECON,
  ]) {
    assert.ok(!text.includes(oldValue), `V-01：读取中不得残留旧值「${oldValue}」`);
  }
  assert.ok(!ACCOUNT_PATTERN.test(text), 'V-01：读取中无账户明文形态');

  await settle();
  assert.equal(healthCalls(bridge), 2, 'V-01：focus 只触发一次读取');
  assert.ok(fakePanelText(document).includes('▲ 状态未知'), 'V-01：随后渲染本次读取结果');
});

test('V-02（#68 唤醒）：focus 后读到 unknown ⇒ 不显示绿色「安全」', async () => {
  const { document, window } = await renderBundle({ tradeMode: 'live', healthSeq: [M.M1, M.M4] });
  window.dispatchFocus();
  await settle();

  const text = fakePanelText(document);
  assertNoGreen(document, 'V-02');
  assert.equal(wiringStatusTone(document), 'bad', 'V-02：未知态 tone=bad');
  assert.ok(text.includes('▲ 状态未知'), 'V-02：未知徽章');
  assert.ok(text.includes('健康未知 · 连接或同步失败'), 'V-02：未知/待对账主句');
  assert.ok(!text.includes('● 安全'), 'V-02：不得出现绿色「安全」表达');
  assert.ok(!text.includes('同步健康 · 本轮对账通过'), 'V-02：不得保留上一帧健康主句');
  assert.ok(text.includes('历史记录，不代表本轮结论'), 'V-02：历史对账时间必须带括注');
});

test('V-03（#68 唤醒）：focus 后读到 healthy ⇒ 可显示绿，data_source 徽章照旧', async () => {
  const { document, window } = await renderBundle({
    tradeMode: 'live',
    healthSeq: [M.M1, ADAPTER_VIEW],
  });
  const badgeBefore = document.getElementById('live-health-source');
  const noteBefore = document.getElementById('live-health-source-note').textContent;
  assert.equal(badgeBefore.textContent, `${SOURCE_ICON} ${SOURCE_TEXT.synthetic}`, '前置：synthetic 徽章');

  window.dispatchFocus();
  await settle();

  const text = fakePanelText(document);
  assert.equal(wiringStatusTone(document), 'ok', 'V-03：healthy 且有对账结果可显示绿');
  assert.ok(text.includes('● 安全'));
  assert.ok(text.includes('同步健康 · 本轮对账通过'));

  // 徽章仍是同一个元素（位置不受重拉影响），文案按本次读取的 data_source 更新。
  assert.equal(
    document.getElementById('live-health-source'),
    badgeBefore,
    'V-03：来源徽章元素与位置不变',
  );
  assert.equal(badgeBefore.textContent, `${SOURCE_ICON} ${SOURCE_TEXT.adapter}`, 'V-03：adapter 文案逐字');
  assert.equal(badgeBefore['aria-label'], SOURCE_TEXT.adapter, 'V-03：aria-label 同文案');
  assert.equal(badgeBefore['data-state'], 'plain', 'V-03：中性徽章 data-state 不变');
  assert.equal(
    document.getElementById('live-health-source-note').textContent,
    noteBefore,
    'V-03：限定语照旧',
  );
  assert.equal(document.getElementById('live-health-host').hidden, false, 'V-03：来源行照旧可见');
});

test('V-04（#68 唤醒）：window focus 触发一次重拉；同一帧重复派发仍只算一次', async () => {
  const { document, bridge, window } = await renderBundle({ tradeMode: 'live', health: M.M1 });
  assert.equal(healthCalls(bridge), 1, '前置：首载一次');

  window.dispatchFocus();
  await settle();
  assert.equal(healthCalls(bridge), 2, 'V-04：一次 focus 恰好触发一次重拉');
  assert.ok(fakePanelText(document).includes('同步健康 · 本轮对账通过'));

  // 同一帧连续派发两次：由既有在途去重吸收，只多一次调用。
  window.dispatchFocus();
  window.dispatchFocus();
  assert.equal(healthCalls(bridge), 3, 'V-04：同一帧重复 focus 只算一次调用');
  await settle();
  assert.equal(healthCalls(bridge), 3, 'V-04：settle 后不追加调用（无轮询）');

  window.dispatchFocus();
  await settle();
  assert.equal(healthCalls(bridge), 4, 'V-04：下一次独立 focus 再触发一次');

  document.dispatchVisibility('visible');
  await settle();
  assert.equal(healthCalls(bridge), 5, 'V-04：既有可见性触发不受影响');
});

test('V-05（#68 唤醒）：focus 后失败（ipc_internal）⇒ 清空绿与旧视图值', async () => {
  const { document, window } = await renderBundle({
    tradeMode: 'live',
    healthSeq: [
      M.M1,
      () => Promise.reject(Object.assign(new Error('ipc_internal: 内部错误'), { code: 'ipc_internal' })),
    ],
  });
  assert.equal(wiringStatusTone(document), 'ok', '前置：上一帧为绿色安全');
  assert.ok(fakePanelText(document).includes(T_RECON), '前置：上一帧含对账时间');

  window.dispatchFocus();
  await settle();

  const text = fakePanelText(document);
  assertNoGreen(document, 'V-05');
  assert.equal(wiringStatusTone(document), 'unavailable', 'V-05：失败态 tone=unavailable');
  assert.ok(text.includes('健康未知'));
  assert.ok(text.includes('ipc_internal'));
  assert.ok(text.includes('读取时间（本机）'));
  for (const oldValue of [
    ACCOUNT_MASKED,
    '同步健康 · 本轮对账通过',
    T_EVAL,
    T_RECON,
    '● 安全',
  ]) {
    assert.ok(!text.includes(oldValue), `V-05：不残留旧视图值「${oldValue}」`);
  }
  assert.equal(
    document.getElementById('live-health-source').textContent,
    '',
    'V-05：来源徽章清空（与既有清空口径一致）',
  );
  assert.ok(!ACCOUNT_PATTERN.test(text));
});

/* -------------------------------------------------------------------------- */
/* V-06：通道 / 字段静态不变（renderer 源码 + 测试夹具）                        */
/* -------------------------------------------------------------------------- */

/** 冻结基线 76e585d2：`ipc-manifest.ts` 的 13 条通道（顺序即声明序）。 */
const FROZEN_IPC_CHANNELS = [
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

/** 冻结基线 76e585d2：`LiveHealthView` 的 11 个字段（顺序即声明序）。 */
const FROZEN_VIEW_FIELDS = [
  'mode',
  'account_masked',
  'level',
  'green_safety_allowed',
  'has_reconcile_result',
  'last_successful_reconcile_at',
  'evaluated_at',
  'alerts',
  'new_risk_allowed',
  'managed',
  'data_source',
];

/**
 * 通道字面量形态：前缀必须是 manifest 既有命名空间（`host` / `window` /
 * `launch-at-login` / `trade` / `signal` / `live`），避免把 `node:test` 之类内置模块
 * 误判为通道。渲染层与测试夹具都不得自造通道。
 */
const CHANNEL_LITERAL = /'(host|window|launch-at-login|trade|signal|live):[a-z][a-z0-9_.-]*'/g;

const RENDERER_RUNTIME = stripComments(readProjectFile('src/renderer/renderer.ts'));

test('V-06（#68 唤醒）：renderer 源码无 ipcRenderer / 通用 invoke / 通道字面量 / 轮询定时器', () => {
  for (const token of ['ipcRenderer', 'contextBridge', 'invoke(']) {
    assert.ok(!RENDERER_RUNTIME.includes(token), `V-06：renderer 不得出现 ${token}`);
  }
  assert.ok(!RENDERER_RUNTIME.includes('setInterval'), 'V-06：不得出现 setInterval 轮询');
  // 基线 76e585d2 的唯一 setTimeout 是交易快照读取重试；本票不得新增定时器。
  assert.equal(
    [...RENDERER_RUNTIME.matchAll(/setTimeout\s*\(/g)].length,
    1,
    'V-06：setTimeout 数量保持基线 1 处（refreshTradeSnapshot 重试）',
  );
  assert.deepEqual(
    [...RENDERER_RUNTIME.matchAll(CHANNEL_LITERAL)].map(match => match[0]),
    [],
    'V-06：renderer 源码不得出现通道字面量',
  );

  // focus 监听只复用既有 loadLiveHealth 路径，不引入其它读取。
  const focusBlock = /window\.addEventListener\('focus',[\s\S]*?\}\);/g.exec(RENDERER_RUNTIME);
  assert.ok(focusBlock, 'V-06：renderer 存在 window focus 监听');
  assert.equal(
    [...RENDERER_RUNTIME.matchAll(/window\.addEventListener\('focus'/g)].length,
    1,
    'V-06：focus 监听只注册一处',
  );
  const focusBody = focusBlock[0];
  assert.ok(focusBody.includes('loadLiveHealth()'), 'V-06：focus 只调用既有 loadLiveHealth');
  assert.ok(!focusBody.includes('setTimeout'), 'V-06：focus 路径无定时器');
});

test('V-06（#68 唤醒）：IPC 通道集合与 LiveHealthView 字段集合均不变', () => {
  assert.deepEqual(Object.values(IPC_CHANNELS), FROZEN_IPC_CHANNELS, 'V-06：IPC 通道集合不变');
  assert.equal(Object.keys(IPC_CHANNELS).length, 13, 'V-06：通道数 13');
  assert.equal(IPC_MANIFEST.length, 13, 'V-06：manifest 通道数 13');

  const source = readProjectFile('src/main/live-health-view.ts');
  const body = /export interface LiveHealthView \{([\s\S]*?)\n\}/.exec(source);
  assert.ok(body, 'V-06：缺少 LiveHealthView 接口');
  const fields = [...body[1].matchAll(/readonly\s+([a-z_]+):/g)].map(match => match[1]);
  assert.deepEqual(fields, FROZEN_VIEW_FIELDS, 'V-06：LiveHealthView 字段集合不变');
  assert.equal(fields.length, 11, 'V-06：视图 11 字段');

  // 测试夹具不得比视图白名单多出字段。
  assert.deepEqual(Object.keys(view()), FROZEN_VIEW_FIELDS, 'V-06：测试夹具 view() 字段与白名单一致');
  assert.deepEqual(
    Object.keys(view({ data_source: 'adapter' })),
    FROZEN_VIEW_FIELDS,
    'V-06：覆盖项不改字段集合',
  );
});

test('V-06（#68 唤醒）：测试夹具不自造通道字面量（假桥只经 IPC_CHANNELS）', () => {
  const testSource = stripComments(readProjectFile('test/renderer-live-health.test.mjs'));
  const literals = [...testSource.matchAll(CHANNEL_LITERAL)].map(match => match[0].slice(1, -1));
  assert.ok(literals.length > 0, 'V-06：冻结通道清单本身在测试里留档（非空转）');
  for (const literal of literals) {
    assert.ok(
      FROZEN_IPC_CHANNELS.includes(literal),
      `V-06：测试夹具出现未冻结的通道字面量「${literal}」`,
    );
  }
});
