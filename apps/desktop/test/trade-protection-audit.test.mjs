/**
 * 保护写入的调用级审计（#209 契约 §8 A-01…A-14；REQ-G-06 证据来源）。
 *
 * 口径（实现契约 v1.1）：
 * - **真实链路**：真实 SQLite（`SqliteDriver`）+ 真实 `TradeRepository` +
 *   真实 `ProtectionManager`；不 mock 仓储写路径、不使用假 DOM。
 * - **只审计实际业务字段变更**：`state` / `trigger_price` / `quantity` /
 *   `kind` / `position_id` 五字段比较；仅 `updated_at` 变化不算变更。
 * - **标识语义**：真实请求标识优先（`request_id_kind='request'`），
 *   缺失时按 G6 用已建立的客户端意图标识兜底（`'intent_fallback'`）。
 * - **fail closed**：缺审计上下文 / 两个标识都缺或空白 → `trade_invalid_argument`
 *   `{ field: 'request_id' }`，且失败先于任何仓储写。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  ProtectionManager,
  SandboxExecutor,
  TradeRepository,
  createSqlProtectionEvidence,
  makeScope,
} from '../dist/trade/index.js';

const SCOPE = makeScope('sandbox', 'acct_alpha');
const OTHER_ACCOUNT_SCOPE = makeScope('sandbox', 'acct_beta');
const DEMO_SCOPE = makeScope('demo', 'acct_alpha');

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

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** 打开一个本机状态库（迁移已跑完）。 */
function openScope() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue-209-audit-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return { filePath, driver, repository: new TradeRepository(driver, SCOPE) };
}

/** 落一笔本地模拟成交（成交、订单、持仓、账本、意图一起写）。 */
function seedEntry(repository, options = {}) {
  const executor = new SandboxExecutor(repository);
  const instrument = options.instrument ?? INSTRUMENT;
  const side = options.side ?? 'buy';
  const clientOrderId = options.clientOrderId ?? 'ord-209-entry';
  return executor.execute({
    scope: SCOPE,
    intent_id: options.intent_id ?? `intent_${clientOrderId}`,
    client_order_id: clientOrderId,
    instrument,
    request: {
      client_order_id: clientOrderId,
      instId: instrument.instId,
      side,
      order_type: 'limit',
      limit_price: side === 'buy' ? '100.00' : '99.00',
      quantity: options.quantity ?? '2',
      reference_price: '99.50',
      slippage_rate: '0.001',
      matched_at: options.matchedAt ?? '2026-12-24T00:00:00Z',
      fill_plan: options.fillPlan ?? [{ quantity: options.quantity ?? '2' }],
    },
  });
}

function positionOf(repository, instId = INSTRUMENT.instId) {
  const position = repository.findPositionByInstrument(SCOPE, instId, 'strategy');
  assert.ok(position, `${instId} 策略持仓应当存在`);
  return position;
}

/**
 * 仓储调用计数器（代理模式）。
 *
 * - `total`：被调用的仓储方法总数（读 + 写）；
 * - `writes`：`upsertProtection` / `appendAuditEvent` 的调用次数；
 * - `failAudit`：`true` 时 `appendAuditEvent` 直接抛错（注入审计写失败）。
 */
function instrumentRepository(repository, { failAudit = false } = {}) {
  const counts = { total: 0, writes: 0, auditWrites: 0, protectionWrites: 0 };
  const proxy = new Proxy(repository, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args) => {
        counts.total += 1;
        if (property === 'appendAuditEvent') {
          counts.auditWrites += 1;
          counts.writes += 1;
          if (failAudit) {
            throw new Error('injected audit write failure');
          }
        }
        if (property === 'upsertProtection') {
          counts.protectionWrites += 1;
          counts.writes += 1;
        }
        return value.apply(target, args);
      };
    },
  });
  return { proxy, counts };
}

/** 审计事件（按请求标识检索）。 */
function eventsByRequest(repository, requestId, scope = SCOPE) {
  return repository.listAuditEvents(scope, { request_id: requestId });
}

function parseJson(value) {
  assert.equal(typeof value, 'string', 'JSON 字段应当是文本');
  return JSON.parse(value);
}

// ------------------------------------------------------------------ A-01

test('A-01 ensure 新建保护：恰 1 条 protection.update 事件，字段与库行一致', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a01', intent_id: 'intent_a01' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);

  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a01' },
  });

  const events = eventsByRequest(repository, 'test:trade-protection-audit:a01');
  assert.equal(events.length, 1);
  const event = events[0];
  assert.equal(event.action, 'protection.update');
  assert.equal(event.entity_type, 'protection');
  assert.equal(event.entity_id, created.protection_id);
  assert.equal(event.actor, 'strategy_a');
  assert.equal(event.request_id, 'test:trade-protection-audit:a01');
  assert.equal(event.occurred_at, '2026-12-24T00:01:00Z');
  assert.equal(event.before_state, null);
  assert.equal(event.reason_code, null);

  const row = repository.getProtection(SCOPE, created.protection_id);
  const after = parseJson(event.after_state);
  assert.deepEqual(Object.keys(after).sort(), [
    'kind',
    'position_id',
    'quantity',
    'state',
    'trigger_price',
  ]);
  assert.equal(after.state, row.state);
  assert.equal(after.trigger_price, row.trigger_price);
  assert.equal(after.quantity, row.quantity);
  assert.equal(after.kind, row.kind);
  assert.equal(after.position_id, row.position_id);

  const payload = parseJson(event.payload);
  assert.deepEqual(Object.keys(payload).sort(), [
    'applied',
    'kind',
    'operation',
    'position_id',
    'request_id_kind',
  ]);
  assert.equal(payload.operation, 'ensure');
  assert.equal(payload.request_id_kind, 'request');
  assert.equal(payload.applied, true);
  assert.equal(payload.kind, 'stop_loss');
  assert.equal(payload.position_id, position.position_id);
});

// ------------------------------------------------------------------ A-02

test('A-02 ensure 的非写入结论一律 0 事件（终态行 / 无已对清成交量 / 方向矩阵不通过）', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a02', intent_id: 'intent_a02' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);

  // (1) 方向矩阵不通过（多头止损价落在最新成交价上方）：不写库，0 事件。
  //     必须先于建保护判定，否则会先命中「已有终态行」分支。
  const wrong = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '105',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a02_wrongside' },
  });
  assert.equal(wrong.direction_decision, 'wrong_side');
  assert.equal(wrong.created, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a02_wrongside').length, 0);

  // (2) 已有终态行：原样返回，不复活，也不产生事件。
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a02_create' },
  });
  manager.transition({
    scope: SCOPE,
    protection_id: created.protection_id,
    to: 'canceled',
    now: '2026-12-24T00:03:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a02_cancel' },
  });
  const terminal = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:04:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a02_terminal' },
  });
  assert.equal(terminal.state, 'canceled');
  assert.equal(terminal.created, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a02_terminal').length, 0);

  // (2) 无已对清成交量：不写库，0 事件。
  const empty = openScope();
  const emptyManager = new ProtectionManager(
    empty.repository,
    createSqlProtectionEvidence(empty.driver),
  );
  const emptyPosition = {
    ...position,
    position_id: 'pos-empty',
    quantity: '0.00000000',
  };
  const emptyOutcome = emptyManager.ensure({
    scope: SCOPE,
    position: emptyPosition,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a02_nofill' },
  });
  assert.equal(emptyOutcome.state, 'none');
  assert.equal(emptyOutcome.created, false);
  assert.equal(eventsByRequest(empty.repository, 'test:trade-protection-audit:a02_nofill').length, 0);
});

// ------------------------------------------------------------------ A-03

test('A-03 tighten 收紧成功：恰 1 条事件，前后触发价可核对', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a03', intent_id: 'intent_a03' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a03_ensure' },
  });

  const tightened = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '97',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a03' },
  });
  assert.equal(tightened.decision, 'tightened');
  assert.equal(tightened.applied, true);

  const events = eventsByRequest(repository, 'test:trade-protection-audit:a03');
  assert.equal(events.length, 1);
  const before = parseJson(events[0].before_state);
  const after = parseJson(events[0].after_state);
  assert.equal(before.trigger_price, '95.00000000');
  assert.equal(after.trigger_price, '97.00000000');
  assert.equal(parseJson(events[0].payload).operation, 'tighten');
});

// ------------------------------------------------------------------ A-04

test('A-04 tighten 被拒：库行不变且 0 事件', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a04', intent_id: 'intent_a04' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a04_ensure' },
  });
  const before = repository.getProtection(SCOPE, created.protection_id);

  const loosened = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '94',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a04_loosen' },
  });
  assert.equal(loosened.decision, 'rejected_would_loosen');
  assert.equal(loosened.applied, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a04_loosen').length, 0);

  const equal = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '95',
    now: '2026-12-24T00:03:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a04_equal' },
  });
  assert.equal(equal.decision, 'unchanged');
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a04_equal').length, 0);

  const missing = manager.tighten({
    scope: SCOPE,
    position_id: 'pos-does-not-exist',
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '97',
    now: '2026-12-24T00:04:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a04_missing' },
  });
  assert.equal(missing.decision, 'not_found');
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a04_missing').length, 0);

  const after = repository.getProtection(SCOPE, created.protection_id);
  assert.equal(after.trigger_price, before.trigger_price);
  assert.equal(after.state, before.state);
  assert.equal(after.quantity, before.quantity);
});

// ------------------------------------------------------------------ A-05

test('A-05 transition：合法迁移恰 1 条，非法迁移抛原错误且 0 事件', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a05', intent_id: 'intent_a05' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a05_ensure' },
  });

  const moved = manager.transition({
    scope: SCOPE,
    protection_id: created.protection_id,
    to: 'failed',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a05' },
  });
  assert.equal(moved.state, 'failed');
  const events = eventsByRequest(repository, 'test:trade-protection-audit:a05');
  assert.equal(events.length, 1);
  const before = parseJson(events[0].before_state);
  const after = parseJson(events[0].after_state);
  assert.notEqual(before.state, after.state);
  assert.equal(before.state, 'active');
  assert.equal(after.state, 'failed');
  assert.equal(parseJson(events[0].payload).operation, 'transition');

  assert.throws(
    () =>
      manager.transition({
        scope: SCOPE,
        protection_id: created.protection_id,
        to: 'active',
        now: '2026-12-24T00:03:00Z',
        audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a05_illegal' },
      }),
    (error) => error.code === 'trade_invalid_argument',
  );
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a05_illegal').length, 0);
});

// ------------------------------------------------------------------ A-06

test('A-06 retire：applied 恰 1 条；applied=false 的四种情形 0 事件', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a06', intent_id: 'intent_a06' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a06_ensure' },
  });

  const retired = manager.retire({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    to: 'canceled',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a06' },
  });
  assert.equal(retired.applied, true);
  const events = eventsByRequest(repository, 'test:trade-protection-audit:a06');
  assert.equal(events.length, 1);
  const after = parseJson(events[0].after_state);
  assert.ok(['triggered', 'canceled'].includes(after.state));
  assert.equal(after.state, 'canceled');
  assert.equal(after.quantity, '0.00000000');
  assert.equal(parseJson(events[0].payload).operation, 'retire');

  // applied=false 的四种情形：无持仓 / 无保护 / 已终态 / 非法迁移降级失败。
  const noPosition = manager.retire({
    scope: SCOPE,
    position_id: 'pos-not-here',
    kind: 'stop_loss',
    to: 'canceled',
    now: '2026-12-24T00:03:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a06_nopos' },
  });
  assert.equal(noPosition.applied, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a06_nopos').length, 0);

  const noProtection = manager.retire({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'take_profit',
    to: 'canceled',
    now: '2026-12-24T00:04:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a06_noprot' },
  });
  assert.equal(noProtection.applied, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a06_noprot').length, 0);

  const alreadyTerminal = manager.retire({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    to: 'canceled',
    now: '2026-12-24T00:05:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a06_terminal' },
  });
  assert.equal(alreadyTerminal.applied, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a06_terminal').length, 0);

  // 非法迁移降级失败：把保护行改成 `none`（既不能 triggered 也不能 canceled）。
  const row = repository.getProtection(SCOPE, created.protection_id);
  repository.upsertProtection(SCOPE, { ...row, state: 'none' });
  const illegal = manager.retire({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    to: 'triggered',
    now: '2026-12-24T00:06:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a06_illegal' },
  });
  assert.equal(illegal.applied, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a06_illegal').length, 0);
});

// ------------------------------------------------------------------ A-07

test('A-07 缺审计要素 fail closed：trade_invalid_argument，零写库、零审计、失败先于仓储写', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a07', intent_id: 'intent_a07' });
  const position = positionOf(repository);
  const { proxy, counts } = instrumentRepository(repository);
  const manager = new ProtectionManager(proxy, createSqlProtectionEvidence(driver));

  const cases = [
    { name: 'audit 缺失', request: { scope: SCOPE, position, kind: 'stop_loss', trigger_price: '95', now: '2026-12-24T00:01:00Z' } },
    { name: '两个标识都缺', request: { scope: SCOPE, position, kind: 'stop_loss', trigger_price: '95', now: '2026-12-24T00:01:00Z', audit: { actor: 'strategy_a' } } },
    { name: '两个标识都空白', request: { scope: SCOPE, position, kind: 'stop_loss', trigger_price: '95', now: '2026-12-24T00:01:00Z', audit: { actor: 'strategy_a', request_id: '   ', intent_id: '  ' } } },
  ];

  for (const item of cases) {
    const before = { ...counts };
    assert.throws(
      () => manager.ensure(item.request),
      (error) => {
        assert.equal(error.code, 'trade_invalid_argument');
        assert.equal(error.detail.field, 'request_id');
        return true;
      },
      item.name,
    );
    assert.equal(counts.total, before.total, `${item.name}：失败前不得有任何仓储调用`);
    assert.equal(counts.writes, before.writes, `${item.name}：失败前不得有任何仓储写`);
  }

  assert.equal(
    repository.listAllProtections(SCOPE).length,
    0,
    'fail closed 不得留下保护行',
  );
  assert.equal(repository.listAuditEvents(SCOPE, {}).length, 0, 'fail closed 不得留下审计行');
});

// ------------------------------------------------------------------ A-08

test('A-08 标识语义：request / intent_fallback / 两者都给取 request_id', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a08', intent_id: 'intent_a08' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);

  manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a08_request' },
  });
  const requestEvents = eventsByRequest(repository, 'test:trade-protection-audit:a08_request');
  assert.equal(requestEvents.length, 1);
  assert.equal(parseJson(requestEvents[0].payload).request_id_kind, 'request');

  // 只给意图标识 → intent_fallback（用该持仓开仓订单已建立的意图标识）。
  // 用 tighten 而不是 ensure：ensure 字段未变不产生事件（幂等口径）。
  manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '97',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', intent_id: 'intent_a08' },
  });
  const fallbackEvents = eventsByRequest(repository, 'intent_a08');
  assert.equal(fallbackEvents.length, 1);
  assert.equal(parseJson(fallbackEvents[0].payload).request_id_kind, 'intent_fallback');
  assert.equal(fallbackEvents[0].request_id, 'intent_a08');

  // 两者都给 → 取 request_id，标 'request'。
  manager.retire({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    to: 'canceled',
    now: '2026-12-24T00:03:00Z',
    audit: {
      actor: 'strategy_a',
      request_id: 'test:trade-protection-audit:a08_both',
      intent_id: 'intent_a08_both_intent',
    },
  });
  const bothEvents = eventsByRequest(repository, 'test:trade-protection-audit:a08_both');
  assert.equal(bothEvents.length, 1);
  assert.equal(parseJson(bothEvents[0].payload).request_id_kind, 'request');
  assert.equal(eventsByRequest(repository, 'intent_a08_both_intent').length, 0);

  // 事件 request_id 与 entity_id 不同（不得用实体标识顶替）。
  for (const event of [...requestEvents, ...fallbackEvents, ...bothEvents]) {
    assert.notEqual(event.request_id, event.entity_id);
    assert.notEqual(event.request_id, position.position_id);
  }
});

// ------------------------------------------------------------------ A-09

test('A-09 审计写失败：同事务回滚，保护行不落库、错误抛出、审计 0 行', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a09', intent_id: 'intent_a09' });
  const position = positionOf(repository);
  const { proxy } = instrumentRepository(repository, { failAudit: true });
  const manager = new ProtectionManager(proxy, createSqlProtectionEvidence(driver));

  assert.throws(
    () =>
      manager.ensure({
        scope: SCOPE,
        position,
        kind: 'stop_loss',
        trigger_price: '95',
        now: '2026-12-24T00:01:00Z',
        audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a09' },
      }),
    /injected audit write failure/,
  );

  assert.equal(repository.listAllProtections(SCOPE).length, 0, '保护行不得落库');
  assert.equal(repository.listAuditEvents(SCOPE, {}).length, 0, '审计行不得落库');
});

// ------------------------------------------------------------------ A-10

test('A-10 外层事务：不嵌套事务（无 storage_nested_transaction），审计失败使外层整体回滚', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a10', intent_id: 'intent_a10' });
  const position = positionOf(repository);
  const { proxy } = instrumentRepository(repository, { failAudit: true });
  const manager = new ProtectionManager(proxy, createSqlProtectionEvidence(driver));

  assert.throws(
    () =>
      repository.writeTransaction(() =>
        manager.ensure({
          scope: SCOPE,
          position,
          kind: 'stop_loss',
          trigger_price: '95',
          now: '2026-12-24T00:01:00Z',
          audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a10' },
        }),
      ),
    (error) => {
      assert.notEqual(error.code, 'storage_nested_transaction');
      return true;
    },
  );

  assert.equal(repository.listAllProtections(SCOPE).length, 0, '外层事务应整体回滚');
  assert.equal(repository.listAuditEvents(SCOPE, {}).length, 0);
});

// ------------------------------------------------------------------ A-11

test('A-11 检索与重放：按请求标识可检回，多事件按追加序前后相接，跨模式 / 跨账户隔离', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a11', intent_id: 'intent_a11' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const requestId = 'test:trade-protection-audit:a11_chain';

  manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: requestId },
  });
  manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '97',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: requestId },
  });
  manager.retire({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    to: 'canceled',
    now: '2026-12-24T00:03:00Z',
    audit: { actor: 'strategy_a', request_id: requestId },
  });

  const events = eventsByRequest(repository, requestId);
  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map(event => parseJson(event.payload).operation),
    ['ensure', 'tighten', 'retire'],
  );
  // 前后状态逐条相接。
  assert.equal(events[0].before_state, null);
  for (let index = 1; index < events.length; index += 1) {
    assert.equal(
      events[index].before_state,
      events[index - 1].after_state,
      `第 ${index} 条的前状态应当接上一条的后状态`,
    );
  }

  // 跨账户 / 跨模式：检索为空。
  const otherAccount = new TradeRepository(driver, OTHER_ACCOUNT_SCOPE);
  assert.equal(eventsByRequest(otherAccount, requestId, OTHER_ACCOUNT_SCOPE).length, 0);
  const demo = new TradeRepository(driver, DEMO_SCOPE);
  assert.equal(eventsByRequest(demo, requestId, DEMO_SCOPE).length, 0);

  // 跨域写：抛 trade_scope_violation（写行的作用域与仓储绑定不一致）。
  assert.throws(
    () => otherAccount.appendAuditEvent(SCOPE, {
      event_id: 'protection.update:cross-domain:1',
      occurred_at: '2026-12-24T00:04:00Z',
      actor: 'strategy_a',
      action: 'protection.update',
      entity_type: 'protection',
      entity_id: 'cross-domain',
      request_id: 'test:trade-protection-audit:a11_cross',
      before_state: null,
      after_state: null,
      reason_code: null,
      payload: null,
    }, { idempotent: true }),
    (error) => error.code === 'trade_scope_violation',
  );
});

// ------------------------------------------------------------------ A-12

test('A-12 无绕过：protection.ts 无裸 SQL / 无审计表字面量；审计表仍 13 列；reason_code 恒 null', () => {
  const source = fs.readFileSync(
    new URL('../src/trade/protection.ts', import.meta.url),
    'utf8',
  );
  assert.equal(source.includes('audit_events'), false, 'protection.ts 不得出现审计表字面量');
  assert.equal(
    /\bINSERT\s+INTO\b/i.test(source),
    false,
    'protection.ts 不得出现插入语句',
  );
  assert.equal(
    /\bDELETE\s+FROM\b/i.test(source),
    false,
    'protection.ts 不得出现删除语句',
  );
  assert.equal(
    /\bUPDATE\s+[a-z_]+\s+SET\b/i.test(source),
    false,
    'protection.ts 不得出现更新语句',
  );

  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a12', intent_id: 'intent_a12' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  manager.ensure({
    scope: SCOPE,
    position: positionOf(repository),
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a12' },
  });

  const columns = driver.all('PRAGMA table_info(audit_events)');
  assert.equal(columns.length, 13, '审计表仍是 13 列');

  const events = repository.listAuditEvents(SCOPE, {});
  assert.equal(events.length, 1);
  assert.equal(events[0].reason_code, null, '不新增领域码：reason_code 恒 null');
});

// ------------------------------------------------------------------ A-13

test('A-13 actor 归属：策略调用点只产出 strategy_a / strategy_b，本票不产生 system / user 事件', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a13', intent_id: 'intent_a13' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  manager.ensure({
    scope: SCOPE,
    position: positionOf(repository),
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_b', request_id: 'test:trade-protection-audit:a13' },
  });
  const events = repository.listAuditEvents(SCOPE, {});
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'strategy_b');
  assert.equal(
    events.filter(event => event.actor === 'system' || event.actor === 'user').length,
    0,
    '本票不得产生 system / user 事件',
  );

  // 三个策略回放模块只允许出现 strategy_a / strategy_b 两种 actor。
  for (const file of ['strategy-a-v01.ts', 'strategy-a-v02.ts', 'strategy-b-v01.ts']) {
    const strategySource = fs.readFileSync(
      new URL(`../src/trade/${file}`, import.meta.url),
      'utf8',
    );
    assert.equal(strategySource.includes("actor: 'system'"), false, `${file} 不得冒充 system`);
    assert.equal(strategySource.includes("actor: 'user'"), false, `${file} 不得冒充 user`);
  }
});

// ------------------------------------------------------------------ A-14

test('A-14 回归：只收紧不放宽、数量不超已对清成交量、终态不复活、幂等不重复记事件', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, { clientOrderId: 'ord-a14', intent_id: 'intent_a14', quantity: '3' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);

  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a14' },
  });
  assert.equal(created.quantity, '3.00000000', '保护数量不超过已对清成交量');

  // 重复 ensure（字段未变）：不产生第二条事件（幂等）。
  const again = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a14' },
  });
  assert.equal(again.protection_id, created.protection_id);
  assert.equal(again.created, false);
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a14').length, 1, '字段未变不得重复记事件');

  // 只收紧不放宽。
  const loosened = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '90',
    now: '2026-12-24T00:03:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a14_loosen' },
  });
  assert.equal(loosened.applied, false);
  assert.equal(
    repository.getProtection(SCOPE, created.protection_id).trigger_price,
    '95.00000000',
  );

  // 终态不复活。
  manager.transition({
    scope: SCOPE,
    protection_id: created.protection_id,
    to: 'canceled',
    now: '2026-12-24T00:04:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a14_cancel' },
  });
  const revived = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:05:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a14_revive' },
  });
  assert.equal(revived.state, 'canceled', '终态保护不得复活');
  assert.equal(eventsByRequest(repository, 'test:trade-protection-audit:a14_revive').length, 0);
});

// ------------------------------------------- 序号回归（契约 v1.3 §3.4 补强）

/**
 * 审计事件序号必须取「该作用域内 `max(rowid)+1`」，**不得**用「作用域内条数 + 1」。
 *
 * 造数全部经仓储的强写入口 `TradeRepository.appendAuditEvent`（不直插审计表、
 * 不 mock 仓储写路径）：
 *
 * - 另一个作用域先写 5 条 → 在**全表** `rowid` 上制造间隙（`rowid` 跨作用域有间隙，
 *   因此「条数 + 1」与「`max(rowid)` + 1」在多作用域下本就不相等）；
 * - 本作用域再写 1200 条 → **超过** `listAuditEvents` 的分页上限
 *   （`DEFAULT_LIST_LIMIT=200` / `MAX_LIST_LIMIT=1000`），若按「条数 + 1」取值，
 *   计数会被截断在 1000，序号停滞 → 同一保护的第二次变更生成相同 `event_id`
 *   → 主键冲突 → 保护写入整体失败。
 */
test('序号回归：作用域内审计事件超过 1000 条后 seq 仍按 max(rowid)+1 递增，不产生重复 event_id', () => {
  const { driver, repository } = openScope();
  const otherAccount = new TradeRepository(driver, OTHER_ACCOUNT_SCOPE);

  const bulkEvent = (scope, eventId, entityId) => ({
    event_id: eventId,
    occurred_at: '2026-12-24T00:00:00Z',
    actor: 'strategy_a',
    action: 'test.bulk',
    entity_type: 'test_bulk',
    entity_id: entityId,
    request_id: 'test:trade-protection-audit:a15-bulk',
    before_state: null,
    after_state: null,
    reason_code: null,
    payload: null,
  });

  // (1) 另一个作用域 5 条：制造 rowid 间隙。
  for (let index = 1; index <= 5; index += 1) {
    otherAccount.appendAuditEvent(
      OTHER_ACCOUNT_SCOPE,
      bulkEvent(OTHER_ACCOUNT_SCOPE, `test.bulk.other:${index}`, `other-${index}`),
    );
  }
  // (2) 本作用域 1200 条：超过列表分页上限。
  repository.writeTransaction(() => {
    for (let index = 1; index <= 1200; index += 1) {
      repository.appendAuditEvent(
        SCOPE,
        bulkEvent(SCOPE, `test.bulk.same:${index}`, `same-${index}`),
      );
    }
  });

  const scopeEventCount = driver.get(
    'SELECT COUNT(*) AS count FROM audit_events WHERE mode = ? AND account_id = ?',
    [SCOPE.mode, SCOPE.account_id],
  ).count;
  assert.ok(scopeEventCount > 1000, '前置条件：同作用域审计事件数已超过 1000');
  assert.equal(
    repository.listAuditEvents(SCOPE, { limit: 1000 }).length,
    1000,
    '列表读取确实被分页上限截断（这正是序号不得由条数推导的原因）',
  );

  seedEntry(repository, { clientOrderId: 'ord-a15', intent_id: 'intent_a15' });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);

  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-24T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a15-ensure' },
  });
  // 同一保护的第二次变更：必须仍然成功落库（不得因 event_id 重复而失败）。
  const tightened = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '97',
    now: '2026-12-24T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection-audit:a15-tighten' },
  });
  assert.equal(tightened.applied, true);

  // 序号 = 该作用域内 max(rowid)+1 = 5（其它作用域）+ 1200（本作用域）+ 1 = 1206。
  const ensureEvent = eventsByRequest(repository, 'test:trade-protection-audit:a15-ensure')[0];
  const tightenEvent = eventsByRequest(repository, 'test:trade-protection-audit:a15-tighten')[0];
  assert.equal(ensureEvent.event_id, `protection.update:${created.protection_id}:1206`);
  assert.equal(tightenEvent.event_id, `protection.update:${created.protection_id}:1207`);
  assert.notEqual(ensureEvent.event_id, tightenEvent.event_id, '不得产生重复 event_id');
  assert.equal(
    repository
      .listAuditEvents(SCOPE, { entity_type: 'protection', entity_id: created.protection_id })
      .length,
    2,
  );
  assert.equal(
    repository.getProtection(SCOPE, created.protection_id).trigger_price,
    '97.00000000',
    '后续变更必须成功落库',
  );
});
