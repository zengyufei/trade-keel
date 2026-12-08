#!/usr/bin/env node
/**
 * #44 同币互斥与 A setup 优先级演示（本地 sandbox_sim，无网络、无交易所写请求）。
 *
 * 运行：
 *   cd apps/desktop && npm run build
 *   cd ../.. && node output/issue-44/demo.mjs > output/issue-44/demo-output.json
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SqliteDriver, migrateUp } from './../../apps/desktop/dist/storage/index.js';
import {
  TradeRepository,
  decideSameCoinSlot,
  emptySameCoinSlotSnapshot,
  makeScope,
  readSameCoinOccupancy,
} from './../../apps/desktop/dist/trade/index.js';

const scope = makeScope('sandbox', 'acct_issue_44_demo');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-t44-demo-'));
const driver = new SqliteDriver({ filePath: path.join(directory, 'trade-keel.sqlite3') });

function candidate(overrides) {
  const product = overrides.product ?? 'spot';
  return {
    setup: 'v0.1',
    product,
    inst_id: product === 'spot' ? 'BTC-USDT' : 'BTC-USDT-SWAP',
    base_ccy: 'BTC',
    direction: 'long',
    setup_enabled: true,
    product_authorized: true,
    setup_id: 'v01-t0-1',
    state: 'triggered',
    ...overrides,
  };
}

function decide(overrides) {
  const decisionScope = overrides.scope ?? scope;
  const occupancy = overrides.occupancy ?? {
    scope: decisionScope,
    base_ccy: 'BTC',
    positions: [],
    intents: [],
    occupied: false,
    a_occupied: false,
    non_a_attributions: [],
  };
  return decideSameCoinSlot({
    scope: decisionScope,
    base_ccy: 'BTC',
    occupancy,
    candidates: overrides.candidates ?? [],
    snapshot: overrides.snapshot ?? emptySameCoinSlotSnapshot(decisionScope, 'BTC'),
    v02_had_confirmed_breakout: overrides.v02_had_confirmed_breakout ?? false,
  });
}

driver.open();
migrateUp(driver);
const repository = new TradeRepository(driver, scope);

const scenarios = {};

repository.upsertPosition(scope, {
  mode: scope.mode,
  account_id: scope.account_id,
  position_id: 'pos-btc-perp',
  instId: 'BTC-USDT-SWAP',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  ownership: 'strategy',
  direction: 'long',
  state: 'open',
  quantity: '0.14900000',
  average_entry_price: '101.21000000',
  realized_pnl: '0.00000000',
  margin: '15.00000000',
  leverage: '1.00000000',
  opened_at: '2026-01-10T08:35:00Z',
  updated_at: '2026-01-10T08:35:00Z',
});

scenarios.AC1_perp_position_blocks_spot_and_perp = decide({
  occupancy: readSameCoinOccupancy(driver, scope, 'BTC', {
    attributePosition: () => ({ attribution: 'strategy_a', setup: 'v0.1' }),
    attributeIntent: () => 'unknown',
  }),
  candidates: [
    candidate({ product: 'spot', inst_id: 'BTC-USDT' }),
    candidate({ product: 'perp', inst_id: 'BTC-USDT-SWAP' }),
  ],
});

const otherScope = makeScope('sandbox', 'acct_issue_44_demo_b');
scenarios.AC4_other_account_isolated = decide({
  scope: otherScope,
  occupancy: readSameCoinOccupancy(driver, otherScope, 'BTC'),
  candidates: [candidate({ product: 'spot', inst_id: 'BTC-USDT' })],
});

scenarios.AC2_v02_waiting_preempts_v01_pending = decide({
  candidates: [
    candidate({ setup: 'v0.1', state: 'pending_trigger', setup_id: 'v01-t0-1' }),
    candidate({
      setup: 'v0.2',
      state: 'waiting_pullback',
      setup_id: 'v02-anchor-1',
    }),
  ],
  v02_had_confirmed_breakout: true,
});

scenarios.AC3_same_tier_spot_preferred = decide({
  candidates: [
    candidate({ product: 'spot', inst_id: 'BTC-USDT' }),
    candidate({ product: 'perp', inst_id: 'BTC-USDT-SWAP' }),
  ],
});

scenarios.AC2_old_trigger_rejected_after_v02_ends = decide({
  snapshot: scenarios.AC2_v02_waiting_preempts_v01_pending.snapshot,
  candidates: [
    candidate({ setup: 'v0.1', state: 'triggered', setup_id: 'v01-t0-1' }),
    candidate({ setup: 'v0.2', state: 'ended', setup_id: 'v02-anchor-1' }),
  ],
  v02_had_confirmed_breakout: true,
});

driver.close();
fs.rmSync(directory, { recursive: true, force: true });

process.stdout.write(`${JSON.stringify(scenarios, null, 2)}\n`);
