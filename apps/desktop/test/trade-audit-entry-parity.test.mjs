/**
 * #39 · G4 / G5：两个审计写入口的校验等价，与两个读接口的时间线口径统一。
 *
 * 覆盖契约 §5 的 A1–A5：
 *
 * - A1 必填等价：缺 `request_id` / `actor` / `occurred_at` / `before_state` / `after_state`
 *   时，存储层弱入口抛 `storage_invalid_argument`、领域层强入口抛 `trade_invalid_argument`，
 *   两边都不落库。
 * - A2 时间校验等价：不可解析的 `occurred_at` 两入口都拒写。
 * - A3 标识安全等价：含敏感内容的标识两入口都拒写。
 * - A4 JSON 脱敏等价：`before_state` / `after_state` / `payload` 里的合成敏感标记两入口
 *   都落库为脱敏值，库文件与 WAL 边车对原值 0 命中。
 * - A5 排序统一：同一份数据两接口返回完全相同的 `event_id` 顺序；同刻多条按写入顺序返回。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SYNTHETIC_SECRET_CANARY, registerSecretValue } from '../dist/host/redact.js';
import { LocalStore, SqliteDriver, migrateUp, scanDatabaseForSecrets } from '../dist/storage/index.js';
import { TradeRepository, makeScope } from '../dist/trade/index.js';

const SCOPE = makeScope('sandbox', 'acct_issue_39');
const tempDirs = [];

function makeDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue39-audit-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const store = new LocalStore(driver);
  const repository = new TradeRepository(driver, SCOPE);
  return { driver, filePath, store, repository };
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function countRows(driver) {
  return driver.get('SELECT COUNT(*) AS count FROM audit_events').count;
}

function storageEvent(overrides = {}) {
  return {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    event_id: 'evt-issue39-0001',
    occurred_at: '2026-12-10T00:00:00.000Z',
    actor: 'operator',
    action: 'config.change',
    entity_type: 'settings',
    entity_id: 'risk',
    request_id: 'req-issue39-0001',
    before_state: null,
    after_state: null,
    reason_code: null,
    payload: null,
    ...overrides,
  };
}

function domainEvent(overrides = {}) {
  return {
    event_id: 'evt-issue39-0001',
    occurred_at: '2026-12-10T00:00:00.000Z',
    actor: 'operator',
    action: 'config.change',
    entity_type: 'settings',
    entity_id: 'risk',
    request_id: 'req-issue39-0001',
    before_state: null,
    after_state: null,
    reason_code: null,
    payload: null,
    ...overrides,
  };
}

// ------------------------------------------------------------------ A1 必填等价

test('A1 必填要素等价：缺字段两入口都拒写，且都不落库', () => {
  const { driver, store, repository } = makeDatabase();
  for (const field of ['request_id', 'actor', 'occurred_at', 'before_state', 'after_state']) {
    const storageInput = storageEvent();
    delete storageInput[field];
    assert.throws(
      () => store.appendAuditEvent(storageInput),
      error => error.code === 'storage_invalid_argument',
      `存储层缺 ${field} 必须拒写`,
    );

    const domainInput = domainEvent();
    delete domainInput[field];
    assert.throws(
      () => repository.appendAuditEvent(SCOPE, domainInput),
      error => error.code === 'trade_invalid_argument',
      `领域层缺 ${field} 必须拒写`,
    );

    assert.equal(countRows(driver), 0, `缺 ${field} 时不得落库`);
  }
  driver.close();
});

test('A1 空字符串与显式 null 的口径一致：空串拒写，前后状态显式 null 可写', () => {
  const { driver, store, repository } = makeDatabase();
  assert.throws(() => store.appendAuditEvent(storageEvent({ actor: '   ' })),
    error => error.code === 'storage_invalid_argument');
  assert.throws(() => repository.appendAuditEvent(SCOPE, domainEvent({ actor: '   ' })),
    error => error.code === 'trade_invalid_argument');
  assert.equal(countRows(driver), 0);

  store.appendAuditEvent(storageEvent({ event_id: 'evt-issue39-null', request_id: 'req-issue39-null' }));
  repository.appendAuditEvent(SCOPE, domainEvent({ event_id: 'evt-issue39-null-domain', request_id: 'req-issue39-null-domain' }));
  assert.equal(countRows(driver), 2);
  driver.close();
});

// ------------------------------------------------------------------ A2 时间校验等价

test('A2 时间校验等价：不可解析的 occurred_at 两入口都拒写且不落库', () => {
  const { driver, store, repository } = makeDatabase();
  for (const occurredAt of ['not-a-timestamp', '2026-13-45T99:99:99Z', '']) {
    assert.throws(() => store.appendAuditEvent(storageEvent({ occurred_at: occurredAt })),
      error => error.code === 'storage_invalid_argument', `存储层 ${occurredAt} 必须拒写`);
    assert.throws(() => repository.appendAuditEvent(SCOPE, domainEvent({ occurred_at: occurredAt })),
      error => error.code === 'trade_invalid_argument', `领域层 ${occurredAt} 必须拒写`);
    assert.equal(countRows(driver), 0, `非法时间 ${occurredAt} 不得落库`);
  }
  driver.close();
});

// ------------------------------------------------------------------ A3 标识安全等价

test('A3 标识安全等价：含敏感内容的标识两入口都拒写且不落库', () => {
  registerSecretValue(SYNTHETIC_SECRET_CANARY);
  const { driver, store, repository } = makeDatabase();
  for (const field of ['actor', 'event_id', 'request_id', 'entity_id']) {
    assert.throws(() => store.appendAuditEvent(storageEvent({ [field]: SYNTHETIC_SECRET_CANARY })),
      error => error.code === 'storage_sensitive_value_rejected', `存储层 ${field} 必须拒写`);
    assert.throws(() => repository.appendAuditEvent(SCOPE, domainEvent({ [field]: SYNTHETIC_SECRET_CANARY })),
      error => error.code === 'storage_sensitive_value_rejected', `领域层 ${field} 必须拒写`);
    assert.equal(countRows(driver), 0, `敏感标识 ${field} 不得落库`);
  }
  driver.close();
});

// ------------------------------------------------------------------ A4 JSON 脱敏等价

test('A4 JSON 脱敏等价：合成敏感标记两入口都落库为脱敏值，库文件与 WAL 零命中', () => {
  registerSecretValue(SYNTHETIC_SECRET_CANARY);
  const { driver, filePath, store, repository } = makeDatabase();
  const sensitiveState = JSON.stringify({ token: SYNTHETIC_SECRET_CANARY, note: 'plain' });

  store.appendAuditEvent(storageEvent({
    event_id: 'evt-issue39-json-store', request_id: 'req-issue39-json-store',
    before_state: sensitiveState, after_state: sensitiveState, payload: sensitiveState,
  }));
  repository.appendAuditEvent(SCOPE, domainEvent({
    event_id: 'evt-issue39-json-domain', request_id: 'req-issue39-json-domain',
    before_state: sensitiveState, after_state: sensitiveState, payload: sensitiveState,
  }));

  const stored = driver.all(`SELECT event_id, before_state, after_state, payload FROM audit_events
    WHERE event_id IN ('evt-issue39-json-store', 'evt-issue39-json-domain') ORDER BY rowid ASC`);
  assert.equal(stored.length, 2);
  for (const row of stored) {
    for (const column of ['before_state', 'after_state', 'payload']) {
      assert.equal(JSON.parse(row[column]).token, '[REDACTED]', `${row.event_id}.${column} 必须落库为脱敏值`);
      assert.ok(!String(row[column]).includes(SYNTHETIC_SECRET_CANARY), '落库文本不得含敏感值原值');
    }
  }

  // 两入口对同一输入落库的内容完全一致。
  assert.equal(stored[0].before_state, stored[1].before_state);
  assert.equal(stored[0].after_state, stored[1].after_state);
  assert.equal(stored[0].payload, stored[1].payload);

  assert.equal(scanDatabaseForSecrets(filePath).totalHits, 0, '库文件与 WAL 边车不得出现敏感值原值');
  driver.close();
});

test('A4 非法 JSON 两入口都拒写且不落库', () => {
  const { driver, store, repository } = makeDatabase();
  assert.throws(() => store.appendAuditEvent(storageEvent({ after_state: '{not json' })),
    error => error.code === 'storage_invalid_argument');
  assert.throws(() => repository.appendAuditEvent(SCOPE, domainEvent({ after_state: '{not json' })),
    error => error.code === 'trade_invalid_argument');
  assert.equal(countRows(driver), 0);
  driver.close();
});

// ------------------------------------------------------------------ A5 排序统一

test('A5 排序统一：两接口返回同一顺序，同刻多条按写入顺序返回', () => {
  const { driver, store, repository } = makeDatabase();
  const sameInstant = '2026-12-10T00:00:00.000Z';

  // 同一时刻连续写入三条（跨两个入口），另有一条更晚。
  store.appendAuditEvent(storageEvent({ event_id: 'evt-issue39-a', request_id: 'req-issue39-a', occurred_at: sameInstant }));
  repository.appendAuditEvent(SCOPE, domainEvent({ event_id: 'evt-issue39-b', request_id: 'req-issue39-b', occurred_at: sameInstant }));
  store.appendAuditEvent(storageEvent({ event_id: 'evt-issue39-c', request_id: 'req-issue39-c', occurred_at: sameInstant }));
  repository.appendAuditEvent(SCOPE, domainEvent({ event_id: 'evt-issue39-d', request_id: 'req-issue39-d', occurred_at: '2026-12-11T00:00:00.000Z' }));

  const fromStore = store.listAuditEvents(SCOPE.mode, SCOPE.account_id).map(row => row.event_id);
  const fromRepository = repository.listAuditEvents(SCOPE).map(row => row.event_id);

  assert.deepEqual(fromStore, ['evt-issue39-a', 'evt-issue39-b', 'evt-issue39-c', 'evt-issue39-d']);
  assert.deepEqual(fromRepository, fromStore, '两个读接口必须返回完全相同的顺序');
  driver.close();
});

test('A5 过滤与 limit 语义不变：按请求 / 实体过滤，上限 1000', () => {
  const { driver, store, repository } = makeDatabase();
  for (const index of [1, 2, 3]) {
    store.appendAuditEvent(storageEvent({
      event_id: `evt-issue39-filter-${index}`,
      request_id: index === 2 ? 'req-issue39-target' : `req-issue39-other-${index}`,
      entity_type: index === 2 ? 'settings' : 'other',
      entity_id: index === 2 ? 'risk' : `entity-${index}`,
      occurred_at: `2026-12-1${index}T00:00:00.000Z`,
    }));
  }
  assert.deepEqual(store.listAuditEvents(SCOPE.mode, SCOPE.account_id, { requestId: 'req-issue39-target' })
    .map(row => row.event_id), ['evt-issue39-filter-2']);
  assert.deepEqual(store.listAuditEvents(SCOPE.mode, SCOPE.account_id, { entityType: 'settings', entityId: 'risk' })
    .map(row => row.event_id), ['evt-issue39-filter-2']);
  assert.deepEqual(repository.listAuditEvents(SCOPE, { request_id: 'req-issue39-target' })
    .map(row => row.event_id), ['evt-issue39-filter-2']);
  assert.equal(store.listAuditEvents(SCOPE.mode, SCOPE.account_id, { limit: 2 }).length, 2);
  assert.equal(store.listAuditEvents(SCOPE.mode, SCOPE.account_id, { limit: 5000 }).length, 3);
  driver.close();
});
