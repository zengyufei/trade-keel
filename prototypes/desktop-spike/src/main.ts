import { app, BrowserWindow, Menu, ipcMain, powerMonitor } from 'electron';
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HostPowerBridge } from './power/power-bridge';

const mainStartedAt = Date.now();
const spikeConfigDir = path.join(os.homedir(), 'Library', 'Application Support', 'trade-keel-spike');
const reportPath = path.join(spikeConfigDir, 'launch-report.json');
const events: Record<string, unknown>[] = [];

let window: BrowserWindow | null = null;
let host: ChildProcess | null = null;
let hostExited = false;
let quitting = false;
let hostReadyAt: number | null = null;
let windowReadyAt: number | null = null;
const latest: Record<string, Record<string, unknown>> = {};
const hostPower = new HostPowerBridge({ monitor: powerMonitor });

function argValue(name: string): number | null {
  const prefix = `--${name}=`;
  const match = process.argv.find(argument => argument.startsWith(prefix));
  if (!match) return null;
  const value = Number(match.slice(prefix.length));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function writeReport(): void {
  if (hostReadyAt === null || windowReadyAt === null) return;
  try {
    fs.mkdirSync(spikeConfigDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      reportPath,
      JSON.stringify(
        {
          mainStartedAt,
          windowReadyAt,
          hostReadyAt,
          hostPid: host?.pid ?? null,
          appVersion: app.getVersion(),
          electron: process.versions.electron,
          node: process.versions.node,
          chrome: process.versions.chrome,
          cwd: process.cwd().split(os.homedir()).join('<home>'),
          windowStartupMs: windowReadyAt - mainStartedAt,
          hostStartupMs: hostReadyAt - mainStartedAt,
          config: latest.config ?? null,
          sqlite: latest.sqlite ?? null,
          ws: latest.ws ?? null,
          lifecycle: latest['ws-lifecycle'] ?? null,
          wsError: latest['ws-error'] ?? null,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  } catch {
    // Evidence is best effort; the app must keep running.
  }
}

function forward(event: Record<string, unknown>): void {
  events.push(event);
  if (events.length > 200) events.shift();
  if (
    typeof event.type === 'string' &&
    ['config', 'sqlite', 'ws', 'ready', 'ws-lifecycle', 'ws-error'].includes(event.type)
  ) {
    latest[event.type] = event;
    writeReport();
  }
  window?.webContents.send('spike:event', event);
}

function startHost(): void {
  if (host && !hostExited) stopHost();
  const hostPath = path.join(__dirname, 'host', 'host.js');
  const child = spawn(process.execPath, [hostPath], {
    cwd: os.homedir(),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  host = child;
  hostPower.start(child);
  hostExited = false;
  let buffered = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('SPIKE_EVENT ')) continue;
      try {
        const event = JSON.parse(line.slice('SPIKE_EVENT '.length)) as Record<string, unknown>;
        if (event.type === 'ready') {
          hostReadyAt = Date.now();
          writeReport();
        }
        forward(event);
      } catch {
        // Ignore malformed host lines.
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    forward({ type: 'host-stderr', message: chunk.toString('utf8').slice(0, 400) });
  });
  child.on('exit', (code, signal) => {
    if (host !== child) {
      forward({ type: 'host-exit', code, signal, stale: true });
      if (quitting) app.quit();
      return;
    }
    hostExited = true;
    hostPower.stop();
    forward({ type: 'host-exit', code, signal });
    if (quitting) app.quit();
  });
}

function stopHost(): void {
  hostPower.stop();
  const child = host;
  host = null;
  if (child && child.exitCode === null && !child.killed) child.kill('SIGTERM');
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 980,
    height: 760,
    show: false,
    title: 'TradeKeel M0 Spike',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  window.once('ready-to-show', () => {
    windowReadyAt = Date.now();
    writeReport();
    window?.show();
    const autoClose = argValue('spike-auto-close-ms');
    if (autoClose !== null) {
      setTimeout(() => {
        const closedAt = Date.now();
        window?.close();
        try {
          fs.writeFileSync(
            path.join(spikeConfigDir, 'evidence-window-closed.json'),
            JSON.stringify({ closedAt, hostPid: host?.pid ?? null }),
            { mode: 0o600 },
          );
        } catch {
          // evidence is best effort
        }
      }, autoClose);
    }
    const autoQuit = argValue('spike-auto-quit-ms');
    if (autoQuit !== null) {
      setTimeout(() => app.quit(), autoQuit);
    }
  });
  window.on('closed', () => {
    window = null;
  });
}

function buildMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'TradeKeelSpike',
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          {
            label: '关闭窗口（宿主继续运行）',
            accelerator: 'CmdOrCtrl+W',
            click: () => window?.close(),
          },
          { type: 'separator' },
          { role: 'quit', label: '退出（终止宿主）' },
        ],
      },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }] },
    ]),
  );
}

ipcMain.handle('spike:snapshot', () => ({
  appVersion: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
  hostPid: host?.pid ?? null,
  hostExited,
  events,
}));
ipcMain.handle('spike:quit', () => {
  app.quit();
});

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) createWindow();
    window?.show();
    window?.focus();
  });
  app.whenReady().then(() => {
    buildMenu();
    startHost();
    createWindow();
    app.on('activate', () => {
      if (!window) createWindow();
    });
  });
}

// Spike behavior: closing the single window must leave the Node host running.
app.on('window-all-closed', () => {});

app.on('before-quit', event => {
  if (!host || hostExited || quitting) return;
  event.preventDefault();
  quitting = true;
  const child = host;
  stopHost();
  setTimeout(() => {
    if (child && !hostExited) child.kill('SIGKILL');
    app.quit();
  }, 1500).unref();
});
