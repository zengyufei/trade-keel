import assert from 'node:assert/strict';
import test from 'node:test';

import { InstrumentAuthorization, ManualDesk, SandboxExecutor, TradeError, makeScope } from '../dist/trade/index.js';
import { DEFAULT_REPLAY_INSTRUMENT, DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';

const sol = { ...DEFAULT_REPLAY_INSTRUMENT, instId: 'SOL-USDT-SWAP' };
const now = '2026-12-08T00:00:00Z';
const open = {
  client_order_id: 'cli_manual_sol_open', instId: sol.instId, side: 'buy',
  order_type: 'market', quantity: '0.010', reference_price: '100',
};

test('手动未授权新增风险在本地执行前被拒绝', () => {
  withReplayDatabase(({ driver, repository }) => {
    const desk = new ManualDesk({ repository, executor: new SandboxExecutor(repository),
      scope: DEFAULT_REPLAY_SCOPE, instruments: [sol], now: () => now });
    assert.throws(() => desk.submit(open), { code: 'product_unauthorized' });
    assert.deepEqual(desk.snapshot().orders, []);
    assert.deepEqual(desk.snapshot().positions, []);
    const rejection = driver.get(`SELECT reason_code, payload FROM audit_events WHERE action = 'risk.reject'
      AND entity_type = 'order_intent'`);
    assert.equal(rejection.reason_code, 'product_unauthorized');
    assert.equal(JSON.parse(rejection.payload).base_ccy, 'SOL');
    assert.equal(JSON.parse(rejection.payload).product, 'perp');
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
