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
export const TIME_GATE_DIALOG_BOX_ID = 'time-gate-dialog-box';

/** fake DOM 的事件对象没有 preventDefault，真实浏览器有。 */
function preventDefault(event: unknown): void {
  const fn = (event as { preventDefault?: unknown }).preventDefault;
  if (typeof fn === 'function') {
    fn.call(event);
  }
}

export function renderTimeGateConfirmDialog(options: TimeGateConfirmDialogOptions): HTMLElement {
  const dialog = create('div', 'time-gate__dialog');
  dialog.dataset.timeGateDialog = 'true';
  dialog.dataset.phase = options.phase;
  setAttr(dialog, 'role', 'dialog');
  setAttr(dialog, 'aria-modal', 'true');
  setAttr(dialog, 'aria-labelledby', TIME_GATE_DIALOG_TITLE_ID);

  const submitting = options.phase === 'submitting';

  const backdrop = create('div', 'time-gate__backdrop');
  backdrop.addEventListener('click', () => {
    // 提交中不得通过遮罩关闭（A-11 / 设计契约 §5.4）。
    if (submitting) {
      return;
    }
    options.onCancel();
  });
  append(dialog, backdrop);

  const box = create('div', 'time-gate__box');
  setAttr(box, 'id', TIME_GATE_DIALOG_BOX_ID);
  setAttr(box, 'tabindex', '-1');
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

  // 只有未被禁用的按钮参与焦点循环；提交中两按钮都禁用 → 焦点落在对话框容器。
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

    const confirm = create('button', 'time-gate__confirm', submitting ? '提交中…' : '确认关闭');
    setButtonType(confirm);
    confirm.addEventListener('click', () => {
      options.onConfirm();
    });
    append(foot, confirm);

    if (submitting) {
      setDisabled(cancel, true);
      setDisabled(confirm, true);
    } else {
      focusables.push(cancel);
      focusables.push(confirm);
    }
  }

  let focusIndex = options.focus === 'confirm' ? 1 : 0;

  function focusSlot(index: number): void {
    const target = focusables[index];
    if (target !== undefined) {
      focusIndex = index;
      markFocus(target);
    }
  }

  // Esc 取消 + Tab 焦点循环（监听挂在对话框根上，事件由内部按钮冒泡上来）。
  dialog.addEventListener('keydown', event => {
    const key = (event as { key?: string }).key;
    if (key === 'Escape') {
      preventDefault(event);
      if (submitting) {
        return;
      }
      options.onCancel();
      return;
    }
    if (key !== 'Tab') {
      return;
    }

    // 焦点陷阱：无论是否有可聚焦按钮，都阻止浏览器默认 Tab 逃出对话框。
    preventDefault(event);
    if (focusables.length === 0) {
      focusIndex = -1;
      markFocus(box);
      return;
    }

    const active = (document as { activeElement?: unknown }).activeElement;
    const current = focusables.findIndex(element => element === active);
    const base = current >= 0 ? current : focusIndex;
    const shift = (event as { shiftKey?: boolean }).shiftKey === true;
    let next: number;
    if (base < 0) {
      next = shift ? focusables.length - 1 : 0;
    } else {
      const delta = shift ? -1 : 1;
      next = (base + delta + focusables.length) % focusables.length;
    }
    focusSlot(next);
  });

  if (submitting) {
    markFocus(box);
  } else if (options.focus === 'confirm' && focusables.length > 1) {
    focusSlot(1);
  } else if (options.focus === 'retry') {
    focusSlot(0);
  } else if (focusables.length > 0) {
    focusSlot(0);
  } else {
    markFocus(box);
  }

  return dialog;
}
