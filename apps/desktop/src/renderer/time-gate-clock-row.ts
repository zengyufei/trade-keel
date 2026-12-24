/**
 * 时间禁入「时钟」行（设计契约 §3）。
 *
 * 可信性徽章 + 来源注解 + 观测时刻；观测时刻是后端给的 UTC 原串，界面不本地化、不算新鲜度。
 */

import type { TimeGateState } from './time-gate-contract';
import { append, create } from './time-gate-dom';

export function renderTimeGateClockRow(state: TimeGateState): HTMLElement {
  const row = create('div', 'time-gate__row');
  row.dataset.timeGateRow = 'clock';

  const badge = create(
    'span',
    'time-gate__badge',
    state.clockTrusted ? '✓ 时钟：可信' : '✕ 时钟：不可信',
  );
  badge.dataset.state = state.clockTrusted ? 'met' : 'rejected';
  badge.dataset.timeGateBadge = 'clock';
  append(row, badge);

  const observed =
    state.observedAt === null || state.observedAt === ''
      ? '未提供'
      : `${state.observedAt}（UTC）`;
  const meta = create(
    'span',
    'time-gate__row-meta',
    `· 来源：${state.clockSourceText} · 观测时刻：${observed}`,
  );
  append(row, meta);

  // 「已关闭 + 时钟不可信」：如实给出不可信事实与「不适用」注解（不做窗口/解锁判定）。
  if (state.clockNote !== null) {
    append(row, create('span', 'time-gate__row-note', state.clockNote));
  }

  return row;
}
