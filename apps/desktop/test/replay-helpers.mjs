import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeRepository, makeScope } from '../dist/trade/index.js';

export const DEFAULT_REPLAY_SCOPE = makeScope('sandbox', 'acct_issue_42');

export const DEFAULT_REPLAY_INSTRUMENT = Object.freeze({
  instId: 'BTC-USDT',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  tick_size: '0.01',
  lot_size: '0.001',
  min_qty: '0.001',
  maker_fee_rate: '0.0002',
  taker_fee_rate: '0.0005',
});

const DEFAULT_SEEDED_AT = '2026-01-10T00:00:00Z';

const trackedHandles = new Set();

export function buildDeterministicRiskState(scope = DEFAULT_REPLAY_SCOPE, overrides = {}) {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    base_equity: '1000.00000000',
    ratio: '1.00000000',
    total_equity: '1000.00000000',
    realized_pnl: '0.00000000',
    net_deposit: '1000.00000000',
    day_reserved: '0.00000000',
    swing_reserved: '0.00000000',
    day_anchor: '1000.00000000',
    week_anchor: '1000.00000000',
    high_water: '1000.00000000',
    halt_flags: 'none',
    updated_at: DEFAULT_SEEDED_AT,
    ...overrides,
  };
}

export function buildDeterministicTradingAccount(scope = DEFAULT_REPLAY_SCOPE, overrides = {}) {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    display_name: 'Issue 42 Sandbox Replay',
    venue: 'sandbox_sim',
    connection_state: 'connected',
    base_currency: 'USDT',
    created_at: DEFAULT_SEEDED_AT,
    updated_at: DEFAULT_SEEDED_AT,
    ...overrides,
  };
}

export function openReplayDatabase(options = {}) {
  const scope = options.scope ?? DEFAULT_REPLAY_SCOPE;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-t42-replay-'));
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  let cleaned = false;

  const handle = {
    directory,
    filePath,
    scope,
    driver,
    repository: null,
    close() {
      driver.close();
    },
    cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;
      trackedHandles.delete(handle);
      driver.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };

  trackedHandles.add(handle);

  try {
    driver.open();
    migrateUp(driver);
    const repository = new TradeRepository(driver, scope);
    handle.repository = repository;

    if (options.tradingAccount) {
      const accountOverrides = options.tradingAccount === true ? {} : options.tradingAccount;
      repository.upsertTradingAccount(scope, buildDeterministicTradingAccount(scope, accountOverrides));
    }

    if (options.riskState) {
      const riskOverrides = options.riskState === true ? {} : options.riskState;
      repository.upsertRiskState(scope, buildDeterministicRiskState(scope, riskOverrides));
    }

    if (typeof options.seed === 'function') {
      options.seed({ driver, repository, scope });
    }

    return handle;
  } catch (error) {
    handle.cleanup();
    throw error;
  }
}

export function withReplayDatabase(optionsOrCallback, maybeCallback) {
  const hasOptions = typeof optionsOrCallback !== 'function';
  const options = hasOptions ? optionsOrCallback : {};
  const callback = hasOptions ? maybeCallback : optionsOrCallback;
  const handle = openReplayDatabase(options);
  try {
    return callback(handle);
  } finally {
    handle.cleanup();
  }
}

export function cleanupReplayDatabases() {
  for (const handle of [...trackedHandles]) {
    handle.cleanup();
  }
}
