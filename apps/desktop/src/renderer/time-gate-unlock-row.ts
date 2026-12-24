/**
 * 时间禁入「预计解锁」行（设计契约 §3）。
 *
 * - 有值：原串呈现 + 「（北京时间 UTC+08:00）」，不做换算、不加倒计时。
 * - 缺失：两档固定文案（时钟不可信 / 后端未给出）。
 * - `open` / `disabled` / 状态不可用：整行不渲染。
 */

import type { TimeGateState } from './time-gate-contract';
import { formatUnlockDisplay } from './time-gate-contract';
import { append, create } from './time-gate-dom';

export function renderTimeGateUnlockRow(state: TimeGateState): HTMLElement | null {
  if (!state.showUnlock) {
    return null;
  }

  const row = create('div', 'time-gate__row');
  row.dataset.timeGateRow = 'unlock';

  if (state.unlockValue === null) {
    const label = create('span', 'time-gate__row-label', '预计解锁');
    const value = create('span', 'time-gate__row-value time-gate__row-value--missing');
    value.dataset.missing = 'true';
    value.textContent = state.unlockMissingText ?? '预计解锁时间不可用（后端未给出）';
    append(row, label);
    append(row, value);
    return row;
  }

  const label = create('span', 'time-gate__row-label', '预计解锁：');
  const value = create('span', 'time-gate__row-value', formatUnlockDisplay(state.unlockValue));
  append(row, label);
  append(row, value);
  return row;
}
