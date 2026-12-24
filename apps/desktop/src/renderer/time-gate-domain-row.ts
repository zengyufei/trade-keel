/**
 * 时间禁入「原因码」行（设计契约 §3 · §9.2 领域码分组）。
 *
 * 只显示后端下发的码与既有分组说明，界面不新造码。
 */

import type { TimeGateState } from './time-gate-contract';
import { append, create } from './time-gate-dom';

export function renderTimeGateDomainRow(state: TimeGateState): HTMLElement | null {
  if (state.domainCode === null || state.domainCode === '') {
    return null;
  }

  const row = create('div', 'time-gate__row');
  row.dataset.timeGateRow = 'domain';

  append(row, create('span', 'time-gate__row-label', '原因码'));
  append(row, create('span', 'time-gate__mono', state.domainCode));
  if (state.domainGroupText !== null) {
    append(row, create('span', 'time-gate__row-meta', state.domainGroupText));
  }

  return row;
}
