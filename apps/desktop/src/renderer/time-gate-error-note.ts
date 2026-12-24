/**
 * 失败内联错误（设计契约 §5.4）。
 *
 * 只显示稳定码 + 固定中文，不回显内部细节、路径或被拒参数；
 * 显式声明「时间禁入仍为启用状态」，不乐观更新。
 */

import { TIME_GATE_STILL_ENABLED_NOTE } from './time-gate-contract';
import { append, create, setAttr } from './time-gate-dom';

export interface TimeGateErrorNoteOptions {
  readonly code: string;
  readonly message: string;
}

export function renderTimeGateErrorNote(options: TimeGateErrorNoteOptions): HTMLElement {
  const note = create('div', 'time-gate__error');
  setAttr(note, 'role', 'alert');

  const code = create('span', 'time-gate__error-code', options.code);
  append(note, code);
  append(note, create('span', 'time-gate__error-message', ` ${options.message}；`));
  append(note, create('span', 'time-gate__error-state', TIME_GATE_STILL_ENABLED_NOTE));

  return note;
}
