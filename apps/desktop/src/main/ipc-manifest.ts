/**
 * IPC 清单（ipc_manifest）：通道名、方向、参数 schema 与返回类型的**唯一事实源**。
 *
 * 契约文档：docs/architecture/desktop-ipc-contract.md §3（通道表）、§5（参数校验）、§7（错误码）。
 * 决策记录：docs/adr/0009-desktop-ipc-boundary.md §1/§2/§5。
 *
 * 纪律（ADR-0009 §1）：
 * - `host-ipc.ts`（主进程注册）与 preload（渲染进程桥）都必须从这里取通道名，不得各写字面量；
 * - 新增通道 = 改本文件 + 改契约文档 + 加测试，三者缺一不可；
 * - 本文件之外的通道一律不存在。
 *
 * 本模块必须保持**零运行时依赖**：不 import electron，不 import node 内置模块。
 * preload 会在 `sandbox: true` 下把它打进单文件 IIFE，任何 node 依赖都会让 preload 装载失败。
 */

import type { HostSnapshot } from '../host/types';
import type { SignalEvidenceRecord } from '../trade/signal-evidence-contract';
import type {
  TradeIntentResult,
  TradeSnapshot,
  TradeStateResult,
} from '../trade/trade-ipc-contract';
import type { TradeTimeGateSetResult } from './time-gate-ipc-contract';
import { type LiveHealthView } from './live-health-view';

/* -------------------------------------------------------------------------- */
/* 通道表                                                                      */
/* -------------------------------------------------------------------------- */

export const IPC_CHANNELS = {
  snapshot: 'host:snapshot',
  state: 'host:state',
  explicitQuit: 'host:explicit-quit',
  hideWindow: 'window:hide',
  launchAtLoginGet: 'launch-at-login:get',
  launchAtLoginSet: 'launch-at-login:set',
  tradeSnapshot: 'trade:snapshot',
  tradeIntentSubmit: 'trade:intent-submit',
  tradeIntentCancel: 'trade:intent-cancel',
  tradePositionClose: 'trade:position-close',
  signalEvidence: 'signal:evidence',
  tradeTimeGateSet: 'trade:time-gate-set',
  liveHealth: 'live:health',
} as const;

export type IpcChannelName = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

/** 通道方向：渲染进程 → 主进程，或主进程 → 渲染进程。 */
export type IpcDirection = 'renderer-to-main' | 'main-to-renderer';

/** 传输形态：invoke（请求/响应）、send（单向）、subscribe（主进程 → 渲染进程推送）。 */
export type IpcTransport = 'invoke' | 'send' | 'subscribe';

/** 参数 schema：`none` 不接受任何参数；`exact_boolean` 恰好一个 boolean；其余为交易载荷。 */
export type IpcArgSchema =
  | 'none'
  | 'exact_boolean'
  | 'trade_intent_request'
  | 'trade_intent_cancel'
  | 'trade_position_close'
  | 'trade_time_gate_set';

/** 返回类型：与契约文档 §3 的返回列一一对应。 */
export type IpcReturnType =
  | 'HostSnapshot'
  | 'boolean'
  | 'void'
  | 'TradeSnapshot'
  | 'TradeIntentResult'
  | 'TradeStateResult'
  | 'SignalEvidenceRecord'
  | 'LiveHealthView'
  | 'TradeTimeGateSetResult';

/** 返回类型 → 实际 TS 类型的映射，保证清单与实现类型不会脱节。 */
export interface IpcReturnTypeMap {
  readonly HostSnapshot: HostSnapshot;
  readonly boolean: boolean;
  readonly void: void;
  readonly TradeSnapshot: TradeSnapshot;
  readonly TradeIntentResult: TradeIntentResult;
  readonly TradeStateResult: TradeStateResult;
  readonly SignalEvidenceRecord: SignalEvidenceRecord;
  readonly LiveHealthView: LiveHealthView;
  readonly TradeTimeGateSetResult: TradeTimeGateSetResult;
}

export interface IpcChannelSpec {
  /** 通道名（字面量，全仓唯一）。 */
  readonly channel: IpcChannelName;
  readonly direction: IpcDirection;
  readonly transport: IpcTransport;
  readonly args: IpcArgSchema;
  readonly returns: IpcReturnType;
  /** preload 上暴露的具名方法；渲染进程只能通过它访问该通道。 */
  readonly preloadMethod: string;
}

/**
 * 通道表（契约文档 §3 的机器可读副本）。
 * 顺序与契约文档一致；`host:state` 是主进程 → 渲染进程的单向推送，**不**注册到 ipcMain。
 */
export const IPC_MANIFEST: readonly IpcChannelSpec[] = [
  {
    channel: IPC_CHANNELS.snapshot,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'none',
    returns: 'HostSnapshot',
    preloadMethod: 'getSnapshot',
  },
  {
    channel: IPC_CHANNELS.state,
    direction: 'main-to-renderer',
    transport: 'subscribe',
    args: 'none',
    returns: 'HostSnapshot',
    preloadMethod: 'onSnapshot',
  },
  {
    channel: IPC_CHANNELS.explicitQuit,
    direction: 'renderer-to-main',
    transport: 'send',
    args: 'none',
    returns: 'void',
    preloadMethod: 'requestExplicitQuit',
  },
  {
    channel: IPC_CHANNELS.hideWindow,
    direction: 'renderer-to-main',
    transport: 'send',
    args: 'none',
    returns: 'void',
    preloadMethod: 'hideWindow',
  },
  {
    channel: IPC_CHANNELS.launchAtLoginGet,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'none',
    returns: 'boolean',
    preloadMethod: 'getLaunchAtLogin',
  },
  {
    channel: IPC_CHANNELS.launchAtLoginSet,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'exact_boolean',
    returns: 'boolean',
    preloadMethod: 'setLaunchAtLogin',
  },
  {
    channel: IPC_CHANNELS.tradeSnapshot,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'none',
    returns: 'TradeSnapshot',
    preloadMethod: 'getTradeSnapshot',
  },
  {
    channel: IPC_CHANNELS.tradeIntentSubmit,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'trade_intent_request',
    returns: 'TradeIntentResult',
    preloadMethod: 'submitTradeIntent',
  },
  {
    channel: IPC_CHANNELS.tradeIntentCancel,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'trade_intent_cancel',
    returns: 'TradeStateResult',
    preloadMethod: 'cancelTradeIntent',
  },
  {
    channel: IPC_CHANNELS.tradePositionClose,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'trade_position_close',
    returns: 'TradeStateResult',
    preloadMethod: 'closeTradePosition',
  },
  {
    channel: IPC_CHANNELS.signalEvidence,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'none',
    returns: 'SignalEvidenceRecord',
    preloadMethod: 'getSignalEvidence',
  },
  {
    channel: IPC_CHANNELS.tradeTimeGateSet,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'trade_time_gate_set',
    returns: 'TradeTimeGateSetResult',
    preloadMethod: 'setTradeTimeGate',
  },
  {
    channel: IPC_CHANNELS.liveHealth,
    direction: 'renderer-to-main',
    transport: 'invoke',
    args: 'none',
    returns: 'LiveHealthView',
    preloadMethod: 'getLiveHealth',
  },
];

export const IPC_MANIFEST_BY_CHANNEL: ReadonlyMap<IpcChannelName, IpcChannelSpec> = new Map(
  IPC_MANIFEST.map(spec => [spec.channel, spec]),
);

/** 渲染进程可主动调用的通道（renderer → main）。 */
export const RENDERER_CALLABLE_SPECS: readonly IpcChannelSpec[] = IPC_MANIFEST.filter(
  spec => spec.direction === 'renderer-to-main',
);

/** 渲染进程可主动调用的通道名。 */
export const RENDERER_CALLABLE_CHANNELS: readonly IpcChannelName[] = RENDERER_CALLABLE_SPECS.map(
  spec => spec.channel,
);

/** 渲染进程可主动调用的通道对应的 preload 方法名。 */
export const RENDERER_CALLABLE_METHODS: readonly string[] = RENDERER_CALLABLE_SPECS.map(
  spec => spec.preloadMethod,
);

/** 主进程 → 渲染进程的推送通道（只以回调形式暴露，不注册到 ipcMain）。 */
export const MAIN_TO_RENDERER_SPECS: readonly IpcChannelSpec[] = IPC_MANIFEST.filter(
  spec => spec.direction === 'main-to-renderer',
);

export const MAIN_TO_RENDERER_CHANNELS: readonly IpcChannelName[] = MAIN_TO_RENDERER_SPECS.map(
  spec => spec.channel,
);

/** 清单里出现的全部 preload 方法名；preload 暴露的方法集合必须与它**双向相等**。 */
export const ALL_PRELOAD_METHODS: readonly string[] = IPC_MANIFEST.map(spec => spec.preloadMethod);

export function findChannelSpec(channel: string): IpcChannelSpec | undefined {
  return IPC_MANIFEST_BY_CHANNEL.get(channel as IpcChannelName);
}

/* -------------------------------------------------------------------------- */
/* 错误码（契约文档 §7）                                                       */
/* -------------------------------------------------------------------------- */

export const IPC_ERROR_CODES = {
  /** sender / 来源被拒。 */
  forbidden: 'ipc_forbidden',
  /** 参数不合法。 */
  badArgs: 'ipc_bad_args',
  /** 宿主内部错误。 */
  internal: 'ipc_internal',
} as const;

export type IpcErrorCode = (typeof IPC_ERROR_CODES)[keyof typeof IPC_ERROR_CODES];

export const ALL_IPC_ERROR_CODES: readonly IpcErrorCode[] = Object.values(IPC_ERROR_CODES);

/**
 * 固定短句：错误 message 一律取自这里，**不得**拼接来源信息、URL、路径或被拒参数。
 * 前缀即稳定错误码，渲染进程据此分流（Electron 会给跨进程错误加前缀，只能按包含匹配）。
 */
export const IPC_ERROR_MESSAGES: Readonly<Record<IpcErrorCode, string>> = {
  ipc_forbidden: 'ipc_forbidden: 调用来源不被允许',
  ipc_bad_args: 'ipc_bad_args: 调用参数不合法',
  ipc_internal: 'ipc_internal: 宿主内部错误',
};

export function isIpcErrorCode(value: unknown): value is IpcErrorCode {
  return typeof value === 'string' && (ALL_IPC_ERROR_CODES as readonly string[]).includes(value);
}

/* -------------------------------------------------------------------------- */
/* 交易领域码（契约 §10.4：领域错误走领域码，不混写 ipc_*）                      */
/* -------------------------------------------------------------------------- */

/**
 * 允许穿过 IPC 边界的交易领域码。
 *
 * 只有**固定短句**会跨边界：消息里不含路径、凭证、账户内容或被拒参数值。
 */
export const TRADE_IPC_ERROR_CODES = [
  'trade_mode_not_executable',
  'trade_scope_violation',
  'trade_entity_not_found',
  'trade_below_min_qty',
  'trade_invalid_argument',
  'trade_instrument_incomplete',
  'trade_reduce_only_violation',
  'trade_state_conflict',
  'trade_position_conflict',
  'trade_duplicate_id',
  'product_unauthorized',
  'short_not_supported',
  'whitelist_denied',
] as const;

export type TradeIpcErrorCode = (typeof TRADE_IPC_ERROR_CODES)[number];

export const TRADE_ERROR_MESSAGES: Readonly<Record<TradeIpcErrorCode, string>> = {
  trade_mode_not_executable: 'trade_mode_not_executable: 当前模式没有本地模拟执行入口',
  trade_scope_violation: 'trade_scope_violation: 模式或账户与当前会话不一致',
  trade_entity_not_found: 'trade_entity_not_found: 交易实体不存在',
  trade_below_min_qty: 'trade_below_min_qty: 数量低于最小交易量',
  trade_invalid_argument: 'trade_invalid_argument: 交易参数不合法',
  trade_instrument_incomplete: 'trade_instrument_incomplete: 标的参数不可核验',
  trade_reduce_only_violation: 'trade_reduce_only_violation: reduce-only 约束被触发',
  trade_state_conflict: 'trade_state_conflict: 当前状态不允许该操作',
  trade_position_conflict: 'trade_position_conflict: 持仓归属或互斥约束冲突',
  trade_duplicate_id: 'trade_duplicate_id: 请求标识已用于不同的结果',
  product_unauthorized: 'product_unauthorized: 目标产品未获准新增风险',
  short_not_supported: 'short_not_supported: 现货不支持做空',
  whitelist_denied: 'whitelist_denied: 固定授权不可移除',
};

export function isTradeIpcErrorCode(value: unknown): value is TradeIpcErrorCode {
  return (
    typeof value === 'string' &&
    (TRADE_IPC_ERROR_CODES as readonly string[]).includes(value)
  );
}

/**
 * 从跨 IPC 的错误对象里读出稳定错误码。
 *
 * Electron 把 `ipcMain.handle` 的拒绝值序列化后，错误 message 会带上
 * "Error invoking remote method 'xxx': " 之类前缀，自定义属性（`code`）不保证保留，
 * 因此按**包含**匹配固定错误码兜底。
 */
export function readIpcErrorCode(error: unknown): IpcErrorCode | null {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (isIpcErrorCode(code)) {
      return code;
    }
  }
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : '';
  for (const code of ALL_IPC_ERROR_CODES) {
    if (message.includes(code)) {
      return code;
    }
  }
  return null;
}

/** 从跨 IPC 的错误对象里读出交易领域码。 */
export function readTradeErrorCode(error: unknown): TradeIpcErrorCode | null {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (isTradeIpcErrorCode(code)) {
      return code;
    }
  }
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : '';
  for (const code of TRADE_IPC_ERROR_CODES) {
    if (message.includes(code)) {
      return code;
    }
  }
  return null;
}

/**
 * 把跨 IPC 的错误归一成「稳定码 + 固定短句」。
 * 渲染进程只看到这三个码之一，内部细节与堆栈都不跨 IPC 边界。
 */
export function toRendererIpcError(error: unknown): Error {
  const tradeCode = readTradeErrorCode(error);
  if (tradeCode !== null) {
    const tradeMessage = TRADE_ERROR_MESSAGES[tradeCode];
    const normalized = new Error(tradeMessage);
    normalized.name = 'IpcBoundaryError';
    (normalized as Error & { code?: TradeIpcErrorCode }).code = tradeCode;
    return normalized;
  }
  const code = readIpcErrorCode(error) ?? IPC_ERROR_CODES.internal;
  const normalized = new Error(IPC_ERROR_MESSAGES[code]);
  normalized.name = 'IpcBoundaryError';
  (normalized as Error & { code?: IpcErrorCode }).code = code;
  return normalized;
}
