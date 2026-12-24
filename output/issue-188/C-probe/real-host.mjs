/**
 * 切片 C 真实桌面端 + CDP 驱动探针（真实主进程 / 真实 preload / 真实 SQLite，隔离库）。
 * 仅用于 UIQABot 证据采集；不进入仓库。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const WORKTREE = process.env.TK_WORKTREE;
const OUT = process.env.TK_OUT;
const SHOTS = process.env.TK_SHOTS;
const ELECTRON = process.env.TK_ELECTRON;
const APP_DIR = path.join(WORKTREE, 'apps/desktop');
const DB = '/tmp/tk188-slice-c/real-host.sqlite';
const PORT = Number(process.env.TK_CDP_PORT || 9333);
const LOG = '/tmp/tk188-slice-c/out/real-host.log';

const sleep = ms => new Promise(r => setTimeout(r, ms));

for (const suffix of ['', '-wal', '-shm']) {
  try { fs.unlinkSync(DB + suffix); } catch { /* ignore */ }
}

const child = spawn(ELECTRON, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: APP_DIR,
  env: {
    ...process.env,
    TRADEKEEL_SQLITE_PATH: DB,
    TRADEKEEL_TRADE_MODE: 'sandbox',
    ELECTRON_ENABLE_LOGGING: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const logStream = fs.createWriteStream(LOG, { flags: 'w' });
child.stdout.on('data', d => logStream.write(d));
child.stderr.on('data', d => logStream.write(d));

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('timeout')));
  });
}

async function findTarget(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      const page = list.find(t => t.type === 'page' && typeof t.url === 'string' && t.url.includes('dist/renderer/index.html'));
      if (page) return page;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('CDP target not found');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) {
      return { __exception: true, text: res.exceptionDetails.text, description: res.exceptionDetails.exception && res.exceptionDetails.exception.description };
    }
    return res.result.value;
  }
}

async function screenshot(cdp, file) {
  const res = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const buf = Buffer.from(res.data, 'base64');
  fs.writeFileSync(file, buf);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { file: path.basename(file), pixelWidth: width, pixelHeight: height };
}

async function clickSelector(cdp, selector, wait = 250) {
  const info = await cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'center', inline:'nearest'}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, disabled: !!el.disabled, text: (el.innerText||'').trim() }; })()`);
  if (!info) throw new Error(`clickSelector: not found ${selector}`);
  await sleep(120);
  const x = Math.round(info.x);
  const y = Math.round(info.y);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await sleep(30);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(30);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(wait);
  return info;
}

async function pressKey(cdp, key, code, windowsVirtualKeyCode, modifiers = 0, wait = 200) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode, modifiers });
  await sleep(30);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers });
  await sleep(wait);
}

async function waitFor(cdp, expr, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const ok = await cdp.eval(`Boolean(${expr})`);
    if (ok === true) return true;
    await sleep(120);
  }
  throw new Error(`waitFor timeout: ${expr}`);
}

const MEASURE = `
(() => {
  const round = n => Math.round(n * 100) / 100;
  const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: round(r.x), y: round(r.y), top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right), w: round(r.width), h: round(r.height) }; };
  const txt = el => el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : null;
  const cs = (el, props) => { if (!el) return null; const c = getComputedStyle(el); const o = {}; for (const p of props) o[p] = c.getPropertyValue(p); return o; };
  const host = document.getElementById('time-gate-host');
  const panel = document.getElementById('time-gate-panel');
  const card = host ? host.querySelector(':scope > .time-gate') : null;
  const dialog = host ? host.querySelector('.time-gate__dialog') : null;
  const audit = host ? host.querySelector('.time-gate__audit') : null;
  const a = document.activeElement;
  const hintEls = host ? Array.from(host.querySelectorAll(':scope > .time-gate__error--hint, :scope > .time-gate__superseded-note')) : [];
  return {
    viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio },
    doc: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, horizontalScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth },
    panel: { rect: rect(panel), scrollWidth: panel ? panel.scrollWidth : null, clientWidth: panel ? panel.clientWidth : null },
    card: card ? { tone: card.dataset.tone || null, rect: rect(card), text: txt(card), h: rect(card).h } : null,
    hints: hintEls.map(el => ({ id: el.id || '', className: el.className, role: el.getAttribute('role'), tabindex: el.getAttribute('tabindex'), text: txt(el), rect: rect(el), inCard: !!card && card.contains(el), siblingOfCard: !!card && el.parentElement === card.parentElement })),
    hintCount: hintEls.length,
    dialog: dialog ? { phase: dialog.dataset.phase || null, summary: txt(dialog.querySelector('.time-gate__summary')), buttons: Array.from(dialog.querySelectorAll('button')).map(b => ({ text: txt(b), disabled: b.disabled })), errors: Array.from(dialog.querySelectorAll('.time-gate__error')).map(txt) } : null,
    audit: audit ? { rect: rect(audit), rows: Array.from(audit.querySelectorAll('[data-time-gate-row="audit"]')).map(r => ({ label: txt(r.querySelector('.time-gate__row-label')), value: txt(r.querySelector('.time-gate__row-value, .time-gate__mono')) })), text: txt(audit) } : null,
    disable: (() => { const b = document.getElementById('time-gate-disable-button'); const n = document.getElementById('time-gate-disable-note'); return { exists: !!b, disabled: b ? b.disabled : null, note: n ? txt(n) : null }; })(),
    manual: (() => { const b = document.getElementById('manual-submit'); const n = document.getElementById('manual-time-gate-note'); return { disabled: b ? b.disabled : null, noteHidden: n ? n.hidden : null, note: n ? txt(n) : null }; })(),
    active: a ? { tag: a.tagName, id: a.id || '', className: typeof a.className === 'string' ? a.className : '', text: (a.innerText || a.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60), isBody: a === document.body, inPanel: !!a.closest && a.closest('#time-gate-panel') !== null } : null,
    panelText: txt(panel),
    text: { panel: txt(panel), card: card ? txt(card) : null, main: txt(document.querySelector('main.shell')) },
    bridge: { hasSet: typeof window.tradeKeelHost.setTradeTimeGate === 'function', keys: Object.keys(window.tradeKeelHost), frozen: Object.isFrozen(window.tradeKeelHost) },
  };
})()
`;

const result = {
  meta: {
    mode: 'real desktop host + CDP',
    electron: ELECTRON,
    appDir: APP_DIR,
    database: DB,
    cdpPort: PORT,
    started_at: new Date().toISOString(),
    env: { TRADEKEEL_SQLITE_PATH: DB, TRADEKEEL_TRADE_MODE: 'sandbox' },
  },
  steps: {},
  shots: [],
};

function logStep(name, value) {
  result.steps[name] = value;
}

let cdp = null;
try {
  const target = await findTarget();
  result.meta.targetUrl = target.url;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  await waitFor(cdp, `document.querySelector('#time-gate-host .time-gate') !== null`, 20000);
  await sleep(400);

  logStep('initial', await cdp.eval(MEASURE));
  logStep('initialTradeSnapshot', await cdp.eval(`window.tradeKeelHost.getTradeSnapshot().then(s => ({ mode: s.mode, account_id: s.account_id, namespace: s.namespace, executable: s.executable, time_gate: s.time_gate }))`));
  logStep('bridgeFreezeProbe', await cdp.eval(`(() => { const desc = Object.getOwnPropertyDescriptor(window.tradeKeelHost, 'setTradeTimeGate'); let redefine; try { Object.defineProperty(window.tradeKeelHost, 'setTradeTimeGate', { value: () => Promise.resolve({}) }); redefine = { ok: true }; } catch (e) { redefine = { ok: false, message: String(e && e.message || e) }; } return { descriptor: desc ? { writable: desc.writable, configurable: desc.configurable, enumerable: desc.enumerable, hasValue: typeof desc.value } : null, frozen: Object.isFrozen(window.tradeKeelHost), redefine }; })()`));

  // 打开对话框
  const clickInfo = await clickSelector(cdp, '#time-gate-disable-button', 350);
  logStep('dialogOpen', await cdp.eval(MEASURE));
  logStep('dialogOpenClickInfo', clickInfo);
  result.shots.push(await screenshot(cdp, path.join(SHOTS, 'C-M-02-real-host-dialog.png')));

  // 确认关闭（真实 IPC 往返）
  const confirmInfo = await clickSelector(cdp, '.time-gate__confirm', 500);
  await waitFor(cdp, `document.querySelector('#time-gate-host .time-gate__audit') !== null`, 8000);
  await sleep(200);
  logStep('success', await cdp.eval(MEASURE));
  logStep('successClickInfo', confirmInfo);
  result.shots.push(await screenshot(cdp, path.join(SHOTS, 'C-M-03-real-host-success-audit.png')));

  // 拆解审计卡字段用于幂等重放/重复 ID 请求
  const auditRows = result.steps.success.audit.rows;
  const getRow = (prefix) => {
    const row = auditRows.find(r => r.label && r.label.startsWith(prefix));
    return row ? row.value : null;
  };
  const reqId = getRow('请求 ID');
  const occurredRaw = getRow('发生时间');
  const occurredAt = occurredRaw ? occurredRaw.replace(/（UTC）\s*$/, '').trim() : null;
  const actorRow = getRow('操作人');
  const actor = actorRow || 'desktop_ui';
  result.meta.replay = { request_id: reqId, occurred_at: occurredAt, actor };

  // 幂等重放：同 request_id 同结果（enabled=false）
  logStep('replaySameResult', await cdp.eval(`window.tradeKeelHost.setTradeTimeGate({ enabled: false, actor: ${JSON.stringify(actor)}, request_id: ${JSON.stringify(reqId)}, occurred_at: ${JSON.stringify(occurredAt)}, evidence: null }).then(r => ({ ok: true, result: r })).catch(e => ({ ok: false, name: e && e.name, message: e && e.message, code: e && e.code, keys: e ? Object.keys(e) : [] }))`));

  // 同 request_id 不同结果（enabled=true）→ trade_duplicate_id
  logStep('duplicateIdDifferentResult', await cdp.eval(`window.tradeKeelHost.setTradeTimeGate({ enabled: true, actor: ${JSON.stringify(actor)}, request_id: ${JSON.stringify(reqId)}, occurred_at: ${JSON.stringify(occurredAt)}, evidence: null }).then(r => ({ ok: true, result: r })).catch(e => ({ ok: false, name: e && e.name, message: e && e.message, code: e && e.code, keys: e ? Object.keys(e) : [] }))`));

  // ipc_bad_args 路径
  const badCases = {
    emptyRequestId: `{ enabled: false, actor: 'desktop_ui', request_id: '', occurred_at: '2026-12-24T05:20:00.000Z', evidence: null }`,
    extraField: `{ enabled: false, actor: 'desktop_ui', request_id: 'probe-extra-1', occurred_at: '2026-12-24T05:20:00.000Z', evidence: null, extra: 1 }`,
    nonBooleanEnabled: `{ enabled: 'no', actor: 'desktop_ui', request_id: 'probe-bool-1', occurred_at: '2026-12-24T05:20:00.000Z', evidence: null }`,
    invalidOccurredAt: `{ enabled: false, actor: 'desktop_ui', request_id: 'probe-time-1', occurred_at: 'not-a-time', evidence: null }`,
    badEvidenceShape: `{ enabled: false, actor: 'desktop_ui', request_id: 'probe-ev-1', occurred_at: '2026-12-24T05:20:00.000Z', evidence: { source: 123, observed_at: null, sync_healthy: true, offset_ms: null, synced_at: 'x' } }`,
    noArgs: `undefined`,
  };
  const badResults = {};
  for (const [key, body] of Object.entries(badCases)) {
    const expr = body === 'undefined'
      ? `window.tradeKeelHost.setTradeTimeGate().then(r => ({ ok: true, result: r })).catch(e => ({ ok: false, name: e && e.name, message: e && e.message, code: e && e.code, keys: e ? Object.keys(e) : [] }))`
      : `window.tradeKeelHost.setTradeTimeGate(${body}).then(r => ({ ok: true, result: r })).catch(e => ({ ok: false, name: e && e.name, message: e && e.message, code: e && e.code, keys: e ? Object.keys(e) : [] }))`;
    badResults[key] = await cdp.eval(expr);
  }
  logStep('badArgs', badResults);

  // 快照权威性：重新读取快照
  await clickSelector(cdp, '#trade-refresh', 600);
  await waitFor(cdp, `document.querySelector('#time-gate-host .time-gate') && document.querySelector('#time-gate-host .time-gate').dataset.tone === 'disabled'`, 6000);
  await sleep(300);
  logStep('afterRefreshDisabled', await cdp.eval(MEASURE));
  logStep('snapshotAfterDisable', await cdp.eval(`window.tradeKeelHost.getTradeSnapshot().then(s => ({ time_gate: s.time_gate }))`));
  result.shots.push(await screenshot(cdp, path.join(SHOTS, 'C-M-04-real-host-next-snapshot-disabled.png')));

  // 额外：点击「重新读取快照」后的滚动位置回到面板顶部再截一张常态图
  await cdp.eval(`window.scrollTo(0, 0)`);
  await sleep(150);
  result.shots.push(await screenshot(cdp, path.join(SHOTS, 'C-M-05-real-host-next-snapshot-top.png')));

  result.meta.finished_at = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log('REAL_HOST_OK', OUT, 'shots=', result.shots.length);
} catch (error) {
  result.meta.error = String(error && error.stack || error);
  try { fs.writeFileSync(OUT, JSON.stringify(result, null, 2)); } catch { /* ignore */ }
  console.error('REAL_HOST_FAIL', error);
  process.exitCode = 1;
} finally {
  try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(800);
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  logStream.end();
}
