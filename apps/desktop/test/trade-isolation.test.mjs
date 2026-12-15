/**
 * 三模式 / 账户命名空间隔离（契约 §3；REQ-G-04；#27 验收条件第 3 条）。
 *
 * 用**同名**账户与订单样本证明不串用：三个作用域（sandbox/acct_alpha、
 * sandbox/acct_beta、live/acct_alpha）写同一个 `client_order_id`，
 * 彼此互不可见、不可写；重启后仍然隔离。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  SandboxExecutor,
  TradeRepository,
  assertAccountId,
  makeScope,
} from '../dist/trade/index.js';

const SCOPE_A = makeScope('sandbox', 'acct_alpha');
const SCOPE_B = makeScope('sandbox', 'acct_beta');
const SCOPE_C = makeScope('live', 'acct_alpha');
const SCOPE_DEMO = makeScope('demo', 'acct_alpha');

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

const tempDirs = [];

function openDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-trade-iso-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return { driver, filePath };
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function seedOrder(repository, scope, clientOrderId, intentId) {
  repository.ensureOrderIntent(scope, intentId, '{"source":"sandbox_sim"}', '2026-12-07T00:00:00Z');
  repository.insertOrder(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    client_order_id: clientOrderId,
    intent_id: intentId,
    exchange_order_id: null,
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'open',
    price: '99.60000000',
    quantity: '0.40000000',
    filled_quantity: '0.00000000',
    average_price: null,
    fee_total: '0.00000000',
    currency: 'USDT',
    reason_code: null,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
  });
}

test('同名账户与订单：不同模式 / 账户互不可见', () => {
  const { driver } = openDatabase();
  const repoA = new TradeRepository(driver, SCOPE_A);
  const repoB = new TradeRepository(driver, SCOPE_B);
  const repoC = new TradeRepository(driver, SCOPE_C);

  for (const [repository, scope] of [
    [repoA, SCOPE_A],
    [repoB, SCOPE_B],
    [repoC, SCOPE_C],
  ]) {
    repository.upsertTradingAccount(scope, {
      display_name: '同名账户样本',
      venue: scope.mode === 'sandbox' ? 'sandbox_sim' : 'okx',
      connection_state: scope.mode === 'sandbox' ? 'connected' : 'disabled',
      base_currency: 'USDT',
      created_at: '2026-12-07T00:00:00Z',
      updated_at: '2026-12-07T00:00:00Z',
    });
    seedOrder(repository, scope, 'ord-shared-0001', 'intent-shared-0001');
  }

  // 每个作用域只看到自己那一行。
  assert.equal(repoA.listOrders(SCOPE_A).length, 1);
  assert.equal(repoB.listOrders(SCOPE_B).length, 1);
  assert.equal(repoC.listOrders(SCOPE_C).length, 1);
  assert.equal(repoA.listOrders(SCOPE_A)[0].account_id, 'acct_alpha');
  assert.equal(repoA.listOrders(SCOPE_A)[0].mode, 'sandbox');
  assert.equal(repoB.listOrders(SCOPE_B)[0].account_id, 'acct_beta');
  assert.equal(repoC.listOrders(SCOPE_C)[0].mode, 'live');

  // 同名账户也互不可见。
  assert.equal(repoA.getTradingAccount(SCOPE_A)?.display_name, '同名账户样本');
  assert.equal(repoB.getTradingAccount(SCOPE_B)?.display_name, '同名账户样本');
  assert.equal(repoA.listTradingAccounts(SCOPE_A).length, 1);
  assert.equal(repoB.listTradingAccounts(SCOPE_B).length, 1);

  driver.close();
});

test('跨模式 / 跨账户读写一律拒绝（稳定错误码 trade_scope_violation）', () => {
  const { driver } = openDatabase();
  const repoA = new TradeRepository(driver, SCOPE_A);
  seedOrder(repoA, SCOPE_A, 'ord-shared-0001', 'intent-shared-0001');

  assert.throws(() => repoA.getOrder(SCOPE_B, 'ord-shared-0001'), (error) => {
    assert.equal(error.code, 'trade_scope_violation');
    return true;
  });
  assert.throws(() => repoA.getOrder(SCOPE_C, 'ord-shared-0001'), (error) => {
    assert.equal(error.code, 'trade_scope_violation');
    return true;
  });
  assert.throws(() => repoA.listOrders(SCOPE_B), (error) => {
    assert.equal(error.code, 'trade_scope_violation');
    return true;
  });

  // 写入行的命名空间与仓储绑定不一致 → 拒绝。
  assert.throws(
    () =>
      repoA.insertOrder(SCOPE_A, {
        mode: 'live',
        account_id: 'acct_alpha',
        client_order_id: 'ord-cross-0001',
        intent_id: 'intent-cross-0001',
        exchange_order_id: null,
        instId: 'BTC-USDT',
        side: 'buy',
        order_type: 'limit',
        state: 'open',
        price: '99.60000000',
        quantity: '0.40000000',
        filled_quantity: '0.00000000',
        average_price: null,
        fee_total: '0.00000000',
        currency: 'USDT',
        reason_code: null,
        created_at: '2026-12-07T00:00:00Z',
        updated_at: '2026-12-07T00:00:00Z',
      }),
    (error) => {
      assert.equal(error.code, 'trade_scope_violation');
      return true;
    },
  );

  driver.close();
});

test('重启后隔离依然成立（恢复不串用）', () => {
  const { driver, filePath } = openDatabase();
  const repoA = new TradeRepository(driver, SCOPE_A);
  const repoB = new TradeRepository(driver, SCOPE_B);
  seedOrder(repoA, SCOPE_A, 'ord-shared-0001', 'intent-shared-0001');
  seedOrder(repoB, SCOPE_B, 'ord-shared-0001', 'intent-shared-0001');
  driver.close();

  // 重新打开同一个库文件（模拟重启）。
  const reopened = new SqliteDriver({ filePath });
  reopened.open();
  const repoA2 = new TradeRepository(reopened, SCOPE_A);
  const repoB2 = new TradeRepository(reopened, SCOPE_B);
  assert.equal(repoA2.listOrders(SCOPE_A).length, 1);
  assert.equal(repoA2.listOrders(SCOPE_A)[0].account_id, 'acct_alpha');
  assert.equal(repoB2.listOrders(SCOPE_B).length, 1);
  assert.equal(repoB2.listOrders(SCOPE_B)[0].account_id, 'acct_beta');
  assert.throws(() => repoA2.getOrder(SCOPE_B, 'ord-shared-0001'), (error) => {
    assert.equal(error.code, 'trade_scope_violation');
    return true;
  });
  reopened.close();
});

test('account_id 必须是逻辑标识：路径 / 密钥形态一律拒绝', () => {
  assert.throws(() => assertAccountId('/Users/someone/secret'), (error) => {
    assert.equal(error.code, 'trade_invalid_account_id');
    return true;
  });
  assert.throws(() => assertAccountId('acct_../../etc/passwd'), (error) => {
    assert.equal(error.code, 'trade_invalid_account_id');
    return true;
  });
  assert.throws(() => assertAccountId('plain_account'), (error) => {
    assert.equal(error.code, 'trade_invalid_account_id');
    return true;
  });
  // 32 位以上十六进制长串更像被误粘进来的密钥 / 签名。
  assert.throws(() => assertAccountId('acct_0123456789abcdef0123456789abcdef'), (error) => {
    assert.equal(error.code, 'trade_invalid_account_id');
    return true;
  });
  assert.doesNotThrow(() => assertAccountId('acct_alpha'));
});

test('沙盘执行路径不产生任何交易所写请求（注入 transport spy）', () => {
  const { driver } = openDatabase();
  const repoA = new TradeRepository(driver, SCOPE_A);
  const calls = [];
  const spyTransport = {
    name: 'spy',
    writable: true,
    async submitOrder(request) {
      calls.push(request);
      return { accepted: true, exchange_order_id: 'x', reason_code: null };
    },
    async cancelOrder(request) {
      calls.push(request);
      return { accepted: true, exchange_order_id: 'x', reason_code: null };
    },
  };

  const executor = new SandboxExecutor(repoA, spyTransport);
  const result = executor.execute({
    scope: SCOPE_A,
    intent_id: 'intent_sandbox_acct_alpha_0001',
    client_order_id: 'ord-iso-0001',
    instrument: INSTRUMENT,
    request: {
      client_order_id: 'ord-iso-0001',
      instId: 'BTC-USDT',
      side: 'buy',
      order_type: 'limit',
      limit_price: '100.00',
      quantity: '0.400',
      reference_price: '99.50',
      slippage_rate: '0.001',
      matched_at: '2026-12-07T00:00:00Z',
    },
  });

  // 交易所写请求次数必须为 0；若执行器改为调用 spy，数组会真实增长并使断言失败。
  assert.equal(calls.length, 0);
  assert.equal(executor.transportName, 'spy');

  // 落库结果只在本作用域可见。
  assert.equal(result.order.state, 'filled');
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0].price, '99.60000000');
  assert.equal(result.position?.quantity, '0.40000000');
  assert.equal(result.ledger_entries.length, 1);
  assert.equal(result.ledger_entries[0].entry_type, 'fee');

  const repoB = new TradeRepository(driver, SCOPE_B);
  assert.equal(repoB.listOrders(SCOPE_B).length, 0);
  assert.equal(repoB.listFills(SCOPE_B).length, 0);
  assert.equal(repoB.listPositions(SCOPE_B).length, 0);
  assert.equal(repoB.listLedgerEntries(SCOPE_B).length, 0);
  assert.equal(repoA.listOrders(SCOPE_A).length, 1);
  assert.equal(repoA.listFills(SCOPE_A).length, 1);

  driver.close();
});

test('demo / live 在本阶段不可执行（只允许禁用连接状态与合成数据）', () => {
  const { driver } = openDatabase();
  const demoRepo = new TradeRepository(driver, SCOPE_DEMO);
  const executor = new SandboxExecutor(demoRepo);
  assert.throws(
    () =>
      executor.execute({
        scope: SCOPE_DEMO,
        intent_id: 'intent_demo_acct_alpha_0001',
        client_order_id: 'ord-demo-0001',
        instrument: INSTRUMENT,
        request: {
          client_order_id: 'ord-demo-0001',
          instId: 'BTC-USDT',
          side: 'buy',
          order_type: 'market',
          quantity: '0.400',
          reference_price: '99.50',
          matched_at: '2026-12-07T00:00:00Z',
        },
      }),
    (error) => {
      assert.equal(error.code, 'trade_mode_not_executable');
      return true;
    },
  );
  assert.equal(demoRepo.listOrders(SCOPE_DEMO).length, 0);
  driver.close();
});
