/**
 * #69 账户模式只读兼容核对 —— 领域层验收。
 *
 * 覆盖契约 §8 的 A-02（账户级核对）、A-03（产品级逐字段比对）、A-04（差异清单完整）、
 * A-05（不兼容 fail closed）、A-06（兼容也只读就绪）、A-09（端口无写方法）、
 * A-10（缺项 / 未确认 fail closed）、A-11（不支持的产品）与信封不符 fail closed。
 *
 * 全部为合成语义值：无网络、无真实凭证、无任何写接口。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LIVE_ACCOUNT_MODE_PORT_IS_WRITE_FREE,
  LIVE_COMPATIBILITY_RULES,
  LIVE_SUPPORTED_ACCOUNT_LEVELS,
  detectAccountModeEnvelopeMismatch,
  evaluateAccountModeCompatibility,
} from '../dist/trade/account-mode-compat.js';
import { makeScope } from '../dist/trade/modes.js';

const SCOPE = makeScope('live', 'acct_compat_domain');
const NOW = '2026-12-26T00:00:00Z';

function snapshot(entities, overrides = {}) {
  return {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    source: 'live_account_mode_static',
    observed_at: NOW,
    entities,
    ...overrides,
  };
}

function accountEntity(accountLevel, confirmation = 'confirmed') {
  return { entity_id: 'acctmode_0001', account_level: accountLevel, confirmation };
}

function productEntity(overrides = {}) {
  return {
    entity_id: 'pmode_0001',
    inst_id: 'ETH-USDT-SWAP',
    inst_type: 'swap',
    position_mode: 'net',
    margin_mode: 'isolated',
    confirmation: 'confirmed',
    ...overrides,
  };
}

function evaluate(input) {
  return evaluateAccountModeCompatibility({ scope: SCOPE, ...input });
}

test('A-09 端口「无写方法」类型级断言为 true', () => {
  assert.equal(LIVE_ACCOUNT_MODE_PORT_IS_WRITE_FREE, true);
});

test('契约 §3.1 支持组合规则表恰为两条且逐字一致', () => {
  assert.equal(LIVE_COMPATIBILITY_RULES.length, 2);
  assert.deepEqual(LIVE_COMPATIBILITY_RULES[0], {
    product_type: 'spot',
    required_account_level: 'spot',
    required_position_mode: null,
    required_margin_mode: null,
  });
  assert.deepEqual(LIVE_COMPATIBILITY_RULES[1], {
    product_type: 'swap',
    required_account_level: 'contract',
    required_position_mode: 'net',
    required_margin_mode: 'isolated',
  });
});

test('A-02 账户模式与 required_account_level 不符时差异 scope_dim=account', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([productEntity({ inst_type: 'spot', inst_id: 'BTC-USDT' })]),
  });
  const accountDiff = report.differences.find(
    difference => difference.scope_dim === 'account' && difference.field === 'account_level',
  );
  assert.ok(accountDiff, '账户级差异必须存在');
  assert.equal(accountDiff.actual, 'contract');
  assert.deepEqual(accountDiff.expected, ['spot']);
  assert.equal(accountDiff.kind, 'unexpected');
  assert.equal(accountDiff.inst_id, 'BTC-USDT');
});

test('A-05 账户级不兼容时该账户全部产品不兼容', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([
      productEntity({ inst_id: 'BTC-USDT', inst_type: 'spot' }),
      productEntity({ inst_id: 'ETH-USDT-SWAP' }),
    ]),
  });
  assert.equal(report.compatible, false);
  assert.equal(report.products.length, 2);
  for (const product of report.products) {
    assert.equal(product.compatible, false);
    assert.equal(product.reason_code, 'account_mode_incompatible');
  }
  assert.equal(report.unknown_state, false);
});

test('契约 §3.1 首版受支持账户模式集合恰为 spot 与 contract', () => {
  assert.deepEqual([...LIVE_SUPPORTED_ACCOUNT_LEVELS], ['spot', 'contract']);
});

test('A-05 账户模式不符按账户级扩散：该账户全部产品一律拒', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([
      productEntity({ inst_id: 'BTC-USDT', inst_type: 'spot' }),
      productEntity({ inst_id: 'ETH-USDT-SWAP', position_mode: 'long_short' }),
    ]),
  });
  const spot = report.products.find(product => product.inst_id === 'BTC-USDT');
  const swap = report.products.find(product => product.inst_id === 'ETH-USDT-SWAP');
  assert.equal(spot.compatible, false);
  assert.equal(swap.compatible, false);
  assert.equal(spot.reason_code, 'account_mode_incompatible');
  assert.equal(swap.reason_code, 'account_mode_incompatible');
});

test('A-05 产品级不兼容只影响该产品（同账户两个永续产品：坏的拒、好的仍兼容）', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([
      productEntity({
        inst_id: 'ETH-USDT-SWAP',
        position_mode: 'long_short',
        margin_mode: 'cross',
      }),
      productEntity({ inst_id: 'BTC-USDT-SWAP' }),
    ]),
  });
  const bad = report.products.find(product => product.inst_id === 'ETH-USDT-SWAP');
  const good = report.products.find(product => product.inst_id === 'BTC-USDT-SWAP');
  assert.equal(bad.compatible, false);
  assert.equal(bad.reason_code, 'account_mode_incompatible');
  assert.equal(good.compatible, true);
  assert.equal(good.reason_code, null);
  // 差异清单只列坏产品的字段差异，账户级不产生差异。
  assert.equal(report.differences.length, 2);
  for (const difference of report.differences) {
    assert.equal(difference.scope_dim, 'product');
    assert.equal(difference.inst_id, 'ETH-USDT-SWAP');
    assert.ok(difference.field === 'position_mode' || difference.field === 'margin_mode');
  }
  assert.ok(
    report.differences.every(difference => difference.field !== 'account_level'),
    '账户级不产生差异',
  );
  assert.equal(report.compatible, false);
  assert.equal(report.unknown_state, false);
});

test('A-03 持仓模式与保证金模式逐字段比对，规则为 null 的字段跳过', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([
      productEntity({ position_mode: 'long_short', margin_mode: 'cross' }),
    ]),
  });
  const fields = report.differences.map(difference => difference.field);
  assert.deepEqual(fields, ['position_mode', 'margin_mode']);
  const position = report.differences.find(difference => difference.field === 'position_mode');
  assert.equal(position.actual, 'long_short');
  assert.deepEqual(position.expected, ['net']);
  assert.equal(position.scope_dim, 'product');
  const margin = report.differences.find(difference => difference.field === 'margin_mode');
  assert.equal(margin.actual, 'cross');
  assert.deepEqual(margin.expected, ['isolated']);

  // 现货规则的持仓 / 保证金维度不适用：取值不同也不产生差异。
  const spotReport = evaluate({
    account: snapshot([accountEntity('spot')]),
    products: snapshot([
      productEntity({
        inst_id: 'BTC-USDT',
        inst_type: 'spot',
        position_mode: 'long_short',
        margin_mode: 'cross',
      }),
    ]),
  });
  assert.equal(spotReport.compatible, true);
  assert.deepEqual(spotReport.differences, []);
});

test('A-05 产品级不兼容时该产品 compatible=false 且 reason_code 正确', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([
      productEntity({ inst_id: 'ETH-USDT-SWAP', position_mode: 'long_short' }),
    ]),
  });
  assert.equal(report.compatible, false);
  assert.equal(report.products.length, 1);
  assert.equal(report.products[0].compatible, false);
  assert.equal(report.products[0].reason_code, 'account_mode_incompatible');
  assert.equal(report.unknown_state, false);
});

test('A-04 差异清单每条含全部要素且不折叠', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([
      productEntity({
        inst_id: 'ETH-USDT-SWAP',
        position_mode: 'long_short',
        margin_mode: 'cross',
      }),
    ]),
  });
  assert.equal(report.differences.length, 2);
  for (const difference of report.differences) {
    assert.ok(['account', 'product'].includes(difference.scope_dim));
    assert.ok(['account_level', 'position_mode', 'margin_mode'].includes(difference.field));
    assert.ok(difference.inst_id === null || typeof difference.inst_id === 'string');
    assert.ok(difference.actual === null || typeof difference.actual === 'string');
    assert.ok(Array.isArray(difference.expected));
    assert.ok(
      ['missing', 'unexpected', 'unconfirmed', 'unsupported_product'].includes(difference.kind),
    );
  }
  assert.equal(report.differences[0].inst_id, 'ETH-USDT-SWAP');
  assert.equal(report.differences[1].inst_id, 'ETH-USDT-SWAP');
});

test('A-06 兼容也只读就绪：new_risk_allowed / managed 恒 false', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([productEntity()]),
  });
  assert.equal(report.compatible, true);
  assert.deepEqual(report.differences, []);
  assert.equal(report.new_risk_allowed, false);
  assert.equal(report.managed, false);
  assert.equal(report.unknown_state, false);
  assert.equal(report.products[0].compatible, true);
  assert.equal(report.products[0].reason_code, null);
});

test('A-10 账户模式未确认时全部产品拒（unknown_state_reconcile_required）', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract', 'unconfirmed')]),
    products: snapshot([productEntity()]),
  });
  assert.equal(report.unknown_state, true);
  assert.equal(report.compatible, false);
  assert.equal(report.account_level, null);
  assert.equal(report.differences.length, 1);
  assert.equal(report.differences[0].kind, 'unconfirmed');
  assert.equal(report.differences[0].scope_dim, 'account');
  for (const product of report.products) {
    assert.equal(product.compatible, false);
    assert.equal(product.reason_code, 'unknown_state_reconcile_required');
  }
});

test('A-10 账户模式缺失时全部产品拒（kind=missing）', () => {
  const report = evaluate({
    account: snapshot([]),
    products: snapshot([productEntity()]),
  });
  assert.equal(report.unknown_state, true);
  assert.equal(report.account_level, null);
  assert.equal(report.differences.length, 1);
  assert.equal(report.differences[0].kind, 'missing');
  assert.equal(report.differences[0].scope_dim, 'account');
  assert.equal(report.products[0].compatible, false);
  assert.equal(report.products[0].reason_code, 'unknown_state_reconcile_required');
});

test('A-10 产品字段缺项时按 missing fail closed', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([productEntity({ margin_mode: undefined })]),
  });
  assert.equal(report.unknown_state, true);
  const missing = report.differences.find(difference => difference.kind === 'missing');
  assert.ok(missing);
  assert.equal(missing.field, 'margin_mode');
  assert.equal(missing.scope_dim, 'product');
  assert.equal(report.products[0].compatible, false);
  assert.equal(report.products[0].reason_code, 'unknown_state_reconcile_required');
});

test('A-11 产品类型不在规则表内时 unsupported_product 且该产品拒', () => {
  const report = evaluate({
    account: snapshot([accountEntity('contract')]),
    products: snapshot([
      productEntity({ inst_id: 'ETH-USD-OPTION', inst_type: 'option' }),
      productEntity({ inst_id: 'ETH-USDT-SWAP' }),
    ]),
  });
  const unsupported = report.differences.find(
    difference => difference.kind === 'unsupported_product',
  );
  assert.ok(unsupported);
  assert.equal(unsupported.scope_dim, 'product');
  assert.equal(unsupported.inst_id, 'ETH-USD-OPTION');
  const option = report.products.find(product => product.inst_id === 'ETH-USD-OPTION');
  const swap = report.products.find(product => product.inst_id === 'ETH-USDT-SWAP');
  assert.equal(option.compatible, false);
  assert.equal(option.reason_code, 'account_mode_incompatible');
  assert.equal(swap.compatible, true);
});

test('A-09 信封 scope 不符时 fail closed（unknown_state=true）', () => {
  const mismatched = detectAccountModeEnvelopeMismatch(
    SCOPE,
    snapshot([accountEntity('contract')], { account_id: 'acct_other_live' }),
    snapshot([productEntity()]),
  );
  assert.equal(mismatched, true);
  const report = evaluate({
    account: snapshot([accountEntity('contract')], { account_id: 'acct_other_live' }),
    products: snapshot([productEntity()]),
  });
  assert.equal(report.unknown_state, true);
  assert.equal(report.compatible, false);
  assert.equal(report.account_level, null);
  for (const product of report.products) {
    assert.equal(product.compatible, false);
    assert.equal(product.reason_code, 'unknown_state_reconcile_required');
  }
  assert.ok(report.differences.every(difference => difference.kind === 'missing'));
});

test('A-15 账户模式不受支持时账户级独立不兼容（与产品集合是否为空无关）', () => {
  for (const level of ['multi_currency_margin', 'portfolio_margin', 'other']) {
    // 产品集合为空：账户级结论仍然成立。
    const emptyReport = evaluate({
      account: snapshot([accountEntity(level)]),
      products: snapshot([]),
    });
    assert.equal(emptyReport.compatible, false, `${level}：报告必须不兼容`);
    assert.equal(emptyReport.unknown_state, false, `${level}：不是未知态`);
    assert.equal(emptyReport.account_level, level);
    assert.equal(emptyReport.products.length, 0);
    assert.equal(emptyReport.differences.length, 1, `${level}：差异清单恰好一条`);
    assert.deepEqual(emptyReport.differences[0], {
      scope_dim: 'account',
      inst_id: null,
      field: 'account_level',
      actual: level,
      expected: ['spot', 'contract'],
      kind: 'unexpected',
    });

    // 产品集合非空：全部产品拒，且账户级差异不逐产品重复。
    const report = evaluate({
      account: snapshot([accountEntity(level)]),
      products: snapshot([productEntity({ inst_id: 'ETH-USDT-SWAP' })]),
    });
    assert.equal(report.compatible, false);
    assert.equal(report.unknown_state, false);
    assert.equal(report.products.length, 1);
    assert.equal(report.products[0].compatible, false);
    assert.equal(report.products[0].reason_code, 'account_mode_incompatible');
    assert.equal(report.differences.length, 1, `${level}：账户级差异只产出那一条`);
    assert.equal(report.differences[0].scope_dim, 'account');
    assert.equal(report.differences[0].inst_id, null);
    assert.equal(report.differences[0].field, 'account_level');
    assert.deepEqual(report.differences[0].expected, ['spot', 'contract']);
    assert.equal(report.differences[0].kind, 'unexpected');
  }
});

test('A-15 账户级兼容且产品集合为空时 compatible=true 且差异为空', () => {
  for (const level of ['spot', 'contract']) {
    const report = evaluate({
      account: snapshot([accountEntity(level)]),
      products: snapshot([]),
    });
    assert.equal(report.compatible, true, `${level}：账户级兼容`);
    assert.equal(report.unknown_state, false);
    assert.deepEqual(report.differences, []);
    assert.equal(report.products.length, 0);
    assert.equal(report.new_risk_allowed, false);
    assert.equal(report.managed, false);
  }
});

test('A-10 端口读失败（快照为 null）时按未知处理', () => {
  const report = evaluate({ account: null, products: null });
  assert.equal(report.unknown_state, true);
  assert.equal(report.compatible, false);
  assert.equal(report.account_level, null);
  assert.equal(report.products.length, 0);
  assert.equal(report.new_risk_allowed, false);
  assert.equal(report.managed, false);
});
