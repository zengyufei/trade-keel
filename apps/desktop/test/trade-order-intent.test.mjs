/**
 * 订单意图幂等与超时查单（REQ-T2-08；契约 §3、§6、§9.2）。
 *
 * 逐条对应 Issue #32 的四个验收条件：
 * - AC1 唯一客户端标识（作用域含模式 / 账户），重复请求对应同一意图而非新订单；
 * - AC2 提交超时 / 回报延迟 / 重复回报时只查单查成交并对账，不盲目重发；
 * - AC3 重启后识别已有意图及已确认结果，同一意图不重复下单 / 记账，状态不明时保持占用；
 * - AC4 持久化重启与失败注入覆盖上述场景，输出保留关联标识但不含敏感值。
 *
 * 全程只用本机 `sandbox_sim` 模拟：没有任何交易所写请求，
 * 断言里用 spy 通道计数证明这一点。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  Decimal,
  ORDER_INTENT_STATES,
  OrderIntentManager,
  OrderIntentStore,
  SandboxExecutor,
  TradeRepository,
  assertClientIntentId,
  assertIntentTransition,
  canTransitionIntent,
  createOrderIntentManager,
  findIntentTransitionPath,
  makeClientIntentId,
  makeClientOrderId,
  makeScope,
  parseClientIntentId,
  summarizeIntentOccupancy,
} from '../dist/trade/index.js';

const SCOPE = makeScope('sandbox', 'acct_alpha');
const DEMO_SCOPE = makeScope('demo', 'acct_alpha');

const INSTRUMENT = {
  instId: 'BTC-USDT',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  tick_size: '0.01',
  lot_size: '0.001',
  min_qty: '0.001',
  maker_fee_rate: '0.0002',
  taker_fee_rate: '0.0005',
};

const ULID = '01HQZX9K7F3M2N8P4Q6R1S0T5V';
const INTENT_ID = makeClientIntentId(SCOPE, ULID);

const tempDirs = [];

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function tempDbPath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-t32-intent-'));
  tempDirs.push(directory);
  return path.join(directory, 'trade-keel.sqlite3');
}

function openDb(filePath) {
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return driver;
}

/** spy 交易所通道：任何写请求都计数并抛错（证明沙盘路径不产生交易所写请求）。 */
function makeSpyTransport() {
  const calls = [];
  return {
    calls,
    name: 'spy',
    writable: false,
    async submitOrder(request) {
      calls.push(request);
      throw new Error('沙盘路径不应产生交易所写请求');
    },
    async cancelOrder(request) {
      calls.push(request);
      throw new Error('沙盘路径不应产生交易所写请求');
    },
  };
}

function makePlan(overrides = {}) {
  return {
    instId: INSTRUMENT.instId,
    side: 'buy',
    order_type: 'limit',
    limit_price: '100.00',
    quantity: '3',
    reduce_only: false,
    reserved_risk: '1.00000000',
    trigger_close_at: null,
    ...overrides,
  };
}

function makeSubmitInput(overrides = {}) {
  return {
    scope: SCOPE,
    client_intent_id: INTENT_ID,
    request_id: 'req-alpha-0001',
    source: 'sandbox_sim',
    strategy_version: 'strategy_a_v0.2',
    plan: makePlan(),
    now: '2026-12-07T00:00:05Z',
    ...overrides,
  };
}

/**
 * 提交端口替身：把「本地模拟撮合」和「回报是否丢失」分开控制。
 *
 * - `accepted`：撮合完成并把受理回报交回来；
 * - `timeout_after_fill`：撮合完成但**受理回报丢失**（订单已落库、状态未知）；
 * - `timeout_no_fill`：请求根本没到撮合（订单不落库、状态未知）。
 */
function makeSubmitPort(executor, behavior, fillQuantity) {
  const calls = [];
  return {
    calls,
    submit(request) {
      calls.push(request);
      if (behavior === 'timeout_no_fill') {
        return { status: 'timeout', detail: '模拟：请求未送达模拟撮合' };
      }
      const result = executor.execute({
        scope: request.scope,
        intent_id: request.client_intent_id,
        client_order_id: request.client_order_id,
        instrument: INSTRUMENT,
        request: {
          client_order_id: request.client_order_id,
          instId: request.plan.instId,
          side: request.plan.side,
          order_type: request.plan.order_type,
          limit_price: request.plan.limit_price ?? undefined,
          quantity: request.plan.quantity,
          reference_price: '99.50',
          slippage_rate: '0.001',
          matched_at: request.now,
          fill_plan: [{ quantity: fillQuantity ?? request.plan.quantity }],
        },
      });
      if (behavior === 'timeout_after_fill') {
        return { status: 'timeout', detail: '模拟：撮合完成但受理回报丢失' };
      }
      return {
        status: 'accepted',
        order_state: result.order.state,
        filled_quantity: result.order.filled_quantity,
        exchange_order_id: null,
      };
    },
  };
}

function countRows(driver, table) {
  return driver.all(`SELECT * FROM ${table}`).length;
}

// ============================================================ AC1 唯一标识

test('AC1 意图标识形态固定为 intent_<mode>_<account_id>_<ulid>，作用域含模式与账户', () => {
  assert.equal(INTENT_ID, `intent_sandbox_acct_alpha_${ULID}`);
  const parsed = parseClientIntentId(INTENT_ID);
  assert.equal(parsed.mode, 'sandbox');
  assert.equal(parsed.account_id, 'acct_alpha');
  assert.equal(parsed.suffix, ULID);
  assert.equal(makeClientOrderId(INTENT_ID), `ord_${ULID}`);

  // 账户号自身含下划线时仍按最后一个 `_` 唯一切分，不歧义。
  const underscored = makeClientIntentId(makeScope('sandbox', 'acct_a_b'), 'abcdef123456');
  assert.equal(parseClientIntentId(underscored).account_id, 'acct_a_b');

  // 同一后缀在不同模式 / 不同账户下是**不同**标识。
  assert.notEqual(INTENT_ID, makeClientIntentId(DEMO_SCOPE, ULID));
  assert.notEqual(INTENT_ID, makeClientIntentId(makeScope('sandbox', 'acct_beta'), ULID));
});

test('AC1 标识里的模式 / 账户与作用域不一致时按命名空间越界拒绝', () => {
  const driver = openDb(tempDbPath());
  const store = new OrderIntentStore(driver, SCOPE);
  const manager = new OrderIntentManager(store);

  const foreignMode = makeClientIntentId(DEMO_SCOPE, ULID);
  assert.throws(
    () => manager.submit(makeSubmitInput({ client_intent_id: foreignMode })),
    error => {
      assert.equal(error.code, 'trade_scope_violation');
      return true;
    },
  );

  const foreignAccount = makeClientIntentId(makeScope('sandbox', 'acct_beta'), ULID);
  assert.throws(
    () => manager.submit(makeSubmitInput({ client_intent_id: foreignAccount })),
    error => {
      assert.equal(error.code, 'trade_scope_violation');
      return true;
    },
  );

  // 合法标识在本作用域内通过。
  assert.doesNotThrow(() => assertClientIntentId(SCOPE, INTENT_ID));
  driver.close();
});

test('意图来源仅接受显式枚举，未知来源 fail closed', () => {
  const driver = openDb(tempDbPath());
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: makeSpyTransport() });
  assert.throws(() => manager.submit(makeSubmitInput({ source: 'unknown' })), { code: 'trade_invalid_argument' });
  driver.close();
});

test('AC1 重复提交同一 client_intent_id 返回既有意图，不新建订单也不重复记账', () => {
  const driver = openDb(tempDbPath());
  const transport = makeSpyTransport();
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
    transport,
  );
  const port = makeSubmitPort(executor, 'accepted');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const first = manager.submit(makeSubmitInput());
  assert.equal(first.outcome, 'created');
  assert.equal(first.port_called, true);
  assert.equal(first.intent.client_intent_id, INTENT_ID);
  assert.equal(first.intent.state, 'filled');
  assert.deepEqual(first.intent.history.slice(-2).map(entry => entry.state), ['submitted', 'filled']);
  assert.ok(!first.intent.history.some(entry => entry.state === 'partially_filled'));
  assert.equal(first.intent.request_id, 'req-alpha-0001');

  const ordersAfterFirst = countRows(driver, 'orders');
  const fillsAfterFirst = countRows(driver, 'fills');
  const ledgerAfterFirst = countRows(driver, 'ledger_entries');
  assert.equal(ordersAfterFirst, 1);
  assert.equal(fillsAfterFirst, 1);
  assert.equal(ledgerAfterFirst, 1);

  const second = manager.submit(makeSubmitInput());
  assert.equal(second.outcome, 'duplicate');
  assert.equal(second.reason_code, 'duplicate_intent');
  assert.equal(second.port_called, false, '重复请求不得再调用提交端口');
  assert.equal(second.intent.client_intent_id, INTENT_ID, '重复请求对应同一意图');
  assert.equal(second.intent.state, 'filled');
  assert.equal(second.plan_conflict, false);

  assert.equal(port.calls.length, 1, '提交端口只应被调用一次');
  assert.equal(countRows(driver, 'orders'), ordersAfterFirst);
  assert.equal(countRows(driver, 'fills'), fillsAfterFirst);
  assert.equal(countRows(driver, 'ledger_entries'), ledgerAfterFirst);
  assert.equal(manager.list().length, 1);
  assert.equal(transport.calls.length, 0, '本地模拟不得产生交易所写请求');

  driver.close();
});

test('AC1 同一标识但计划不同：仍然是同一意图，如实报冲突，不新建订单', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
  );
  const port = makeSubmitPort(executor, 'accepted');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  manager.submit(makeSubmitInput());
  const conflicting = manager.submit(
    makeSubmitInput({ plan: makePlan({ quantity: '5', reserved_risk: '2.00000000' }) }),
  );
  assert.equal(conflicting.outcome, 'duplicate');
  assert.equal(conflicting.plan_conflict, true);
  assert.equal(conflicting.intent.quantity, '3', '既有意图不被覆盖');
  assert.equal(countRows(driver, 'orders'), 1);
  assert.equal(port.calls.length, 1);
  driver.close();
});

// ================================================== AC2 超时只查单查成交

test('AC2 提交超时（回报丢失）：只查单查成交并对账，不重发，占用先保留', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
  );
  const port = makeSubmitPort(executor, 'timeout_after_fill');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const outcome = manager.submit(makeSubmitInput());
  assert.equal(outcome.intent.state, 'unknown');
  assert.equal(outcome.reason_code, 'unknown_state_reconcile_required');
  assert.equal(outcome.port_called, true);
  assert.equal(outcome.intent.occupied_risk, '1.00000000', '状态不明期间占用保留');
  assert.equal(outcome.intent.occupancy_retained, true);
  assert.ok(
    outcome.intent.history.some(entry => entry.state === 'unknown'),
    '历史里必须留下 unknown 这一步',
  );

  // 撮合已完成：订单与成交都在库里，只是回报丢了。
  assert.equal(countRows(driver, 'orders'), 1);
  assert.equal(countRows(driver, 'fills'), 1);

  const reconciled = manager.reconcile(INTENT_ID, '2026-12-07T00:00:20Z');
  assert.equal(reconciled.kind, 'reconciled');
  assert.equal(reconciled.intent.state, 'reconciled_filled');
  assert.equal(reconciled.order_state, 'filled');
  assert.equal(reconciled.recorded_quantity, '3.00000000');
  assert.equal(reconciled.resubmitted, false, '对账路径不得重发');
  assert.equal(port.calls.length, 1, '对账不得触发提交端口');

  // 对账只读：不产生任何新行，也不二次记账。
  assert.equal(countRows(driver, 'orders'), 1);
  assert.equal(countRows(driver, 'fills'), 1);
  assert.equal(countRows(driver, 'ledger_entries'), 1);
  driver.close();
});

test('#171 不可解析的受理成交量转 unknown 且不持久化 submit_ack', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(new TradeRepository(driver, SCOPE));
  const port = {
    submit(request) {
      const result = executor.execute({
        scope: request.scope,
        intent_id: request.client_intent_id,
        client_order_id: request.client_order_id,
        instrument: INSTRUMENT,
        request: {
          client_order_id: request.client_order_id,
          instId: request.plan.instId,
          side: request.plan.side,
          order_type: request.plan.order_type,
          limit_price: request.plan.limit_price ?? undefined,
          quantity: request.plan.quantity,
          reference_price: '99.50',
          slippage_rate: '0.001',
          matched_at: request.now,
          fill_plan: [{ quantity: request.plan.quantity }],
        },
      });
      return {
        status: 'accepted', order_state: result.order.state,
        filled_quantity: 'not-a-decimal', exchange_order_id: null,
      };
    },
  };
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const outcome = manager.submit(makeSubmitInput());
  assert.equal(outcome.intent.state, 'unknown');
  assert.equal(outcome.reason_code, 'unknown_state_reconcile_required');
  assert.equal(outcome.intent.submit_ack, undefined);
  const row = new OrderIntentStore(driver, SCOPE).find(INTENT_ID);
  assert.equal(JSON.parse(row.payload).submit_ack, undefined);
  assert.equal(outcome.intent.history.at(-1).note, '受理回报缺少一致的订单与成交证据');
  driver.close();
});

test('#171 恢复历史 payload 时丢弃不可解析的 submit_ack', () => {
  const driver = openDb(tempDbPath());
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), {
    submit: makeSubmitPort(new SandboxExecutor(new TradeRepository(driver, SCOPE)), 'accepted'),
  });
  manager.submit(makeSubmitInput());
  const row = new OrderIntentStore(driver, SCOPE).find(INTENT_ID);
  const payload = JSON.parse(row.payload);
  payload.submit_ack.filled_quantity = 'NaN';
  driver.run(
    'UPDATE order_intents SET payload = ? WHERE mode = ? AND account_id = ? AND client_intent_id = ?',
    [JSON.stringify(payload), SCOPE.mode, SCOPE.account_id, INTENT_ID],
  );

  assert.equal(manager.get(INTENT_ID).submit_ack, undefined);
  driver.close();
});

test('AC2 提交超时且查单查成交都没有结果：状态不明、占用保留，重复请求不补发', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
  );
  const port = makeSubmitPort(executor, 'timeout_no_fill');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const outcome = manager.submit(makeSubmitInput());
  assert.equal(outcome.intent.state, 'unknown');
  assert.equal(outcome.intent.occupied_risk, '1.00000000');

  const reconciled = manager.reconcile(INTENT_ID, '2026-12-07T00:00:20Z');
  assert.equal(reconciled.kind, 'unresolved');
  assert.equal(reconciled.intent.state, 'unknown', '状态不明就是不明，不许臆断');
  assert.equal(reconciled.intent.occupied_risk, '1.00000000', '状态不明时占用保留');
  assert.equal(reconciled.intent.occupancy_retained, true);
  assert.equal(reconciled.resubmitted, false);
  assert.equal(countRows(driver, 'orders'), 0);

  // 关键：超时之后再提交同一标识 → 命中既有意图，**不新建订单**。
  const again = manager.submit(makeSubmitInput());
  assert.equal(again.outcome, 'duplicate');
  assert.equal(again.reason_code, 'duplicate_intent');
  assert.equal(again.port_called, false);
  assert.equal(port.calls.length, 1, '超时订单不得重发');
  assert.equal(countRows(driver, 'orders'), 0);

  const summary = summarizeIntentOccupancy(manager.list());
  assert.equal(summary.occupied_risk, '1.00000000');
  assert.equal(summary.unknown_intent_count, 1);
  assert.equal(summary.occupied_by_unknown_risk, '1.00000000');
  driver.close();
});

test('AC2 延迟回报推进意图状态，重复回报不二次记账，迟到回报不倒退', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
  );
  const port = makeSubmitPort(executor, 'timeout_after_fill');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  manager.submit(makeSubmitInput());
  const report = {
    client_intent_id: INTENT_ID,
    report_id: 'rpt-0001',
    request_id: 'req-alpha-0001',
    order_state: 'filled',
    filled_quantity: '3.00000000',
    occurred_at: '2026-12-07T00:00:18Z',
  };

  const applied = manager.applyReport(report);
  assert.equal(applied.kind, 'applied');
  assert.equal(applied.changed, true);
  assert.equal(applied.intent.state, 'reconciled_filled');

  const duplicate = manager.applyReport(report);
  assert.equal(duplicate.kind, 'duplicate_report', '同一回报标识只处理一次');
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.intent.state, 'reconciled_filled');
  assert.equal(duplicate.intent.applied_report_count, 1);

  // 回报只推进意图状态，不写订单 / 成交 / 账本。
  assert.equal(countRows(driver, 'orders'), 1);
  assert.equal(countRows(driver, 'fills'), 1);
  assert.equal(countRows(driver, 'ledger_entries'), 1);

  // 另一条迟到的旧回报（声称部分成交）不得把已对账的结论拉回去。
  const late = { ...report, report_id: 'rpt-0000', order_state: 'partially_filled' };
  const lateOutcome = manager.applyReport(late);
  assert.equal(lateOutcome.changed, false);
  assert.equal(lateOutcome.intent.state, 'reconciled_filled');
  assert.equal(lateOutcome.intent.applied_report_count, 2);
  assert.equal(countRows(driver, 'fills'), 1);
  driver.close();
});

test('AC2 意图已终结后到达的成交回报不得复活意图（状态不倒退）', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
  );
  const port = makeSubmitPort(executor, 'accepted');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  manager.submit(makeSubmitInput());
  assert.equal(manager.get(INTENT_ID).state, 'filled');

  const late = {
    client_intent_id: INTENT_ID,
    report_id: 'rpt-late',
    request_id: 'req-alpha-0001',
    order_state: 'partially_filled',
    filled_quantity: '1.00000000',
    occurred_at: '2026-12-07T00:00:30Z',
  };
  const outcome = manager.applyReport(late);
  assert.equal(outcome.changed, false);
  assert.equal(outcome.intent.state, 'filled');
  assert.equal(countRows(driver, 'fills'), 1);
  driver.close();
});

test('AC2 提交端口抛错按失败注入处理：意图转 unknown、占用保留', () => {
  const driver = openDb(tempDbPath());
  const calls = [];
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), {
    submit: {
      submit(request) {
        calls.push(request);
        throw new Error('模拟：撮合进程在受理回报前崩溃');
      },
    },
  });

  const outcome = manager.submit(makeSubmitInput());
  assert.equal(outcome.intent.state, 'unknown');
  assert.equal(outcome.reason_code, 'unknown_state_reconcile_required');
  assert.equal(outcome.intent.occupied_risk, '1.00000000');
  assert.equal(calls.length, 1);

  const reconciled = manager.reconcile(INTENT_ID, '2026-12-07T00:00:20Z');
  assert.equal(reconciled.kind, 'unresolved');
  assert.equal(reconciled.intent.state, 'unknown');
  assert.equal(reconciled.resubmitted, false);
  driver.close();
});

test('AC2 没有落库证据的成交回报不能确认订单或释放占用', t => {
  const driver = openDb(tempDbPath());
  t.after(() => driver.close());
  const port = makeSubmitPort(null, 'timeout_no_fill');
  const manager = createOrderIntentManager(driver, SCOPE, port);
  manager.submit(makeSubmitInput());
  const result = manager.applyReport({
    client_intent_id: INTENT_ID,
    report_id: 'rpt-missing-evidence',
    request_id: 'req-alpha-0001',
    order_state: 'filled',
    filled_quantity: '3.00000000',
    occurred_at: '2026-12-07T00:00:18Z',
  });
  assert.equal(result.intent.state, 'unknown');
  assert.equal(result.intent.occupied_risk, '1.00000000');
  assert.equal(manager.resume(INTENT_ID).confirmed, false);
  assert.equal(port.calls.length, 1);
});

for (const path of ['submitted', 'acknowledged']) {
  const evidenceCases = ['missing', 'inconsistent', 'overfilled', 'consistent'];
  if (path === 'submitted') {
    evidenceCases.push('state_mismatch', 'quantity_mismatch');
  }
  for (const evidence of evidenceCases) {
    test(`§6 ${path} → filled 按落库证据裁决：${evidence}`, t => {
      const driver = openDb(tempDbPath());
      t.after(() => driver.close());
      const repository = new TradeRepository(driver, SCOPE);
      const executor = new SandboxExecutor(repository);
      const port = makeSubmitPort(executor, 'accepted', evidence === 'inconsistent' ? '2' : '3');
      const manager = createOrderIntentManager(driver, SCOPE, {
        submit(request) {
          if (path === 'acknowledged') {
            return makeSubmitPort(executor, 'accepted').submit({
              ...request,
              plan: { ...request.plan, limit_price: '99.00' },
            });
          }
          if (evidence !== 'missing') {
            port.submit(request);
            if (evidence === 'inconsistent' || evidence === 'overfilled') {
              const order = repository.getOrder(SCOPE, request.client_order_id);
              repository.updateOrder(SCOPE, {
                ...order, state: 'filled', filled_quantity: evidence === 'overfilled' ? '4.00000000' : '3.00000000',
              });
            }
          }
          return {
            status: 'accepted', order_state: evidence === 'state_mismatch' ? 'partially_filled' : 'filled',
            filled_quantity: evidence === 'overfilled' ? '4.00000000' :
              evidence === 'quantity_mismatch' ? '2.00000000' : '3.00000000',
            exchange_order_id: null,
          };
        },
      });
      const submitted = manager.submit(makeSubmitInput());
      if (path === 'acknowledged') {
        assert.equal(submitted.intent.state, 'acknowledged');
        const order = repository.getOrder(SCOPE, submitted.intent.client_order_id);
        if (evidence !== 'missing') {
          const fillQuantity = evidence === 'overfilled' ? '4.00000000' :
            evidence === 'consistent' ? '3.00000000' : '2.00000000';
          repository.appendFill(SCOPE, {
            ...SCOPE, fill_id: 'fill-local-test', client_order_id: order.client_order_id,
            instId: order.instId, side: order.side, quantity: fillQuantity, price: '100.00000000',
            notional: `${fillQuantity[0]}00.00000000`,
            fee_rate: '0.00000000', fee_amount: '0.00000000', fee_currency: 'USDT',
            liquidity: 'taker', filled_at: '2026-12-07T00:00:06Z',
          });
        }
        repository.updateOrder(SCOPE, {
          ...order, state: 'filled', filled_quantity: evidence === 'overfilled' ? '4.00000000' : '3.00000000',
        });
        const report = {
          client_intent_id: INTENT_ID, report_id: 'rpt-evidence', request_id: 'req-alpha-0001',
          order_state: 'filled', filled_quantity: evidence === 'overfilled' ? '4.00000000' : '3.00000000',
          occurred_at: '2026-12-07T00:00:08Z',
        };
        const before = manager.resume(INTENT_ID).recorded_quantity;
        const ledgerBefore = countRows(driver, 'ledger_entries');
        const reported = manager.applyReport(report);
        assert.equal(reported.intent.state, evidence === 'consistent' ? 'filled' : 'acknowledged');
        const expectedAck = { order_state: 'open', filled_quantity: '0.00000000', exchange_order_id: null };
        assert.deepEqual(submitted.intent.submit_ack, expectedAck);
        assert.deepEqual(reported.intent.submit_ack, expectedAck);
        const again = manager.applyReport(report);
        assert.equal(again.kind, evidence === 'consistent' ? 'duplicate_report' : 'awaiting_evidence');
        assert.equal(again.intent.applied_report_count, evidence === 'consistent' ? 1 : 0);
        assert.equal(manager.resume(INTENT_ID).recorded_quantity, before);
        assert.equal(countRows(driver, 'ledger_entries'), ledgerBefore);
      } else if (evidence !== 'consistent') {
        assert.equal(submitted.intent.state, 'unknown');
        assert.equal(submitted.reason_code, 'unknown_state_reconcile_required');
        assert.equal(submitted.intent.submit_ack, undefined);
        const row = new OrderIntentStore(driver, SCOPE).find(INTENT_ID);
        assert.equal(Object.hasOwn(JSON.parse(row.payload), 'submit_ack'), false);
      }
      const result = manager.resume(INTENT_ID);
      assert.equal(result.confirmed, evidence === 'consistent');
      assert.equal(result.intent.occupied_risk, evidence === 'consistent' ? '0.00000000' : '1.00000000');
      assert.equal(result.intent.history.some(entry => entry.state === 'partially_filled'), false);
      if (evidence === 'consistent') {
        assert.deepEqual(result.intent.history.slice(-2).map(entry => entry.state), [path, 'filled']);
      } else {
        assert.match(result.intent.history.at(-1).note, /证据/);
        if (path === 'submitted') {
          assert.equal(result.needs_reconcile, true);
          assert.equal(result.intent.reason_code, 'unknown_state_reconcile_required');
        }
      }
    });
  }
}

test('AC3 部分成交只交接已成交敞口，未成交余量重启后仍占用', t => {
  const filePath = tempDbPath();
  const firstDriver = openDb(filePath);
  t.after(() => firstDriver.close());
  const repository = new TradeRepository(firstDriver, SCOPE);
  const port = makeSubmitPort(new SandboxExecutor(repository), 'accepted', '1');
  const manager = createOrderIntentManager(firstDriver, SCOPE, port);
  const submitted = manager.submit(makeSubmitInput({ plan: makePlan({ reserved_risk: '3.00000000' }) }));

  assert.equal(submitted.intent.state, 'partially_filled');
  assert.equal(repository.getOrder(SCOPE, submitted.intent.client_order_id).filled_quantity, '1.00000000');
  assert.equal(repository.findPositionByInstrument(SCOPE, INSTRUMENT.instId, 'strategy').quantity, '1.00000000');
  firstDriver.close();

  const restartedDriver = openDb(filePath);
  t.after(() => restartedDriver.close());
  const restarted = createOrderIntentManager(restartedDriver, SCOPE);
  const resumed = restarted.resume(INTENT_ID);
  assert.equal(resumed.intent.state, 'partially_filled');
  assert.equal(resumed.intent.occupied_risk, '2.00000000');
  assert.equal(resumed.intent.occupancy_retained, true);
  assert.equal(resumed.intent.exposure_handover, true);
  const occupied = summarizeIntentOccupancy(restarted.list()).occupied_risk;
  assert.equal(occupied, '2.00000000');
  assert.equal(Decimal.parse(occupied).add(Decimal.parse('1.00000000')).toString(), '3.00000000');
  assert.equal(port.calls.length, 1);
});

test('AC3 提交调用前已落库标记，订单落库后回报处理被中断也能重启对账', t => {
  const filePath = tempDbPath();
  const driver = openDb(filePath);
  t.after(() => driver.close());
  const port = makeSubmitPort(new SandboxExecutor(new TradeRepository(driver, SCOPE)), 'accepted');
  let stateBeforeExecution;
  const manager = createOrderIntentManager(driver, SCOPE, {
    submit(request) {
      stateBeforeExecution = manager.get(INTENT_ID).state;
      const ack = port.submit(request);
      driver.close();
      return ack;
    },
  });

  assert.throws(() => manager.submit(makeSubmitInput()));
  assert.equal(stateBeforeExecution, 'submitted');

  const restartedDriver = openDb(filePath);
  t.after(() => restartedDriver.close());
  const restarted = createOrderIntentManager(restartedDriver, SCOPE, port);
  const pending = restarted.resume(INTENT_ID);
  assert.equal(pending.needs_reconcile, true);
  assert.equal(pending.intent.occupied_risk, '1.00000000');
  assert.equal(pending.recorded_quantity, '3.00000000');
  assert.equal(restarted.submit(makeSubmitInput()).port_called, false);
  assert.equal(restarted.reconcile(INTENT_ID, '2026-12-07T00:00:20Z').kind, 'reconciled');
  assert.equal(restarted.resume(INTENT_ID).confirmed, true);
  assert.equal(port.calls.length, 1);
  assert.equal(countRows(restartedDriver, 'orders'), 1);
  assert.equal(countRows(restartedDriver, 'fills'), 1);
  assert.equal(countRows(restartedDriver, 'ledger_entries'), 1);
});

test('AC3 余量金额只在最终向上取整，证据不符保留占用，终结对清才释放', t => {
  const driver = openDb(tempDbPath());
  t.after(() => driver.close());
  const repository = new TradeRepository(driver, SCOPE);
  const port = makeSubmitPort(new SandboxExecutor(repository), 'timeout_after_fill', '2');
  const manager = createOrderIntentManager(driver, SCOPE, port);
  const { intent } = manager.submit(makeSubmitInput());
  const order = repository.getOrder(SCOPE, intent.client_order_id);
  assert.equal(manager.reconcile(INTENT_ID, '2026-12-07T00:00:10Z').intent.occupied_risk, '0.33333334');

  repository.updateOrder(SCOPE, { ...order, state: 'canceled', filled_quantity: '2.00100000' });
  const incomplete = manager.reconcile(INTENT_ID, '2026-12-07T00:00:11Z');
  assert.equal(incomplete.kind, 'unresolved');
  assert.equal(incomplete.intent.occupied_risk, '0.33333334');
  assert.equal(incomplete.intent.exposure_handover, true);

  repository.updateOrder(SCOPE, { ...order, state: 'canceled' });
  const terminal = manager.reconcile(INTENT_ID, '2026-12-07T00:00:12Z');
  assert.equal(terminal.kind, 'reconciled');
  assert.equal(terminal.intent.occupied_risk, '0.00000000');
  assert.equal(terminal.intent.occupancy_retained, false);
  assert.equal(terminal.intent.exposure_handover, true);
  assert.equal(countRows(driver, 'fills'), 1);
  assert.equal(countRows(driver, 'ledger_entries'), 1);
  assert.equal(port.calls.length, 1);
});

test('P2 明确区分调用提交端口和实际订单，落库拒单经对账返回拒单原因', t => {
  const driver = openDb(tempDbPath());
  t.after(() => driver.close());
  const rejected = createOrderIntentManager(driver, SCOPE, {
    submit: () => ({ status: 'rejected', reason_code: null }),
  }).submit(makeSubmitInput());
  assert.equal(rejected.port_called, true);
  assert.equal(rejected.reason_code, 'exchange_rejected');
  assert.equal(countRows(driver, 'orders'), 0);

  const repository = new TradeRepository(driver, SCOPE);
  const port = makeSubmitPort(new SandboxExecutor(repository), 'timeout_after_fill');
  const manager = createOrderIntentManager(driver, SCOPE, port);
  const intentId = makeClientIntentId(SCOPE, `${ULID.slice(0, -1)}W`);
  const { intent } = manager.submit(makeSubmitInput({
    client_intent_id: intentId,
    plan: makePlan({ limit_price: '99.00' }),
  }));
  const order = repository.getOrder(SCOPE, intent.client_order_id);
  repository.updateOrder(SCOPE, { ...order, state: 'rejected' });
  const result = manager.reconcile(intentId, '2026-12-07T00:00:10Z');
  assert.equal(result.intent.state, 'reconciled_canceled');
  assert.equal(result.intent.reason_code, 'exchange_rejected');
  assert.equal(result.intent.occupied_risk, '0.00000000');
  assert.equal(port.calls.length, 1);
});

// ================================================== AC3 重启识别

test('AC3 重启后识别已有意图及已确认结果；同一意图不重复下单也不重复记账', t => {
  const filePath = tempDbPath();
  const expectedAck = { order_state: 'filled', filled_quantity: '3', exchange_order_id: 'local-test-order' };
  const report = {
    client_intent_id: INTENT_ID, report_id: 'rpt-restart-filled', request_id: 'req-alpha-0001',
    order_state: 'filled', filled_quantity: '3', occurred_at: '2026-12-07T00:00:06Z',
  };
  const syntheticRaw = 'synthetic-unstructured-submit-packet';
  {
    const driver = openDb(filePath);
    const repository = new TradeRepository(driver, SCOPE);
    const executor = new SandboxExecutor(repository);
    const port = makeSubmitPort(executor, 'accepted');
    const store = new OrderIntentStore(driver, SCOPE);
    const manager = new OrderIntentManager(store, {
      submit: {
        submit(request) {
          const ack = port.submit(request);
          const order = repository.getOrder(SCOPE, request.client_order_id);
          repository.updateOrder(SCOPE, { ...order, exchange_order_id: expectedAck.exchange_order_id });
          return { ...ack, filled_quantity: '3', exchange_order_id: null, raw: syntheticRaw };
        },
      },
    });
    try {
      const outcome = manager.submit(makeSubmitInput());
      assert.equal(outcome.intent.state, 'filled');
      assert.equal(outcome.intent.history.at(-1).note, '提交回报核对通过');
      assert.deepEqual(outcome.intent.submit_ack, expectedAck);
      const applied = manager.applyReport(report);
      assert.equal(applied.kind, 'applied');
      assert.equal(applied.intent.applied_report_count, 1);
      const row = store.find(INTENT_ID);
      assert.deepEqual(JSON.parse(row.payload).submit_ack, expectedAck);
      assert.equal(row.payload.includes(syntheticRaw), false);
    } finally {
      driver.close();
    }
  }

  // 重启：重新打开同一个库文件。
  const driver = openDb(filePath);
  t.after(() => driver.close());
  const calls = [];
  const store = new OrderIntentStore(driver, SCOPE);
  const manager = new OrderIntentManager(store, {
    submit: {
      submit(request) {
        calls.push(request);
        return { status: 'accepted', order_state: 'filled', filled_quantity: '3', exchange_order_id: null };
      },
    },
  });

  const resumed = manager.resume(INTENT_ID);
  assert.equal(resumed.intent.client_intent_id, INTENT_ID);
  assert.equal(resumed.intent.state, 'filled');
  assert.equal(resumed.confirmed, true);
  assert.equal(resumed.needs_reconcile, false);
  assert.equal(resumed.order_state, 'filled');
  assert.equal(resumed.recorded_quantity, '3.00000000');
  assert.deepEqual(resumed.intent.submit_ack, expectedAck);

  const beforeReplay = store.find(INTENT_ID);
  const replayed = manager.applyReport({ ...report, order_state: 'canceled', filled_quantity: '0' });
  assert.equal(replayed.kind, 'duplicate_report');
  assert.equal(replayed.changed, false);
  assert.deepEqual(replayed.intent.submit_ack, expectedAck);
  assert.deepEqual(store.find(INTENT_ID), beforeReplay);

  // 同一意图再提交一次 → 命中既有意图。
  const again = manager.submit(makeSubmitInput());
  assert.equal(again.outcome, 'duplicate');
  assert.equal(again.port_called, false);
  assert.equal(calls.length, 0, '重启后不得再次提交');
  assert.equal(countRows(driver, 'orders'), 1);
  assert.equal(countRows(driver, 'fills'), 1);
  assert.equal(countRows(driver, 'ledger_entries'), 1);
});

test('AC3 重启后状态不明的意图被识别为待对账，继续走查单查成交而不是重发', () => {
  const filePath = tempDbPath();
  {
    const driver = openDb(filePath);
    const executor = new SandboxExecutor(
      new TradeRepository(driver, SCOPE),
    );
    const port = makeSubmitPort(executor, 'timeout_after_fill');
    const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });
    manager.submit(makeSubmitInput());
    driver.close();
  }

  const driver = openDb(filePath);
  const calls = [];
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), {
    submit: {
      submit(request) {
        calls.push(request);
        return { status: 'accepted', order_state: 'filled', filled_quantity: '3', exchange_order_id: null };
      },
    },
  });

  const resumed = manager.resume(INTENT_ID);
  assert.equal(resumed.intent.state, 'unknown');
  assert.equal(resumed.confirmed, false);
  assert.equal(resumed.needs_reconcile, true);
  assert.equal(resumed.intent.occupied_risk, '1.00000000', '状态不明时占用保留');
  assert.equal(resumed.order_state, 'filled');
  assert.equal(resumed.recorded_quantity, '3.00000000');

  const reconciled = manager.reconcile(INTENT_ID, '2026-12-07T00:01:00Z');
  assert.equal(reconciled.kind, 'reconciled');
  assert.equal(reconciled.intent.state, 'reconciled_filled');
  assert.equal(reconciled.resubmitted, false);
  assert.equal(calls.length, 0, '对账不得触发提交');
  assert.equal(countRows(driver, 'orders'), 1);
  assert.equal(countRows(driver, 'fills'), 1);
  assert.equal(countRows(driver, 'ledger_entries'), 1);
  driver.close();
});

// ============================================ 隔离与状态机口径

test('REQ-G-04 模式隔离：demo 作用域看不到 sandbox 的意图，反之亦然', () => {
  const driver = openDb(tempDbPath());
  const sandboxCalls = [];
  const demoCalls = [];

  const sandboxManager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), {
    submit: {
      submit(request) {
        sandboxCalls.push(request);
        return { status: 'timeout', detail: '模拟' };
      },
    },
  });
  const demoManager = new OrderIntentManager(new OrderIntentStore(driver, DEMO_SCOPE), {
    submit: {
      submit(request) {
        demoCalls.push(request);
        return { status: 'timeout', detail: '模拟' };
      },
    },
  });

  sandboxManager.submit(makeSubmitInput());
  demoManager.submit(
    makeSubmitInput({
      scope: DEMO_SCOPE,
      client_intent_id: makeClientIntentId(DEMO_SCOPE, ULID),
    }),
  );

  assert.equal(sandboxManager.list().length, 1);
  assert.equal(demoManager.list().length, 1);
  assert.equal(sandboxManager.list()[0].client_intent_id, INTENT_ID);
  assert.equal(demoManager.list()[0].client_intent_id, makeClientIntentId(DEMO_SCOPE, ULID));
  assert.equal(sandboxCalls.length, 1);
  assert.equal(demoCalls.length, 1);

  // 两个作用域的意图行在库里是**两行**（主键含 mode / account_id）。
  assert.equal(countRows(driver, 'order_intents'), 2);
  driver.close();
});

test('REQ-G-04 非 sandbox 模式不执行本地撮合，确定性拒绝后意图终结', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, DEMO_SCOPE),
  );
  const executorPort = makeSubmitPort(executor, 'accepted');
  let portError;
  const port = {
    submit(request) {
      try {
        return executorPort.submit(request);
      } catch (error) {
        portError = error;
        throw error;
      }
    },
  };
  const manager = new OrderIntentManager(new OrderIntentStore(driver, DEMO_SCOPE), { submit: port });

  const intentId = makeClientIntentId(DEMO_SCOPE, ULID);
  let thrownError;
  assert.throws(
    () => manager.submit(makeSubmitInput({ scope: DEMO_SCOPE, client_intent_id: intentId })),
    error => {
      thrownError = error;
      return error.code === 'trade_mode_not_executable';
    },
  );
  assert.equal(thrownError.code, 'trade_mode_not_executable');
  assert.notEqual(thrownError, portError);
  assert.equal(thrownError.message, portError.message);
  assert.equal(thrownError.detail.termination_recorded, true);
  assert.equal(thrownError.detail.mode, DEMO_SCOPE.mode);
  assert.deepEqual(portError.detail, { mode: DEMO_SCOPE.mode });
  const rejected = manager.get(intentId);
  assert.equal(rejected.state, 'canceled');
  assert.equal(rejected.reason_code, null);
  assert.deepEqual(rejected.history.slice(-2).map(entry => entry.state), ['cancel_pending', 'canceled']);
  assert.equal(rejected.history.at(-1).reason_code, null);
  assert.match(rejected.history.at(-1).note, /模式不可执行.*无订单在途/);
  assert.equal(manager.list('submitted').length, 0);
  assert.equal(manager.list('canceled').length, 1);
  const historyCount = rejected.history.length;
  const duplicate = manager.submit(makeSubmitInput({ scope: DEMO_SCOPE, client_intent_id: intentId }));
  assert.equal(duplicate.outcome, 'duplicate');
  assert.equal(duplicate.port_called, false);
  assert.equal(duplicate.intent.state, 'canceled');
  assert.equal(duplicate.intent.history.length, historyCount);
  assert.equal(manager.list().length, 1);
  assert.equal(countRows(driver, 'orders'), 0);
  driver.close();
});

test('#170 终结迁移失败时仍优先抛出 trade_mode_not_executable', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(new TradeRepository(driver, DEMO_SCOPE));
  const executorPort = makeSubmitPort(executor, 'accepted');
  let portError;
  const port = {
    submit(request) {
      try {
        return executorPort.submit(request);
      } catch (error) {
        portError = error;
        throw error;
      }
    },
  };
  const manager = new OrderIntentManager(new OrderIntentStore(driver, DEMO_SCOPE), { submit: port });
  const advance = manager.advance.bind(manager);
  const intentId = makeClientIntentId(DEMO_SCOPE, ULID);
  let terminationWrites = 0;
  let thrownError;
  manager.advance = (...args) => {
    if (args[1] === 'cancel_pending' || args[1] === 'canceled') {
      terminationWrites += 1;
      if (args[1] === 'canceled') throw new Error('injected transition failure');
    }
    return advance(...args);
  };

  assert.throws(
    () => manager.submit(makeSubmitInput({ scope: DEMO_SCOPE, client_intent_id: intentId })),
    error => {
      thrownError = error;
      return error.code === 'trade_mode_not_executable';
    },
  );
  assert.notEqual(thrownError, portError);
  assert.equal(thrownError.message, portError.message);
  assert.equal(thrownError.detail.termination_recorded, false);
  assert.equal(thrownError.detail.intent_state, 'submitted');
  assert.equal(thrownError.detail.mode, DEMO_SCOPE.mode);
  assert.deepEqual(portError.detail, { mode: DEMO_SCOPE.mode });
  assert.doesNotMatch(JSON.stringify(thrownError.detail), /injected transition failure/);
  assert.equal(terminationWrites, 1);
  const failed = manager.get(intentId);
  assert.equal(failed.state, 'submitted');
  assert.equal(failed.history.some(entry => entry.state === 'cancel_pending'), false);
  driver.close();
});

test('#170 存储层终结写失败时 intent_state 读取真实库状态', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(new TradeRepository(driver, DEMO_SCOPE));
  const port = makeSubmitPort(executor, 'accepted');
  const store = new OrderIntentStore(driver, DEMO_SCOPE);
  const manager = new OrderIntentManager(store, { submit: port });
  const update = store.update.bind(store);
  const intentId = makeClientIntentId(DEMO_SCOPE, ULID);
  let thrownError;
  store.update = row => {
    if (row.state === 'canceled') throw new Error('injected storage write failure');
    return update(row);
  };

  assert.throws(
    () => manager.submit(makeSubmitInput({ scope: DEMO_SCOPE, client_intent_id: intentId })),
    error => {
      thrownError = error;
      return error.code === 'trade_mode_not_executable';
    },
  );
  assert.equal(thrownError.detail.termination_recorded, false);
  assert.equal(thrownError.detail.intent_state, store.find(intentId).state);
  assert.equal(thrownError.detail.intent_state, 'submitted');
  assert.doesNotMatch(JSON.stringify(thrownError.detail), /injected storage write failure/);
  driver.close();
});

test('#170 终结状态读取失败时不伪造 intent_state 且稳定错误码不变', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(new TradeRepository(driver, DEMO_SCOPE));
  const port = makeSubmitPort(executor, 'accepted');
  const store = new OrderIntentStore(driver, DEMO_SCOPE);
  const manager = new OrderIntentManager(store, { submit: port });
  const find = store.find.bind(store);
  const advance = manager.advance.bind(manager);
  const intentId = makeClientIntentId(DEMO_SCOPE, ULID);
  let failStateRead = false;
  let thrownError;
  store.find = clientIntentId => {
    const row = find(clientIntentId);
    if (failStateRead && row?.state === 'submitted') throw new Error('injected state read failure');
    return row;
  };
  manager.advance = (...args) => {
    if (args[1] === 'canceled') {
      failStateRead = true;
      throw new Error('injected transition failure');
    }
    return advance(...args);
  };

  assert.throws(
    () => manager.submit(makeSubmitInput({ scope: DEMO_SCOPE, client_intent_id: intentId })),
    error => {
      thrownError = error;
      return error.code === 'trade_mode_not_executable';
    },
  );
  assert.equal(thrownError.detail.termination_recorded, false);
  assert.equal(Object.hasOwn(thrownError.detail, 'intent_state'), false);
  assert.doesNotMatch(JSON.stringify(thrownError.detail), /injected state read failure/);
  failStateRead = false;
  assert.equal(manager.get(intentId).state, 'submitted');
  driver.close();
});

// ================================================== #180 受理回报 rejected 原子终结

test('#180 受理回报 rejected 单次 advance 直达 canceled：历史保留两步且只写库一次', t => {
  const driver = openDb(tempDbPath());
  t.after(() => driver.close());
  const store = new OrderIntentStore(driver, SCOPE);
  const update = store.update.bind(store);
  const terminationWrites = [];
  store.update = row => {
    if (row.state === 'cancel_pending' || row.state === 'canceled') {
      terminationWrites.push(row.state);
    }
    return update(row);
  };
  let portCalls = 0;
  const manager = new OrderIntentManager(store, {
    submit: {
      submit: () => {
        portCalls += 1;
        return { status: 'rejected', reason_code: null };
      },
    },
  });
  const advance = manager.advance.bind(manager);
  const advanceTargets = [];
  manager.advance = (...args) => {
    advanceTargets.push(args[1]);
    return advance(...args);
  };

  const result = manager.submit(makeSubmitInput());
  assert.equal(result.outcome, 'created');
  assert.equal(result.port_called, true);
  assert.equal(result.reason_code, 'exchange_rejected');
  assert.equal(portCalls, 1);
  assert.equal(result.intent.state, 'canceled');
  assert.equal(result.intent.reason_code, 'exchange_rejected');
  // 历史仍按 §6 迁移路径逐条追加两步。
  assert.deepEqual(result.intent.history.slice(-2).map(entry => entry.state), [
    'cancel_pending',
    'canceled',
  ]);
  assert.deepEqual(result.intent.history.slice(-2).map(entry => entry.reason_code), [
    'exchange_rejected',
    'exchange_rejected',
  ]);
  assert.match(result.intent.history.at(-1).note, /提交被拒/);
  // 单次 advance、一次写库：不存在「先写 cancel_pending 再写 canceled」的中间窗口。
  assert.deepEqual(advanceTargets, ['awaiting_submit', 'submitted', 'canceled']);
  assert.deepEqual(terminationWrites, ['canceled']);
  assert.equal(result.intent.occupied_risk, '0.00000000');
  assert.equal(result.intent.occupancy_retained, false);
  assert.equal(countRows(driver, 'orders'), 0);
  assert.equal(manager.list('cancel_pending').length, 0);
  assert.equal(manager.list('canceled').length, 1);
});

test('#180 受理回报 rejected 终结写失败时意图保持 submitted，不留 cancel_pending 悬挂', t => {
  const driver = openDb(tempDbPath());
  t.after(() => driver.close());
  const store = new OrderIntentStore(driver, SCOPE);
  const update = store.update.bind(store);
  const terminationAttempts = [];
  store.update = row => {
    if (row.state === 'cancel_pending' || row.state === 'canceled') {
      terminationAttempts.push(row.state);
    }
    if (row.state === 'canceled') {
      throw new Error('injected storage write failure');
    }
    return update(row);
  };
  const manager = new OrderIntentManager(store, {
    submit: { submit: () => ({ status: 'rejected', reason_code: null }) },
  });

  assert.throws(
    () => manager.submit(makeSubmitInput()),
    /injected storage write failure/,
  );
  // 只尝试过一次终结写，且写失败后没有任何中间态残留。
  assert.deepEqual(terminationAttempts, ['canceled']);
  const failed = manager.get(INTENT_ID);
  assert.equal(failed.state, 'submitted');
  assert.equal(failed.history.some(entry => entry.state === 'cancel_pending'), false);
  assert.equal(failed.history.some(entry => entry.state === 'canceled'), false);
  assert.equal(manager.list('cancel_pending').length, 0);
  assert.equal(countRows(driver, 'orders'), 0);
});

test('#180 原子终结后重复提交仍幂等：不重发、不重复终结、不追加历史', t => {
  const driver = openDb(tempDbPath());
  t.after(() => driver.close());
  let portCalls = 0;
  const manager = createOrderIntentManager(driver, SCOPE, {
    submit: () => {
      portCalls += 1;
      return { status: 'rejected', reason_code: null };
    },
  });

  const first = manager.submit(makeSubmitInput());
  assert.equal(first.intent.state, 'canceled');
  const historyCount = first.intent.history.length;
  const duplicate = manager.submit(makeSubmitInput());
  assert.equal(duplicate.outcome, 'duplicate');
  assert.equal(duplicate.port_called, false);
  assert.equal(duplicate.reason_code, 'duplicate_intent');
  assert.equal(duplicate.intent.state, 'canceled');
  assert.equal(duplicate.intent.reason_code, 'exchange_rejected');
  assert.equal(duplicate.intent.history.length, historyCount);
  assert.equal(portCalls, 1);
  assert.equal(countRows(driver, 'order_intents'), 1);
  assert.equal(countRows(driver, 'orders'), 0);
});

test('契约 §6 意图状态机：合法迁移成立，非法迁移与状态倒退被拒', () => {
  assert.deepEqual([...ORDER_INTENT_STATES].sort(), [
    'acknowledged',
    'awaiting_submit',
    'cancel_pending',
    'canceled',
    'draft',
    'expired',
    'filled',
    'partially_filled',
    'position_managed',
    'reconciled_canceled',
    'reconciled_filled',
    'reconciled_partial',
    'risk_rejected',
    'submitted',
    'unknown',
  ]);

  assert.equal(canTransitionIntent('draft', 'awaiting_submit'), true);
  assert.equal(canTransitionIntent('awaiting_submit', 'submitted'), true);
  assert.equal(canTransitionIntent('submitted', 'acknowledged'), true);
  assert.equal(canTransitionIntent('submitted', 'filled'), true);
  assert.equal(canTransitionIntent('submitted', 'partially_filled'), false);
  assert.equal(canTransitionIntent('acknowledged', 'filled'), true);
  assert.equal(canTransitionIntent('acknowledged', 'partially_filled'), true);
  assert.equal(canTransitionIntent('partially_filled', 'filled'), true);
  assert.equal(canTransitionIntent('filled', 'position_managed'), true);
  assert.equal(canTransitionIntent('submitted', 'unknown'), true);
  assert.equal(canTransitionIntent('unknown', 'reconciled_filled'), true);
  assert.equal(canTransitionIntent('unknown', 'reconciled_canceled'), true);
  assert.equal(canTransitionIntent('unknown', 'reconciled_partial'), true);
  assert.equal(canTransitionIntent('awaiting_submit', 'cancel_pending'), true);
  assert.equal(canTransitionIntent('cancel_pending', 'canceled'), true);
  assert.equal(canTransitionIntent('draft', 'risk_rejected'), true);

  // 状态不明不许悄悄过期（否则占用会被无声释放）；终态不许复活。
  assert.equal(canTransitionIntent('unknown', 'expired'), false);
  assert.equal(canTransitionIntent('filled', 'partially_filled'), false);
  assert.equal(canTransitionIntent('canceled', 'filled'), false);
  assert.equal(canTransitionIntent('expired', 'awaiting_submit'), false);

  assert.throws(
    () => assertIntentTransition('filled', 'partially_filled'),
    error => {
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );

  // 迁移路径唯一可复算。
  assert.deepEqual(findIntentTransitionPath('awaiting_submit', 'filled'), [
    'awaiting_submit',
    'submitted',
    'filled',
  ]);
  assert.deepEqual(findIntentTransitionPath('submitted', 'canceled'), [
    'submitted',
    'cancel_pending',
    'canceled',
  ]);
  assert.equal(findIntentTransitionPath('filled', 'partially_filled'), null);
});

test('契约 §6 触发收盘到提交 ≥ 30 秒：意图作废，不提交也不补单', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
  );
  const port = makeSubmitPort(executor, 'accepted');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const plan = makePlan({ trigger_close_at: '2026-12-07T00:00:00Z' });

  const inWindow = manager.submit(
    makeSubmitInput({ plan, now: '2026-12-07T00:00:29Z' }),
  );
  assert.equal(inWindow.outcome, 'created');
  assert.equal(inWindow.port_called, true);
  assert.equal(port.calls.length, 1);

  const lateId = makeClientIntentId(SCOPE, '01HQZX9K7F3M2N8P4Q6R1S0T5W');
  const expired = manager.submit(
    makeSubmitInput({
      client_intent_id: lateId,
      plan,
      now: '2026-12-07T00:00:30Z',
    }),
  );
  assert.equal(expired.intent.state, 'expired');
  assert.equal(expired.reason_code, 'intent_expired');
  assert.equal(expired.port_called, false);
  assert.equal(port.calls.length, 1, '超时不提交');
  assert.equal(countRows(driver, 'orders'), 1);
  driver.close();
});

test('AC4 意图明细只存白名单字段：保留关联标识，不含任何敏感值', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(
    new TradeRepository(driver, SCOPE),
  );
  const port = makeSubmitPort(executor, 'accepted');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  manager.submit(makeSubmitInput());

  const row = driver.get(
    'SELECT payload FROM order_intents WHERE mode = ? AND account_id = ? AND client_intent_id = ?',
    [SCOPE.mode, SCOPE.account_id, INTENT_ID],
  );
  const payload = JSON.parse(row.payload);

  // 字段白名单：一个不多、一个不少。
  assert.deepEqual(Object.keys(payload).sort(), [
    'applied_reports',
    'client_order_id',
    'deadline_at',
    'history',
    'instId',
    'limit_price',
    'order_type',
    'quantity',
    'reconciled_order',
    'reduce_only',
    'request_id',
    'reserved_risk',
    'side',
    'source',
    'strategy_version',
    'submit_ack',
    'trigger_close_at',
  ]);
  assert.deepEqual(payload.submit_ack, {
    order_state: 'filled', filled_quantity: '3.00000000', exchange_order_id: null,
  });

  // 关联标识在（排障时对得上）。
  assert.equal(payload.request_id, 'req-alpha-0001');
  assert.equal(payload.client_order_id, `ord_${ULID}`);
  assert.equal(manager.get(INTENT_ID).client_intent_id, INTENT_ID);

  // 敏感值不在：凭证、代理认证、绝对路径都不许进 payload。
  const serialized = row.payload;
  assert.equal(/api[_-]?key|passphrase|secret|token|cookie/i.test(serialized), false);
  assert.equal(serialized.includes('/Users/'), false);
  assert.equal(serialized.includes('http://'), false);
  assert.equal(serialized.includes('https://'), false);
  driver.close();
});

test('AC4 失败注入与持久化重启下的证据保留关联标识、可复算', () => {
  const filePath = tempDbPath();
  {
    const driver = openDb(filePath);
    const executor = new SandboxExecutor(
      new TradeRepository(driver, SCOPE),
    );
    const port = makeSubmitPort(executor, 'timeout_after_fill');
    const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });
    manager.submit(makeSubmitInput());
    driver.close();
  }

  const driver = openDb(filePath);
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE));
  const first = manager.resume(INTENT_ID);
  const second = manager.resume(INTENT_ID);

  // 同一份证据读两次结果一致（没有内部生成的时间戳 / 随机量）。
  assert.deepEqual(first, second);
  assert.equal(first.intent.request_id, 'req-alpha-0001');
  assert.equal(first.intent.client_intent_id, INTENT_ID);
  assert.equal(first.intent.history.length > 0, true);
  driver.close();
});

test('#30 复用入口：createOrderIntentManager 一个对象完成生成标识、提交与查询', () => {
  const driver = openDb(tempDbPath());
  const executor = new SandboxExecutor(new TradeRepository(driver, SCOPE));
  const port = makeSubmitPort(executor, 'accepted');
  const manager = createOrderIntentManager(driver, SCOPE, port);

  // 主进程自己生成 ULID，只调领域入口拼标识（不自己拼字符串）。
  const intentId = makeClientIntentId(SCOPE, ULID);
  const submitted = manager.submit(makeSubmitInput({ client_intent_id: intentId }));
  assert.equal(submitted.outcome, 'created');
  assert.equal(submitted.intent.state, 'filled');

  // 查询入口：按 client_intent_id 取回状态与已确认结果。
  const resumed = manager.resume(intentId);
  assert.equal(resumed.intent.state, 'filled');
  assert.equal(resumed.confirmed, true);
  assert.equal(resumed.needs_reconcile, false);
  assert.equal(resumed.recorded_quantity, '3.00000000');
  assert.equal(resumed.intent.occupied_risk, '0.00000000');
  assert.equal(resumed.intent.exposure_handover, true);

  // 重复提交仍命中同一意图（#30 的超时/重复回报路径直接复用）。
  const again = manager.submit(makeSubmitInput({ client_intent_id: intentId }));
  assert.equal(again.outcome, 'duplicate');
  assert.equal(again.port_called, false);
  assert.equal(port.calls.length, 1);
  driver.close();
});

test('时间入参非法时拒绝，不让 30 秒提交窗口被无声跳过', () => {
  const driver = openDb(tempDbPath());
  const calls = [];
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), {
    submit: {
      submit(request) {
        calls.push(request);
        return { status: 'timeout', detail: '模拟' };
      },
    },
  });

  assert.throws(
    () => manager.submit(makeSubmitInput({ now: '不是时间' })),
    error => {
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );
  assert.equal(calls.length, 0, '非法时间不得进入提交');
  assert.equal(countRows(driver, 'order_intents'), 0);

  // 触发收盘时间非法时同样拒绝。
  assert.throws(
    () =>
      manager.submit(
        makeSubmitInput({ plan: makePlan({ trigger_close_at: 'not-a-timestamp' }) }),
      ),
    error => {
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );
  driver.close();
});
