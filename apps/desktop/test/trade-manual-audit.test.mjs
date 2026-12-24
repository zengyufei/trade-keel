/**
 * #208 手动交易入口 request_id 透传与审计（REQ-T2-14 遗留 G1）。
 *
 * 覆盖实现契约 v1 的 A-01…A-14：成功三入口事件形状、手动风控拒绝集合、
 * 非法 request_id 的 fail-closed、审计失败整体回滚、按 request_id 检索与重放、
 * 模式 / 账户隔离、无绕过写入口、宿主 `req_manual:<uuid v4>` 透传。
 *
 * 全部使用真实 `TradeRepository` + 真实 SQLite 测试库（`replay-helpers.mjs`），
 * 不使用假 DOM、不读真实凭证。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  MANUAL_RISK_REJECTION_REASON_CODES,
  ManualDesk,
  SandboxExecutor,
  TradeError,
  TradeRepository,
  isManualRiskRejection,
  manualRejectionReasonCode,
  parseTradeIntentCancelRequest,
  parseTradeIntentRequest,
  parseTradePositionCloseRequest,
  makeScope,
} from '../dist/trade/index.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeSession } from '../dist/main/trade-session.js';
import { DEFAULT_REPLAY_INSTRUMENT, DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';

const instrument = DEFAULT_REPLAY_INSTRUMENT;
const NOW = '2026-12-08T00:00:00Z';
const OPEN_GATE = Object.freeze({
  enabled: true, blocked: false, reason: 'open', domain_code: null, unlock_at_beijing: null,
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: NOW, offset_ms: '0' },
});

function op(name) {
  return { request_id: `req_manual:${name}` };
}

function buildDesk(repository, options = {}) {
  return new ManualDesk({
    repository,
    executor: options.executor ?? new SandboxExecutor(repository),
    scope: options.scope ?? DEFAULT_REPLAY_SCOPE,
    instruments: options.instruments ?? [instrument],
    now: options.now ?? (() => NOW),
    time_gate: options.gate ?? (() => OPEN_GATE),
  });
}

function marketOrder(orderId, overrides = {}) {
  return {
    client_order_id: orderId,
    instId: instrument.instId,
    side: 'buy',
    order_type: 'market',
    quantity: '0.010',
    reference_price: '100000.00',
    ...overrides,
  };
}

function eventsByRequest(repository, requestId, scope = DEFAULT_REPLAY_SCOPE) {
  return repository.listAuditEvents(scope, { request_id: requestId, limit: 100 });
}

function businessCounts(driver) {
  const tables = ['order_intents', 'orders', 'fills', 'positions', 'ledger_entries'];
  return Object.fromEntries(
    tables.map(table => [table, driver.get(`SELECT COUNT(*) AS count FROM ${table}`).count]),
  );
}

function auditCount(driver, where = '1 = 1', params = []) {
  return driver.get(`SELECT COUNT(*) AS count FROM audit_events WHERE ${where}`, params).count;
}

// ------------------------------------------------------------------ A-01

test('A-01 成功下单恰好 1 条 order_intent.submit，字段与 request_id_kind 正确', () => {
  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    const result = desk.submit(marketOrder('cli_manual_a01'), op('a01'));
    assert.equal(result.state, 'filled');
    assert.ok(result.position);

    const rows = eventsByRequest(repository, 'req_manual:a01');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.event_id, `order_intent.submit:${result.client_intent_id}`);
    assert.equal(row.action, 'order_intent.submit');
    assert.equal(row.actor, 'user');
    assert.equal(row.entity_type, 'order_intent');
    assert.equal(row.entity_id, result.client_intent_id, 'entity_id 必须等于 client_intent_id');
    assert.equal(row.request_id, 'req_manual:a01');
    assert.equal(row.occurred_at, NOW);
    assert.equal(row.reason_code, null);
    assert.equal(row.before_state, null);

    const after = JSON.parse(row.after_state);
    assert.equal(after.client_order_id, 'cli_manual_a01');
    assert.equal(after.inst_id, instrument.instId);
    assert.equal(after.side, 'buy');
    assert.equal(after.order_type, 'market');
    assert.equal(after.state, 'filled');
    assert.equal(after.filled_quantity, result.order.filled_quantity);
    assert.equal(after.intent_source, 'manual_sandbox');
    assert.equal(after.operation, 'submit');
    assert.deepEqual(after.position, {
      position_id: result.position.position_id,
      state: result.position.state,
      quantity: result.position.quantity,
    });

    const payload = JSON.parse(row.payload);
    assert.equal(payload.intent_source, 'manual_sandbox');
    assert.equal(payload.operation, 'submit');
    assert.equal(payload.request_id_kind, 'request');
    assert.equal(payload.reduce_only, false);
    assert.equal(payload.close_position, false);

    // 同一入口的 reduce-only 手动单：action 不变，operation='reduce'。
    const reduced = desk.submit(marketOrder('cli_manual_a01_reduce', {
      side: 'sell', quantity: '0.005', reduce_only: true,
    }), op('a01b'));
    assert.equal(reduced.state, 'filled');
    const reducedRows = eventsByRequest(repository, 'req_manual:a01b');
    assert.equal(reducedRows.length, 1);
    assert.equal(JSON.parse(reducedRows[0].after_state).operation, 'reduce');
    assert.equal(JSON.parse(reducedRows[0].payload).reduce_only, true);
    assert.equal(auditCount(driver), 2);
  });
});

// ------------------------------------------------------------------ A-02

test('A-02 成功撤单恰好 1 条 order.cancel，before/after 状态正确', () => {
  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    const submitted = desk.submit(marketOrder('cli_manual_a02', {
      order_type: 'limit', limit_price: '90000.00',
    }), op('a02-submit'));
    assert.equal(submitted.state, 'open');

    const canceled = desk.cancel(submitted.client_intent_id, op('a02-cancel'));
    assert.equal(canceled.state, 'canceled');

    const rows = eventsByRequest(repository, 'req_manual:a02-cancel');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.event_id, `order.cancel:${submitted.client_order_id}`);
    assert.equal(row.action, 'order.cancel');
    assert.equal(row.actor, 'user');
    assert.equal(row.entity_type, 'order');
    assert.equal(row.entity_id, submitted.client_order_id);
    assert.equal(row.request_id, 'req_manual:a02-cancel');
    assert.equal(row.occurred_at, NOW);
    assert.equal(row.reason_code, null);

    assert.deepEqual(JSON.parse(row.before_state), { state: 'open' });
    const after = JSON.parse(row.after_state);
    assert.equal(after.client_order_id, submitted.client_order_id);
    assert.equal(after.state, 'canceled');
    assert.equal(after.filled_quantity, '0.00000000');

    const payload = JSON.parse(row.payload);
    assert.equal(payload.intent_source, 'manual_sandbox');
    assert.equal(payload.operation, 'cancel');
    assert.equal(payload.client_intent_id, submitted.client_intent_id);
    assert.equal(payload.request_id_kind, 'request');
    assert.equal(auditCount(driver), 2, '下单 + 撤单各一条，不得重复');
  });
});

// ------------------------------------------------------------------ A-03

test('A-03 全平与比例减仓：operation=close / reduce，持仓快照正确，不产生撤单事件', () => {
  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    const opened = desk.submit(marketOrder('cli_manual_a03'), op('a03-open'));
    const closed = desk.closePosition({ position_id: opened.position.position_id }, op('a03-close'));
    assert.equal(closed.position.state, 'closed');

    const rows = eventsByRequest(repository, 'req_manual:a03-close');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.action, 'order_intent.submit');
    assert.equal(row.entity_id, closed.client_intent_id);
    assert.deepEqual(JSON.parse(row.before_state), {
      position_id: opened.position.position_id,
      state: 'open',
      quantity: '0.01000000',
    });
    const after = JSON.parse(row.after_state);
    assert.equal(after.operation, 'close');
    assert.equal(after.state, 'filled');
    assert.deepEqual(after.position, {
      position_id: opened.position.position_id,
      state: 'closed',
      quantity: '0.00000000',
    });
    const payload = JSON.parse(row.payload);
    assert.equal(payload.operation, 'close');
    assert.equal(payload.request_id_kind, 'request');
    assert.equal('fraction' in payload, false, '全平不得带 fraction');
    assert.equal(auditCount(driver, "action = 'order.cancel'"), 0, '平仓由 order_intent.submit 承载，不产生撤单事件');
  });

  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    const opened = desk.submit(marketOrder('cli_manual_a03_reduce', { quantity: '0.007' }), op('a03-open-r'));
    const reduced = desk.closePosition({ position_id: opened.position.position_id, fraction: '0.5' },
      op('a03-reduce'));
    assert.equal(reduced.fills[0].quantity, '0.00300000');

    const rows = eventsByRequest(repository, 'req_manual:a03-reduce');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.deepEqual(JSON.parse(row.before_state), {
      position_id: opened.position.position_id,
      state: 'open',
      quantity: '0.00700000',
    });
    const after = JSON.parse(row.after_state);
    assert.equal(after.operation, 'reduce');
    assert.deepEqual(after.position, {
      position_id: opened.position.position_id,
      state: 'closing',
      quantity: '0.00400000',
    });
    const payload = JSON.parse(row.payload);
    assert.equal(payload.operation, 'reduce');
    assert.equal(payload.fraction, '0.5', '比例减仓时 payload 带十进制字符串 fraction');
    assert.equal(auditCount(driver, "action = 'order.cancel'"), 0);
  });
});

// ------------------------------------------------------------------ A-04

const BLOCKED_GATE = Object.freeze({
  enabled: true, blocked: true, reason: 'daily_window', domain_code: 'time_window_blocked',
  unlock_at_beijing: '2026-12-17 05:15 +08:00',
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: '2026-12-16T21:00:00Z', offset_ms: '0' },
});
const UNKNOWN_GATE = Object.freeze({
  ...BLOCKED_GATE, reason: 'clock_unavailable', domain_code: null, unlock_at_beijing: null,
});

test('A-04 时间禁入拒绝：抛原错误 + 1 条 risk.reject，零业务行', () => {
  for (const [label, gate, reasonCode] of [
    ['time_window_blocked', BLOCKED_GATE, 'time_window_blocked'],
    ['unknown_state_reconcile_required', UNKNOWN_GATE, 'unknown_state_reconcile_required'],
  ]) {
    withReplayDatabase(({ repository, driver }) => {
      const desk = buildDesk(repository, { gate: () => gate });
      const requestId = `req_manual:a04-${label}`;
      assert.throws(() => desk.submit(marketOrder(`cli_manual_a04_${label}`), op(`a04-${label}`)),
        error => {
          assert.equal(error.code, 'trade_state_conflict');
          assert.equal(error.detail.reason_code, reasonCode);
          return true;
        });

      const rows = eventsByRequest(repository, requestId);
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.equal(row.event_id, `risk.reject:manual:${requestId}`);
      assert.equal(row.action, 'risk.reject');
      assert.equal(row.actor, 'user');
      assert.equal(row.entity_type, 'risk_state');
      assert.equal(row.entity_id, 'sandbox:acct_issue_42');
      assert.equal(row.request_id, requestId);
      assert.equal(row.reason_code, reasonCode);
      assert.equal(row.before_state, null, 'before_state 字段必须显式存在且为 null');
      assert.equal(row.after_state, null, 'after_state 字段必须显式存在且为 null');
      const payload = JSON.parse(row.payload);
      assert.equal(payload.intent_source, 'manual_sandbox');
      assert.equal(payload.operation, 'submit');
      assert.equal(payload.request_id_kind, 'request');
      assert.equal(payload.detail, '当前禁止新增风险', 'detail 只记固定短语');

      assert.deepEqual(businessCounts(driver), {
        order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
      });
      assert.equal(auditCount(driver), 1, '拒绝只写 1 条审计');
    });
  }
});

// ------------------------------------------------------------------ A-05

test('A-05 账户停机拒绝：risk_daily_stop / risk_weekly_stop / risk_drawdown_stop 各 1 条，零业务行', () => {
  for (const [flag, reasonCode] of [
    ['daily_stop', 'risk_daily_stop'],
    ['weekly_stop', 'risk_weekly_stop'],
    ['drawdown_stop', 'risk_drawdown_stop'],
  ]) {
    withReplayDatabase({ riskState: { halt_flags: flag } }, ({ repository, driver }) => {
      const desk = buildDesk(repository);
      assert.throws(() => desk.submit(marketOrder(`cli_manual_a05_${flag}`), op(`a05-${flag}`)),
        error => {
          assert.equal(error.code, 'trade_state_conflict');
          assert.equal(error.detail.reason_code, reasonCode);
          return true;
        });
      const rows = eventsByRequest(repository, `req_manual:a05-${flag}`);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].action, 'risk.reject');
      assert.equal(rows[0].reason_code, reasonCode);
      assert.equal(JSON.parse(rows[0].payload).request_id_kind, 'request');
      assert.deepEqual(businessCounts(driver), {
        order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
      });
    });
  }
});

// ------------------------------------------------------------------ A-06

const SOL_INSTRUMENT = { ...instrument, instId: 'SOL-USDT-SWAP', base_ccy: 'SOL' };

test('A-06 授权拒绝：product_unauthorized / short_not_supported 各 1 条 risk.reject，零业务行', () => {
  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository, { instruments: [SOL_INSTRUMENT] });
    assert.throws(() => desk.submit({
      ...marketOrder('cli_manual_a06_sol'), instId: SOL_INSTRUMENT.instId,
    }, op('a06-unauthorized')), { code: 'product_unauthorized' });
    const rows = eventsByRequest(repository, 'req_manual:a06-unauthorized');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'risk.reject');
    assert.equal(rows[0].reason_code, 'product_unauthorized');
    assert.equal(JSON.parse(rows[0].payload).detail, '目标产品未获准新增风险');
    assert.deepEqual(businessCounts(driver), {
      order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
    });
  });

  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    assert.throws(() => desk.submit(marketOrder('cli_manual_a06_short', { side: 'sell' }),
      op('a06-short')), { code: 'short_not_supported' });
    const rows = eventsByRequest(repository, 'req_manual:a06-short');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason_code, 'short_not_supported');
    assert.equal(JSON.parse(rows[0].payload).detail, '现货不支持做空');
    assert.deepEqual(businessCounts(driver), {
      order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
    });
  });
});

// ------------------------------------------------------------------ A-07

test('A-07 同币互斥：trade_position_conflict + 1 条 risk.reject，零新增业务行', () => {
  withReplayDatabase(({ repository, driver }) => {
    repository.upsertPosition(DEFAULT_REPLAY_SCOPE, {
      mode: DEFAULT_REPLAY_SCOPE.mode,
      account_id: DEFAULT_REPLAY_SCOPE.account_id,
      position_id: 'pos-strategy-a-btc',
      instId: instrument.instId,
      base_ccy: instrument.base_ccy,
      quote_ccy: instrument.quote_ccy,
      ownership: 'strategy',
      direction: 'long',
      state: 'open',
      quantity: '0.01000000',
      average_entry_price: '100000.00000000',
      realized_pnl: '0.00000000',
      margin: '1000.00000000',
      leverage: '1.00000000',
      opened_at: NOW,
      updated_at: NOW,
    });
    const desk = buildDesk(repository);
    const before = businessCounts(driver);
    assert.throws(() => desk.submit(marketOrder('cli_manual_a07'), op('a07')),
      { code: 'trade_position_conflict' });
    const rows = eventsByRequest(repository, 'req_manual:a07');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'risk.reject');
    assert.equal(rows[0].reason_code, 'trade_position_conflict');
    assert.deepEqual(businessCounts(driver), before, '冲突拒绝不得新增订单 / 持仓 / 账本');
  });
});

// ------------------------------------------------------------------ A-08

test('A-08 非风控拒绝不写审计：已成交撤单 / 持仓不存在 / 非法数量各 0 条', () => {
  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    const filled = desk.submit(marketOrder('cli_manual_a08_open'), op('a08-open'));
    const baselineAudits = auditCount(driver);
    assert.throws(() => desk.cancel(filled.client_intent_id, op('a08-cancel-filled')), error => {
      assert.equal(error.code, 'trade_state_conflict');
      assert.equal(error.detail.reason_code, undefined, '撤销已成交委托不带领域 reason_code');
      return true;
    });
    assert.equal(auditCount(driver), baselineAudits, '状态冲突不得写审计');
    assert.equal(auditCount(driver, "action = 'risk.reject'"), 0);
  });

  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    assert.throws(() => desk.closePosition({ position_id: 'pos_missing_a08' }, op('a08-close-missing')),
      { code: 'trade_entity_not_found' });
    assert.equal(auditCount(driver), 0, '实体缺失不得写审计');
    assert.deepEqual(businessCounts(driver), {
      order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
    });
  });

  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    assert.throws(() => desk.submit(marketOrder('cli_manual_a08_bad_qty', { quantity: '0' }), op('a08-bad-qty')),
      { code: 'trade_invalid_argument' });
    assert.equal(auditCount(driver), 0, '参数错误不得写审计');
    assert.deepEqual(businessCounts(driver), {
      order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
    });
  });
});

// ------------------------------------------------------------------ A-09

test('A-09 缺请求标识：三入口均 trade_invalid_argument {field:request_id}，零业务行零审计行', () => {
  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    const invalidOperations = [
      undefined, null, {}, { request_id: '   ' }, { request_id: 123 }, { request_id: null },
      { request_id: 'x'.repeat(129) }, 'req_manual:not-an-object',
    ];
    for (const operation of invalidOperations) {
      const label = JSON.stringify(operation) ?? String(operation);
      assert.throws(() => desk.submit(marketOrder('cli_manual_a09_submit'), operation), error => {
        assert.equal(error.code, 'trade_invalid_argument', `submit/${label}`);
        assert.equal(error.detail.field, 'request_id');
        return true;
      });
      assert.throws(() => desk.cancel('intent_a09_missing', operation), error => {
        assert.equal(error.code, 'trade_invalid_argument', `cancel/${label}`);
        assert.equal(error.detail.field, 'request_id');
        return true;
      });
      assert.throws(() => desk.closePosition({ position_id: 'pos_a09_missing' }, operation), error => {
        assert.equal(error.code, 'trade_invalid_argument', `closePosition/${label}`);
        assert.equal(error.detail.field, 'request_id');
        return true;
      });
    }
    assert.deepEqual(businessCounts(driver), {
      order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
    });
    assert.equal(auditCount(driver), 0, 'fail closed 先于读，不得写审计');
  });
});

// ------------------------------------------------------------------ A-10

test('A-10 审计失败整体回滚：submit / closePosition / cancel 均抛错且不留任何行', () => {
  function failingRepository(repository) {
    const failing = Object.create(repository);
    failing.appendAuditEvent = () => {
      throw new Error('injected audit failure');
    };
    return failing;
  }

  withReplayDatabase(({ repository, driver }) => {
    const failing = failingRepository(repository);
    const desk = buildDesk(failing, { executor: new SandboxExecutor(failing) });
    assert.throws(() => desk.submit(marketOrder('cli_manual_a10_submit'), op('a10-submit')),
      /injected audit failure/);
    assert.deepEqual(businessCounts(driver), {
      order_intents: 0, orders: 0, fills: 0, positions: 0, ledger_entries: 0,
    }, '订单 / 意图 / 成交 / 持仓 / 账本全部回滚');
    assert.equal(auditCount(driver), 0);
  });

  withReplayDatabase(({ repository, driver }) => {
    const healthy = buildDesk(repository);
    // 先挂未成交限价单（无持仓），再成交一笔市价单产生持仓；两笔都走正常审计。
    const pending = healthy.submit(marketOrder('cli_manual_a10_pending', {
      order_type: 'limit', limit_price: '90000.00',
    }), op('a10-pending'));
    assert.equal(pending.state, 'open');
    const opened = healthy.submit(marketOrder('cli_manual_a10_open'), op('a10-open'));
    assert.equal(opened.state, 'filled');
    const baselineBusiness = businessCounts(driver);
    const baselineAudits = auditCount(driver);

    const failing = failingRepository(repository);
    const desk = buildDesk(failing, { executor: new SandboxExecutor(failing) });
    assert.throws(() => desk.closePosition({ position_id: opened.position.position_id }, op('a10-close')),
      /injected audit failure/);
    assert.deepEqual(businessCounts(driver), baselineBusiness, '平仓业务写入全部回滚');
    assert.equal(auditCount(driver), baselineAudits, '不得留下无审计的平仓');
    assert.equal(repository.getPosition(DEFAULT_REPLAY_SCOPE, opened.position.position_id).state, 'open');

    const beforeCancelBusiness = businessCounts(driver);
    const beforeCancelAudits = auditCount(driver);
    assert.throws(() => desk.cancel(pending.client_intent_id, op('a10-cancel')), /injected audit failure/);
    assert.deepEqual(businessCounts(driver), beforeCancelBusiness, '撤单状态变更必须回滚');
    assert.equal(auditCount(driver), beforeCancelAudits);
    assert.equal(repository.getOrder(DEFAULT_REPLAY_SCOPE, pending.client_order_id).state, 'open');
  });
});

// ------------------------------------------------------------------ A-11

test('A-11 检索与重放：按 occurred_at ASC, rowid ASC；撤单链 before/after 相接', () => {
  withReplayDatabase(({ repository }) => {
    const lateDesk = buildDesk(repository, { now: () => '2026-12-08T00:05:00Z' });
    const earlyDesk = buildDesk(repository, { now: () => NOW });
    // 先写晚事件、后写早事件：检索结果必须按时间正序，而不是写入顺序。
    // 两个台账实例各自持有意图序号，这里显式给不同 client_intent_id，避免 event_id 幂等冲突。
    lateDesk.submit(marketOrder('cli_manual_a11_late', {
      client_intent_id: 'intent_manual_a11_late', order_type: 'limit', limit_price: '90000.00',
    }), op('a11-order'));
    earlyDesk.submit(marketOrder('cli_manual_a11_early', {
      client_intent_id: 'intent_manual_a11_early', order_type: 'limit', limit_price: '90000.00',
    }), op('a11-order'));
    const rows = eventsByRequest(repository, 'req_manual:a11-order');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.occurred_at), [NOW, '2026-12-08T00:05:00Z']);
    assert.deepEqual(rows.map(row => JSON.parse(row.payload).operation), ['submit', 'submit']);
    for (const row of rows) {
      assert.doesNotThrow(() => JSON.parse(row.after_state), '事件可 JSON 解析重放');
    }
  });

  withReplayDatabase(({ repository }) => {
    const desk = buildDesk(repository);
    const submitted = desk.submit(marketOrder('cli_manual_a11_chain', {
      order_type: 'limit', limit_price: '90000.00',
    }), op('a11-chain'));
    desk.cancel(submitted.client_intent_id, op('a11-chain'));
    const rows = eventsByRequest(repository, 'req_manual:a11-chain');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.action), ['order_intent.submit', 'order.cancel'],
      '同刻事件按追加序（rowid）返回');
    assert.equal(JSON.parse(rows[1].before_state).state, JSON.parse(rows[0].after_state).state,
      '撤单链 before_state 必须等于上一事件 after_state');
  });
});

// ------------------------------------------------------------------ A-12

test('A-12 隔离：sandbox:acct_A 的事件在 acct_B 不可见，跨作用域读取抛 trade_scope_violation', () => {
  withReplayDatabase(({ repository, driver }) => {
    const desk = buildDesk(repository);
    desk.submit(marketOrder('cli_manual_a12'), op('a12'));
    const scopeB = makeScope('sandbox', 'acct_208_b');
    const repositoryB = new TradeRepository(driver, scopeB);
    assert.deepEqual(repositoryB.listAuditEvents(scopeB, { request_id: 'req_manual:a12' }), []);
    assert.throws(() => repository.listAuditEvents(scopeB, { request_id: 'req_manual:a12' }),
      { code: 'trade_scope_violation' });
    assert.throws(() => repository.appendAuditEvent(scopeB, {
      event_id: 'evt-a12-cross', occurred_at: NOW, actor: 'user', action: 'risk.reject',
      entity_type: 'risk_state', entity_id: 'sandbox:acct_208_b', request_id: 'req_manual:a12-cross',
      before_state: null, after_state: null, reason_code: 'risk_daily_stop', payload: null,
    }), { code: 'trade_scope_violation' });
    assert.equal(auditCount(driver, 'account_id = ?', ['acct_208_b']), 0, '跨域写不得落库');
  });
});

// ------------------------------------------------------------------ A-13

test('A-13 无绕过：manual-audit.ts 无裸 SQL，审计只经 TradeRepository.appendAuditEvent', () => {
  const source = readFileSync(new URL('../src/trade/manual-audit.ts', import.meta.url), 'utf8');
  assert.ok(!/INSERT\s+INTO/i.test(source), '不得出现 INSERT INTO');
  assert.ok(!/audit_events/i.test(source), '不得直接拼审计表名');
  assert.ok(!/\bSELECT\b/.test(source), '不得出现裸 SQL 查询');
  assert.ok(!/\b(?:db|driver)\s*\.\s*(?:run|get|all|exec)\s*\(/.test(source), '不得直接调用 SQL 端口');
  assert.ok(source.includes('appendAuditEvent'), '写入必须经唯一强写入口');
  assert.ok(!/from\s+['"](?:electron|node:)/.test(source), '纯 TypeScript，不得 import Electron / Node');
});

// ------------------------------------------------------------------ A-14

test('A-14 宿主透传：三入口各生成唯一 req_manual:<…>，事件可按该 id 检索，IPC 载荷字段集合不变', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tk-208-a14-'));
  const filePath = join(directory, 'trade-keel.sqlite3');
  const bootstrap = new SqliteDriver({ filePath });
  bootstrap.open();
  migrateUp(bootstrap);
  bootstrap.close();

  const accountId = 'acct_208_session';
  const scope = makeScope('sandbox', accountId);
  const NOW_HOST = '2026-12-21T00:00:00Z';
  const generated = [];
  const session = new TradeSession({
    mode: 'sandbox',
    accountId,
    databaseFilePath: filePath,
    now: () => NOW_HOST,
    timeGateTickMs: 0,
    newRequestId: () => {
      const id = `req_manual:test-${generated.length + 1}`;
      generated.push(id);
      return id;
    },
  });
  let reader;
  try {
    const pending = session.submitIntent({
      mode: 'sandbox', account_id: accountId, inst_id: 'BTC-USDT', side: 'buy',
      order_type: 'limit', limit_price: '90000.00', quantity: '0.010',
    });
    assert.equal(pending.state, 'open');
    session.cancelIntent({ client_intent_id: pending.client_intent_id });

    const filled = session.submitIntent({
      mode: 'sandbox', account_id: accountId, inst_id: 'BTC-USDT', side: 'buy',
      order_type: 'market', quantity: '0.010',
    });
    assert.equal(filled.state, 'filled');
    const positionId = session.snapshot().positions.find(row => row.state !== 'closed')?.position_id;
    assert.ok(positionId, '成交后必须有持仓');
    session.closePosition({ position_id: positionId });

    assert.equal(generated.length, 4, '三个入口共 4 次调用，每次生成一个请求标识');
    assert.equal(new Set(generated).size, generated.length, '连续调用不得复用请求标识');
    for (const [index, id] of generated.entries()) {
      assert.match(id, /^req_manual:/, `第 ${index + 1} 个标识必须是 req_manual:<…>`);
    }
    assert.notEqual(generated[0], generated[1], '连续两次调用 id 不同');

    reader = new SqliteDriver({ filePath });
    reader.open();
    const repository = new TradeRepository(reader, scope);
    const expectations = [
      ['order_intent.submit', 'submit'],
      ['order.cancel', 'cancel'],
      ['order_intent.submit', 'submit'],
      ['order_intent.submit', 'close'],
    ];
    for (const [index, id] of generated.entries()) {
      const rows = repository.listAuditEvents(scope, { request_id: id });
      assert.equal(rows.length, 1, `${id} 必须恰好检索到 1 条事件`);
      assert.equal(rows[0].action, expectations[index][0]);
      assert.equal(JSON.parse(rows[0].payload).operation, expectations[index][1]);
      assert.equal(JSON.parse(rows[0].payload).request_id_kind, 'request');
    }
  } finally {
    reader?.close();
    session.close();
    rmSync(directory, { recursive: true, force: true });
  }

  // IPC 载荷与解析口径不变：`request_id` 不是载荷字段，字段集合与基线一致。
  const parsedIntent = parseTradeIntentRequest({
    mode: 'sandbox', account_id: 'acct_208_session', inst_id: 'BTC-USDT',
    side: 'buy', order_type: 'market', quantity: '0.010',
  });
  assert.equal(parsedIntent.ok, true);
  assert.deepEqual(Object.keys(parsedIntent.value).sort(),
    ['account_id', 'inst_id', 'limit_price', 'mode', 'order_type', 'quantity', 'side', 'slippage_rate'].sort());
  assert.equal(parseTradeIntentRequest({
    mode: 'sandbox', account_id: 'acct_208_session', inst_id: 'BTC-USDT',
    side: 'buy', order_type: 'market', quantity: '0.010', request_id: 'req_manual:x',
  }).ok, false, '载荷出现 request_id 仍按未知字段拒绝');
  assert.equal(parseTradeIntentCancelRequest({ client_intent_id: 'i1', request_id: 'x' }).ok, false);
  assert.equal(parseTradePositionCloseRequest({ position_id: 'p1', request_id: 'x' }).ok, false);

  // 手动入口在 demo 模式仍以 trade_mode_not_executable 拒绝，不产生审计。
  const demoDirectory = mkdtempSync(join(tmpdir(), 'tk-208-a14-demo-'));
  const demoFile = join(demoDirectory, 'trade-keel.sqlite3');
  const demoDriver = new SqliteDriver({ filePath: demoFile });
  demoDriver.open();
  migrateUp(demoDriver);
  demoDriver.close();
  const demoSession = new TradeSession({
    mode: 'demo', accountId: 'acct_208_demo', databaseFilePath: demoFile,
    now: () => NOW_HOST, timeGateTickMs: 0,
  });
  try {
    assert.throws(() => demoSession.submitIntent({
      mode: 'demo', account_id: 'acct_208_demo', inst_id: 'BTC-USDT', side: 'buy',
      order_type: 'market', quantity: '0.010',
    }), { code: 'trade_mode_not_executable' });
    const demoReader = new SqliteDriver({ filePath: demoFile });
    demoReader.open();
    try {
      const demoRepository = new TradeRepository(demoReader, makeScope('demo', 'acct_208_demo'));
      assert.deepEqual(demoRepository.listAuditEvents(makeScope('demo', 'acct_208_demo')), []);
    } finally {
      demoReader.close();
    }
  } finally {
    demoSession.close();
    rmSync(demoDirectory, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 纯函数判定

test('拒绝判定是 §5.4 显式集合：非集合内错误码一律不审计', () => {
  const codes = [
    'trade_invalid_argument', 'trade_invalid_decimal', 'trade_scope_violation',
    'trade_instrument_incomplete', 'trade_below_min_qty', 'trade_reduce_only_violation',
    'trade_fill_plan_mismatch', 'trade_entity_not_found', 'trade_duplicate_id',
    'trade_mode_not_executable', 'trade_transport_disabled',
  ];
  for (const code of codes) {
    const error = new TradeError(code, 'plain');
    assert.equal(isManualRiskRejection(error), false, `${code} 不属于手动风控拒绝`);
    assert.equal(manualRejectionReasonCode(error), null);
  }
  for (const code of ['product_unauthorized', 'short_not_supported', 'trade_position_conflict']) {
    const error = new TradeError(code, 'plain');
    assert.equal(manualRejectionReasonCode(error), code);
  }
  const stateConflict = new TradeError('trade_state_conflict', 'plain');
  assert.equal(isManualRiskRejection(stateConflict), false, '无 reason_code 的状态冲突不审计');
  assert.equal(manualRejectionReasonCode(new TradeError('trade_state_conflict', 'plain', {
    reason_code: 'risk_trend_stop',
  })), null, '集合外领域码不审计');
  for (const reason of MANUAL_RISK_REJECTION_REASON_CODES) {
    assert.equal(manualRejectionReasonCode(new TradeError('trade_state_conflict', 'plain', {
      reason_code: reason,
    })), reason);
  }
});
