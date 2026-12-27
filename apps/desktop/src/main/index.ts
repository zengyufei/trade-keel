/**
 * Electron 主进程入口：只做装配。
 *
 * 宿主生命周期、依赖图、失败隔离与反向停止全部在 `src/host/**`（纯 Node，可单测）；
 * 单实例、launch_at_login、explicit_quit 与 IPC 白名单在 `src/main/**` 的可注入模块里。
 */

import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, Menu, ipcMain, powerMonitor } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { DesktopHost } from '../host/desktop-host';
import { createRedactingLogger, describeError, redact } from '../host/redact';
import type { HostSnapshot } from '../host/types';
import { createDefaultHostServices } from '../services';
import type { LaunchMode } from '../services/static-context';
import { resolveDatabaseFilePath } from '../storage';
import { assertAccountId, assertTradingMode, scopeEquals } from '../trade/modes';
import type { TradingMode } from '../trade/modes';
import { createAppExplicitQuit, onAppBeforeQuit, resolveWindowCloseAction } from './explicit-quit';
import type { ExplicitQuitController } from './explicit-quit';
import { toIpcSnapshot } from './ipc-boundary';
import { IpcBoundaryError } from './ipc-boundary';
import type { IpcSenderFrameLike } from './ipc-boundary';
import { IPC_CHANNELS, IPC_ERROR_CODES } from './ipc-manifest';
import { registerHostIpc } from './host-ipc';
import { createLiveHealthPort } from './live-health-wiring';
import { createLiveRecoveryWiring } from './live-recovery-wiring';
import { createElectronPowerLifecyclePort } from './power-lifecycle-bridge';
import {
  decideInitialWindowVisibility,
  isLaunchAtLoginEnabled,
  setLaunchAtLogin,
  wasLaunchedAtLogin,
} from './launch-at-login';
import { installSingleInstance } from './single-instance';
import { readVerificationOptions, scheduleVerificationActions } from './verification';
import {
  SIGNAL_SAMPLE_ENV,
  SignalEvidenceSession,
  resolveSignalEvidenceSampleId,
} from './signal-evidence-session';
import {
  DEFAULT_ACCOUNT_BY_MODE,
  TRADE_ACCOUNT_ENV,
  TRADE_MODE_ENV,
  TradeSession,
  demoCancelTimeoutFactsFor,
  startTimeGateTicker,
} from './trade-session';
import type { TradeSessionPort, TimeGateTicker } from './trade-session';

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

/**
 * 当前会话的模式与账户。
 *
 * 只认环境变量里的**逻辑标识**（`TRADEKEEL_TRADE_MODE` / `TRADEKEEL_TRADE_ACCOUNT`）；
 * 取值非法时回退到该模式的默认账户并记日志，不让配置错误把应用带崩。
 */
function resolveTradeSessionScope(env: NodeJS.ProcessEnv): {
  readonly mode: TradingMode;
  readonly accountId: string;
} {
  let mode: TradingMode = 'sandbox';
  const rawMode = env[TRADE_MODE_ENV];
  if (typeof rawMode === 'string' && rawMode.trim() !== '') {
    try {
      assertTradingMode(rawMode.trim());
      mode = rawMode.trim() as TradingMode;
    } catch {
      mode = 'sandbox';
    }
  }

  const rawAccount = env[TRADE_ACCOUNT_ENV];
  let accountId = DEFAULT_ACCOUNT_BY_MODE[mode];
  if (typeof rawAccount === 'string' && rawAccount.trim() !== '') {
    try {
      assertAccountId(rawAccount.trim());
      accountId = rawAccount.trim();
    } catch {
      accountId = DEFAULT_ACCOUNT_BY_MODE[mode];
    }
  }
  return { mode, accountId };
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
  let tradeSession: TradeSession | null = null;
  let timeGateTicker: TimeGateTicker | null = null;

  const stopTimeGateTicker = (): void => {
    timeGateTicker?.stop();
    timeGateTicker = null;
  };

  const tradePort: TradeSessionPort = {
    snapshot: () => requireTradeSession().snapshot(),
    submitIntent: request => requireTradeSession().submitIntent(request),
    cancelIntent: request => requireTradeSession().cancelIntent(request),
    closePosition: request => requireTradeSession().closePosition(request),
    get scope() {
      return requireTradeSession().scope;
    },
    setTimeGateEnabled: (scope, enabled, options) =>
      requireTradeSession().setTimeGateEnabled(scope, enabled, options),
  };

  const requireTradeSession = (): TradeSession => {
    if (!tradeSession) {
      throw new IpcBoundaryError(IPC_ERROR_CODES.internal);
    }
    return tradeSession;
  };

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

    // #57：固定样本只在这里选一次；渲染进程不读环境变量，也拿不到样本目录。
    const signalEvidenceSession = new SignalEvidenceSession({
      sampleId: resolveSignalEvidenceSampleId(process.env),
    });
    logger.log('info', '信号证据固定样本已选定', {
      requested: process.env[SIGNAL_SAMPLE_ENV] ?? null,
      selected: signalEvidenceSession.sampleId,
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

    const currentSession = () => tradeSession;
    quit = createAppExplicitQuit({
      host,
      window,
      app,
      dialog,
      currentSession,
      closeAllWindows: () => {
        mainWindow?.destroy();
        mainWindow = null;
      },
      onCommitted: () => {
        stopTimeGateTicker();
        tradeSession?.close();
        tradeSession = null;
      },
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

    const liveHealth = createLiveHealthPort({
      currentScope: () => (tradeSession === null ? null : tradeSession.scope),
    });

    // #68：电源生命周期端口只能在 app ready 之后构造（powerMonitor 未 ready 不可用）。
    const powerPort = createElectronPowerLifecyclePort({
      powerMonitor,
      now: () => new Date().toISOString(),
    });

    // #68：恢复编排复用当前会话既有仓储（不建第二个数据库连接），并按 scopeEquals 校验命名空间。
    const liveRecovery = createLiveRecoveryWiring({
      currentScope: () => (tradeSession === null ? null : tradeSession.scope),
      repositoryFor: scope => {
        const session = tradeSession;
        if (session === null) return null;
        if (!scopeEquals(scope, session.scope)) return null;
        return session.recoveryRepository;
      },
      invalidateHealth: () => liveHealth.invalidate(),
      log: message => logger.log('info', message),
      now: () => new Date().toISOString(),
    });
    const unsubscribePower = powerPort.subscribe(event => liveRecovery.handle(event));
    const releasePower = (): void => {
      // 退订与释放都幂等：before-quit / window-all-closed 各调一次也无损失。
      unsubscribePower();
      liveRecovery.dispose();
    };
    app.on('window-all-closed', releasePower);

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
      tradeSession: tradePort,
      signalEvidenceSession,
      liveHealth,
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
      releasePower();
      stopTimeGateTicker();
      onAppBeforeQuit(
        event,
        quitController,
        () => tradeSession,
        () => { tradeSession = null; },
      );
    });

    const snapshot = await host.start();
    if (quitController.isQuitRequested()) return;
    // 交易会话在本机状态库迁移完成后再建：库表就绪才有意义（契约 §12）。
    const tradeScope = resolveTradeSessionScope(process.env);
    try {
      const session = new TradeSession({
        mode: tradeScope.mode,
        accountId: tradeScope.accountId,
        databaseFilePath: resolveDatabaseFilePath({
          userDataDir: app.getPath('userData'),
          env: process.env,
        }),
        demoCancelTimeoutFacts: demoCancelTimeoutFactsFor(tradeScope.mode, tradeScope.accountId),
      });
      tradeSession = session;
      logger.log('info', '交易会话已就绪', {
        mode: tradeScope.mode,
        account_id: tradeScope.accountId,
        executable: tradeScope.mode === 'sandbox',
      });
      // #38 G-06：构造会话后启动时间禁入清扫节拍；unref + 单飞护栏，退出时停止。
      timeGateTicker = startTimeGateTicker({
        tick_ms: session.timeGateTickMs,
        refresh: () => session.refreshTimeGate(),
        log: (level, message, fields) => logger.log(level, message, fields),
      });
      // #197 接线：虚拟盘只读同步在**主进程 trade 服务层**内跑一次
      // （fake-only 合成快照；不新增渲染侧 IPC 通道，不新增下单 / 撤单入口）。
      try {
        const outcome = await tradeSession.syncDemoSnapshot();
        if (outcome !== null) {
          logger.log('info', '虚拟盘只读同步完成', {
            mode: outcome.scope.mode,
            status: outcome.sync.status,
            unknown_count: outcome.sync.unknowns.length,
            rule_2_agrees: outcome.rule_2_agrees,
            rule_2_sync_unknown: outcome.rule_2_sync_unknown,
            rule_2_recovery_unknown: outcome.rule_2_recovery_unknown,
          });
        }
      } catch (error) {
        // 同步失败不拖垮应用启动：交易通道不可用时只记日志（脱敏）。
        logger.log('error', '虚拟盘只读同步失败', {
          mode: tradeScope.mode,
          detail: redact(describeError(error)),
        });
      }
    } catch (error) {
      logger.log('error', '交易会话初始化失败（交易通道不可用）', {
        mode: tradeScope.mode,
        detail: redact(describeError(error)),
      });
    }
    if (quitController.isQuitRequested()) return;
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
