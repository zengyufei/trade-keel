/**
 * 显式退出（explicit_quit，ADR-0008 §8）与窗口关闭策略。
 *
 * - explicit_quit 是唯一会结束宿主与窗口的用户动作：先按反向顺序停止宿主服务，再销毁窗口，最后退出应用。
 * - 关闭窗口不等于退出：非退出态下一律拦截 close 并隐藏窗口，宿主继续工作。
 */

import { randomUUID } from 'node:crypto';
import { confirmDemoRiskExit, type DemoExitWarningOptions } from './demo-exit-confirmation';

export interface ExplicitQuitHostLike {
  stop(reason: string): Promise<unknown>;
}

export interface ExplicitQuitSnapshot {
  readonly decision: 'clear' | 'pending' | 'unknown';
  readonly session: unknown;
  readonly scope?: string;
  readonly evidence: string;
}

export interface ExplicitQuitOptions {
  readonly host: ExplicitQuitHostLike;
  readonly closeAllWindows: () => void;
  readonly quitApp: () => void;
  /** Read-only same-scope reconciliation before stopping services. */
  readonly reconcile?: () => Promise<ExplicitQuitSnapshot>;
  /** Injected UI confirmation; absent/failing confirmation stays. */
  readonly confirmExit?: () => Promise<'stay' | 'force'>;
  /** Existing append-only same-scope audit write, required before force exit. */
  readonly auditForceExit?: (requestId: string, reconcile: 'pending' | 'unknown', snapshot: ExplicitQuitSnapshot) => undefined;
  readonly isCurrentSession?: (snapshot: ExplicitQuitSnapshot) => boolean;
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
  const isCurrentSession = (snapshot: ExplicitQuitSnapshot): boolean => options.isCurrentSession?.(snapshot) ?? true;

  const run = async (): Promise<void> => {
    const requestId = `explicit_quit:${randomUUID()}`;
    try {
      if (options.reconcile) {
        const displayed = await options.reconcile();
        if (!isCurrentSession(displayed)) return;
        if (displayed.decision !== 'clear') {
          if (await options.confirmExit?.() !== 'force') return;
          if (!options.auditForceExit) {
            options.log?.('explicit_quit：退出核对或审计失败，继续运行');
            return;
          }
          if (!isCurrentSession(displayed)) return;
          const verified = await options.reconcile();
          if (verified.decision !== displayed.decision || verified.session !== displayed.session ||
              verified.scope !== displayed.scope || verified.evidence !== displayed.evidence || !isCurrentSession(verified)) return;
          // SQLite 审计与承诺之间不让出事件循环；不允许替换会话接手旧答复。
          options.auditForceExit(requestId, displayed.decision, verified);
        }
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
    } catch {
      options.log?.('explicit_quit：停止宿主时出现异常，仍继续退出');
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

export interface DemoExitSessionLike {
  readonly mode: string;
  readonly accountId: string;
  assessDemoExit(): Promise<{ readonly decision: 'clear' | 'pending' | 'unknown'; readonly evidence: string } | null>;
  appendForceExitAudit(requestId: string, reconcile: 'pending' | 'unknown'): void;
}

export interface AppExplicitQuitWiring<WindowT> {
  readonly host: ExplicitQuitHostLike;
  readonly window: WindowT;
  readonly app: { quit(): void };
  readonly dialog: {
    showMessageBox(window: WindowT, options: DemoExitWarningOptions & { buttons: string[] }): Promise<{ response: number }>;
  };
  readonly currentSession: () => DemoExitSessionLike | null;
  readonly closeAllWindows: () => void;
  readonly onCommitted: () => void;
  readonly log: (message: string) => void;
}

/** 主进程实际接入的显式退出适配器；入口与测试共用同一装配。 */
export function createAppExplicitQuit<WindowT>(wiring: AppExplicitQuitWiring<WindowT>): ExplicitQuitController {
  const currentSession = wiring.currentSession;
  const sessionScope = (session: DemoExitSessionLike): string => `${session.mode}:${session.accountId}`;
  return createExplicitQuit({
    host: wiring.host,
    closeAllWindows: wiring.closeAllWindows,
    quitApp: () => wiring.app.quit(),
    reconcile: async () => {
      const session = currentSession();
      const scope = session ? sessionScope(session) : 'no-session';
      const assessment = session?.mode === 'demo'
        ? await session.assessDemoExit()
        : { decision: 'clear' as const, evidence: 'no-demo-risk' };
      if (!assessment) throw new Error('demo exit assessment unavailable');
      return { ...assessment, session, scope };
    },
    isCurrentSession: snapshot => currentSession() === snapshot.session &&
      (snapshot.session === null ? snapshot.scope === 'no-session' :
        snapshot.scope === sessionScope(snapshot.session as DemoExitSessionLike)),
    confirmExit: () => confirmDemoRiskExit(async options => {
      const result = await wiring.dialog.showMessageBox(wiring.window, {
        ...options,
        buttons: [...options.buttons],
      });
      return { response: result.response };
    }),
    auditForceExit: (requestId, reconcile, snapshot) => {
      const session = currentSession();
      if (session !== snapshot.session || !session || session.mode !== 'demo' ||
          snapshot.scope !== sessionScope(session)) throw new Error('audit unavailable');
      session.appendForceExitAudit(requestId, reconcile);
    },
    onCommitted: wiring.onCommitted,
    log: wiring.log,
  });
}

/** Electron 原生 before-quit：首次拦截并启动显式退出；已承诺后只释放仍未清理的会话。 */
export function onAppBeforeQuit(
  event: { preventDefault(): void },
  quitController: ExplicitQuitController,
  currentSession: () => { close(): void } | null,
  clearSession: () => void,
): void {
  if (!quitController.isQuitRequested()) {
    event.preventDefault();
    void quitController.requestExplicitQuit();
    return;
  }
  currentSession()?.close();
  clearSession();
}

export type WindowCloseAction = 'hide' | 'allow-quit';

/** 关闭窗口时的动作：只有 explicit_quit 已发起才允许真正关闭。 */
export function resolveWindowCloseAction(input: { readonly quitting: boolean }): WindowCloseAction {
  return input.quitting ? 'allow-quit' : 'hide';
}
