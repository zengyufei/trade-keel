/**
 * 渲染进程 → 宿主的边界守卫：sender 校验、参数校验、快照字段白名单与错误脱敏。
 *
 * 契约文档：docs/architecture/desktop-ipc-contract.md §4（sender）、§5（参数）、§6（快照白名单）、§7（错误）。
 *
 * 口径（契约 §8）：本模块只保证「Electron 正常隔离下不存在越权通路」，
 * **不**宣称抵御已攻破渲染进程的任意代码执行。
 *
 * 本模块是**主进程专用**：会 import `node:url`，preload 不得引用。
 */

import { fileURLToPath } from 'node:url';

import { redact } from '../host/redact';
import type { HostSnapshot } from '../host/types';
import { parseTrustedInstant } from '../trade/trusted-clock';
import {
  parseTradeIntentCancelRequest,
  parseTradeIntentRequest,
  parseTradePositionCloseRequest,
} from '../trade/trade-ipc-contract';
import type { TradeSnapshot } from '../trade/trade-ipc-contract';
import { IPC_ERROR_CODES, IPC_ERROR_MESSAGES } from './ipc-manifest';
import { TRADE_ERROR_MESSAGES } from './ipc-manifest';
import type { IpcArgSchema, IpcErrorCode, TradeIpcErrorCode } from './ipc-manifest';
import type { TradeTimeGateSetEvidence, TradeTimeGateSetRequest } from './time-gate-ipc-contract';

/* -------------------------------------------------------------------------- */
/* Sender 校验                                                                 */
/* -------------------------------------------------------------------------- */

/** `WebFrameMain` 的最小形状：URL 与顶层 frame 自引用。 */
export interface IpcSenderFrameLike {
  readonly url: string;
  readonly top?: IpcSenderFrameLike | null;
}

/** `IpcMainInvokeEvent` / `IpcMainEvent` 的最小形状。 */
export interface IpcMainEventLike {
  readonly senderFrame?: IpcSenderFrameLike | null;
}

export interface SenderPolicy {
  /**
   * 主窗口顶层 frame（`webContents.mainFrame`）。
   * 只接受这个 frame 对象发起的调用：子 frame、其他 webContents、null 一律拒绝。
 */
  readonly mainFrame: IpcSenderFrameLike | null;
  /** 本应用 renderer 入口的绝对路径；`file://` 形态用它做解析后相等比较。 */
  readonly rendererEntryPath: string | null;
  /**
   * dev server 的实际 origin（`http://localhost:<实际端口>`）。
   * 端口取自实际加载地址，不写死；未接入 dev server 时为 null（此时只接受 file:// 形态）。
   */
  readonly devOrigin: string | null;
}

/** 构造一个测试用 / 装配用的 sender 策略。 */
export function createSenderPolicy(input: {
  readonly mainFrame: IpcSenderFrameLike | null;
  readonly rendererEntryPath: string | null;
  readonly devOrigin?: string | null;
}): SenderPolicy {
  return {
    mainFrame: input.mainFrame,
    rendererEntryPath: input.rendererEntryPath,
    devOrigin: input.devOrigin ?? null,
  };
}

/**
 * sender 是否被允许。
 *
 * 三道闸：
 * 1. frame 必须存在，且**就是**主窗口顶层 frame（对象相等）——子 frame、其他 webContents、null 全被拒；
 * 2. frame 必须是顶层（`top` 自引用）——子 frame 的二次兜底；
 * 3. frame URL 必须命中当前形态的允许规则：
 *    - 打包 / 本地加载：`file://` 解析后的绝对路径必须等于本应用 renderer 入口；
 *    - dev server：`http(s)://localhost[:<实际端口>]` 且 origin 必须等于实际加载地址的 origin。
 */
export function isAllowedSender(event: IpcMainEventLike | unknown, policy: SenderPolicy): boolean {
  if (typeof event !== 'object' || event === null) {
    return false;
  }
  const frame = (event as IpcMainEventLike).senderFrame;
  if (typeof frame !== 'object' || frame === null) {
    return false;
  }
  if (policy.mainFrame === null || frame !== policy.mainFrame) {
    return false;
  }
  if (frame.top !== undefined && frame.top !== null && frame.top !== frame) {
    return false;
  }
  return isAllowedFrameUrl(frame.url, policy);
}

function isAllowedFrameUrl(rawUrl: string, policy: SenderPolicy): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol === 'file:') {
    if (!policy.rendererEntryPath) {
      return false;
    }
    try {
      return fileURLToPath(parsed) === policy.rendererEntryPath;
    } catch {
      return false;
    }
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (!policy.devOrigin || parsed.origin !== policy.devOrigin) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  }

  return false;
}

/* -------------------------------------------------------------------------- */
/* 参数校验                                                                    */
/* -------------------------------------------------------------------------- */

export type ArgsValidation =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false };

/**
 * 参数 schema 校验。
 * - `none`：不接受任何参数，收到即失败；
 * - `exact_boolean`：恰好一个参数且 `typeof === 'boolean'`。
 * - `trade_intent_request` / `trade_intent_cancel` / `trade_position_close`：
 *   恰好一个参数，且载荷字段严格落在白名单内（未知字段一律拒绝）。
 * - `trade_time_gate_set`：恰好一个参数，字段严格等于 §10.6 白名单。
 *
 * 失败原因不回显被拒值（避免把凭证或路径带进 UI / 日志）。
 */
export function validateArgs(schema: IpcArgSchema, args: readonly unknown[]): ArgsValidation {
  switch (schema) {
    case 'none':
      return args.length === 0 ? { ok: true, value: undefined } : { ok: false };
    case 'exact_boolean':
      return args.length === 1 && typeof args[0] === 'boolean'
        ? { ok: true, value: args[0] as boolean }
        : { ok: false };
    case 'trade_intent_request': {
      if (args.length !== 1) {
        return { ok: false };
      }
      const parsed = parseTradeIntentRequest(args[0]);
      return parsed.ok ? { ok: true, value: parsed.value } : { ok: false };
    }
    case 'trade_intent_cancel': {
      if (args.length !== 1) {
        return { ok: false };
      }
      const parsed = parseTradeIntentCancelRequest(args[0]);
      return parsed.ok ? { ok: true, value: parsed.value } : { ok: false };
    }
    case 'trade_position_close': {
      if (args.length !== 1) {
        return { ok: false };
      }
      const parsed = parseTradePositionCloseRequest(args[0]);
      return parsed.ok ? { ok: true, value: parsed.value } : { ok: false };
    }
    case 'trade_time_gate_set': {
      if (args.length !== 1) {
        return { ok: false };
      }
      const parsed = parseTradeTimeGateSetRequest(args[0]);
      return parsed.ok ? { ok: true, value: parsed.value } : { ok: false };
    }
    default:
      return { ok: false };
  }
}

/* -------------------------------------------------------------------------- */
/* `trade:time-gate-set` 参数解析（契约 §5 / §10.6）                            */
/* -------------------------------------------------------------------------- */

/** 请求载荷白名单：精确集合，未知字段一律拒绝。 */
const TIME_GATE_SET_FIELDS = ['enabled', 'actor', 'request_id', 'occurred_at', 'evidence'] as const;

/** 证据载荷白名单：精确集合，未知字段一律拒绝。 */
const TIME_GATE_EVIDENCE_FIELDS = ['source', 'observed_at', 'sync_healthy', 'offset_ms'] as const;

/**
 * 逻辑标识：短的字母数字串（允许 `.` `_` `:` `-`）。
 *
 * 与 `trade-ipc-contract.ts` 的 `SHORT_STRING` 同口径：拒绝路径、空白与自由文本，
 * 避免凭证或路径被粘进审计标识。
 */
const LOGICAL_IDENTIFIER = /^[A-Za-z0-9_.:-]{1,120}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

/**
 * 解析时钟证据：缺项按 `null` 归一，类型不符或出现未知字段一律拒绝。
 */
function parseTimeGateEvidence(
  value: unknown,
): { readonly ok: true; readonly value: TradeTimeGateSetEvidence | null } | { readonly ok: false } {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (!isPlainObject(value)) {
    return { ok: false };
  }
  if (!hasOnlyKeys(value, TIME_GATE_EVIDENCE_FIELDS)) {
    return { ok: false };
  }
  const source = value.source;
  if (
    source !== undefined && source !== null &&
    (typeof source !== 'string' || source.trim() === '' || source.length > 120)
  ) {
    return { ok: false };
  }
  const observedAt = value.observed_at;
  if (
    observedAt !== undefined && observedAt !== null &&
    (typeof observedAt !== 'string' || parseTrustedInstant(observedAt) === null)
  ) {
    return { ok: false };
  }
  const syncHealthy = value.sync_healthy;
  if (syncHealthy !== undefined && syncHealthy !== null && typeof syncHealthy !== 'boolean') {
    return { ok: false };
  }
  const offsetMs = value.offset_ms;
  if (
    offsetMs !== undefined && offsetMs !== null &&
    (typeof offsetMs !== 'number' || !Number.isInteger(offsetMs))
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      source: typeof source === 'string' ? source : null,
      observed_at: typeof observedAt === 'string' ? observedAt : null,
      sync_healthy: typeof syncHealthy === 'boolean' ? syncHealthy : null,
      offset_ms: typeof offsetMs === 'number' ? offsetMs : null,
    },
  };
}

/**
 * 解析 `trade:time-gate-set` 的请求载荷。
 *
 * 字段白名单是精确集合：未知字段、类型不符、`enabled` 非布尔、
 * 标识非法或时间不可解析，一律拒绝（对外只给 `ipc_bad_args`，不回显被拒值）。
 */
function parseTradeTimeGateSetRequest(
  value: unknown,
): { readonly ok: true; readonly value: TradeTimeGateSetRequest } | { readonly ok: false } {
  if (!isPlainObject(value)) {
    return { ok: false };
  }
  if (!hasOnlyKeys(value, TIME_GATE_SET_FIELDS)) {
    return { ok: false };
  }
  if (typeof value.enabled !== 'boolean') {
    return { ok: false };
  }
  if (typeof value.actor !== 'string' || !LOGICAL_IDENTIFIER.test(value.actor)) {
    return { ok: false };
  }
  if (typeof value.request_id !== 'string' || !LOGICAL_IDENTIFIER.test(value.request_id)) {
    return { ok: false };
  }
  if (typeof value.occurred_at !== 'string' || parseTrustedInstant(value.occurred_at) === null) {
    return { ok: false };
  }
  const evidence = parseTimeGateEvidence(value.evidence);
  if (!evidence.ok) {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      enabled: value.enabled,
      actor: value.actor,
      request_id: value.request_id,
      occurred_at: value.occurred_at,
      evidence: evidence.value,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 边界错误                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 边界错误：对外只有三个稳定码，message 是固定短句。
 *
 * 关键：Electron 会把 `ipcMain.handle` 抛出的错误的 **stack** 送到渲染进程，
 * 所以这里把 stack 覆盖成固定短句——主进程的文件路径、函数名与内部细节一律不跨 IPC 边界。
 */
export class IpcBoundaryError extends Error {
  readonly code: IpcErrorCode;

  constructor(code: IpcErrorCode) {
    const message = redact(IPC_ERROR_MESSAGES[code]);
    super(message);
    this.name = 'IpcBoundaryError';
    this.code = code;
    this.stack = `IpcBoundaryError: ${message}`;
  }
}

/**
 * 交易领域错误：对外保留领域码（契约 §10.4），message 是固定短句，stack 同样被覆盖。
 */
export class TradeIpcBoundaryError extends Error {
  readonly code: TradeIpcErrorCode;

  constructor(code: TradeIpcErrorCode) {
    const message = redact(TRADE_ERROR_MESSAGES[code]);
    super(message);
    this.name = 'IpcBoundaryError';
    this.code = code;
    this.stack = `IpcBoundaryError: ${message}`;
  }
}

/* -------------------------------------------------------------------------- */
/* 快照字段白名单                                                              */
/* -------------------------------------------------------------------------- */

/**
 * 快照白名单：只保留契约文档 §6 列出的字段，多一个都不行。
 * 绝对路径、命令行、环境变量、凭证、代理地址、数据库 DSN、堆栈、文件句柄一律不得出现。
 */
export function toIpcSnapshot(snapshot: HostSnapshot): HostSnapshot {
  return {
    host_state: snapshot.host_state,
    startup_error:
      snapshot.startup_error === null
        ? null
        : {
            code: snapshot.startup_error.code,
            message: redact(snapshot.startup_error.message),
            service_ids: [...snapshot.startup_error.service_ids],
          },
    services: snapshot.services.map(service => ({
      id: service.id,
      title: service.title,
      required: service.required,
      depends_on: [...service.depends_on],
      service_state: service.service_state,
      reason: service.reason === null ? null : redact(service.reason),
      reason_code: service.reason_code,
      started_at: service.started_at,
      stopped_at: service.stopped_at,
    })),
    sequence: snapshot.sequence,
    updated_at: snapshot.updated_at,
  };
}

/* -------------------------------------------------------------------------- */
/* 交易快照字段白名单                                                          */
/* -------------------------------------------------------------------------- */

/**
 * 交易快照白名单（契约 §12「只读、字段白名单」）。
 *
 * 逐字段重建而不是整体透传：多一个字段都进不来。
 * 路径、命令行、环境变量、凭证、数据库 DSN、堆栈一律不得出现。
 */
export function toTradeIpcSnapshot(snapshot: TradeSnapshot): TradeSnapshot {
  return {
    mode: snapshot.mode,
    mode_label: snapshot.mode_label,
    mode_description: snapshot.mode_description,
    account_id: snapshot.account_id,
    account_display_name: snapshot.account_display_name,
    venue: snapshot.venue,
    connection_state: snapshot.connection_state,
    connection_label: snapshot.connection_label,
    executable: snapshot.executable,
    execution_label: snapshot.execution_label,
    namespace: snapshot.namespace,
    updated_at: snapshot.updated_at,
    positions: snapshot.positions.map(position => ({
      position_id: position.position_id,
      inst_id: position.inst_id,
      direction: position.direction,
      state: position.state,
      quantity: position.quantity,
      average_entry_price: position.average_entry_price,
      margin: position.margin,
      source: position.source,
      source_label: position.source_label,
      strategy_known: position.strategy_known,
      strategy_id: position.strategy_id,
      strategy_label: position.strategy_label,
      auto_managed: position.auto_managed,
      auto_managed_label: position.auto_managed_label,
      protection_status: position.protection_status,
      protection_label: position.protection_label,
      protection_detail: position.protection_detail,
      // 只有同仓混合来源才有这个字段；缺失时不写属性，响应结构保持不变。
      ...(position.protection_sources === undefined
        ? {}
        : { protection_sources: position.protection_sources.map(source => ({
            source: source.source,
            status: source.status,
            label: source.label,
            detail: source.detail,
          })) }),
    })),
    orders: snapshot.orders.map(order => ({
      client_order_id: order.client_order_id,
      client_intent_id: order.client_intent_id,
      inst_id: order.inst_id,
      side: order.side,
      order_type: order.order_type,
      state: order.state,
      price: order.price,
      quantity: order.quantity,
      filled_quantity: order.filled_quantity,
      average_price: order.average_price,
      fee_total: order.fee_total,
      currency: order.currency,
      cancelable: order.cancelable,
    })),
    budget: {
      initial_capital: snapshot.budget.initial_capital,
      capital_base: snapshot.budget.capital_base,
      net_deposit: snapshot.budget.net_deposit,
      day_occupied: snapshot.budget.day_occupied,
      swing_occupied: snapshot.budget.swing_occupied,
      high_water: snapshot.budget.high_water,
      reserved_margin: snapshot.budget.reserved_margin,
      realized_pnl: snapshot.budget.realized_pnl,
    },
    halted: snapshot.halted,
    halt_flags: snapshot.halt_flags,
    ledger_entry_count: snapshot.ledger_entry_count,
    consistency_ok: snapshot.consistency_ok,
    consistency_issues: [...snapshot.consistency_issues],
    time_gate: {
      enabled: snapshot.time_gate.enabled,
      blocked: snapshot.time_gate.blocked,
      reason: snapshot.time_gate.reason,
      unlock_at_beijing: snapshot.time_gate.unlock_at_beijing,
      clock_status: snapshot.time_gate.clock_status,
      clock_source: snapshot.time_gate.clock_source,
      observed_at: snapshot.time_gate.observed_at,
      domain_code: snapshot.time_gate.domain_code,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 便捷构造                                                                    */
/* -------------------------------------------------------------------------- */

export function forbiddenError(): IpcBoundaryError {
  return new IpcBoundaryError(IPC_ERROR_CODES.forbidden);
}

export function badArgsError(): IpcBoundaryError {
  return new IpcBoundaryError(IPC_ERROR_CODES.badArgs);
}

export function internalError(): IpcBoundaryError {
  return new IpcBoundaryError(IPC_ERROR_CODES.internal);
}
