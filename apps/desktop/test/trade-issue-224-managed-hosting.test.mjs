/**
 * #224 / REQ-T8-02 / REQ-T8-04 / REQ-T8-05 验收：托管启停入口与状态机。
 *
 * 契约：`docs/architecture/issue-224-implementation-contract.md` v1.1
 * （sha256 `f966325fef635332e6f168ad3798fd44e0141d2f34b56cd3ae8c1c70a1058637`）。
 *
 * 覆盖 ST-01…ST-06、EN-01…EN-10、HL-01…HL-09、AU-01…AU-05 共 30 条断言。
 * 全部为本地临时 SQLite + 合成数据 + 测试替身端口：零真实网络、零真实凭证、零真实写。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ManagedConfigService } from '../dist/main/managed-config-service.js';
import { ManagedHostingService } from '../dist/main/managed-hosting-service.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { buildDrillRecoveryReport } from '../dist/main/live-safety-service.js';
import { LiveManagedHaltService } from '../dist/main/live-managed-halt-service.js';
import { maskLiveAccountId } from '../dist/main/live-health-view.js';
import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  SqliteDriver,
  migrateUp,
} from '../dist/storage/index.js';
import {
  AutoOpenOwnerStore,
  LiveHaltControl,
  MANAGED_HOSTING_AUDIT_KINDS,
  MANAGED_HOSTING_EVENTS,
  MANAGED_HOSTING_STATES,
  TradeRepository,
  TradingArmGate,
  createStaticProtectionPort,
  isManagedHostingEvent,
  isManagedHostingState,
  makeScope,
} from '../dist/trade/index.js';
import { DisabledExchangeTransport } from '../dist/trade/transport.js';
import {
  MANAGED_HOSTING_STATE_CONFLICT,
  MANAGED_HOSTING_TRANSITIONS,
  nextManagedHostingState,
} from '../dist/trade/managed-hosting.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_ROOT = path.join(PROJECT_ROOT, 'src');
const CONTRACT_BASE = '3764469cbde8ad9ab1b91b575f718715b4aa31c3';

/** 配置写入/确认时刻（上海 2026-12-27 08:00）。 */
const CONFIG_NOW = '2026-12-27T00:00:00.000Z';
/** 启用/停机事件时刻（上海 2026-12-27 10:00，周日）；日锚点 2026-12-27、周锚点 2026-12-21。 */
const AT = '2026-12-27T02:00:00Z';
const DAY = '2026-12-27';
const WEEK = '2026-12-21';
const EXPIRES = '2026-12-28T00:00:00.000Z';
const ACTOR = 'svc-operator';
const ACCOUNT = 'acct_issue_224_managed';
const BASE_INPUT = Object.freeze({
  reserve_ratio: '0.10000000',
  strategy: 'strategy_a',
  leverage: '1',
  on_disconnect: 'halt',
});

const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ============================================================ 通用夹具

function seedAccount(repository, scope) {
  repository.upsertTradingAccount(scope, {
    display_name: '224 合成账户',
    venue: 'okx',
    connection_state: 'connected',
    base_currency: 'USDT',
    created_at: CONFIG_NOW,
    updated_at: CONFIG_NOW,
  });
}

function seedRiskState(repository, scope, overrides = {}) {
  repository.upsertRiskState(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    base_equity: '1000.00000000',
    ratio: '0.10000000',
    total_equity: '1000.00000000',
    realized_pnl: '0.00000000',
    net_deposit: '1000.00000000',
    day_reserved: '0.00000000',
    swing_reserved: '0.00000000',
    day_anchor: JSON.stringify({ period_start: `${DAY}T00:00:00+08:00`, e: '1000.00000000' }),
    week_anchor: JSON.stringify({ period_start: `${WEEK}T00:00:00+08:00`, e: '1000.00000000' }),
    high_water: '1000.00000000',
    halt_flags: 'none',
    updated_at: AT,
    ...overrides,
  });
}

function haltInputs(overrides = {}) {
  const { day = {}, week = {}, ...rest } = overrides;
  return {
    halt_flags: 'none',
    locked_r: '100.00000000',
    high_water: '1000.00000000',
    adjusted_equity: '1000.00000000',
    day: { period: DAY, opening_e: '1000.00000000', net_pnl: '0.00000000', ...day },
    week: { period: WEEK, opening_e: '1000.00000000', net_pnl: '0.00000000', ...week },
    ...rest,
  };
}

function liveOrder(overrides = {}) {
  return {
    entity_id: 'exch_entry_0001',
    client_order_id: 'cli_entry_0001',
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'open',
    price: '90000.00000000',
    quantity: '0.01000000',
    filled_quantity: '0.00000000',
    average_price: null,
    fee_total: '0.00000000',
    currency: 'USDT',
    created_at: AT,
    updated_at: AT,
    confirmation: 'confirmed',
    ...overrides,
  };
}

function livePosition(overrides = {}) {
  return {
    entity_id: 'exch_pos_0001',
    position_id: 'pos_0001',
    instId: 'BTC-USDT',
    base_ccy: 'BTC',
    quote_ccy: 'USDT',
    ownership: 'strategy',
    direction: 'long',
    state: 'open',
    quantity: '0.01000000',
    average_entry_price: '90000.00000000',
    realized_pnl: '0.00000000',
    margin: '100.00000000',
    leverage: '10.00000000',
    opened_at: AT,
    updated_at: AT,
    confirmation: 'confirmed',
    ...overrides,
  };
}

function protectionOrder(overrides = {}) {
  return {
    entity_id: 'exch_prot_0001',
    protection_id: 'prot_0001',
    position_id: 'pos_0001',
    instId: 'BTC-USDT',
    kind: 'stop_loss',
    trigger_price: '85000.00000000',
    quantity: '0.01000000',
    state: 'active',
    updated_at: AT,
    confirmation: 'confirmed',
    ...overrides,
  };
}

function envelope(scope, entities) {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    source: 'live_readonly_confirmed',
    observed_at: AT,
    entities,
  };
}

function createOrdersPort(state) {
  return {
    async queryAccountReport(scope) {
      state.accountQueries += 1;
      return envelope(state.scope, [
        {
          entity_id: `acct_${scope.account_id}`,
          total_equity: state.equity,
          observed_at: AT,
          confirmation: 'confirmed',
        },
      ]);
    },
    async queryPositions() {
      state.positionQueries += 1;
      return envelope(state.scope, state.positions);
    },
    async queryOrders() {
      state.orderQueries += 1;
      return envelope(state.scope, state.orders);
    },
  };
}

/** 合成风险观测：#34 既有校验通过的最小自洽快照。 */
function createEvidence({ netPnl = '0.00000000', lockedRisk = '100.00000000', snapshot = true } = {}) {
  return {
    max_age_ms: 30000,
    lockedRisk() {
      return lockedRisk;
    },
    boundary() {
      return null;
    },
    snapshot(input) {
      if (!snapshot) return null;
      return {
        mode: input.mode,
        account_id: input.account_id,
        evaluated_at: input.at,
        stop_risk_unit: 'USDT',
        products: [
          {
            mode: input.mode,
            account_id: input.account_id,
            instId: input.instId,
            observed_at: input.at,
            source: 'account_snapshot',
            mark: { price: '90000.00000000', unit: 'USDT/base', reference: 'mark-ref' },
            positions: input.positions.map(position => ({
              position_id: position.position_id,
              instId: position.instId,
              ownership: position.ownership,
              quantity: position.quantity,
              stop_price: '85000.00000000',
              stop_reference: 'stop-ref',
              calculation_reference: 'calc-ref',
              stop_risk: '0.00000000',
            })),
            pnl: {
              unit: 'USDT',
              reference: 'pnl-ref',
              fee_basis: 'unbooked_only',
              gross: netPnl,
              unbooked_fee: '0.00000000',
              unbooked_funding: '0.00000000',
            },
          },
        ],
      };
    },
  };
}

function createCancelTransport({ writable = true, onCancel = null } = {}) {
  const transport = {
    name: 'issue-224-test-transport',
    writable,
    calls: [],
    async submitOrder() {
      throw new Error('本票不执行下单');
    },
    async cancelOrder(request) {
      transport.calls.push(request.exchange_order_id);
      if (onCancel !== null) onCancel(request.exchange_order_id);
      return { accepted: true, exchange_order_id: request.exchange_order_id, reason_code: null };
    },
  };
  return transport;
}

/** 以既有仓储方法为面、可单独注入失败的包装（不复制 SQL）。 */
function repositoryWrapper(repository, overrides = {}) {
  return {
    scope: repository.scope,
    assertScope: (...args) => repository.assertScope(...args),
    writeTransaction: body => repository.writeTransaction(body),
    findAuditEventByRequest: (...args) => repository.findAuditEventByRequest(...args),
    listAuditEvents: (...args) => repository.listAuditEvents(...args),
    appendAuditEvent: (scope, input) => repository.appendAuditEvent(scope, input),
    ...overrides,
  };
}

function createHarness(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk224-'));
  tempDirs.push(directory);
  const driver = new SqliteDriver({ filePath: path.join(directory, 'trade-keel.sqlite3') });
  driver.open();
  migrateUp(driver);

  const scope = makeScope('live', options.accountId ?? ACCOUNT);
  const repository = new TradeRepository(driver, scope);
  seedAccount(repository, scope);
  seedRiskState(repository, scope, options.risk ?? {});

  let configClock = CONFIG_NOW;
  let seq = 0;
  const configRepository = options.configRepository ?? repository;
  const config = new ManagedConfigService({
    db: driver,
    scope,
    repository: configRepository,
    now: () => configClock,
  });
  let consumeCalls = 0;
  const originalConsume = config.consume.bind(config);
  config.consume = input => {
    consumeCalls += 1;
    return originalConsume(input);
  };

  const owner = new AutoOpenOwnerStore(driver, scope);
  const gate = new TradingArmGate(scope);
  if (options.armed === true) gate.arm();
  const haltControl = new LiveHaltControl(scope, gate);

  const state = {
    scope,
    orders: [...(options.orders ?? [])],
    positions: [...(options.positions ?? [])],
    equity: options.equity ?? '1000.00000000',
    accountQueries: 0,
    positionQueries: 0,
    orderQueries: 0,
  };
  const protectionOrders = options.protectionOrders ?? [protectionOrder()];
  const protectionPort = createStaticProtectionPort(scope, protectionOrders, AT);
  const transport = options.transport ?? new DisabledExchangeTransport();
  const health = options.health ?? (() => ({ level: 'healthy', has_reconcile_result: true }));
  const realHalt = new LiveManagedHaltService({
    repository,
    database: driver,
    gate,
    halt: haltControl,
    ordersPort: createOrdersPort(state),
    protectionPort,
    transport,
    evidence: options.evidence ?? createEvidence(),
    health,
    now: () => AT,
  });

  let applyHaltCalls = 0;
  let resumeCalls = 0;
  const haltFacade = options.haltFacade ?? {
    applyHalt: input => {
      applyHaltCalls += 1;
      if (options.onApplyHalt !== undefined) return options.onApplyHalt(input, realHalt);
      return realHalt.applyHalt(input);
    },
    resume: input => {
      resumeCalls += 1;
      if (options.onResume !== undefined) return options.onResume(input, realHalt);
      return realHalt.resume(input);
    },
  };

  const hostingRepository = options.hostingRepository ?? repository;
  const hosting = new ManagedHostingService({
    repository: hostingRepository,
    db: driver,
    config,
    halt: haltFacade,
    owner,
    gate,
    now: () => AT,
  });

  const harness = {
    directory,
    driver,
    scope,
    repository,
    config,
    owner,
    gate,
    realHalt,
    haltFacade,
    hosting,
    transport,
    protectionPort,
    state,
    get consumeCalls() {
      return consumeCalls;
    },
    get applyHaltCalls() {
      return applyHaltCalls;
    },
    get resumeCalls() {
      return resumeCalls;
    },
    audits() {
      return repository.listAuditEvents(scope, { limit: 1000 });
    },
    maskedEntityId() {
      return `${scope.mode}:${maskLiveAccountId(scope.account_id)}`;
    },
    configAuditCount() {
      return Number(
        driver.get(
          `SELECT COUNT(*) AS total FROM audit_events
            WHERE mode = ? AND account_id = ? AND entity_type IN ('managed_config', 'managed_config_confirmation')`,
          [scope.mode, scope.account_id],
        ).total,
      );
    },
    ourRows() {
      return repository
        .listAuditEvents(scope, { entity_type: 'managed_hosting', limit: 1000 });
    },
    writeConfig(strategy = 'strategy_a', expires = EXPIRES) {
      const index = ++seq;
      config.setConfig({
        actor: ACTOR,
        request_id: `cfg-224-${index}`,
        occurred_at: CONFIG_NOW,
        ...BASE_INPUT,
        strategy,
      });
      config.confirm({
        actor: ACTOR,
        request_id: `confirm-224-${index}`,
        occurred_at: CONFIG_NOW,
        expires_at: expires,
      });
      return index;
    },
    confirm(expires = EXPIRES) {
      const index = ++seq;
      config.confirm({
        actor: ACTOR,
        request_id: `confirm-only-224-${index}`,
        occurred_at: CONFIG_NOW,
        expires_at: expires,
      });
      return index;
    },
    setConfigClock(value) {
      configClock = value;
    },
    tableCounts() {
      const tables = [
        'audit_events',
        'managed_config',
        'managed_config_confirmation',
        'instrument_authorizations',
        'risk_state',
        'orders',
        'positions',
        'order_intents',
        'fills',
      ];
      const counts = {};
      for (const table of tables) {
        counts[table] = Number(
          driver.get(`SELECT COUNT(*) AS total FROM ${table} WHERE mode = ? AND account_id = ?`, [
            scope.mode,
            scope.account_id,
          ]).total,
        );
      }
      return counts;
    },
    ctx(requestId, overrides = {}) {
      return { actor: ACTOR, request_id: requestId, occurred_at: AT, ...overrides };
    },
    resumeContext(overrides = {}) {
      return {
        actor: ACTOR,
        request_id: 'resume-224-default',
        occurred_at: AT,
        halt_inputs: haltInputs(),
        report: buildDrillRecoveryReport(scope, {
          unknown_state: false,
          uncovered_quantity: '0.00000000',
          halt_flags: 'none',
        }),
        protection: { status: 'confirmed', orders: [protectionOrder()] },
        ...overrides,
      };
    },
  };
  return harness;
}

function kindsOf(rows) {
  return rows.map(row => JSON.parse(row.payload ?? 'null')?.kind ?? null);
}

function errorCode(error) {
  return error?.code ?? error?.detail?.code ?? null;
}

// ============================================================ ST 状态机纯模块

test('ST-01 五态常量顺序与取值固定，非法输入值一律拒绝', () => {
  assert.deepEqual([...MANAGED_HOSTING_STATES], [
    'disabled',
    'enabled',
    'stopped',
    'estop',
    'pending_recovery',
  ]);
  assert.deepEqual([...MANAGED_HOSTING_EVENTS], [
    'enable',
    'disable',
    'estop',
    'halt_stop',
    'halt_unknown',
    'halt_none',
    'resume_settled',
  ]);
  for (const invalid of ['unknown', '', 'ENABLED', null, undefined, 0]) {
    assert.equal(isManagedHostingState(invalid), false, String(invalid));
  }
  assert.equal(isManagedHostingState('enabled'), true);
  assert.equal(
    nextManagedHostingState('running', 'enable').ok,
    false,
    '非法状态必须拒绝',
  );
  assert.equal(
    nextManagedHostingState('disabled', 'launch').ok,
    false,
    '非法事件必须拒绝',
  );
});

test('ST-02 转换表 9 个允许组合逐一返回目标态', () => {
  assert.equal(MANAGED_HOSTING_TRANSITIONS.length, 9);
  let allowed = 0;
  for (const transition of MANAGED_HOSTING_TRANSITIONS) {
    const result = nextManagedHostingState(transition.from, transition.event);
    assert.equal(result.ok, true, `${transition.from} + ${transition.event}`);
    assert.equal(result.state, transition.to, `${transition.from} + ${transition.event}`);
    if (transition.event === 'halt_none') {
      assert.equal(result.state, transition.from, 'halt_none 状态不变');
    }
    allowed += 1;
  }
  assert.equal(allowed, 9);
});

test('ST-03 其余 26 个组合全部 managed_hosting_state_conflict', () => {
  let rejected = 0;
  for (const state of MANAGED_HOSTING_STATES) {
    for (const event of MANAGED_HOSTING_EVENTS) {
      const allowed = MANAGED_HOSTING_TRANSITIONS.some(
        transition => transition.from === state && transition.event === event,
      );
      if (allowed) continue;
      const result = nextManagedHostingState(state, event);
      assert.equal(result.ok, false, `${state} + ${event}`);
      assert.equal(result.reason, MANAGED_HOSTING_STATE_CONFLICT);
      rejected += 1;
    }
  }
  assert.equal(rejected, 26, '5 态 × 7 事件 − 9 允许 = 26');
});

test('ST-04 halt_none 仅 enabled 允许且状态不变，其余拒绝', () => {
  const allowed = nextManagedHostingState('enabled', 'halt_none');
  assert.equal(allowed.ok, true);
  assert.equal(allowed.state, 'enabled');
  for (const state of ['disabled', 'stopped', 'estop', 'pending_recovery']) {
    const result = nextManagedHostingState(state, 'halt_none');
    assert.equal(result.ok, false, state);
    assert.equal(result.reason, MANAGED_HOSTING_STATE_CONFLICT);
  }
});

test('ST-05 纯函数零 IO：模块只 import 同目录相对模块、无时钟/存储/主进程能力', () => {
  const source = fs.readFileSync(path.join(SRC_ROOT, 'trade', 'managed-hosting.ts'), 'utf8');
  const imports = [...source.matchAll(/\bfrom\s+'([^']+)'/g)].map(match => match[1]);
  for (const specifier of imports) {
    assert.ok(
      specifier.startsWith('./') && !specifier.includes('..'),
      `managed-hosting.ts 只能 import 同目录相对模块：${specifier}`,
    );
  }
  for (const forbidden of [
    'node:',
    '../main',
    '../storage',
    'electron',
    'process.',
    'fetch(',
    'Date',
    'setTimeout',
    'setInterval',
    'Math.random',
    'fs.',
  ]) {
    assert.equal(source.includes(forbidden), false, `managed-hosting.ts 不得出现 ${forbidden}`);
  }
  // 注释之外不得有函数体级调用：本模块只有常量与纯查表。
  assert.equal(/\bnew\s+\w+\s*\(/.test(source), false, '不得构造任何对象');
});

test('ST-06 状态只以常量集合取值（无自造字符串）', () => {
  const source = fs.readFileSync(path.join(SRC_ROOT, 'trade', 'managed-hosting.ts'), 'utf8');
  assert.match(source, /export const MANAGED_HOSTING_STATES = \[/);
  for (const transition of MANAGED_HOSTING_TRANSITIONS) {
    assert.equal(isManagedHostingState(transition.from), true, `from 必须取自状态常量：${transition.from}`);
    assert.equal(isManagedHostingState(transition.to), true, `to 必须取自状态常量：${transition.to}`);
    assert.equal(isManagedHostingEvent(transition.event), true, `event 必须取自事件常量：${transition.event}`);
    if (transition.kind === null) {
      assert.equal(transition.event, 'halt_none', '只有无写的 halt_none 允许没有审计 kind');
      continue;
    }
    assert.ok(
      MANAGED_HOSTING_AUDIT_KINDS.includes(transition.kind),
      `kind 必须取自审计常量集合：${transition.kind}`,
    );
  }
  assert.equal(MANAGED_HOSTING_AUDIT_KINDS.length, 5);
  assert.equal(new Set(MANAGED_HOSTING_AUDIT_KINDS).size, 5, '审计 kind 必须两两去重');
  for (const kind of MANAGED_HOSTING_AUDIT_KINDS) {
    assert.match(kind, /^managed_hosting_/);
  }
  // 判别函数对集合外取值必须为假：常量集合之外的值不能冒充状态或事件。
  assert.equal(isManagedHostingState('no_such_state'), false);
  assert.equal(isManagedHostingEvent('no_such_event'), false);
});

// ============================================================ EN 启用

test('EN-01 配置缺任一字段 → managed_config_incomplete，missing 只含字段名，零写', () => {
  const cases = [
    { field: 'strategy', break: (h, scope) => h.driver.run(`UPDATE managed_config SET strategy = NULL WHERE mode = ? AND account_id = ?`, [scope.mode, scope.account_id]) },
    { field: 'whitelist', break: (h, scope) => h.driver.run(`DELETE FROM instrument_authorizations WHERE mode = ? AND account_id = ?`, [scope.mode, scope.account_id]) },
    { field: 'budget', break: (h, scope) => h.driver.run(`UPDATE managed_config SET reserve_ratio = NULL WHERE mode = ? AND account_id = ?`, [scope.mode, scope.account_id]) },
    { field: 'leverage', break: (h, scope) => h.driver.run(`UPDATE managed_config SET leverage = NULL WHERE mode = ? AND account_id = ?`, [scope.mode, scope.account_id]) },
    { field: 'on_disconnect', break: (h, scope) => h.driver.run(`UPDATE managed_config SET on_disconnect = NULL WHERE mode = ? AND account_id = ?`, [scope.mode, scope.account_id]) },
  ];
  for (const [index, entry] of cases.entries()) {
    const h = createHarness();
    h.writeConfig();
    entry.break(h, h.scope);
    const before = h.tableCounts();
    const outcome = h.hosting.enable(h.ctx(`en-01-${index + 1}`));
    assert.equal(outcome.ok, false, entry.field);
    assert.equal(outcome.reason, 'managed_config_incomplete', entry.field);
    assert.equal(outcome.state, 'disabled', entry.field);
    assert.equal(h.consumeCalls, 0, `${entry.field}：拒绝不得调 consume`);
    assert.deepEqual(h.tableCounts(), before, `${entry.field}：零写`);
    const validation = h.config.validateEnablement(h.scope, AT);
    assert.equal(validation.config_complete, false, entry.field);
    assert.deepEqual(validation.missing, [entry.field], `${entry.field}：只在 missing 字段名`);
    h.driver.close();
  }
});

test('EN-02 确认缺失/过期/digest 不一致/已消费/已撤销 → invalid 或 unavailable，零写', () => {
  const cases = [
    {
      name: '缺失',
      expected: 'managed_confirmation_invalid',
      setup: h => {
        h.writeConfig();
        h.driver.run(`DELETE FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`, [h.scope.mode, h.scope.account_id]);
      },
    },
    {
      name: '过期',
      expected: 'managed_confirmation_invalid',
      setup: h => {
        h.writeConfig('strategy_a', '2026-12-27T01:00:00Z');
      },
    },
    {
      name: 'digest 不一致',
      expected: 'managed_confirmation_invalid',
      setup: h => {
        h.writeConfig();
        h.driver.run(`UPDATE managed_config SET leverage = '2' WHERE mode = ? AND account_id = ?`, [h.scope.mode, h.scope.account_id]);
      },
    },
    {
      name: '已消费',
      expected: 'managed_confirmation_unavailable',
      setup: h => {
        h.writeConfig();
        const consumed = h.config.consume({ actor: ACTOR, request_id: 'en-02-direct-consume', occurred_at: CONFIG_NOW });
        assert.equal(consumed.ok, true, '直接消费用于构造已消费确认');
      },
    },
    {
      name: '已撤销',
      expected: 'managed_confirmation_invalid',
      setup: h => {
        h.writeConfig();
        h.config.revoke({ actor: ACTOR, request_id: 'en-02-revoke', occurred_at: CONFIG_NOW });
      },
    },
  ];
  for (const [index, entry] of cases.entries()) {
    const h = createHarness();
    entry.setup(h);
    const before = h.tableCounts();
    const consumeBefore = h.consumeCalls;
    const outcome = h.hosting.enable(h.ctx(`en-02-${index + 1}`));
    assert.equal(outcome.ok, false, entry.name);
    assert.equal(outcome.reason, entry.expected, entry.name);
    assert.equal(h.consumeCalls, consumeBefore, `${entry.name}：拒绝不得调 consume`);
    assert.deepEqual(h.tableCounts(), before, `${entry.name}：零写`);
    h.driver.close();
  }
});

test('EN-03 resolve()=none 或与配置 strategy 不一致 → managed_owner_conflict，零写', () => {
  const cases = [
    {
      name: 'owner=none',
      setup: h => {
        h.writeConfig('strategy_a');
        h.owner.set('none', { actor: ACTOR, request_id: 'en-03-owner-none', occurred_at: CONFIG_NOW });
      },
    },
    {
      name: '配置 strategy_b 与 owner strategy_a 不一致',
      setup: h => {
        h.writeConfig('strategy_b');
      },
    },
  ];
  for (const [index, entry] of cases.entries()) {
    const h = createHarness();
    entry.setup(h);
    const before = h.tableCounts();
    const outcome = h.hosting.enable(h.ctx(`en-03-${index + 1}`));
    assert.equal(outcome.ok, false, entry.name);
    assert.equal(outcome.reason, 'managed_owner_conflict', entry.name);
    assert.equal(h.consumeCalls, 0, `${entry.name}：拒绝不得调 consume`);
    assert.deepEqual(h.tableCounts(), before, `${entry.name}：零写`);
    h.driver.close();
  }
});

test('EN-04 状态非 disabled（四种）且确认有效 → managed_hosting_state_conflict，不调 consume，零写', async () => {
  const cases = [
    {
      name: 'enabled',
      drive: async h => {
        assert.equal(h.hosting.enable(h.ctx('en-04-enable')).ok, true);
      },
    },
    {
      name: 'stopped',
      drive: async h => {
        assert.equal(h.hosting.enable(h.ctx('en-04-enable')).ok, true);
        assert.equal((await h.hosting.disable(h.ctx('en-04-disable'))).state, 'stopped');
      },
    },
    {
      name: 'estop',
      drive: async h => {
        assert.equal(h.hosting.enable(h.ctx('en-04-enable')).ok, true);
        assert.equal((await h.hosting.estop(h.ctx('en-04-estop'))).state, 'estop');
      },
    },
    {
      name: 'pending_recovery',
      drive: async h => {
        assert.equal(h.hosting.enable(h.ctx('en-04-enable')).ok, true);
        const halted = await h.hosting.halt(h.ctx('en-04-halt'));
        assert.equal(halted.state, 'pending_recovery');
      },
      harness: { evidence: createEvidence({ snapshot: false }) },
    },
  ];
  for (const [index, entry] of cases.entries()) {
    const h = createHarness(entry.harness ?? {});
    h.writeConfig();
    await entry.drive(h);
    assert.notEqual(h.hosting.state, 'disabled', entry.name);
    h.confirm(); // 新确认：确保本条观察的是状态判定而非确认失效
    const before = h.tableCounts();
    const consumeBefore = h.consumeCalls;
    const outcome = h.hosting.enable(h.ctx(`en-04-reenable-${index + 1}`));
    assert.equal(outcome.ok, false, entry.name);
    assert.equal(outcome.reason, 'managed_hosting_state_conflict', entry.name);
    assert.equal(outcome.state, h.hosting.state, `${entry.name}：状态不变`);
    assert.equal(h.consumeCalls, consumeBefore, `${entry.name}：不得调 consume`);
    assert.deepEqual(h.tableCounts(), before, `${entry.name}：零写`);
    h.driver.close();
  }
});

test('EN-05 成功：consume 先于转换行、恰 2 行、enabled、闸门仍 disarmed、返回两 event_id', () => {
  const h = createHarness();
  h.writeConfig();
  const before = h.tableCounts();
  const request = h.ctx('en-05-enable');
  const outcome = h.hosting.enable(request);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, 'enabled');
  assert.equal(outcome.duplicate, false);
  assert.equal(outcome.reason, null);
  assert.equal(h.hosting.state, 'enabled');
  assert.equal(h.gate.isArmed, false, '启用不得 arm 闸门');

  const after = h.tableCounts();
  assert.equal(after.audit_events - before.audit_events, 2, '恰 2 行：consume 1 + 转换 1');
  const rows = h.driver.all(
    `SELECT event_id, rowid, entity_type, payload FROM audit_events
      WHERE mode = ? AND account_id = ? AND request_id = ? ORDER BY rowid`,
    [h.scope.mode, h.scope.account_id, request.request_id],
  );
  assert.equal(rows.length, 2);
  const consumeRow = rows.find(row => row.entity_type === 'managed_config_confirmation');
  const toggleRow = rows.find(row => row.entity_type === 'managed_hosting');
  assert.ok(consumeRow);
  assert.ok(toggleRow);
  assert.equal(JSON.parse(consumeRow.payload).kind, 'managed_confirmation_consume');
  assert.equal(JSON.parse(toggleRow.payload).kind, 'managed_hosting_enable');
  assert.ok(Number(toggleRow.rowid) > Number(consumeRow.rowid), 'consume 必须先于转换行落库');
  assert.equal(outcome.audit_event_id, toggleRow.event_id);
  assert.equal(outcome.confirmation_audit_event_id, consumeRow.event_id);
  assert.equal(outcome.audit_event_id, 'host.toggle:managed_hosting:en-05-enable');
  assert.equal(
    h.audits().filter(row => row.entity_type === 'managed_hosting').length,
    1,
  );
});

test('EN-06 同 request_id 重放 duplicate=true 零新增；kind 不符抛 trade_duplicate_id', async () => {
  const h = createHarness();
  h.writeConfig();
  const request = h.ctx('en-06-enable');
  const first = h.hosting.enable(request);
  assert.equal(first.ok, true);
  const auditCount = h.tableCounts().audit_events;

  const replay = h.hosting.enable(request);
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.state, 'enabled');
  assert.equal(replay.audit_event_id, first.audit_event_id);
  assert.equal(h.tableCounts().audit_events, auditCount, '重放零新增行');
  assert.equal(h.consumeCalls, 1, '重放不得再调 consume');

  const before = h.tableCounts();
  await assert.rejects(
    () => h.hosting.disable(request),
    error => errorCode(error) === 'trade_duplicate_id',
  );
  assert.equal(h.hosting.state, 'enabled', '跨类拒绝不得改状态');
  assert.deepEqual(h.tableCounts(), before, '跨类拒绝零写');
});

test('EN-07 确认已消费（任意状态、任意 request_id）→ unavailable；enabled + 有效确认 → state_conflict', () => {
  const h = createHarness();
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('en-07-first')).ok, true);
  const before = h.tableCounts();
  const consumeBefore = h.consumeCalls;

  const outcome = h.hosting.enable(h.ctx('en-07-second'));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'managed_confirmation_unavailable');
  assert.equal(outcome.state, 'enabled');
  assert.equal(h.consumeCalls, consumeBefore, '拒绝不得调 consume');
  assert.deepEqual(h.tableCounts(), before, '零写');

  // 有效确认 + enabled：先命中④状态（与 EN-04 同因）。
  h.confirm();
  const validBefore = h.tableCounts();
  const validConsumeBefore = h.consumeCalls;
  const valid = h.hosting.enable(h.ctx('en-07-third'));
  assert.equal(valid.ok, false);
  assert.equal(valid.reason, 'managed_hosting_state_conflict');
  assert.equal(valid.state, 'enabled');
  assert.equal(h.consumeCalls, validConsumeBefore, '状态冲突不得调 consume');
  assert.deepEqual(h.tableCounts(), validBefore, '状态冲突零写');
});

test('EN-08 注入 consume 审计失败 → 回滚、抛错、状态 disabled、0 行；同 request 重试成功', () => {
  const h = createHarness();
  h.writeConfig();

  let failOnce = true;
  const flakyConfigRepository = repositoryWrapper(h.repository, {
    appendAuditEvent: (scope, input) => {
      if (failOnce && input.entity_type === 'managed_config_confirmation') {
        failOnce = false;
        throw new Error('injected consume audit failure');
      }
      return h.repository.appendAuditEvent(scope, input);
    },
  });
  const flakyConfig = new ManagedConfigService({
    db: h.driver,
    scope: h.scope,
    repository: flakyConfigRepository,
    now: () => CONFIG_NOW,
  });
  const hosting = new ManagedHostingService({
    repository: h.repository,
    db: h.driver,
    config: flakyConfig,
    halt: h.haltFacade,
    owner: h.owner,
    gate: h.gate,
    now: () => AT,
  });

  const before = h.tableCounts();
  const request = h.ctx('en-08-enable');
  assert.throws(() => hosting.enable(request), /injected consume audit failure/);
  assert.equal(hosting.state, 'disabled', '状态保持 disabled');
  assert.deepEqual(
    h.driver.get(
      `SELECT consumed_at FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`,
      [h.scope.mode, h.scope.account_id],
    ).consumed_at,
    null,
    '消费标记必须随事务回滚',
  );
  assert.equal(h.tableCounts().audit_events, before.audit_events, '不得留半条审计');

  const retry = hosting.enable(request);
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, false);
  assert.equal(hosting.state, 'enabled');
  assert.equal(h.tableCounts().audit_events, before.audit_events + 2, '重试落 2 行');
});

test('EN-09 注入转换行审计失败（consume 已成功）→ 抛错、状态 disabled；同 request 再调 unavailable', () => {
  const h = createHarness();
  h.writeConfig();

  let failManaged = true;
  const flakyHostingRepository = repositoryWrapper(h.repository, {
    appendAuditEvent: (scope, input) => {
      if (failManaged && input.entity_type === 'managed_hosting') {
        failManaged = false;
        throw new Error('injected transition audit failure');
      }
      return h.repository.appendAuditEvent(scope, input);
    },
  });
  const hosting = new ManagedHostingService({
    repository: flakyHostingRepository,
    db: h.driver,
    config: h.config,
    halt: h.haltFacade,
    owner: h.owner,
    gate: h.gate,
    now: () => AT,
  });

  const before = h.tableCounts();
  const request = h.ctx('en-09-enable');
  assert.throws(() => hosting.enable(request), /injected transition audit failure/);
  assert.equal(hosting.state, 'disabled', '状态保持 disabled');
  assert.equal(
    h.tableCounts().audit_events - before.audit_events,
    1,
    'consume 行已落库（1 行），转换行 0 行',
  );
  assert.notEqual(
    h.driver.get(
      `SELECT consumed_at FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`,
      [h.scope.mode, h.scope.account_id],
    ).consumed_at,
    null,
    '确认已消费',
  );

  const retry = hosting.enable(request);
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'managed_confirmation_unavailable');
  assert.equal(
    h.tableCounts().audit_events - before.audit_events,
    1,
    '重试零新增行（恢复路径：新确认 + 新 request_id）',
  );
});

test('EN-10 所有拒绝路径业务表与审计行数前后不变（含 WHITELIST/确认行）', async () => {
  const cases = [
    {
      name: '配置不完整',
      harness: {},
      setup: h => {
        h.writeConfig();
        h.driver.run(`UPDATE managed_config SET leverage = NULL WHERE mode = ? AND account_id = ?`, [
          h.scope.mode,
          h.scope.account_id,
        ]);
      },
      run: h => h.hosting.enable(h.ctx('en-10-incomplete')),
    },
    {
      name: '确认缺失',
      harness: {},
      setup: h => {
        h.writeConfig();
        h.driver.run(`DELETE FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`, [
          h.scope.mode,
          h.scope.account_id,
        ]);
      },
      run: h => h.hosting.enable(h.ctx('en-10-no-confirm')),
    },
    {
      name: '所有者冲突',
      harness: {},
      setup: h => {
        h.writeConfig();
        h.owner.set('none', { actor: ACTOR, request_id: 'en-10-owner', occurred_at: CONFIG_NOW });
      },
      run: h => h.hosting.enable(h.ctx('en-10-owner')),
    },
    {
      name: '状态冲突（已启用）',
      harness: {},
      setup: h => {
        h.writeConfig();
        assert.equal(h.hosting.enable(h.ctx('en-10-first')).ok, true);
        h.confirm();
      },
      run: h => h.hosting.enable(h.ctx('en-10-second')),
    },
    {
      name: '状态冲突（disabled 下 disable）',
      harness: {},
      setup: () => {},
      run: h => h.hosting.disable(h.ctx('en-10-disable')),
    },
    {
      name: '恢复被拒（disabled 下 resume）',
      harness: {},
      setup: () => {},
      run: h => h.hosting.resume(h.resumeContext({ request_id: 'en-10-resume' })),
    },
  ];
  for (const entry of cases) {
    const h = createHarness(entry.harness);
    entry.setup(h);
    const before = h.tableCounts();
    const outcome = await entry.run(h);
    assert.equal(outcome.ok, false, entry.name);
    assert.deepEqual(h.tableCounts(), before, `${entry.name}：业务表与审计行数不变`);
    h.driver.close();
  }
});

// ============================================================ HL 停用 / 急停 / 停机评估 / 恢复

test('HL-01 disable：armed 时 #74 写 managed_halt/撤单并停用；disarmed 时其零行；两者都写 1 条 disable', async () => {
  let armedHarness;
  const transport = createCancelTransport({
    onCancel: entityId => {
      armedHarness.state.orders = armedHarness.state.orders.filter(order => order.entity_id !== entityId);
    },
  });
  armedHarness = createHarness({
    armed: true,
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    transport,
  });
  armedHarness.writeConfig();
  assert.equal(armedHarness.hosting.enable(armedHarness.ctx('hl-01-enable')).ok, true);
  assert.equal(armedHarness.gate.isArmed, true, '启用不 arm，闸门由夹具显式置一');
  const armedOutcome = await armedHarness.hosting.disable(armedHarness.ctx('hl-01-disable'));

  assert.equal(armedOutcome.ok, true);
  assert.equal(armedOutcome.state, 'stopped');
  assert.equal(armedOutcome.changed, true);
  assert.equal(armedHarness.gate.isArmed, false, '停用后闸门必须关闭');
  const armedRows = armedHarness.audits();
  assert.equal(
    armedRows
      .filter(row => row.entity_type === 'managed_hosting')
      .filter(row => JSON.parse(row.payload).kind === 'managed_hosting_disable').length,
    1,
    '本服务恰一条 disable 行',
  );
  const toggleRows = armedRows.filter(
    row => row.action === 'host.toggle' && row.entity_type === 'trading_arm_gate',
  );
  assert.equal(toggleRows.length, 1, 'armed 时 #74 至少写 1 条 managed_halt 行');
  assert.equal(JSON.parse(toggleRows[0].payload).kind, 'managed_halt');
  assert.equal(JSON.parse(toggleRows[0].payload).trigger, 'manual_estop');
  const cancelRows = armedRows.filter(
    row => row.entity_type === 'managed_halt' && row.action === 'config.change',
  );
  assert.equal(cancelRows.length, 1, '有撤单目标时另有 managed_halt_cancel 行');
  assert.equal(JSON.parse(cancelRows[0].payload).kind, 'managed_halt_cancel');
  assert.deepEqual(transport.calls, ['exch_entry_open'], '入场单必须被撤');
  assert.deepEqual(armedHarness.state.orders, [], '撤单后观测集不含该入场单');
  const disarmRow = armedHarness
    .ourRows()
    .find(row => JSON.parse(row.payload).kind === 'managed_hosting_disable');
  assert.ok(disarmRow);
  assert.equal(JSON.parse(disarmRow.payload).kind, 'managed_hosting_disable');
  assert.deepEqual(JSON.parse(disarmRow.before_state), { state: 'enabled' });
  assert.deepEqual(JSON.parse(disarmRow.after_state), { state: 'stopped' });

  const disarmed = createHarness();
  disarmed.writeConfig();
  assert.equal(disarmed.hosting.enable(disarmed.ctx('hl-01-enable')).ok, true);
  const auditBefore = disarmed.audits().length;
  const disarmedOutcome = await disarmed.hosting.disable(disarmed.ctx('hl-01-disable'));
  assert.equal(disarmedOutcome.state, 'stopped');
  const newRows = disarmed.audits().filter(row => row.request_id === 'hl-01-disable');
  assert.equal(newRows.length, 1, 'armed=false 时 #74 零行，只有本服务 1 行');
  assert.equal(JSON.parse(newRows[0].payload).kind, 'managed_hosting_disable');
  assert.equal(disarmed.audits().length, auditBefore + 1, '总共只增 1 行');
});

test('HL-02 estop：同一 #74 停机口径，目标 estop，本服务行 kind managed_hosting_estop', async () => {
  const h = createHarness({ armed: true, orders: [], positions: [livePosition()] });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-02-enable')).ok, true);
  const outcome = await h.hosting.estop(h.ctx('hl-02-estop'));
  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, 'estop');
  assert.equal(h.gate.isArmed, false);
  const rows = h.audits();
  const ours = rows
    .filter(row => row.entity_type === 'managed_hosting')
    .filter(row => JSON.parse(row.payload).kind === 'managed_hosting_estop');
  assert.equal(ours.length, 1);
  assert.equal(JSON.parse(ours[0].payload).kind, 'managed_hosting_estop');
  assert.deepEqual(JSON.parse(ours[0].after_state), { state: 'estop' });
  const toggle = rows.find(
    row => row.action === 'host.toggle' && row.entity_type === 'trading_arm_gate',
  );
  assert.ok(toggle, '#74 写停机行');
  assert.equal(JSON.parse(toggle.payload).trigger, 'manual_estop');
});

test('HL-03 halt(assess)：stop→stopped、unknown→pending_recovery、none→状态不变且零本服务行', async () => {
  // stop：日亏损恰等于阈值。
  let h = createHarness({
    orders: [liveOrder({ entity_id: 'exch_entry_open', client_order_id: 'cli_entry_open' })],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
  });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-03-enable')).ok, true);
  const stop = await h.hosting.halt(h.ctx('hl-03-stop'));
  assert.equal(stop.ok, true);
  assert.equal(stop.state, 'stopped');
  assert.equal(stop.changed, true);
  const stopRow = h
    .ourRows()
    .find(row => JSON.parse(row.payload).kind === 'managed_hosting_halt');
  assert.ok(stopRow);
  assert.equal(JSON.parse(stopRow.payload).kind, 'managed_hosting_halt');
  assert.equal(JSON.parse(stopRow.payload).halt_status, 'stop');
  assert.equal(JSON.parse(stopRow.payload).reason_code, 'risk_daily_stop');
  assert.deepEqual(JSON.parse(stopRow.after_state), {
    state: 'stopped',
    halt_status: 'stop',
    reason_code: 'risk_daily_stop',
  });

  // unknown：证据不可用 → fail-closed。
  h = createHarness({
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ snapshot: false }),
  });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-03-enable')).ok, true);
  const unknown = await h.hosting.halt(h.ctx('hl-03-unknown'));
  assert.equal(unknown.ok, true);
  assert.equal(unknown.state, 'pending_recovery');
  assert.equal(unknown.reason_code, 'unknown_state_reconcile_required');
  const unknownRow = h
    .ourRows()
    .find(row => JSON.parse(row.payload).kind === 'managed_hosting_halt');
  assert.ok(unknownRow);
  assert.equal(JSON.parse(unknownRow.payload).kind, 'managed_hosting_halt');
  assert.equal(JSON.parse(unknownRow.payload).halt_status, 'unknown');
  assert.equal(
    JSON.parse(unknownRow.payload).reason_code,
    'unknown_state_reconcile_required',
  );
  assert.deepEqual(JSON.parse(unknownRow.after_state).state, 'pending_recovery');

  // none：无停机，状态不变且零本服务行。
  h = createHarness({ orders: [liveOrder()], positions: [livePosition()] });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-03-enable')).ok, true);
  const auditBefore = h.audits().length;
  const none = await h.hosting.halt(h.ctx('hl-03-none'));
  assert.equal(none.ok, true);
  assert.equal(none.state, 'enabled');
  assert.equal(none.changed, false);
  assert.equal(none.audit_event_id, '');
  assert.equal(h.audits().length, auditBefore, 'halt_none 零本服务行');
  assert.equal(h.ourRows().filter(row => row.request_id === 'hl-03-none').length, 0);
});

test('HL-04 不自动恢复：无定时器/订阅，停机后重复读状态恒定', async () => {
  const h = createHarness();
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-04-enable')).ok, true);
  assert.equal((await h.hosting.disable(h.ctx('hl-04-disable'))).state, 'stopped');
  for (let index = 0; index < 3; index += 1) {
    assert.equal(h.hosting.state, 'stopped', `第 ${index + 1} 次读状态`);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.hosting.state, 'stopped', '事件循环推进后状态不变');
  assert.equal(h.audits().filter(row => row.entity_type === 'managed_hosting').length, 2);

  for (const file of ['main/managed-hosting-service.ts', 'trade/managed-hosting.ts']) {
    const source = fs.readFileSync(path.join(SRC_ROOT, file), 'utf8');
    for (const forbidden of ['setTimeout', 'setInterval', '.subscribe', 'addEventListener', 'EventEmitter']) {
      assert.equal(source.includes(forbidden), false, `${file} 不得出现 ${forbidden}`);
    }
  }
});

test('HL-05 resume 成功 → disabled（不回 enabled）；一条 settled；#74 写 manual_resume', async () => {
  const h = createHarness();
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-05-enable')).ok, true);
  assert.equal((await h.hosting.disable(h.ctx('hl-05-disable'))).state, 'stopped');
  const auditBefore = h.audits().length;

  const outcome = h.hosting.resume(h.resumeContext({ request_id: 'hl-05-resume' }));
  assert.equal(outcome.ok, true);
  assert.equal(outcome.state, 'disabled');
  assert.notEqual(outcome.state, 'enabled');
  assert.equal(outcome.changed, true);
  assert.equal(h.hosting.state, 'disabled');
  assert.equal(h.gate.isArmed, true, '闸门 armed 由 #74 负责');

  const settled = h
    .ourRows()
    .filter(row => JSON.parse(row.payload).kind === 'managed_hosting_settled');
  assert.equal(settled.length, 1);
  assert.equal(JSON.parse(settled[0].payload).kind, 'managed_hosting_settled');
  assert.deepEqual(JSON.parse(settled[0].before_state), { state: 'stopped' });
  assert.deepEqual(JSON.parse(settled[0].after_state), { state: 'disabled', watermark: AT });
  const manualResume = h.audits().find(
    row =>
      row.action === 'host.toggle' &&
      row.entity_type === 'trading_arm_gate' &&
      JSON.parse(row.payload ?? 'null')?.kind === 'manual_resume',
  );
  assert.ok(manualResume, '#74 写 manual_resume');
  assert.equal(h.audits().length, auditBefore + 2);
});

test('HL-06 resume 被拒（health unknown / protection unconfirmed / flags≠none）状态不变、零本服务行', async () => {
  const cases = [
    {
      name: 'health unknown',
      harness: { health: () => ({ level: 'degraded', has_reconcile_result: false }) },
      setup: () => {},
      reason: 'unknown_state_reconcile_required',
    },
    {
      name: 'protection unconfirmed',
      harness: {},
      setup: () => {},
      context: { protection: { status: 'unconfirmed', orders: [protectionOrder({ confirmation: 'unconfirmed' })] } },
      reason: 'protection_unconfirmed',
    },
    {
      name: 'flags≠none',
      harness: {},
      setup: h => {
        h.driver.run(`UPDATE risk_state SET halt_flags = 'daily_stop' WHERE mode = ? AND account_id = ?`, [
          h.scope.mode,
          h.scope.account_id,
        ]);
      },
      reason: 'risk_daily_stop',
    },
  ];
  for (const entry of cases) {
    const h = createHarness(entry.harness);
    h.writeConfig();
    assert.equal(h.hosting.enable(h.ctx('hl-06-enable')).ok, true);
    assert.equal((await h.hosting.disable(h.ctx('hl-06-disable'))).state, 'stopped');
    entry.setup(h);
    const before = h.tableCounts();
    const outcome = h.hosting.resume(
      h.resumeContext({ request_id: `hl-06-resume-${entry.reason}`, ...(entry.context ?? {}) }),
    );
    assert.equal(outcome.ok, false, entry.name);
    assert.equal(outcome.reason_code, entry.reason, entry.name);
    assert.equal(h.hosting.state, 'stopped', `${entry.name}：状态不变`);
    assert.deepEqual(h.tableCounts(), before, `${entry.name}：零写（#74 拒绝零审计）`);
    assert.equal(h.resumeCalls, 1, entry.name);
    h.driver.close();
  }
});

test('HL-07 五个写入入口同 request_id 重放 → duplicate=true、零新增行、状态为首次结论', async () => {
  // enable
  let h = createHarness();
  h.writeConfig();
  const enableFirst = h.hosting.enable(h.ctx('hl-07-enable'));
  let count = h.audits().length;
  const enableReplay = h.hosting.enable(h.ctx('hl-07-enable'));
  assert.equal(enableReplay.duplicate, true);
  assert.equal(enableReplay.state, enableFirst.state);
  assert.equal(h.audits().length, count, 'enable 重放零新增');
  assert.equal(h.consumeCalls, 1);
  count = h.audits().length;
  assert.equal((await h.hosting.disable(h.ctx('hl-07-disable'))).state, 'stopped');
  const disableReplay = await h.hosting.disable(h.ctx('hl-07-disable'));
  assert.equal(disableReplay.duplicate, true);
  assert.equal(disableReplay.state, 'stopped');
  assert.equal(h.audits().length, count + 1, 'disable 只落首次 1 行');

  // estop
  h = createHarness();
  h.writeConfig();
  h.hosting.enable(h.ctx('hl-07-enable'));
  count = h.audits().length;
  assert.equal((await h.hosting.estop(h.ctx('hl-07-estop'))).state, 'estop');
  const estopReplay = await h.hosting.estop(h.ctx('hl-07-estop'));
  assert.equal(estopReplay.duplicate, true);
  assert.equal(estopReplay.state, 'estop');
  assert.equal(h.audits().length, count + 1);

  // halt
  h = createHarness({
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
  });
  h.writeConfig();
  h.hosting.enable(h.ctx('hl-07-enable'));
  count = h.audits().length;
  const haltFirst = await h.hosting.halt(h.ctx('hl-07-halt'));
  const haltAuditCount = h.audits().length;
  const haltReplay = await h.hosting.halt(h.ctx('hl-07-halt'));
  assert.equal(haltReplay.duplicate, true);
  assert.equal(haltReplay.state, haltFirst.state);
  assert.equal(h.applyHaltCalls, 1, '重放不得再调 #74');
  assert.equal(h.audits().length, haltAuditCount, 'halt 重放零新增');
  assert.ok(haltAuditCount >= count + 1);

  // resume
  h = createHarness();
  h.writeConfig();
  h.hosting.enable(h.ctx('hl-07-enable'));
  await h.hosting.disable(h.ctx('hl-07-disable'));
  count = h.audits().length;
  assert.equal(h.hosting.resume(h.resumeContext({ request_id: 'hl-07-resume' })).state, 'disabled');
  const resumeReplay = h.hosting.resume(h.resumeContext({ request_id: 'hl-07-resume' }));
  assert.equal(resumeReplay.duplicate, true);
  assert.equal(resumeReplay.state, 'disabled');
  assert.equal(h.audits().length, count + 2, 'resume 只落首次 settled + #74 manual_resume');
  assert.equal(h.resumeCalls, 1, '重放不得再调 #74');
});

test('HL-08 非法入口 → managed_hosting_state_conflict、零写、不调 #74', async () => {
  for (const entry of [
    { name: 'disabled 下 disable', run: h => h.hosting.disable(h.ctx('hl-08-disable')) },
    { name: 'disabled 下 estop', run: h => h.hosting.estop(h.ctx('hl-08-estop')) },
    { name: 'disabled 下 halt', run: h => h.hosting.halt(h.ctx('hl-08-halt')) },
  ]) {
    const h = createHarness();
    h.writeConfig();
    const before = h.tableCounts();
    const outcome = await entry.run(h);
    assert.equal(outcome.ok, false, entry.name);
    assert.equal(outcome.reason, 'managed_hosting_state_conflict', entry.name);
    assert.equal(h.hosting.state, 'disabled');
    assert.deepEqual(h.tableCounts(), before, `${entry.name}：零写`);
    assert.equal(h.applyHaltCalls, 0, `${entry.name}：不得调 #74`);
    h.driver.close();
  }

  // stopped 下 enable（带新确认，确保判定的是状态而不是确认）。
  const h = createHarness();
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-08-enable')).ok, true);
  assert.equal((await h.hosting.disable(h.ctx('hl-08-disable'))).state, 'stopped');
  h.confirm();
  const before = h.tableCounts();
  const consumeBefore = h.consumeCalls;
  const outcome = h.hosting.enable(h.ctx('hl-08-reenable'));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'managed_hosting_state_conflict');
  assert.equal(h.consumeCalls, consumeBefore);
  assert.deepEqual(h.tableCounts(), before);

  // disabled 下 resume。
  const idle = createHarness();
  idle.writeConfig();
  const idleBefore = idle.tableCounts();
  const resumeOutcome = idle.hosting.resume(idle.resumeContext({ request_id: 'hl-08-resume' }));
  assert.equal(resumeOutcome.ok, false);
  assert.equal(resumeOutcome.reason, 'managed_hosting_state_conflict');
  assert.deepEqual(idle.tableCounts(), idleBefore);
  assert.equal(idle.resumeCalls, 0, '不得调 #74 resume');
});

test('HL-09 #74 注入异常 → 状态不变、抛错、本服务 0 行；同 request 重试收敛', async () => {
  let failOnce = true;
  const h = createHarness({
    onApplyHalt: (input, realHalt) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('injected halt failure');
      }
      return realHalt.applyHalt(input);
    },
  });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('hl-09-enable')).ok, true);
  const before = h.tableCounts();
  await assert.rejects(
    () => h.hosting.disable(h.ctx('hl-09-disable')),
    /injected halt failure/,
  );
  assert.equal(h.hosting.state, 'enabled', '状态保持原值');
  assert.deepEqual(h.tableCounts(), before, '本服务 0 行，业务表不变');
  assert.equal(
    h.ourRows().filter(row => row.request_id === 'hl-09-disable').length,
    0,
    '本服务 0 行',
  );

  const retry = await h.hosting.disable(h.ctx('hl-09-disable'));
  assert.equal(retry.ok, true);
  assert.equal(retry.state, 'stopped');
  assert.equal(h.hosting.state, 'stopped');
  assert.equal(h.applyHaltCalls, 2, '第二次进入 #74 并收敛');
  assert.equal(
    h.ourRows().filter(row => row.request_id === 'hl-09-disable').length,
    1,
    '重试补写 1 条转换行',
  );

  // §7.3： #74 成功、本服务转换行写失败 → 抛错、状态保持原值；重试收敛到 stopped。
  const second = createHarness({ armed: true });
  second.writeConfig();
  let failTransition = false;
  const flakyRepository = repositoryWrapper(second.repository, {
    appendAuditEvent: (scope, input) => {
      if (failTransition && input.entity_type === 'managed_hosting') {
        failTransition = false;
        throw new Error('injected transition failure after halt');
      }
      return second.repository.appendAuditEvent(scope, input);
    },
  });
  const secondHosting = new ManagedHostingService({
    repository: flakyRepository,
    db: second.driver,
    config: second.config,
    halt: second.haltFacade,
    owner: second.owner,
    gate: second.gate,
    now: () => AT,
  });
  assert.equal(secondHosting.enable(second.ctx('hl-09b-enable')).ok, true);
  failTransition = true;
  await assert.rejects(
    () => secondHosting.disable(second.ctx('hl-09b-disable')),
    /injected transition failure after halt/,
  );
  assert.equal(secondHosting.state, 'enabled', '状态保持原值');
  assert.equal(second.gate.isArmed, false, '#74 已成功后闸门按停机口径关闭（安全方向）');
  assert.equal(
    second.ourRows().filter(row => row.request_id === 'hl-09b-disable').length,
    0,
    '转换行未写',
  );
  const converged = await secondHosting.disable(second.ctx('hl-09b-disable'));
  assert.equal(converged.ok, true);
  assert.equal(converged.state, 'stopped');
  assert.equal(converged.halt.duplicate, true, '重试由 #74 重放结论收敛');
  assert.equal(
    second.ourRows().filter(row => row.request_id === 'hl-09b-disable').length,
    1,
    '重试补写 1 条转换行',
  );
});

// ============================================================ AU 审计与边界

/** 走完整生命周期，产出 5 种转换 kind 的合成审计行。 */
async function runLifecycle(h) {
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('au-enable-1')).ok, true);
  assert.equal((await h.hosting.disable(h.ctx('au-disable-1'))).state, 'stopped');
  assert.equal(h.hosting.resume(h.resumeContext({ request_id: 'au-resume-1' })).state, 'disabled');
  h.confirm();
  assert.equal(h.hosting.enable(h.ctx('au-enable-2')).ok, true);
  const halted = await h.hosting.halt(h.ctx('au-halt-1'));
  assert.equal(halted.state, 'pending_recovery');
  assert.equal(h.hosting.resume(h.resumeContext({ request_id: 'au-resume-2' })).state, 'disabled');
  h.confirm();
  assert.equal(h.hosting.enable(h.ctx('au-enable-3')).ok, true);
  assert.equal((await h.hosting.estop(h.ctx('au-estop-1'))).state, 'estop');
  return h;
}

test('AU-01 新写入只用 host.toggle / managed_hosting / 5 个 kind；无新 action/表，schema 版本不变', async () => {
  const h = createHarness({ evidence: createEvidence({ snapshot: false }) });
  await runLifecycle(h);

  const rows = h.audits().filter(row => row.entity_type === 'managed_hosting');
  assert.ok(rows.length >= 5);
  const kinds = new Set();
  for (const row of rows) {
    assert.equal(row.action, 'host.toggle', row.event_id);
    assert.equal(row.entity_type, 'managed_hosting', row.event_id);
    assert.equal(row.entity_id, h.maskedEntityId());
    assert.equal(typeof row.request_id, 'string');
    const payload = JSON.parse(row.payload);
    assert.ok(
      MANAGED_HOSTING_AUDIT_KINDS.includes(payload.kind),
      `未知 kind：${payload.kind}`,
    );
    kinds.add(payload.kind);
  }
  assert.deepEqual([...kinds].sort(), [...MANAGED_HOSTING_AUDIT_KINDS].sort(), '5 个 kind 全部覆盖');

  // 无新 action：本票行只出现 host.toggle。
  assert.equal(
    h.audits().filter(row => row.entity_type === 'managed_hosting' && row.action !== 'host.toggle').length,
    0,
  );

  // 无新表 / 新迁移：版本常量与迁移数量保持基线。
  assert.equal(LATEST_SCHEMA_VERSION, 8);
  assert.equal(MIGRATIONS.length, 8);
  for (const file of ['main/managed-hosting-service.ts', 'trade/managed-hosting.ts']) {
    const source = fs.readFileSync(path.join(SRC_ROOT, file), 'utf8');
    for (const forbidden of ['CREATE TABLE', 'ALTER TABLE', 'CREATE INDEX', 'DROP TABLE', 'schema_migrations']) {
      assert.equal(source.includes(forbidden), false, `${file} 不得涉及迁移：${forbidden}`);
    }
  }
});

test('AU-02 entity_id 脱敏；before/after/payload 无 account_id 明文、凭证键名、绝对路径', async () => {
  const h = createHarness({ evidence: createEvidence({ snapshot: false }) });
  await runLifecycle(h);
  const rows = h.audits().filter(row => row.entity_type === 'managed_hosting');
  assert.ok(rows.length >= 5);
  for (const row of rows) {
    assert.equal(row.entity_id, `${h.scope.mode}:${maskLiveAccountId(h.scope.account_id)}`);
    assert.equal(row.entity_id.includes(h.scope.account_id), false, 'entity_id 不得含账户明文');
    const texts = [row.entity_id, row.before_state ?? '', row.after_state ?? '', row.payload];
    for (const text of texts) {
      assert.equal(text.includes(h.scope.account_id), false, `${row.event_id} 账户明文`);
      for (const needle of ['apiKey', 'secretKey', 'passphrase', 'SYNTHETIC_ONLY', 'BEARER']) {
        assert.equal(text.includes(needle), false, `${row.event_id} 凭证键名 ${needle}`);
      }
      assert.equal(text.includes('/'), false, `${row.event_id} 绝对路径`);
    }
  }
});

test('AU-03 IPC 仍 13 通道且无托管通道；renderer/preload 0 命中；src/main 无 arm 调用', () => {
  const channels = Object.values(IPC_CHANNELS);
  assert.equal(channels.length, 13, 'IPC 通道数必须保持 13');
  for (const channel of channels) {
    assert.equal(/managed/i.test(channel), false, `不得新增托管通道：${channel}`);
  }

  function collectFiles(directory) {
    const files = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) files.push(...collectFiles(full));
      else files.push(full);
    }
    return files;
  }
  for (const relative of ['src/renderer', 'src/preload']) {
    for (const file of collectFiles(path.join(PROJECT_ROOT, relative))) {
      assert.equal(
        fs.readFileSync(file, 'utf8').includes('managed_hosting'),
        false,
        `${file} 不得出现 managed_hosting`,
      );
    }
  }

  let armCalls = 0;
  for (const file of collectFiles(path.join(SRC_ROOT, 'main'))) {
    const source = fs.readFileSync(file, 'utf8');
    armCalls += [...source.matchAll(/\.arm\s*\(/g)].length;
  }
  assert.equal(armCalls, 0, 'src/main/** 对 arm 的调用必须为 0');

  const repoRoot = path.resolve(PROJECT_ROOT, '..', '..');
  const mergeBase = execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const diff = execFileSync(
    'git',
    ['diff', '--name-only', `${mergeBase}..HEAD`, '--', 'apps/desktop/src/renderer', 'apps/desktop/src/preload'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(diff.trim(), '', `renderer/preload 必须 0 diff：\n${diff}`);

  // live 视图 `new_risk_allowed:false` 既有断言未被本票触碰（运行时由全量 npm test 覆盖）。
  const liveHealthTest = fs.readFileSync(path.join(PROJECT_ROOT, 'test', 'renderer-live-health.test.mjs'), 'utf8');
  assert.match(liveHealthTest, /new_risk_allowed/);
  assert.match(liveHealthTest, /false/);
  const testDiff = execFileSync(
    'git',
    ['diff', '--name-only', `${mergeBase}..HEAD`, '--', 'apps/desktop/test/renderer-live-health.test.mjs'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(testDiff.trim(), '', '既有 live 视图断言文件不得改动');
});

test('AU-04 边界 diff：BASE 为 merge-base 祖先，§9 禁止路径 0 diff 且工作区干净', () => {
  const repoRoot = path.resolve(PROJECT_ROOT, '..', '..');
  const mergeBase = execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  assert.notEqual(mergeBase, '', 'merge-base(origin/main, HEAD) 不得为空');

  // BASE 必须是 merge-base 的祖先（改动范围未越过切片基线）。
  assert.doesNotThrow(
    () => execFileSync('git', ['merge-base', '--is-ancestor', CONTRACT_BASE, mergeBase], { cwd: repoRoot }),
    'BASE 必须是 merge-base 的祖先',
  );

  const forbidden = [
    // #257：store.ts 属审计写入面（弱入口），已由契约 v1.1 授权改动；storage 的保护面收窄到 schema/迁移/驱动。
    'apps/desktop/src/storage/database.ts',
    'apps/desktop/src/storage/driver.ts',
    'apps/desktop/src/storage/migrations.ts',
    'apps/desktop/src/storage/migrator.ts',
    'apps/desktop/src/renderer',
    'apps/desktop/src/preload',
    'apps/desktop/scripts',
    'apps/desktop/package.json',
    'docs',
    'contracts',
    'apps/desktop/src/main/ipc-manifest.ts',
    'apps/desktop/src/main/host-ipc.ts',
    'apps/desktop/src/main/managed-config-service.ts',
    'apps/desktop/src/main/live-managed-halt-service.ts',
    'apps/desktop/src/main/live-safety-service.ts',
    'apps/desktop/src/trade/recovery.ts',
    'apps/desktop/src/trade/live-safety.ts',
    'apps/desktop/src/trade/auto-open-owner.ts',
    'apps/desktop/src/trade/account-risk-input.ts',
    'apps/desktop/src/trade/account-risk-state.ts',
    'apps/desktop/src/trade/account-risk.ts',
    'apps/desktop/src/trade/managed-halt.ts',
    'apps/desktop/src/trade/managed-config.ts',
    'apps/desktop/src/trade/managed-config-store.ts',
  ];
  const output = execFileSync(
    'git',
    ['diff', '--name-only', `${mergeBase}..HEAD`, '--', ...forbidden],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(output.trim(), '', `§9 禁止路径必须 0 diff：\n${output}`);

  const status = execFileSync('git', ['status', '--porcelain', '--', ...forbidden], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(status.trim(), '', `§9 禁止路径工作区必须干净：\n${status}`);
});

test('AU-05 audit-hooks.md 转换表与代码常量一一对应（5 行、kind 集合相等）', () => {
  const docPath = path.resolve(PROJECT_ROOT, '..', '..', 'output', 'issue-224', 'audit-hooks.md');
  const doc = fs.readFileSync(docPath, 'utf8');
  const tableRows = doc
    .split('\n')
    .filter(line => line.startsWith('|') && line.includes('`managed_hosting_'));
  assert.equal(tableRows.length, MANAGED_HOSTING_AUDIT_KINDS.length, '文档转换行数 = 代码 kind 常量数');
  const docKinds = new Set();
  for (const line of tableRows) {
    const matches = [...line.matchAll(/`(managed_hosting_[a-z_]+)`/g)].map(match => match[1]);
    assert.ok(matches.length > 0, line);
    for (const kind of matches) docKinds.add(kind);
  }
  assert.deepEqual([...docKinds].sort(), [...MANAGED_HOSTING_AUDIT_KINDS].sort(), 'kind 集合相等');
  assert.ok(doc.includes('不新增 action'), '文档必须声明不新增 action');
  assert.ok(doc.includes('不写新表'), '文档必须声明不写新表');
  assert.ok(doc.includes('LATEST_SCHEMA_VERSION'), '文档必须声明 schema 版本不变');
  assert.ok(doc.includes('request_id'), '文档必须写明 request_id 来源');
  assert.ok(doc.includes('resume') && doc.includes('halt'), '文档必须另列 resume/halt 的 #74 行');
});
