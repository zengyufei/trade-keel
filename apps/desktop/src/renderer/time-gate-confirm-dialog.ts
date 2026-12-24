/**
 * 「关闭时间禁入」二次确认对话框（设计契约 §5.2）。
 *
 * - `role="dialog" aria-modal="true"`，标题用 `aria-labelledby` 指向标题 id。
 * - 默认焦点在「取消」；确认按钮既不是默认焦点，也不是主色实心按钮。
 * - Esc 取消；点击遮罩取消；焦点在对话框内循环；关闭后焦点回到触发按钮（由调用方回焦）。
 * - 提交中：确认按钮禁用且文案「提交中…」，取消按钮禁用，对话框保持打开。
 * - 失败：对话框保持打开，顶部 `role="alert"` 内联错误 + 「重试」「取消」。
 */

import { TIME_GATE_AUDIT_NOTE, TIME_GATE_EFFECTS } from './time-gate-contract';
import { renderTimeGateErrorNote } from './time-gate-error-note';
import { append, create, markFocus, setAttr, setButtonType, setDisabled } from './time-gate-dom';

export type TimeGateDialogPhase = 'idle' | 'submitting' | 'failed';
export type TimeGateDialogFocus = 'cancel' | 'confirm' | 'retry' | 'none';

export interface TimeGateConfirmDialogOptions {
  readonly summary: string;
  readonly phase: TimeGateDialogPhase;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly focus: TimeGateDialogFocus;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
}

export const TIME_GATE_DIALOG_TITLE_ID = 'time-gate-dialog-title';

export function renderTimeGateConfirmDialog(options: TimeGateConfirmDialogOptions): HTMLElement {
  const dialog = create('div', 'time-gate__dialog');
  dialog.dataset.timeGateDialog = 'true';
  dialog.dataset.phase = options.phase;
  setAttr(dialog, 'role', 'dialog');
  setAttr(dialog, 'aria-modal', 'true');
  setAttr(dialog, 'aria-labelledby', TIME_GATE_DIALOG_TITLE_ID);

  const backdrop = create('div', 'time-gate__backdrop');
  backdrop.addEventListener('click', () => {
    options.onCancel();
  });
  append(dialog, backdrop);

  const box = create('div', 'time-gate__box');
  append(dialog, box);

  const title = create('h3', 'time-gate__dialog-title', '关闭时间禁入');
  setAttr(title, 'id', TIME_GATE_DIALOG_TITLE_ID);
  append(box, title);

  const body = create('div', 'time-gate__dialog-body');
  append(box, body);

  if (options.phase === 'failed' && options.error !== null) {
    append(body, renderTimeGateErrorNote(options.error));
  }

  append(body, create('p', 'time-gate__summary', options.summary));

  const effects = create('ul', 'time-gate__effects');
  for (const effect of TIME_GATE_EFFECTS) {
    append(effects, create('li', 'time-gate__effect', effect));
  }
  append(body, effects);

  const auditNote = create('p', 'time-gate__audit-note');
  append(auditNote, create('span', undefined, '本次变更会写入一条 '));
  append(auditNote, create('code', undefined, 'config.change'));
  append(auditNote, create('span', undefined, ' 审计（操作人、时间、请求 ID、前后状态）。'));
  append(body, auditNote);

  const foot = create('div', 'time-gate__foot');
  append(box, foot);

  const focusables: HTMLElement[] = [];

  if (options.phase === 'failed') {
    const retry = create('button', 'time-gate__confirm', '重试');
    setButtonType(retry);
    retry.addEventListener('click', () => {
      options.onRetry();
    });
    append(foot, retry);
    focusables.push(retry);

    const cancel = create('button', 'time-gate__cancel', '取消');
    setButtonType(cancel);
    cancel.addEventListener('click', () => {
      options.onCancel();
    });
    append(foot, cancel);
    focusables.push(cancel);
  } else {
    const cancel = create('button', 'time-gate__cancel', '取消');
    setButtonType(cancel);
    cancel.addEventListener('click', () => {
      options.onCancel();
    });
    append(foot, cancel);
    focusables.push(cancel);

    const confirm = create('button', 'time-gate__confirm', options.phase === 'submitting' ? '提交中…' : '确认关闭');
    setButtonType(confirm);
    confirm.addEventListener('click', () => {
      options.onConfirm();
    });
    append(foot, confirm);
    focusables.push(confirm);

    if (options.phase === 'submitting') {
      setDisabled(cancel, true);
      setDisabled(confirm, true);
    }
  }

  // Esc 取消 + Tab 焦点循环（监听挂在对话框根上，事件由内部按钮冒泡上来）。
  dialog.addEventListener('keydown', event => {
    const key = (event as { key?: string }).key;
    if (key === 'Escape') {
      options.onCancel();
      return;
    }
    if (key !== 'Tab') {
      return;
    }
    const current = focusables.findIndex(
      element => element.dataset.timeGateFocus === 'true',
    );
    const next = current < 0 ? 0 : (current + 1) % focusables.length;
    const target = focusables[next];
    if (target !== undefined) {
      markFocus(target);
    }
  });

  if (options.focus === 'cancel') {
    markFocus(focusables[0] ?? null);
  } else if (options.focus === 'retry') {
    markFocus(focusables[0] ?? null);
  } else if (options.focus === 'confirm') {
    markFocus(focusables[1] ?? null);
  }

  return dialog;
}
