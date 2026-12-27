/**
 * UI → 宿主 的受限 IPC 注册（契约文档 §3–§7）。
 *
 * - 通道名、方向、参数 schema、返回类型的唯一事实源是 `src/main/ipc-manifest.ts`；
 * - 每个入站调用先做 sender 校验（主窗口顶层 frame + 本应用 renderer URL），再做参数校验；
 * - 错误统一脱敏后返回，对外只有 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal` 三个稳定码；
 * - 快照只含契约字段白名单，不含路径、命令行、环境变量、凭证、DSN。
 *
 * 口径（契约 §8）：只保证「Electron 正常隔离下不存在越权通路」，
 * **不**宣称抵御已攻破渲染进程的任意代码执行。
 */

import { describeError, redact, registerSecretValuesFromEnv } from '../host/redact';
import type { HostSnapshot } from '../host/types';
import { TradeError } from '../trade/errors';
import type {
  TradeIntentCancelRequest,
  TradeIntentRequest,
  TradePositionCloseRequest,
} from '../trade/trade-ipc-contract';
import type { TrustedClockEvidence } from '../trade/trusted-clock';
import {
  IpcBoundaryError,
  TradeIpcBoundaryError,
  isAllowedSender,
  toIpcSnapshot,
  toTradeIpcSnapshot,
  validateArgs,
} from './ipc-boundary';
import type { SenderPolicy } from './ipc-boundary';
import { IPC_CHANNELS, IPC_ERROR_CODES } from './ipc-manifest';
import { isTradeIpcErrorCode } from './ipc-manifest';
import type { IpcArgSchema } from './ipc-manifest';
import type { LiveHealthViewPort } from './live-health-service';
import type { SignalEvidenceSessionPort } from './signal-evidence-session';
import type { TimeGateSetEnabledOutcome, TradeSessionPort } from './trade-session';
import type { TradeTimeGateSetRequest, TradeTimeGateSetResult } from './time-gate-ipc-contract';

export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
}

export type HostIpcLogLevel = 'info' | 'warn' | 'error';

export interface HostIpcOptions {
  readonly ipcMain: IpcMainLike;
  /** sender 校验策略：主窗口顶层 frame + 允许的 renderer URL 形态。 */
  readonly senderPolicy: SenderPolicy;
  readonly getSnapshot: () => HostSnapshot;
  readonly requestExplicitQuit: () => void;
  readonly hideWindow: () => void;
  readonly getLaunchAtLogin: () => boolean;
  readonly setLaunchAtLogin: (enabled: boolean) => boolean;
  /**
   * 交易会话（契约 §12 的四个交易通道）。
   * 会话未就绪时可以不给：此时交易通道一律回 `ipc_internal`，不泄露任何细节。
   */
  readonly tradeSession?: TradeSessionPort;
  /**
   * 信号证据只读会话（契约 v1 §4 的 `signal:evidence` 通道）。
   * 未注入时该通道一律回 `ipc_internal`，不泄露任何细节。
   */
  readonly signalEvidenceSession?: SignalEvidenceSessionPort;
  /**
   * 只读健康视图端口（契约 R2 §18.1 / R4 的 `live:health` 通道）。
   * 未注入或 `mode` 非 `live` 时该通道一律回 `ipc_internal`，**不伪造** healthy。
   */
  readonly liveHealth?: LiveHealthViewPort;
  /** 主进程内部日志出口；内容必须先过 redact.ts。 */
  readonly log?: (
    level: HostIpcLogLevel,
    message: string,
    fields?: Readonly<Record<string, unknown>>,
  ) => void;
}

export function registerHostIpc(options: HostIpcOptions): void {
  const { ipcMain } = options;

  // 环境变量里键名像凭证的值登记进脱敏链路：即使被原样拼进日志/快照/错误，也会被整体替换。
  registerSecretValuesFromEnv(process.env);

  ipcMain.handle(
    IPC_CHANNELS.snapshot,
    (event, ...args) =>
      guard(options, IPC_CHANNELS.snapshot, 'none', event, args, () =>
        toIpcSnapshot(options.getSnapshot()),
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.launchAtLoginGet,
    (event, ...args) =>
      guard(options, IPC_CHANNELS.launchAtLoginGet, 'none', event, args, () =>
        options.getLaunchAtLogin(),
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.launchAtLoginSet,
    (event, ...args) =>
      guard(options, IPC_CHANNELS.launchAtLoginSet, 'exact_boolean', event, args, validated =>
        options.setLaunchAtLogin(validated === true),
      ),
  );

  ipcMain.on(IPC_CHANNELS.explicitQuit, (event, ...args) => {
    guardSend(options, IPC_CHANNELS.explicitQuit, 'none', event, args, () =>
      options.requestExplicitQuit(),
    );
  });

  ipcMain.on(IPC_CHANNELS.hideWindow, (event, ...args) => {
    guardSend(options, IPC_CHANNELS.hideWindow, 'none', event, args, () => options.hideWindow());
  });

  ipcMain.handle(
    IPC_CHANNELS.tradeSnapshot,
    (event, ...args) =>
      guard(options, IPC_CHANNELS.tradeSnapshot, 'none', event, args, () =>
        toTradeIpcSnapshot(requireTradeSession(options).snapshot()),
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.tradeIntentSubmit,
    (event, ...args) =>
      guard(
        options,
        IPC_CHANNELS.tradeIntentSubmit,
        'trade_intent_request',
        event,
        args,
        validated =>
          requireTradeSession(options).submitIntent(validated as TradeIntentRequest),
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.tradeIntentCancel,
    (event, ...args) =>
      guard(
        options,
        IPC_CHANNELS.tradeIntentCancel,
        'trade_intent_cancel',
        event,
        args,
        validated =>
          requireTradeSession(options).cancelIntent(validated as TradeIntentCancelRequest),
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.tradePositionClose,
    (event, ...args) =>
      guard(
        options,
        IPC_CHANNELS.tradePositionClose,
        'trade_position_close',
        event,
        args,
        validated =>
          requireTradeSession(options).closePosition(validated as TradePositionCloseRequest),
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.signalEvidence,
    (event, ...args) =>
      guard(options, IPC_CHANNELS.signalEvidence, 'none', event, args, () =>
        requireSignalEvidenceSession(options).evidence(),
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.tradeTimeGateSet,
    (event, ...args) =>
      guard(
        options,
        IPC_CHANNELS.tradeTimeGateSet,
        'trade_time_gate_set',
        event,
        args,
        validated => {
          const request = validated as TradeTimeGateSetRequest;
          const session = requireTradeSession(options);
          const outcome = session.setTimeGateEnabled(
            session.scope,
            request.enabled,
            {
              actor: request.actor,
              request_id: request.request_id,
              occurred_at: request.occurred_at,
              evidence: toTimeGateEvidence(request.evidence, request.occurred_at),
            },
          );
          return toTradeTimeGateSetResult(request, outcome);
        },
      ),
  );

  ipcMain.handle(
    IPC_CHANNELS.liveHealth,
    (event, ...args) =>
      guardAsync(options, IPC_CHANNELS.liveHealth, 'none', event, args, () =>
        requireLiveHealthView(options).view(nextLiveHealthRequestId()),
      ),
  );
}

/**
 * 协议证据（4 字段）→ 领域证据形状。
 *
 * 领域类型另有 `synced_at`（协议未开放，渲染进程无从证明同步时刻），
 * 这里按观测时刻归一；`setEnabled` 只读 `source` / `observed_at` /
 * `sync_healthy` / `offset_ms` 四个字段，缺项按 `null` 落审计。
 */
function toTimeGateEvidence(
  evidence: TradeTimeGateSetRequest['evidence'],
  occurredAt: string,
): TrustedClockEvidence | null {
  if (evidence === null) {
    return null;
  }
  return {
    source: evidence.source,
    observed_at: evidence.observed_at,
    synced_at: evidence.observed_at ?? occurredAt,
    sync_healthy: evidence.sync_healthy,
    offset_ms: evidence.offset_ms,
  } as unknown as TrustedClockEvidence;
}

/** 组装 `TradeTimeGateSetResult`：字段与 `config.change` 审计事件一一对应。 */
function toTradeTimeGateSetResult(
  request: TradeTimeGateSetRequest,
  outcome: TimeGateSetEnabledOutcome,
): TradeTimeGateSetResult {
  const evidence = request.evidence;
  return {
    action: 'config.change',
    entity_type: 'time_gate',
    entity_id: 'time_gate',
    request_id: request.request_id,
    occurred_at: request.occurred_at,
    actor: request.actor,
    before_state: { enabled: outcome.before_enabled },
    after_state: { enabled: outcome.after_enabled },
    payload: {
      source: evidence?.source ?? null,
      observed_at: evidence?.observed_at ?? null,
      sync_healthy: evidence?.sync_healthy ?? null,
      offset_ms: evidence?.offset_ms ?? null,
    },
  };
}

/**
 * invoke 型通道：校验通过才执行；失败时抛出边界错误（稳定码 + 固定短句）。
 */
function guard<T>(
  options: HostIpcOptions,
  channel: string,
  schema: IpcArgSchema,
  event: unknown,
  args: readonly unknown[],
  run: (validated: unknown) => T,
): T {
  try {
    const validated = assertAllowed(options.senderPolicy, schema, event, args);
    return run(validated.value);
  } catch (error) {
    const boundary = toBoundaryError(error, options, channel);
    logRejection(boundary, options, channel);
    throw boundary;
  }
}

/**
 * send 型通道：没有返回值，被拒时只记内部日志（只记稳定码，不回显来源信息）。
 */
function guardSend(
  options: HostIpcOptions,
  channel: string,
  schema: IpcArgSchema,
  event: unknown,
  args: readonly unknown[],
  run: () => void,
): void {
  try {
    assertAllowed(options.senderPolicy, schema, event, args);
    run();
  } catch (error) {
    const boundary = toBoundaryError(error, options, channel);
    logRejection(boundary, options, channel);
  }
}

/**
 * 先校验 sender，再校验参数；任一失败都抛边界错误。
 * 返回参数校验结果，供 handler 使用已校验过的值。
 */
function assertAllowed(
  policy: SenderPolicy,
  schema: IpcArgSchema,
  event: unknown,
  args: readonly unknown[],
): { readonly ok: true; readonly value: unknown } {
  if (!isAllowedSender(event, policy)) {
    throw new IpcBoundaryError(IPC_ERROR_CODES.forbidden);
  }
  const validated = validateArgs(schema, args);
  if (!validated.ok) {
    throw new IpcBoundaryError(IPC_ERROR_CODES.badArgs);
  }
  return { ok: true, value: validated.value };
}

function toBoundaryError(
  error: unknown,
  options: HostIpcOptions,
  channel: string,
): IpcBoundaryError {
  if (error instanceof IpcBoundaryError) {
    return error;
  }
  // 交易领域错误保留领域码（契约 §10.4），消息固定、不含被拒值。
  if (error instanceof TradeError) {
    options.log?.('warn', 'IPC 交易调用被领域规则拒绝', { channel, trade_code: error.code });
    if (isTradeIpcErrorCode(error.code)) {
      return new TradeIpcBoundaryError(error.code) as unknown as IpcBoundaryError;
    }
    return new TradeIpcBoundaryError('trade_invalid_argument') as unknown as IpcBoundaryError;
  }
  // 宿主内部异常：细节只进主进程日志（已脱敏），对外只给稳定码。
  options.log?.('error', 'IPC 处理失败', {
    code: IPC_ERROR_CODES.internal,
    channel,
    detail: redact(describeError(error)),
  });
  return new IpcBoundaryError(IPC_ERROR_CODES.internal);
}

/** 取交易会话；没有就绪时按内部错误处理。 */
function requireTradeSession(options: HostIpcOptions): TradeSessionPort {
  if (!options.tradeSession) {
    throw new IpcBoundaryError(IPC_ERROR_CODES.internal);
  }
  return options.tradeSession;
}

/** 取信号证据会话；没有就绪时按内部错误处理。 */
function requireSignalEvidenceSession(options: HostIpcOptions): SignalEvidenceSessionPort {
  if (!options.signalEvidenceSession) {
    throw new IpcBoundaryError(IPC_ERROR_CODES.internal);
  }
  return options.signalEvidenceSession;
}

function logRejection(
  error: IpcBoundaryError,
  options: HostIpcOptions,
  channel: string,
): void {
  options.log?.('warn', 'IPC 调用被拒绝', {
    code: error.code,
    channel,
  });
}

/**
 * invoke 型通道的异步版本：校验通过才执行；执行抛错（含 Promise 拒绝）
 * 同样归一成稳定码 + 固定短句，主进程堆栈与内部细节不跨 IPC 边界。
 */
async function guardAsync<T>(
  options: HostIpcOptions,
  channel: string,
  schema: IpcArgSchema,
  event: unknown,
  args: readonly unknown[],
  run: (validated: unknown) => Promise<T>,
): Promise<T> {
  try {
    const validated = assertAllowed(options.senderPolicy, schema, event, args);
    return await run(validated.value);
  } catch (error) {
    const boundary = toBoundaryError(error, options, channel);
    logRejection(boundary, options, channel);
    throw boundary;
  }
}

/** 取只读健康视图端口；未装配或 `mode` 非 `live` ⇒ 内部错误（不伪造 healthy）。 */
function requireLiveHealthView(options: HostIpcOptions): LiveHealthViewPort {
  const port = options.liveHealth;
  if (port === undefined || port.scope.mode !== 'live') {
    throw new IpcBoundaryError(IPC_ERROR_CODES.internal);
  }
  return port;
}

/** 主进程生成健康评估的请求标识（本通道无参数，渲染进程不提供追踪标识）。 */
let liveHealthRequestSeq = 0;

function nextLiveHealthRequestId(): string {
  liveHealthRequestSeq += 1;
  return `live-health-${Date.now().toString(36)}-${liveHealthRequestSeq}`;
}
