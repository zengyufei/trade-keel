/**
 * #257 审计标识控制字符拒写（Q-210-5 · 甲方）验收：CHR-01…CHR-05（含 01b/02b）。
 *
 * 契约：`docs/architecture/issue-257-audit-identifier-chars-contract.md` **v1.1**
 * （123 行 / 15509 字节 / sha256 `9d52836d6c72fc88d0861b02159ce210a8e5dc054ce5b7caacdd8b314e852b2b`）。
 *
 * 政策（v1.1 §2）：标识类字段拒绝 C0（U+0000–U+001F）与 DEL（U+007F）；放行空格 U+0020
 * 与非 ASCII（含中文）。判定顺序为「先控制字符、后凭证形态」。
 *
 * 全部为本地临时 SQLite + 合成数据 + 零网络零凭证；只从 `../dist/**` 导入；
 * 无 `.skip` / `.only`。CHR-06（全量回归与门禁读数）落 `output/issue-257/logs/`。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { registerSecretValue } from '../dist/host/redact.js';
import { LocalStore, SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeRepository, makeScope } from '../dist/trade/index.js';

const SCOPE = makeScope('sandbox', 'acct_issue_257');
const AT = '2026-12-15T00:00:00.000Z';
const tempDirs = [];

/** CHR-01/02 逐字断言的 8 个标识字段（v1.1 已把 account_id 拆成结构性子例）。 */
const CHECKED_FIELDS = [
  'event_id',
  'occurred_at',
  'actor',
  'action',
  'entity_type',
  'entity_id',
  'request_id',
  'reason_code',
];

function makeDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue257-audit-'));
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

/** 弱入口输入（含 mode / account_id）。 */
function storageEvent(overrides = {}) {
  return {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    event_id: 'evt-257-storage-0001',
    occurred_at: AT,
    actor: 'operator',
    action: 'config.change',
    entity_type: 'settings',
    entity_id: 'risk',
    request_id: 'req-257-0001',
    before_state: null,
    after_state: null,
    reason_code: null,
    payload: null,
    ...overrides,
  };
}

/** 强入口输入（account_id 来自 scope，不在入参里）。 */
function domainEvent(overrides = {}) {
  return {
    event_id: 'evt-257-domain-0001',
    occurred_at: AT,
    actor: 'operator',
    action: 'config.change',
    entity_type: 'settings',
    entity_id: 'risk',
    request_id: 'req-257-0001',
    before_state: null,
    after_state: null,
    reason_code: null,
    payload: null,
    ...overrides,
  };
}

/** 断言错误码与 `detail.field` 命中；作为 `assert.throws` 校验函数须返回 `true`。 */
function assertFieldError(error, code, field) {
  assert.equal(error.code, code, `错误码应为 ${code}，实际 ${error.code}`);
  assert.equal(error.detail.field, field, `detail.field 应为 ${field}`);
  return true;
}

// ============================================================ CHR-01 强入口 8 字段

test('CHR-01 强入口 8 字段各注入换行 → trade_invalid_argument + detail.field 命中 + 零写', () => {
  const { driver, repository } = makeDatabase();
  for (const field of CHECKED_FIELDS) {
    const before = countRows(driver);
    // `occurred_at` 的控制字符由 `assertAuditEventRequired` 的 `Date.parse` 先拒（早层，同一错误码与 `detail.field`、零写）；
    // 本子例不证明字符规则覆盖该字段，合法 ISO 形态不可能含控制字符。
    assert.throws(
      () => repository.appendAuditEvent(SCOPE, domainEvent({ [field]: `${domainEvent()[field] ?? 'x'}\n` })),
      error => assertFieldError(error, 'trade_invalid_argument', field),
      `强入口字段 ${field} 含换行必须拒写`,
    );
    assert.equal(countRows(driver), before, `强入口字段 ${field} 拒写必须零写`);
  }
  driver.close();
});

// ============================================================ CHR-01b 强入口 account_id

test('CHR-01b 强入口 account_id 含换行在 makeScope 期被拒 → trade_invalid_account_id + 仅 account_id_length + 零写', () => {
  const { driver, repository } = makeDatabase();
  const before = countRows(driver);
  // account_id 含换行：构造期 `makeScope` → `assertAccountId` 即拒，进不到 appendAuditEvent 的本规则。
  assert.throws(
    () => new TradeRepository(driver, { mode: 'sandbox', account_id: 'acct_issue257\n' }),
    error => {
      assert.equal(error.code, 'trade_invalid_account_id');
      assert.equal(error.detail.field, undefined, 'account_id 结构性子例不得带 field');
      assert.equal(typeof error.detail.account_id_length, 'number');
      return true;
    },
    '含换行的 account_id 必须在 scope 构造期被拒',
  );
  // 既有实例照常可用；确认上面的构造失败没有留下任何审计行。
  assert.equal(countRows(driver), before, 'account_id 结构性子例必须零写');
  repository.appendAuditEvent(SCOPE, domainEvent({ event_id: 'evt-257-after-scope-reject' }));
  assert.equal(countRows(driver), before + 1, '构造失败不污染既有实例');
  driver.close();
});

// ============================================================ CHR-02 弱入口 8 字段

test('CHR-02 弱入口 8 字段各注入换行 → storage_invalid_argument + detail.field 命中 + 零写', () => {
  const { driver, store } = makeDatabase();
  for (const field of CHECKED_FIELDS) {
    const before = countRows(driver);
    assert.throws(
      () => store.appendAuditEvent(storageEvent({ [field]: `${storageEvent()[field] ?? 'x'}\n` })),
      error => assertFieldError(error, 'storage_invalid_argument', field),
      `弱入口字段 ${field} 含换行必须拒写`,
    );
    assert.equal(countRows(driver), before, `弱入口字段 ${field} 拒写必须零写`);
  }
  driver.close();
});

// ============================================================ CHR-02b 弱入口 account_id

test('CHR-02b 弱入口 account_id 含换行 → storage_invalid_argument + 仅 account_id_length + 零写', () => {
  const { driver, store } = makeDatabase();
  const before = countRows(driver);
  // account_id 含换行：弱入口 `assertAccountId` 早层即拒，进不到本规则。
  assert.throws(
    () => store.appendAuditEvent(storageEvent({ account_id: 'acct_issue257\n' })),
    error => {
      assert.equal(error.code, 'storage_invalid_argument');
      assert.equal(error.detail.field, undefined, 'account_id 结构性子例不得带 field');
      assert.equal(typeof error.detail.account_id_length, 'number');
      return true;
    },
    '弱入口含换行的 account_id 必须拒写',
  );
  assert.equal(countRows(driver), before, '弱入口 account_id 结构性子例必须零写');
  driver.close();
});

// ============================================================ CHR-03 边界字符

test('CHR-03 边界：U+0000 / U+001F / U+007F 打红；空格与中文放行且回读原值', () => {
  const { driver, store, repository } = makeDatabase();

  const redChars = ['\u0000', '\u001f', '\u007f'];
  for (const char of redChars) {
    const label = `U+${char.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()}`;
    let before = countRows(driver);
    assert.throws(
      () => store.appendAuditEvent(storageEvent({ event_id: `evt-257-red-store-${char.length}-${char.charCodeAt(0)}`, actor: `op${char}` })),
      error => assertFieldError(error, 'storage_invalid_argument', 'actor'),
      `弱入口 actor 含 ${label} 必须拒写`,
    );
    assert.equal(countRows(driver), before, `弱入口 ${label} 零写`);
    before = countRows(driver);
    assert.throws(
      () => repository.appendAuditEvent(SCOPE, domainEvent({ event_id: `evt-257-red-repo-${char.charCodeAt(0)}`, actor: `op${char}` })),
      error => assertFieldError(error, 'trade_invalid_argument', 'actor'),
      `强入口 actor 含 ${label} 必须拒写`,
    );
    assert.equal(countRows(driver), before, `强入口 ${label} 零写`);
  }

  // 放行：空格（actor）与中文（entity_id），两入口写入后回读原值。
  const allowed = [
    { event_id: 'evt-257-allow-space-store', actor: 'operator 257', entity_id: 'risk spot' },
    { event_id: 'evt-257-allow-cn-store', actor: '张三', entity_id: '张三' },
  ];
  for (const entry of allowed) {
    const input = storageEvent(entry);
    store.appendAuditEvent(input);
    const row = readRow(driver, entry.event_id);
    assert.equal(row.actor, entry.actor, '空格/中文 actor 必须回读原值');
    assert.equal(row.entity_id, entry.entity_id, '空格/中文 entity_id 必须回读原值');
  }
  const repoAllowed = [
    { event_id: 'evt-257-allow-space-repo', actor: 'operator 257', entity_id: 'risk spot' },
    { event_id: 'evt-257-allow-cn-repo', actor: '张三', entity_id: '张三' },
  ];
  for (const entry of repoAllowed) {
    repository.appendAuditEvent(SCOPE, domainEvent(entry));
    const row = readRow(driver, entry.event_id);
    assert.equal(row.actor, entry.actor, '空格/中文 actor 必须回读原值');
    assert.equal(row.entity_id, entry.entity_id, '空格/中文 entity_id 必须回读原值');
  }
  driver.close();
});

function readRow(driver, eventId) {
  return driver.get(
    `SELECT event_id, occurred_at, actor, action, entity_type, entity_id, request_id,
            before_state, after_state, reason_code, payload
     FROM audit_events WHERE mode = ? AND account_id = ? AND event_id = ?`,
    [SCOPE.mode, SCOPE.account_id, eventId],
  );
}

// ============================================================ CHR-04 判定顺序

test('CHR-04 判定顺序：控制字符先于凭证形态；纯凭证形态仍 storage_sensitive_value_rejected', () => {
  // 合成凭证形态（非真实凭证）：登记后 `redact(value) !== value`，纯值被 driver 拒。
  const syntheticCredential = 'SYNTH_CREDENTIAL_CHR04_DO_NOT_USE_9f3a2c';
  registerSecretValue(syntheticCredential);
  const { driver, store, repository } = makeDatabase();

  // 同时含控制字符：两入口都抛控制字符错误（带 field），不是 storage_sensitive_value_rejected。
  let before = countRows(driver);
  assert.throws(
    () => store.appendAuditEvent(storageEvent({ event_id: 'evt-257-order-store', actor: `${syntheticCredential}\n` })),
    error => assertFieldError(error, 'storage_invalid_argument', 'actor'),
    '弱入口同时命中两类时必须抛控制字符错误',
  );
  assert.equal(countRows(driver), before, '弱入口顺序子例零写');
  before = countRows(driver);
  assert.throws(
    () => repository.appendAuditEvent(SCOPE, domainEvent({ event_id: 'evt-257-order-repo', actor: `${syntheticCredential}\n` })),
    error => assertFieldError(error, 'trade_invalid_argument', 'actor'),
    '强入口同时命中两类时必须抛控制字符错误',
  );
  assert.equal(countRows(driver), before, '强入口顺序子例零写');

  // 纯凭证形态（无控制字符）：回归仍抛 storage_sensitive_value_rejected（driver 层）。
  before = countRows(driver);
  assert.throws(
    () => store.appendAuditEvent(storageEvent({ event_id: 'evt-257-cred-store', actor: syntheticCredential })),
    error => error.code === 'storage_sensitive_value_rejected',
    '弱入口纯凭证形态必须 storage_sensitive_value_rejected',
  );
  assert.equal(countRows(driver), before, '弱入口纯凭证零写');
  before = countRows(driver);
  assert.throws(
    () => repository.appendAuditEvent(SCOPE, domainEvent({ event_id: 'evt-257-cred-repo', actor: syntheticCredential })),
    error => error.code === 'storage_sensitive_value_rejected',
    '强入口纯凭证形态必须 storage_sensitive_value_rejected',
  );
  assert.equal(countRows(driver), before, '强入口纯凭证零写');
  driver.close();
});

// ============================================================ CHR-05 成功路径零变化

test('CHR-05 成功路径零变化：config.change / host.toggle(managed_hosting) / host.toggle(trading_arm_gate) 两入口回读一致', () => {
  const { driver, store, repository } = makeDatabase();
  const combos = [
    { action: 'config.change', entity_type: 'settings', entity_id: 'risk' },
    { action: 'host.toggle', entity_type: 'managed_hosting', entity_id: 'managed_hosting:live' },
    { action: 'host.toggle', entity_type: 'trading_arm_gate', entity_id: 'trading_arm_gate:live' },
  ];
  const fields = ['event_id', 'occurred_at', 'actor', 'action', 'entity_type', 'entity_id', 'request_id',
    'before_state', 'after_state', 'reason_code', 'payload'];

  let seq = 0;
  for (const combo of combos) {
    seq += 1;
    const shared = {
      occurred_at: AT,
      actor: 'operator',
      request_id: `req-257-success-${seq}`,
      before_state: null,
      after_state: null,
      reason_code: null,
      payload: null,
      ...combo,
    };

    const storageInput = storageEvent({ ...shared, event_id: `evt-257-success-store-${seq}` });
    store.appendAuditEvent(storageInput);
    const domainInput = domainEvent({ ...shared, event_id: `evt-257-success-domain-${seq}` });
    repository.appendAuditEvent(SCOPE, domainInput);

    for (const [entry, input] of [['弱入口', storageInput], ['强入口', domainInput]]) {
      const row = readRow(driver, input.event_id);
      assert.ok(row, `${entry} ${combo.action}/${combo.entity_type} 应回读到行`);
      for (const field of fields) {
        assert.equal(row[field], input[field], `${entry} ${combo.action}/${combo.entity_type} 字段 ${field} 回读一致`);
      }
    }
  }
  driver.close();
});
