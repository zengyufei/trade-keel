/**
 * #58 唯一自动开仓所有者（REQ-T4-04 / FN-5.6）。
 *
 * 覆盖：
 * - 缺省解析 `strategy_a`；显式 `none` / `strategy_b` 生效；跨账户不串；
 * - 切换前置校验（持仓 / 未终态意图 / 未决订单）拒绝 `owner_switch_blocked`（只给计数）；
 * - 清理后同一请求可成功；审计 `config.change` 形制与 request_id 幂等；
 * - 显示态原因不出现在 `reason_code`（静态 + 运行断言）；既有领域码集合不变。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADMISSION_SAFE_REASONS,
  AUTO_OPEN_OWNERS,
  AutoOpenOwnerStore,
  DEFAULT_AUTO_OPEN_OWNER,
  OwnerSwitchBlockedError,
  makeScope,
} from '../dist/trade/index.js';
import { cleanupReplayDatabases, withReplayDatabase } from './replay-helpers.mjs';

const SCOPE = makeScope('sandbox', 'acct_issue_58_owner');
const NOW = '2026-12-23T01:00:00.000Z';

/** 样本期望码唯一来源：output/issue-58/samples/<id>.json。 */
const SAMPLE_DIR = fileURLToPath(new URL('../../../output/issue-58/samples', import.meta.url));
function loadSample(id) {
  return JSON.parse(fs.readFileSync(path.join(SAMPLE_DIR, `${id}.json`), 'utf8'));
}
function sampleCase(sample, field, value) {
  const found = sample.cases.find(item => item[field] === value);
  assert.ok(found, `样本 ${sample.sample_id} 缺少 ${field}=${value}`);
  return found.expected;
}
const SAMPLE_01 = loadSample('S58-01');

test.after(() => {
  cleanupReplayDatabases();
});

function store(driver) {
  return new AutoOpenOwnerStore(driver, SCOPE);
}

function ownerAudits(driver, requestId) {
  return driver.all(
    `SELECT action, entity_type, entity_id, before_state, after_state, reason_code, payload
       FROM audit_events WHERE mode = ? AND account_id = ? AND request_id = ?`,
    [SCOPE.mode, SCOPE.account_id, requestId],
  );
}

function seedStrategyPosition(repository, overrides = {}) {
  repository.upsertPosition(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    position_id: 'pos-58-1',
    instId: 'BTC-USDT',
    base_ccy: 'BTC',
    quote_ccy: 'USDT',
    ownership: 'strategy',
    direction: 'long',
    state: 'open',
    quantity: '0.10000000',
    average_entry_price: '100.00000000',
    realized_pnl: '0.00000000',
    margin: '10.00000000',
    leverage: '1.00000000',
    opened_at: '2026-12-23T00:00:00Z',
    updated_at: '2026-12-23T00:00:00Z',
    ...overrides,
  });
}

function seedIntent(repository, clientIntentId, payload) {
  repository.ensureOrderIntent(SCOPE, clientIntentId, JSON.stringify(payload), NOW);
}

function seedOpenOrder(repository, clientOrderId, intentId) {
  repository.insertOrder(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    client_order_id: clientOrderId,
    intent_id: intentId,
    exchange_order_id: null,
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'open',
    price: '1',
    quantity: '1.00000000',
    filled_quantity: '0.00000000',
    average_price: null,
    fee_total: '0.00000000',
    currency: 'USDT',
    reason_code: null,
    created_at: NOW,
    updated_at: NOW,
  });
}

test('#58 A3 缺省解析 strategy_a；显式 none / strategy_b 生效', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver }) => {
    const owner = store(driver);
    assert.equal(owner.read(), null);
    assert.equal(owner.resolve(), DEFAULT_AUTO_OPEN_OWNER);
    assert.equal(owner.resolve(), 'strategy_a');

    owner.set('none', { actor: 'user', request_id: 'req-set-none', occurred_at: NOW });
    assert.equal(owner.resolve(), 'none');
    owner.set('strategy_b', { actor: 'user', request_id: 'req-set-b', occurred_at: NOW });
    assert.equal(owner.resolve(), 'strategy_b');
    assert.equal(AUTO_OPEN_OWNERS.includes(owner.resolve()), true);
  });
});

test('#58 A4 切换成功写一条 config.change 审计；同 request_id 同结果幂等，不同结果拒绝', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver }) => {
    const owner = store(driver);
    const options = { actor: 'user', request_id: 'req-owner-audit', occurred_at: NOW };
    assert.equal(owner.set('strategy_b', options), 'strategy_b');

    const [event] = ownerAudits(driver, options.request_id);
    assert.equal(event.action, 'config.change');
    assert.equal(event.entity_type, 'auto_open_owner');
    assert.equal(event.entity_id, 'strategy_b');
    assert.deepEqual(JSON.parse(event.before_state), { owner: 'strategy_a' });
    assert.deepEqual(JSON.parse(event.after_state), { owner: 'strategy_b' });
    assert.equal(event.reason_code, null);
    assert.equal(event.payload, '{}');

    // 同 request_id 同结果 → 成功且不新增审计。
    assert.equal(owner.set('strategy_b', options), 'strategy_b');
    assert.equal(ownerAudits(driver, options.request_id).length, 1);

    // 同 request_id 不同结果 → trade_duplicate_id。
    assert.throws(() => owner.set('strategy_a', options), error => error.code === 'trade_duplicate_id');
  });
});

test('#58 A4/S58-01 有持仓 / 未终态意图 / 未决订单时拒绝切换，只给计数且不改数据', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    const owner = store(driver);
    const options = { actor: SAMPLE_01.action.actor, request_id: SAMPLE_01.action.request_id, occurred_at: NOW };

    seedStrategyPosition(repository);
    const openPosition = sampleCase(SAMPLE_01, 'blocker', 'strategy_position_open');
    assert.throws(() => owner.set('strategy_b', options), error => {
      assert.equal(error.code, openPosition.code);
      assert.deepEqual(error.detail, openPosition.detail);
      return true;
    });
    // 拒绝不改 owner、不写审计、不改持仓。
    assert.equal(owner.resolve(), 'strategy_a');
    assert.equal(ownerAudits(driver, options.request_id).length, 0);
    assert.equal(repository.getPosition(SCOPE, 'pos-58-1').state, 'open');

    driver.run(`DELETE FROM positions`);
    seedIntent(repository, 'intent-nonterminal', { source: 'strategy_a', instId: 'BTC-USDT', side: 'buy' });
    const nonterminalIntent = sampleCase(SAMPLE_01, 'blocker', 'nonterminal_intent');
    assert.throws(() => owner.set('strategy_b', options), error => {
      assert.equal(error.code, nonterminalIntent.code);
      assert.deepEqual(error.detail, nonterminalIntent.detail);
      return true;
    });

    driver.run(`DELETE FROM order_intents`);
    seedIntent(repository, 'intent-with-order', { source: 'strategy_a', instId: 'BTC-USDT', side: 'buy' });
    seedOpenOrder(repository, 'order-58-1', 'intent-with-order');
    const openOrder = sampleCase(SAMPLE_01, 'blocker', 'open_order');
    assert.throws(() => owner.set('strategy_b', options), error => {
      assert.equal(error.code, openOrder.code);
      assert.deepEqual(error.detail, openOrder.detail);
      return true;
    });

    // 清理后同一请求可成功（被拒请求没有写入审计）。
    driver.run(`DELETE FROM orders`);
    driver.run(`DELETE FROM order_intents`);
    assert.equal(owner.set('strategy_b', options), 'strategy_b');
    assert.equal(ownerAudits(driver, options.request_id).length, 1);
  });
});

test('#58 A10 五类样本文件齐备，期望码只取既有领域码或登记显示态原因', () => {
  const ids = ['S58-01', 'S58-02', 'S58-03', 'S58-04', 'S58-05'];
  const allowed = new Set([
    ...Object.keys(ADMISSION_SAFE_REASONS),
    'occupied_by_position', 'occupied_by_intent', 'occupied_by_manual_position',
    'occupied_by_manual_order', 'occupied_by_external_position', 'occupied_by_external_order',
    'occupied_by_unknown_attribution',
    'auto_open_owner_not_strategy_a', 'auto_open_owner_not_strategy_b', 'owner_switch_blocked',
  ]);
  for (const id of ids) {
    const sample = loadSample(id);
    assert.equal(sample.sample_id, id);
    const text = fs.readFileSync(path.join(SAMPLE_DIR, `${id}.json`), 'utf8');
    assert.equal(/\/Users\/|\/tmp\/|Bearer |api[_-]?key|secret/i.test(text), false, `${id} 含疑似敏感值`);
    const expectedCodes = sample.cases ? sample.cases.map(item => item.expected) : [sample.expected];
    for (const expected of expectedCodes) {
      const code = expected.reason_code ?? expected.reason ?? expected.code;
      assert.ok(allowed.has(code), `${id} 期望码 ${code} 不在既有码/显示态清单`);
    }
  }
});

test('#58 A11/A12 显示态原因不入 reason_code；既有领域码集合不变', () => {
  const root = fileURLToPath(new URL('../src/trade', import.meta.url));
  const reasonStrings = ['auto_open_owner_not_strategy_a', 'auto_open_owner_not_strategy_b', 'owner_switch_blocked'];
  for (const name of fs.readdirSync(root).filter(file => file.endsWith('.ts'))) {
    const lines = fs.readFileSync(path.join(root, name), 'utf8').split('\n');
    for (const line of lines) {
      if (reasonStrings.some(reason => line.includes(reason)) && line.includes('reason_code')) {
        assert.fail(`${name} 把显示态原因写进了 reason_code: ${line.trim()}`);
      }
    }
  }

  // 既有领域码集合：准入脱敏理由仍为基线 15 个键，未新增。
  assert.deepEqual(Object.keys(ADMISSION_SAFE_REASONS).sort(), [
    'product_unauthorized', 'protection_unconfirmed', 'risk_budget_exhausted', 'risk_daily_stop',
    'risk_drawdown_stop', 'risk_insufficient_balance', 'risk_total_limit', 'risk_trade_limit',
    'risk_trading_disarmed', 'risk_unknown_position', 'risk_weekly_stop', 'short_not_supported',
    'time_window_blocked', 'trade_invalid_argument', 'unknown_state_reconcile_required',
  ]);

  // 同币领域码仍只有三个成员。
  const sameCoin = fs.readFileSync(path.join(root, 'same-coin-priority.ts'), 'utf8');
  const union = sameCoin.match(/export type SameCoinDomainCode =([\s\S]*?);/);
  assert.ok(union);
  const members = [...union[1].matchAll(/'([^']+)'/g)].map(match => match[1]).sort();
  assert.deepEqual(members, ['duplicate_intent', 'product_unauthorized', 'short_not_supported']);

  // owner_switch_blocked 是错误细节，不是 TradeError 稳定码：approve 通过专用错误导出。
  assert.equal(typeof OwnerSwitchBlockedError, 'function');
});

test('#58 跨账户不串：两个 scope 各自解析，互不影响', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver }) => {
    const alpha = SCOPE;
    const beta = makeScope('sandbox', 'acct_issue_58_owner_b');
    const now = NOW;
    driver.run(
      `INSERT INTO trading_accounts (mode, account_id, display_name, venue, connection_state, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [beta.mode, beta.account_id, '样本', 'sandbox_sim', 'connected', 'USDT', now, now],
    );
    const alphaStore = new AutoOpenOwnerStore(driver, alpha);
    const betaStore = new AutoOpenOwnerStore(driver, beta);
    alphaStore.set('strategy_b', { actor: 'user', request_id: 'req-alpha', occurred_at: now });
    assert.equal(alphaStore.resolve(), 'strategy_b');
    assert.equal(betaStore.resolve(), 'strategy_a');
    assert.equal(betaStore.read(), null);
    assert.throws(() => alphaStore.assertScope(beta), error => error.code === 'trade_scope_violation');
  });
});
