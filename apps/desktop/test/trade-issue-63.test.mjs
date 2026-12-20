import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppExplicitQuit, onAppBeforeQuit } from '../dist/main/explicit-quit.js';
import { TradeSession, demoCancelTimeoutFactsFor } from '../dist/main/trade-session.js';
import { buildLocalDemoDataset, LOCAL_DEMO_ORDER_ID } from '../dist/main/demo-sync-fixture.js';
import { FakeDemoReadOnlyQueryPort } from '../dist/trade/demo-sync.js';
import { ManualDesk } from '../dist/trade/manual-desk.js';
import { SandboxExecutor } from '../dist/trade/sandbox-executor.js';
import { DisabledExchangeTransport, FakeDemoTransport } from '../dist/trade/transport.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';

const NOW = '2026-12-20T00:00:00.000Z';
const SCOPE = { mode: 'demo', account_id: 'acct_demo_issue63' };
const ORDER_ID = 'ord_demo_timeout_0063';
const FACTS = [{ scope: SCOPE, action: 'cancel', issued: true, result: 'timeout', client_order_id: ORDER_ID }];
const FULL_SYNC = ['queryOrders', 'queryFills', 'queryPositions', 'queryAccountReport'];
const EXIT_READS = ['queryOrders', 'queryFills', ...FULL_SYNC];

function openSession(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue63-'));
  const file = path.join(dir, 'trade.sqlite3');
  const driver = new SqliteDriver({ filePath: file });
  driver.open();
  migrateUp(driver);
  const session = new TradeSession({ mode: 'demo', accountId: SCOPE.account_id, databaseFilePath: file, now: () => NOW, ...options });
  t.after(() => {
    session.close();
    driver.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { session, driver };
}

function watchWrites(t) {
  const spies = [
    [ManualDesk, ['submit', 'cancel', 'closePosition']],
    [SandboxExecutor, ['execute']],
    [DisabledExchangeTransport, ['submitOrder', 'cancelOrder']],
    [FakeDemoTransport, ['submitOrder', 'cancelOrder']],
  ].flatMap(([owner, methods]) => methods.map(method => [owner, method, t.mock.method(owner.prototype, method)]));
  t.after(() => {
    for (const [owner, method, spy] of spies) assert.equal(spy.mock.callCount(), 0, `${owner.name}.${method}`);
  });
}

function dataset(state, filled = ['filled', 'partially_filled', 'canceled'].includes(state) ? '0.4' : '0') {
  const local = buildLocalDemoDataset(SCOPE, NOW);
  const fill = filled === '0' ? null : {
    ...local.fills[0], client_order_id: ORDER_ID, quantity: filled,
    fee_amount: filled === '0.1' ? '0.00497500' : local.fills[0].fee_amount,
  };
  return {
    ...local,
    orders: state === 'not_found' ? [] : [{
      ...local.orders[0], entity_id: `exchange_${ORDER_ID}`, client_order_id: ORDER_ID,
      state: state === 'unknown' ? 'canceled' : state,
      confirmation: state === 'unknown' ? 'unconfirmed' : 'confirmed',
      quantity: state === 'filled' ? filled : '1',
      filled_quantity: filled, average_price: fill?.price ?? null, fee_total: fill?.fee_amount ?? '0',
    }],
    fills: fill ? [fill] : [],
    positions: fill ? [{ ...local.positions[0], quantity: filled }] : [],
    account_report: { ...local.account_report, fee_total: fill?.fee_amount ?? '0' },
  };
}

function fixture(t, state) {
  const queries = [];
  const feed = { batch: dataset(state), read: snapshot => snapshot };
  const demoExitQuery = { name: 'fake-issue63', writable: false };
  for (const method of FULL_SYNC) demoExitQuery[method] = async scope => {
    assert.deepEqual(scope, SCOPE);
    queries.push(method);
    const port = new FakeDemoReadOnlyQueryPort(feed.batch);
    return feed.read(await port[method](scope), method, queries.length);
  };
  const { session, driver } = openSession(t, { demoExitQuery, demoCancelTimeoutFacts: FACTS });
  watchWrites(t);
  return { session, driver, queries, feed };
}

function runQuit(session, dialog) {
  const events = [];
  let current = session;
  const currentSession = () => current;
  const clearSession = () => { current = null; };
  const close = session.close.bind(session);
  const release = () => { events.push('close'); close(); clearSession(); };
  const controller = createAppExplicitQuit({
    host: { async stop() { events.push('stop'); } }, window: {},
    app: { quit() { events.push('quit'); } },
    dialog: { async showMessageBox() { events.push('dialog'); return { response: await dialog() }; } },
    currentSession, onCommitted: release,
    closeAllWindows: () => events.push('destroy'), log: () => {},
  });
  return {
    controller, events,
    nativeQuit: () => onAppBeforeQuit({ preventDefault: () => events.push('prevent') }, controller, currentSession, clearSession),
  };
}

for (const [state, expected] of [
  ['filled', 'clear'], ['canceled', 'clear'], ['new', 'pending'], ['open', 'pending'],
  ['partially_filled', 'pending'], ['not_found', 'unknown'], ['unknown', 'unknown'],
]) {
  test(`已发撤单超时 ${state} → ${expected}；先查单/成交再读完整四快照，无交易写调用`, async t => {
    const { session, driver, queries } = fixture(t, state);
    assert.equal(await session.evaluateDemoExit(), expected);
    assert.deepEqual(queries, EXIT_READS);
    assert.equal(driver.get('SELECT state FROM orders WHERE client_order_id = ?', [ORDER_ID])?.state,
      expected === 'unknown' ? undefined : state);
    if (['filled', 'canceled', 'partially_filled'].includes(state)) {
      assert.equal(await session.evaluateDemoExit(), expected);
      assert.deepEqual(queries, [...EXIT_READS, ...EXIT_READS]);
      const order = driver.get('SELECT quantity, filled_quantity FROM orders WHERE client_order_id = ?', [ORDER_ID]);
      assert.equal(order.quantity, state === 'filled' ? '0.4' : '1');
      assert.equal(order.filled_quantity, '0.4');
      assert.equal(driver.get('SELECT quantity FROM positions').quantity, '0.4');
      assert.equal(driver.all('SELECT fill_id FROM fills').length, 1);
      assert.equal(driver.all("SELECT entry_id FROM ledger_entries WHERE entry_type = 'fee'").length, 1);
    }
  });
}

for (const missing of ['预查和全量都只有成交', '仅全量缺目标']) {
  test(`${missing}：不能借同库上轮已撤订单放行`, async t => {
    const { session, driver, queries, feed } = fixture(t, 'canceled');
    assert.equal(await session.evaluateDemoExit(), 'clear');
    feed.read = (snapshot, method, count) => method === 'queryOrders' &&
      (missing === '预查和全量都只有成交' || count === 7) ? { ...snapshot, entities: [] } : snapshot;
    assert.equal(await session.evaluateDemoExit(), 'unknown');
    assert.deepEqual(queries, [...EXIT_READS, ...EXIT_READS]);
    assert.equal(driver.get('SELECT state FROM orders WHERE client_order_id = ?', [ORDER_ID]).state, 'canceled');
    assert.equal(driver.all('SELECT fill_id FROM fills').length, 1);
  });
}

for (const [state, filled] of [['canceled', '0.1'], ['partially_filled', '0.4']]) {
  test(`分别自洽的两批快照累计量或状态冲突：${state}/${filled} 不落库`, async t => {
    const { session, driver, queries, feed } = fixture(t, 'canceled');
    const second = dataset(state, filled);
    feed.read = (snapshot, method, count) => {
      if (count === 2) feed.batch = second;
      return snapshot;
    };
    assert.equal(await session.evaluateDemoExit(), 'unknown');
    assert.deepEqual(queries, EXIT_READS);
    for (const table of ['orders', 'fills', 'positions', 'ledger_entries']) {
      assert.equal(driver.all(`SELECT * FROM ${table}`).length, 0, table);
    }
    assert.equal(await session.evaluateDemoExit(), state === 'canceled' ? 'clear' : 'pending');
  });
}

test('预查和全量使用不同十进制表示，不构成累计量冲突', async t => {
  const { session, queries, feed } = fixture(t, 'canceled');
  feed.read = (snapshot, method, count) => count === 3 ? {
    ...snapshot, entities: [{ ...snapshot.entities[0], filled_quantity: '0.4000' }],
  } : snapshot;
  assert.equal(await session.evaluateDemoExit(), 'clear');
  assert.deepEqual(queries, EXIT_READS);
});

for (const [label, modify] of [
  ['缺账户', (snapshot, method) => method === 'queryAccountReport' ? { ...snapshot, entities: [] } : snapshot],
  ['预查过期', (snapshot, method, count) => count === 1 ? { ...snapshot, observed_at: '2026-12-19T00:00:00Z' } : snapshot],
  ['全量过期', (snapshot, method, count) => count === 3 ? { ...snapshot, observed_at: '2026-12-19T00:00:00Z' } : snapshot],
  ['预查异常', (snapshot, method, count) => { if (count === 2) throw new Error('synthetic exception marker'); return snapshot; }],
]) {
  test(`${label}不能凭确认过的撤单放行`, async t => {
    const { session, driver, queries, feed } = fixture(t, 'canceled');
    feed.read = modify;
    assert.equal(await session.evaluateDemoExit(), 'unknown');
    assert.deepEqual(queries, EXIT_READS);
    assert.deepEqual(driver.all('SELECT state FROM orders'), []);
  });
}

test('预查的快照越作用域拒绝，不降级、不落库', async t => {
  const { session, driver, feed } = fixture(t, 'canceled');
  feed.read = snapshot => ({ ...snapshot, account_id: 'acct_demo_other' });
  await assert.rejects(session.evaluateDemoExit(), { code: 'trade_scope_violation' });
  assert.deepEqual(driver.all('SELECT state FROM orders'), []);
});

for (const demoCancelTimeoutFacts of [undefined, demoCancelTimeoutFactsFor('demo', SCOPE.account_id), []]) {
  test(`生产 fake 默认路径：${demoCancelTimeoutFacts?.length === 0 ? '旧 unknown/cancel_pending 意图不触发 resolver' : '显式撤单超时事实触发 resolver'}`, async t => {
    const { session, driver } = openSession(t, { demoCancelTimeoutFacts });
    watchWrites(t);
    await session.syncDemoSnapshot();
    const queries = [];
    for (const method of FULL_SYNC) {
      const original = FakeDemoReadOnlyQueryPort.prototype[method];
      t.mock.method(FakeDemoReadOnlyQueryPort.prototype, method, function (scope) {
        queries.push(method);
        assert.deepEqual(scope, SCOPE);
        return original.call(this, scope);
      });
    }
    for (const state of ['unknown', 'cancel_pending']) {
      driver.run('UPDATE order_intents SET state = ? WHERE mode = ? AND account_id = ?', [state, SCOPE.mode, SCOPE.account_id]);
      assert.equal(await session.evaluateDemoExit(), 'clear');
      assert.equal(driver.get('SELECT client_order_id FROM orders').client_order_id, LOCAL_DEMO_ORDER_ID);
    }
    const perRound = demoCancelTimeoutFacts?.length === 0 ? FULL_SYNC : EXIT_READS;
    assert.deepEqual(queries, [...perRound, ...perRound]);
  });
}

for (const state of ['open', 'not_found']) {
  test(`实际会话和控制器：${state} 并发退出共享取证；留宿后重查，审计实际判定`, async t => {
    const { session, driver, queries } = fixture(t, state);
    let showDialog;
    const shown = new Promise(resolve => { showDialog = resolve; });
    let answerDialog;
    const answer = new Promise(resolve => { answerDialog = resolve; });
    let dialogs = 0;
    const { controller, events, nativeQuit } = runQuit(session, () => {
      if (++dialogs !== 1) return 1;
      showDialog();
      return answer;
    });
    nativeQuit();
    nativeQuit();
    const first = controller.requestExplicitQuit();
    assert.equal(controller.requestExplicitQuit(), first);
    await shown;
    assert.deepEqual(queries, EXIT_READS);
    assert.deepEqual(events, ['prevent', 'prevent', 'dialog']);
    answerDialog(0);
    await first;
    assert.equal(controller.isQuitRequested(), false);
    assert.deepEqual(driver.all("SELECT * FROM audit_events WHERE action = 'host.toggle'"), []);

    await controller.requestExplicitQuit();
    assert.equal(controller.isQuitRequested(), true);
    assert.deepEqual(queries, [...EXIT_READS, ...EXIT_READS, ...EXIT_READS]);
    assert.deepEqual(events, ['prevent', 'prevent', 'dialog', 'dialog', 'close', 'stop', 'destroy', 'quit']);
    const [row, extra] = driver.all("SELECT * FROM audit_events WHERE action = 'host.toggle'");
    assert.equal(extra, undefined);
    const reconcile = state === 'open' ? 'pending' : 'unknown';
    assert.deepEqual([row.mode, row.account_id, row.actor, row.action, row.entity_type, row.entity_id, row.occurred_at],
      ['demo', SCOPE.account_id, 'user', 'host.toggle', 'risk_state', `demo:${SCOPE.account_id}`, NOW]);
    assert.match(row.request_id, /^explicit_quit:[\da-f-]+$/);
    assert.equal(row.event_id, `host.toggle:${row.request_id}`);
    assert.deepEqual(JSON.parse(row.before_state), { exit_requested: true, reconcile });
    assert.deepEqual(JSON.parse(row.after_state), { force_exit_authorized: true });
    assert.deepEqual(JSON.parse(row.payload), { accepted_unmanaged_fill_risk: true });
    assert.equal(row.reason_code, reconcile === 'unknown' ? 'unknown_state_reconcile_required' : null);
  });
}

for (const state of ['partially_filled', 'not_found']) {
  test(`同为 ${state === 'not_found' ? 'unknown' : 'pending'}，真实快照业务事实变化使旧 force 失效`, async t => {
    const { session, driver, queries, feed } = fixture(t, state);
    const { controller, events } = runQuit(session, () => {
      if (state === 'partially_filled') {
        feed.batch = { ...feed.batch, orders: feed.batch.orders.map(order => ({ ...order, quantity: '2' })) };
      } else {
        // 未确认订单使预查与全量都转成真实 unknown，最终判定仍 unknown。
        const changed = dataset('filled');
        feed.batch = { ...changed, orders: changed.orders.map(order => ({ ...order, confirmation: 'unconfirmed' })) };
      }
      return 1;
    });
    await controller.requestExplicitQuit();
    assert.equal(controller.isQuitRequested(), false);
    assert.deepEqual(queries, [...EXIT_READS, ...EXIT_READS]);
    assert.deepEqual(events, ['dialog']);
    assert.deepEqual(driver.all("SELECT * FROM audit_events WHERE action = 'host.toggle'"), []);
  });
}

test('同请求同作用域承接风险审计幂等', t => {
  const { session, driver } = openSession(t);
  session.appendForceExitAudit('explicit_quit:duplicate', 'pending');
  session.appendForceExitAudit('explicit_quit:duplicate', 'pending');
  const rows = driver.all("SELECT event_id, reason_code FROM audit_events WHERE action = 'host.toggle'");
  assert.deepEqual(rows.map(row => [row.event_id, row.reason_code]), [['host.toggle:explicit_quit:duplicate', null]]);
});

for (const mode of ['demo', 'live']) {
  test(`${mode} 公开交易写入口保留 trade_mode_not_executable，不触及执行器`, t => {
    const accountId = `acct_${mode}_issue63`;
    const { session, driver } = openSession(t, { mode, accountId });
    const execute = t.mock.method(SandboxExecutor.prototype, 'execute');
    assert.throws(() => session.submitIntent({ mode, account_id: accountId, inst_id: 'BTC-USDT', side: 'buy', order_type: 'limit', limit_price: '99', quantity: '0.01', slippage_rate: '0' }), { code: 'trade_mode_not_executable' });
    assert.throws(() => session.cancelIntent({ client_intent_id: 'missing' }), { code: 'trade_mode_not_executable' });
    assert.throws(() => session.closePosition({ position_id: 'missing', fraction: '1' }), { code: 'trade_mode_not_executable' });
    assert.equal(execute.mock.callCount(), 0);
    if (mode === 'live') assert.throws(() => session.appendForceExitAudit('explicit_quit:live', 'unknown'), { code: 'trade_mode_not_executable' });
    assert.deepEqual(driver.all('SELECT * FROM audit_events'), []);
  });
}
