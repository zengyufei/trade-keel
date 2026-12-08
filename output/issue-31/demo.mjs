#!/usr/bin/env node
/**
 * Issue #31 演示脚本（可重复执行）：
 *
 * 1. 固定账本样本 → 资金基数 T → 日内 / 波段 / 底牌预算（r 两端点 + 中间值）；
 * 2. 占用、余量、可用余额；
 * 3. 在**隔离临时库**上把预算快照写进 `risk_state` 并读回（本票无新增迁移）。
 *
 * 用法（先 `cd apps/desktop && npm run build`）：
 *   node output/issue-31/demo.mjs
 *
 * 全部为本地模拟：不连接 OKX、不读真实凭证、不发任何订单。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SqliteDriver, migrateUp } from '../../apps/desktop/dist/storage/index.js';
import {
  AppendOnlyLedger,
  CapitalBudgetBook,
  Decimal,
  TradeRepository,
  allocateBudget,
  buildDepositEntry,
  buildFeeEntry,
  buildFundingFeeEntry,
  buildRealizedPnlEntry,
  buildWithdrawalEntry,
  capitalBaseFromLedger,
  makeScope,
  toRiskStateRow,
} from '../../apps/desktop/dist/trade/index.js';

const scope = makeScope('sandbox', 'acct_demo31');
const ctx = {
  occurred_at: '2026-12-08T00:00:00Z',
  actor: 'system',
  request_id: 'req-demo-31',
};

function line(label, value) {
  process.stdout.write(`${label.padEnd(28)} ${value}\n`);
}

// ---------------------------------------------------------------- 1. 固定账本
const fill = {
  fill_id: 'fill-1',
  client_order_id: 'ord-1',
  instId: 'BTC-USDT',
  side: 'buy',
  quantity: '0.400',
  price: '99.60',
  notional: '39.84000000',
  fee_rate: '0.00050000',
  fee_amount: '0.01992000',
  fee_currency: 'USDT',
  liquidity: 'taker',
  filled_at: '2026-12-08T00:00:00Z',
  slice_index: 0,
};

const ledger = new AppendOnlyLedger();
ledger.append(buildFeeEntry(fill));
ledger.append(buildRealizedPnlEntry(fill, Decimal.parse('0.04')));
ledger.append(
  buildFundingFeeEntry({
    entry_id: 'led-funding-1',
    currency: 'USDT',
    amount: '0.01234567',
    occurred_at: ctx.occurred_at,
  }),
);
ledger.append(
  buildDepositEntry({
    entry_id: 'led-dep-1',
    currency: 'USDT',
    amount: '500',
    occurred_at: ctx.occurred_at,
  }),
);
ledger.append(
  buildWithdrawalEntry({
    entry_id: 'led-wd-1',
    currency: 'USDT',
    amount: '200',
    occurred_at: ctx.occurred_at,
  }),
);

const capitalBase = capitalBaseFromLedger({ initial_capital: '1000', ledger });
process.stdout.write('== 1. 固定账本样本 ==\n');
line('T0', capitalBase.initial_capital.toString());
line('已实现盈亏（净）', capitalBase.realized_pnl.toString());
line('净入金', capitalBase.net_deposit.toString());
line('净出金', capitalBase.net_withdrawal.toString());
line('T', capitalBase.total.toString());
process.stdout.write('\n');

process.stdout.write('== 2. r 两端点与中间值（T = 1300.00773433） ==\n');
for (const reserveRatio of ['0', '0.1645', '0.329']) {
  const allocation = allocateBudget({
    capital_base: capitalBase.total,
    reserve_ratio: reserveRatio,
  });
  process.stdout.write(
    `  r=${reserveRatio.padEnd(7)} day=${allocation.day_budget.toString()} ` +
      `swing=${allocation.swing_budget.toString()} reserve=${allocation.reserve_amount.toString()}\n`,
  );
}
process.stdout.write('\n');

// ------------------------------------------------- 3. 账本 + 占用 + 数据库往返
const book = new CapitalBudgetBook(scope, { initial_capital: '1000', reserve_ratio: '0.329' });
book.applyRealizedPnl(scope, { ...ctx, amount: capitalBase.realized_pnl.toString() });
book.applyDeposit(scope, { ...ctx, amount: '500' });
book.applyWithdrawal(scope, { ...ctx, amount: '200' });
book.commitOccupancy(scope, {
  ...ctx,
  commitment_id: 'cm-day-1',
  bucket: 'day',
  source: 'position',
  reference_id: 'pos-1',
  amount: '120.5',
});
book.commitOccupancy(scope, {
  ...ctx,
  commitment_id: 'cm-swing-1',
  bucket: 'swing',
  source: 'position',
  reference_id: 'pos-2',
  amount: '80',
});

const snapshot = book.snapshot(scope);
process.stdout.write('== 3. 预算基数 / 占用 / 余量 / 可用余额 ==\n');
line('预算基数 T', snapshot.allocation.capital_base.toString());
line('日内预算 / 占用 / 余量',
  `${snapshot.allocation.day_budget.toString()} / ` +
    `${snapshot.occupancy.day_occupied.toString()} / ${snapshot.occupancy.day_remaining.toString()}`);
line('波段预算 / 占用 / 余量',
  `${snapshot.allocation.swing_budget.toString()} / ` +
    `${snapshot.occupancy.swing_occupied.toString()} / ${snapshot.occupancy.swing_remaining.toString()}`);
line('底牌（不进入自动交易）', snapshot.allocation.reserve_amount.toString());
line('沙盘可用余额', snapshot.available_balance.toString());
process.stdout.write('\n');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue31-demo-'));
const filePath = path.join(directory, 'trade-keel.sqlite3');
try {
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const repository = new TradeRepository(driver, scope);
  repository.upsertRiskState(
    scope,
    toRiskStateRow(scope, snapshot, {
      day_anchor: '0',
      week_anchor: '0',
      high_water: '0',
      halt_flags: '0',
      updated_at: ctx.occurred_at,
    }),
  );
  const stored = repository.getRiskState(scope);
  process.stdout.write('== 4. risk_state 往返（隔离临时库，版本 3 迁移） ==\n');
  line('base_equity (T0)', stored.base_equity);
  line('ratio (r)', stored.ratio);
  line('total_equity (T)', stored.total_equity);
  line('realized_pnl', stored.realized_pnl);
  line('net_deposit', stored.net_deposit);
  line('day_reserved', stored.day_reserved);
  line('swing_reserved', stored.swing_reserved);
  driver.close();
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}

process.stdout.write('\n== 5. 重算留痕（可解释 / 可审计） ==\n');
for (const record of book.history()) {
  process.stdout.write(
    `  ${record.recompute_reason} | audit_action=${record.audit_action} | ` +
      `${record.reason_detail} | changed=${record.changes.map((change) => change.field).join(',')}\n`,
  );
}
