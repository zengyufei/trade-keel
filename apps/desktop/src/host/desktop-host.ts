/**
 * desktop_host：Electron 主进程内的静态宿主，负责 host_service 的启动、停止与状态。
 *
 * 严格实现 ADR-0008：
 * - 启动前先校验依赖图，缺依赖/循环依赖时一个服务都不启动（host_state=not_ready）；
 * - required 失败 → **首个失败即 fail fast**：不再尝试启动任何后续服务；失败服务的传递依赖者 skipped，
 *   其余尚未启动的服务保持 stopped；已启动服务按启动的严格反向顺序停止，host_state=not_ready；
 * - optional 失败 → 不阻断其它服务，全部必需就绪时 host_state=degraded；
 * - 停止严格反向顺序；host_state 逐次广播给订阅者（UI 只读快照）。
 *
 * 本模块不依赖 Electron，可在纯 Node 下做单测。
 */

import { HostConfigError, planStartupOrder } from './graph';
import { describeError, redact } from './redact';
import type {
  HostLogger,
  HostService,
  HostServiceContext,
  HostSnapshot,
  HostSnapshotListener,
  HostStartupError,
  HostState,
  ServiceReasonCode,
  ServiceSnapshot,
  ServiceState,
} from './types';

interface ServiceRecord {
  id: string;
  title: string;
  required: boolean;
  dependsOn: readonly string[];
  state: ServiceState;
  reason: string | null;
  reasonCode: ServiceReasonCode | null;
  startedAt: string | null;
  stoppedAt: string | null;
}

export interface DesktopHostOptions {
  readonly services: readonly HostService[];
  readonly logger?: HostLogger;
  readonly now?: () => Date;
  readonly hostVersion?: string;
  readonly platform?: string;
  readonly arch?: string;
}

const STOP_REASON_TEXT: Readonly<Record<string, string>> = {
  required_service_failed: '必需 host_service 启动失败，已按启动的严格反向顺序停止',
  explicit_quit: 'explicit_quit：宿主停止',
  host_shutdown: '宿主停止',
};

const silentLogger: HostLogger = {
  log: () => undefined,
};

export class DesktopHost {
  private readonly services: readonly HostService[];
  private readonly byId = new Map<string, HostService>();
  private readonly records = new Map<string, ServiceRecord>();
  private readonly logger: HostLogger;
  private readonly now: () => Date;
  private readonly hostVersion: string;
  private readonly platform: string;
  private readonly arch: string;
  private readonly listeners = new Set<HostSnapshotListener>();

  private hostState: HostState = 'stopped';
  private startupError: HostStartupError | null = null;
  private startOrder: string[] = [];
  private sequence = 0;
  private updatedAt: string;
  private startedAt: string;
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;

  constructor(options: DesktopHostOptions) {
    this.services = [...options.services];
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date());
    this.hostVersion = options.hostVersion ?? '0.0.0';
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    for (const service of this.services) {
      this.byId.set(service.id, service);
    }
    this.updatedAt = this.isoNow();
    this.startedAt = this.updatedAt;
    this.resetRecords();
  }

  subscribe(listener: HostSnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stateOf(serviceId: string): ServiceState | undefined {
    return this.records.get(serviceId)?.state;
  }

  snapshot(): HostSnapshot {
    return {
      host_state: this.hostState,
      startup_error: this.startupError
        ? { code: this.startupError.code, message: this.startupError.message, service_ids: [...this.startupError.service_ids] }
        : null,
      services: [...this.records.values()].map(toServiceSnapshot),
      sequence: this.sequence,
      updated_at: this.updatedAt,
    };
  }

  /** 启动：拓扑序启动，required 失败时隔离并反向停止已启动服务。 */
  async start(): Promise<HostSnapshot> {
    if (this.starting) {
      await this.starting;
      return this.snapshot();
    }
    if (this.hostState === 'ready' || this.hostState === 'degraded' || this.hostState === 'not_ready') {
      return this.snapshot();
    }
    if (this.stopping) {
      await this.stopping;
    }
    if (this.hostState !== 'stopped') {
      return this.snapshot();
    }

    const task = this.runStart();
    this.starting = task;
    try {
      await task;
    } finally {
      this.starting = null;
    }
    return this.snapshot();
  }

  /** 停止：按启动的严格反向顺序停止已启动服务。 */
  async stop(reason = 'host_shutdown'): Promise<HostSnapshot> {
    if (this.starting) {
      await this.starting;
    }
    if (this.hostState === 'stopped') {
      return this.snapshot();
    }
    if (this.stopping) {
      await this.stopping;
      return this.snapshot();
    }

    const task = this.runStop(reason);
    this.stopping = task;
    try {
      await task;
    } finally {
      this.stopping = null;
    }
    return this.snapshot();
  }

  private async runStart(): Promise<void> {
    this.resetRecords();
    this.startedAt = this.isoNow();
    this.setHostState('starting');
    this.logger.log('info', 'desktop_host 启动开始', { host_service_count: this.services.length });

    let order: string[];
    try {
      order = planStartupOrder(this.services);
    } catch (error) {
      if (!(error instanceof HostConfigError)) {
        throw error;
      }
      this.failBeforeStarting(error);
      return;
    }

    // ADR-0008 §6：required 服务首个失败即 fail fast——不再尝试启动任何后续服务。
    let failedRequiredId: string | null = null;
    for (const id of order) {
      const outcome = await this.startService(id);
      if (outcome === 'failed' && this.records.get(id)?.required === true) {
        failedRequiredId = id;
        break;
      }
    }

    if (failedRequiredId !== null) {
      this.markRemainingAfterRequiredFailure(failedRequiredId);
      this.logger.log('error', '必需 host_service 未就绪，已中止后续启动并按启动的严格反向顺序停止已启动服务', {
        service_ids: [failedRequiredId],
      });
      this.setHostState('stopping');
      await this.stopStartedServices('required_service_failed');
    }
    this.setHostState(this.deriveHostState());
  }

  private async runStop(reason: string): Promise<void> {
    this.setHostState('stopping');
    this.logger.log('info', 'desktop_host 停止开始', { reason });
    await this.stopStartedServices(reason);
    this.setHostState('stopped');
    this.logger.log('info', 'desktop_host 已停止', { reason });
  }

  private async startService(id: string): Promise<'ready' | 'failed' | 'skipped'> {
    const service = this.byId.get(id);
    const record = this.records.get(id);
    if (!service || !record) {
      return 'skipped';
    }

    const notReadyDependencies = service.dependsOn
      .map(dependency => ({ id: dependency, state: this.records.get(dependency)?.state }))
      .filter(entry => entry.state !== 'ready');
    if (notReadyDependencies.length > 0) {
      const detail = notReadyDependencies
        .map(entry => `${entry.id}=${entry.state ?? 'unknown'}`)
        .join('，');
      this.updateService(id, {
        state: 'skipped',
        reasonCode: 'dependency_not_ready',
        reason: `依赖未就绪，隔离启动：${detail}`,
      });
      return 'skipped';
    }

    this.updateService(id, { state: 'starting', reason: null, reasonCode: null });
    try {
      await service.start(this.contextFor(id));
      this.startOrder.push(id);
      this.updateService(id, {
        state: 'ready',
        reason: null,
        reasonCode: null,
        startedAt: this.isoNow(),
      });
      return 'ready';
    } catch (error) {
      const message = redact(describeError(error));
      this.logger.log('error', 'host_service 启动失败', { id, error: message });
      this.updateService(id, {
        state: 'failed',
        reasonCode: 'start_failed',
        reason: `启动失败：${message}`,
      });
      return 'failed';
    }
  }

  /**
   * required 服务失败后的收尾标记：
   * - 失败服务的传递依赖者标记 skipped（隔离启动）；
   * - 其余尚未启动的服务保持 stopped（fail fast：不再尝试启动）。
   */
  private markRemainingAfterRequiredFailure(failedId: string): void {
    const dependents = this.transitiveDependents(failedId);
    for (const service of this.services) {
      const record = this.records.get(service.id);
      if (!record || record.state !== 'stopped' || record.startedAt !== null) {
        continue;
      }
      if (dependents.has(service.id)) {
        this.updateService(service.id, {
          state: 'skipped',
          reasonCode: 'dependency_not_ready',
          reason: `依赖未就绪，隔离启动：${failedId}=failed`,
        });
        continue;
      }
      this.updateService(service.id, {
        state: 'stopped',
        reasonCode: 'startup_aborted',
        reason: `必需 host_service ${failedId} 启动失败，宿主已中止启动，本服务未启动`,
      });
    }
  }

  /** 某个 host_service 的全部传递依赖者（直接 + 间接）。 */
  private transitiveDependents(rootId: string): Set<string> {
    const dependents = new Set<string>();
    const queue = [rootId];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) {
        break;
      }
      for (const service of this.services) {
        if (!dependents.has(service.id) && service.dependsOn.includes(current)) {
          dependents.add(service.id);
          queue.push(service.id);
        }
      }
    }
    return dependents;
  }

  private async stopStartedServices(reason: string): Promise<void> {
    const ids = [...this.startOrder].reverse();
    this.startOrder = [];
    const reasonCode: ServiceReasonCode =
      reason === 'required_service_failed' ? 'stopped_after_required_failure' : 'stopped';
    const reasonText = STOP_REASON_TEXT[reason] ?? `宿主停止（${reason}）`;

    for (const id of ids) {
      const service = this.byId.get(id);
      const record = this.records.get(id);
      if (!service || !record || record.state === 'stopped') {
        continue;
      }
      try {
        await service.stop(this.contextFor(id));
        this.updateService(id, {
          state: 'stopped',
          reasonCode,
          reason: reasonText,
          stoppedAt: this.isoNow(),
        });
      } catch (error) {
        const message = redact(describeError(error));
        this.logger.log('error', 'host_service 停止失败', { id, error: message });
        this.updateService(id, {
          state: 'stopped',
          reasonCode: 'stop_failed',
          reason: `停止失败：${message}`,
          stoppedAt: this.isoNow(),
        });
      }
    }
  }

  /** 依赖图配置错误：任何 host_service 都不得被启动。 */
  private failBeforeStarting(error: HostConfigError): void {
    const message = redact(error.message);
    this.startupError = {
      code: error.code,
      message,
      service_ids: [...error.serviceIds],
    };
    for (const record of this.records.values()) {
      record.state = 'stopped';
      record.reasonCode = 'config_error';
      record.reason = `宿主配置错误，未启动任何 host_service：${message}`;
      record.startedAt = null;
      record.stoppedAt = null;
    }
    this.logger.log('error', 'desktop_host 配置错误，未启动任何 host_service', {
      code: error.code,
      message,
    });
    this.setHostState('not_ready');
  }

  private deriveHostState(): HostState {
    const records = [...this.records.values()];
    if (records.some(record => record.required && record.state !== 'ready')) {
      return 'not_ready';
    }
    if (records.some(record => record.state !== 'ready')) {
      return 'degraded';
    }
    return 'ready';
  }

  private contextFor(serviceId: string): HostServiceContext {
    return {
      hostVersion: this.hostVersion,
      startedAt: this.startedAt,
      platform: this.platform,
      arch: this.arch,
      stateOf: (id: string) => this.records.get(id)?.state,
      log: (level, message, fields) => this.logger.log(level, `[${serviceId}] ${message}`, fields),
    };
  }

  private resetRecords(): void {
    this.records.clear();
    this.startOrder = [];
    this.startupError = null;
    for (const service of this.services) {
      this.records.set(service.id, {
        id: service.id,
        title: service.title,
        required: service.required,
        dependsOn: [...service.dependsOn],
        state: 'stopped',
        reason: '未启动',
        reasonCode: 'not_started',
        startedAt: null,
        stoppedAt: null,
      });
    }
  }

  private updateService(
    id: string,
    patch: {
      state?: ServiceState;
      reason?: string | null;
      reasonCode?: ServiceReasonCode | null;
      startedAt?: string | null;
      stoppedAt?: string | null;
    },
  ): void {
    const record = this.records.get(id);
    if (!record) {
      return;
    }
    if (patch.state !== undefined) {
      record.state = patch.state;
    }
    if (patch.reason !== undefined) {
      record.reason = patch.reason;
    }
    if (patch.reasonCode !== undefined) {
      record.reasonCode = patch.reasonCode;
    }
    if (patch.startedAt !== undefined) {
      record.startedAt = patch.startedAt;
    }
    if (patch.stoppedAt !== undefined) {
      record.stoppedAt = patch.stoppedAt;
    }
    this.logger.log('info', 'host_service 状态变化', {
      id,
      service_state: record.state,
      reason_code: record.reasonCode,
      reason: record.reason,
    });
    this.emit();
  }

  private setHostState(state: HostState): void {
    this.hostState = state;
    this.logger.log('info', 'host_state 变化', { host_state: state });
    this.emit();
  }

  private emit(): void {
    this.sequence += 1;
    this.updatedAt = this.isoNow();
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.logger.log('warn', 'host 快照订阅者抛错', { error: redact(describeError(error)) });
      }
    }
  }

  private isoNow(): string {
    return this.now().toISOString();
  }
}

function toServiceSnapshot(record: ServiceRecord): ServiceSnapshot {
  return {
    id: record.id,
    title: record.title,
    required: record.required,
    depends_on: [...record.dependsOn],
    service_state: record.state,
    reason: record.reason,
    reason_code: record.reasonCode,
    started_at: record.startedAt,
    stopped_at: record.stoppedAt,
  };
}
