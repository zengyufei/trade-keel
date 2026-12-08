import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Decimal,
  ExitPlanBook,
  SandboxExecutor,
  planFirstTargetQuantity,
  planFullExitQuantity,
  reconcilePlanFills,
  splitLotDust,
  trimFillPlanToQuantity,
} from '../dist/trade/index.js';
import {
  DEFAULT_REPLAY_INSTRUMENT,
  DEFAULT_REPLAY_SCOPE,
  withReplayDatabase,
} from './replay-helpers.mjs';

const instrument = DEFAULT_REPLAY_INSTRUMENT;
const LOT_SPEC = { lot_size: '0.001', min_qty: '0.001' };
const FIVE_MIN_LOT_SPEC = { lot_size: '0.001', min_qty: '0.005' };

test('first target is 50% of original Q0, floored to lot, and never re-halved', () => {
  const planned = planFirstTargetQuantity(Decimal.parse('0.149'), LOT_SPEC);
  assert.equal(planned.mode, 'partial');
  assert.equal(planned.quantity, '0.07400000');
  assert.equal(planned.dust_quantity, '0.00000000');

  const book = new ExitPlanBook({
    q0: Decimal.parse('0.149'),
    lot_size: LOT_SPEC.lot_size,
    min_qty: LOT_SPEC.min_qty,
    sample_id: 'exit-plan-unit',
  });
  const first = book.beginFirstTarget();
  assert.equal(first.target_quantity, '0.07400000');
  book.recordOrderAttempt(first.plan_id, 'exit-order-1');
  const reconciled = book.reconcile(
    [
      {
        fill_id: 'fill-1',
        client_order_id: 'exit-order-1',
        instId: instrument.instId,
        side: 'sell',
        quantity: '0.074',
        price: '100.70',
        filled_at: '2026-01-10T08:40:00Z',
      },
    ],
    [
      {
        client_order_id: 'exit-order-1',
        state: 'filled',
        quantity: '0.074',
        filled_quantity: '0.074',
      },
    ],
  );
  assert.equal(reconciled.half?.state, 'completed');
  assert.equal(reconciled.half?.confirmed_filled_quantity, '0.07400000');

  // 余仓 0.075 不得再次减半；已完成的分批计划原样返回。
  const again = book.beginFirstTarget();
  assert.equal(again.plan_id, first.plan_id);
  assert.equal(again.target_quantity, '0.07400000');
  assert.equal(again.state, 'completed');
  assert.equal(
    book.missingQuantity(first.plan_id, Decimal.parse('0.075')).missing.toString(),
    '0.00000000',
  );
});

test('first target below minimum closes the whole tradable position instead of splitting dust', () => {
  const planned = planFirstTargetQuantity(Decimal.parse('0.006'), FIVE_MIN_LOT_SPEC);
  assert.equal(planned.mode, 'full_close');
  assert.equal(planned.quantity, '0.00600000');
  assert.equal(planned.below_min_qty, false);
  assert.equal(planned.dust_quantity, '0.00000000');

  const wholePositionBelowMin = planFirstTargetQuantity(
    Decimal.parse('0.003'),
    FIVE_MIN_LOT_SPEC,
  );
  assert.equal(wholePositionBelowMin.mode, 'none');
  assert.equal(wholePositionBelowMin.quantity, '0.00000000');
  assert.equal(wholePositionBelowMin.dust_quantity, '0.00300000');
});

test('full exit floors to lot; sub-lot dust is separated and reduce-only close may go below min', () => {
  const belowMin = planFullExitQuantity(Decimal.parse('0.004'), FIVE_MIN_LOT_SPEC);
  assert.equal(belowMin.mode, 'full_close');
  assert.equal(belowMin.quantity, '0.00400000');
  assert.equal(belowMin.below_min_qty, true);
  assert.equal(belowMin.dust_quantity, '0.00000000');

  const withDust = planFullExitQuantity(Decimal.parse('0.1005'), LOT_SPEC);
  assert.equal(withDust.mode, 'full_close');
  assert.equal(withDust.quantity, '0.10000000');
  assert.equal(withDust.dust_quantity, '0.00050000');

  const onlyDust = planFullExitQuantity(Decimal.parse('0.0005'), LOT_SPEC);
  assert.equal(onlyDust.mode, 'none');
  assert.equal(onlyDust.quantity, '0.00000000');
  assert.equal(onlyDust.dust_quantity, '0.00050000');

  const split = splitLotDust(Decimal.parse('0.1005'), Decimal.parse('0.001'));
  assert.equal(split.tradable.toString(), '0.10000000');
  assert.equal(split.dust.toString(), '0.00050000');
});

test('fill plan is trimmed to the confirmed missing quantity of the same exit plan', () => {
  const trimmed = trimFillPlanToQuantity(
    [{ quantity: '0.030' }, { quantity: '0.050' }],
    Decimal.parse('0.044'),
    Decimal.parse('0.001'),
  );
  assert.deepEqual(
    trimmed?.map(slice => slice.quantity),
    ['0.03000000', '0.01400000'],
  );

  // 所有分片都低于一个交易单位时，不能退回「整单量」默认撮合。
  const fallback = trimFillPlanToQuantity(
    [{ quantity: '0.0004', fee_rate: '0.0005' }],
    Decimal.parse('0.030'),
    Decimal.parse('0.001'),
  );
  assert.deepEqual(
    fallback?.map(slice => slice.quantity),
    ['0.03000000'],
  );
  assert.equal(fallback?.[0]?.fee_rate, '0.0005');
});

test('exit plan reconciliation only counts fills whose order report is reconciled', () => {
  const fills = [
    {
      fill_id: 'fill-1',
      client_order_id: 'exit-order-1',
      instId: instrument.instId,
      side: 'sell',
      quantity: '0.030',
      price: '100.70',
      filled_at: '2026-01-10T08:40:00Z',
    },
  ];
  const pending = reconcilePlanFills(
    ['exit-order-1'],
    fills,
    [
      {
        client_order_id: 'exit-order-1',
        state: 'new',
        quantity: '0.074',
        filled_quantity: '0.00000000',
      },
    ],
  );
  assert.equal(pending.confirmed_quantity, '0.00000000');
  assert.equal(pending.unreconciled_quantity, '0.03000000');

  const reconciled = reconcilePlanFills(
    ['exit-order-1'],
    fills,
    [
      {
        client_order_id: 'exit-order-1',
        state: 'partially_filled',
        quantity: '0.074',
        filled_quantity: '0.030',
      },
    ],
  );
  assert.equal(reconciled.confirmed_quantity, '0.03000000');
  assert.equal(reconciled.unreconciled_quantity, '0.00000000');

  const book = new ExitPlanBook({
    q0: Decimal.parse('0.149'),
    lot_size: LOT_SPEC.lot_size,
    min_qty: LOT_SPEC.min_qty,
    sample_id: 'exit-plan-reconcile',
  });
  const plan = book.beginFirstTarget();
  book.recordOrderAttempt(plan.plan_id, 'exit-order-1');
  book.reconcile(fills, [
    {
      client_order_id: 'exit-order-1',
      state: 'partially_filled',
      quantity: '0.074',
      filled_quantity: '0.030',
    },
  ]);
  assert.equal(book.half?.unreconciled_quantity, '0.00000000');
  const missing = book.missingQuantity(plan.plan_id, Decimal.parse('0.119'));
  assert.equal(missing.missing.toString(), '0.04400000');
  assert.equal(missing.blocked, false);
  assert.equal(missing.close_position, false);

  const pendingBook = new ExitPlanBook({
    q0: Decimal.parse('0.149'),
    lot_size: LOT_SPEC.lot_size,
    min_qty: LOT_SPEC.min_qty,
    sample_id: 'exit-plan-unreconciled',
  });
  const pendingPlan = pendingBook.beginFirstTarget();
  pendingBook.recordOrderAttempt(pendingPlan.plan_id, 'exit-order-1');
  const pendingReconcile = pendingBook.reconcile(fills, [
    {
      client_order_id: 'exit-order-1',
      state: 'new',
      quantity: '0.074',
      filled_quantity: '0.00000000',
    },
  ]);
  assert.equal(pendingReconcile.half?.confirmed_filled_quantity, '0.00000000');
  assert.equal(pendingReconcile.half?.unreconciled_quantity, '0.03000000');
});

test('missing half-exit quantity below minimum is recorded as dust, not sold', () => {
  const book = new ExitPlanBook({
    q0: Decimal.parse('0.012'),
    lot_size: FIVE_MIN_LOT_SPEC.lot_size,
    min_qty: FIVE_MIN_LOT_SPEC.min_qty,
    sample_id: 'exit-plan-dust',
  });
  const plan = book.beginFirstTarget();
  // half = 0.006 >= 0.005，先正常计划分批。
  assert.equal(plan.target_quantity, '0.00600000');
  book.recordOrderAttempt(plan.plan_id, 'exit-order-dust');
  book.reconcile(
    [
      {
        fill_id: 'fill-dust',
        client_order_id: 'exit-order-dust',
        instId: instrument.instId,
        side: 'sell',
        quantity: '0.005',
        price: '100.70',
        filled_at: '2026-01-10T08:40:00Z',
      },
    ],
    [
      {
        client_order_id: 'exit-order-dust',
        state: 'partially_filled',
        quantity: '0.006',
        filled_quantity: '0.005',
      },
    ],
  );
  // 余量 0.007 > 缺量 0.001：0.001 低于最小量，不能再补，也不能记为已卖。
  const missing = book.missingQuantity(plan.plan_id, Decimal.parse('0.007'));
  assert.equal(missing.missing.toString(), '0.00000000');
  assert.equal(missing.blocked, true);
  assert.deepEqual(book.dustEntryList, [
    {
      reason: 'exit_below_min_qty',
      quantity: '0.00100000',
      plan_id: plan.plan_id,
    },
  ]);
});

test('reduce-only executor rejects increasing or reversing exposure', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ repository, scope }) => {
    new SandboxExecutor(repository).execute({
      scope,
      intent_id: 'intent_sandbox_acct_issue_42_exit_guard_entry',
      client_order_id: 'exit-guard-entry',
      instrument,
      request: {
        client_order_id: 'exit-guard-entry',
        instId: instrument.instId,
        side: 'buy',
        order_type: 'limit',
        limit_price: '100.05000000',
        quantity: '0.10000000',
        reference_price: '100.05000000',
        matched_at: '2026-01-10T08:35:00Z',
      },
    });

    const oversell = {
      scope,
      intent_id: 'intent_sandbox_acct_issue_42_exit_guard_oversell',
      client_order_id: 'exit-guard-oversell',
      instrument,
      request: {
        client_order_id: 'exit-guard-oversell',
        instId: instrument.instId,
        side: 'sell',
        order_type: 'market',
        quantity: '0.10100000',
        reference_price: '100.70000000',
        matched_at: '2026-01-10T08:40:00Z',
        reduce_only: true,
      },
    };
    assert.throws(
      () => new SandboxExecutor(repository).execute(oversell),
      error => error.code === 'trade_reduce_only_violation',
    );

    const reverse = {
      ...oversell,
      intent_id: 'intent_sandbox_acct_issue_42_exit_guard_reverse',
      client_order_id: 'exit-guard-reverse',
      request: {
        ...oversell.request,
        client_order_id: 'exit-guard-reverse',
        side: 'buy',
      },
    };
    assert.throws(
      () => new SandboxExecutor(repository).execute(reverse),
      error => error.code === 'trade_reduce_only_violation',
    );

    const validClose = {
      ...oversell,
      intent_id: 'intent_sandbox_acct_issue_42_exit_guard_close',
      client_order_id: 'exit-guard-close',
      request: {
        ...oversell.request,
        client_order_id: 'exit-guard-close',
        quantity: '0.10000000',
      },
    };
    const result = new SandboxExecutor(repository).execute(validClose);
    assert.equal(result.match.filled_quantity, '0.10000000');
    assert.equal(result.position?.state, 'closed');
  });
});

test('close-position below minimum is allowed only as reduce-only whole-position close', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ repository, scope }) => {
    repository.upsertPosition(scope, {
      mode: scope.mode,
      account_id: scope.account_id,
      position_id: 'pos-close-only-dust',
      instId: instrument.instId,
      base_ccy: instrument.base_ccy,
      quote_ccy: instrument.quote_ccy,
      ownership: 'strategy',
      direction: 'long',
      state: 'open',
      quantity: '0.00400000',
      average_entry_price: '100.00000000',
      realized_pnl: '0.00000000',
      margin: '0.40000000',
      leverage: '1.00000000',
      opened_at: '2026-01-10T08:00:00Z',
      updated_at: '2026-01-10T08:00:00Z',
    });

    const request = {
      scope,
      intent_id: 'intent_sandbox_acct_issue_42_close_only',
      client_order_id: 'close-only-dust',
      instrument: { ...instrument, min_qty: '0.005' },
      request: {
        client_order_id: 'close-only-dust',
        instId: instrument.instId,
        side: 'sell',
        order_type: 'market',
        quantity: '0.00400000',
        reference_price: '100.00000000',
        matched_at: '2026-01-10T09:00:00Z',
        reduce_only: true,
        close_position: true,
      },
    };
    const closed = new SandboxExecutor(repository).execute(request);
    assert.equal(closed.match.filled_quantity, '0.00400000');
    assert.equal(closed.position?.state, 'closed');
  });

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ repository, scope }) => {
    repository.upsertPosition(scope, {
      mode: scope.mode,
      account_id: scope.account_id,
      position_id: 'pos-close-only-dust-2',
      instId: instrument.instId,
      base_ccy: instrument.base_ccy,
      quote_ccy: instrument.quote_ccy,
      ownership: 'strategy',
      direction: 'long',
      state: 'open',
      quantity: '0.00400000',
      average_entry_price: '100.00000000',
      realized_pnl: '0.00000000',
      margin: '0.40000000',
      leverage: '1.00000000',
      opened_at: '2026-01-10T08:00:00Z',
      updated_at: '2026-01-10T08:00:00Z',
    });
    const request = {
      scope,
      intent_id: 'intent_sandbox_acct_issue_42_close_only_reject',
      client_order_id: 'close-only-dust-reject',
      instrument: { ...instrument, min_qty: '0.005' },
      request: {
        client_order_id: 'close-only-dust-reject',
        instId: instrument.instId,
        side: 'sell',
        order_type: 'market',
        quantity: '0.00400000',
        reference_price: '100.00000000',
        matched_at: '2026-01-10T09:00:00Z',
        reduce_only: true,
        close_position: false,
      },
    };
    assert.throws(
      () => new SandboxExecutor(repository).execute(request),
      error => error.code === 'trade_below_min_qty',
    );
  });
});

test('full-exit plan is immutable and cancels any future first-target split', () => {
  const book = new ExitPlanBook({
    q0: Decimal.parse('0.149'),
    lot_size: LOT_SPEC.lot_size,
    min_qty: LOT_SPEC.min_qty,
    sample_id: 'exit-plan-full-guard',
  });
  const stopPlan = book.beginFullExit('stop_loss', Decimal.parse('0.149'));
  assert.equal(stopPlan.target_quantity, '0.14900000');
  assert.throws(() => book.beginFirstTarget(), /已有全平意图/);

  book.recordOrderAttempt(stopPlan.plan_id, 'exit-order-stop');
  book.reconcile(
    [
      {
        fill_id: 'fill-stop-partial',
        client_order_id: 'exit-order-stop',
        instId: instrument.instId,
        side: 'sell',
        quantity: '0.030',
        price: '99.70',
        filled_at: '2026-01-10T08:40:00Z',
      },
    ],
    [
      {
        client_order_id: 'exit-order-stop',
        state: 'partially_filled',
        quantity: '0.149',
        filled_quantity: '0.030',
      },
    ],
  );
  const laterPlan = book.beginFullExit('time_limit', Decimal.parse('0.119'));
  assert.equal(laterPlan.plan_id, stopPlan.plan_id);
  assert.equal(laterPlan.kind, 'stop_loss');
  assert.equal(laterPlan.target_quantity, '0.14900000');
  assert.equal(laterPlan.confirmed_filled_quantity, '0.03000000');
  assert.equal(book.half, null);
});

test('adopting a prior half exit keeps original Q0 and only fills the missing quantity', () => {
  const book = new ExitPlanBook({
    q0: Decimal.parse('0.149'),
    lot_size: LOT_SPEC.lot_size,
    min_qty: LOT_SPEC.min_qty,
    sample_id: 'exit-plan-adopt',
  });
  const adopted = book.adoptPriorHalfExit(Decimal.parse('0.030'));
  assert.equal(adopted?.target_quantity, '0.07400000');
  assert.equal(adopted?.confirmed_filled_quantity, '0.03000000');
  assert.equal(adopted?.state, 'active');

  const planId = adopted?.plan_id;
  assert.notEqual(planId, undefined);
  book.recordOrderAttempt(planId, 'exit-order-refill');
  const reconciled = book.reconcile(
    [
      {
        fill_id: 'fill-refill',
        client_order_id: 'exit-order-refill',
        instId: instrument.instId,
        side: 'sell',
        quantity: '0.044',
        price: '100.70',
        filled_at: '2026-01-10T08:40:00Z',
      },
    ],
    [
      {
        client_order_id: 'exit-order-refill',
        state: 'filled',
        quantity: '0.044',
        filled_quantity: '0.044',
      },
    ],
  );
  assert.equal(reconciled.half?.confirmed_filled_quantity, '0.07400000');
  assert.equal(reconciled.half?.state, 'completed');
  assert.equal(book.beginFirstTarget().target_quantity, '0.07400000');
});

test('exit plan rows are scope-bound like every other trade entity', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ repository, scope }) => {
    assert.throws(
      () =>
        repository.upsertExitPlan(
          { ...DEFAULT_REPLAY_SCOPE, account_id: 'acct_other' },
          {
            mode: 'sandbox',
            account_id: 'acct_other',
            exit_plan_id: 'plan-other',
            position_id: 'pos-other',
            state: 'active',
            target_price: '100.00000000',
            planned_fraction: '0.5',
            time_limit_at: null,
            created_at: '2026-01-10T08:00:00Z',
            updated_at: '2026-01-10T08:00:00Z',
          },
        ),
      error => error.code === 'trade_scope_violation',
    );
    assert.equal(repository.listExitPlans(scope).length, 0);
  });
});
