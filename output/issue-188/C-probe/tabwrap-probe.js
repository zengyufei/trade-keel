/**
 * 切片 C 补充探针：对话框内 Tab 正向循环补齐（cancel→confirm→cancel 回绕）。
 * 只在面板对话框内做键盘循环；不写入任何文件（只输出 JSON 到 stdout）。
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
const WORKTREE = process.env.TK_WORKTREE;
const PRELOAD = process.env.TK_PRELOAD;
const INDEX = path.join(WORKTREE, 'apps/desktop/dist/renderer/index.html');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const GATE = {
  enabled: true, blocked: true, reason: 'daily_window',
  unlock_at_beijing: '2026-01-13 05:15 +08:00',
  clock_status: 'trusted', clock_source: 'synthetic_fixture',
  observed_at: '2026-01-12T20:45:00.000Z', domain_code: 'time_window_blocked',
};

ipcMain.handle('fake:getSnapshot', () => ({ host_state: 'ready', startup_error: null, services: [], sequence: 1, updated_at: '2026-12-24T05:20:00.000Z' }));
ipcMain.handle('fake:getLaunchAtLogin', () => false);
ipcMain.handle('fake:setLaunchAtLogin', () => false);
ipcMain.handle('fake:getSignalEvidence', () => { throw new Error('probe_no_signal_sample'); });
ipcMain.handle('fake:submitTradeIntent', () => ({ client_intent_id: 'probe', state: 'rejected', message: 'probe' }));
ipcMain.handle('fake:cancelTradeIntent', () => ({ state: 'rejected', message: 'probe' }));
ipcMain.handle('fake:closeTradePosition', () => ({ state: 'rejected', message: 'probe' }));
ipcMain.handle('fake:getTradeSnapshot', () => ({
  mode: 'sandbox', mode_label: '沙盘', mode_description: '本地沙盘模拟',
  account_id: 'acct_sandbox_local', account_display_name: '沙盘本机账户', venue: 'local_sandbox',
  connection_state: 'offline', connection_label: '离线（本地合成）', executable: true,
  execution_label: '本地模拟执行（沙盘）', namespace: 'sandbox/acct#18',
  updated_at: '2026-12-24T05:20:00.000Z', positions: [], orders: [],
  budget: { initial_capital: '0.00000000', capital_base: '0.00000000', net_deposit: '0.00000000', day_occupied: '0.00000000', swing_occupied: '0.00000000', high_water: '0.00000000', reserved_margin: '0.00000000', realized_pnl: '0.00000000' },
  halted: false, halt_flags: 'none', ledger_entry_count: 0, consistency_ok: true, consistency_issues: [],
  time_gate: GATE,
}));

const ACTIVE = `(() => { const a = document.activeElement; return { tag: a && a.tagName, id: a && a.id || '', className: a && typeof a.className === 'string' ? a.className : '', text: a ? (a.innerText || a.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40) : null, inDialog: !!(a && a.closest && a.closest('.time-gate__dialog')) }; })()`;

async function js(win, expr) { return win.webContents.executeJavaScript(expr, true); }
async function pressKey(win, keyCode, modifiers = []) {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  await sleep(25);
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  await sleep(120);
}
async function clickSelector(win, selector) {
  const info = await js(win, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const x = Math.round(info.x), y = Math.round(info.y);
  win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  await sleep(20);
  win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await sleep(200);
}

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const out = {};
  try {
    const win = new BrowserWindow({ width: 960, height: 720, show: false, webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false } });
    await win.loadFile(INDEX);
    for (let i = 0; i < 100; i++) {
      if (await js(win, `document.querySelector('#time-gate-host .time-gate') !== null`)) break;
      await sleep(80);
    }
    await sleep(200);
    await clickSelector(win, '#time-gate-disable-button');
    out.open = await js(win, ACTIVE);
    await pressKey(win, 'Tab');
    out.tab1 = await js(win, ACTIVE);
    await pressKey(win, 'Tab');
    out.tab2Wrap = await js(win, ACTIVE);
    await pressKey(win, 'Tab');
    out.tab3 = await js(win, ACTIVE);
    await pressKey(win, 'Tab', ['shift']);
    out.shiftTabBack = await js(win, ACTIVE);
    console.log('TABWRAP_RESULT ' + JSON.stringify(out));
  } catch (e) {
    console.log('TABWRAP_ERROR ' + (e && e.stack || e));
  }
  app.exit(0);
});
