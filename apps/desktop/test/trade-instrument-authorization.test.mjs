import assert from 'node:assert/strict';
import test from 'node:test';

import { InstrumentAuthorization, ManualDesk, SandboxExecutor, TradeError, TradeRepository, makeScope } from '../dist/trade/index.js';
import { DEFAULT_REPLAY_INSTRUMENT, DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';

const sol = { ...DEFAULT_REPLAY_INSTRUMENT, instId: 'SOL-USDT-SWAP' };
const now = '2026-12-08T00:00:00Z';
const open = {
  client_order_id: 'cli_manual_sol_open', instId: sol.instId, side: 'buy',
  order_type: 'market', quantity: '0.010', reference_price: '100',
};

test('手动未授权新增风险在本地执行前被拒绝；真实 request_id 下写 risk.reject 审计', () => {
  withReplayDatabase(({ driver, repository }) => {
    const desk = new ManualDesk({ repository, executor: new SandboxExecutor(repository),
      scope: DEFAULT_REPLAY_SCOPE, instruments: [sol], now: () => now,
      time_gate: () => ({ enabled: true, blocked: false, reason: 'open', domain_code: null,
        unlock_at_beijing: null, clock: { status: 'trusted', source: 'synthetic_fixture',
          observed_at: now, offset_ms: '0' } }) });
    assert.throws(() => desk.submit(open, { request_id: 'req_manual:auth-denied' }), { code: 'product_unauthorized' });
    assert.deepEqual(desk.snapshot().orders, []);
    assert.deepEqual(desk.snapshot().positions, []);
    const rejection = driver.get(`SELECT reason_code, request_id, payload FROM audit_events WHERE action = 'risk.reject'
      AND request_id = 'req_manual:auth-denied'`);
    assert.equal(rejection.reason_code, 'product_unauthorized');
    assert.equal(rejection.request_id, 'req_manual:auth-denied');
    assert.equal(JSON.parse(rejection.payload).request_id_kind, 'request');
  });
});

test('授权变更拒绝移除固定组合并隔离作用域，非固定授权变更可审计', () => {
  withReplayDatabase(({ driver, repository }) => {
    const authorizations = new InstrumentAuthorization(repository, DEFAULT_REPLAY_SCOPE);
    assert.throws(() => authorizations.change({ base_ccy: 'BTC', product: 'spot' }, false, 'user', 'req-fixed', now),
      { code: 'whitelist_denied' });
    assert.equal(repository.hasInstrumentAuthorization(DEFAULT_REPLAY_SCOPE, 'BTC', 'spot'), true);
    authorizations.change({ base_ccy: 'SOL', product: 'perp' }, true, 'user', 'req-sol', now);
    assert.equal(repository.hasInstrumentAuthorization(DEFAULT_REPLAY_SCOPE, 'SOL', 'perp'), true);
    const event = driver.get(`SELECT * FROM audit_events WHERE request_id = 'req-sol'`);
    assert.equal(event.entity_type, 'instrument_authorization');
    assert.equal(event.action, 'config.change');
    assert.equal(event.after_state, JSON.stringify({ authorized: true }));
    const otherMode = makeScope('demo', DEFAULT_REPLAY_SCOPE.account_id);
    const otherRepository = new (repository.constructor)(driver, otherMode);
    assert.equal(otherRepository.hasInstrumentAuthorization(otherMode, 'SOL', 'perp'), false);
    assert.throws(() => authorizations.assertRiskIncrease('DOGE-USDT-SWAP', 'buy'), { code: 'product_unauthorized' });
    assert.throws(() => authorizations.assertRiskIncrease('BTC-USDT', 'sell'), { code: 'short_not_supported' });
    assert.doesNotThrow(() => authorizations.assertRiskIncrease('SOL-USDT-SWAP', 'sell', true));
    const denied = driver.get(`SELECT reason_code FROM audit_events WHERE request_id = 'req-fixed'`);
    assert.equal(denied.reason_code, 'whitelist_denied');
  });
});

test('同一个授权变更请求重放不重复写入且幂等成功', () => {
  withReplayDatabase(({ driver, repository }) => {
    const authorizations = new InstrumentAuthorization(repository, DEFAULT_REPLAY_SCOPE);
    const instrument = { base_ccy: 'SOL', product: 'perp' };
    authorizations.change(instrument, true, 'user', 'req-idempotent', now);
    authorizations.change(instrument, true, 'user', 'req-idempotent', now);
    assert.equal(repository.hasInstrumentAuthorization(DEFAULT_REPLAY_SCOPE, 'SOL', 'perp'), true);
    assert.equal(driver.get(`SELECT COUNT(*) AS count FROM audit_events WHERE request_id = 'req-idempotent'`).count, 1);
  });
});

test('缺少固定 BTC/ETH 授权时对账报告明确的一致性问题', () => {
  withReplayDatabase(({ driver, repository }) => {
    driver.run(`DELETE FROM instrument_authorizations WHERE mode = ? AND account_id = ? AND base_ccy = 'BTC' AND product = 'spot'`,
      [DEFAULT_REPLAY_SCOPE.mode, DEFAULT_REPLAY_SCOPE.account_id]);
    const desk = new ManualDesk({ repository, executor: new SandboxExecutor(repository),
      scope: DEFAULT_REPLAY_SCOPE, instruments: [sol], now: () => now,
      time_gate: () => ({ enabled: true, blocked: false, reason: 'open', domain_code: null,
        unlock_at_beijing: null, clock: { status: 'trusted', source: 'synthetic_fixture',
          observed_at: now, offset_ms: '0' } }) });
    const report = desk.verifyConsistency();
    assert.equal(report.ok, false);
    assert.ok(report.issues.some(issue => issue.kind === 'instrument_authorization_fixed_missing' && issue.detail.includes('BTC:spot')));
  });
});

test('授权变更拒绝空 actor 和 request_id', () => {
  withReplayDatabase(({ repository }) => {
    const authorizations = new InstrumentAuthorization(repository, DEFAULT_REPLAY_SCOPE);
    assert.throws(() => authorizations.change({ base_ccy: 'SOL', product: 'perp' }, true, ' ', 'req-actor', now),
      { code: 'trade_invalid_argument' });
    assert.throws(() => authorizations.change({ base_ccy: 'SOL', product: 'perp' }, true, 'user', ' ', now),
      { code: 'trade_invalid_argument' });
  });
});

test('新账户在外层写事务内可原子创建固定授权', () => {
  withReplayDatabase(({ driver }) => {
    const scope = makeScope('sandbox', 'acct_nested_tx');
    const repository = new TradeRepository(driver, scope);
    driver.writeTransaction(() => repository.upsertTradingAccountInTransaction(scope, {
      display_name: '事务沙盘账户', venue: 'sandbox_sim', connection_state: 'connected',
      base_currency: 'USDT', created_at: now, updated_at: now,
    }));
    assert.equal(repository.listInstrumentAuthorizations(scope).length, 4);
  });
});
