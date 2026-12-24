/**
 * 手动模拟闭环（REQ-T2-02）：下单、撤单、减仓、平仓与一致性核对。
 *
 * 演练两条验收路径：
 * 1. 未成交后撤销：限价买不到 → 委托 open → 撤单 → canceled，无持仓、无账本、无资金占用；
 * 2. 成交后平仓：市价买入成交 → 持仓 + 账本 → 全平 → 持仓 closed、账本结转已实现盈亏。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ManualDesk,
  SandboxExecutor,
  TRADING_MODES,
  TradeRepository,
  makeScope,
} from '../dist/trade/index.js';
import { DEFAULT_REPLAY_INSTRUMENT, DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';

const instrument = DEFAULT_REPLAY_INSTRUMENT;

const OPEN_GATE = Object.freeze({
  enabled: true, blocked: false, reason: 'open', domain_code: null, unlock_at_beijing: null,
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: '2026-12-08T00:00:00Z', offset_ms: '0' },
});

function buildDesk(repository, scope = DEFAULT_REPLAY_SCOPE, gate = () => OPEN_GATE) {
  return new ManualDesk({
    repository,
    executor: new SandboxExecutor(repository),
    scope,
    instruments: [instrument],
    now: () => '2026-12-08T00:00:00Z',
    time_gate: gate,
  });
}

test('未成交后撤销：委托 open → canceled，且不产生持仓 / 账本 / 资金占用', () => {
  withReplayDatabase(({ repository }) => {
    const desk = buildDesk(repository);
    const submitted = desk.submit({
      client_order_id: 'cli_manual_unfilled_0001',
      instId: instrument.instId,
      side: 'buy',
      order_type: 'limit',
      limit_price: '90000.00',
      quantity: '0.010',
      reference_price: '100000.00',
    }, { request_id: 'req_manual:md01' });

    assert.equal(submitted.state, 'open');
    assert.equal(submitted.fills.length, 0);
    assert.equal(submitted.position, null);

    const canceled = desk.cancel(submitted.client_intent_id, { request_id: 'req_manual:md02' });
    assert.equal(canceled.state, 'canceled');
    assert.equal(canceled.order.filled_quantity, '0.00000000');

    const snapshot = desk.snapshot();
    assert.equal(snapshot.positions.length, 0, '未成交委托不得产生持仓');
    assert.equal(snapshot.ledger_entries.length, 0, '未成交委托不得产生账本条目');
    assert.equal(snapshot.reserved_margin, '0.00000000', '未成交委托不得占用资金');

    const report = desk.verifyConsistency();
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.equal(report.order_count, 1);
  });
});

test('成交后平仓：持仓、资金占用与账本逐项一致', () => {
  withReplayDatabase(({ repository }) => {
    const desk = buildDesk(repository);
    const opened = desk.submit({
      client_order_id: 'cli_manual_filled_0001',
      instId: instrument.instId,
      side: 'buy',
      order_type: 'market',
      quantity: '0.010',
      reference_price: '100000.00',
    }, { request_id: 'req_manual:md03' });

    assert.equal(opened.state, 'filled');
    assert.ok(opened.position, '成交后必须有持仓');
    assert.equal(opened.position.quantity, '0.01000000');
    assert.equal(opened.position.average_entry_price, '100000.00000000');
    assert.equal(opened.position.margin, '1000.00000000', '保证金 = 数量 × 均价 ÷ 杠杆');

    const afterOpen = desk.snapshot();
    assert.equal(afterOpen.reserved_margin, '1000.00000000');
    assert.ok(afterOpen.fee_total.startsWith('-'), '手续费在账本里记负');

    const closed = desk.closePosition({ position_id: opened.position.position_id }, { request_id: 'req_manual:md04' });
    assert.equal(closed.state, 'filled');
    const position = repository.getPosition(DEFAULT_REPLAY_SCOPE, opened.position.position_id);
    assert.equal(position.state, 'closed');
    assert.equal(position.quantity, '0.00000000');

    const afterClose = desk.snapshot();
    assert.equal(afterClose.reserved_margin, '0.00000000', '平仓后不得再占用资金');
    assert.equal(afterClose.positions.length, 1, '持仓行保留，状态为 closed');
    assert.equal(afterClose.positions[0].state, 'closed');

    const report = desk.verifyConsistency();
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.ok(report.checked.length >= 5);
  });
});

test('减仓比例向下取整，零头不显示为已卖出', () => {
  withReplayDatabase(({ repository }) => {
    const desk = buildDesk(repository);
    const opened = desk.submit({
      client_order_id: 'cli_manual_partial_0001',
      instId: instrument.instId,
      side: 'buy',
      order_type: 'market',
      quantity: '0.007',
      reference_price: '100000.00',
    }, { request_id: 'req_manual:md05' });

    const reduced = desk.closePosition({
      position_id: opened.position.position_id,
      fraction: '0.5',
    }, { request_id: 'req_manual:md06' });
    // 0.007 × 0.5 = 0.0035 → 向下取交易单位 0.003。
    assert.equal(reduced.fills[0].quantity, '0.00300000');
    const position = repository.getPosition(DEFAULT_REPLAY_SCOPE, opened.position.position_id);
    assert.equal(position.quantity, '0.00400000');
    assert.equal(position.state, 'closing');

    const report = desk.verifyConsistency();
    assert.equal(report.ok, true, JSON.stringify(report.issues));
  });
});

test('只有 sandbox 可执行：demo / live 一律 trade_mode_not_executable，不回退', () => {
  withReplayDatabase(({ driver }) => {
    for (const mode of TRADING_MODES.filter(value => value !== 'sandbox')) {
      const scope = makeScope(mode, 'acct_manual_guard');
      const repository = new TradeRepository(driver, scope);
      const desk = buildDesk(repository, scope);
      assert.throws(
        () =>
          desk.submit({
            client_order_id: `cli_${mode}_0001`,
            instId: instrument.instId,
            side: 'buy',
            order_type: 'market',
            quantity: '0.001',
            reference_price: '100000.00',
          }, { request_id: 'req_manual:md07' }),
        error => error.code === 'trade_mode_not_executable',
        `${mode} 不得静默回退到 sandbox`,
      );
      assert.equal(repository.listOrders(scope).length, 0);
    }
  });
});

test('手动单不并入非手动持仓：同品种已有策略仓时拒绝开仓', () => {
  withReplayDatabase(({ repository }) => {
    repository.upsertPosition(DEFAULT_REPLAY_SCOPE, {
      mode: DEFAULT_REPLAY_SCOPE.mode,
      account_id: DEFAULT_REPLAY_SCOPE.account_id,
      position_id: 'pos-strategy-a-btc',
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
      opened_at: '2026-12-07T00:00:00Z',
      updated_at: '2026-12-07T00:00:00Z',
    });

    const desk = buildDesk(repository);
    assert.throws(
      () =>
        desk.submit({
          client_order_id: 'cli_manual_conflict_0001',
          instId: instrument.instId,
          side: 'buy',
          order_type: 'market',
          quantity: '0.001',
          reference_price: '100000.00',
        }, { request_id: 'req_manual:md08' }),
      error => error.code === 'trade_position_conflict',
      '不得把手动单并入策略持仓',
    );
  });
});

test('撤单只能对未成交完的委托生效', () => {
  withReplayDatabase(({ repository }) => {
    const desk = buildDesk(repository);
    const filled = desk.submit({
      client_order_id: 'cli_manual_filled_0002',
      instId: instrument.instId,
      side: 'buy',
      order_type: 'market',
      quantity: '0.001',
      reference_price: '100000.00',
    }, { request_id: 'req_manual:md09' });
    assert.equal(filled.state, 'filled');
    assert.throws(
      () => desk.cancel(filled.client_intent_id, { request_id: 'req_manual:md10' }),
      error => error.code === 'trade_state_conflict',
    );
    assert.throws(
      () => desk.cancel('intent_sandbox_acct_issue_42_9999', { request_id: 'req_manual:md11' }),
      error => error.code === 'trade_entity_not_found',
    );
  });
});

// ================================================== #38 时间禁入

const BLOCKED_GATE = Object.freeze({
  enabled: true, blocked: true, reason: 'daily_window', domain_code: 'time_window_blocked',
  unlock_at_beijing: '2026-12-17 05:15 +08:00',
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: '2026-12-16T21:00:00Z', offset_ms: '0' },
});

test('#38 A4 门禁阻断新增风险：抛 trade_state_conflict + reason_code，零订单零账本', () => {
  withReplayDatabase(({ repository }) => {
    const desk = buildDesk(repository, DEFAULT_REPLAY_SCOPE, () => BLOCKED_GATE);
    assert.throws(() => desk.submit({
      client_order_id: 'cli_manual_gate_blocked', instId: instrument.instId, side: 'buy',
      order_type: 'market', quantity: '0.010', reference_price: '100000.00',
    }, { request_id: 'req_manual:md12' }), error => {
      assert.equal(error.code, 'trade_state_conflict');
      assert.equal(error.detail.reason_code, 'time_window_blocked');
      return true;
    });
    const snapshot = desk.snapshot();
    assert.deepEqual(snapshot.orders, []);
    assert.deepEqual(snapshot.positions, []);
    assert.deepEqual(snapshot.ledger_entries, []);
  });
});

test('#38 A4 降险 / 平仓 / 撤单不受门禁阻断', () => {
  withReplayDatabase(({ repository }) => {
    const openDesk = buildDesk(repository, DEFAULT_REPLAY_SCOPE);
    const blockedDesk = buildDesk(repository, DEFAULT_REPLAY_SCOPE, () => BLOCKED_GATE);
    const opened = openDesk.submit({
      client_order_id: 'cli_manual_gate_open', instId: instrument.instId, side: 'buy',
      order_type: 'market', quantity: '0.010', reference_price: '100000.00',
    }, { request_id: 'req_manual:md13' });
    assert.equal(opened.state, 'filled');
    assert.ok(opened.position);

    // reduce_only 提交不被阻断。
    const reduced = blockedDesk.submit({
      client_order_id: 'cli_manual_gate_reduce', instId: instrument.instId, side: 'sell',
      order_type: 'market', quantity: '0.005', reference_price: '100000.00', reduce_only: true,
    }, { request_id: 'req_manual:md14' });
    assert.equal(reduced.state, 'filled');

    // 平仓不被阻断。
    const closed = blockedDesk.closePosition({ position_id: opened.position.position_id }, { request_id: 'req_manual:md15' });
    assert.equal(closed.state, 'filled');
    assert.equal(closed.position.state, 'closed');

    // 撤单不被阻断：先用开放态挂一笔未成交入场单。
    const pending = openDesk.submit({
      client_order_id: 'cli_manual_gate_pending_cancel', instId: instrument.instId, side: 'buy',
      order_type: 'limit', limit_price: '90000.00', quantity: '0.010', reference_price: '100000.00',
    }, { request_id: 'req_manual:md16' });
    assert.equal(pending.state, 'open');
    assert.equal(blockedDesk.cancel(pending.client_intent_id, { request_id: 'req_manual:md17' }).state, 'canceled');
  });
});
