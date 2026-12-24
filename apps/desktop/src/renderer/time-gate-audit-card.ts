/**
 * 关闭成功后的审计结果卡（设计契约 §5.3）。
 *
 * 字段来自后端 `config.change` 审计事件（经 `setTradeTimeGate` 返回）；
 * 缺项写「未提供」，不猜测。卡片下方固定说明「状态以服务端为准」，
 * 界面**不本地改写** `enabled`（快照是唯一权威）。
 */

import type { TimeGateSetResult } from './time-gate-contract';
import { TIME_GATE_AUDIT_CLOSED_NOTE, TIME_GATE_AUDIT_SERVER_AUTHORITY } from './time-gate-contract';
import { append, create } from './time-gate-dom';

function valueOrMissing(value: string | null | undefined): string {
  return value === null || value === undefined || value === '' ? '未提供' : value;
}

function row(label: string, value: string, mono = false): HTMLElement {
  const element = create('div', 'time-gate__row');
  element.dataset.timeGateRow = 'audit';
  append(element, create('span', 'time-gate__row-label', label));
  append(element, create('span', mono ? 'time-gate__mono' : 'time-gate__row-value', value));
  return element;
}

export function renderTimeGateAuditCard(result: TimeGateSetResult): HTMLElement {
  const card = create('div', 'time-gate__audit');
  card.dataset.timeGateAudit = 'true';

  append(card, create('h3', 'time-gate__audit-title', '审计结果'));

  const rows = create('div', 'time-gate__rows');
  append(
    rows,
    row(
      '审计动作',
      `${valueOrMissing(result.action)}（实体 ${valueOrMissing(result.entity_type)} / ${valueOrMissing(result.entity_id)}）`,
      true,
    ),
  );
  append(rows, row('操作人 actor', valueOrMissing(result.actor), true));
  append(
    rows,
    row(
      '发生时间 occurred_at',
      result.occurred_at === null || result.occurred_at === undefined || result.occurred_at === ''
        ? '未提供'
        : `${result.occurred_at}（UTC）`,
      true,
    ),
  );
  append(rows, row('请求 ID request_id', valueOrMissing(result.request_id), true));
  const before = result.before_state === undefined ? '未提供' : String(result.before_state.enabled);
  const after = result.after_state === undefined ? '未提供' : String(result.after_state.enabled);
  append(
    rows,
    row('前后状态', `before_state.enabled=${before} → after_state.enabled=${after}`, true),
  );
  append(card, rows);

  const payload = result.payload ?? null;
  const payloadText = [
    `source=${valueOrMissing(payload?.source ?? null)}`,
    `observed_at=${valueOrMissing(payload?.observed_at ?? null)}`,
    `sync_healthy=${payload?.sync_healthy === null || payload?.sync_healthy === undefined ? '未提供' : String(payload.sync_healthy)}`,
    `offset_ms=${payload?.offset_ms === null || payload?.offset_ms === undefined ? '未提供' : String(payload.offset_ms)}`,
  ].join(' · ');
  append(card, row('载荷 payload', payloadText, true));

  append(card, create('p', 'time-gate__audit-note', TIME_GATE_AUDIT_CLOSED_NOTE));
  append(card, create('p', 'time-gate__audit-note', TIME_GATE_AUDIT_SERVER_AUTHORITY));

  return card;
}
