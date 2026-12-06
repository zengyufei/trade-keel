/**
 * Electron 主进程入口：只做装配。
 *
 * 宿主生命周期、依赖图、失败隔离与反向停止全部在 `src/host/**`（纯 Node，可单测）；
 * 单实例、launch_at_login、explicit_quit 与 IPC 白名单在 `src/main/**` 的可注入模块里。
 */

import path from 'node:path';
import { app, BrowserWindow, Menu, ipcMain } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';

import { DesktopHost } from '../host/desktop-host';
import { createRedactingLogger } from '../host/redact';
import type { HostSnapshot } from '../host/types';
import { createDefaultHostServices } from '../services';
import type { LaunchMode } from '../services/static-context';
import { createExplicitQuit, resolveWindowCloseAction } from './explicit-quit';
import { HOST_IPC_CHANNELS, registerHostIpc } from './host-ipc';
import {
  decideInitialWindowVisibility,
  isLaunchAtLoginEnabled,
  setLaunchAtLogin,
  wasLaunchedAtLogin,
} from './launch-at-login';
import { installSingleInstance } from './single-instance';

const logger = createRedactingLogger({
  sink: line => {
    process.stdout.write(`${line}\n`);
  },
});

/** 验证用故障注入：TRADEKEEL_HOST_FAULT_INJECT="state_store,fixture_registry"。 */
function parseFaultInject(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map(value => value.trim())
    .filter(value => value.length > 0);
}

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'TradeKeel',
    backgroundColor: '#0f1218',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
    }
  });
  window.webContents.on('console-message', (...args: unknown[]) => {
    const first = args[0] as { level?: unknown; message?: unknown } | undefined;
    const level = typeof first?.level === 'string' ? first.level : String(args[1] ?? '');
    const message = typeof first?.message === 'string' ? first.message : String(args[2] ?? '');
    logger.log('info', 'renderer 控制台', { level, message });
  });

  window.on('show', () => logger.log('info', '主窗口已显示'));
  window.on('hide', () => logger.log('info', '主窗口已隐藏（宿主继续运行）'));
  window.on('closed', () => logger.log('info', '主窗口已销毁'));

  void window.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  return window;
}

function buildMenu(actions: { showWindow: () => void; hideWindow: () => void; explicitQuit: () => void }): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'TradeKeel',
      submenu: [
        { role: 'about', label: '关于 TradeKeel' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 TradeKeel' },
        { type: 'separator' },
        {
          label: '退出 TradeKeel',
          accelerator: 'Command+Q',
          click: () => actions.explicitQuit(),
        },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '显示主窗口', click: () => actions.showWindow() },
        { label: '隐藏主窗口', click: () => actions.hideWindow() },
        { type: 'separator' },
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function main(): void {
  app.setName('TradeKeel');

  let mainWindow: BrowserWindow | null = null;

  const showWindow = (): void => {
    if (!mainWindow) {
      return;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  };

  const hideWindow = (): void => {
    mainWindow?.hide();
  };

  // ADR-0008 §7：重复启动只聚焦已有窗口并退出新实例，绝不创建第二个 desktop_host。
  const isPrimary = installSingleInstance({
    app: {
      requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
      on: (event, listener) => {
        app.on(event, (electronEvent, argv, workingDirectory) => {
          listener(electronEvent, argv, workingDirectory);
        });
      },
      exit: code => app.exit(code),
    },
    focusExistingWindow: showWindow,
  });
  if (!isPrimary) {
    logger.log('info', '已有 desktop_host 实例，聚焦现有窗口后退出新实例');
    return;
  }

  // 关闭窗口只隐藏，不退出（ADR-0008 §8）。
  app.on('window-all-closed', () => {
    logger.log('info', '所有窗口已关闭，宿主继续运行');
  });

  void app.whenReady().then(async () => {
    const launchedAtLogin = wasLaunchedAtLogin(app) || process.env.TRADEKEEL_VERIFY_LOGIN_LAUNCH === '1';
    const launchMode: LaunchMode = launchedAtLogin ? 'login' : 'normal';

    logger.log('info', '应用启动', {
      app_name: app.getName(),
      app_version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      launch_mode: launchMode,
    });

    const { services } = createDefaultHostServices({
      appInfo: {
        appName: app.getName(),
        appVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        launchMode,
      },
      faultInject: parseFaultInject(process.env.TRADEKEEL_HOST_FAULT_INJECT),
    });

    const host = new DesktopHost({
      services,
      logger,
      hostVersion: app.getVersion(),
    });

    mainWindow = createMainWindow();
    const window = mainWindow;

    const quit = createExplicitQuit({
      host,
      closeAllWindows: () => {
        mainWindow?.destroy();
        mainWindow = null;
      },
      quitApp: () => app.quit(),
      log: message => logger.log('info', message),
    });

    window.on('close', event => {
      if (resolveWindowCloseAction({ quitting: quit.isQuitRequested() }) === 'hide') {
        event.preventDefault();
        window.hide();
      }
    });

    const sendSnapshot = (snapshot: HostSnapshot): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(HOST_IPC_CHANNELS.state, snapshot);
      }
    };

    registerHostIpc({
      ipcMain,
      getSnapshot: () => host.snapshot(),
      requestExplicitQuit: () => {
        void quit.requestExplicitQuit();
      },
      hideWindow,
      getLaunchAtLogin: () => isLaunchAtLoginEnabled(app),
      setLaunchAtLogin: (enabled: boolean) => {
        setLaunchAtLogin(app, enabled);
        return isLaunchAtLoginEnabled(app);
      },
    });

    buildMenu({
      showWindow,
      hideWindow,
      explicitQuit: () => {
        void quit.requestExplicitQuit();
      },
    });

    host.subscribe(sendSnapshot);
    window.webContents.on('did-finish-load', () => {
      sendSnapshot(host.snapshot());
    });

    app.on('activate', () => {
      showWindow();
    });

    app.on('before-quit', event => {
      if (!quit.isQuitRequested()) {
        event.preventDefault();
        void quit.requestExplicitQuit();
      }
    });

    const snapshot = await host.start();
    const visibility = decideInitialWindowVisibility({
      launchedAtLogin,
      hostState: snapshot.host_state,
    });
    logger.log('info', '启动完成', {
      host_state: snapshot.host_state,
      launch_mode: launchMode,
      window_visibility: visibility,
    });
    if (visibility === 'show') {
      showWindow();
    }
  });
}

main();
