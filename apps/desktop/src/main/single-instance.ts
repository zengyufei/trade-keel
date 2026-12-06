/**
 * 单实例（ADR-0008 §7）：同一用户会话只允许一个 desktop_host。
 *
 * 重复启动时聚焦已有窗口后退出新实例，**不创建第二个宿主**。
 * 本模块只依赖注入的 app 形态，不 import electron，便于纯 Node 单测。
 */

export interface SingleInstanceAppLike {
  requestSingleInstanceLock(): boolean;
  on(
    event: 'second-instance',
    listener: (event: unknown, argv: readonly string[], workingDirectory: string) => void,
  ): void;
  exit(code: number): void;
}

export interface SingleInstanceOptions {
  readonly app: SingleInstanceAppLike;
  /** 已有实例收到第二个实例启动时调用：聚焦并显示主窗口。 */
  readonly focusExistingWindow: () => void;
  /** 检测到已有实例时调用：在退出新实例之前给出可读说明。 */
  readonly onSecondaryDetected?: () => void;
}

/**
 * @returns true 表示本进程是唯一宿主，可以继续创建 desktop_host；
 *          false 表示已有实例，新实例必须立刻退出。
 */
export function installSingleInstance(options: SingleInstanceOptions): boolean {
  const acquired = options.app.requestSingleInstanceLock();
  if (!acquired) {
    options.onSecondaryDetected?.();
    options.app.exit(0);
    return false;
  }
  options.app.on('second-instance', () => {
    options.focusExistingWindow();
  });
  return true;
}
