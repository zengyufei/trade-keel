/**
 * 登录启动（launch_at_login，ADR-0008 §4）。
 *
 * - 默认关闭；只有用户显式操作才写入系统登录项。
 * - 开启后登录时静默启动到 Dock，不自动弹出主窗口。
 * - 唯一例外：启动后 host_state=not_ready 时必须显示窗口并标未就绪。
 */

import type { HostState } from '../host/types';

export const LAUNCH_AT_LOGIN_DEFAULT = false;

export interface LoginItemSettingsLike {
  readonly openAtLogin: boolean;
  readonly wasOpenedAtLogin?: boolean;
  readonly wasOpenedAsHidden?: boolean;
}

export interface LaunchAtLoginAppLike {
  getLoginItemSettings(): LoginItemSettingsLike;
  setLoginItemSettings(settings: { openAtLogin: boolean; openAsHidden?: boolean }): void;
}

export function isLaunchAtLoginEnabled(app: LaunchAtLoginAppLike): boolean {
  return app.getLoginItemSettings().openAtLogin === true;
}

/** 只在用户显式切换时调用；不设置 openAsHidden，保持「静默到 Dock」而不是完全隐藏应用。 */
export function setLaunchAtLogin(app: LaunchAtLoginAppLike, enabled: boolean): void {
  app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: false });
}

/** 本次进程是否由登录项拉起（含系统以隐藏方式拉起的情况）。 */
export function wasLaunchedAtLogin(app: LaunchAtLoginAppLike): boolean {
  const settings = app.getLoginItemSettings();
  return settings.wasOpenedAtLogin === true || settings.wasOpenedAsHidden === true;
}

export type InitialWindowVisibility = 'show' | 'hide';

export interface InitialWindowVisibilityInput {
  readonly launchedAtLogin: boolean;
  readonly hostState: HostState;
}

/** 启动后主窗口的初始可见性决策（唯一例外是 not_ready）。 */
export function decideInitialWindowVisibility(
  input: InitialWindowVisibilityInput,
): InitialWindowVisibility {
  if (!input.launchedAtLogin) {
    return 'show';
  }
  return input.hostState === 'not_ready' ? 'show' : 'hide';
}
