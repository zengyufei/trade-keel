/**
 * 验证专用开关：仅用于本票在 macOS 上取证，**不属于产品行为**，默认全部关闭。
 *
 * - TRADEKEEL_HOST_FAULT_INJECT  逗号分隔的 host_service id，启动阶段注入失败（验证失败隔离与 not_ready）
 * - TRADEKEEL_VERIFY_LOGIN_LAUNCH  以登录启动路径运行（验证静默到 Dock 与 not_ready 例外）
 * - TRADEKEEL_VERIFY_CAPTURE_PATH  主窗口显示后把窗口内容截图写入该路径（验证逐模块状态显示）
 * - TRADEKEEL_VERIFY_CLOSE_WINDOW_MS  N 毫秒后调用 win.close()，触发与用户点击关闭相同的 close 事件
 * - TRADEKEEL_VERIFY_SETTLE_MS  截图前的等待时间（默认 1500 ms）
 *
 * 任何一项都只在显式设置环境变量时生效；产品默认路径不读取任何验证开关。
 */

import fs from 'node:fs/promises';
import type { BrowserWindow } from 'electron';

import type { HostLogger } from '../host/types';

export interface VerificationOptions {
  readonly faultInject: readonly string[];
  readonly simulateLoginLaunch: boolean;
  readonly capturePath: string | null;
  readonly closeWindowAfterMs: number | null;
  readonly settleMs: number;
}

const DEFAULT_SETTLE_MS = 1500;

function parseInteger(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function readVerificationOptions(env: NodeJS.ProcessEnv): VerificationOptions {
  const faultInject = (env.TRADEKEEL_HOST_FAULT_INJECT ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(value => value.length > 0);

  return {
    faultInject,
    simulateLoginLaunch: env.TRADEKEEL_VERIFY_LOGIN_LAUNCH === '1',
    capturePath: env.TRADEKEEL_VERIFY_CAPTURE_PATH ?? null,
    closeWindowAfterMs: parseInteger(env.TRADEKEEL_VERIFY_CLOSE_WINDOW_MS),
    settleMs: parseInteger(env.TRADEKEEL_VERIFY_SETTLE_MS) ?? DEFAULT_SETTLE_MS,
  };
}

/** 窗口显示后执行取证动作：截图与模拟关闭。 */
export function scheduleVerificationActions(
  options: VerificationOptions,
  window: BrowserWindow,
  logger: HostLogger,
): void {
  if (options.closeWindowAfterMs !== null) {
    setTimeout(() => {
      logger.log('info', '验证：调用 win.close() 触发与用户关闭相同的 close 事件');
      window.close();
    }, options.closeWindowAfterMs);
  }

  if (options.capturePath) {
    const capturePath = options.capturePath;
    setTimeout(() => {
      void (async () => {
        try {
          const image = await window.webContents.capturePage();
          await fs.writeFile(capturePath, image.toPNG());
          logger.log('info', '验证：主窗口截图已写入', {
            path: capturePath,
            width: image.getSize().width,
            height: image.getSize().height,
          });
        } catch (error) {
          logger.log('error', '验证：主窗口截图失败', { error: String(error) });
        }
      })();
    }, options.settleMs);
  }
}
