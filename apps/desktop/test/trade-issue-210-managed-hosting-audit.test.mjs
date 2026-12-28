/**
 * #210 托管启停审计断言（REQ-T2-14 遗留 G3）验收：AUD-01…AUD-13。
 *
 * 契约：`docs/architecture/issue-210-implementation-contract.md` v1.2
 * （151 行 / 18043 字节 / sha256 `83fac36ac9f5f1ae5f87f9046cd787247ea192a79f0c5a02090da61d986f22f9`）。
 *
 * 全部为本地临时 SQLite + 合成数据 + 测试替身端口：零真实网络、零真实凭证、零真实写。
 * 只从 `../dist/**` 导入（仓库既有约定）；无 `.skip` / `.only`。
 */

import assert from 'node:assert/strict';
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
  TradeRepository,
  TradingArmGate,
  createStaticProtectionPort,
  makeScope,
} from '../dist/trade/index.js';
import { DisabledExchangeTransport } from '../dist/trade/transport.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_ROOT = path.join(PROJECT_ROOT, 'src');

/** 启用/停机事件时刻（上海 2026-12-27 10:00，周日）。 */
const AT = '2026-12-27T02:00:00Z';
const CONFIG_NOW = '2026-12-27T00:00:00.000Z';
const DAY = '2026-12-27';
const WEEK = '2026-12-21';
const EXPIRES = '2026-12-28T00:00:00.000Z';
const ACTOR = 'audit-operator';
const ACCOUNT = 'acct_issue_210_audit';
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

// ============================================================ 夹具

function seedAccount(repository, scope) {
  repository.upsertTradingAccount(scope, {
    display_name: '210 合成账户',
    venue: 'okx',
    connection_state: 'connected',
    base_currency: 'USDT',
    created_at: CONFIG_NOW,
    updated_at: CONFIG_NOW,
  });
}

function seedRiskState(repository, scope) {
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
  });
}

function haltInputs() {
  return {
    halt_flags: 'none',
    locked_r: '100.00000000',
    high_water: '1000.00000000',
    adjusted_equity: '1000.00000000',
    day: { period: DAY, opening_e: '1000.00000000', net_pnl: '0.00000000' },
    week: { period: WEEK, opening_e: '1000.00000000', net_pnl: '0.00000000' },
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

function liveOrder(overrides = {}) {
  return {
    entity_id: 'exch_entry_210',
    client_order_id: 'cli_entry_210',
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
    entity_id: 'exch_pos_210',
    position_id: 'pos_210',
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

function createOrdersPort(scope, state) {
  return {
    async queryAccountReport() {
      return envelope(scope, [
        {
          entity_id: `acct_${scope.account_id}`,
          total_equity: state.equity,
          observed_at: AT,
          confirmation: 'confirmed',
        },
      ]);
    },
    async queryPositions() {
      return envelope(scope, state.positions);
    },
    async queryOrders() {
      return envelope(scope, state.orders);
    },
  };
}

/** 合成风险观测：#34 既有校验通过的最小自洽快照（与 #224 夹具同形）。 */
function createEvidence({ netPnl = '0.00000000', snapshot = true } = {}) {
  return {
    max_age_ms: 30000,
    lockedRisk() {
      return '100.00000000';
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

function protectionOrder() {
  return {
    entity_id: 'exch_prot_210',
    protection_id: 'prot_210',
    position_id: 'pos_210',
    instId: 'BTC-USDT',
    kind: 'stop_loss',
    trigger_price: '85000.00000000',
    quantity: '0.01000000',
    state: 'active',
    updated_at: AT,
    confirmation: 'confirmed',
  };
}

function createHarness(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk210-'));
  tempDirs.push(directory);
  const driver = new SqliteDriver({ filePath: path.join(directory, 'trade-keel.sqlite3') });
  driver.open();
  migrateUp(driver);

  const scope = makeScope('live', ACCOUNT);
  const repository = new TradeRepository(driver, scope);
  seedAccount(repository, scope);
  seedRiskState(repository, scope);

  const config = new ManagedConfigService({
    db: driver,
    scope,
    repository,
    now: () => CONFIG_NOW,
  });
  const owner = new AutoOpenOwnerStore(driver, scope);
  const gate = new TradingArmGate(scope);
  if (options.armed === true) gate.arm();
  const haltControl = new LiveHaltControl(scope, gate);

  const state = {
    orders: [...(options.orders ?? [])],
    positions: [...(options.positions ?? [])],
    equity: options.equity ?? '1000.00000000',
  };

  const realHalt = new LiveManagedHaltService({
    repository,
    database: driver,
    gate,
    halt: haltControl,
    ordersPort: createOrdersPort(scope, state),
    protectionPort: createStaticProtectionPort(scope, [protectionOrder()], AT),
    transport: new DisabledExchangeTransport(),
    evidence: options.evidence ?? createEvidence(),
    health: () => ({ level: 'healthy', has_reconcile_result: true }),
    now: () => AT,
  });

  let lastResumeOutcome = null;
  const haltFacade = {
    applyHalt: input => realHalt.applyHalt(input),
    resume: input => {
      lastResumeOutcome = realHalt.resume(input);
      return lastResumeOutcome;
    },
  };

  const hosting = new ManagedHostingService({
    repository,
    db: driver,
    config,
    halt: haltFacade,
    owner,
    gate,
    now: () => AT,
  });

  let seq = 0;
  const harness = {
    directory,
    driver,
    scope,
    repository,
    config,
    owner,
    gate,
    state,
    realHalt,
    hosting,
    maskedEntityId() {
      return `${scope.mode}:${maskLiveAccountId(scope.account_id)}`;
    },
    get lastResumeOutcome() {
      return lastResumeOutcome;
    },
    audits() {
      return repository.listAuditEvents(scope, { limit: 1000 });
    },
    ourRows() {
      return repository.listAuditEvents(scope, { entity_type: 'managed_hosting', limit: 1000 });
    },
    rowByKind(kind) {
      const rows = this.ourRows().filter(row => JSON.parse(row.payload ?? 'null')?.kind === kind);
      assert.equal(rows.length, 1, `kind=${kind} 必须恰一行`);
      return rows[0];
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
    auditCount() {
      return Number(
        driver.get(
          'SELECT COUNT(*) AS total FROM audit_events WHERE mode = ? AND account_id = ?',
          [scope.mode, scope.account_id],
        ).total,
      );
    },
    writeConfig(strategy = 'strategy_a', expires = EXPIRES) {
      const index = ++seq;
      config.setConfig({
        actor: ACTOR,
        request_id: `cfg-210-${index}`,
        occurred_at: CONFIG_NOW,
        ...BASE_INPUT,
        strategy,
      });
      config.confirm({
        actor: ACTOR,
        request_id: `confirm-210-${index}`,
        occurred_at: CONFIG_NOW,
        expires_at: expires,
      });
      return index;
    },
    confirm(expires = EXPIRES) {
      const index = ++seq;
      config.confirm({
        actor: ACTOR,
        request_id: `confirm-only-210-${index}`,
        occurred_at: CONFIG_NOW,
        expires_at: expires,
      });
      return index;
    },
    ctx(requestId, overrides = {}) {
      return { actor: ACTOR, request_id: requestId, occurred_at: AT, ...overrides };
    },
    resumeContext(overrides = {}) {
      return {
        actor: ACTOR,
        request_id: 'resume-210-default',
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

function parseJson(text) {
  return text === null ? null : JSON.parse(text);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function errorCode(error) {
  return error?.code ?? null;
}

function errorField(error) {
  return error?.detail?.field ?? null;
}

function assertTradeField(error, field) {
  assert.equal(errorCode(error), 'trade_invalid_argument', `错误码应为 trade_invalid_argument：${field}`);
  assert.equal(errorField(error), field, `details.field 应命中 ${field}`);
  return true;
}

/** 强入口 `appendAuditEvent` 的合法最小行（供 AUD-06/08 直调）。 */
function rawAuditRow(overrides = {}) {
  return {
    event_id: 'aud-raw-0001',
    occurred_at: AT,
    actor: ACTOR,
    action: 'host.toggle',
    entity_type: 'managed_hosting',
    entity_id: `live:${maskLiveAccountId(ACCOUNT)}`,
    request_id: 'aud-raw-req-0001',
    before_state: JSON.stringify({ state: 'disabled' }),
    after_state: JSON.stringify({ state: 'enabled' }),
    reason_code: null,
    payload: JSON.stringify({ kind: 'managed_hosting_enable' }),
    ...overrides,
  };
}

// ============================================================ AUD-01 启用行字段齐全

test('AUD-01 enable 写一行：action/entity_type/event_id/entity_id 与 before/after 逐项正确', () => {
  const h = createHarness();
  h.writeConfig();
  const request = h.ctx('aud-01-enable');
  const outcome = h.hosting.enable(request);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.duplicate, false);

  const rows = h.ourRows().filter(row => row.request_id === request.request_id);
  assert.equal(rows.length, 1, '恰一条 managed_hosting 行');
  const row = rows[0];
  assert.equal(row.action, 'host.toggle');
  assert.equal(row.entity_type, 'managed_hosting');
  assert.equal(row.event_id, `host.toggle:managed_hosting:${request.request_id}`);
  assert.equal(row.entity_id, h.maskedEntityId());
  assert.equal(row.actor, request.actor);
  assert.equal(row.occurred_at, request.occurred_at);
  assert.equal(row.request_id, request.request_id);
  assert.equal(row.reason_code, null);
  assert.deepEqual(parseJson(row.before_state), { state: 'disabled' });
  assert.deepEqual(parseJson(row.after_state), { state: 'enabled' });
  assert.equal(parseJson(row.payload).kind, 'managed_hosting_enable');
  assert.equal(outcome.audit_event_id, row.event_id);
});

// ============================================================ AUD-02 disable / estop 行形态

test('AUD-02 disable/estop：after 仅 {state:<to>}，行级 reason_code=null，halt_status 与计数只在 payload', async () => {
  // disable：enabled → stopped
  const disableHarness = createHarness();
  disableHarness.writeConfig();
  assert.equal(disableHarness.hosting.enable(disableHarness.ctx('aud-02-enable-d')).ok, true);
  const disableOutcome = await disableHarness.hosting.disable(disableHarness.ctx('aud-02-disable'));
  assert.equal(disableOutcome.ok, true);
  assert.equal(disableOutcome.state, 'stopped');

  const disableRow = disableHarness.rowByKind('managed_hosting_disable');
  assert.deepEqual(parseJson(disableRow.before_state), { state: 'enabled' });
  assert.deepEqual(parseJson(disableRow.after_state), { state: 'stopped' });
  assert.equal(disableRow.reason_code, null, '行级 reason_code 必须为 null');
  const disablePayload = parseJson(disableRow.payload);
  assert.equal(disablePayload.kind, 'managed_hosting_disable');
  assert.equal(disablePayload.halt_status, 'stop');
  assert.equal(disablePayload.cancelled_count, 0);
  assert.equal(disablePayload.kept_count, 0);
  assert.equal(disablePayload.pending_count, 0);

  // estop：enabled → estop
  const estopHarness = createHarness();
  estopHarness.writeConfig();
  assert.equal(estopHarness.hosting.enable(estopHarness.ctx('aud-02-enable-e')).ok, true);
  const estopOutcome = await estopHarness.hosting.estop(estopHarness.ctx('aud-02-estop'));
  assert.equal(estopOutcome.ok, true);
  assert.equal(estopOutcome.state, 'estop');

  const estopRow = estopHarness.rowByKind('managed_hosting_estop');
  assert.deepEqual(parseJson(estopRow.before_state), { state: 'enabled' });
  assert.deepEqual(parseJson(estopRow.after_state), { state: 'estop' });
  assert.equal(estopRow.reason_code, null, '行级 reason_code 必须为 null');
  const estopPayload = parseJson(estopRow.payload);
  assert.equal(estopPayload.kind, 'managed_hosting_estop');
  assert.equal(estopPayload.halt_status, 'stop');
  assert.equal(estopPayload.cancelled_count, 0);
  assert.equal(estopPayload.kept_count, 0);
  assert.equal(estopPayload.pending_count, 0);
});

// ============================================================ AUD-03 halt 行形态与 watermark 负向断言

test('AUD-03 halt(assess)：stop/unknown 各一行，after 含 halt_status/reason_code，after 与 payload 均不含 watermark', async () => {
  // stop：日亏损达到阈值。
  const stopHarness = createHarness({
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ netPnl: '-15.00000000' }),
  });
  stopHarness.writeConfig();
  assert.equal(stopHarness.hosting.enable(stopHarness.ctx('aud-03-enable-s')).ok, true);
  const stopOutcome = await stopHarness.hosting.halt(stopHarness.ctx('aud-03-halt-stop'));
  assert.equal(stopOutcome.ok, true);
  assert.equal(stopOutcome.state, 'stopped');

  const stopRows = stopHarness.ourRows().filter(row => row.request_id === 'aud-03-halt-stop');
  assert.equal(stopRows.length, 1, 'stop 场景恰一行');
  const stopRow = stopRows[0];
  assert.equal(parseJson(stopRow.payload).kind, 'managed_hosting_halt');
  assert.deepEqual(parseJson(stopRow.before_state), { state: 'enabled' });
  const stopAfter = parseJson(stopRow.after_state);
  assert.deepEqual(stopAfter, {
    state: 'stopped',
    halt_status: 'stop',
    reason_code: 'risk_daily_stop',
  });
  assert.equal(hasOwn(stopAfter, 'watermark'), false, 'halt after 不得含 watermark');
  const stopPayload = parseJson(stopRow.payload);
  assert.equal(stopPayload.halt_status, 'stop');
  assert.equal(stopPayload.reason_code, 'risk_daily_stop');
  assert.equal(typeof stopPayload.cancelled_count, 'number');
  assert.equal(typeof stopPayload.kept_count, 'number');
  assert.equal(typeof stopPayload.pending_count, 'number');
  assert.equal(hasOwn(stopPayload, 'watermark'), false, 'halt payload 不得含 watermark');

  // unknown：证据不可用 → fail-closed。
  const unknownHarness = createHarness({
    orders: [liveOrder()],
    positions: [livePosition()],
    evidence: createEvidence({ snapshot: false }),
  });
  unknownHarness.writeConfig();
  assert.equal(unknownHarness.hosting.enable(unknownHarness.ctx('aud-03-enable-u')).ok, true);
  const unknownOutcome = await unknownHarness.hosting.halt(unknownHarness.ctx('aud-03-halt-unknown'));
  assert.equal(unknownOutcome.ok, true);
  assert.equal(unknownOutcome.state, 'pending_recovery');

  const unknownRows = unknownHarness.ourRows().filter(row => row.request_id === 'aud-03-halt-unknown');
  assert.equal(unknownRows.length, 1, 'unknown 场景恰一行');
  const unknownRow = unknownRows[0];
  assert.equal(parseJson(unknownRow.payload).kind, 'managed_hosting_halt');
  const unknownAfter = parseJson(unknownRow.after_state);
  assert.deepEqual(unknownAfter, {
    state: 'pending_recovery',
    halt_status: 'unknown',
    reason_code: 'unknown_state_reconcile_required',
  });
  assert.equal(hasOwn(unknownAfter, 'watermark'), false, 'halt after 不得含 watermark');
  const unknownPayload = parseJson(unknownRow.payload);
  assert.equal(unknownPayload.halt_status, 'unknown');
  assert.equal(unknownPayload.reason_code, 'unknown_state_reconcile_required');
  assert.equal(hasOwn(unknownPayload, 'watermark'), false, 'halt payload 不得含 watermark');
});

// ============================================================ AUD-04 resume / settled 与 watermark

test('AUD-04 resume：三起点均落 settled 到 disabled（不回 enabled），after/payload watermark 同值且等于 #74 outcome.watermark', async () => {
  const starts = [
    {
      name: 'stopped',
      drive: async h => {
        assert.equal((await h.hosting.disable(h.ctx('aud-04-stop'))).state, 'stopped');
      },
      evidence: undefined,
    },
    {
      name: 'estop',
      drive: async h => {
        assert.equal((await h.hosting.estop(h.ctx('aud-04-estop'))).state, 'estop');
      },
      evidence: undefined,
    },
    {
      name: 'pending_recovery',
      drive: async h => {
        assert.equal((await h.hosting.halt(h.ctx('aud-04-halt'))).state, 'pending_recovery');
      },
      evidence: createEvidence({ snapshot: false }),
    },
  ];

  for (const start of starts) {
    const h = createHarness(start.evidence === undefined ? {} : { evidence: start.evidence });
    h.writeConfig();
    assert.equal(h.hosting.enable(h.ctx(`aud-04-enable-${start.name}`)).ok, true);
    await start.drive(h);
    assert.equal(h.hosting.state, start.name);

    const resume = h.resumeContext({ request_id: `aud-04-resume-${start.name}` });
    const outcome = h.hosting.resume(resume);
    assert.equal(outcome.ok, true, start.name);
    assert.equal(outcome.state, 'disabled', `${start.name}：终态 disabled`);
    assert.notEqual(outcome.state, 'enabled', `${start.name}：不得回 enabled`);
    assert.equal(h.hosting.state, 'disabled', start.name);

    const settledRows = h.ourRows().filter(row => row.request_id === resume.request_id);
    assert.equal(settledRows.length, 1, `${start.name}：恰一条 settled`);
    const settled = settledRows[0];
    assert.deepEqual(parseJson(settled.before_state), { state: start.name });
    assert.equal(parseJson(settled.payload).kind, 'managed_hosting_settled');

    const watermark = h.lastResumeOutcome?.watermark;
    assert.equal(typeof watermark, 'string', `${start.name}：#74 outcome.watermark 应可读`);
    assert.equal(watermark, resume.occurred_at, `${start.name}：#74 watermark 取 occurred_at`);

    const after = parseJson(settled.after_state);
    assert.deepEqual(after, { state: 'disabled', watermark }, `${start.name}：after 深比较`);
    assert.equal(parseJson(settled.payload).watermark, watermark, `${start.name}：payload watermark 同值`);
    assert.equal(after.watermark, parseJson(settled.payload).watermark);
  }
});

// ============================================================ AUD-05 五 kind 观测集合

test('AUD-05 五 kind 实际出现值集合 = MANAGED_HOSTING_AUDIT_KINDS；action/entity_type 唯一', async () => {
  const h = createHarness({ evidence: createEvidence({ snapshot: false }) });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('aud-05-enable-1')).ok, true);
  assert.equal((await h.hosting.disable(h.ctx('aud-05-disable-1'))).state, 'stopped');
  assert.equal(h.hosting.resume(h.resumeContext({ request_id: 'aud-05-resume-1' })).state, 'disabled');

  h.confirm();
  assert.equal(h.hosting.enable(h.ctx('aud-05-enable-2')).ok, true);
  assert.equal((await h.hosting.halt(h.ctx('aud-05-halt-1'))).state, 'pending_recovery');
  assert.equal(h.hosting.resume(h.resumeContext({ request_id: 'aud-05-resume-2' })).state, 'disabled');

  h.confirm();
  assert.equal(h.hosting.enable(h.ctx('aud-05-enable-3')).ok, true);
  assert.equal((await h.hosting.estop(h.ctx('aud-05-estop-1'))).state, 'estop');

  const rows = h.ourRows();
  assert.ok(rows.length >= 5);
  const observed = new Set();
  for (const row of rows) {
    assert.equal(row.action, 'host.toggle', row.event_id);
    assert.equal(row.entity_type, 'managed_hosting', row.event_id);
    const kind = parseJson(row.payload).kind;
    assert.ok(MANAGED_HOSTING_AUDIT_KINDS.includes(kind), `不得出现第六种 kind：${kind}`);
    observed.add(kind);
  }
  assert.deepEqual([...observed].sort(), [...MANAGED_HOSTING_AUDIT_KINDS].sort(), '五 kind 集合相等');
  assert.equal(observed.size, 5);
});

// ============================================================ AUD-06 缺字段明确失败

test('AUD-06 缺字段明确失败：五子例均 trade_invalid_argument，details.field 命中，审计零写', () => {
  const h = createHarness();
  const cases = [
    {
      name: '缺 actor',
      field: 'actor',
      row: () => {
        const row = rawAuditRow({ event_id: 'aud-06-evt-actor' });
        delete row.actor;
        return row;
      },
    },
    {
      name: '缺 after_state',
      field: 'after_state',
      row: () => {
        const row = rawAuditRow({ event_id: 'aud-06-evt-after' });
        delete row.after_state;
        return row;
      },
    },
    {
      name: 'before_state 未提供',
      field: 'before_state',
      row: () => {
        const row = rawAuditRow({ event_id: 'aud-06-evt-before' });
        delete row.before_state;
        return row;
      },
    },
    {
      name: 'occurred_at 不可解析',
      field: 'occurred_at',
      row: () => rawAuditRow({ event_id: 'aud-06-evt-time', occurred_at: 'not-a-date' }),
    },
    {
      name: 'event_id 空串',
      field: 'event_id',
      row: () => rawAuditRow({ event_id: '' }),
    },
  ];

  for (const entry of cases) {
    const before = h.auditCount();
    const input = entry.row();
    assert.throws(
      () => h.repository.appendAuditEvent(h.scope, input),
      error => assertTradeField(error, entry.field),
      entry.name,
    );
    assert.equal(h.auditCount(), before, `${entry.name}：零写`);
  }
});

// ============================================================ AUD-07 标识安全（换行/控制字符）

test('AUD-07 request_id 含换行或控制字符 → trade_invalid_argument，details.field=request_id，零写', () => {
  // 标识安全在本服务可达的入口是 `ManagedHostingService` 的上下文校验（及 actor 校验）：
  // 换行 / NUL 均不在 CONTEXT_IDENTIFIER 白名单内，写段不会被触达。
  // 注：写入口 `appendAuditEvent` 的 `assertSafeAuditIdentifier` 只拦凭证形态（已经
  // 登记敏感值 / 凭证样式文本），不拦普通控制字符；`entity_id` 由服务内部按
  // `<mode>:<mask>` 派生、调用方不可注入，故不构造不可能发生的 entity_id 子例。
  const h = createHarness();
  h.writeConfig();

  const cases = [
    { name: '换行', request_id: 'aud-07\ninjected' },
    { name: 'NUL 控制字符', request_id: 'aud-07\u0000injected' },
  ];
  for (const entry of cases) {
    const before = h.tableCounts();
    assert.throws(
      () => h.hosting.enable(h.ctx(entry.request_id)),
      error => assertTradeField(error, 'request_id'),
      entry.name,
    );
    assert.deepEqual(h.tableCounts(), before, `${entry.name}：零写`);
  }

  // actor 同为 §4 明列的标识：控制字符同样在入口被拒，零写。
  const actorBefore = h.tableCounts();
  assert.throws(
    () => h.hosting.enable(h.ctx('aud-07-actor', { actor: 'operator\ninjected' })),
    error => assertTradeField(error, 'actor'),
    'actor 换行',
  );
  assert.deepEqual(h.tableCounts(), actorBefore, 'actor 换行：零写');
});

// ============================================================ AUD-08 payload.request_id_kind 校验 + 无键白名单

test('AUD-08 request_id_kind 非法值拒写且 field 命中；其它自定义键与缺键均放行', () => {
  const h = createHarness();

  // 非法取值：整体拒写。
  const before = h.auditCount();
  assert.throws(
    () =>
      h.repository.appendAuditEvent(
        h.scope,
        rawAuditRow({
          event_id: 'aud-08-evt-invalid',
          request_id: 'aud-08-req-invalid',
          payload: JSON.stringify({ kind: 'managed_hosting_enable', request_id_kind: 'unknown_kind' }),
        }),
      ),
    error => assertTradeField(error, 'payload.request_id_kind'),
    '非法 request_id_kind',
  );
  assert.equal(h.auditCount(), before, '非法取值零写');

  // 自定义键放行：写入口没有 payload 键白名单。
  const customBefore = h.auditCount();
  h.repository.appendAuditEvent(
    h.scope,
    rawAuditRow({
      event_id: 'aud-08-evt-custom',
      request_id: 'aud-08-req-custom',
      payload: JSON.stringify({ kind: 'managed_hosting_enable', foo: 'bar' }),
    }),
  );
  assert.equal(h.auditCount(), customBefore + 1, '自定义键必须放行');
  const custom = h.repository.listAuditEvents(h.scope, { request_id: 'aud-08-req-custom' })[0];
  assert.deepEqual(parseJson(custom.payload), { kind: 'managed_hosting_enable', foo: 'bar' });

  // 缺键放行：语义「未标注」。
  const missingBefore = h.auditCount();
  h.repository.appendAuditEvent(
    h.scope,
    rawAuditRow({
      event_id: 'aud-08-evt-missing',
      request_id: 'aud-08-req-missing',
      payload: JSON.stringify({ kind: 'managed_hosting_enable', state: 'enabled' }),
    }),
  );
  assert.equal(h.auditCount(), missingBefore + 1, '缺 request_id_kind 必须放行');
  const missing = h.repository.listAuditEvents(h.scope, { request_id: 'aud-08-req-missing' })[0];
  assert.equal(hasOwn(parseJson(missing.payload), 'request_id_kind'), false);
});

// ============================================================ AUD-09 按 request_id 检索与幂等重放

test('AUD-09 findAuditEventByRequest / listAuditEvents({request_id}) / #224 幂等重放三面一致', async () => {
  const h = createHarness();
  h.writeConfig();

  const enableRequest = h.ctx('aud-09-enable');
  assert.equal(h.hosting.enable(enableRequest).ok, true);
  const enableFound = h.repository.findAuditEventByRequest(
    h.scope,
    enableRequest.request_id,
    'host.toggle',
    'managed_hosting',
  );
  assert.ok(enableFound, 'findAuditEventByRequest 必须命中');
  const enableListed = h.repository
    .listAuditEvents(h.scope, { request_id: enableRequest.request_id })
    .filter(row => row.entity_type === 'managed_hosting');
  assert.equal(enableListed.length, 1);
  assert.deepEqual(enableListed[0], enableFound, '逐字段一致');
  assert.equal(enableFound.event_id, `host.toggle:managed_hosting:${enableRequest.request_id}`);

  // #224 幂等：同 request_id 重放返回同一 event_id，状态不变、零新增。
  const auditBefore = h.auditCount();
  const replayEnable = h.hosting.enable(enableRequest);
  assert.equal(replayEnable.ok, true);
  assert.equal(replayEnable.duplicate, true, 'enable 重放 duplicate=true');
  assert.equal(replayEnable.state, 'enabled');
  assert.equal(replayEnable.audit_event_id, enableFound.event_id, '返回同一 event_id');
  assert.equal(h.auditCount(), auditBefore, '重放零新增');

  // disable：写入行 → 检索 → 重放。
  const disableRequest = h.ctx('aud-09-disable');
  assert.equal((await h.hosting.disable(disableRequest)).state, 'stopped');
  const disableFound = h.repository.findAuditEventByRequest(
    h.scope,
    disableRequest.request_id,
    'host.toggle',
    'managed_hosting',
  );
  assert.ok(disableFound);
  const disableListed = h.repository
    .listAuditEvents(h.scope, { request_id: disableRequest.request_id })
    .filter(row => row.entity_type === 'managed_hosting');
  assert.deepEqual(disableListed, [disableFound]);

  const disableCount = h.auditCount();
  const replayDisable = await h.hosting.disable(disableRequest);
  assert.equal(replayDisable.duplicate, true);
  assert.equal(replayDisable.state, 'stopped');
  assert.equal(replayDisable.audit_event_id, disableFound.event_id);
  assert.equal(h.auditCount(), disableCount, 'disable 重放零新增');
});

// ============================================================ AUD-10 模式 / 账户隔离

test('AUD-10 隔离：另一作用域实例查为空；原实例传别的作用域抛 trade_scope_violation', () => {
  const h = createHarness();
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('aud-10-enable')).ok, true);

  const requestId = 'aud-10-enable';
  const otherMode = makeScope('demo', ACCOUNT);
  const otherAccount = makeScope('live', 'acct_issue_210_other');

  // ① 同一 driver 另建绑定另一 (mode/account_id) 的实例：查不到、列表为空。
  for (const otherScope of [otherMode, otherAccount]) {
    const otherRepository = new TradeRepository(h.driver, otherScope);
    assert.equal(
      otherRepository.findAuditEventByRequest(otherScope, requestId, 'host.toggle', 'managed_hosting'),
      undefined,
      `${otherScope.mode}/${otherScope.account_id} 必须查不到`,
    );
    assert.deepEqual(otherRepository.listAuditEvents(otherScope, { request_id: requestId }), []);
  }

  // ② 原实例传另一个 scope：跨域直接抛错，不是返回空。
  for (const otherScope of [otherMode, otherAccount]) {
    assert.throws(
      () => h.repository.findAuditEventByRequest(otherScope, requestId, 'host.toggle', 'managed_hosting'),
      error => errorCode(error) === 'trade_scope_violation',
    );
    assert.throws(
      () => h.repository.listAuditEvents(otherScope, { request_id: requestId }),
      error => errorCode(error) === 'trade_scope_violation',
    );
  }

  // 原作用域仍可见。
  assert.ok(
    h.repository.findAuditEventByRequest(h.scope, requestId, 'host.toggle', 'managed_hosting'),
  );
});

// ============================================================ AUD-11 与 #74 口径并存

test('AUD-11 ① disable 后 #74 闸门行与本服务行并存：同 request_id、event_id 不同、字段各按本义', async () => {
  const h = createHarness({ armed: true });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('aud-11-enable')).ok, true);
  assert.equal(h.gate.isArmed, true);

  const request = h.ctx('aud-11-disable');
  assert.equal((await h.hosting.disable(request)).state, 'stopped');
  assert.equal(h.gate.isArmed, false);

  const gateRow = h.repository.findAuditEventByRequest(
    h.scope,
    request.request_id,
    'host.toggle',
    'trading_arm_gate',
  );
  assert.ok(gateRow, '#74 闸门行必须存在');
  assert.equal(gateRow.event_id, `host.toggle:${request.request_id}`);
  assert.equal(gateRow.entity_type, 'trading_arm_gate');
  assert.deepEqual(parseJson(gateRow.before_state), { armed: true });
  assert.deepEqual(parseJson(gateRow.after_state), { armed: false });
  assert.equal(gateRow.reason_code, null);
  assert.equal(parseJson(gateRow.payload).kind, 'managed_halt');
  assert.equal(parseJson(gateRow.payload).trigger, 'manual_estop');

  const hostingRow = h.repository.findAuditEventByRequest(
    h.scope,
    request.request_id,
    'host.toggle',
    'managed_hosting',
  );
  assert.ok(hostingRow, '本服务行必须存在');
  assert.equal(hostingRow.event_id, `host.toggle:managed_hosting:${request.request_id}`);
  assert.equal(parseJson(hostingRow.after_state).state, 'stopped');
  assert.equal(hostingRow.request_id, gateRow.request_id, '同 request_id');
  assert.notEqual(hostingRow.event_id, gateRow.event_id, 'event_id 必须不同');
});

test('AUD-11 ② resume 后 #74 resumeRow 与本服务 settled 并存：armed false→true 对应 stopped→disabled', async () => {
  const h = createHarness({ armed: true });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('aud-11b-enable')).ok, true);
  assert.equal((await h.hosting.disable(h.ctx('aud-11b-disable'))).state, 'stopped');
  assert.equal(h.gate.isArmed, false);

  const resume = h.resumeContext({ request_id: 'aud-11b-resume' });
  assert.equal(h.hosting.resume(resume).state, 'disabled');

  const resumeRow = h.repository.findAuditEventByRequest(
    h.scope,
    resume.request_id,
    'host.toggle',
    'trading_arm_gate',
  );
  assert.ok(resumeRow, '#74 resumeRow 必须存在');
  assert.equal(resumeRow.event_id, `host.toggle:${resume.request_id}`);
  assert.deepEqual(parseJson(resumeRow.before_state), { armed: false });
  assert.deepEqual(parseJson(resumeRow.after_state), { armed: true });
  assert.equal(parseJson(resumeRow.payload).kind, 'manual_resume');

  const settledRow = h.ourRows().find(row => row.request_id === resume.request_id);
  assert.ok(settledRow, '本服务 settled 行必须存在');
  assert.deepEqual(parseJson(settledRow.before_state), { state: 'stopped' });
  assert.equal(parseJson(settledRow.after_state).state, 'disabled');
  assert.equal(settledRow.request_id, resumeRow.request_id, '同 request_id');
  assert.notEqual(settledRow.event_id, resumeRow.event_id, 'event_id 必须不同');

  // 契约 AUD-11 明确：不断言 #74 行与 settled 行 watermark 相等（来源不同）。
  assert.equal(h.gate.isArmed, true);
});

test('AUD-11 ③ halt unknown 后 #74 unknownRow 与本服务 pending_recovery 行并存且同 request_id', async () => {
  const h = createHarness({ evidence: createEvidence({ snapshot: false }) });
  h.writeConfig();
  assert.equal(h.hosting.enable(h.ctx('aud-11c-enable')).ok, true);

  const request = h.ctx('aud-11c-halt');
  assert.equal((await h.hosting.halt(request)).state, 'pending_recovery');

  const unknownRow = h.repository.findAuditEventByRequest(
    h.scope,
    request.request_id,
    'risk.reject',
    'managed_halt',
  );
  assert.ok(unknownRow, '#74 unknownRow 必须存在');
  assert.equal(unknownRow.event_id, `risk.reject:managed_halt:${request.request_id}`);
  assert.equal(unknownRow.action, 'risk.reject');
  assert.equal(unknownRow.entity_type, 'managed_halt');
  assert.equal(unknownRow.before_state, null);
  assert.equal(unknownRow.after_state, null);
  assert.equal(unknownRow.reason_code, 'unknown_state_reconcile_required');
  assert.equal(parseJson(unknownRow.payload).kind, 'managed_halt_unknown');

  const hostingRow = h.repository.findAuditEventByRequest(
    h.scope,
    request.request_id,
    'host.toggle',
    'managed_hosting',
  );
  assert.ok(hostingRow, '本服务 pending_recovery 行必须存在');
  assert.equal(hostingRow.action, 'host.toggle');
  assert.equal(hostingRow.entity_type, 'managed_hosting');
  assert.equal(parseJson(hostingRow.after_state).state, 'pending_recovery');
  assert.equal(hostingRow.request_id, unknownRow.request_id, '同 request_id');
});

// ============================================================ AUD-12 零新增面

test('AUD-12 零新增面：schema 8 / 迁移 8 / IPC 13 / src-main 零 arm / kind 仍 5 值', () => {
  assert.equal(LATEST_SCHEMA_VERSION, 8);
  assert.equal(MIGRATIONS.length, 8);
  assert.equal(Object.values(IPC_CHANNELS).length, 13, 'IPC 通道数必须保持 13');
  for (const channel of Object.values(IPC_CHANNELS)) {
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

  let armCalls = 0;
  for (const file of collectFiles(path.join(SRC_ROOT, 'main'))) {
    const source = fs.readFileSync(file, 'utf8');
    armCalls += [...source.matchAll(/\.arm\s*\(/g)].length;
  }
  assert.equal(armCalls, 0, 'src/main/** 对 arm 的调用必须为 0');

  assert.equal(MANAGED_HOSTING_AUDIT_KINDS.length, 5);
  assert.equal(new Set(MANAGED_HOSTING_AUDIT_KINDS).size, 5);
  for (const kind of MANAGED_HOSTING_AUDIT_KINDS) {
    assert.match(kind, /^managed_hosting_/);
  }
});

// ============================================================ AUD-13 拒绝路径零审计行

test('AUD-13 三类拒绝（state_conflict / duplicate_id / 确认无效）后 audit_events 行数不变', async () => {
  // ① state_conflict：enabled 下再 enable（带新有效确认）。
  {
    const h = createHarness();
    h.writeConfig();
    assert.equal(h.hosting.enable(h.ctx('aud-13-enable')).ok, true);
    h.confirm();
    const before = h.tableCounts();
    const outcome = h.hosting.enable(h.ctx('aud-13-enable-again'));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'managed_hosting_state_conflict');
    assert.deepEqual(h.tableCounts(), before, 'state_conflict 零写');
  }

  // ② duplicate_id：同 request_id 不同 kind。
  {
    const h = createHarness();
    h.writeConfig();
    assert.equal(h.hosting.enable(h.ctx('aud-13-dup')).ok, true);
    const before = h.tableCounts();
    await assert.rejects(
      () => h.hosting.disable(h.ctx('aud-13-dup')),
      error => errorCode(error) === 'trade_duplicate_id',
    );
    assert.deepEqual(h.tableCounts(), before, 'duplicate_id 零写');
    assert.equal(h.hosting.state, 'enabled', '状态不变');
  }

  // ③ 确认无效（已过期）。
  {
    const h = createHarness();
    h.writeConfig('strategy_a', '2026-12-27T01:00:00Z');
    const before = h.tableCounts();
    const outcome = h.hosting.enable(h.ctx('aud-13-expired'));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'managed_confirmation_invalid');
    assert.deepEqual(h.tableCounts(), before, '确认无效零写');
  }
});
