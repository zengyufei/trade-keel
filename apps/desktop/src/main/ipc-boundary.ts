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
import { IPC_ERROR_CODES, IPC_ERROR_MESSAGES } from './ipc-manifest';
import type { IpcArgSchema, IpcErrorCode } from './ipc-manifest';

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
  | { readonly ok: true; readonly value: undefined }
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false };

/**
 * 参数 schema 校验。
 * - `none`：不接受任何参数，收到即失败；
 * - `exact_boolean`：恰好一个参数且 `typeof === 'boolean'`。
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
    default:
      return { ok: false };
  }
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
