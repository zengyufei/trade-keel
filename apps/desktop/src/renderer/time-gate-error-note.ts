/**
 * 失败内联错误与「已被快照证伪」的替代说明（设计契约 §5.4 · v1.4 §5.4.1 / §10.5）。
 *
 * 只显示稳定码 + 固定中文，不回显内部细节、路径或被拒参数；
 * 显式声明「时间禁入仍为启用状态」，不乐观更新。
 *
 * v1.4 §10.5 的存续口径：
 * - 失败结论 = 历史事实（稳定码 + 「操作未提交」）+ 当前状态断言（「时间禁入仍为启用状态」）。
 * - 新快照只能证实或推翻后者；推翻时（快照 enabled === false）不得继续陈述假事实，
 *   改显示替代说明：上次关闭操作未提交（稳定码）；当前快照显示时间禁入已关闭。
 */

import { TIME_GATE_STILL_ENABLED_NOTE } from './time-gate-contract';
import { append, create, setAttr } from './time-gate-dom';

export interface TimeGateErrorNoteOptions {
  readonly code: string;
  readonly message: string;
  /** 面板级错误条：带稳定 id 以便刷新后把焦点落在错误条上。 */
  readonly standalone?: boolean;
}

/** 面板级错误条 id（对话框内的内联错误不带 id，避免重复）。 */
export const TIME_GATE_ERROR_BAR_ID = 'time-gate-error-bar';

/** 替代说明 id（快照已证伪「仍为启用状态」时显示）。 */
export const TIME_GATE_SUPERSEDED_NOTE_ID = 'time-gate-superseded-note';

export function renderTimeGateErrorNote(options: TimeGateErrorNoteOptions): HTMLElement {
  // 面板级提示行（卡外）用 --hint 形态：无四周边框与圆角，仅中性 3px 左竖条（§10.5 F-2）。
  const note = create(
    'div',
    options.standalone === true ? 'time-gate__error time-gate__error--hint' : 'time-gate__error',
  );
  setAttr(note, 'role', 'alert');
  // 可编程聚焦：刷新后焦点必须落在错误条上，不允许掉到 body。
  setAttr(note, 'tabindex', '-1');
  if (options.standalone === true) {
    setAttr(note, 'id', TIME_GATE_ERROR_BAR_ID);
  }

  const code = create('span', 'time-gate__error-code', options.code);
  append(note, code);
  append(note, create('span', 'time-gate__error-message', ` ${options.message}；`));
  append(note, create('span', 'time-gate__error-state', TIME_GATE_STILL_ENABLED_NOTE));

  return note;
}

/**
 * 替代说明：新快照已证伪「时间禁入仍为启用状态」时显示。
 *
 * 保留历史事实（稳定码 + 「操作未提交」），但不再陈述已被推翻的当前状态。
 */
export function renderTimeGateSupersededNote(code: string): HTMLElement {
  const note = create('p', 'time-gate__superseded-note');
  setAttr(note, 'id', TIME_GATE_SUPERSEDED_NOTE_ID);
  setAttr(note, 'role', 'status');
  setAttr(note, 'tabindex', '-1');

  append(note, create('span', undefined, '上次关闭操作未提交（'));
  append(note, create('code', 'time-gate__mono', code));
  append(note, create('span', undefined, '）；当前快照显示时间禁入已关闭'));

  return note;
}
