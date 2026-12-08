/**
 * Issue #32 演示脚本：订单意图幂等与超时查单。
 *
 * 五个场景逐个跑一遍，输出**可复算**的 JSON 摘要：
 * - A 幂等：同一 client_intent_id 重复提交 → 同一意图、一张订单；
 * - B 超时对账：提交超时（回报丢失）→ 查单查成交 → 对账完成，不重发；
 * - C 延迟 + 重复回报：推进状态、重复回报去重、不二次记账；
 * - D 重启识别：关库重开 → 意图与已确认结果被认出，同一意图不重复下单；
 * - E 状态不明：占用保留、状态可解释，重复请求不补发。
 *
 * 全程只用本机 sandbox_sim 模拟，输出**不含任何凭证或敏感值**，
 * 只保留关联标识（client_intent_id / request_id / report_id）。
 *
 * 用法（在 apps/desktop 已 build 的前提下）：
 *   node output/issue-32/demo/run-demo.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..', '..', '..', 'apps', 'desktop');

const { SqliteDriver, migrateUp } = await import(
  path.join(desktopRoot, 'dist', 'storage', 'index.js')
);
const {
  OrderIntentManager,
  OrderIntentStore,
  SandboxExecutor,
  TradeRepository,
  makeClientIntentId,
  makeScope,
  summarizeIntentOccupancy,
} = await import(path.join(desktopRoot, 'dist', 'trade', 'index.js'));

const SCOPE = makeScope('sandbox', 'acct_alpha');
const ULID = '01HQZX9K7F3M2N8P4Q6R1S0T5V';
const INTENT_ID = makeClientIntentId(SCOPE, ULID);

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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue32-demo-'));

function openDb(filePath) {
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return driver;
}

function countRows(driver, table) {
  return driver.all(`SELECT * FROM ${table}`).length;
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

function makeInput(overrides = {}) {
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

function makeSubmitPort(executor, behavior) {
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
          fill_plan: [{ quantity: request.plan.quantity }],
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

const summary = {
  generated_by: 'output/issue-32/demo/run-demo.mjs',
  execution_mode: 'sandbox_sim（仅本机本地模拟，无交易所写请求）',
  correlation: {
    client_intent_id: INTENT_ID,
    request_id: 'req-alpha-0001',
    report_id: 'rpt-0001',
  },
  scenarios: {},
};

// ---------------------------------------------------------------- A 幂等
{
  const filePath = path.join(workDir, 'a-idempotent.sqlite3');
  const driver = openDb(filePath);
  const executor = new SandboxExecutor(new TradeRepository(driver, SCOPE));
  const port = makeSubmitPort(executor, 'accepted');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const first = manager.submit(makeInput());
  const second = manager.submit(makeInput());

  summary.scenarios.A_idempotent = {
    first_submit: { outcome: first.outcome, state: first.intent.state, port_called: first.port_called },
    second_submit: {
      outcome: second.outcome,
      reason_code: second.reason_code,
      state: second.intent.state,
      port_called: second.port_called,
    },
    submit_port_calls: port.calls.length,
    order_rows: countRows(driver, 'orders'),
    fill_rows: countRows(driver, 'fills'),
    ledger_rows: countRows(driver, 'ledger_entries'),
    intent_rows: countRows(driver, 'order_intents'),
  };
  driver.close();
}

// ------------------------------------------------------- B 超时查单查成交
{
  const filePath = path.join(workDir, 'b-timeout.sqlite3');
  const driver = openDb(filePath);
  const executor = new SandboxExecutor(new TradeRepository(driver, SCOPE));
  const port = makeSubmitPort(executor, 'timeout_after_fill');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const submitted = manager.submit(makeInput());
  const before = {
    orders: countRows(driver, 'orders'),
    fills: countRows(driver, 'fills'),
    ledger: countRows(driver, 'ledger_entries'),
  };
  const reconciled = manager.reconcile(INTENT_ID, '2026-12-07T00:00:20Z');

  summary.scenarios.B_timeout_reconcile = {
    after_timeout: {
      state: submitted.intent.state,
      reason_code: submitted.reason_code,
      occupied_risk: submitted.intent.occupied_risk,
      occupancy_retained: submitted.intent.occupancy_retained,
    },
    reconcile: {
      kind: reconciled.kind,
      state: reconciled.intent.state,
      order_state: reconciled.order_state,
      recorded_quantity: reconciled.recorded_quantity,
      resubmitted: reconciled.resubmitted,
    },
    submit_port_calls: port.calls.length,
    rows_before: before,
    rows_after: {
      orders: countRows(driver, 'orders'),
      fills: countRows(driver, 'fills'),
      ledger: countRows(driver, 'ledger_entries'),
    },
  };
  driver.close();
}

// ------------------------------------------------- C 延迟回报 + 重复回报
{
  const filePath = path.join(workDir, 'c-reports.sqlite3');
  const driver = openDb(filePath);
  const executor = new SandboxExecutor(new TradeRepository(driver, SCOPE));
  const port = makeSubmitPort(executor, 'timeout_after_fill');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  manager.submit(makeInput());
  const report = {
    client_intent_id: INTENT_ID,
    report_id: 'rpt-0001',
    request_id: 'req-alpha-0001',
    order_state: 'filled',
    filled_quantity: '3.00000000',
    occurred_at: '2026-12-07T00:00:18Z',
  };
  const applied = manager.applyReport(report);
  const duplicate = manager.applyReport(report);
  const late = { ...report, report_id: 'rpt-0000', order_state: 'partially_filled' };
  const lateOutcome = manager.applyReport(late);

  summary.scenarios.C_delayed_and_duplicate_reports = {
    delayed_report: {
      kind: applied.kind,
      changed: applied.changed,
      state: applied.intent.state,
    },
    duplicate_report: {
      kind: duplicate.kind,
      changed: duplicate.changed,
      state: duplicate.intent.state,
    },
    late_old_report: {
      kind: lateOutcome.kind,
      changed: lateOutcome.changed,
      state: lateOutcome.intent.state,
    },
    applied_report_count: manager.get(INTENT_ID).applied_report_count,
    fill_rows: countRows(driver, 'fills'),
    ledger_rows: countRows(driver, 'ledger_entries'),
    submit_port_calls: port.calls.length,
  };
  driver.close();
}

// ------------------------------------------------------------ D 重启识别
{
  const filePath = path.join(workDir, 'd-restart.sqlite3');
  let submittedAck;
  {
    const driver = openDb(filePath);
    const executor = new SandboxExecutor(new TradeRepository(driver, SCOPE));
    const port = makeSubmitPort(executor, 'accepted');
    const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });
    submittedAck = manager.submit(makeInput()).intent.submit_ack;
    driver.close();
  }

  const driver = openDb(filePath);
  const calls = [];
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), {
    submit: {
      submit(request) {
        calls.push(request);
        return {
          status: 'accepted',
          order_state: 'filled',
          filled_quantity: '3.00000000',
          exchange_order_id: null,
        };
      },
    },
  });
  const resumed = manager.resume(INTENT_ID);
  const again = manager.submit(makeInput());

  summary.scenarios.D_restart_recognition = {
    submit_ack_before_restart: submittedAck,
    resumed: {
      state: resumed.intent.state,
      confirmed: resumed.confirmed,
      needs_reconcile: resumed.needs_reconcile,
      order_state: resumed.order_state,
      recorded_quantity: resumed.recorded_quantity,
      submit_ack: resumed.intent.submit_ack,
    },
    submit_after_restart: {
      outcome: again.outcome,
      reason_code: again.reason_code,
      port_called: again.port_called,
    },
    submit_port_calls_after_restart: calls.length,
    order_rows: countRows(driver, 'orders'),
    fill_rows: countRows(driver, 'fills'),
    ledger_rows: countRows(driver, 'ledger_entries'),
  };
  driver.close();
}

// ------------------------------------------------------ E 状态不明占用保留
{
  const filePath = path.join(workDir, 'e-unknown.sqlite3');
  const driver = openDb(filePath);
  const executor = new SandboxExecutor(new TradeRepository(driver, SCOPE));
  const port = makeSubmitPort(executor, 'timeout_no_fill');
  const manager = new OrderIntentManager(new OrderIntentStore(driver, SCOPE), { submit: port });

  const submitted = manager.submit(makeInput());
  const reconciled = manager.reconcile(INTENT_ID, '2026-12-07T00:00:20Z');
  const again = manager.submit(makeInput());
  const occupancy = summarizeIntentOccupancy(manager.list());

  summary.scenarios.E_unknown_retains_occupancy = {
    after_timeout: {
      state: submitted.intent.state,
      reason_code: submitted.reason_code,
      occupied_risk: submitted.intent.occupied_risk,
    },
    reconcile: {
      kind: reconciled.kind,
      state: reconciled.intent.state,
      occupied_risk: reconciled.intent.occupied_risk,
      occupancy_retained: reconciled.intent.occupancy_retained,
      resubmitted: reconciled.resubmitted,
    },
    submit_again: {
      outcome: again.outcome,
      reason_code: again.reason_code,
      port_called: again.port_called,
    },
    occupancy_summary: {
      occupied_risk: occupancy.occupied_risk,
      unknown_intent_count: occupancy.unknown_intent_count,
      occupied_by_unknown_risk: occupancy.occupied_by_unknown_risk,
    },
    submit_port_calls: port.calls.length,
    order_rows: countRows(driver, 'orders'),
  };
  driver.close();
}

fs.rmSync(workDir, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
