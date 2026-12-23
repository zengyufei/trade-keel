/**
 * #44 同币互斥与 A setup 优先级（REQ-T2-13）。
 *
 * 契约口径：`docs/architecture/t2-execution-contract.md` §11「同根冲突与互斥」、
 * §8（策略持仓按基础币唯一）、§6（意图状态机）、§9.2 / §9.3（领域码与过程留痕分层）、
 * `交易策略与产品方案.md` §3.1.1「互斥与优先级」与 §3.1.4 验收用例。
 *
 * 全部样本都在本机 `sandbox_sim` SQLite 上跑：不联网、不发交易所写请求、不读 `.env`。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import * as trade from '../dist/trade/index.js';
import { SqliteDriver } from '../dist/storage/index.js';
import { Decimal, SandboxExecutor, checkSameCoinExitAttribution, decideSameCoinSlot, deriveBaseCcy, deriveProduct, emptySameCoinSlotSnapshot, makeScope, readSameCoinOccupancy, readV01SetupState, readV02SetupState, replayStrategyAV01, replayStrategyAV02 } from '../dist/trade/index.js';
import { DEFAULT_REPLAY_INSTRUMENT, buildFixedSmokeCandles, cleanupReplayDatabases, withReplayDatabase } from './replay-helpers.mjs';
import { buildV02Candles, buildV02Fixture } from './trade-strategy-a-v02-fixtures.mjs';

const SCOPE = makeScope('sandbox', 'acct_issue_44');
const OTHER_ACCOUNT = makeScope('sandbox', 'acct_issue_44_b');
const OTHER_MODE = makeScope('demo', 'acct_issue_44');

const SPOT = 'BTC-USDT';
const PERP = 'BTC-USDT-SWAP';
const ETH_SPOT = 'ETH-USDT';

const DOMAIN_CODES = new Set(['duplicate_intent', 'product_unauthorized', 'short_not_supported']);
const strategyPosition = {
  attributePosition: () => ({ attribution: 'strategy_a', setup: 'v0.1' }),
  attributeIntent: () => 'unknown',
};

test.after(() => {
  cleanupReplayDatabases();
});

test('#44 生产入口不提供独立的自动下单或意图状态机', () => {
  assert.equal(Object.hasOwn(trade, 'executeSameCoinEntry'), false);
  assert.equal(Object.hasOwn(trade, 'executeSameCoinEntryForEvidence'), false);
});

function candidate(overrides = {}) {
  const product = overrides.product ?? 'spot';
  const instId = overrides.inst_id ?? (product === 'spot' ? SPOT : PERP);
  return {
    setup: 'v0.1',
    product,
    inst_id: instId,
    base_ccy: 'BTC',
    direction: 'long',
    setup_enabled: true,
    product_authorized: true,
    setup_id: 'v01-t0-1',
    state: 'triggered',
    ...overrides,
  };
}

function seedPosition(repository, scope, overrides = {}) {
  repository.upsertPosition(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    position_id: 'pos-btc-1',
    instId: SPOT,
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
    ...overrides,
  });
}

function seedIntent(repository, scope, clientIntentId, payload, now = '2026-01-10T08:35:00Z') {
  repository.ensureOrderIntent(scope, clientIntentId, JSON.stringify(payload), now);
}

function decide(overrides = {}) {
  const scope = overrides.scope ?? SCOPE;
  const baseCcy = overrides.base_ccy ?? 'BTC';
  const occupancy = overrides.occupancy ?? {
    scope,
    base_ccy: baseCcy,
    positions: [],
    intents: [],
    occupied: false,
    a_occupied: false,
    non_a_attributions: [],
  };
  return decideSameCoinSlot({
    scope,
    base_ccy: baseCcy,
    occupancy,
    candidates: overrides.candidates ?? [],
    snapshot: overrides.snapshot ?? emptySameCoinSlotSnapshot(scope, baseCcy),
    v02_had_confirmed_breakout: overrides.v02_had_confirmed_breakout ?? false,
  });
}

function outcomeFor(decision, instId) {
  const found = decision.outcomes.find(outcome => outcome.inst_id === instId);
  assert.ok(found !== undefined, `判定结果里缺少候选 ${instId}`);
  return found;
}

function v01Fixture(database, sampleId) {
  return {
    sample_id: sampleId,
    scope: SCOPE,
    instrument: DEFAULT_REPLAY_INSTRUMENT,
    candles: buildFixedSmokeCandles(),
    quotes: [
      {
        event_time: '2026-01-10T08:35:00Z',
        bid: '100.04',
        ask: '100.05',
        reference_price: '100.05',
        source: 'fixture',
      },
    ],
    direction: 'long',
    sizing: {
      product: 'spot',
      taker_fee_rate: '0.0005',
      equity: '1000',
      total_risk_remaining: '15',
      sub_budget_remaining: '15',
      available_balance: '1000',
      leverage: 1,
    },
    database,
  };
}

// ------------------------------------------------------------------ 基础币推导

test('#44 instId 推导基础币与产品：现货与永续同基础币共用一个占用键', () => {
  assert.equal(deriveBaseCcy('BTC-USDT'), 'BTC');
  assert.equal(deriveBaseCcy('BTC-USDT-SWAP'), 'BTC');
  assert.equal(deriveBaseCcy('BTC-USDT-250627'), 'BTC');
  assert.equal(deriveProduct('BTC-USDT'), 'spot');
  assert.equal(deriveProduct('BTC-USDT-SWAP'), 'perp');
  assert.throws(() => deriveProduct('BTC-USDT-250627'), /instId/);
  assert.throws(() => deriveBaseCcy(''), /instId/);
  assert.throws(() => deriveProduct('BTC'), /instId/);
});

// --------------------------------------- AC1 同账户同基础币最多一笔（跨现货 / 永续）

test('#44 AC1 永续策略持仓占用该基础币后，现货与永续的 A 入场都被拒绝', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver, repository }) => {
    seedPosition(repository, SCOPE, {
      position_id: 'pos-btc-perp',
      instId: PERP,
      base_ccy: 'BTC',
    });

    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC', strategyPosition);
    assert.equal(occupancy.occupied, true);
    assert.equal(occupancy.positions.length, 1);
    assert.equal(occupancy.positions[0].product, 'perp');
    assert.equal(occupancy.positions[0].inst_id, PERP);
    assert.equal(occupancy.intents.length, 0);

    const decision = decide({
      occupancy,
      candidates: [
        candidate({ product: 'spot', inst_id: SPOT }),
        candidate({ product: 'perp', inst_id: PERP }),
      ],
    });

    assert.equal(decision.entry_allowed, false);
    assert.equal(decision.reason, 'occupied_by_position');
    assert.equal(decision.occupant.kind, 'position');
    assert.equal(decision.occupant.product, 'perp');
    assert.equal(decision.slot_holder, null);
    for (const outcome of decision.outcomes) {
      assert.equal(outcome.may_open_entry, false);
      assert.equal(outcome.reason, 'occupied_by_position');
      assert.equal(outcome.domain_code, 'duplicate_intent');
      assert.equal(outcome.retry_other_product_allowed, false);
    }
  });
});

test('#44 AC1 已有 A 多头持仓时不接受同基础币的空头候选（不对冲）', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver, repository }) => {
    seedPosition(repository, SCOPE, {
      position_id: 'pos-btc-long',
      instId: SPOT,
      base_ccy: 'BTC',
      direction: 'long',
    });
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC', strategyPosition);
    const decision = decide({
      occupancy,
      candidates: [
        candidate({
          product: 'perp',
          inst_id: PERP,
          direction: 'short',
          state: 'triggered',
        }),
      ],
    });
    assert.equal(decision.entry_allowed, false);
    assert.equal(decision.reason, 'occupied_by_position');
    const short = outcomeFor(decision, PERP);
    assert.equal(short.may_open_entry, false);
    assert.equal(short.reason, 'occupied_by_position');
  });
});

test('#44 AC1 未对清入场意图占用该基础币时，另一产品与本产品都不能再开新仓', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver, repository }) => {
    seedIntent(repository, SCOPE, 'intent-btc-spot', {
      strategy_version: 'A-v0.1',
      client_order_id: 'order-btc-spot',
      instId: SPOT,
      side: 'buy',
      order_type: 'limit',
    });

    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    assert.equal(occupancy.occupied, true);
    assert.equal(occupancy.positions.length, 0);
    assert.equal(occupancy.intents.length, 1);
    assert.equal(occupancy.intents[0].client_intent_id, 'intent-btc-spot');
    assert.equal(occupancy.intents[0].inst_id, SPOT);
    assert.equal(occupancy.intents[0].product, 'spot');
    assert.equal(occupancy.intents[0].state, 'awaiting_submit');

    const decision = decide({
      occupancy,
      candidates: [
        candidate({ product: 'spot', inst_id: SPOT }),
        candidate({ product: 'perp', inst_id: PERP }),
      ],
    });

    assert.equal(decision.entry_allowed, false);
    assert.equal(decision.reason, 'occupied_by_intent');
    assert.equal(decision.occupant.kind, 'intent');
    for (const outcome of decision.outcomes) {
      assert.equal(outcome.may_open_entry, false);
      assert.equal(outcome.reason, 'occupied_by_intent');
      assert.equal(outcome.domain_code, 'duplicate_intent');
    }
  });
});

test('#44 AC1 不同基础币互不干扰', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver, repository }) => {
    seedPosition(repository, SCOPE, { position_id: 'pos-btc', instId: SPOT, base_ccy: 'BTC' });

    const btc = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    const eth = readSameCoinOccupancy(driver, SCOPE, 'ETH');
    assert.equal(btc.occupied, true);
    assert.equal(eth.occupied, false);
    assert.equal(eth.positions.length, 0);

    const decision = decide({
      base_ccy: 'ETH',
      occupancy: eth,
      candidates: [
        candidate({ base_ccy: 'ETH', inst_id: ETH_SPOT, product: 'spot' }),
      ],
    });
    assert.equal(decision.entry_allowed, true);
    assert.equal(decision.occupant, null);
  });
});

test('#44 AC1 数据库唯一键已禁止同基础币出现两条策略持仓（现货 / 永续）', () => {
  withReplayDatabase({ scope: SCOPE }, ({ repository }) => {
    seedPosition(repository, SCOPE, { position_id: 'pos-btc-spot', instId: SPOT, base_ccy: 'BTC' });
    assert.throws(
      () =>
        seedPosition(repository, SCOPE, {
          position_id: 'pos-btc-perp',
          instId: PERP,
          base_ccy: 'BTC',
        }),
      error => error.code === 'storage_sql_error',
    );
    const rows = repository.listPositions(SCOPE);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].instId, SPOT);
  });
});

test('#44 AC1 已确认成交的入场意图不再重复占用，减仓意图也不占入场位', () => {
  withReplayDatabase(
    { scope: SCOPE, tradingAccount: true, riskState: true },
    ({ driver, repository }) => {
      const output = replayStrategyAV01(v01Fixture(driver, '44-v01-entry'));
      assert.equal(output.entry.quantity !== null, true);

      const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
      assert.equal(occupancy.occupied, true);
      assert.equal(occupancy.positions.length, 1);
      assert.equal(occupancy.intents.length, 0, '已确认成交的入场意图不再单独占用');

      seedIntent(repository, SCOPE, 'intent-btc-reduce', {
        source: 'sandbox_sim',
        instId: SPOT,
        side: 'sell',
        reduce_only: true,
        order_type: 'market',
      });
      const afterReduce = readSameCoinOccupancy(driver, SCOPE, 'BTC');
      assert.equal(afterReduce.intents.length, 0, '减仓意图不是入场意图，不占入场位');
      assert.equal(afterReduce.positions.length, 1);

      const decision = decide({
        occupancy: afterReduce,
        candidates: [candidate({ product: 'spot', inst_id: SPOT })],
      });
      assert.equal(decision.entry_allowed, false);
      assert.equal(decision.reason, 'occupied_by_unknown_attribution');
      assert.equal(afterReduce.a_occupied, false);
    },
  );
});

// ------------------------------- AC2 已有优先 / v0.2 抢占 / v0.1 等新回撤

test('#44 AC2 已有 v0.1 持仓时保留管理，v0.2 只展示不进场', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver, repository }) => {
    seedPosition(repository, SCOPE, { position_id: 'pos-btc-spot', instId: SPOT, base_ccy: 'BTC' });
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC', strategyPosition);

    const decision = decide({
      occupancy,
      candidates: [
        candidate({ setup: 'v0.1', inst_id: SPOT, state: 'filled' }),
        candidate({ setup: 'v0.2', inst_id: SPOT, state: 'triggered', setup_id: 'v02-anchor-1' }),
      ],
      v02_had_confirmed_breakout: true,
    });

    assert.equal(decision.entry_allowed, false);
    assert.equal(decision.manage_setup, 'v0.1');
    assert.equal(decision.reason, 'v01_already_filled');
    assert.equal(decision.setup_priority.winner, 'v0.1');
    assert.equal(decision.setup_priority.v02_action, 'display_only');

    const v01 = outcomeFor(decision, SPOT);
    assert.equal(v01.setup, 'v0.1');
    assert.equal(v01.role, 'managing');
    assert.equal(v01.may_open_entry, false);

    const v02 = decision.outcomes.find(outcome => outcome.setup === 'v0.2');
    assert.ok(v02 !== undefined);
    assert.equal(v02.may_open_entry, false);
    assert.equal(v02.role, 'rejected');
    assert.equal(v02.reason, 'occupied_by_position');
  });
});

test('#44 AC2 无占用且 v0.2 已启用进入等待时，v0.1 待触发状态被作废', () => {
  const decision = decide({
    candidates: [
      candidate({ setup: 'v0.1', inst_id: SPOT, state: 'pending_trigger', setup_id: 'v01-t0-1' }),
      candidate({
        setup: 'v0.2',
        inst_id: SPOT,
        state: 'waiting_pullback',
        setup_id: 'v02-anchor-1',
      }),
    ],
    v02_had_confirmed_breakout: true,
  });

  assert.equal(decision.setup_priority.winner, 'v0.2');
  assert.equal(decision.setup_priority.v02_action, 'take_slot');
  assert.equal(decision.setup_priority.invalidate_v01_pending, true);
  assert.equal(decision.reason, 'v02_confirmed_breakout_priority');
  assert.equal(decision.v01_pending_invalidated, true);
  assert.equal(decision.v01_requires_new_1h_pullback, true);
  assert.equal(decision.snapshot.voided_v01_setup_id, 'v01-t0-1');
  assert.equal(decision.entry_allowed, false);

  const v01 = decision.outcomes.find(outcome => outcome.setup === 'v0.1');
  assert.ok(v01 !== undefined);
  assert.equal(v01.may_open_entry, false);
  assert.equal(v01.reason, 'v01_requires_new_1h_pullback');
  assert.ok(decision.rule_trace.includes('priority:v01_pending_invalidated:v01-t0-1'));
});

test('#44 AC2 v0.2 结束后 v0.1 旧 setup 必须等新的 1h 回撤，不补旧信号', () => {
  const waiting = decide({
    candidates: [
      candidate({ setup: 'v0.1', inst_id: SPOT, state: 'pending_trigger', setup_id: 'v01-t0-1' }),
      candidate({
        setup: 'v0.2',
        inst_id: SPOT,
        state: 'waiting_pullback',
        setup_id: 'v02-anchor-1',
      }),
    ],
    v02_had_confirmed_breakout: true,
  });
  assert.equal(waiting.snapshot.voided_v01_setup_id, 'v01-t0-1');

  const afterEnd = decide({
    snapshot: waiting.snapshot,
    candidates: [
      candidate({ setup: 'v0.1', inst_id: SPOT, state: 'triggered', setup_id: 'v01-t0-1' }),
      candidate({ setup: 'v0.2', inst_id: SPOT, state: 'ended', setup_id: 'v02-anchor-1' }),
    ],
    v02_had_confirmed_breakout: true,
  });
  assert.equal(afterEnd.v01_requires_new_1h_pullback, true);
  assert.equal(afterEnd.entry_allowed, false);
  const stale = afterEnd.outcomes.find(outcome => outcome.setup === 'v0.1');
  assert.ok(stale !== undefined);
  assert.equal(stale.may_open_entry, false);
  assert.equal(stale.reason, 'v01_requires_new_1h_pullback');

  const afterNewPullback = decide({
    snapshot: waiting.snapshot,
    candidates: [
      candidate({ setup: 'v0.1', inst_id: SPOT, state: 'triggered', setup_id: 'v01-t0-2' }),
      candidate({ setup: 'v0.2', inst_id: SPOT, state: 'ended', setup_id: 'v02-anchor-1' }),
    ],
    v02_had_confirmed_breakout: true,
  });
  assert.equal(afterNewPullback.v01_requires_new_1h_pullback, false);
  assert.equal(afterNewPullback.v01_pending_invalidated, true, '作废记录作为历史保留');
  assert.equal(afterNewPullback.entry_allowed, true);
  const fresh = afterNewPullback.outcomes.find(outcome => outcome.setup === 'v0.1');
  assert.ok(fresh !== undefined);
  assert.equal(fresh.may_open_entry, true);
  assert.equal(fresh.role, 'entry_allowed');
});

test('#44 AC2 v0.2 未启用时不抢占 v0.1 的自动位', () => {
  const decision = decide({
    candidates: [
      candidate({ setup: 'v0.1', inst_id: SPOT, state: 'pending_trigger', setup_id: 'v01-t0-1' }),
      candidate({
        setup: 'v0.2',
        inst_id: SPOT,
        state: 'waiting_pullback',
        setup_id: 'v02-anchor-1',
        setup_enabled: false,
      }),
    ],
    v02_had_confirmed_breakout: true,
  });

  assert.equal(decision.setup_priority.winner, 'v0.1');
  assert.equal(decision.snapshot.voided_v01_setup_id, null);
  assert.equal(decision.v01_requires_new_1h_pullback, false);
  const v01 = decision.outcomes.find(outcome => outcome.setup === 'v0.1');
  assert.ok(v01 !== undefined);
  assert.equal(v01.role, 'slot_holder');
  const v02 = decision.outcomes.find(outcome => outcome.setup === 'v0.2');
  assert.ok(v02 !== undefined);
  assert.equal(v02.reason, 'setup_disabled');
});

// ------------------------------- AC3 同刻同级产品竞争 / 败选不换产品重试

test('#44 AC3 同刻同级做多：已授权现货胜出，败选的永续只展示且不换产品重试', () => {
  const decision = decide({
    candidates: [
      candidate({ product: 'spot', inst_id: SPOT, state: 'triggered' }),
      candidate({ product: 'perp', inst_id: PERP, state: 'triggered' }),
    ],
  });

  assert.equal(decision.entry_allowed, true);
  assert.equal(decision.slot_holder.inst_id, SPOT);
  const spot = outcomeFor(decision, SPOT);
  const perp = outcomeFor(decision, PERP);
  assert.equal(spot.may_open_entry, true);
  assert.equal(spot.role, 'entry_allowed');
  assert.equal(perp.may_open_entry, false);
  assert.equal(perp.role, 'rejected');
  assert.equal(perp.reason, 'spot_preferred_same_tier');
  assert.equal(perp.retry_other_product_allowed, false);
  assert.ok(perp.detail.includes('不换产品重试'));
});

test('#44 AC3 现货未授权时永续胜出，未授权产品按契约领域码拒绝', () => {
  const decision = decide({
    candidates: [
      candidate({ product: 'spot', inst_id: SPOT, state: 'triggered', product_authorized: false }),
      candidate({ product: 'perp', inst_id: PERP, state: 'triggered' }),
    ],
  });

  assert.equal(decision.entry_allowed, true);
  assert.equal(decision.slot_holder.inst_id, PERP);
  const spot = outcomeFor(decision, SPOT);
  assert.equal(spot.reason, 'product_not_authorized');
  assert.equal(spot.domain_code, 'product_unauthorized');
  assert.equal(spot.may_open_entry, false);
});

test('#44 AC3 做空只用永续，现货候选按 short_not_supported 拒绝', () => {
  const decision = decide({
    candidates: [
      candidate({ product: 'spot', inst_id: SPOT, state: 'triggered', direction: 'short' }),
      candidate({
        product: 'perp',
        inst_id: PERP,
        state: 'triggered',
        direction: 'short',
        setup_id: 'v01-short-1',
      }),
    ],
  });

  assert.equal(decision.entry_allowed, true);
  assert.equal(decision.slot_holder.inst_id, PERP);
  const spot = outcomeFor(decision, SPOT);
  assert.equal(spot.reason, 'short_not_supported');
  assert.equal(spot.domain_code, 'short_not_supported');
  assert.equal(spot.may_open_entry, false);
});

test('#44 AC3 v0.2 等待期间 v0.1 触发也不放行：v0.2 持有自动位', () => {
  const decision = decide({
    candidates: [
      candidate({ setup: 'v0.1', inst_id: SPOT, state: 'triggered', setup_id: 'v01-t0-1' }),
      candidate({
        setup: 'v0.2',
        inst_id: SPOT,
        state: 'waiting_pullback',
        setup_id: 'v02-anchor-1',
      }),
    ],
    v02_had_confirmed_breakout: true,
  });

  assert.equal(decision.entry_allowed, false);
  assert.equal(decision.slot_holder.setup, 'v0.2');
  assert.equal(decision.slot_holder.state, 'waiting_pullback');
  const v01 = decision.outcomes.find(outcome => outcome.setup === 'v0.1');
  assert.ok(v01 !== undefined);
  assert.equal(v01.may_open_entry, false);
});

// ------------------------------------------------------------------ AC4 隔离与可解释

test('#44 AC4 占用与判断按模式 / 账户隔离', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver, repository }) => {
    seedPosition(repository, SCOPE, { position_id: 'pos-btc', instId: SPOT, base_ccy: 'BTC' });

    const own = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    const otherAccount = readSameCoinOccupancy(driver, OTHER_ACCOUNT, 'BTC');
    const otherMode = readSameCoinOccupancy(driver, OTHER_MODE, 'BTC');
    assert.equal(own.occupied, true);
    assert.equal(otherAccount.occupied, false);
    assert.equal(otherMode.occupied, false);

    const decision = decide({ occupancy: own });
    assert.equal(decision.scope.mode, SCOPE.mode);
    assert.equal(decision.scope.account_id, SCOPE.account_id);
    const traceText = decision.rule_trace.join('|');
    assert.ok(traceText.includes('沙盘/acct#'));
    assert.equal(traceText.includes(SCOPE.account_id), false, '过程留痕不回显账户号');
  });
});

test('#44 AC4 每个候选都有可解释依据，领域码只取契约 §9.2 既有码', () => {
  const decision = decide({
    candidates: [
      candidate({ product: 'spot', inst_id: SPOT, state: 'triggered' }),
      candidate({ product: 'perp', inst_id: PERP, state: 'triggered' }),
    ],
  });

  assert.ok(decision.outcomes.length >= 2);
  for (const outcome of decision.outcomes) {
    assert.ok(outcome.reason.length > 0);
    assert.ok(outcome.detail.length > 0);
    if (outcome.domain_code !== null) {
      assert.ok(DOMAIN_CODES.has(outcome.domain_code), `未知领域码 ${outcome.domain_code}`);
    }
    assert.equal(outcome.retry_other_product_allowed, false);
  }
});

test('#44 AC4 候选基础币与判定基础币不一致时直接拒绝（不跨币混判）', () => {
  assert.throws(
    () =>
      decide({
        candidates: [
          candidate({ product: 'perp', inst_id: 'ETH-USDT-SWAP', base_ccy: 'ETH' }),
        ],
      }),
    error => error.code === 'trade_invalid_argument',
  );
});

// ------------------------------------------------------------------ 确定性与只读

test('#44 判定是纯读：同一输入两次结果逐字节一致，且不写库', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver, repository }) => {
    seedPosition(repository, SCOPE, { position_id: 'pos-btc', instId: SPOT, base_ccy: 'BTC' });
    const before = driver.all('SELECT * FROM positions');
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    const candidates = [
      candidate({ product: 'spot', inst_id: SPOT, state: 'triggered' }),
      candidate({ product: 'perp', inst_id: PERP, state: 'triggered' }),
    ];
    const first = decide({ occupancy, candidates });
    const second = decide({ occupancy, candidates });
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    assert.deepEqual(driver.all('SELECT * FROM positions'), before);
    assert.equal(driver.all('SELECT * FROM order_intents').length, 0);
  });
});

function execution(instId = SPOT, id = 'spot', overrides = {}) {
  const clientOrderId = `44-order-${id}`;
  return {
    scope: SCOPE,
    intent_id: `44-intent-${id}`,
    client_order_id: clientOrderId,
    instrument: { ...DEFAULT_REPLAY_INSTRUMENT, instId, base_ccy: deriveBaseCcy(instId) },
    request: {
      client_order_id: clientOrderId,
      instId,
      side: 'buy',
      order_type: 'limit',
      limit_price: '101',
      quantity: '0.010',
      reference_price: '100',
      matched_at: '2026-01-10T08:35:00Z',
      ...overrides,
    },
  };
}

function accountDecisionForEvidence(driver, repository) {
  const decided = new Set();
  const scope = repository.scope;
  return (baseCcy, candidates, reserve) => {
    const decisionKey = candidate => JSON.stringify([baseCcy, candidate.setup, candidate.setup_id]);
    const result = driver.writeTransaction(() => {
      const fresh = candidates.filter(candidate => !decided.has(decisionKey(candidate)));
      if (fresh.length === 0) return { kind: 'already_decided' };
      const decision = decide({
        scope,
        base_ccy: baseCcy,
        candidates: fresh,
        occupancy: readSameCoinOccupancy(driver, scope, baseCcy),
      });
      const winner = decision.slot_holder;
      if (!decision.entry_allowed || winner === null) return { kind: 'blocked', decision };
      return { kind: reserve(repository, winner) ? 'reserved' : 'budget_rejected', decision };
    });
    if (result.kind !== 'already_decided') {
      for (const candidate of candidates.filter(item => item.state === 'triggered')) {
        decided.add(decisionKey(candidate));
      }
    }
    return result;
  };
}

function seedStrategyFillForEvidence(driver, repository, order, { reconciledPartial = false } = {}) {
  seedIntent(repository, repository.scope, order.intent_id, {
    source: 'strategy', strategy_version: 'A-v0.1', instId: order.instrument.instId, side: order.request.side,
  });
  const result = new SandboxExecutor(repository).execute(order);
  if (reconciledPartial) {
    repository.updateOrder(repository.scope, { ...result.order, state: 'canceled' });
    driver.run("UPDATE order_intents SET state = 'reconciled_partial' WHERE mode = ? AND account_id = ? AND client_intent_id = ?",
      [repository.scope.mode, repository.scope.account_id, order.intent_id]);
  }
  return result;
}

test('#44 AC1/AC2 已成交策略版本占用同币，另一个产品与 setup 不得开仓或接管', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    const entered = seedStrategyFillForEvidence(driver, repository, execution());
    assert.equal(entered.order.state, 'filled');
    const before = driver.all('SELECT * FROM order_intents');
    const decideUnderLock = accountDecisionForEvidence(driver, repository);
    const attempt = decideUnderLock('BTC', [candidate({ setup: 'v0.2', product: 'perp', setup_id: 'new-v02' })],
      () => assert.fail('被占用时不得预留'));
    assert.equal(attempt.kind, 'blocked');
    assert.equal(attempt.decision.manage_setup, 'v0.1');
    assert.equal(attempt.decision.occupant.attribution, 'strategy_a');
    assert.equal(repository.listPositions(SCOPE).length, 1);
    assert.equal(repository.listOrders(SCOPE).length, 1);
    assert.equal(readSameCoinOccupancy(driver, SCOPE, 'BTC').intents.length, 0);
    assert.deepEqual(driver.all('SELECT * FROM order_intents'), before);
  });
});

test('#44 AC1 部分成交且余量已对清的夹具中，仅成交仓位继续占用', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    const entered = seedStrategyFillForEvidence(driver, repository, execution(SPOT, 'partial', {
      fill_plan: [{ quantity: '0.004' }],
    }), { reconciledPartial: true });
    assert.equal(entered.order.filled_quantity, '0.00400000');
    assert.equal(repository.listOrders(SCOPE)[0].state, 'canceled');
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    assert.equal(occupancy.positions[0].quantity, '0.00400000');
    assert.equal(occupancy.intents.length, 0);
    assert.equal(occupancy.a_occupied, true);
  });
});

test('#44 AC3 同一触发只决定一次，胜出方预算拒绝也不回退败选产品', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    const spot = candidate({ setup_id: 'spot-pullback' });
    const perp = candidate({ product: 'perp', setup_id: 'perp-pullback' });
    const decideUnderLock = accountDecisionForEvidence(driver, repository);
    const requestedProducts = [];
    const result = decideUnderLock('BTC', [perp, spot], (_ledger, winner) => {
      requestedProducts.push(winner.inst_id);
      return false;
    });
    assert.equal(result.kind, 'budget_rejected');
    assert.deepEqual(requestedProducts, [SPOT]);
    assert.equal(result.decision.outcomes.filter(item => item.may_open_entry).length, 1);
    assert.equal(outcomeFor(result.decision, PERP).retry_other_product_allowed, false);
    assert.equal(decideUnderLock('BTC', [spot], () => assert.fail('同一触发不得再次预留')).kind, 'already_decided');
    assert.equal(decideUnderLock('BTC', [perp], () => assert.fail('败选重试不得预留')).kind, 'already_decided');
    assert.equal(repository.listOrders(SCOPE).length, 0);
    assert.equal(driver.all('SELECT * FROM order_intents').length, 0);
    assert.equal(readSameCoinOccupancy(driver, SCOPE, 'BTC').occupied, false);
  });
});

test('#44 AC1 同币判定与跨币账户预留共用写锁，异常回滚且不写意图', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true, riskState: true }, ({ driver, repository, filePath }) => {
    seedIntent(repository, SCOPE, 'existing-sol', { instId: 'SOL-USDT', strategy_version: 'A-v0.1' });
    const before = driver.all('SELECT * FROM order_intents');
    const decideUnderLock = accountDecisionForEvidence(driver, repository);
    const otherConnection = new SqliteDriver({ filePath, busyTimeoutMs: 0 });
    const assertWriteLocked = () => {
      assert.throws(() => otherConnection.writeTransaction(() => assert.fail('另一个连接不得拿到写锁')),
        error => error.code === 'storage_sql_error' && /locked/.test(error.detail.reason));
    };
    const reserve = (ledger) => {
      assertWriteLocked();
      const risk = ledger.getRiskState(SCOPE);
      const next = Decimal.parse(risk.day_reserved).add(Decimal.parse('6'));
      if (next.compare(Decimal.parse('10')) > 0) return false;
      ledger.upsertRiskState(SCOPE, { ...risk, day_reserved: next.toString() });
      return true;
    };
    try {
      otherConnection.open();
      const failure = new Error('测试预留异常');
      assert.throws(() => decideUnderLock('BTC', [candidate()], ledger => {
        assert.equal(reserve(ledger), true);
        throw failure;
      }), error => error === failure);
      assert.equal(Decimal.parse(repository.getRiskState(SCOPE).day_reserved).isZero(), true);
      assert.deepEqual(driver.all('SELECT * FROM order_intents'), before);
      const driverWithLockProbe = {
        writeTransaction: body => driver.writeTransaction(body),
        all: (...args) => {
          assertWriteLocked();
          return driver.all(...args);
        },
      };
      assert.equal(accountDecisionForEvidence(driverWithLockProbe, repository)('BTC', [candidate()], reserve).kind, 'reserved');
      assert.deepEqual(driver.all('SELECT * FROM order_intents'), before);
      const eth = candidate({ inst_id: ETH_SPOT, base_ccy: 'ETH' });
      assert.equal(decideUnderLock('ETH', [eth], reserve).kind, 'budget_rejected');
      assert.equal(repository.getRiskState(SCOPE).day_reserved, '6.00000000');
      assert.deepEqual(driver.all('SELECT * FROM order_intents'), before);
      assert.equal(repository.listOrders(SCOPE).length, 0);
    } finally {
      otherConnection.close();
    }
  });
});

test('#44 AC1 沙盘手动仓从成交意图归属识别，库内 ownership=strategy 不等于 A', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    const order = execution(SPOT, 'manual');
    seedIntent(repository, SCOPE, order.intent_id, { source: 'manual_sandbox', instId: SPOT, side: 'buy' });
    const result = new SandboxExecutor(repository).execute(order);
    assert.equal(result.position.ownership, 'strategy');
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    assert.equal(occupancy.a_occupied, false);
    assert.deepEqual(occupancy.non_a_attributions, ['manual']);
    const decision = decide({ occupancy, candidates: [candidate(), candidate({ setup: 'v0.2', state: 'filled' })] });
    assert.equal(decision.entry_allowed, false);
    assert.equal(decision.manage_setup, null);
    assert.equal(decision.reason, 'occupied_by_manual_position');
    assert.match(decision.outcomes[0].detail, /手动模拟持仓/);
  });
});

test('#44 AC1 外部仓与未决增加风险订单各有归属理由，部分成交不掩盖剩余风险', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    seedPosition(repository, SCOPE, { ownership: 'external', state: 'external' });
    const external = decide({ occupancy: readSameCoinOccupancy(driver, SCOPE, 'BTC'), candidates: [candidate()] });
    assert.equal(external.reason, 'occupied_by_external_position');
    assert.match(external.outcomes[0].detail, /外部持仓/);
    assert.equal(external.entry_allowed, false);
    const order = execution(ETH_SPOT, 'manual-partial', { fill_plan: [{ quantity: '0.004' }] });
    seedIntent(repository, SCOPE, order.intent_id, { source: 'external', instId: ETH_SPOT, side: 'buy' });
    new SandboxExecutor(repository).execute(order);
    driver.run("UPDATE positions SET state = 'closed' WHERE instId = ?", [ETH_SPOT]);
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'ETH');
    assert.equal(occupancy.positions.length, 0);
    assert.equal(occupancy.intents[0].has_confirmed_fill, true);
    const blocked = decide({ base_ccy: 'ETH', occupancy, candidates: [candidate({ base_ccy: 'ETH', inst_id: ETH_SPOT })] });
    assert.equal(blocked.reason, 'occupied_by_external_order');
    assert.equal(blocked.entry_allowed, false);
  });
});

test('#44 AC4 交叉传入账户快照或模式占用一律拒绝', () => {
  withReplayDatabase({ scope: SCOPE }, ({ driver }) => {
    assert.throws(() => decide({ snapshot: emptySameCoinSlotSnapshot(OTHER_ACCOUNT, 'BTC') }),
      error => error.code === 'trade_scope_violation');
    assert.throws(() => decide({ occupancy: readSameCoinOccupancy(driver, OTHER_MODE, 'BTC') }),
      error => error.code === 'trade_scope_violation');
    assert.equal(driver.all('SELECT * FROM order_intents').length, 0);
  });
});

test('#44 同标的归属冲突时保留保护与仓位，不能继续自动管理', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    const entered = seedStrategyFillForEvidence(driver, repository, execution());
    const positionId = entered.position.position_id;
    const before = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    assert.equal(checkSameCoinExitAttribution(before, positionId, 'v0.1').allowed, true);
    assert.equal(checkSameCoinExitAttribution(before, positionId, 'v0.2').allowed, false);
    seedPosition(repository, SCOPE, { ownership: 'external', state: 'external' });
    const after = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    const exit = checkSameCoinExitAttribution(after, positionId, 'v0.1');
    assert.equal(exit.allowed, false);
    assert.match(exit.detail, /保留保护.*人工/);
    assert.equal(decide({ occupancy: after, candidates: [candidate({ state: 'filled' })] }).manage_setup, null);
    assert.equal(repository.listOrders(SCOPE).length, 1);
    assert.equal(repository.listPositions(SCOPE).length, 2);
  });
});

// ------------------------------------- 与 #42 / #43 回放输出对接（真实样本）

test('#44 v0.1 回放输出的 setup 状态可直接喂给同币判定', () => {
  withReplayDatabase(
    { scope: SCOPE, tradingAccount: true, riskState: true },
    ({ driver }) => {
      const output = replayStrategyAV01(v01Fixture(driver, '44-v01-reading'));
      const reading = readV01SetupState(output);
      assert.equal(reading.state, 'filled');
      assert.ok(reading.setup_id !== null);
      assert.equal(reading.had_confirmed_breakout, false);
    },
  );
});

test('#44 v0.2 回放输出（等待回踩）接入后抢占 v0.1 待触发状态', () => {
  withReplayDatabase(
    { scope: SCOPE, tradingAccount: true, riskState: true },
    ({ driver }) => {
      const waitingBars = Array.from({ length: 8 }, () => ({
        open: '105.50',
        high: '105.75',
        low: '105.25',
        close: '105.50',
      }));
      const output = replayStrategyAV02(
        buildV02Fixture(driver, {
          sample_id: '44-v02-waiting',
          scope: SCOPE,
          v01_state: 'pending_trigger',
          candles: buildV02Candles({ hourly: { postBreakoutBars: waitingBars } }),
        }),
      );
      assert.equal(output.state, 'waiting_pullback');
      assert.equal(output.signal, null);
      assert.equal(output.priority.winner, 'v0.2');
      assert.equal(output.priority.v02_action, 'take_slot');
      assert.equal(output.priority.invalidate_v01_pending, true);

      const reading = readV02SetupState(output);
      assert.equal(reading.state, 'waiting_pullback');
      assert.equal(reading.had_confirmed_breakout, true);
      assert.ok(reading.setup_id !== null);

      const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
      const decision = decide({
        occupancy,
        candidates: [
          candidate({ setup: 'v0.1', inst_id: SPOT, state: 'pending_trigger', setup_id: 'v01-t0-1' }),
          candidate({
            setup: 'v0.2',
            inst_id: SPOT,
            state: reading.state,
            setup_id: reading.setup_id,
          }),
        ],
        v02_had_confirmed_breakout: reading.had_confirmed_breakout,
      });
      assert.equal(decision.entry_allowed, false);
      assert.equal(decision.setup_priority.winner, 'v0.2');
      assert.equal(decision.setup_priority.v02_action, 'take_slot');
      assert.equal(decision.v01_pending_invalidated, true);
      assert.equal(decision.snapshot.voided_v01_setup_id, 'v01-t0-1');
      const v01 = decision.outcomes.find(outcome => outcome.setup === 'v0.1');
      assert.equal(v01.may_open_entry, false);
    },
  );
});

// ================================================== #58 策略 B 归属

test('#58 策略 B 未对清意图占用同币，归属识别且 detail 写明策略 B', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    seedIntent(repository, SCOPE, '44-intent-b-pending', {
      source: 'strategy_b', strategy_version: 'B-v0.1', instId: SPOT, side: 'buy',
    });
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    assert.equal(occupancy.a_occupied, false);
    assert.equal(occupancy.intents[0].attribution, 'strategy_b');
    const decision = decide({ occupancy, candidates: [candidate()] });
    assert.equal(decision.entry_allowed, false);
    assert.equal(decision.reason, 'occupied_by_intent');
    assert.match(decision.outcomes[0].detail, /策略 B/);
  });
});

test('#58 策略 B 持仓从成交意图归属识别，占用理由为 occupied_by_position', () => {
  withReplayDatabase({ scope: SCOPE, tradingAccount: true }, ({ driver, repository }) => {
    const order = execution(SPOT, 'strategy-b');
    seedIntent(repository, SCOPE, order.intent_id, {
      source: 'strategy_b', strategy_version: 'B-v0.1', instId: SPOT, side: 'buy',
    });
    new SandboxExecutor(repository).execute(order);
    const occupancy = readSameCoinOccupancy(driver, SCOPE, 'BTC');
    assert.equal(occupancy.non_a_attributions.includes('strategy_b'), true);
    assert.equal(occupancy.positions[0].attribution, 'strategy_b');
    assert.equal(occupancy.positions[0].setup, null);
    const decision = decide({ occupancy, candidates: [candidate()] });
    assert.equal(decision.entry_allowed, false);
    assert.equal(decision.reason, 'occupied_by_position');
    assert.match(decision.outcomes[0].detail, /策略 B/);
  });
});
