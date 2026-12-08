/**
 * 持仓视图（REQ-T2-18）：来源 / 策略归属 / 自动管理 / 保护状态逐仓展示。
 *
 * 重点：
 * - 归属没登记时 `strategy_known=false` 且文案是固定「归属未知（未标注策略）」；
 * - 保护三态：`exchange` → confirmed，`sandbox_sim` → local_only，没有 active 保护 → unknown；
 * - `unknown` 的文案不得出现「已确认 / 安全 / 受保护」等会误导的字样。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROTECTION_STATUS_LABELS,
  UNKNOWN_STRATEGY_LABEL,
  assessProtectionStatus,
  buildPositionViewRows,
} from '../dist/trade/index.js';

const BASE_POSITION = {
  mode: 'sandbox',
  account_id: 'acct_view',
  position_id: 'pos-cli_manual_intent_sandbox_acct_view_0001',
  instId: 'BTC-USDT',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  ownership: 'strategy',
  direction: 'long',
  state: 'open',
  quantity: '0.01000000',
  average_entry_price: '100000.00000000',
  realized_pnl: '0.00000000',
  margin: '1000.00000000',
  leverage: '1.00000000',
  opened_at: '2026-12-08T00:00:00Z',
  updated_at: '2026-12-08T00:00:00Z',
};

function protection(overrides = {}) {
  return {
    mode: 'sandbox',
    account_id: 'acct_view',
    protection_id: 'prot_0001',
    position_id: BASE_POSITION.position_id,
    kind: 'stop_loss',
    state: 'active',
    quantity: '0.01000000',
    trigger_price: '99000.00',
    confirmation_source: 'sandbox_sim',
    exchange_order_id: null,
    reason_code: null,
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
    ...overrides,
  };
}

test('每行都有来源 / 策略归属 / 自动管理 / 保护状态四个字段', () => {
  const [row] = buildPositionViewRows({
    positions: [BASE_POSITION],
    protections: [protection()],
    attributions: [
      {
        position_id: BASE_POSITION.position_id,
        source: 'manual_sandbox',
        strategy_id: null,
        strategy_label: null,
        auto_managed: false,
      },
    ],
  });

  assert.equal(row.source, 'manual_sandbox');
  assert.equal(row.source_label, '手动模拟');
  assert.equal(row.strategy_known, false);
  assert.equal(row.strategy_label, UNKNOWN_STRATEGY_LABEL);
  assert.equal(row.auto_managed, false);
  assert.equal(row.auto_managed_label, '关');
  assert.equal(row.protection_status, 'local_only');
  assert.equal(row.protection_label, PROTECTION_STATUS_LABELS.local_only);
});

test('归属未知时明确标注，不会因为库内 ownership=strategy 就冒充策略归属', () => {
  const [row] = buildPositionViewRows({
    positions: [{ ...BASE_POSITION, ownership: 'strategy' }],
    protections: [],
  });
  assert.equal(row.strategy_known, false);
  assert.equal(row.strategy_label, UNKNOWN_STRATEGY_LABEL);
  assert.equal(row.auto_managed, false);
});

test('保护三态：exchange → confirmed，sandbox_sim → local_only，无 active → unknown', () => {
  assert.equal(
    assessProtectionStatus([protection({ confirmation_source: 'exchange' })]).status,
    'confirmed',
  );
  assert.equal(
    assessProtectionStatus([protection({ confirmation_source: 'sandbox_sim' })]).status,
    'local_only',
  );
  assert.equal(assessProtectionStatus([]).status, 'unknown');
  assert.equal(
    assessProtectionStatus([protection({ state: 'pending' })]).status,
    'unknown',
    'pending 不是已确认保护',
  );
  assert.equal(
    assessProtectionStatus([protection({ state: 'failed' })]).status,
    'unknown',
  );
});

test('unknown 的文案不含「已确认 / 安全 / 受保护」这类误导字样', () => {
  const label = PROTECTION_STATUS_LABELS.unknown;
  assert.ok(!label.includes('已确认'), label);
  assert.ok(!label.includes('安全'), label);
  assert.ok(!label.includes('受保护'), label);

  const [row] = buildPositionViewRows({
    positions: [BASE_POSITION],
    protections: [protection({ state: 'failed' })],
  });
  assert.equal(row.protection_status, 'unknown');
  assert.ok(!row.protection_label.includes('已确认'));
  assert.ok(!row.protection_detail.includes('已确认'));
  assert.ok(!row.protection_detail.includes('安全'));
});

test('confirmed 只在交易所回报来源时出现', () => {
  const confirmed = assessProtectionStatus([
    protection({ confirmation_source: 'exchange' }),
  ]);
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(confirmed.detail.includes('交易所确认'));
});
