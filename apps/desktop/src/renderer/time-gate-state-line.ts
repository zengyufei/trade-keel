/**
 * 时间禁入主状态行（设计契约 §2 状态矩阵 / §3 字段映射）。
 *
 * 三重编码：图标 + 文字 + 颜色；主句 15px/600，徽章与元信息为 muted 层级。
 */

import type { TimeGateState } from './time-gate-contract';
import { append, create, setAttr } from './time-gate-dom';

export function renderTimeGateStateLine(state: TimeGateState): HTMLElement {
  const line = create('div', 'time-gate__state-line');
  setAttr(line, 'role', 'status');
  setAttr(line, 'aria-live', 'polite');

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
