/**
 * 静态宿主服务装配（host_service 图）。
 *
 * 每个 host_service 显式声明 required / optional 与依赖（ADR-0008 §6）：
 *
 *   host_context        required  ── 无依赖
 *   state_store         required  ── 依赖 host_context
 *   fixture_registry    optional  ── 依赖 host_context
 *   diagnostics_collector optional ── 依赖 state_store + fixture_registry
 *
 * 本票不连接 K 线服务、OKX 账户或任何外部端点；所有服务都是离线占位实现。
 */

import type { HostService, HostServiceContext } from '../host/types';
import { SYNTHETIC_SECRET_CANARY } from '../host/redact';
import { DiagnosticsCollector } from './diagnostics';
import { FixtureRegistry, OFFLINE_FIXTURE_IDS } from './fixture-registry';
import { createLocalDatabaseService, LOCAL_DATABASE_SERVICE_ID } from './local-database';
import { LocalStateStore } from './state-store';
import { STATIC_CAPABILITIES, StaticContextHolder } from './static-context';
import type { LaunchMode, StaticHostContext } from './static-context';
import { resolveDatabaseFilePath } from '../storage';
import type { LocalDatabase } from '../storage';

export const HOST_SERVICE_IDS = {
  hostContext: 'host_context',
  localDatabase: LOCAL_DATABASE_SERVICE_ID,
  stateStore: 'state_store',
  fixtureRegistry: 'fixture_registry',
  diagnostics: 'diagnostics_collector',
} as const;

export interface DefaultHostServicesOptions {
  readonly appInfo: {
    readonly appName: string;
    readonly appVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly launchMode: LaunchMode;
  };
  /** 验证用故障注入：列出的 host_service 在 start 阶段抛错。默认为空。 */
  readonly faultInject?: readonly string[];
  /**
   * 用户数据目录（Electron 的 `app.getPath('userData')`）。
   *
   * 本机状态库的**单文件**就落在这里；渲染进程拿不到这个目录，也拿不到库文件路径。
   */
  readonly userDataDir: string;
}

export interface DefaultHostServices {
  readonly services: readonly HostService[];
  readonly contextHolder: StaticContextHolder;
  readonly stateStore: LocalStateStore;
  readonly fixtureRegistry: FixtureRegistry;
  readonly diagnostics: DiagnosticsCollector;
  /** 已打开的本机状态库；host_service 尚未就绪时为 undefined。 */
  localDatabase(): LocalDatabase | undefined;
}

export function createDefaultHostServices(options: DefaultHostServicesOptions): DefaultHostServices {
  const contextHolder = new StaticContextHolder();
  const stateStore = new LocalStateStore();
  const fixtureRegistry = new FixtureRegistry();
  const diagnostics = new DiagnosticsCollector();
  const localDatabaseBundle = createLocalDatabaseService({
    databaseFilePath: resolveDatabaseFilePath({
      userDataDir: options.userDataDir,
      env: process.env,
    }),
  });

  const hostContext: HostService = {
    id: HOST_SERVICE_IDS.hostContext,
    title: '静态宿主上下文',
    required: true,
    dependsOn: [],
    start(context: HostServiceContext): void {
      const { appName, appVersion, platform, arch, launchMode } = options.appInfo;
      if (!appName || !appVersion) {
        throw new Error('host_context 缺少应用标识');
      }
      const value: StaticHostContext = {
        appName,
        appVersion,
        platform,
        arch,
        launchMode,
        capabilities: STATIC_CAPABILITIES,
      };
      contextHolder.set(value);
      context.log('info', '静态宿主上下文已就绪', {
        app_name: appName,
        app_version: appVersion,
        platform,
        arch,
        launch_mode: launchMode,
      });
    },
    stop(): void {
      contextHolder.clear();
    },
  };

  const stateStoreService: HostService = {
    id: HOST_SERVICE_IDS.stateStore,
    title: '本地状态存储（内存占位）',
    required: true,
    dependsOn: [HOST_SERVICE_IDS.hostContext],
    start(context: HostServiceContext): void {
      const staticContext = contextHolder.require();
      stateStore.clear();
      stateStore.set('host:app_name', staticContext.appName);
      stateStore.set('host:started_at', context.startedAt);
      context.log('info', '本地状态存储已就绪', {
        persistence: 'none',
        note: 'REQ-T1-05 落地前的内存占位，不落盘、不存凭证',
      });
    },
    stop(): void {
      stateStore.clear();
    },
  };

  const fixtureRegistryService: HostService = {
    id: HOST_SERVICE_IDS.fixtureRegistry,
    title: '离线 fixture 清单',
    required: false,
    dependsOn: [HOST_SERVICE_IDS.hostContext],
    start(context: HostServiceContext): void {
      contextHolder.require();
      if (OFFLINE_FIXTURE_IDS.length === 0) {
        throw new Error('离线 fixture 清单为空');
      }
      fixtureRegistry.load(OFFLINE_FIXTURE_IDS);
      context.log('info', '离线 fixture 清单已就绪', { fixture_count: fixtureRegistry.count() });
    },
    stop(): void {
      fixtureRegistry.clear();
    },
  };

  const localDatabaseService: HostService = {
    ...localDatabaseBundle.service,
    dependsOn: [HOST_SERVICE_IDS.hostContext],
  };

  const diagnosticsService: HostService = {
    id: HOST_SERVICE_IDS.diagnostics,
    title: '宿主诊断收集',
    required: false,
    dependsOn: [HOST_SERVICE_IDS.stateStore, HOST_SERVICE_IDS.fixtureRegistry],
    start(context: HostServiceContext): void {
      if (stateStore.size() === 0) {
        throw new Error('state_store 未提供任何宿主状态');
      }
      diagnostics.clear();
      diagnostics.record(
        `diagnostics_collector 就绪：fixture=${fixtureRegistry.count()}，state_entries=${stateStore.size()}`,
      );
      context.log('info', '宿主诊断收集已就绪', {
        fixture_count: fixtureRegistry.count(),
        state_entries: stateStore.size(),
      });
    },
    stop(): void {
      diagnostics.clear();
    },
  };

  const faults = new Set(options.faultInject ?? []);
  const services = [
    hostContext,
    localDatabaseService,
    stateStoreService,
    fixtureRegistryService,
    diagnosticsService,
  ].map(service => withFaultInjection(service, faults));

  return {
    services,
    contextHolder,
    stateStore,
    fixtureRegistry,
    diagnostics,
    localDatabase: localDatabaseBundle.getDatabase,
  };
}

/**
 * 验证用故障注入包装：只替换 start，stop 保持原样。
 * 错误消息带合成敏感标记，用于验证脱敏链路（REQ-G-03），绝不使用真实凭证。
 */
function withFaultInjection(service: HostService, faults: ReadonlySet<string>): HostService {
  if (!faults.has(service.id)) {
    return service;
  }
  return {
    ...service,
    start(): Promise<void> {
      return Promise.reject(
        new Error(`故障注入（验证用）：host_service ${service.id} 启动失败；api_key=${SYNTHETIC_SECRET_CANARY}`),
      );
    },
  };
}
