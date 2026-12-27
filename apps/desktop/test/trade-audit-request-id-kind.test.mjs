/**
 * #39 · G6：审计事件 payload 的 `request_id_kind` 标注（口径批次）。
 *
 * 覆盖契约 v1.1 的验收断言：
 *
 * - B1 真实请求标识路径：`payload.request_id_kind === 'request'`，`request_id === correlation_id`。
 * - B2 兜底路径：`correlation_id === null` 时 `payload.request_id_kind === 'intent_fallback'`，
 *   `request_id === intent_id`。
 * - B3 取值集合只有两种；payload 含其它取值时两个写入口都拒写且不落库。
 * - B4 位置约束：`reason_code` 仍是既有领域码；表结构未变；`before_state` / `after_state`
 *   未写入该键；`order_intents` 行 payload 未变。
 * - B5 向后兼容：历史事件（无该键）读取不报错、语义为「未标注 / 未知」，历史行不可改写。
 * - B9 两个写入口对 `reason_code` 省略的输入同结论（均落库 `null` 且不抛错）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ADMISSION_CONFIG_VERSION,
  ADMISSION_SNAPSHOT_SCHEMA_VERSION,
  ADMISSION_SNAPSHOT_SOURCE,
  CapitalBudgetBook,
  admitIntent,
  createRepositoryAdmissionSink,
} from '../dist/trade/index.js';
import { LocalStore } from '../dist/storage/index.js';
import { DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';

const NOW = '2026-12-14T03:30:00Z';
const KIND_KEY = 'request_id_kind';
/** 合法取值集合只有这两个（契约 §1 不变量 2）。 */
const LEGAL_KINDS = ['request', 'intent_fallback'];

const denyAll = {
  checkRiskIncrease: () => ({
    reason_code: 'product_unauthorized',
    detail: '目标产品未获准新增风险',
    base_ccy: 'SOL',
    product: 'perp',
  }),
};

function makeBudget() {
  const book = new CapitalBudgetBook(DEFAULT_REPLAY_SCOPE, {
    initial_capital: '1000',
    reserve_ratio: '0.1',
  });
  return book.snapshot(DEFAULT_REPLAY_SCOPE);
}

function makeSnapshot() {
  return {
    source: ADMISSION_SNAPSHOT_SOURCE,
    schema_version: ADMISSION_SNAPSHOT_SCHEMA_VERSION,
    as_of: NOW,
    account: { state: 'known', value: { halt_flags: 'none' } },
    positions: {
      state: 'known',
      value: [{ ownership: 'strategy', instId: 'BTC-USDT', side: 'long', quantity: '0.5', stop_risk: '0.5' }],
    },
    pending_entries: { state: 'known', value: [] },
    config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: true } },
    protection_coverage: {
      state: 'known',
      value: [{ instId: 'BTC-USDT', filled_quantity: '0.5', covered_quantity: '0.5' }],
    },
  };
}

function makeIntent(overrides = {}) {
  return {
    intent_id: 'intent_g6_open_btc',
    source: 'manual',
    kind: 'place',
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'market',
    quantity: '0.1',
    reduce_only: false,
    reserved_risk: '1',
    budget: { bucket: 'day', amount: '1' },
    correlation_id: 'req-g6-real',
    ...overrides,
  };
}

/** 在已打开的回放库上走完整准入判定链，落到 repository sink 写一条准入拒绝审计事件。 */
function admitRejected(handle, intentOverrides = {}) {
  const sink = createRepositoryAdmissionSink(handle.repository, DEFAULT_REPLAY_SCOPE);
  const decision = admitIntent(makeIntent(intentOverrides), makeSnapshot(), {
    scope: DEFAULT_REPLAY_SCOPE,
    now: NOW,
    actor: 'user',
    budget: makeBudget(),
    allowlist: denyAll,
    sink,
  });
  assert.equal(decision.result, 'rejected');
  const rows = handle.driver.all(
    `SELECT event_id, action, entity_type, entity_id, request_id, reason_code, payload
       FROM audit_events WHERE action = 'risk.reject'`,
  );
  assert.equal(rows.length, 1);
  return rows[0];
}

function storageEvent(overrides = {}) {
  return {
    mode: DEFAULT_REPLAY_SCOPE.mode,
    account_id: DEFAULT_REPLAY_SCOPE.account_id,
    event_id: 'evt-g6-0001',
    occurred_at: '2026-12-14T03:30:00Z',
    actor: 'operator',
    action: 'config.change',
    entity_type: 'settings',
    entity_id: 'risk',
    request_id: 'req-g6-0001',
    before_state: null,
    after_state: null,
    reason_code: null,
    payload: null,
    ...overrides,
  };
}

function domainEvent(overrides = {}) {
  const { mode: _mode, account_id: _accountId, ...rest } = storageEvent(overrides);
  return rest;
}

// ------------------------------------------------------------------ B1 / B2 标注

test('B1 真实请求标识路径：request_id_kind 为 request，request_id 取 correlation_id', () => {
  withReplayDatabase(handle => {
    const row = admitRejected(handle);
    const payload = JSON.parse(row.payload);
    assert.equal(payload[KIND_KEY], 'request');
    assert.equal(row.request_id, 'req-g6-real');
    assert.notEqual(row.request_id, row.entity_id);
    assert.equal(row.entity_type, 'order_intent');
    assert.equal(row.entity_id, 'intent_g6_open_btc');
  });
});

test('B2 兜底路径：correlation_id 为 null 时标注 intent_fallback，request_id 取 intent_id', () => {
  withReplayDatabase(handle => {
    const row = admitRejected(handle, { correlation_id: null });
    const payload = JSON.parse(row.payload);
    assert.equal(payload[KIND_KEY], 'intent_fallback');
    assert.equal(row.request_id, 'intent_g6_open_btc');
    assert.equal(row.request_id, row.entity_id);
  });
});

test('B4 标注只进 payload 顶层键：reason_code 仍是既有领域码，表结构不变', () => {
  withReplayDatabase(handle => {
    const row = admitRejected(handle);
    assert.equal(row.reason_code, 'product_unauthorized', 'reason_code 仍是既有领域码');
    const columns = handle.driver.all(`SELECT name FROM pragma_table_info('audit_events')`)
      .map(entry => entry.name);
    assert.equal(columns.length, 13, 'audit_events 仍是 13 列');
    assert.ok(!columns.includes(KIND_KEY), '不得新增独立列');
    const versions = handle.driver.all('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(versions.map(entry => entry.version), [1, 2, 3, 4, 5, 6, 7, 8], '迁移版本不得变化');
  });
});

// ------------------------------------------------------------------ B3 取值白名单

test('B3 取值集合只有两种：合法取值两个写入口都接受', () => {
  withReplayDatabase(({ driver, repository }) => {
    const store = new LocalStore(driver);
    for (const kind of LEGAL_KINDS) {
      store.appendAuditEvent(storageEvent({
        event_id: `evt-g6-legal-store-${kind}`,
        request_id: `req-g6-legal-store-${kind}`,
        payload: JSON.stringify({ note: 'plain', [KIND_KEY]: kind }),
      }));
      repository.appendAuditEvent(DEFAULT_REPLAY_SCOPE, domainEvent({
        event_id: `evt-g6-legal-domain-${kind}`,
        request_id: `req-g6-legal-domain-${kind}`,
        payload: JSON.stringify({ note: 'plain', [KIND_KEY]: kind }),
      }));
    }
    const stored = driver.all(`SELECT event_id, payload FROM audit_events ORDER BY event_id`);
    assert.equal(stored.length, 4);
    for (const entry of stored) {
      assert.ok(LEGAL_KINDS.includes(JSON.parse(entry.payload)[KIND_KEY]));
    }
  });
});

test('B3 其它取值两个写入口都拒写且不落库', () => {
  withReplayDatabase(({ driver, repository }) => {
    const store = new LocalStore(driver);
    const illegalKinds = ['REQUEST', 'unknown', 'intent', '', null, 1, true, { nested: 'request' }];
    for (const kind of illegalKinds) {
      const payload = JSON.stringify({ note: 'plain', [KIND_KEY]: kind });
      assert.throws(
        () => store.appendAuditEvent(storageEvent({ event_id: `evt-g6-bad-store-${String(kind)}`, payload })),
        error => error.code === 'storage_invalid_argument',
        `存储层必须拒写 ${JSON.stringify(kind)}`,
      );
      assert.throws(
        () => repository.appendAuditEvent(DEFAULT_REPLAY_SCOPE, domainEvent({ event_id: `evt-g6-bad-domain-${String(kind)}`, payload })),
        error => error.code === 'trade_invalid_argument',
        `领域层必须拒写 ${JSON.stringify(kind)}`,
      );
    }
    assert.equal(driver.get('SELECT COUNT(*) AS count FROM audit_events').count, 0, '非法取值不得落库');
  });
});

// ------------------------------------------------------------------ B4 位置约束

test('B4 标注不进 before_state / after_state，也不进 order_intents 行 payload', () => {
  withReplayDatabase(handle => {
    admitRejected(handle);
    const states = handle.driver.all(`SELECT before_state, after_state FROM audit_events`);
    for (const entry of states) {
      assert.equal(entry.before_state, null);
      assert.equal(entry.after_state, null);
      assert.ok(!String(entry.before_state).includes(KIND_KEY));
      assert.ok(!String(entry.after_state).includes(KIND_KEY));
    }
    const intents = handle.driver.all(`SELECT payload FROM order_intents`);
    assert.equal(intents.length, 0, '准入拒绝不得写 order_intents 行');
    for (const entry of intents) {
      assert.ok(!String(entry.payload).includes(KIND_KEY));
    }
  });
});

// ------------------------------------------------------------------ B5 向后兼容

test('B5 历史事件（无该键）读取不报错，语义为未标注 / 未知，不改写历史行', () => {
  withReplayDatabase(({ driver, repository }) => {
    const store = new LocalStore(driver);
    // 模拟 G6 之前写入的历史事件：payload 里没有该键。
    store.appendAuditEvent(storageEvent({
      event_id: 'evt-g6-legacy',
      request_id: 'req-g6-legacy',
      payload: JSON.stringify({ decision_id: 'legacy', source: 'manual' }),
    }));

    const fromStore = store.listAuditEvents(DEFAULT_REPLAY_SCOPE.mode, DEFAULT_REPLAY_SCOPE.account_id);
    const fromRepository = repository.listAuditEvents(DEFAULT_REPLAY_SCOPE);
    assert.equal(fromStore.length, 1);
    assert.equal(fromRepository.length, 1);
    for (const row of [...fromStore, ...fromRepository]) {
      const payload = JSON.parse(row.payload);
      assert.ok(!(KIND_KEY in payload), '历史事件不得被推断为 request');
      assert.ok(!LEGAL_KINDS.includes(payload[KIND_KEY]));
    }

    // append-only：历史行不可改写。
    assert.throws(
      () => driver.run(`UPDATE audit_events SET payload = ? WHERE event_id = ?`,
        [JSON.stringify({ [KIND_KEY]: 'request' }), 'evt-g6-legacy']),
      error => /append-only/i.test(String(error.detail?.reason ?? error.message)),
      '审计历史行不得被改写',
    );
    const kept = driver.get(`SELECT payload FROM audit_events WHERE event_id = 'evt-g6-legacy'`);
    assert.ok(!(KIND_KEY in JSON.parse(kept.payload)));
  });
});

// ------------------------------------------------------------------ B9 reason_code 归一

test('B9 两入口对 reason_code 省略的输入同结论：均落库 null 且不抛错', () => {
  withReplayDatabase(({ driver, repository }) => {
    const store = new LocalStore(driver);
    const storageInput = storageEvent({ event_id: 'evt-g6-omitted-store', request_id: 'req-g6-omitted-store' });
    delete storageInput.reason_code;
    const domainInput = domainEvent({ event_id: 'evt-g6-omitted-domain', request_id: 'req-g6-omitted-domain' });
    delete domainInput.reason_code;

    store.appendAuditEvent(storageInput);
    repository.appendAuditEvent(DEFAULT_REPLAY_SCOPE, domainInput);

    const rows = driver.all(`SELECT event_id, reason_code FROM audit_events ORDER BY event_id`);
    assert.equal(rows.length, 2);
    for (const entry of rows) {
      assert.equal(entry.reason_code, null, `${entry.event_id} 的 reason_code 必须落库为 null`);
    }
  });
});

test('B9 显式 null 与有值形态两入口行为不变', () => {
  withReplayDatabase(({ driver, repository }) => {
    const store = new LocalStore(driver);
    store.appendAuditEvent(storageEvent({ event_id: 'evt-g6-null-store', request_id: 'req-g6-null-store', reason_code: null }));
    repository.appendAuditEvent(DEFAULT_REPLAY_SCOPE, domainEvent({ event_id: 'evt-g6-null-domain', request_id: 'req-g6-null-domain', reason_code: null }));
    store.appendAuditEvent(storageEvent({ event_id: 'evt-g6-value-store', request_id: 'req-g6-value-store', reason_code: 'risk_daily_stop' }));
    repository.appendAuditEvent(DEFAULT_REPLAY_SCOPE, domainEvent({ event_id: 'evt-g6-value-domain', request_id: 'req-g6-value-domain', reason_code: 'risk_daily_stop' }));

    const rows = driver.all(`SELECT event_id, reason_code FROM audit_events ORDER BY event_id`);
    const byId = Object.fromEntries(rows.map(entry => [entry.event_id, entry.reason_code]));
    assert.equal(byId['evt-g6-null-store'], null);
    assert.equal(byId['evt-g6-null-domain'], null);
    assert.equal(byId['evt-g6-value-store'], 'risk_daily_stop');
    assert.equal(byId['evt-g6-value-domain'], 'risk_daily_stop');
  });
});
