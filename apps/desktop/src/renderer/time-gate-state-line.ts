/**
 * 时间禁入主状态行（设计契约 §2 状态矩阵 / §3 字段映射）。
 *
 * 三重编码：图标 + 文字 + 颜色；主句 15px/600，徽章与元信息为 muted 层级。
 */

import type { TimeGateState } from './time-gate-contract';
import { append, create, setAttr } from './time-gate-dom';

/** 状态行 id（刷新后作为兜底焦点落点：状态区主句）。 */
export const TIME_GATE_STATE_LINE_ID = 'time-gate-state-line';

export function renderTimeGateStateLine(state: TimeGateState): HTMLElement {
  const line = create('div', 'time-gate__state-line');
  setAttr(line, 'id', TIME_GATE_STATE_LINE_ID);
  setAttr(line, 'role', 'status');
  setAttr(line, 'aria-live', 'polite');
  // 可编程聚焦：刷新后没有错误条 / 替代说明时，焦点落到状态区主句而不是 body。
  setAttr(line, 'tabindex', '-1');

  const icon = create('span', 'time-gate__icon', state.headlineIcon);
  setAttr(icon, 'aria-hidden', 'true');
  append(line, icon);

  append(line, create('span', 'time-gate__headline', state.headline));

  const badge = create('span', 'time-gate__badge', state.badgeText);
  badge.dataset.state = state.badgeState;
  badge.dataset.timeGateBadge = 'state';
  append(line, badge);

  if (state.configBadgeText !== null) {
    const configBadge = create('span', 'time-gate__badge time-gate__badge--config', state.configBadgeText);
    configBadge.dataset.state = 'unmet';
    configBadge.dataset.timeGateBadge = 'config';
    append(line, configBadge);
  }

  return line;
}
