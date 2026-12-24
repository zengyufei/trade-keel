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

/** 缺项写「未提供」，不猜测；宿主返回缺字段时同样按缺项呈现。 */
function valueOrMissing(value: unknown): string {
  return value === null || value === undefined || value === '' ? '未提供' : String(value);
}

/** 前后状态：对象缺失或字段缺失都写「未提供」。 */
function enabledOrMissing(state: unknown): string {
  if (state === null || state === undefined) {
    return '未提供';
  }
  const enabled = (state as { enabled?: unknown }).enabled;
  return enabled === undefined ? '未提供' : String(enabled);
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
  const occurredAt = valueOrMissing(result.occurred_at);
  append(
    rows,
    row(
      '发生时间 occurred_at',
      occurredAt === '未提供' ? occurredAt : `${occurredAt}（UTC）`,
      true,
    ),
  );
  append(rows, row('请求 ID request_id', valueOrMissing(result.request_id), true));
  append(
    rows,
    row(
      '前后状态',
      `before_state.enabled=${enabledOrMissing(result.before_state)} → after_state.enabled=${enabledOrMissing(result.after_state)}`,
      true,
    ),
  );
  append(card, rows);

  const payload = result.payload as unknown as Record<string, unknown> | null | undefined;
  const payloadText = [
    `source=${valueOrMissing(payload?.['source'])}`,
    `observed_at=${valueOrMissing(payload?.['observed_at'])}`,
    `sync_healthy=${valueOrMissing(payload?.['sync_healthy'])}`,
    `offset_ms=${valueOrMissing(payload?.['offset_ms'])}`,
  ].join(' · ');
  append(card, row('载荷 payload', payloadText, true));

  append(card, create('p', 'time-gate__audit-note', TIME_GATE_AUDIT_CLOSED_NOTE));
  append(card, create('p', 'time-gate__audit-note', TIME_GATE_AUDIT_SERVER_AUTHORITY));

  return card;
}
