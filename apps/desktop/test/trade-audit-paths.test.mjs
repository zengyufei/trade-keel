import assert from 'node:assert/strict';
import test from 'node:test';

import { InstrumentAuthorization, TradeRepository, makeScope } from '../dist/trade/index.js';
import { SYNTHETIC_SECRET_CANARY, registerSecretValue } from '../dist/host/redact.js';
import { LocalStore, SqliteDriver, scanDatabaseForSecrets } from '../dist/storage/index.js';
import { DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';

test('审计必须显式提供请求、主体、时间和前后状态', () => {
  withReplayDatabase(({ driver }) => {
    const repository = new TradeRepository(driver, DEFAULT_REPLAY_SCOPE);
    const base = {
      event_id: 'evt-missing-state', occurred_at: '2026-12-10T00:00:00Z', actor: 'local_operator',
      action: 'config.change', entity_type: 'settings', entity_id: 'risk', request_id: 'req-config',
      before_state: null, after_state: null, reason_code: null, payload: null,
    };
    for (const field of ['request_id', 'actor', 'occurred_at', 'before_state', 'after_state']) {
      const incomplete = { ...base };
      delete incomplete[field];
      assert.throws(() => repository.appendAuditEvent(DEFAULT_REPLAY_SCOPE, incomplete), { code: 'trade_invalid_argument' });
    }
    assert.equal(driver.get('SELECT COUNT(*) AS count FROM audit_events').count, 0);
  });
});

test('真实授权变更持久化后可按请求和实体回放，同刻按追加顺序，跨账户和模式不可见', () => {
  withReplayDatabase(({ repository, driver, filePath, scope }) => {
    const auth = new InstrumentAuthorization(repository, scope);
    const entity = { base_ccy: 'SOL', product: 'perp' };
    const time = '2026-12-10T00:00:00Z';
    auth.change(entity, true, 'operator', 'req-z', time);
    auth.change(entity, false, 'operator', 'req-a', '2026-12-10T08:00:00+08:00');
    driver.close();
    const reopened = new SqliteDriver({ filePath });
    reopened.open();
    try {
      const replay = new TradeRepository(reopened, scope);
      const filter = { entity_type: 'instrument_authorization', entity_id: 'SOL:perp' };
      const rows = replay.listAuditEvents(scope, filter);
      assert.deepEqual(rows.map(row => row.request_id), ['req-z', 'req-a']);
      assert.deepEqual(rows.map(row => [JSON.parse(row.before_state).authorized, JSON.parse(row.after_state).authorized]),
        [[false, true], [true, false]]);
      assert.equal(rows[0].actor, 'operator');
      assert.equal(rows[0].mode, scope.mode);
      assert.equal(rows[0].account_id, scope.account_id);
      assert.deepEqual(replay.listAuditEvents(scope, { request_id: 'req-z' }), [rows[0]]);
      for (const otherScope of [makeScope('demo', scope.account_id), makeScope('sandbox', 'acct_other')]) {
        const otherRepository = new TradeRepository(reopened, otherScope);
        assert.deepEqual(otherRepository.listAuditEvents(otherScope, { request_id: 'req-z' }), []);
        assert.deepEqual(otherRepository.listAuditEvents(otherScope, filter), []);
        assert.throws(() => replay.listAuditEvents(otherScope, filter), { code: 'trade_scope_violation' });
      }
    } finally {
      reopened.close();
    }
  });
});

test('审计存储屏障脱敏合成载荷，拒绝敏感标识，SQLite 与 WAL 无标记', () => {
  registerSecretValue(SYNTHETIC_SECRET_CANARY);
  withReplayDatabase(({ driver, filePath }) => {
    const repository = new TradeRepository(driver, DEFAULT_REPLAY_SCOPE);
    repository.appendAuditEvent(DEFAULT_REPLAY_SCOPE, {
      event_id: 'evt-redacted', occurred_at: '2026-12-10T00:00:00Z', actor: 'strategy_a',
      action: 'risk.reject', entity_type: 'risk_state', entity_id: 'sandbox:acct_issue_42',
      request_id: 'req-risk-existing', before_state: null, after_state: null, reason_code: 'risk_daily_stop',
      payload: JSON.stringify({ token: SYNTHETIC_SECRET_CANARY, detail: `Bearer ${SYNTHETIC_SECRET_CANARY}` }),
    });
    const stored = repository.listAuditEvents(DEFAULT_REPLAY_SCOPE, { request_id: 'req-risk-existing' })[0];
    assert.equal(JSON.parse(stored.payload).token, '[REDACTED]');
    assert.ok(!stored.payload.includes(SYNTHETIC_SECRET_CANARY));
    const auth = new InstrumentAuthorization(repository, DEFAULT_REPLAY_SCOPE);
    assert.throws(() => auth.change({ base_ccy: 'SOL', product: 'perp' }, true, SYNTHETIC_SECRET_CANARY,
      'req-sensitive', '2026-12-10T00:00:00Z'), { code: 'storage_sensitive_value_rejected' });
    assert.equal(repository.hasInstrumentAuthorization(DEFAULT_REPLAY_SCOPE, 'SOL', 'perp'), false);
    assert.deepEqual(repository.listAuditEvents(DEFAULT_REPLAY_SCOPE, { request_id: 'req-sensitive' }), []);
    assert.equal(scanDatabaseForSecrets(filePath).totalHits, 0);
  });
});

test('两个读接口时间线口径统一：时间正序 + 同刻按追加序，跨模式与跨账户仍不可见', () => {
  withReplayDatabase(({ driver, repository }) => {
    const store = new LocalStore(driver);
    const scope = DEFAULT_REPLAY_SCOPE;
    const sameInstant = '2026-12-10T00:00:00Z';

    // 同一时刻连续写入三条（一条走存储层入口，两条走领域层入口）。
    store.appendAuditEvent({
      mode: scope.mode, account_id: scope.account_id, event_id: 'evt-order-1',
      occurred_at: sameInstant, actor: 'operator', action: 'config.change',
      entity_type: 'settings', entity_id: 'risk', request_id: 'req-order-1',
      before_state: null, after_state: null, reason_code: null, payload: null,
    });
    repository.appendAuditEvent(scope, {
      event_id: 'evt-order-2', occurred_at: sameInstant, actor: 'operator', action: 'config.change',
      entity_type: 'settings', entity_id: 'risk', request_id: 'req-order-2',
      before_state: null, after_state: null, reason_code: null, payload: null,
    });
    store.appendAuditEvent({
      mode: scope.mode, account_id: scope.account_id, event_id: 'evt-order-3',
      occurred_at: sameInstant, actor: 'operator', action: 'config.change',
      entity_type: 'settings', entity_id: 'risk', request_id: 'req-order-3',
      before_state: null, after_state: null, reason_code: null, payload: null,
    });
    repository.appendAuditEvent(scope, {
      event_id: 'evt-order-4', occurred_at: '2026-12-11T00:00:00Z', actor: 'operator', action: 'config.change',
      entity_type: 'settings', entity_id: 'risk', request_id: 'req-order-4',
      before_state: null, after_state: null, reason_code: null, payload: null,
    });

    const fromStore = store.listAuditEvents(scope.mode, scope.account_id).map(row => row.event_id);
    const fromRepository = repository.listAuditEvents(scope).map(row => row.event_id);
    assert.deepEqual(fromStore, ['evt-order-1', 'evt-order-2', 'evt-order-3', 'evt-order-4'],
      '同刻三条事件必须按写入顺序返回');
    assert.deepEqual(fromRepository, fromStore, '两个读接口必须返回完全相同的事件顺序');

    // 隔离语义不变：跨模式 / 跨账户不可见。
    assert.deepEqual(store.listAuditEvents('demo', scope.account_id), []);
    assert.deepEqual(store.listAuditEvents(scope.mode, 'acct_other_scope'), []);
  });
});
