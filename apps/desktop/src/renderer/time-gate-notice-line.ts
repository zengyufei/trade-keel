/**
 * 时间禁入边界说明（设计契约 §3 / §6.2：恒显）。
 *
 * 两段：状态相关的一句 + 固定的边界句「禁入只阻断新增风险；减仓 / 平仓 / 撤单不受影响」。
 */

import type { TimeGateState } from './time-gate-contract';
import { TIME_GATE_NOTICE_BOUNDARY } from './time-gate-contract';
import { append, create } from './time-gate-dom';

export function renderTimeGateNoticeLine(state: TimeGateState): HTMLElement {
  const notice = create('p', 'time-gate__notice');
  append(notice, create('span', 'time-gate__notice-state', state.noticeText));
  append(notice, create('span', 'time-gate__notice-boundary', TIME_GATE_NOTICE_BOUNDARY));
  return notice;
}
