/**
 * 桌面宿主（desktop_host）与宿主服务（host_service）的类型定义。
 *
 * 术语与枚举字面量严格取自 GLOSSARY.md §5 与 ADR-0008：
 * - service_state：starting | ready | failed | skipped | stopped
 * - host_state：starting | ready | degraded | not_ready | stopping | stopped
 * 渲染进程与任何 JSON 载荷一律使用 snake_case 字段名（service_state / host_state）。
 */

export type ServiceState = 'starting' | 'ready' | 'failed' | 'skipped' | 'stopped';

export type HostState = 'starting' | 'ready' | 'degraded' | 'not_ready' | 'stopping' | 'stopped';

export const SERVICE_STATES: readonly ServiceState[] = [
  'starting',
  'ready',
  'failed',
  'skipped',
  'stopped',
];

export const HOST_STATES: readonly HostState[] = [
  'starting',
  'ready',
  'degraded',
  'not_ready',
  'stopping',
  'stopped',
];

/** 逐服务原因码：解释 service_state 为什么不是 ready，供 UI 逐模块显示。 */
export type ServiceReasonCode =
  | 'start_failed'
  | 'dependency_not_ready'
  | 'config_error'
  | 'startup_aborted'
  | 'stopped_after_required_failure'
  | 'stopped'
  | 'stop_failed'
  | 'not_started';

export type HostLogLevel = 'info' | 'warn' | 'error';

export interface HostLogger {
  log(level: HostLogLevel, message: string, fields?: Readonly<Record<string, unknown>>): void;
}

/** host_service 启动/停止时可见的只读上下文；不含任何凭证、文件句柄或外部连接。 */
export interface HostServiceContext {
  readonly hostVersion: string;
  readonly startedAt: string;
  readonly platform: string;
  readonly arch: string;
  /** 读取任意 host_service 当前的 service_state（只读）。 */
  stateOf(serviceId: string): ServiceState | undefined;
  /** 已脱敏的宿主日志入口。 */
  log(level: HostLogLevel, message: string, fields?: Readonly<Record<string, unknown>>): void;
}

/** 宿主服务（host_service）：由 desktop_host 管理的可启动服务单元。 */
export interface HostService {
  readonly id: string;
  readonly title: string;
  /** ADR-0008 §6：每个 host_service 必须声明 required 或 optional。 */
  readonly required: boolean;
  readonly dependsOn: readonly string[];
  start(context: HostServiceContext): Promise<void> | void;
  stop(context: HostServiceContext): Promise<void> | void;
}

export interface ServiceSnapshot {
  readonly id: string;
  readonly title: string;
  readonly required: boolean;
  /** 契约文档 §6：快照载荷一律 snake_case。 */
  readonly depends_on: readonly string[];
  readonly service_state: ServiceState;
  readonly reason: string | null;
  readonly reason_code: ServiceReasonCode | null;
  readonly started_at: string | null;
  readonly stopped_at: string | null;
}

export type HostStartupErrorCode =
  | 'duplicate_service'
  | 'missing_dependency'
  | 'dependency_cycle';

export interface HostStartupError {
  readonly code: HostStartupErrorCode;
  /** 已脱敏，可直接展示给渲染进程。 */
  readonly message: string;
  readonly service_ids: readonly string[];
}

export interface HostSnapshot {
  readonly host_state: HostState;
  readonly startup_error: HostStartupError | null;
  readonly services: readonly ServiceSnapshot[];
  readonly sequence: number;
  readonly updated_at: string;
}

export type HostSnapshotListener = (snapshot: HostSnapshot) => void;
