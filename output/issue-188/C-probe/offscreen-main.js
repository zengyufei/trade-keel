/**
 * 切片 C 离屏验收探针（真实 dist/renderer/renderer.js + 真实 CSS + 假桥）。
 * 仅用于 UIQABot 证据采集；不进入仓库。
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

app.commandLine.appendSwitch('force-device-scale-factor', '1');

const WORKTREE = process.env.TK_WORKTREE;
const OUT = process.env.TK_OUT;
const SHOTS = process.env.TK_SHOTS;
const PRELOAD = process.env.TK_PRELOAD;
const INDEX = path.join(WORKTREE, 'apps/desktop/dist/renderer/index.html');

const sleep = ms => new Promise(r => setTimeout(r, ms));

const meta = {
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  worktree: WORKTREE,
  started_at: new Date().toISOString(),
  mode: 'offscreen electron + fake bridge',
};

const results = { meta, samples: {}, scenarios: [] };

/* ----------------------------- 假桥状态 ----------------------------- */
let currentGate = null;
let gatePresent = true;
let tradeAbort = false;
let writeMode = 'success'; // success | fail | hold
let writeErrorMessage = 'ipc_internal: 内部错误';
let writeFailSeq = null; // optional sequence of error messages for retry test
let writeCount = 0;
let writeRequests = [];
let pendingWrite = null;
const hostSnapshot = {
  host_state: 'ready',
  startup_error: null,
  services: [],
  sequence: 1,
  updated_at: '2026-12-24T05:20:00.000Z',
};

function buildTrade() {
  if (tradeAbort) {
    throw new Error('ipc_internal: 内部错误');
  }
  const snap = {
    mode: 'sandbox',
    mode_label: '沙盘',
    mode_description: '本地沙盘模拟',
    account_id: 'acct_sandbox_local',
    account_display_name: '沙盘本机账户',
    venue: 'local_sandbox',
    connection_state: 'offline',
    connection_label: '离线（本地合成）',
    executable: true,
    execution_label: '本地模拟执行（沙盘）',
    namespace: 'sandbox/acct#18',
    updated_at: '2026-12-24T05:20:00.000Z',
    positions: [],
    orders: [],
    budget: {
      initial_capital: '0.00000000',
      capital_base: '0.00000000',
      net_deposit: '0.00000000',
      day_occupied: '0.00000000',
      swing_occupied: '0.00000000',
      high_water: '0.00000000',
      reserved_margin: '0.00000000',
      realized_pnl: '0.00000000',
    },
    halted: false,
    halt_flags: 'none',
    ledger_entry_count: 0,
    consistency_ok: true,
    consistency_issues: [],
  };
  if (gatePresent) {
    snap.time_gate = currentGate;
  }
  return snap;
}

function successResultFor(req) {
  return {
    action: 'config.change',
    entity_type: 'time_gate',
    entity_id: 'time_gate',
    request_id: req.request_id,
    occurred_at: req.occurred_at,
    actor: req.actor,
    before_state: { enabled: true },
    after_state: { enabled: false },
    payload: req.evidence ?? { source: null, observed_at: null, sync_healthy: null, offset_ms: null },
  };
}

ipcMain.handle('fake:getSnapshot', () => hostSnapshot);
ipcMain.handle('fake:getLaunchAtLogin', () => false);
ipcMain.handle('fake:setLaunchAtLogin', (_e, v) => Boolean(v));
ipcMain.handle('fake:getTradeSnapshot', () => buildTrade());
ipcMain.handle('fake:getSignalEvidence', () => {
  throw new Error('probe_no_signal_sample');
});
ipcMain.handle('fake:submitTradeIntent', () => ({ client_intent_id: 'probe', state: 'rejected', message: 'probe' }));
ipcMain.handle('fake:cancelTradeIntent', () => ({ state: 'rejected', message: 'probe' }));
ipcMain.handle('fake:closeTradePosition', () => ({ state: 'rejected', message: 'probe' }));
ipcMain.handle('fake:setTradeTimeGate', (_e, req) => {
  writeCount += 1;
  writeRequests.push(JSON.parse(JSON.stringify(req)));
  if (writeMode === 'fail') {
    const msg = writeFailSeq && writeFailSeq.length > 0 ? writeFailSeq.shift() : writeErrorMessage;
    return Promise.reject(new Error(msg));
  }
  if (writeMode === 'hold') {
    return new Promise(resolve => {
      pendingWrite = { resolve, req };
    });
  }
  return successResultFor(req);
});

/* ----------------------------- 测量函数 ----------------------------- */
const MEASURE_SRC = String.raw`
(() => {
  const round = n => Math.round(n * 100) / 100;
  const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: round(r.x), y: round(r.y), top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right), w: round(r.width), h: round(r.height) }; };
  const cs = (el, props) => { if (!el) return null; const c = getComputedStyle(el); const o = {}; for (const p of props) o[p] = c.getPropertyValue(p); return o; };
  const txt = el => el ? (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() : null;
  const rangeRects = el => { if (!el) return null; const r = document.createRange(); r.selectNodeContents(el); return Array.from(r.getClientRects()).map(x => ({ w: round(x.width), h: round(x.height), top: round(x.top), left: round(x.left), right: round(x.right) })); };
  const activeInfo = () => {
    const a = document.activeElement;
    if (!a) return null;
    return {
      tag: a.tagName, id: a.id || '', className: typeof a.className === 'string' ? a.className : '',
      text: (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      isBody: a === document.body, inPanel: !!a.closest && a.closest('#time-gate-panel') !== null,
      inDialog: !!a.closest && a.closest('.time-gate__dialog') !== null,
      inHost: !!a.closest && a.closest('#time-gate-host') !== null,
      isFocusableVisible: !!(a.getClientRects && a.getClientRects().length > 0),
      rect: rect(a),
    };
  };

  const panel = document.getElementById('time-gate-panel');
  const host = document.getElementById('time-gate-host');
  const statusEl = document.getElementById('time-gate-status');
  const card = host ? host.querySelector(':scope > .time-gate') : null;
  const dialog = host ? host.querySelector('.time-gate__dialog') : null;
  const audit = host ? host.querySelector('.time-gate__audit') : null;

  const panelRect = rect(panel);
  const cardRect = rect(card);
  const docEl = document.documentElement;

  const hintEls = host ? Array.from(host.querySelectorAll(':scope > .time-gate__error--hint, :scope > .time-gate__superseded-note')) : [];
  const hints = hintEls.map(el => ({
    tag: el.tagName, id: el.id || '', className: el.className, role: el.getAttribute('role'), tabindex: el.getAttribute('tabindex'),
    text: txt(el), rect: rect(el),
    css: cs(el, ['border-top-width','border-right-width','border-bottom-width','border-left-width','border-top-color','border-right-color','border-bottom-color','border-left-color','border-top-left-radius','border-top-right-radius','border-bottom-left-radius','border-bottom-right-radius','border-left-style','padding-top','padding-right','padding-bottom','padding-left','font-size','color','background-color','line-height','font-family','margin-top']),
    parentIsHost: el.parentElement === host,
    siblingOfCard: !!card && el.parentElement === card.parentElement,
    inCard: !!card && card.contains(el),
    belowCard: !!cardRect ? (rect(el).top >= cardRect.bottom - 0.5) : null,
    gapFromCardBottom: !!cardRect ? round(rect(el).top - cardRect.bottom) : null,
    inDialog: !!el.closest('.time-gate__dialog'),
  }));

  const dialogErrors = dialog ? Array.from(dialog.querySelectorAll('.time-gate__error')).map(el => ({
    text: txt(el), role: el.getAttribute('role'), tabindex: el.getAttribute('tabindex'),
    css: cs(el, ['border-top-width','border-left-width','border-top-color','border-left-color','border-top-left-radius','font-size','color','background-color','padding-top','padding-left']),
  })) : [];

  const dialogInfo = dialog ? (() => {
    const box = dialog.querySelector('.time-gate__box');
    const titleId = dialog.getAttribute('aria-labelledby');
    const titleEl = titleId ? document.getElementById(titleId) : null;
    return {
      phase: dialog.dataset.phase || null,
      role: dialog.getAttribute('role'), ariaModal: dialog.getAttribute('aria-modal'), ariaLabelledby: titleId,
      labelledTitle: titleEl ? txt(titleEl) : null,
      boxRect: rect(box), boxTabindex: box ? box.getAttribute('tabindex') : null,
      title: titleEl ? txt(titleEl) : null,
      summary: txt(dialog.querySelector('.time-gate__summary')),
      effects: Array.from(dialog.querySelectorAll('.time-gate__effect')).map(txt),
      auditNote: txt(dialog.querySelector('.time-gate__audit-note')),
      buttons: Array.from(dialog.querySelectorAll('button')).map(b => ({ text: txt(b), disabled: b.disabled, ariaDisabled: b.getAttribute('aria-disabled'), id: b.id || '', className: b.className, css: cs(b, ['background-color','border-top-color','color']) })),
      inlineErrors: dialogErrors,
      hasBackdrop: !!dialog.querySelector('.time-gate__backdrop'),
    };
  })() : null;

  const auditInfo = audit ? {
    rect: rect(audit),
    text: txt(audit),
    rows: Array.from(audit.querySelectorAll('[data-time-gate-row="audit"]')).map(r => ({ label: txt(r.querySelector('.time-gate__row-label')), value: txt(r.querySelector('.time-gate__row-value, .time-gate__mono')) })),
    notes: Array.from(audit.querySelectorAll('.time-gate__audit-note')).map(txt),
  } : null;

  const stateLine = document.getElementById('time-gate-state-line');
  const headline = host ? host.querySelector('.time-gate__headline') : null;
  const icon = host ? host.querySelector('.time-gate__icon') : null;
  const badges = host ? Array.from(host.querySelectorAll('.time-gate__badge')).map(b => ({
    kind: b.dataset.timeGateBadge || '', text: txt(b), state: b.dataset.state || '',
    css: cs(b, ['color','border-top-color','background-color','font-size']),
  })) : [];

  const rows = host && card ? Array.from(card.querySelectorAll('.time-gate__rows [data-time-gate-row]')).map(r => ({
    row: r.dataset.timeGateRow,
    text: txt(r),
    label: txt(r.querySelector('.time-gate__row-label')),
    value: txt(r.querySelector('.time-gate__row-value')),
    meta: txt(r.querySelector('.time-gate__row-meta')),
    note: txt(r.querySelector('.time-gate__row-note')),
  })) : [];

  const rowElements = host ? Array.from(host.querySelectorAll('.time-gate__row-value, .time-gate__row-meta, .time-gate__mono, .time-gate__row-note')).map(el => {
    const container = el.closest('.time-gate, .time-gate__audit');
    const cr = rect(container);
    const er = rect(el);
    const rr = rangeRects(el);
    return {
      className: el.className, text: txt(el), lineRects: rr ? rr.length : null, rects: rr, rect: er,
      container: container ? (container.className || '') : null, containerRect: cr,
      withinContainerHoriz: !!cr && er.left >= cr.left - 0.5 && er.right <= cr.right + 0.5,
      clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
      clipped: el.scrollWidth > el.clientWidth + 1,
      whiteSpace: getComputedStyle(el).whiteSpace,
    };
  }) : [];

  const clockNoteEl = host ? host.querySelector('.time-gate__row-note') : null;
  const disableBtn = document.getElementById('time-gate-disable-button');
  const disableNote = document.getElementById('time-gate-disable-note');
  const actionsEl = host ? host.querySelector('.time-gate__actions') : null;

  const manualSubmit = document.getElementById('manual-submit');
  const manualNote = document.getElementById('manual-time-gate-note');
  const posNote = document.getElementById('position-time-gate-note');
  const ordNote = document.getElementById('order-time-gate-note');

  const shell = document.querySelector('main.shell');
  const shellChildren = shell ? Array.from(shell.children).map(c => ({ tag: c.tagName, id: c.id || '', className: c.className, heading: txt(c.querySelector('h1,h2')) })) : [];
  const signalPanel = document.getElementById('signal-evidence-panel');
  const signalHeading = document.getElementById('signal-evidence-heading');

  // --state-rejected rgb 出现位置（时间禁入面板内）
  const REJECTED = 'rgb(242, 104, 95)';
  const rejectedHits = [];
  if (panel) {
    for (const el of [panel, ...panel.querySelectorAll('*')]) {
      if (el.closest && el.closest('.signal-identity-host')) continue;
      const c = getComputedStyle(el);
      const props = ['color','border-top-color','border-left-color','border-right-color','border-bottom-color','background-color'];
      const hit = props.filter(p => c.getPropertyValue(p) === REJECTED);
      if (hit.length > 0) {
        rejectedHits.push({ tag: el.tagName, id: el.id || '', className: typeof el.className === 'string' ? el.className : '', text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40), props: hit });
      }
    }
  }

  const fonts = {
    headline: headline ? cs(headline, ['font-size','font-weight','color','font-family']) : null,
    stateIcon: icon ? cs(icon, ['font-size','color']) : null,
    rowLabels: card ? Array.from(card.querySelectorAll('.time-gate__row-label')).map(el => ({ text: txt(el), css: cs(el, ['font-size','color']) })) : [],
    rowValues: card ? Array.from(card.querySelectorAll('.time-gate__row-value')).map(el => ({ text: txt(el), css: cs(el, ['font-size','color','font-weight']) })) : [],
    rowMetas: card ? Array.from(card.querySelectorAll('.time-gate__row-meta')).map(el => ({ text: txt(el), css: cs(el, ['font-size','color']) })) : [],
    badge: badges.length > 0 ? badges[0].css : null,
    notice: host ? cs(host.querySelector('.time-gate__notice'), ['font-size','color','font-weight']) : null,
  };

  return {
    viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio },
    doc: { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth, scrollHeight: docEl.scrollHeight, clientHeight: docEl.clientHeight, horizontalScroll: docEl.scrollWidth > docEl.clientWidth, bodyScrollWidth: document.body.scrollWidth },
    panel: {
      rect: panelRect, scrollWidth: panel ? panel.scrollWidth : null, clientWidth: panel ? panel.clientWidth : null,
      horizontalScroll: panel ? panel.scrollWidth > panel.clientWidth : null,
      role: panel ? panel.getAttribute('role') : null, ariaLabelledby: panel ? panel.getAttribute('aria-labelledby') : null,
      ariaBusy: panel ? panel.getAttribute('aria-busy') : null,
    },
    shellChildren, signalPanelRect: rect(signalPanel), signalHeadingRect: rect(signalHeading), signalHeadingText: txt(signalHeading),
    card: card ? {
      tone: card.dataset.tone || null, dataset: Object.assign({}, card.dataset), className: card.className, rect: cardRect,
      scrollWidth: card.scrollWidth, clientWidth: card.clientWidth,
      css: cs(card, ['border-top-width','border-right-width','border-bottom-width','border-left-width','border-left-color','border-top-color','border-radius','background-color','padding-top','padding-left','color']),
      text: txt(card),
    } : null,
    hints, panelHintCount: hints.length, errorBarCount: hints.filter(h => h.className.includes('time-gate__error--hint')).length, supersededCount: hints.filter(h => h.className.includes('superseded')).length,
    dialogInlineErrorCount: dialogErrors.length,
    dialog: dialogInfo,
    audit: auditInfo,
    state: stateLine ? { role: stateLine.getAttribute('role'), ariaLive: stateLine.getAttribute('aria-live'), tabindex: stateLine.getAttribute('tabindex'), text: txt(stateLine) } : null,
    headline: headline ? txt(headline) : null,
    icon: icon ? { text: txt(icon), ariaHidden: icon.getAttribute('aria-hidden'), css: cs(icon, ['color']) } : null,
    badges, rows, rowElements,
    clockNote: clockNoteEl ? txt(clockNoteEl) : null,
    notice: host ? txt(host.querySelector('.time-gate__notice')) : null,
    disable: { buttonExists: !!disableBtn, disabled: disableBtn ? disableBtn.disabled : null, ariaDisabled: disableBtn ? disableBtn.getAttribute('aria-disabled') : null, ariaDescribedby: disableBtn ? disableBtn.getAttribute('aria-describedby') : null, buttonStyle: disableBtn ? cs(disableBtn, ['border-top-color','color','background-color']) : null, noteText: disableNote ? txt(disableNote) : null, actionsText: actionsEl ? txt(actionsEl) : null },
    statusText: txt(statusEl),
    manual: { submitDisabled: manualSubmit ? manualSubmit.disabled : null, ariaDescribedby: manualSubmit ? manualSubmit.getAttribute('aria-describedby') : null, noteHidden: manualNote ? manualNote.hidden : null, noteText: manualNote ? txt(manualNote) : null, positionNoteHidden: posNote ? posNote.hidden : null, positionNoteText: posNote ? txt(posNote) : null, orderNoteHidden: ordNote ? ordNote.hidden : null, orderNoteText: ordNote ? txt(ordNote) : null },
    active: activeInfo(),
    bodyClasses: Array.from(document.querySelectorAll('[data-degraded]')).map(el => ({ tag: el.tagName, id: el.id || '', className: typeof el.className === 'string' ? el.className : '', value: el.getAttribute('data-degraded') })),
    rejectedHits, fonts,
    text: { panel: txt(panel), host: txt(host), card: card ? txt(card) : null, main: shell ? txt(shell) : null, body: txt(document.body), status: txt(statusEl) },
    hostChildren: host ? Array.from(host.children).map(c => ({ tag: c.tagName, id: c.id || '', className: typeof c.className === 'string' ? c.className : '', role: c.getAttribute('role'), text: txt(c).slice(0, 90) })) : [],
  };
})()
`;

async function measure(win) {
  return win.webContents.executeJavaScript(MEASURE_SRC, true);
}

async function js(win, code) {
  return win.webContents.executeJavaScript(code, true);
}

async function shot(win, name, record) {
  const img = await win.webContents.capturePage();
  const size = img.getSize();
  const file = path.join(SHOTS, name);
  fs.writeFileSync(file, img.toPNG());
  const info = { file: path.basename(name), pixelWidth: size.width, pixelHeight: size.height };
  if (record) record.shots = [...(record.shots || []), info];
  return info;
}

async function clickSelector(win, selector, opts = {}) {
  const info = await js(win, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'center', inline:'nearest'}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, disabled: !!el.disabled }; })()`);
  if (!info) throw new Error(`clickSelector: not found ${selector}`);
  await sleep(60);
  const x = Math.round(info.x);
  const y = Math.round(info.y);
  win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await sleep(opts.wait ?? 160);
  return info;
}

async function clickPoint(win, x, y, wait = 160) {
  win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await sleep(wait);
}

async function pressKey(win, keyCode, modifiers = [], wait = 120) {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  await sleep(25);
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  await sleep(wait);
}

async function waitFor(win, expr, timeout = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const ok = await js(win, `Boolean(${expr})`);
      if (ok) return true;
    } catch { /* ignore */ }
    await sleep(50);
  }
  throw new Error(`waitFor timeout: ${expr}`);
}

async function openWindow({ width, height, gate, present = true, writeMode: wm = 'success' }) {
  currentGate = gate;
  gatePresent = present;
  tradeAbort = false;
  writeMode = wm;
  writeErrorMessage = 'ipc_internal: 内部错误';
  writeFailSeq = null;
  writeCount = 0;
  writeRequests = [];
  pendingWrite = null;
  const win = new BrowserWindow({
    width, height, show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  await win.loadFile(INDEX);
  await waitFor(win, `document.querySelector('#time-gate-host .time-gate') !== null || document.querySelector('#time-gate-status') && document.querySelector('#time-gate-status').innerText.includes('读取失败')`, 8000);
  await sleep(200);
  return win;
}

async function refreshViaClick(win, gate, present = true, wait = 320) {
  currentGate = gate;
  gatePresent = present;
  await js(win, `document.getElementById('trade-refresh').click()`);
  await sleep(wait);
}

async function refreshViaNative(win, gate, present = true, wait = 320) {
  currentGate = gate;
  gatePresent = present;
  await clickSelector(win, '#trade-refresh', { wait });
  await sleep(150);
}

function pushScenario(record) {
  results.scenarios.push(record);
}

/* ----------------------------- 场景 ----------------------------- */
const SAMPLE_FILES = {
  'S-01': 'S188-01-open.json',
  'S-02': 'S188-02-daily-window.json',
  'S-03': 'S188-03-weekend-lock.json',
  'S-04': 'S188-04-clock-unavailable.json',
  'S-05': 'S188-05-disabled.json',
  'S-06': 'S188-06-missing.json',
  'S-07': 'S188-07-unlock-missing.json',
};

function loadSamples() {
  const dir = path.join(WORKTREE, 'output/issue-188/samples');
  const map = {};
  for (const [id, file] of Object.entries(SAMPLE_FILES)) {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    map[id] = { gate: raw.time_gate, present: raw.snapshot_has_time_gate_field !== false, file };
  }
  // S-08：后端形态（enabled=false 时先于时钟判定返回 disabled，clockView 给出 unavailable + null 来源/观测时刻）
  map['S-08'] = {
    gate: {
      enabled: false,
      blocked: false,
      reason: 'disabled',
      unlock_at_beijing: null,
      clock_status: 'unavailable',
      clock_source: null,
      observed_at: null,
      domain_code: null,
    },
    present: true,
    file: 'constructed (backend shape: evaluateTimeGate({enabled:false, evidence:null}))',
  };
  results.samples = map;
  return map;
}

const S = loadSamples();

async function runStates() {
  const ids = ['S-01', 'S-02', 'S-03', 'S-04', 'S-05', 'S-06', 'S-07', 'S-08'];
  for (const id of ids) {
    for (const vp of [{ w: 960, h: 720 }, { w: 720, h: 520 }]) {
      const win = await openWindow({ width: vp.w, height: vp.h, gate: S[id].gate, present: S[id].present });
      const m = await measure(win);
      const rec = { name: `state-${id}-${vp.w}x${vp.h}`, kind: 'state', sample: id, gate: S[id].gate, present: S[id].present, viewport: vp, measurement: m, shots: [] };
      if (vp.w === 960 || ['S-02', 'S-04', 'S-05', 'S-08'].includes(id)) {
        await shot(win, `C-state-${id}-${vp.w}x${vp.h}.png`, rec);
      }
      pushScenario(rec);
      win.destroy();
      await sleep(80);
    }
  }
}

async function runDialogD01() {
  const vp = { w: 960, h: 720 };
  const win = await openWindow({ ...vp, width: vp.w, height: vp.h, gate: S['S-02'].gate });
  const rec = { name: 'dialog-exit-paths-960x720', kind: 'dialog', sample: 'S-02', viewport: vp, steps: [], shots: [] };
  rec.before = await measure(win);
  await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
  rec.dialogOpen = await measure(win);
  await shot(win, 'C-dialog-open-960x720.png', rec);
  await pressKey(win, 'Tab');
  rec.tab1 = await measure(win);
  await pressKey(win, 'Tab', ['shift']);
  rec.shiftTab = await measure(win);
  await pressKey(win, 'Tab', ['shift']);
  rec.shiftTabWrap = await measure(win);
  await pressKey(win, 'Escape');
  rec.afterEsc = await measure(win);
  // 重新打开 → 取消按钮
  await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
  await clickSelector(win, '.time-gate__cancel', { wait: 220 });
  rec.afterCancelButton = await measure(win);
  // 重新打开 → 遮罩
  await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
  const bdOpen = await js(win, `document.querySelector('.time-gate__dialog') !== null`);
  await clickPoint(win, 8, 8, 220);
  rec.afterBackdrop = await measure(win);
  rec.backdropDialogWasOpen = bdOpen;
  pushScenario(rec);
  win.destroy();
  await sleep(80);
}

async function runDialogD02D03() {
  const vp = { w: 960, h: 720 };
  const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'hold' });
  const rec = { name: 'dialog-submitting-success-960x720', kind: 'dialog-submit', sample: 'S-02', viewport: vp, shots: [] };
  await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
  await clickSelector(win, '.time-gate__confirm', { wait: 200 });
  // 提交中：再点一次确认（禁用，不应产生第二次调用）
  await clickSelector(win, '.time-gate__confirm', { wait: 150 });
  rec.submitting = await measure(win);
  rec.writeCountSubmitting = writeCount;
  rec.writeRequestsSubmitting = writeRequests.slice();
  await shot(win, 'C-D-02-submitting-960x720.png', rec);
  // 提交中 Esc
  await pressKey(win, 'Escape');
  rec.afterEscSubmitting = await measure(win);
  rec.writeCountAfterEsc = writeCount;
  // 提交中 遮罩
  await clickPoint(win, 8, 8, 160);
  rec.afterBackdropSubmitting = await measure(win);
  rec.writeCountAfterBackdrop = writeCount;
  // 提交中 取消按钮（禁用）
  await clickSelector(win, '.time-gate__cancel', { wait: 150 });
  rec.afterCancelSubmitting = await measure(win);
  // 提交中 快照刷新（同 S-02；模态遮罩挡住指针，用程序化 click 触发重新读取）
  await refreshViaClick(win, S['S-02'].gate);
  rec.afterRefreshSubmitting = await measure(win);
  rec.writeCountAfterRefresh = writeCount;
  // 放行成功
  const pendingReq = writeRequests[0];
  pendingWrite.resolve(successResultFor(pendingReq));
  pendingWrite = null;
  await sleep(300);
  rec.success = await measure(win);
  await shot(win, 'C-D-03-success-audit-960x720.png', rec);
  rec.writeCountAfterSuccess = writeCount;
  // 下一次快照（enabled=false）— 观察审计卡生命周期
  await refreshViaClick(win, S['S-05'].gate, true, 320);
  rec.afterNextSnapshotDisabled = await measure(win);
  await shot(win, 'C-D-03-next-snapshot-960x720.png', rec);
  pushScenario(rec);
  win.destroy();
  await sleep(80);
}

async function runDialogD04() {
  const vp = { w: 960, h: 720 };
  const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'fail' });
  const rec = { name: 'dialog-failure-960x720', kind: 'dialog-fail', sample: 'S-02', viewport: vp, shots: [] };
  await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
  await clickSelector(win, '.time-gate__confirm', { wait: 320 });
  rec.failed = await measure(win);
  rec.writeCountFailed = writeCount;
  rec.writeRequestFailed = writeRequests[0];
  await shot(win, 'C-D-04-failure-960x720.png', rec);
  // 重试（再次失败）：同一 request_id 复用
  await clickSelector(win, '.time-gate__confirm', { wait: 320 });
  rec.afterRetryFailed = await measure(win);
  rec.writeCountAfterRetry = writeCount;
  rec.writeRequestsAfterRetry = writeRequests.map(r => r.request_id);
  // Esc 取消
  await pressKey(win, 'Escape');
  rec.afterEscCancel = await measure(win);
  pushScenario(rec);
  win.destroy();
  await sleep(80);
}

async function failThenRefresh(name, failMsg, nextId) {
  const vp = { w: 960, h: 720 };
  const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'fail' });
  writeErrorMessage = failMsg;
  const rec = { name, kind: 'fail-refresh', sample: 'S-02', nextSample: nextId, failMessage: failMsg, viewport: vp, shots: [] };
  await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
  await clickSelector(win, '.time-gate__confirm', { wait: 320 });
  rec.failed = await measure(win);
  await refreshViaClick(win, S[nextId].gate, S[nextId].present);
  rec.afterRefresh = await measure(win);
  await shot(win, `C-${name}-960x720.png`, rec);
  pushScenario(rec);
  return { win, rec };
}

async function runRefreshScenarios() {
  // R-a enabled=true trusted (S-03)：失败态保留、摘要更新
  {
    const { win } = await failThenRefresh('R-a-fail-refresh-enabled', 'ipc_internal: 内部错误', 'S-03');
    win.destroy(); await sleep(80);
  }
  // R-b enabled=true + clock unavailable (S-04)
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'fail' });
    const rec = { name: 'R-b-fail-refresh-enabled-untrusted', kind: 'fail-refresh', sample: 'S-02', nextSample: 'S-04', viewport: vp, shots: [] };
    await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
    await clickSelector(win, '.time-gate__confirm', { wait: 320 });
    rec.failed = await measure(win);
    await refreshViaClick(win, S['S-04'].gate, true);
    rec.afterRefresh = await measure(win);
    await shot(win, 'C-R-b-fail-refresh-enabled-untrusted-960x720.png', rec);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
  // R-c enabled=false (S-05)
  {
    const { win, rec } = await failThenRefresh('R-c-fail-refresh-disabled', 'ipc_internal: 内部错误', 'S-05');
    win.destroy(); await sleep(80);
  }
  // R-d enabled=false + clock unavailable (S-08)
  {
    const { win, rec } = await failThenRefresh('R-d-fail-refresh-s08', 'ipc_internal: 内部错误', 'S-08');
    win.destroy(); await sleep(80);
  }
  // R-e snapshot missing (S-06)：保留
  {
    const { win, rec } = await failThenRefresh('R-e-fail-refresh-missing', 'ipc_internal: 内部错误', 'S-06');
    win.destroy(); await sleep(80);
  }
  // R-f snapshot read failure：保留 + 面板级错误条
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'fail' });
    const rec = { name: 'R-f-fail-refresh-read-error', kind: 'fail-refresh', sample: 'S-02', viewport: vp, shots: [] };
    await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
    await clickSelector(win, '.time-gate__confirm', { wait: 320 });
    rec.failed = await measure(win);
    tradeAbort = true;
    await js(win, `document.getElementById('trade-refresh').click()`);
    await sleep(1900);
    rec.afterRefresh = await measure(win);
    await shot(win, 'C-R-f-fail-refresh-read-error-960x720.png', rec);
    results.scenarios.push(rec);
    tradeAbort = false;
    win.destroy(); await sleep(80);
  }
  // R-g 证伪 → 又变回启用（S-05 → S-02 → S-02）
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'fail' });
    writeFailSeq = ['trade_duplicate_id: 请求标识已用于不同的结果'];
    const rec = { name: 'R-g-superseded-then-reenabled', kind: 'fail-refresh', sample: 'S-02', viewport: vp, shots: [] };
    await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
    await clickSelector(win, '.time-gate__confirm', { wait: 320 });
    rec.failed = await measure(win);
    await refreshViaClick(win, S['S-05'].gate, true);
    rec.step1_superseded = await measure(win);
    await refreshViaClick(win, S['S-02'].gate, true);
    rec.step2_reenabled = await measure(win);
    await shot(win, 'C-R-g-superseded-then-reenabled-960x720.png', rec);
    await refreshViaClick(win, S['S-02'].gate, true);
    rec.step3_reenabled_again = await measure(win);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
}

function pushScenarioShotsHandled(rec) {
  results.scenarios.push(rec);
}

async function runFocusScenarios() {
  // R-h 焦点在面板外 + 刷新为 disabled：保持原位
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate });
    const rec = { name: 'R-h-focus-outside-refresh-disabled', kind: 'focus', sample: 'S-02', viewport: vp, shots: [] };
    await clickSelector(win, '#manual-inst', { wait: 200 });
    rec.beforeRefresh = await measure(win);
    await refreshViaClick(win, S['S-05'].gate, true);
    rec.afterRefresh = await measure(win);
    await js(win, `window.scrollTo(0,0)`);
    await sleep(100);
    await shot(win, 'C-R-h-focus-outside-refresh-disabled-960x720.png', rec);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
  // R-h2 焦点在面板外 + 刷新为 enabled（S-03）：保持原位
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate });
    const rec = { name: 'R-h2-focus-outside-refresh-enabled', kind: 'focus', sample: 'S-02', viewport: vp, shots: [] };
    await clickSelector(win, '#manual-inst', { wait: 200 });
    rec.beforeRefresh = await measure(win);
    await refreshViaClick(win, S['S-03'].gate, true);
    rec.afterRefresh = await measure(win);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
  // R-i 焦点在面板内（关闭按钮）+ 刷新为 disabled：落状态区主句
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate });
    const rec = { name: 'R-i-focus-inside-refresh-disabled', kind: 'focus', sample: 'S-02', viewport: vp, shots: [] };
    await js(win, `document.getElementById('time-gate-disable-button').focus()`);
    rec.beforeRefresh = await measure(win);
    await refreshViaClick(win, S['S-05'].gate, true);
    rec.afterRefresh = await measure(win);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
  // R-j idle 对话框 + 刷新（enabled → 摘要更新；disabled → 关闭）
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate });
    const rec = { name: 'R-j-idle-dialog-refresh', kind: 'focus', sample: 'S-02', viewport: vp, shots: [] };
    await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
    rec.dialogOpen = await measure(win);
    await refreshViaClick(win, S['S-03'].gate, true);
    rec.afterRefreshEnabled = await measure(win);
    await refreshViaClick(win, S['S-05'].gate, true);
    rec.afterRefreshDisabled = await measure(win);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
  // R-k 提交中 + 刷新为 disabled：对话框保持、计数 1
  {
    const vp = { w: 960, h: 720 };
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'hold' });
    const rec = { name: 'R-k-submitting-refresh-disabled', kind: 'focus', sample: 'S-02', viewport: vp, shots: [] };
    await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
    await clickSelector(win, '.time-gate__confirm', { wait: 200 });
    rec.submitting = await measure(win);
    await refreshViaClick(win, S['S-05'].gate, true);
    rec.afterRefreshDisabled = await measure(win);
    rec.writeCount = writeCount;
    pendingWrite.resolve(successResultFor(writeRequests[0]));
    pendingWrite = null;
    await sleep(300);
    rec.afterRelease = await measure(win);
    rec.writeCountAfterRelease = writeCount;
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
}

async function runAuditNarrow() {
  // 审计结果卡可见态 720×520（Q-B）
  const vp = { w: 720, h: 520 };
  const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'hold' });
  const rec = { name: 'audit-narrow-720x520', kind: 'dialog-submit', sample: 'S-02', viewport: vp, shots: [] };
  await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
  await clickSelector(win, '.time-gate__confirm', { wait: 200 });
  pendingWrite.resolve(successResultFor(writeRequests[0]));
  pendingWrite = null;
  await sleep(300);
  rec.success = await measure(win);
  await shot(win, 'C-audit-narrow-720x520.png', rec);
  results.scenarios.push(rec);
  win.destroy(); await sleep(80);
}

async function runHintNarrow() {
  // 提示行可见态 720×520（错误条 + 替代说明）
  const vp = { w: 720, h: 520 };
  {
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'fail' });
    const rec = { name: 'hint-error-narrow-720x520', kind: 'fail-refresh', sample: 'S-02', viewport: vp, shots: [] };
    // 面板级错误条：失败 → 证伪（S-05，替代说明）→ 再启用（S-02，面板级错误条）
    await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
    await clickSelector(win, '.time-gate__confirm', { wait: 320 });
    rec.failed = await measure(win);
    await refreshViaClick(win, S['S-05'].gate, true);
    rec.superseded = await measure(win);
    await refreshViaClick(win, S['S-02'].gate, true);
    rec.errorBar = await measure(win);
    await shot(win, 'C-hint-error-narrow-720x520.png', rec);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
  {
    const win = await openWindow({ width: vp.w, height: vp.h, gate: S['S-02'].gate, writeMode: 'fail' });
    const rec = { name: 'hint-superseded-narrow-720x520', kind: 'fail-refresh', sample: 'S-02', viewport: vp, shots: [] };
    await clickSelector(win, '#time-gate-disable-button', { wait: 220 });
    await clickSelector(win, '.time-gate__confirm', { wait: 320 });
    await refreshViaClick(win, S['S-05'].gate, true);
    rec.afterRefresh = await measure(win);
    await shot(win, 'C-hint-superseded-narrow-720x520.png', rec);
    results.scenarios.push(rec);
    win.destroy(); await sleep(80);
  }
}

app.on('window-all-closed', () => { /* 保持探针进程存活，直到全部场景完成 */ });

app.whenReady().then(async () => {
  try {
    fs.mkdirSync(SHOTS, { recursive: true });
    await runStates();
    await runDialogD01();
    await runDialogD02D03();
    await runDialogD04();
    await runRefreshScenarios();
    await runFocusScenarios();
    await runAuditNarrow();
    await runHintNarrow();
    results.meta.finished_at = new Date().toISOString();
    fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
    console.log('PROBE_OK', OUT, 'scenarios=', results.scenarios.length);
  } catch (error) {
    results.meta.error = String(error && error.stack || error);
    try { fs.writeFileSync(OUT, JSON.stringify(results, null, 2)); } catch { /* ignore */ }
    console.error('PROBE_FAIL', error);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
