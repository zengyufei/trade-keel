/**
 * #261 验收：预算参数配置入口与预算重算 `config.change` 审计接线（BC-01…BC-14）。
 *
 * 契约：`docs/architecture/issue-261-budget-config-entry-contract.md` v1
 * （sha256 `3d66cd0cb85dd69518aafd9f5a6bca7e10984668ba61e642b028074fb2b00b0f`）。
 *
 * 覆盖 BC-01…BC-14 共 14 条断言：主路径与重算（BC-01…BC-03）、未变化不写（BC-04）、
 * 幂等（BC-05、BC-06）、审计失败与原子性（BC-07、BC-08）、非法入参与边界（BC-09…BC-11）、
 * 领域 clone 独立性（BC-12）、静态边界与能力面（BC-13）、构造期 fail-closed（BC-14）。
 * 全部为本地临时 SQLite + 合成 `acct_drill_261` / `acct_other` scope + 固定 `occurred_at`：
 * 零网络、零真实凭证、零绝对路径。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CapitalBudgetConfigService } from '../dist/main/capital-budget-config-service.js';
import { IPC_CHANNELS } from '../dist/main/ipc-manifest.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS, SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  BUDGET_BASE_WEIGHTS,
  CapitalBudgetBook,
  DEFAULT_SANDBOX_INITIAL_CAPITAL,
  Decimal,
  RESERVE_RATIO_MAX,
  RESERVE_RATIO_MIN,
  TradeError,
  TradeRepository,
  allocateBudget,
  computeCapitalBase,
  makeScope,
} from '../dist/trade/index.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_ROOT = path.join(PROJECT_ROOT, 'src');

/** 固定事件时刻（不依赖系统时钟）。 */
const AT = '2027-01-01T00:00:00.000Z';
const ACCOUNT = 'acct_drill_261';
const SANDBOX = makeScope('sandbox', ACCOUNT);
const OTHER_SANDBOX = makeScope('sandbox', 'acct_other');
const LIVE_SAME_ACCOUNT = makeScope('live', ACCOUNT);

const tempDirs = [];

function openDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk261-'));
  tempDirs.push(directory);
  const driver = new SqliteDriver({ filePath: path.join(directory, 'trade-keel.sqlite3') });
  driver.open();
  migrateUp(driver);
  return driver;
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function createService(options = {}) {
  const driver = options.driver ?? openDatabase();
  const scope = options.scope ?? SANDBOX;
  const repository = options.repository ?? new TradeRepository(driver, scope);
  const service = new CapitalBudgetConfigService({
    repository,
    scope,
    initial_capital: options.initial_capital,
    reserve_ratio: options.reserve_ratio,
    available_balance_source: options.available_balance_source,
  });
  return { driver, repository, service };
}

/** 期望抛出指定错误码的 TradeError；可选对错误对象做进一步断言。 */
function assertTradeError(fn, code, checkDetail) {
  assert.throws(fn, error => {
    assert.ok(error instanceof TradeError, `期望 TradeError，实际：${String(error)}`);
    assert.equal(error.code, code);
    if (checkDetail !== undefined) {
      checkDetail(error);
    }
    return true;
  });
}

/** 快照的纯字符串摘要（用于跨调用逐字段比较，Decimal 归一为规范串）。 */
function snapshotSummary(snapshot) {
  return {
    scope: { mode: snapshot.scope.mode, account_id: snapshot.scope.account_id },
    capital_base: {
      initial_capital: snapshot.capital_base.initial_capital.toString(),
      realized_pnl: snapshot.capital_base.realized_pnl.toString(),
      net_deposit: snapshot.capital_base.net_deposit.toString(),
      net_withdrawal: snapshot.capital_base.net_withdrawal.toString(),
      total: snapshot.capital_base.total.toString(),
    },
    allocation: {
      capital_base: snapshot.allocation.capital_base.toString(),
      reserve_ratio: snapshot.allocation.reserve_ratio.toString(),
      reserve_amount: snapshot.allocation.reserve_amount.toString(),
      day_budget: snapshot.allocation.day_budget.toString(),
      swing_budget: snapshot.allocation.swing_budget.toString(),
      rounding_residual: snapshot.allocation.rounding_residual.toString(),
    },
    occupancy: {
      day_occupied: snapshot.occupancy.day_occupied.toString(),
      swing_occupied: snapshot.occupancy.swing_occupied.toString(),
      total_occupied: snapshot.occupancy.total_occupied.toString(),
      day_remaining: snapshot.occupancy.day_remaining.toString(),
      swing_remaining: snapshot.occupancy.swing_remaining.toString(),
    },
    available_balance: snapshot.available_balance.toString(),
    recompute_reason: snapshot.recompute_reason,
    recomputed_at: snapshot.recomputed_at,
    last_record: JSON.parse(JSON.stringify(snapshot.last_record)),
  };
}

/** 由快照独立复算 14 字段 `BudgetStateDigest`（与领域 `digest` 同口径）。 */
function digestFromSnapshot(snapshot) {
  return {
    initial_capital: snapshot.capital_base.initial_capital.toString(),
    realized_pnl: snapshot.capital_base.realized_pnl.toString(),
    net_cash_flow: snapshot.capital_base.net_deposit
      .subtract(snapshot.capital_base.net_withdrawal)
      .toString(),
    capital_base: snapshot.capital_base.total.toString(),
    reserve_ratio: snapshot.allocation.reserve_ratio.toString(),
    reserve_amount: snapshot.allocation.reserve_amount.toString(),
    day_budget: snapshot.allocation.day_budget.toString(),
    swing_budget: snapshot.allocation.swing_budget.toString(),
    day_occupied: snapshot.occupancy.day_occupied.toString(),
    swing_occupied: snapshot.occupancy.swing_occupied.toString(),
    day_remaining: snapshot.occupancy.day_remaining.toString(),
    swing_remaining: snapshot.occupancy.swing_remaining.toString(),
    total_occupied: snapshot.occupancy.total_occupied.toString(),
    available_balance: snapshot.available_balance.toString(),
  };
}

/**
 * 以真实仓储为面、可注入一次 `appendAuditEvent` 失败的包装（不复制 SQL）。
 * - `after-write`：先委托真实写入（在真实 SqliteDriver 事务内）再抛错；
 * - `before-write`：直接抛错，不写入。
 */
function createFaultyRepository(repository, mode) {
  const injected = new Error('injected-audit-failure');
  let failuresRemaining = 1;
  const wrapper = {
    scope: repository.scope,
    assertScope: scope => repository.assertScope(scope),
    writeTransaction: body => repository.writeTransaction(body),
    findAuditEventByRequest: (...args) => repository.findAuditEventByRequest(...args),
    appendAuditEvent: (scope, input) => {
      if (mode === 'after-write') {
        repository.appendAuditEvent(scope, input);
      }
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw injected;
      }
      if (mode === 'before-write') {
        repository.appendAuditEvent(scope, input);
      }
    },
  };
  return {
    wrapper,
    injected,
    disableFailure: () => {
      failuresRemaining = 0;
    },
  };
}

/** 逐字符去注释（保留字符串与模板字面量，与既有静态扫描同口径）。 */
function stripComments(source) {
  let output = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') {
          output += '\n';
        }
        index += 1;
      }
      index += 2;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      output += char;
      index += 1;
      while (index < source.length) {
        const current = source[index];
        if (current === '\\') {
          output += current + (source[index + 1] ?? '');
          index += 2;
          continue;
        }
        output += current;
        index += 1;
        if (current === quote) {
          break;
        }
      }
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

function collectFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? collectFiles(full) : [full];
  });
}

function readAllText(directory) {
  return collectFiles(directory)
    .map(file => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

// ============================================================ 主路径与重算

test('BC-01 主路径：reserve_ratio 0.329→0.2 触发重算并落 1 行 config.change 审计', () => {
  const { service, repository } = createService();
  const input = {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-ratio',
    reserve_ratio: '0.2',
  };
  const result = service.configure(SANDBOX, input);

  assert.equal(result.changed, true);
  assert.equal(result.duplicate, false);
  assert.equal(result.audit_event_id, 'config.change:capital_budget:req-261-ratio');

  const base = computeCapitalBase({
    initial_capital: '1000',
    realized_pnl: '0',
    net_deposit: '0',
    net_withdrawal: '0',
  });
  const expected = allocateBudget({ capital_base: base.total, reserve_ratio: '0.2' });
  const snapshot = result.snapshot;
  assert.ok(snapshot.allocation.reserve_ratio instanceof Decimal);
  assert.equal(snapshot.allocation.reserve_ratio.toString(), Decimal.parse('0.2').toString());
  assert.equal(snapshot.allocation.reserve_amount.toString(), expected.reserve_amount.toString());
  assert.equal(snapshot.allocation.day_budget.toString(), expected.day_budget.toString());
  assert.equal(snapshot.allocation.swing_budget.toString(), expected.swing_budget.toString());
  assert.equal(snapshot.occupancy.day_remaining.toString(), expected.day_budget.toString());
  assert.equal(snapshot.occupancy.swing_remaining.toString(), expected.swing_budget.toString());
  assert.equal(snapshot.recompute_reason, 'reserve_ratio_changed');
  assert.equal(snapshot.last_record.request_id, 'req-261-ratio');

  const rows = repository.listAuditEvents(SANDBOX);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.action, 'config.change');
  assert.equal(row.entity_type, 'config');
  assert.equal(row.entity_id, 'capital_budget');
  assert.equal(row.actor, 'user');
  assert.equal(row.occurred_at, AT);
  assert.equal(row.request_id, 'req-261-ratio');
  const beforeState = JSON.parse(row.before_state);
  const afterState = JSON.parse(row.after_state);
  assert.deepEqual(beforeState, result.before_state);
  assert.deepEqual(afterState, result.after_state);
  assert.equal(Object.keys(beforeState).length, 14);
  assert.equal(Object.keys(afterState).length, 14);
  assert.equal(beforeState.reserve_ratio, '0.32900000');
  assert.equal(afterState.reserve_ratio, Decimal.parse('0.2').toString());

  const payload = JSON.parse(row.payload);
  assert.equal(payload.recompute_reason, 'reserve_ratio_changed');
  const ratioChange = payload.changes.find(change => change.field === 'reserve_ratio');
  assert.ok(ratioChange);
  assert.equal(ratioChange.before, '0.32900000');
  assert.equal(ratioChange.after, Decimal.parse('0.2').toString());
  assert.equal(payload.changes.some(change => change.field === 'initial_capital'), false);

  assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), snapshotSummary(result.snapshot));
});

test('BC-02 主路径：initial_capital 1000→2000 触发重算并落 1 行 config.change 审计', () => {
  const { service, repository } = createService();
  const result = service.configure(SANDBOX, {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-capital',
    initial_capital: '2000',
  });

  assert.equal(result.changed, true);
  assert.equal(result.duplicate, false);
  assert.equal(result.audit_event_id, 'config.change:capital_budget:req-261-capital');

  const rows = repository.listAuditEvents(SANDBOX);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.action, 'config.change');
  const payload = JSON.parse(row.payload);
  assert.equal(payload.recompute_reason, 'initial_capital_changed');
  const capitalChange = payload.changes.find(change => change.field === 'initial_capital');
  assert.ok(capitalChange);
  assert.equal(capitalChange.before, Decimal.parse('1000').toString());
  assert.equal(capitalChange.after, Decimal.parse('2000').toString());
  assert.equal(payload.changes.some(change => change.field === 'reserve_ratio'), false);

  const afterState = JSON.parse(row.after_state);
  assert.equal(afterState.initial_capital, Decimal.parse('2000').toString());
  const base = computeCapitalBase({
    initial_capital: '2000',
    realized_pnl: '0',
    net_deposit: '0',
    net_withdrawal: '0',
  });
  assert.equal(afterState.capital_base, base.total.toString());
  const expected = allocateBudget({ capital_base: base.total, reserve_ratio: '0.329' });
  assert.equal(afterState.reserve_amount, expected.reserve_amount.toString());
  assert.equal(afterState.day_budget, expected.day_budget.toString());
  assert.equal(afterState.swing_budget, expected.swing_budget.toString());

  const snapshot = result.snapshot;
  assert.equal(snapshot.capital_base.total.toString(), base.total.toString());
  assert.notEqual(snapshot.capital_base.total.toString(), Decimal.parse('1000').toString());
  assert.equal(snapshot.allocation.reserve_amount.toString(), expected.reserve_amount.toString());
  assert.equal(snapshot.allocation.day_budget.toString(), expected.day_budget.toString());
  assert.equal(snapshot.allocation.swing_budget.toString(), expected.swing_budget.toString());
  assert.equal(snapshot.recompute_reason, 'initial_capital_changed');
});

test('BC-03 双参数同时变化：1 行、后写者覆盖原因、changes 按 DIGEST_FIELDS 顺序', () => {
  const first = createService();
  const both = first.service.configure(SANDBOX, {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-both',
    reserve_ratio: '0.1',
    initial_capital: '2000',
  });
  assert.equal(both.changed, true);
  const rows = first.repository.listAuditEvents(SANDBOX);
  assert.equal(rows.length, 1);
  const payload = JSON.parse(rows[0].payload);
  assert.equal(payload.recompute_reason, 'initial_capital_changed');
  const fields = payload.changes.map(change => change.field);
  assert.equal(fields.includes('initial_capital'), true);
  assert.equal(fields.includes('reserve_ratio'), true);
  assert.equal(fields.indexOf('initial_capital') < fields.indexOf('reserve_ratio'), true);

  const second = createService();
  const onlyCapital = second.service.configure(SANDBOX, {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-same-ratio',
    reserve_ratio: '0.329',
    initial_capital: '2000',
  });
  assert.equal(onlyCapital.changed, true);
  const secondRows = second.repository.listAuditEvents(SANDBOX);
  assert.equal(secondRows.length, 1);
  const secondPayload = JSON.parse(secondRows[0].payload);
  assert.equal(secondPayload.recompute_reason, 'initial_capital_changed');
  assert.equal(secondPayload.changes.some(change => change.field === 'initial_capital'), true);
  assert.equal(secondPayload.changes.some(change => change.field === 'reserve_ratio'), false);
});

test('BC-04 参数未变化不写审计：三组请求均 changed=false 且账本不留痕', () => {
  const { service, repository } = createService();
  const before = snapshotSummary(service.snapshot(SANDBOX));
  const attempts = [
    { occurred_at: AT, actor: 'user', request_id: 'req-261-noop-1', reserve_ratio: '0.329' },
    { occurred_at: AT, actor: 'user', request_id: 'req-261-noop-2', initial_capital: '1000' },
    {
      occurred_at: AT,
      actor: 'user',
      request_id: 'req-261-noop-3',
      reserve_ratio: '0.329',
      initial_capital: '1000',
    },
  ];
  for (const input of attempts) {
    const result = service.configure(SANDBOX, input);
    assert.equal(result.changed, false);
    assert.equal(result.duplicate, false);
    assert.equal(result.audit_event_id, null);
    assert.deepEqual(result.before_state, result.after_state);
    assert.equal(repository.listAuditEvents(SANDBOX).length, 0);
    assert.equal(service.history().length, 0);
    assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), before);
  }
  const snapshot = service.snapshot(SANDBOX);
  assert.equal(snapshot.recompute_reason, 'initial');
  assert.equal(snapshot.recomputed_at, '');
});

// ============================================================ 幂等

test('BC-05 同 request_id 同内容重放：返回首行 event_id、零新写、账本不重执行', () => {
  const { service, repository } = createService();
  const r1 = {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-r1',
    reserve_ratio: '0.2',
  };
  const first = service.configure(SANDBOX, r1);
  assert.equal(first.changed, true);
  assert.equal(first.duplicate, false);
  const [firstRow] = repository.listAuditEvents(SANDBOX);
  const afterFirst = snapshotSummary(service.snapshot(SANDBOX));
  const historyAfterFirst = service.history().length;

  const replay = service.configure(SANDBOX, r1);
  assert.equal(replay.changed, true);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.audit_event_id, first.audit_event_id);
  assert.equal(replay.audit_event_id, firstRow.event_id);
  assert.deepEqual(replay.before_state, JSON.parse(firstRow.before_state));
  assert.deepEqual(replay.after_state, JSON.parse(firstRow.after_state));
  assert.equal(repository.listAuditEvents(SANDBOX).length, 1);
  assert.equal(service.history().length, historyAfterFirst);
  assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), afterFirst);

  // 账本已前进（R2 把比例改为 0.1）后再原样重放 R1：结果与首行一致，账本仍是 R2 后的状态。
  const r2 = {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-r2',
    reserve_ratio: '0.1',
  };
  const second = service.configure(SANDBOX, r2);
  assert.equal(second.changed, true);
  assert.equal(second.duplicate, false);
  assert.equal(repository.listAuditEvents(SANDBOX).length, 2);
  const afterSecond = snapshotSummary(service.snapshot(SANDBOX));
  const historyAfterSecond = service.history().length;

  const replayLate = service.configure(SANDBOX, r1);
  assert.equal(replayLate.changed, true);
  assert.equal(replayLate.duplicate, true);
  assert.equal(replayLate.audit_event_id, first.audit_event_id);
  assert.equal(replayLate.after_state.reserve_ratio, '0.20000000');
  assert.deepEqual(replayLate.after_state, JSON.parse(firstRow.after_state));
  assert.equal(repository.listAuditEvents(SANDBOX).length, 2);
  assert.equal(service.history().length, historyAfterSecond);
  assert.equal(service.snapshot(SANDBOX).allocation.reserve_ratio.toString(), '0.10000000');
  assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), afterSecond);
});

test('BC-06 同 request_id 不同内容：抛 trade_duplicate_id 且零写', () => {
  const { service, repository } = createService();
  const first = service.configure(SANDBOX, {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-dup',
    reserve_ratio: '0.2',
  });
  assert.equal(first.changed, true);
  const baseline = snapshotSummary(service.snapshot(SANDBOX));
  const historyLength = service.history().length;
  assert.equal(repository.listAuditEvents(SANDBOX).length, 1);

  const cases = [
    { occurred_at: AT, actor: 'user', request_id: 'req-261-dup', reserve_ratio: '0.25' },
    {
      occurred_at: AT,
      actor: 'user',
      request_id: 'req-261-dup',
      reserve_ratio: '0.2',
      initial_capital: '3000',
    },
  ];
  for (const input of cases) {
    assertTradeError(
      () => service.configure(SANDBOX, input),
      'trade_duplicate_id',
      error => assert.equal(error.detail.request_id, 'req-261-dup'),
    );
    assert.equal(repository.listAuditEvents(SANDBOX).length, 1);
    assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), baseline);
    assert.equal(service.history().length, historyLength);
  }
});

// ============================================================ 审计失败与原子性

test('BC-07 审计写入后抛错：真实事务回滚、原样上抛、账本不变，恢复后同 request_id 重试成功', () => {
  const { repository } = createService();
  const faulty = createFaultyRepository(repository, 'after-write');
  const service = new CapitalBudgetConfigService({ repository: faulty.wrapper, scope: SANDBOX });
  const before = snapshotSummary(service.snapshot(SANDBOX));
  const input = {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-bc07',
    reserve_ratio: '0.2',
  };

  let caught = null;
  try {
    service.configure(SANDBOX, input);
  } catch (error) {
    caught = error;
  }
  assert.strictEqual(caught, faulty.injected);
  assert.equal(caught.message, 'injected-audit-failure');
  assert.equal(repository.listAuditEvents(SANDBOX).length, 0);
  assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), before);
  assert.equal(service.history().length, 0);

  faulty.disableFailure();
  const retried = service.configure(SANDBOX, input);
  assert.equal(retried.changed, true);
  assert.equal(retried.duplicate, false);
  assert.equal(retried.audit_event_id, 'config.change:capital_budget:req-261-bc07');
  assert.equal(repository.listAuditEvents(SANDBOX).length, 1);
  assert.equal(service.snapshot(SANDBOX).allocation.reserve_ratio.toString(), '0.20000000');
  assert.equal(service.history().length, 1);
});

test('BC-08 审计写直接抛错（未写入）：原样上抛、零写、账本不变，恢复后同 request_id 重试成功', () => {
  const { repository } = createService();
  const faulty = createFaultyRepository(repository, 'before-write');
  const service = new CapitalBudgetConfigService({ repository: faulty.wrapper, scope: SANDBOX });
  const before = snapshotSummary(service.snapshot(SANDBOX));
  const input = {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-bc08',
    reserve_ratio: '0.2',
  };

  let caught = null;
  try {
    service.configure(SANDBOX, input);
  } catch (error) {
    caught = error;
  }
  assert.strictEqual(caught, faulty.injected);
  assert.equal(caught.message, 'injected-audit-failure');
  assert.equal(repository.listAuditEvents(SANDBOX).length, 0);
  assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), before);
  assert.equal(service.history().length, 0);

  faulty.disableFailure();
  const retried = service.configure(SANDBOX, input);
  assert.equal(retried.changed, true);
  assert.equal(retried.duplicate, false);
  assert.equal(retried.audit_event_id, 'config.change:capital_budget:req-261-bc08');
  assert.equal(repository.listAuditEvents(SANDBOX).length, 1);
  assert.equal(service.snapshot(SANDBOX).allocation.reserve_ratio.toString(), '0.20000000');
  assert.equal(service.history().length, 1);
});

// ============================================================ 非法入参与边界

test('BC-09 上下文与命名空间非法 fail-closed 零写', () => {
  const { service, repository } = createService();
  const before = snapshotSummary(service.snapshot(SANDBOX));
  const assertUntouched = () => {
    assert.equal(repository.listAuditEvents(SANDBOX).length, 0);
    assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), before);
    assert.equal(service.history().length, 0);
  };
  const badIdentifiers = ['', 'a b', 'x'.repeat(129), 'a\nb'];

  for (const actor of badIdentifiers) {
    assertTradeError(
      () =>
        service.configure(SANDBOX, {
          occurred_at: AT,
          actor,
          request_id: 'req-261-ctx',
          reserve_ratio: '0.2',
        }),
      'trade_invalid_argument',
      error => assert.equal(error.detail.field, 'actor'),
    );
    assertUntouched();
  }
  for (const requestId of badIdentifiers) {
    assertTradeError(
      () =>
        service.configure(SANDBOX, {
          occurred_at: AT,
          actor: 'user',
          request_id: requestId,
          reserve_ratio: '0.2',
        }),
      'trade_invalid_argument',
      error => assert.equal(error.detail.field, 'request_id'),
    );
    assertUntouched();
  }
  for (const occurredAt of ['', 'not-a-time']) {
    assertTradeError(
      () =>
        service.configure(SANDBOX, {
          occurred_at: occurredAt,
          actor: 'user',
          request_id: 'req-261-ctx-time',
          reserve_ratio: '0.2',
        }),
      'trade_invalid_argument',
      error => assert.equal(error.detail.field, 'occurred_at'),
    );
    assertUntouched();
  }
  assertTradeError(
    () =>
      service.configure(LIVE_SAME_ACCOUNT, {
        occurred_at: AT,
        actor: 'user',
        request_id: 'req-261-ctx-scope-mode',
        reserve_ratio: '0.2',
      }),
    'trade_scope_violation',
  );
  assertUntouched();
  assertTradeError(
    () =>
      service.configure(OTHER_SANDBOX, {
        occurred_at: AT,
        actor: 'user',
        request_id: 'req-261-ctx-scope-account',
        reserve_ratio: '0.2',
      }),
    'trade_scope_violation',
  );
  assertUntouched();
  assertTradeError(() => service.snapshot(LIVE_SAME_ACCOUNT), 'trade_scope_violation');
  assertTradeError(() => service.snapshot(OTHER_SANDBOX), 'trade_scope_violation');
  assertUntouched();
});

test('BC-10 参数非法 fail-closed 零写，且合法调用前态等于首次非法尝试前摘要', () => {
  const { service, repository } = createService();
  const beforeSnapshot = service.snapshot(SANDBOX);
  const beforeDigest = digestFromSnapshot(beforeSnapshot);
  const beforeSummary = snapshotSummary(beforeSnapshot);
  const assertUntouched = () => {
    assert.equal(repository.listAuditEvents(SANDBOX).length, 0);
    assert.deepEqual(snapshotSummary(service.snapshot(SANDBOX)), beforeSummary);
    assert.equal(service.history().length, 0);
  };
  const base = { occurred_at: AT, actor: 'user' };

  for (const ratio of ['0.33', '-0.01']) {
    assertTradeError(
      () =>
        service.configure(SANDBOX, {
          ...base,
          request_id: 'req-261-bc10-ratio',
          reserve_ratio: ratio,
        }),
      'trade_invalid_argument',
      error => {
        assert.equal(error.detail.reserve_ratio_min, '0');
        assert.equal(error.detail.reserve_ratio_max, '0.329');
      },
    );
    assertUntouched();
  }
  for (const ratio of ['abc', '0.123456789']) {
    assertTradeError(
      () =>
        service.configure(SANDBOX, {
          ...base,
          request_id: 'req-261-bc10-decimal',
          reserve_ratio: ratio,
        }),
      'trade_invalid_decimal',
    );
    assertUntouched();
  }
  assertTradeError(
    () =>
      service.configure(SANDBOX, {
        ...base,
        request_id: 'req-261-bc10-capital',
        initial_capital: '-1',
      }),
    'trade_invalid_argument',
    error => assert.equal(error.detail.field, 'initial_capital'),
  );
  assertUntouched();
  assertTradeError(
    () =>
      service.configure(SANDBOX, {
        ...base,
        request_id: 'req-261-bc10-capital-decimal',
        initial_capital: '1.123456789',
      }),
    'trade_invalid_decimal',
  );
  assertUntouched();
  assertTradeError(
    () =>
      service.configure(SANDBOX, {
        ...base,
        request_id: 'req-261-bc10-missing',
      }),
    'trade_invalid_argument',
    error => {
      assert.match(error.message, /至少提供/);
      assert.deepEqual(error.detail, {});
    },
  );
  assertUntouched();

  const legal = service.configure(SANDBOX, {
    ...base,
    request_id: 'req-261-bc10-legal',
    reserve_ratio: '0.2',
  });
  assert.equal(legal.changed, true);
  assert.deepEqual(legal.before_state, beforeDigest);
  assert.equal(legal.after_state.reserve_ratio, Decimal.parse('0.2').toString());
  assert.equal(repository.listAuditEvents(SANDBOX).length, 1);
});

test('BC-11 审计行形状与规则源一致性：reason_code=null、payload 两键、14 字段规范串、无新迁移', () => {
  const { service, repository } = createService();
  const result = service.configure(SANDBOX, {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-261-shape',
    reserve_ratio: '0.2',
  });
  assert.equal(result.changed, true);
  const rows = repository.listAuditEvents(SANDBOX);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.reason_code, null);

  const payload = JSON.parse(row.payload);
  assert.deepEqual(Object.keys(payload).sort(), ['changes', 'recompute_reason']);
  const digestFields = [
    'available_balance',
    'capital_base',
    'day_budget',
    'day_occupied',
    'day_remaining',
    'initial_capital',
    'net_cash_flow',
    'realized_pnl',
    'reserve_amount',
    'reserve_ratio',
    'swing_budget',
    'swing_occupied',
    'swing_remaining',
    'total_occupied',
  ];
  for (const stateText of [row.before_state, row.after_state]) {
    const state = JSON.parse(stateText);
    assert.deepEqual(Object.keys(state).sort(), digestFields);
    for (const value of Object.values(state)) {
      assert.match(value, /^-?\d+\.\d{8}$/);
    }
  }

  assert.equal(row.entity_id, 'capital_budget');
  assert.equal(row.entity_id.includes(ACCOUNT), false);
  assert.equal(row.payload.includes(ACCOUNT), false);
  assert.equal(row.before_state.includes(ACCOUNT), false);
  assert.equal(row.after_state.includes(ACCOUNT), false);
  assert.equal(rows.every(item => item.action === 'config.change'), true);
  assert.equal(MIGRATIONS.length, 8);
  assert.equal(LATEST_SCHEMA_VERSION, 8);
});

test('BC-12 CapitalBudgetBook.clone() 正确性与独立性', () => {
  const book = new CapitalBudgetBook(SANDBOX);
  const ctx = { occurred_at: AT, actor: 'system', request_id: 'req-c12' };
  book.applyRealizedPnl(SANDBOX, { ...ctx, request_id: 'req-c12-pnl', amount: '12.5' });
  book.applyDeposit(SANDBOX, { ...ctx, request_id: 'req-c12-deposit', amount: '250' });
  book.applyWithdrawal(SANDBOX, { ...ctx, request_id: 'req-c12-withdraw', amount: '50' });
  book.commitOccupancy(SANDBOX, {
    ...ctx,
    request_id: 'req-c12-day',
    commitment_id: 'cmt-day-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '10',
  });
  book.commitOccupancy(SANDBOX, {
    ...ctx,
    request_id: 'req-c12-swing',
    commitment_id: 'cmt-swing-1',
    bucket: 'swing',
    source: 'position',
    reference_id: 'pos-1',
    amount: '20',
  });
  const ledgerEntry = {
    ...SANDBOX,
    entry_id: 'led-1',
    entry_type: 'deposit',
    amount: '100',
    currency: 'USDT',
    instId: null,
    reference_id: null,
    occurred_at: AT,
  };
  book.applyLedgerEntry(SANDBOX, ledgerEntry, { ...ctx, request_id: 'req-c12-ledger' });

  const copy = book.clone();

  // ① 同状态：快照摘要、留痕、作用域逐字段相等。
  assert.deepEqual(snapshotSummary(copy.snapshot(SANDBOX)), snapshotSummary(book.snapshot(SANDBOX)));
  assert.deepEqual(copy.history(), book.history());
  assert.deepEqual(copy.scope, book.scope);

  // ④ appliedLedgerEntries 被复制：同 entry_id 在副本上幂等跳过，留痕数不变。
  const copyHistoryBeforeReplay = copy.history().length;
  copy.applyLedgerEntry(SANDBOX, ledgerEntry, { ...ctx, request_id: 'req-c12-ledger-replay' });
  assert.equal(copy.history().length, copyHistoryBeforeReplay);

  // ② 改副本：原账本快照与留痕不变。
  const bookSummaryBefore = snapshotSummary(book.snapshot(SANDBOX));
  const bookHistoryBefore = book.history();
  copy.configure(SANDBOX, {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-c12-copy-config',
    reserve_ratio: '0.2',
  });
  copy.applyRealizedPnl(SANDBOX, { ...ctx, request_id: 'req-c12-copy-pnl', amount: '-5' });
  copy.commitOccupancy(SANDBOX, {
    ...ctx,
    request_id: 'req-c12-copy-occupy',
    commitment_id: 'cmt-day-2',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-2',
    amount: '5',
  });
  copy.releaseOccupancy(SANDBOX, {
    ...ctx,
    request_id: 'req-c12-copy-release',
    commitment_id: 'cmt-day-1',
  });
  assert.deepEqual(snapshotSummary(book.snapshot(SANDBOX)), bookSummaryBefore);
  assert.deepEqual(book.history(), bookHistoryBefore);

  // ③ 改原账本：副本快照与留痕不变（records 数组与占用账本独立）。
  const copySummaryBefore = snapshotSummary(copy.snapshot(SANDBOX));
  const copyHistoryBefore = copy.history();
  book.configure(SANDBOX, {
    occurred_at: AT,
    actor: 'user',
    request_id: 'req-c12-book-config',
    reserve_ratio: '0.25',
  });
  assert.deepEqual(snapshotSummary(copy.snapshot(SANDBOX)), copySummaryBefore);
  assert.deepEqual(copy.history(), copyHistoryBefore);

  // ⑤ 跨作用域 configure 被拒绝。
  assertTradeError(
    () =>
      copy.configure(LIVE_SAME_ACCOUNT, {
        occurred_at: AT,
        actor: 'user',
        request_id: 'req-c12-cross',
        reserve_ratio: '0.1',
      }),
    'trade_scope_violation',
  );
  // ⑥ 本用例全程未打开数据库：构造与 clone 零 DB 依赖。
});

test('BC-13 静态边界与能力面：IPC 13、renderer/preload 0 命中、main 仅 1 处 configure、服务无时钟/IO、常量不变', () => {
  assert.equal(Object.keys(IPC_CHANNELS).length, 13);

  const rendererSource = readAllText(path.join(SRC_ROOT, 'renderer'));
  const preloadSource = readAllText(path.join(SRC_ROOT, 'preload'));
  for (const [label, text] of [
    ['renderer', rendererSource],
    ['preload', preloadSource],
  ]) {
    assert.equal(text.includes('capital-budget-config'), false, `${label} 不应出现 capital-budget-config`);
    assert.equal(
      text.includes('CapitalBudgetConfigService'),
      false,
      `${label} 不应出现 CapitalBudgetConfigService`,
    );
  }

  const mainDir = path.join(SRC_ROOT, 'main');
  const configureHits = {};
  for (const name of fs.readdirSync(mainDir).filter(file => file.endsWith('.ts'))) {
    const source = stripComments(fs.readFileSync(path.join(mainDir, name), 'utf8'));
    const hits = (source.match(/\.configure\s*\(/g) ?? []).length;
    if (hits > 0) {
      configureHits[name] = hits;
    }
  }
  assert.deepEqual(configureHits, { 'capital-budget-config-service.ts': 1 });

  const serviceSource = stripComments(
    fs.readFileSync(path.join(mainDir, 'capital-budget-config-service.ts'), 'utf8'),
  );
  const forbidden = [
    ['Date.now', /Date\.now/],
    ['new Date', /new\s+Date\b/],
    ['process.env', /process\s*\.\s*env/],
    ['fetch(', /\bfetch\s*\(/],
    ['node:', /\bnode:/],
    ["from 'fs'", /from\s+['"]fs(?:\/promises)?['"]/],
    ["from 'electron'", /from\s+['"]electron['"]/],
    ['INSERT INTO', /INSERT\s+INTO/i],
    ['audit_events', /audit_events/],
  ];
  for (const [label, pattern] of forbidden) {
    assert.equal(pattern.test(serviceSource), false, `新服务源码（去注释后）不应命中 ${label}`);
  }
  assert.equal((serviceSource.match(/\.appendAuditEvent\s*\(/g) ?? []).length, 1);
  assert.equal((serviceSource.match(/\btoBudgetConfigAuditEvent\s*\(/g) ?? []).length, 1);

  assert.equal(DEFAULT_SANDBOX_INITIAL_CAPITAL, '1000');
  assert.equal(RESERVE_RATIO_MIN, '0');
  assert.equal(RESERVE_RATIO_MAX, '0.329');
  assert.deepEqual({ ...BUDGET_BASE_WEIGHTS }, { day: '35.7', swing: '31.4', total: '67.1' });
});

test('BC-14 构造期 fail-closed：比例/本金/非沙盘/仓储作用域/非法命名空间均拒绝且零写 DB', () => {
  const driver = openDatabase();
  const repository = new TradeRepository(driver, SANDBOX);
  const otherRepository = new TradeRepository(driver, OTHER_SANDBOX);
  const liveRepository = new TradeRepository(driver, LIVE_SAME_ACCOUNT);

  assertTradeError(
    () => new CapitalBudgetConfigService({ repository, scope: SANDBOX, reserve_ratio: '0.4' }),
    'trade_invalid_argument',
  );
  assertTradeError(
    () => new CapitalBudgetConfigService({ repository, scope: SANDBOX, reserve_ratio: 'abc' }),
    'trade_invalid_decimal',
  );
  assertTradeError(
    () => new CapitalBudgetConfigService({ repository, scope: SANDBOX, initial_capital: '-1' }),
    'trade_invalid_argument',
  );
  assertTradeError(
    () => new CapitalBudgetConfigService({ repository: liveRepository, scope: LIVE_SAME_ACCOUNT }),
    'trade_invalid_argument',
  );
  assertTradeError(
    () => new CapitalBudgetConfigService({ repository: otherRepository, scope: SANDBOX }),
    'trade_scope_violation',
  );
  assertTradeError(
    () =>
      new CapitalBudgetConfigService({
        repository,
        scope: { mode: 'bogus', account_id: ACCOUNT },
      }),
    'trade_invalid_mode',
  );
  assertTradeError(
    () =>
      new CapitalBudgetConfigService({
        repository,
        scope: { mode: 'sandbox', account_id: 'bad-account' },
      }),
    'trade_invalid_account_id',
  );

  assert.equal(repository.listAuditEvents(SANDBOX).length, 0);
  assert.equal(otherRepository.listAuditEvents(OTHER_SANDBOX).length, 0);
  assert.equal(liveRepository.listAuditEvents(LIVE_SAME_ACCOUNT).length, 0);
});
