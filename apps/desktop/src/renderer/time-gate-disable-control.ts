/**
 * 「关闭时间禁入」入口（设计契约 §5.1）。
 *
 * - 危险动作样式：描边 `--bad`，不是主色实心按钮。
 * - 只有「快照可用 + 启用 + 写通道可用 + 未提交」时才可点；其余情况禁用并用
 *   `aria-describedby` 指向同一句说明。
 * - `enabled === false` 时**不渲染按钮**，改为一行说明（本票不提供重新启用入口）。
 * - 点击只打开确认对话框，不直接提交。
 */

import type { TimeGateState } from './time-gate-contract';
import { TIME_GATE_DISABLED_NOTE, TIME_GATE_SUBMITTED_NOTE } from './time-gate-contract';
import { append, create, setAttr, setButtonType, setDisabled } from './time-gate-dom';

export interface TimeGateDisableControlOptions {
  readonly state: TimeGateState;
  /** 快照里的 `enabled`。 */
  readonly enabled: boolean;
  /** 已提交关闭、等待下一次快照。 */
  readonly submitted: boolean;
  /** 宿主是否提供了写通道。 */
  readonly writerAvailable: boolean;
  readonly onRequestDisable: () => void;
}

export const TIME_GATE_DISABLE_BUTTON_ID = 'time-gate-disable-button';
export const TIME_GATE_DISABLE_NOTE_ID = 'time-gate-disable-note';

export function renderTimeGateDisableControl(options: TimeGateDisableControlOptions): HTMLElement {
  const actions = create('div', 'time-gate__actions');

  // 只有「状态可信且明确为已关闭」才改显示说明；降级态一律保留禁用按钮，
  // 避免按不可信的任一侧解释配置状态。
  if (!options.state.degraded && !options.enabled) {
    append(actions, create('span', 'time-gate__note', TIME_GATE_DISABLED_NOTE));
    return actions;
  }

  const button = create('button', 'time-gate__disable', '关闭时间禁入');
  setButtonType(button);
  setAttr(button, 'id', TIME_GATE_DISABLE_BUTTON_ID);
  setAttr(button, 'aria-describedby', TIME_GATE_DISABLE_NOTE_ID);

  const disabled = options.submitted || !options.writerAvailable || options.state.degraded;

  let noteText: string;
  if (options.submitted) {
    noteText = TIME_GATE_SUBMITTED_NOTE;
  } else if (options.state.degraded) {
    noteText = '状态不可用，暂不可变更配置。';
  } else if (!options.writerAvailable) {
    noteText = '宿主未提供关闭通道，暂不可变更配置。';
  } else {
    noteText = '需二次确认；变更会写入 config.change 审计。';
  }

  setDisabled(button, disabled);
  button.addEventListener('click', () => {
    if (!disabled) {
      options.onRequestDisable();
    }
  });
  append(actions, button);

  const note = create('span', 'time-gate__note', noteText);
  setAttr(note, 'id', TIME_GATE_DISABLE_NOTE_ID);
  append(actions, note);

  return actions;
}
