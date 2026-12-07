/**
 * Electron 主进程入口：只做装配。
 *
 * 宿主生命周期、依赖图、失败隔离与反向停止全部在 `src/host/**`（纯 Node，可单测）；
 * 单实例、launch_at_login、explicit_quit 与 IPC 白名单在 `src/main/**` 的可注入模块里。
 */

import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, Menu, ipcMain } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';

import { DesktopHost } from '../host/desktop-host';
import { createRedactingLogger } from '../host/redact';
import type { HostSnapshot } from '../host/types';
import { createDefaultHostServices } from '../services';
import type { LaunchMode } from '../services/static-context';
import { createExplicitQuit, resolveWindowCloseAction } from './explicit-quit';
import type { ExplicitQuitController } from './explicit-quit';
import { toIpcSnapshot } from './ipc-boundary';
import type { IpcSenderFrameLike } from './ipc-boundary';
import { IPC_CHANNELS } from './ipc-manifest';
import { registerHostIpc } from './host-ipc';
import {
  decideInitialWindowVisibility,
  isLaunchAtLoginEnabled,
  setLaunchAtLogin,
  wasLaunchedAtLogin,
} from './launch-at-login';
import { installSingleInstance } from './single-instance';
import { readVerificationOptions, scheduleVerificationActions } from './verification';

const logger = createRedactingLogger({
  sink: line => {
    process.stdout.write(`${line}\n`);
  },
});

interface MainWindowBundle {
  readonly window: BrowserWindow;
  /**
   * sender 校验策略：只接受主窗口顶层 frame，且 frame URL 必须是本应用 renderer 入口。
   * dev server 形态的 origin 从**实际加载地址**取得（不写死端口）。
   */
  readonly senderPolicy: {
    mainFrame: IpcSenderFrameLike | null;
    rendererEntryPath: string | null;
    devOrigin: string | null;
  };
}

function createMainWindow(): MainWindowBundle {
  const rendererEntryPath = path.join(__dirname, '..', 'renderer', 'index.html');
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

  // 主窗口顶层 frame 只取一次并固定：Electron 按 frame 缓存 WebFrameMain，对象相等即可判定「同一个 frame」。
  const senderPolicy: MainWindowBundle['senderPolicy'] = {
    mainFrame: window.webContents.mainFrame,
    rendererEntryPath,
    devOrigin: null,
  };

  window.webContents.on('did-finish-load', () => {
    // 端口取自实际加载地址：dev server 形态才允许 http(s)，本地 file:// 形态保持 devOrigin=null。
    senderPolicy.devOrigin = httpOriginOf(window.webContents.mainFrame.url);
  });

  void window.loadFile(rendererEntryPath);
  return { window, senderPolicy };
}

function httpOriginOf(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // 非法 URL 一律当作「非 dev server 形态」。
  }
  return null;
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
  let quit: ExplicitQuitController | null = null;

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
    onSecondaryDetected: () => {
      // 用同步写：app.exit(0) 会立刻结束进程，异步写会丢日志。
      const line = JSON.stringify({
        scope: 'desktop_host',
        level: 'info',
        message: '已有 desktop_host 实例，聚焦现有窗口后退出新实例',
      });
      try {
        fs.writeSync(1, `${line}\n`);
      } catch {
        logger.log('info', '已有 desktop_host 实例，聚焦现有窗口后退出新实例');
      }
    },
  });
  if (!isPrimary) {
    logger.log('info', '已有 desktop_host 实例，聚焦现有窗口后退出新实例');
    return;
  }

  // 关闭窗口只隐藏，不退出（ADR-0008 §8）。
  app.on('window-all-closed', () => {
    if (!quit?.isQuitRequested()) {
      logger.log('info', '所有窗口已关闭，宿主继续运行');
    }
  });

  void app.whenReady().then(async () => {
    const verification = readVerificationOptions(process.env);
    const launchedAtLogin = wasLaunchedAtLogin(app) || verification.simulateLoginLaunch;
    const launchMode: LaunchMode = launchedAtLogin ? 'login' : 'normal';

    logger.log('info', '应用启动', {
      app_name: app.getName(),
      app_version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      launch_mode: launchMode,
      launch_at_login_enabled: isLaunchAtLoginEnabled(app),
    });

    const { services } = createDefaultHostServices({
      appInfo: {
        appName: app.getName(),
        appVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        launchMode,
      },
      faultInject: verification.faultInject,
      // 本机状态库的路径只在主进程解析；渲染进程拿不到它。
      userDataDir: app.getPath('userData'),
    });

    const host = new DesktopHost({
      services,
      logger,
      hostVersion: app.getVersion(),
    });

    const created = createMainWindow();
    mainWindow = created.window;
    const window = mainWindow;

    quit = createExplicitQuit({
      host,
      closeAllWindows: () => {
        mainWindow?.destroy();
        mainWindow = null;
      },
      quitApp: () => app.quit(),
      log: message => logger.log('info', message),
    });
    const quitController = quit;

    window.on('close', event => {
      if (resolveWindowCloseAction({ quitting: quitController.isQuitRequested() }) === 'hide') {
        event.preventDefault();
        window.hide();
      }
    });

    const sendSnapshot = (snapshot: HostSnapshot): void => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.state, toIpcSnapshot(snapshot));
      }
    };

    registerHostIpc({
      ipcMain,
      senderPolicy: created.senderPolicy,
      getSnapshot: () => host.snapshot(),
      requestExplicitQuit: () => {
        void quitController.requestExplicitQuit();
      },
      hideWindow,
      getLaunchAtLogin: () => isLaunchAtLoginEnabled(app),
      setLaunchAtLogin: (enabled: boolean) => {
        setLaunchAtLogin(app, enabled);
        return isLaunchAtLoginEnabled(app);
      },
      log: (level, message, fields) => {
        logger.log(level, message, fields);
      },
    });

    buildMenu({
      showWindow,
      hideWindow,
      explicitQuit: () => {
        void quitController.requestExplicitQuit();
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
      if (!quitController.isQuitRequested()) {
        event.preventDefault();
        void quitController.requestExplicitQuit();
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
    scheduleVerificationActions(verification, window, logger);
  });
}

main();
