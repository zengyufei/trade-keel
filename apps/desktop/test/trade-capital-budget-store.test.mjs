/**
 * 资金基数与预算的**持久化往返**（契约 §4 / §8；REQ-T2-03）。
 *
 * 本票**不新增数据库结构**：`risk_state` 表（#27 的版本 3 迁移）已经带齐
 * `base_equity` / `ratio` / `total_equity` / `realized_pnl` / `net_deposit` /
 * `day_reserved` / `swing_reserved`，正好是本票负责的字段；锚点、高水位与停机标志
 * 属于 REQ-T2-06（#34），由调用方提供。
 *
 * 覆盖：
 * - 隔离临时库上迁移到版本 3，`risk_state` / `ledger_entries` 结构可用；
 * - 固定账本样本写入 `ledger_entries` → 读回 → 资金基数与公式一致；
 * - 预算快照 → `risk_state` 行 → 读回，往返逐字段一致；
 * - `(mode, account_id)` 隔离：同名不同账户 / 不同模式互不覆盖；
 * - Down 在有数据时拒绝回滚（不静默丢数据），确认本票没有引入不可回滚的变更。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { LocalStore, SqliteDriver, migrateDown, migrateUp } from '../dist/storage/index.js';
import {
  AppendOnlyLedger,
  CapitalBudgetBook,
  Decimal,
  TradeRepository,
  capitalBaseFromLedger,
  makeScope,
  toBudgetConfigAuditEvent,
  toRiskStateRow,
} from '../dist/trade/index.js';

const SANDBOX = makeScope('sandbox', 'acct_alpha');
const SANDBOX_BETA = makeScope('sandbox', 'acct_beta');
const LIVE = makeScope('live', 'acct_alpha');

const CTX = {
  occurred_at: '2026-12-08T00:00:00Z',
  actor: 'system',
  request_id: 'req-store-1',
};

const tempDirs = [];

function openDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-capital-budget-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return { driver, filePath };
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function ledgerRow(scope, entryId, entryType, amount) {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    entry_id: entryId,
    entry_type: entryType,
    amount,
    currency: 'USDT',
    instId: null,
    reference_id: null,
    occurred_at: '2026-12-08T00:00:00Z',
    created_at: '2026-12-08T00:00:00Z',
  };
}

test('隔离库：版本 3 迁移后 risk_state 与 ledger_entries 可用（本票无新增迁移）', () => {
  const { driver } = openDatabase();
  const tables = driver
    .all(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .map((row) => String(row.name));
  assert.ok(tables.includes('risk_state'));
  assert.ok(tables.includes('ledger_entries'));

  const columns = driver
    .all('PRAGMA table_info(risk_state)')
    .map((row) => String(row.name))
    .sort();
  assert.deepEqual(columns, [
    'account_id',
    'base_equity',
    'day_anchor',
    'day_reserved',
    'halt_flags',
    'high_water',
    'mode',
    'net_deposit',
    'ratio',
    'realized_pnl',
    'swing_reserved',
    'total_equity',
    'updated_at',
    'week_anchor',
  ]);

  // 金额列都是 TEXT（定点十进制），不存浮点。
  for (const column of driver.all('PRAGMA table_info(risk_state)')) {
    if (/equity|pnl|deposit|reserved|anchor|water|ratio/.test(String(column.name))) {
      assert.equal(String(column.type).toUpperCase(), 'TEXT');
    }
  }
  driver.close();
});

test('固定账本样本：写入 ledger_entries 后读回的资金基数与公式一致', () => {
  const { driver } = openDatabase();
  const repository = new TradeRepository(driver, SANDBOX);

  repository.appendLedgerEntry(SANDBOX, ledgerRow(SANDBOX, 'led-1', 'fee', '-0.01992000'));
  repository.appendLedgerEntry(SANDBOX, ledgerRow(SANDBOX, 'led-2', 'realized_pnl', '0.04000000'));
  repository.appendLedgerEntry(
    SANDBOX,
    ledgerRow(SANDBOX, 'led-3', 'funding_fee', '-0.01234567'),
  );
  repository.appendLedgerEntry(SANDBOX, ledgerRow(SANDBOX, 'led-4', 'deposit', '500.00000000'));
  repository.appendLedgerEntry(
    SANDBOX,
    ledgerRow(SANDBOX, 'led-5', 'withdrawal', '-200.00000000'),
  );

  const rows = repository.listLedgerEntries(SANDBOX);
  assert.equal(rows.length, 5);

  // 数据库读回的条目 → 只追加账本 → 资金基数。
  const ledger = new AppendOnlyLedger();
  for (const row of rows) {
    ledger.append({
      entry_id: row.entry_id,
      entry_type: row.entry_type,
      amount: row.amount,
      currency: row.currency,
      instId: row.instId,
      reference_id: row.reference_id,
      occurred_at: row.occurred_at,
    });
  }
  const base = capitalBaseFromLedger({ initial_capital: '1000', ledger });
  assert.equal(base.realized_pnl.toString(), '0.00773433');
  assert.equal(base.net_deposit.toString(), '500.00000000');
  assert.equal(base.net_withdrawal.toString(), '200.00000000');
  assert.equal(base.total.toString(), '1300.00773433');
  const book = new CapitalBudgetBook(SANDBOX);
  for (const entry of rows) book.applyLedgerEntry(SANDBOX, entry, CTX);
  book.applyLedgerEntry(SANDBOX, rows[0], CTX);
  assert.equal(book.snapshot(SANDBOX).capital_base.total.toString(), '1300.00773433');
  assert.equal(book.history().length, rows.length);
  assert.equal(book.history()[0].ledger_reference, rows[0].entry_id);
  assert.throws(() => book.applyLedgerEntry(SANDBOX, { ...rows[0], ...SANDBOX_BETA }, CTX), {
    code: 'trade_scope_violation',
  });

  // 账本只追加：改写与删除被数据库触发器拒绝。
  assert.throws(
    () =>
      driver.run(`UPDATE ledger_entries SET amount = '0' WHERE entry_id = 'led-2'`),
    (error) => {
      assert.match(String(error.detail?.reason ?? error.message), /append-only/i);
      return true;
    },
  );
  driver.close();
});

test('P1：账本重放的负 T 与已实现亏损写入 risk_state 后原样读回', () => {
  const { driver } = openDatabase();
  try {
    const repository = new TradeRepository(driver, SANDBOX);
    const entry = ledgerRow(SANDBOX, 'led-p1', 'realized_pnl', '-1.01');
    repository.appendLedgerEntry(SANDBOX, entry);
    const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1' });
    const snapshot = book.applyLedgerEntry(SANDBOX, repository.getLedgerEntry(SANDBOX, entry.entry_id), CTX);
    repository.upsertRiskState(SANDBOX, toRiskStateRow(SANDBOX, snapshot, {
      day_anchor: '0', week_anchor: '0', high_water: '1', halt_flags: '0', updated_at: CTX.occurred_at,
    }));
    const stored = repository.getRiskState(SANDBOX);
    assert.equal(stored.total_equity, '-0.01000000');
    assert.equal(stored.realized_pnl, '-1.01000000');
    assert.equal(snapshot.last_record?.ledger_reference, entry.entry_id);
  } finally {
    driver.close();
  }
});

test('P1 分批入金：隔离库重放入金后读回仍为负的 T', () => {
  const { driver } = openDatabase();
  try {
    const repository = new TradeRepository(driver, SANDBOX);
    const loss = ledgerRow(SANDBOX, 'led-loss', 'realized_pnl', '-2');
    const deposit = ledgerRow(SANDBOX, 'led-partial-deposit', 'deposit', '0.5');
    repository.appendLedgerEntry(SANDBOX, loss);
    repository.appendLedgerEntry(SANDBOX, deposit);
    const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1' });
    book.applyLedgerEntry(SANDBOX, repository.getLedgerEntry(SANDBOX, loss.entry_id), CTX);
    const snapshot = book.applyLedgerEntry(SANDBOX, repository.getLedgerEntry(SANDBOX, deposit.entry_id), CTX);
    repository.upsertRiskState(SANDBOX, toRiskStateRow(SANDBOX, snapshot, {
      day_anchor: '0', week_anchor: '0', high_water: '1', halt_flags: '0', updated_at: CTX.occurred_at,
    }));
    const stored = repository.getRiskState(SANDBOX);
    assert.equal(stored.total_equity, '-0.50000000');
    assert.equal(stored.net_deposit, '0.50000000');
    assert.equal(snapshot.last_record?.ledger_reference, deposit.entry_id);
  } finally {
    driver.close();
  }
});

test('预算快照 → risk_state 行 → 读回，逐字段一致', () => {
  const { driver, filePath } = openDatabase();
  const repository = new TradeRepository(driver, SANDBOX);

  const book = new CapitalBudgetBook(SANDBOX, { initial_capital: '1000', reserve_ratio: '0.329' });
  book.applyRealizedPnl(SANDBOX, { ...CTX, amount: '25.5', ledger_reference: 'led-2' });
  book.applyDeposit(SANDBOX, { ...CTX, amount: '80' });
  book.applyWithdrawal(SANDBOX, { ...CTX, amount: '100' });
  book.commitOccupancy(SANDBOX, {
    ...CTX,
    commitment_id: 'cm-1',
    bucket: 'day',
    source: 'order',
    reference_id: 'ord-1',
    amount: '120.5',
  });

  const snapshot = book.snapshot(SANDBOX);
  const row = toRiskStateRow(SANDBOX, snapshot, {
    day_anchor: '0',
    week_anchor: '0',
    high_water: '0',
    halt_flags: '0',
    updated_at: '2026-12-08T00:00:00Z',
  });
  repository.upsertRiskState(SANDBOX, row);

  const stored = repository.getRiskState(SANDBOX);
  assert.ok(stored);
  assert.equal(stored.base_equity, row.base_equity);
  assert.equal(stored.ratio, row.ratio);
  assert.equal(stored.total_equity, row.total_equity);
  assert.equal(stored.realized_pnl, row.realized_pnl);
  assert.equal(stored.net_deposit, row.net_deposit);
  assert.equal(stored.day_reserved, row.day_reserved);
  assert.equal(stored.swing_reserved, row.swing_reserved);

  // 逐字段与快照一致（预算基数、占用、余量在快照里能复算出来）。
  assert.equal(stored.total_equity, snapshot.capital_base.total.toString());
  assert.equal(stored.base_equity, snapshot.capital_base.initial_capital.toString());
  assert.equal(stored.ratio, snapshot.allocation.reserve_ratio.toString());
  assert.equal(stored.day_reserved, snapshot.occupancy.day_occupied.toString());
  assert.equal(stored.swing_reserved, snapshot.occupancy.swing_occupied.toString());

  // 重启后读回仍是同一组数字（预算占用可恢复）。
  assert.equal(stored.net_deposit, '-20.00000000');
  assert.equal(Decimal.parse(stored.base_equity).add(Decimal.parse(stored.realized_pnl))
    .add(Decimal.parse(stored.net_deposit)).toString(), stored.total_equity);
  driver.close();
  const reopened = new SqliteDriver({ filePath });
  reopened.open();
  try {
    assert.deepEqual(new TradeRepository(reopened, SANDBOX).getRiskState(SANDBOX), stored);
  } finally {
    reopened.close();
  }
});

test('配置审计使用既有追加表，按账户与模式读回请求及重算依据', () => {
  const { driver } = openDatabase();
  try {
    const book = new CapitalBudgetBook(SANDBOX);
    const snapshot = book.configure(SANDBOX, { ...CTX, actor: 'user', reserve_ratio: '0.1645' });
    const store = new LocalStore(driver);
    const event = toBudgetConfigAuditEvent(snapshot.last_record, 'evt-budget-31');
    assert.ok(event);
    store.appendAuditEvent(event);
    const [stored] = store.listAuditEvents(SANDBOX.mode, SANDBOX.account_id, { requestId: CTX.request_id });
    assert.equal(stored.action, 'config.change');
    assert.equal(stored.actor, 'user');
    assert.equal(stored.occurred_at, CTX.occurred_at);
    assert.equal(stored.request_id, CTX.request_id);
    assert.equal(JSON.parse(stored.before_state).reserve_ratio, '0.32900000');
    assert.equal(JSON.parse(stored.after_state).reserve_ratio, '0.16450000');
    assert.equal(JSON.parse(stored.payload).recompute_reason, 'reserve_ratio_changed');
    assert.deepEqual(store.listAuditEvents(SANDBOX_BETA.mode, SANDBOX_BETA.account_id), []);
    assert.deepEqual(store.listAuditEvents(LIVE.mode, LIVE.account_id), []);
  } finally {
    driver.close();
  }
});

test('(mode, account_id) 隔离：预算与 risk_state 行互不覆盖', () => {
  const { driver } = openDatabase();
  const alpha = new TradeRepository(driver, SANDBOX);
  const beta = new TradeRepository(driver, SANDBOX_BETA);
  const live = new TradeRepository(driver, LIVE);

  const alphaBook = new CapitalBudgetBook(SANDBOX);
  alphaBook.applyDeposit(SANDBOX, { ...CTX, amount: '500' });
  alpha.upsertRiskState(
    SANDBOX,
    toRiskStateRow(SANDBOX, alphaBook.snapshot(SANDBOX), {
      day_anchor: '0',
      week_anchor: '0',
      high_water: '0',
      halt_flags: '0',
      updated_at: '2026-12-08T00:00:00Z',
    }),
  );

  const betaBook = new CapitalBudgetBook(SANDBOX_BETA);
  beta.upsertRiskState(
    SANDBOX_BETA,
    toRiskStateRow(SANDBOX_BETA, betaBook.snapshot(SANDBOX_BETA), {
      day_anchor: '0',
      week_anchor: '0',
      high_water: '0',
      halt_flags: '0',
      updated_at: '2026-12-08T00:00:00Z',
    }),
  );

  assert.equal(alpha.getRiskState(SANDBOX).total_equity, '1500.00000000');
  assert.equal(beta.getRiskState(SANDBOX_BETA).total_equity, '1000.00000000');
  assert.equal(live.getRiskState(LIVE), undefined);

  // 跨作用域写入被拒绝。
  assert.throws(
    () =>
      alpha.upsertRiskState(
        SANDBOX_BETA,
        toRiskStateRow(SANDBOX_BETA, betaBook.snapshot(SANDBOX_BETA), {
          day_anchor: '0',
          week_anchor: '0',
          high_water: '0',
          halt_flags: '0',
          updated_at: '2026-12-08T00:00:00Z',
        }),
      ),
    (error) => {
      assert.equal(error.code, 'trade_scope_violation');
      return true;
    },
  );
  driver.close();
});

test('Down 在有数据时拒绝回滚：本票没有引入不可回滚的结构变更', () => {
  const { driver } = openDatabase();
  const repository = new TradeRepository(driver, SANDBOX);
  const book = new CapitalBudgetBook(SANDBOX);
  repository.upsertRiskState(
    SANDBOX,
    toRiskStateRow(SANDBOX, book.snapshot(SANDBOX), {
      day_anchor: '0',
      week_anchor: '0',
      high_water: '0',
      halt_flags: '0',
      updated_at: '2026-12-08T00:00:00Z',
    }),
  );

  assert.throws(
    () => migrateDown(driver, 2),
    (error) => {
      assert.equal(error.code, 'storage_migration_failed');
      return true;
    },
  );
  // 回滚失败后数据仍在。
  assert.equal(repository.getRiskState(SANDBOX).total_equity, '1000.00000000');
  driver.close();
});
