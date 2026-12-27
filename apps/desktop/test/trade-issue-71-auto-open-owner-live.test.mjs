/**
 * #71 零产品代码切片：唯一自动开仓所有者（REQ-T8-01）T8 语境验收。
 *
 * 契约：`docs/architecture/issue-71-implementation-contract.md` v1
 * （sha256 `1dd4f4c03ecef838b46c279bfebdb287bac95024eb25cf9c2901a41872f34647`）。
 *
 * 本文件只做**可观察验收**，不改任何产品代码：
 * - OA-01 同 `(mode, account_id)` 至多一行、owner 值域受限（SQLite 约束）；
 * - OA-02 缺行 `resolve()` 固定 `strategy_a` 且不写默认行；
 * - OA-03 `owner='none'` 两入口均 `display_only`、零意图/订单/成交/账本/风控变更，
 *   且同 scope 的手工减仓/平仓/撤单仍成功；
 * - OA-04 非所有者只展示、原因不落 `reason_code`；
 * - OA-05 持仓/未终态意图/未决订单分别阻断切换（只给三计数、零数据变更、重试不放宽）；
 * - OA-06 切换成功恰一条 `config.change` 审计、同请求幂等、异结果 `trade_duplicate_id`；
 * - OA-07 live 侧构造期/调用期均 `trade_mode_not_executable`、零写；
 * - OA-08 live 无 owner/入场类装配；IPC 通道仍为 13 条且无 owner 通道；
 * - OA-09 单一真值源静态守卫（注释/字符串抗误报）+ 运行期仅一张 owner 表；
 * - OA-10 七项边界扫描真实退出码 0。
 *
 * 夹具只用合成 account id（`acct_issue_71_*`），不读 `.env*`、不连 OKX。
 * `apps/desktop/src` 0 diff 由 `output/issue-71/` 的 git 证据给出（不放进测试，
 * 以免把「本切片零产品代码」误写成「src 永久冻结」）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { TradeSession } from '../dist/main/trade-session.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  AUTO_OPEN_OWNERS,
  AutoOpenOwnerStore,
  DEFAULT_AUTO_OPEN_OWNER,
  Decimal,
  ManualDesk,
  OwnerSwitchBlockedError,
  SandboxExecutor,
  StrategyAEntry,
  StrategyBEntry,
  TradeError,
  TradeRepository,
  TradingArmGate,
  buildBuyLimitPrice,
  makeScope,
  planEntry,
} from '../dist/trade/index.js';
import { buildDeterministicTradingAccount } from './replay-helpers.mjs';

const SCOPE = makeScope('sandbox', 'acct_issue_71_owner');
const LIVE_SCOPE = makeScope('live', 'acct_issue_71_live');
const CLOSE = '2026-12-27T00:00:00.125Z';
const at = offsetMs => new Date(Date.parse(CLOSE) + offsetMs).toISOString();
const NOW = at(0);
const SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T71';
const OTHER_SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T72';

/** #58 样本 S58-01：切换阻断期望值唯一来源（不在测试内手抄第二份）。 */
const S58_01 = JSON.parse(
  fs.readFileSync(new URL('../../../output/issue-58/samples/S58-01.json', import.meta.url), 'utf8'),
);

function sampleBlocker(blocker) {
  const found = S58_01.cases.find(item => item.blocker === blocker);
  assert.ok(found, `S58-01 缺少阻断样本 ${blocker}`);
  return found.expected;
}

const OPEN_GATE = Object.freeze({
  enabled: true, blocked: false, reason: 'open', domain_code: null, unlock_at_beijing: null,
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: CLOSE, offset_ms: '0' },
});

/**
 * 阻断态时间门：OA-03 用它证明 owner 闸早于时间门（F-3）。
 * 若 owner 闸被挪到时间门之后，回执原因会变成 `time_window_blocked` 而不是 owner 显示态。
 */
const BLOCKED_GATE = Object.freeze({
  enabled: true, blocked: true, reason: 'time_window_blocked', domain_code: 'time_window_blocked',
  unlock_at_beijing: '2026-12-28T08:00:00+08:00',
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: CLOSE, offset_ms: '0' },
});

const RISK_EVIDENCE = {
  max_age_ms: 1000,
  lockedRisk: () => '3.355',
  boundary: (scope, atTime) => ({ ...scope, at: atTime, unit: 'USDT', source: 'sandbox_history',
    reference: 'fixture-capital', day_budget: '357', swing_budget: '314', equity_ex_unrealized: '1000' }),
  snapshot: ({ mode, account_id, at: atTime, instId }) => ({ mode, account_id, evaluated_at: atTime,
    stop_risk_unit: 'USDT',
    products: [{ mode, account_id, instId, observed_at: atTime, source: 'sandbox_book',
      mark: { price: '100', unit: 'USDT/base', reference: 'sandbox_mark' }, positions: [],
      pnl: { unit: 'USDT', reference: 'sandbox_pnl', fee_basis: 'unbooked_only', gross: '0',
        unbooked_fee: '0', unbooked_funding: '0' } }] }),
};

const A_OPTIONS = {
  time_gate: () => OPEN_GATE,
  initial_risk_state: { day_anchor: '671', week_anchor: '671', high_water: '1000', halt_flags: '[]' },
  risk_evidence: RISK_EVIDENCE,
};

const B_OPTIONS = {
  time_gate: () => OPEN_GATE,
  initial_risk_state: { day_anchor: '671', week_anchor: '671', high_water: '1000', halt_flags: '[]' },
  risk_evidence: RISK_EVIDENCE,
};

/* -------------------------------------------------------------------------- */
/* 夹具                                                                        */
/* -------------------------------------------------------------------------- */

function fixture(context) {
  const directory = mkdtempSync(join(tmpdir(), 'trade-keel-71-'));
  const filePath = join(directory, 'issue71.sqlite3');
  const db = new SqliteDriver({ filePath, busyTimeoutMs: 0 });
  db.open();
  context.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  migrateUp(db);
  const repository = new TradeRepository(db, SCOPE);
  repository.upsertTradingAccount(SCOPE, buildDeterministicTradingAccount(SCOPE));
  return { db, repository };
}

function openSession(context, mode, accountId) {
  const directory = mkdtempSync(join(tmpdir(), 'trade-keel-71-session-'));
  const filePath = join(directory, 'issue71.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const session = new TradeSession({
    mode, accountId, databaseFilePath: filePath, now: () => NOW, timeGateTickMs: 0,
  });
  context.after(() => {
    session.close();
    driver.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { session, driver };
}

const COUNTED_TABLES = [
  'order_intents', 'orders', 'fills', 'ledger_entries', 'audit_events', 'risk_state',
  'positions', 'auto_open_owner',
];

function scopedCounts(db, scope = SCOPE) {
  return Object.fromEntries(COUNTED_TABLES.map(table => [
    table,
    db.get(`SELECT COUNT(*) AS count FROM ${table} WHERE mode = ? AND account_id = ?`,
      [scope.mode, scope.account_id]).count,
  ]));
}

/** 全表（不分 scope）计数：证明 live 构造/调用零写不依赖「该 scope 本来没行」。 */
function globalCounts(db) {
  const tables = db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .map(row => row.name);
  return Object.fromEntries(tables.map(table => [table, db.get(`SELECT COUNT(*) AS count FROM ${table}`).count]));
}

function auditByRequest(db, requestId, scope = SCOPE) {
  return db.all(
    `SELECT event_id, actor, action, entity_type, entity_id, before_state, after_state, reason_code, payload
       FROM audit_events WHERE mode = ? AND account_id = ? AND request_id = ?`,
    [scope.mode, scope.account_id, requestId],
  );
}

/* A 入口夹具（结构同 test/trade-strategy-a-entry.test.mjs） */
function sizingFor({ product = 'spot', close = '100', stop = '99.50', subBudget = '357' } = {}) {
  const result = planEntry({
    product, side: 'long', plan_price: buildBuyLimitPrice(Decimal.parse(close), Decimal.parse('0.01')).toString(),
    stop_price: stop, tick_size: '0.01', lot_size: '0.001', min_qty: '0.001', taker_fee_rate: '0.0005',
    equity: '671', total_risk_remaining: '10', sub_budget_remaining: subBudget, available_balance: '1000',
    user_limits: { max_quantity: '3' }, leverage: 1,
    ...(product === 'perp' ? { contract_value: '1', max_holding_hours: 24,
      funding: { rate_latest_settled: '0.0001', rate_estimated: '0.0001', interval_hours: 8 } } : {}),
  });
  assert.equal(result.ok, true);
  return result;
}

function instrumentFor({ base = 'BTC', product = 'spot' } = {}) {
  const instId = `${base}-USDT${product === 'perp' ? '-SWAP' : ''}`;
  return {
    instId, base_ccy: base, quote_ccy: 'USDT', tick_size: '0.01', lot_size: '0.001', min_qty: '0.001',
    maker_fee_rate: '0.0002', taker_fee_rate: '0.0005',
  };
}

function candidate({ base = 'BTC', product = 'spot', now = at(29999) } = {}) {
  const instrument = instrumentFor({ base, product });
  return {
    setup: 'v0.1', state: 'triggered', setup_id: `pullback-${instrument.instId}`,
    base_ccy: base, product, inst_id: instrument.instId,
    direction: 'long', setup_enabled: true, product_authorized: true,
    entry: {
      instrument,
      close_price: '100', quote: { price: '100', observed_at: now },
      sizing: sizingFor({ product, close: '100', stop: '99.50' }), bucket: 'day',
    },
  };
}

function batch({ base = 'BTC', now = at(29999), close = CLOSE, candidates = [candidate({ base, now })],
  suffix = SUFFIX, request = 'req-issue71:a-entry' } = {}) {
  return {
    base_ccy: base, now, trigger_close_at: close, candidates, intent_suffix: suffix, request_id: request,
    snapshot: { scope: SCOPE, base_ccy: base, voided_v01_setup_id: null, voided_v01_setup_ids: [] },
    v02_had_confirmed_breakout: false,
  };
}

function createAEntry(db, { timeGate = () => OPEN_GATE } = {}) {
  return new StrategyAEntry(db, SCOPE, { ...A_OPTIONS, time_gate: timeGate });
}

/* B 入口夹具（结构同 test/trade-strategy-b-entry.test.mjs） */
function bInput(overrides = {}) {
  const product = overrides.product ?? 'spot';
  const base = overrides.base ?? 'BTC';
  const now = overrides.now ?? at(29999);
  const close = overrides.close ?? CLOSE;
  const instrument = overrides.instrument ?? instrumentFor({ base, product });
  return {
    instrument,
    product,
    direction: 'long',
    close_price: overrides.close_price ?? '100',
    quote: overrides.quote ?? { price: '100', observed_at: now },
    // B v0.1 固定 swing 桶：沿用 B 入口既有夹具的 314 子预算。
    sizing: overrides.sizing ?? sizingFor({ product, subBudget: '314' }),
    trigger_close_at: close,
    now,
    request_id: overrides.request ?? 'req-issue71:b-entry',
    intent_suffix: overrides.suffix ?? SUFFIX,
  };
}

function createBEntry(db, { timeGate = () => OPEN_GATE, armGate = new TradingArmGate(SCOPE) } = {}) {
  return new StrategyBEntry(db, SCOPE, { ...B_OPTIONS, time_gate: timeGate, arm_gate: armGate });
}

function setOwner(owner, requestId, db) {
  return new AutoOpenOwnerStore(db, SCOPE).set(owner, { actor: 'user', request_id: requestId, occurred_at: NOW });
}

/* OA-05 占用夹具（结构同 test/trade-auto-open-owner.test.mjs） */
function seedStrategyPosition(repository) {
  repository.upsertPosition(SCOPE, {
    mode: SCOPE.mode, account_id: SCOPE.account_id, position_id: 'pos-issue71-1', instId: 'BTC-USDT',
    base_ccy: 'BTC', quote_ccy: 'USDT', ownership: 'strategy', direction: 'long', state: 'open',
    quantity: '0.10000000', average_entry_price: '100.00000000', realized_pnl: '0.00000000',
    margin: '10.00000000', leverage: '1.00000000',
    opened_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z',
  });
}

function seedNonterminalIntent(repository) {
  repository.ensureOrderIntent(SCOPE, 'intent-issue71-nonterminal',
    JSON.stringify({ source: 'strategy_a', instId: 'BTC-USDT', side: 'buy' }), NOW);
}

function seedOpenOrder(repository) {
  repository.ensureOrderIntent(SCOPE, 'intent-issue71-order',
    JSON.stringify({ source: 'strategy_a', instId: 'BTC-USDT', side: 'buy' }), NOW);
  repository.insertOrder(SCOPE, {
    mode: SCOPE.mode, account_id: SCOPE.account_id,
    client_order_id: 'order-issue71-1', intent_id: 'intent-issue71-order', exchange_order_id: null,
    instId: 'BTC-USDT', side: 'buy', order_type: 'limit', state: 'open',
    price: '1', quantity: '1.00000000', filled_quantity: '0.00000000', average_price: null,
    fee_total: '0.00000000', currency: 'USDT', reason_code: null, created_at: NOW, updated_at: NOW,
  });
}

/* -------------------------------------------------------------------------- */
/* 静态扫描工具                                                                */
/* -------------------------------------------------------------------------- */

/**
 * 去注释（保留字符串字面量）。
 *
 * OA-09 要抓的是**代码/字符串里的真值源引用**：注释里的提及是文档噪声，不该报；
 * 而表名本身总在 SQL 字符串里，所以不能连字符串一起删。字符串内的
 * `auto_open_owner_not_strategy_*` 由词边界排除（见下）。
 */
function stripComments(source) {
  let out = '';
  let index = 0;
  let state = 'code'; // code | line | block | single | double | template
  while (index < source.length) {
    const current = source[index];
    const next = source[index + 1];
    if (state === 'code') {
      if (current === '/' && next === '/') { state = 'line'; index += 2; continue; }
      if (current === '/' && next === '*') { state = 'block'; index += 2; continue; }
      if (current === "'") { state = 'single'; out += current; index += 1; continue; }
      if (current === '"') { state = 'double'; out += current; index += 1; continue; }
      if (current === '`') { state = 'template'; out += current; index += 1; continue; }
      out += current; index += 1; continue;
    }
    if (state === 'line') { if (current === '\n') { state = 'code'; out += current; } index += 1; continue; }
    if (state === 'block') {
      if (current === '*' && next === '/') { state = 'code'; index += 2; } else { index += 1; }
      continue;
    }
    if (current === '\\') { out += current + (next ?? ''); index += 2; continue; }
    if ((state === 'single' && current === "'") ||
        (state === 'double' && current === '"') ||
        (state === 'template' && current === '`')) {
      state = 'code';
    }
    out += current; index += 1;
  }
  return out;
}

/** 表名整词：`auto_open_owner`；`auto_open_owner_not_strategy_a` 不算（后随 `_`）。 */
const OWNER_TABLE_TOKEN = /(?<![A-Za-z0-9_])auto_open_owner(?![A-Za-z0-9_])/;
/** 领域存储类名整词。 */
const OWNER_STORE_TOKEN = /(?<![A-Za-z0-9_])AutoOpenOwnerStore(?![A-Za-z0-9_])/;

function hasOwnerToken(text) {
  return OWNER_TABLE_TOKEN.test(text) || OWNER_STORE_TOKEN.test(text);
}

function listSourceFiles(root) {
  const files = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(root);
  return files.sort();
}

const SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));
const DESKTOP_ROOT = fileURLToPath(new URL('..', import.meta.url));
const toRepoPath = absolute => relative(SRC_ROOT, absolute).split(sep).join('/');

/* -------------------------------------------------------------------------- */
/* OA-01：表约束                                                               */
/* -------------------------------------------------------------------------- */

test('#71 OA-01 同 (mode, account_id) 第二行被主键拒绝；非法 owner 被 CHECK 拒绝', context => {
  const { db } = fixture(context);
  const insert = (owner, updatedAt = NOW) => db.run(
    'INSERT INTO auto_open_owner (mode, account_id, owner, updated_at) VALUES (?, ?, ?, ?)',
    [SCOPE.mode, SCOPE.account_id, owner, updatedAt],
  );
  const rowCount = () => db.get(
    'SELECT COUNT(*) AS count FROM auto_open_owner WHERE mode = ? AND account_id = ?',
    [SCOPE.mode, SCOPE.account_id],
  ).count;
  // SqliteDriver 把 SQLite 约束错误包装成稳定 StorageError；原始约束信息在 detail.reason。
  const assertConstraint = pattern => error => {
    assert.equal(error.code, 'storage_sql_error');
    assert.match(error.detail.reason, pattern);
    return true;
  };

  assert.equal(rowCount(), 0);
  insert('none');
  assert.equal(rowCount(), 1);

  // 同键第二行：主键冲突，行数不变。
  assert.throws(() => insert('strategy_b'), assertConstraint(/UNIQUE constraint failed|PRIMARY KEY/i));
  assert.equal(rowCount(), 1);

  // 非法 owner 值：CHECK 拒绝，行数不变（先清空再试，避免被主键先拦掉）。
  db.run('DELETE FROM auto_open_owner WHERE mode = ? AND account_id = ?', [SCOPE.mode, SCOPE.account_id]);
  assert.equal(rowCount(), 0);
  assert.throws(() => insert('owner_typo'), assertConstraint(/CHECK constraint failed/i));
  assert.equal(rowCount(), 0);
  assert.deepEqual([...AUTO_OPEN_OWNERS], ['none', 'strategy_a', 'strategy_b']);
});

/* -------------------------------------------------------------------------- */
/* OA-02：缺行解析                                                             */
/* -------------------------------------------------------------------------- */

test('#71 OA-02 缺行连续 resolve() 固定 strategy_a，read() 为 null，表行数仍 0', context => {
  const { db } = fixture(context);
  const owner = new AutoOpenOwnerStore(db, SCOPE);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(owner.resolve(), 'strategy_a');
    assert.equal(owner.read(), null);
  }
  assert.equal(DEFAULT_AUTO_OPEN_OWNER, 'strategy_a');
  assert.equal(db.get(
    'SELECT COUNT(*) AS count FROM auto_open_owner WHERE mode = ? AND account_id = ?',
    [SCOPE.mode, SCOPE.account_id],
  ).count, 0);
});

/* -------------------------------------------------------------------------- */
/* OA-03：owner=none                                                           */
/* -------------------------------------------------------------------------- */

test('#71 OA-03 owner=none 两入口只出 display_only、零意图/订单/账本/风控变更，手工减仓/平仓/撤单仍成功', context => {
  const { db, repository } = fixture(context);
  setOwner('none', 'req-issue71:owner-none', db);
  const afterSet = scopedCounts(db);
  assert.equal(afterSet.auto_open_owner, 1);
  assert.equal(afterSet.audit_events, 1);

  // 阻断态时间门 + 未武装：两者都在 owner 闸之后，因此仍必须是 owner 显示态。
  const blockedA = createAEntry(db, { timeGate: () => BLOCKED_GATE });
  const a = blockedA.enter(batch({ request: 'req-issue71:oa03-a' }));
  assert.deepEqual(a, { kind: 'display_only', reason: 'auto_open_owner_not_strategy_a' });

  const unarmedB = createBEntry(db, { timeGate: () => BLOCKED_GATE, armGate: new TradingArmGate(SCOPE) });
  const b = unarmedB.enter(bInput({ request: 'req-issue71:oa03-b' }));
  assert.deepEqual(b, { kind: 'display_only', reason: 'auto_open_owner_not_strategy_b' });

  const afterEntries = scopedCounts(db);
  assert.deepEqual({
    order_intents: afterEntries.order_intents,
    orders: afterEntries.orders,
    fills: afterEntries.fills,
    ledger_entries: afterEntries.ledger_entries,
    risk_state: afterEntries.risk_state,
    positions: afterEntries.positions,
    auto_open_owner: afterEntries.auto_open_owner,
  }, {
    order_intents: 0, orders: 0, fills: 0, ledger_entries: 0,
    risk_state: 0, positions: 0, auto_open_owner: 1,
  });
  // 只多两条展示回执。
  assert.equal(afterEntries.audit_events, afterSet.audit_events + 2);

  for (const [requestId, reason] of [
    ['req-issue71:oa03-a', 'auto_open_owner_not_strategy_a'],
    ['req-issue71:oa03-b', 'auto_open_owner_not_strategy_b'],
  ]) {
    const rows = auditByRequest(db, requestId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'risk.reject');
    assert.equal(rows[0].reason_code, null, `${requestId} 展示原因不得落 reason_code`);
    assert.deepEqual(JSON.parse(rows[0].after_state), { kind: 'display_only', reason });
  }

  // 同 scope 手工路径：降险 / 平仓 / 撤单不受 owner 影响。
  const desk = new ManualDesk({
    repository,
    executor: new SandboxExecutor(repository),
    scope: SCOPE,
    instruments: [instrumentFor()],
    now: () => NOW,
    time_gate: () => OPEN_GATE,
  });
  const opened = desk.submit({
    client_order_id: 'issue71-manual-open', instId: 'BTC-USDT', side: 'buy', order_type: 'market',
    quantity: '0.010', reference_price: '100',
  }, { request_id: 'req_issue71:manual-open' });
  assert.equal(opened.state, 'filled');
  assert.ok(opened.position);

  const reduced = desk.closePosition(
    { position_id: opened.position.position_id, fraction: '0.5' },
    { request_id: 'req_issue71:manual-reduce' });
  assert.equal(reduced.state, 'filled');
  assert.equal(reduced.fills[0].quantity, '0.00500000');

  const closed = desk.closePosition(
    { position_id: opened.position.position_id },
    { request_id: 'req_issue71:manual-close' });
  assert.equal(closed.state, 'filled');
  assert.equal(repository.getPosition(SCOPE, opened.position.position_id).state, 'closed');

  const pending = desk.submit({
    client_order_id: 'issue71-manual-pending', instId: 'BTC-USDT', side: 'buy', order_type: 'limit',
    limit_price: '10', quantity: '1', reference_price: '100',
  }, { request_id: 'req_issue71:manual-pending' });
  assert.equal(pending.state, 'open');
  const canceled = desk.cancel(pending.client_intent_id, { request_id: 'req_issue71:manual-cancel' });
  assert.equal(canceled.state, 'canceled');

  // owner 未被手工路径改动。
  assert.equal(new AutoOpenOwnerStore(db, SCOPE).resolve(), 'none');
  assert.equal(db.get(
    'SELECT COUNT(*) AS count FROM auto_open_owner WHERE mode = ? AND account_id = ?',
    [SCOPE.mode, SCOPE.account_id],
  ).count, 1);
  assert.equal(desk.verifyConsistency().ok, true);
});

/* -------------------------------------------------------------------------- */
/* OA-04：非所有者                                                             */
/* -------------------------------------------------------------------------- */

test('#71 OA-04 A 入口遇 strategy_b、B 入口遇 strategy_a 均零写入，原因不落 reason_code', context => {
  // A 入口遇 strategy_b。
  {
    const { db } = fixture(context);
    setOwner('strategy_b', 'req-issue71:oa04-owner-b', db);
    const before = scopedCounts(db);
    const result = createAEntry(db).enter(batch({ request: 'req-issue71:oa04-a-on-b' }));
    assert.deepEqual(result, { kind: 'display_only', reason: 'auto_open_owner_not_strategy_a' });
    const after = scopedCounts(db);
    assert.deepEqual({
      order_intents: after.order_intents, orders: after.orders, fills: after.fills,
      ledger_entries: after.ledger_entries, risk_state: after.risk_state,
      positions: after.positions, auto_open_owner: after.auto_open_owner,
    }, {
      order_intents: 0, orders: 0, fills: 0, ledger_entries: 0,
      risk_state: 0, positions: 0, auto_open_owner: 1,
    });
    assert.equal(after.audit_events, before.audit_events + 1);
    const rows = auditByRequest(db, 'req-issue71:oa04-a-on-b');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason_code, null);
    assert.deepEqual(JSON.parse(rows[0].after_state),
      { kind: 'display_only', reason: 'auto_open_owner_not_strategy_a' });
  }

  // B 入口遇 strategy_a（owner 缺省解析值）。
  {
    const { db } = fixture(context);
    setOwner('strategy_a', 'req-issue71:oa04-owner-a', db);
    const before = scopedCounts(db);
    const result = createBEntry(db).enter(bInput({ request: 'req-issue71:oa04-b-on-a' }));
    assert.deepEqual(result, { kind: 'display_only', reason: 'auto_open_owner_not_strategy_b' });
    const after = scopedCounts(db);
    assert.deepEqual({
      order_intents: after.order_intents, orders: after.orders, fills: after.fills,
      ledger_entries: after.ledger_entries, risk_state: after.risk_state,
      positions: after.positions, auto_open_owner: after.auto_open_owner,
    }, {
      order_intents: 0, orders: 0, fills: 0, ledger_entries: 0,
      risk_state: 0, positions: 0, auto_open_owner: 1,
    });
    assert.equal(after.audit_events, before.audit_events + 1);
    const rows = auditByRequest(db, 'req-issue71:oa04-b-on-a');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason_code, null);
    assert.deepEqual(JSON.parse(rows[0].after_state),
      { kind: 'display_only', reason: 'auto_open_owner_not_strategy_b' });
  }
});

/* -------------------------------------------------------------------------- */
/* OA-05：切换前置校验                                                         */
/* -------------------------------------------------------------------------- */

const BLOCKER_CASES = [
  {
    key: 'strategy_position_open',
    seed: (_db, repository) => seedStrategyPosition(repository),
    clear: db => db.run('DELETE FROM positions WHERE mode = ? AND account_id = ?', [SCOPE.mode, SCOPE.account_id]),
    assertOccupancy: (db, repository) => {
      assert.equal(repository.getPosition(SCOPE, 'pos-issue71-1').state, 'open');
      assert.equal(repository.getPosition(SCOPE, 'pos-issue71-1').ownership, 'strategy');
      assert.equal(db.get('SELECT COUNT(*) AS count FROM positions WHERE mode = ? AND account_id = ?',
        [SCOPE.mode, SCOPE.account_id]).count, 1);
    },
  },
  {
    key: 'nonterminal_intent',
    seed: (_db, repository) => seedNonterminalIntent(repository),
    clear: db => db.run('DELETE FROM order_intents WHERE mode = ? AND account_id = ?', [SCOPE.mode, SCOPE.account_id]),
    assertOccupancy: db => {
      const row = db.get('SELECT state FROM order_intents WHERE mode = ? AND account_id = ? AND client_intent_id = ?',
        [SCOPE.mode, SCOPE.account_id, 'intent-issue71-nonterminal']);
      assert.equal(row.state, 'awaiting_submit');
    },
  },
  {
    key: 'open_order',
    seed: (_db, repository) => seedOpenOrder(repository),
    clear: db => {
      db.run('DELETE FROM orders WHERE mode = ? AND account_id = ?', [SCOPE.mode, SCOPE.account_id]);
      db.run('DELETE FROM order_intents WHERE mode = ? AND account_id = ?', [SCOPE.mode, SCOPE.account_id]);
    },
    assertOccupancy: db => {
      const row = db.get('SELECT state FROM orders WHERE mode = ? AND account_id = ? AND client_order_id = ?',
        [SCOPE.mode, SCOPE.account_id, 'order-issue71-1']);
      assert.equal(row.state, 'open');
    },
  },
];

test('#71 OA-05 持仓/未终态意图/未决订单各自阻断切换：只给三计数、零变更、清理后同请求成功', context => {
  const requestId = 'req_issue71:owner-switch-blocked';
  const options = { actor: 'user', request_id: requestId, occurred_at: NOW };

  for (const blocker of BLOCKER_CASES) {
    const expected = sampleBlocker(blocker.key);
    const { db, repository } = fixture(context);
    const owner = new AutoOpenOwnerStore(db, SCOPE);
    assert.equal(owner.resolve(), 'strategy_a');
    blocker.seed(db, repository);
    const seeded = scopedCounts(db);

    const blocked = error => {
      assert.ok(error instanceof OwnerSwitchBlockedError, `${blocker.key} 应抛 OwnerSwitchBlockedError`);
      assert.equal(error.code, 'owner_switch_blocked');
      assert.deepEqual(Object.keys(error.detail).sort(),
        ['intent_count', 'order_count', 'position_count'], '只允许三计数');
      assert.deepEqual({ ...error.detail }, expected.detail, `${blocker.key} 计数`);
      return true;
    };

    assert.throws(() => owner.set('strategy_b', options), blocked);

    // 拒绝：owner / 审计 / 占用全不变，且不自动平仓/撤单/转移。
    assert.equal(owner.resolve(), 'strategy_a');
    assert.deepEqual(scopedCounts(db), seeded, `${blocker.key} 拒绝后零数据变更`);
    blocker.assertOccupancy(db, repository);

    // 重试不放宽：占用仍在 → 同请求仍被拒，仍零写。
    assert.throws(() => owner.set('strategy_b', options), blocked);
    assert.deepEqual(scopedCounts(db), seeded, `${blocker.key} 重试后零数据变更`);
    assert.equal(auditByRequest(db, requestId).length, 0);

    // 清理占用后同一 request_id 可成功，且只写一条 config.change。
    blocker.clear(db);
    assert.deepEqual({ ...owner.switchBlockers() }, { position_count: 0, intent_count: 0, order_count: 0 });
    assert.equal(owner.set('strategy_b', options), 'strategy_b');
    assert.equal(owner.resolve(), 'strategy_b');
    const audits = auditByRequest(db, requestId);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'config.change');
    assert.equal(audits[0].entity_type, 'auto_open_owner');
  }
});

/* -------------------------------------------------------------------------- */
/* OA-06：切换成功审计与幂等                                                   */
/* -------------------------------------------------------------------------- */

test('#71 OA-06 切换成功恰一条 config.change（字段逐项）；同请求幂等；异结果 trade_duplicate_id', context => {
  const { db } = fixture(context);
  const owner = new AutoOpenOwnerStore(db, SCOPE);
  const requestId = 'req_issue71:owner-switch';
  const options = { actor: 'user', request_id: requestId, occurred_at: NOW };

  assert.equal(owner.set('strategy_b', options), 'strategy_b');
  assert.equal(owner.read(), 'strategy_b');

  const audits = auditByRequest(db, requestId);
  assert.equal(audits.length, 1);
  const [event] = audits;
  assert.equal(event.event_id, `evt_auto_open_owner_${requestId}`);
  assert.equal(event.actor, 'user');
  assert.equal(event.action, 'config.change');
  assert.equal(event.entity_type, 'auto_open_owner');
  assert.equal(event.entity_id, 'strategy_b');
  assert.deepEqual(JSON.parse(event.before_state), { owner: 'strategy_a' });
  assert.deepEqual(JSON.parse(event.after_state), { owner: 'strategy_b' });
  assert.equal(event.reason_code, null);
  assert.equal(event.payload, '{}');
  assert.equal(db.get('SELECT COUNT(*) AS count FROM auto_open_owner WHERE mode = ? AND account_id = ?',
    [SCOPE.mode, SCOPE.account_id]).count, 1);

  // 同 request_id 同结果：幂等，不新增审计。
  assert.equal(owner.set('strategy_b', options), 'strategy_b');
  assert.equal(auditByRequest(db, requestId).length, 1);

  // 同 request_id 不同结果：trade_duplicate_id，且不新增审计、不改 owner。
  assert.throws(() => owner.set('none', options), error => error.code === 'trade_duplicate_id');
  assert.equal(auditByRequest(db, requestId).length, 1);
  assert.equal(owner.resolve(), 'strategy_b');
});

/* -------------------------------------------------------------------------- */
/* OA-07：live 侧不可达                                                        */
/* -------------------------------------------------------------------------- */

test('#71 OA-07 live scope 构造 StrategyAEntry/StrategyBEntry 抛 trade_mode_not_executable 且零表变化', context => {
  const { db } = fixture(context);
  const before = globalCounts(db);
  for (const construct of [
    () => new StrategyAEntry(db, LIVE_SCOPE, A_OPTIONS),
    () => new StrategyBEntry(db, LIVE_SCOPE, B_OPTIONS),
  ]) {
    assert.throws(construct, error => {
      assert.ok(error instanceof TradeError);
      assert.equal(error.name, 'TradeError');
      assert.equal(error.code, 'trade_mode_not_executable');
      return true;
    });
  }
  assert.deepEqual(globalCounts(db), before, 'live 构造期不得写任何表');
});

test('#71 OA-07 live/demo 会话写入口同码零写（复跑 #63 口径，不触执行器）', context => {
  for (const mode of ['demo', 'live']) {
    const accountId = `acct_issue_71_${mode}_session`;
    const { session, driver } = openSession(context, mode, accountId);
    const before = globalCounts(driver);
    const execute = context.mock.method(SandboxExecutor.prototype, 'execute');

    assert.throws(() => session.submitIntent({
      mode, account_id: accountId, inst_id: 'BTC-USDT', side: 'buy', order_type: 'limit',
      limit_price: '99', quantity: '0.01', slippage_rate: '0',
    }), { code: 'trade_mode_not_executable' });
    assert.throws(() => session.cancelIntent({ client_intent_id: 'missing' }),
      { code: 'trade_mode_not_executable' });
    assert.throws(() => session.closePosition({ position_id: 'missing', fraction: '1' }),
      { code: 'trade_mode_not_executable' });
    if (mode === 'live') {
      assert.throws(() => session.appendForceExitAudit('explicit_quit:live', 'unknown'),
        { code: 'trade_mode_not_executable' });
    } else {
      // #63 口径：`appendForceExitAudit` 本就是虚拟盘专用写入口，demo 下不应被误判成拒绝路径。
      assert.equal(typeof session.appendForceExitAudit, 'function');
    }

    assert.equal(execute.mock.callCount(), 0, `${mode} 拒绝路径不得触及执行器`);
    assert.deepEqual(globalCounts(driver), before, `${mode} 拒绝路径零写`);
    assert.deepEqual(driver.all('SELECT * FROM audit_events'), []);
  }
});

/* -------------------------------------------------------------------------- */
/* OA-08：live 无装配 / IPC 通道                                               */
/* -------------------------------------------------------------------------- */

test('#71 OA-08 src/main、preload、renderer 对 owner 与入场类 0 引用', () => {
  const surfaces = ['main', 'preload', 'renderer'].map(name => join(SRC_ROOT, name));
  const forbidden = [
    /AutoOpenOwner/, /auto_open_owner/, /StrategyAEntry/, /StrategyBEntry/,
    /auto-open-owner/, /strategy-a-entry/, /strategy-b-entry/,
  ];
  let scanned = 0;
  for (const surface of surfaces) {
    assert.ok(fs.existsSync(surface), `${surface} 不存在`);
    for (const file of listSourceFiles(surface)) {
      const text = fs.readFileSync(file, 'utf8');
      scanned += 1;
      for (const pattern of forbidden) {
        assert.equal(pattern.test(text), false,
          `${toRepoPath(file)} 命中 live 禁引用 ${pattern}`);
      }
    }
  }
  assert.ok(scanned > 0, 'live 装配面必须存在且非空');
});

test('#71 OA-08 IPC 通道数仍为 13 且无 owner 通道', () => {
  const channels = Object.values(IPC_CHANNELS);
  assert.equal(Object.keys(IPC_CHANNELS).length, 13);
  assert.equal(channels.length, 13);
  assert.equal(new Set(channels).size, 13);
  for (const channel of channels) {
    assert.equal(/owner|auto[-_]?open/i.test(channel), false, `通道 ${channel} 不允许与 owner 相关`);
  }
});

/* -------------------------------------------------------------------------- */
/* OA-09：单一真值源                                                           */
/* -------------------------------------------------------------------------- */

const OWNER_FILE_ALLOWLIST = [
  'storage/migrations.ts',
  'trade/auto-open-owner.ts',
  'trade/index.ts',
  'trade/strategy-a-entry.ts',
  'trade/strategy-b-entry.ts',
].sort();

test('#71 OA-09 auto_open_owner/AutoOpenOwnerStore 出现面只允许五个文件（注释/字符串抗误报）', () => {
  // 扫描器自检：注释里的提及不报，字符串里的表名要报，展示态原因字符串不报。
  assert.equal(hasOwnerToken(stripComments('// 这里提到 auto_open_owner 只是注释')), false);
  assert.equal(hasOwnerToken(stripComments('/* AutoOpenOwnerStore 仅文档 */')), false);
  assert.equal(hasOwnerToken(stripComments("const reason = 'auto_open_owner_not_strategy_a';")), false);
  assert.equal(hasOwnerToken(stripComments("`auto_open_owner_not_strategy_b`")), false);
  assert.equal(hasOwnerToken(stripComments('`SELECT owner FROM auto_open_owner WHERE mode = ?`')), true);
  assert.equal(hasOwnerToken(stripComments('const store = new AutoOpenOwnerStore(db, scope);')), true);

  const hits = new Map();
  for (const file of listSourceFiles(SRC_ROOT).filter(item => item.endsWith('.ts'))) {
    if (hasOwnerToken(stripComments(fs.readFileSync(file, 'utf8')))) {
      hits.set(toRepoPath(file), true);
    }
  }
  const actual = [...hits.keys()].sort();
  assert.deepEqual(actual, OWNER_FILE_ALLOWLIST,
    `唯一真值源出现面漂移：${actual.join(', ')}`);
});

test('#71 OA-09 运行期仅一张 owner 表；迁移无第二张 owner 真值表', context => {
  const { db } = fixture(context);
  const ownerTables = db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) LIKE '%owner%'")
    .map(row => row.name)
    .sort();
  assert.deepEqual(ownerTables, ['auto_open_owner']);

  const migrations = stripComments(
    fs.readFileSync(join(SRC_ROOT, 'storage', 'migrations.ts'), 'utf8'));
  const created = [...migrations.matchAll(/CREATE TABLE\s+([A-Za-z0-9_]+)/g)]
    .map(match => match[1])
    .filter(name => name.toLowerCase().includes('owner'))
    .sort();
  // up 建唯一真值表；down 的「有行即回滚」守卫是临时表，不是第二张真值表。
  assert.deepEqual(created, ['_auto_open_owner_down_guard', 'auto_open_owner']);
});

/* -------------------------------------------------------------------------- */
/* OA-10：边界扫描                                                             */
/* -------------------------------------------------------------------------- */

const BOUNDARY_SCANS = [
  ['scan:credential', 'scan-credential-boundary.mjs'],
  ['scan:live', 'scan-live-readonly-boundary.mjs'],
  ['scan:safety', 'scan-live-safety-boundary.mjs'],
  ['scan:compat', 'scan-account-mode-compat-boundary.mjs'],
  ['scan:health', 'scan-live-health-boundary.mjs'],
  ['scan:trade', 'scan-trade-boundary.mjs'],
  ['scan:ipc', 'scan-ipc-boundary.mjs'],
];

test('#71 OA-10 七项边界扫描真实退出码 0 且套餐已接线', () => {
  const packageJson = JSON.parse(fs.readFileSync(join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  for (const [script] of BOUNDARY_SCANS) {
    assert.equal(typeof packageJson.scripts[script], 'string', `package.json 缺少 ${script}`);
  }
  for (const [script, file] of BOUNDARY_SCANS) {
    const scriptPath = join(DESKTOP_ROOT, 'scripts', file);
    assert.ok(fs.existsSync(scriptPath), `${script} 脚本缺失`);
    try {
      execFileSync(process.execPath, [scriptPath], {
        cwd: DESKTOP_ROOT, encoding: 'utf8', stdio: 'pipe',
        maxBuffer: 64 * 1024 * 1024, timeout: 120_000,
      });
    } catch (error) {
      assert.fail(`${script} 未以 0 退出（status=${error.status}）\n${error.stdout ?? ''}\n${error.stderr ?? ''}`);
    }
  }
});
