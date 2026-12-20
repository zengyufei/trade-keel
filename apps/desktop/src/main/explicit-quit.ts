/**
 * 显式退出（explicit_quit，ADR-0008 §8）与窗口关闭策略。
 *
 * - explicit_quit 是唯一会结束宿主与窗口的用户动作：先按反向顺序停止宿主服务，再销毁窗口，最后退出应用。
 * - 关闭窗口不等于退出：非退出态下一律拦截 close 并隐藏窗口，宿主继续工作。
 */

export interface ExplicitQuitHostLike {
  stop(reason: string): Promise<unknown>;
}

export interface ExplicitQuitOptions {
  readonly host: ExplicitQuitHostLike;
  readonly closeAllWindows: () => void;
  readonly quitApp: () => void;
  /** Read-only same-scope reconciliation before stopping services. */
  readonly reconcile?: () => Promise<'clear' | 'pending' | 'unknown'>;
  /** Injected UI confirmation; absent/failing confirmation stays. */
  readonly confirmExit?: () => Promise<'stay' | 'force'>;
  /** Existing append-only same-scope audit write, required before force exit. */
  readonly auditForceExit?: (requestId: string) => Promise<void>;
  /** Close trade session only after exit is committed. */
  readonly onCommitted?: () => void;
  readonly log?: (message: string) => void;
}

export interface ExplicitQuitController {
  requestExplicitQuit(): Promise<void>;
  isQuitRequested(): boolean;
}

export function createExplicitQuit(options: ExplicitQuitOptions): ExplicitQuitController {
  let requested = false;
  let pending: Promise<void> | null = null;
  let generation = 0;

  const run = async (): Promise<void> => {
    const current = ++generation;
    try {
      const reconcile = await options.reconcile?.() ?? 'clear';
      if (reconcile !== 'clear') {
        const answer = await (options.confirmExit?.() ?? Promise.resolve('stay'));
        if (answer !== 'force' || current !== generation || !options.auditForceExit) return;
        await options.auditForceExit(`explicit_quit:${current}`);
        if (current !== generation) return;
      }
    } catch {
      options.log?.('explicit_quit：退出核对或审计失败，继续运行');
      return;
    }
    requested = true;
    options.onCommitted?.();
    try {
      options.log?.('explicit_quit：开始停止宿主');
      await options.host.stop('explicit_quit');
    } catch (error) {
      options.log?.(`explicit_quit：停止宿主时出现异常，仍继续退出（${String(error)}）`);
    }
    options.log?.('explicit_quit：宿主已停止，销毁窗口并退出应用');
    options.closeAllWindows();
    options.quitApp();
  };

  return {
    requestExplicitQuit(): Promise<void> {
      if (pending) return pending;
      if (requested) return Promise.resolve();
      pending = run().finally(() => { pending = null; });
      return pending;
    },
    isQuitRequested(): boolean {
      return requested;
    },
  };
}

export type WindowCloseAction = 'hide' | 'allow-quit';

/** 关闭窗口时的动作：只有 explicit_quit 已发起才允许真正关闭。 */
export function resolveWindowCloseAction(input: { readonly quitting: boolean }): WindowCloseAction {
  return input.quitting ? 'allow-quit' : 'hide';
}
