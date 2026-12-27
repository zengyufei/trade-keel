/**
 * #66 / R2 §18.3–§18.4 渲染进程视图模型与账户掩码的验收测试。
 *
 * 覆盖：
 * - 视图字段白名单（多一个字段即失败）、无账户 / 请求追踪字段名；
 * - 掩码规则（`acct_` 前缀 + 末 4 位、总长度一致、不足 4 位全掩码、非法输入固定串、永不返回明文）；
 * - 绿安全真值透传（视图不自行判定）；
 * - 领域快照 → 视图的端到端字段一致。
 *
 * 全部为本地合成数据：无网络、无真实凭证、无任何写入口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { evaluateLiveHealth, makeScope } from '../dist/trade/index.js';
import { TradeError } from '../dist/trade/errors.js';
import {
  MASKED_ACCOUNT_FALLBACK,
  buildLiveHealthView,
  maskLiveAccountId,
  maskLiveEntity,
  toLiveHealthAlertView,
} from '../dist/main/live-health-view.js';
import { stripComments } from '../scripts/scan-trade-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIEW_SOURCE = path.join(projectRoot, 'src/main/live-health-view.ts');

const SCOPE = makeScope('live', 'acct_live_health_view');
const NOW = '2026-12-27T02:00:00Z';

const VIEW_FIELDS = [
  'mode',
  'account_masked',
  'level',
  'green_safety_allowed',
  'has_reconcile_result',
  'last_successful_reconcile_at',
  'evaluated_at',
  'alerts',
  'new_risk_allowed',
  'managed',
  'data_source',
];

const ALERT_VIEW_FIELDS = ['category', 'diagnostic', 'occurred_at', 'detail', 'entity_masked'];

/** 视图源码（已去注释）。 */
function viewCode() {
  return stripComments(fs.readFileSync(VIEW_SOURCE, 'utf8'));
}

/** 从源码里取某个接口声明的成员名（按成员行解析）。 */
function interfaceMembers(interfaceName) {
  const match = new RegExp(`export interface ${interfaceName} \\{([\\s\\S]*?)\\n\\}`).exec(viewCode());
  assert.ok(match !== null, `源码缺少 interface ${interfaceName}`);
  return [...match[1].matchAll(/^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[?:(]/gm)].map(
    found => found[1],
  );
}

/** 领域层一致且新鲜的快照（用于构造视图）。 */
function healthySnapshot() {
  return evaluateLiveHealth({
    scope: SCOPE,
    sync: {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      status: 'consistent',
      consistent: true,
      unknown_state: false,
      new_risk_allowed: false,
      new_risk_reason_code: 'risk_trading_disarmed',
      persisted: false,
      unknowns: [],
      pending: [],
      account_report: null,
      rule_checks_evaluated: true,
    },
    observed_at: NOW,
    now: NOW,
    request_id: 'live-health-view-test-0001',
  });
}

function viewInput(overrides = {}) {
  return {
    mode: 'live',
    rawAccount: 'acct_live_local',
    level: 'healthy',
    green_safety_allowed: false,
    has_reconcile_result: false,
    last_successful_reconcile_at: null,
    evaluated_at: NOW,
    alerts: [],
    data_source: 'synthetic',
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* 字段白名单                                                                  */
/* -------------------------------------------------------------------------- */

test('V-视图 字段白名单：视图对象恰好 11 个字段（R11 追加 data_source），多一个即失败', () => {
  const view = buildLiveHealthView(viewInput());
  assert.deepEqual(Object.keys(view).sort(), [...VIEW_FIELDS].sort());
  assert.equal(Object.keys(view).length, VIEW_FIELDS.length, '不得多字段、不得少字段');
});

test('V-视图 告警视图字段白名单：恰好 5 个字段，不含模式与请求追踪标识', () => {
  const alertView = toLiveHealthAlertView({
    category: 'freshness',
    diagnostic: 'snapshot_stale',
    mode: 'live',
    occurred_at: NOW,
    entity: 'invalid',
    detail: '快照超出最大数据年龄',
    request_id: 'req_source_0001',
  });
  assert.deepEqual(Object.keys(alertView).sort(), [...ALERT_VIEW_FIELDS].sort());
  assert.equal(alertView.category, 'freshness');
  assert.equal(alertView.diagnostic, 'snapshot_stale');
  assert.equal(alertView.detail, '快照超出最大数据年龄');
  assert.equal(alertView.entity_masked, 'invalid');
  const serialized = JSON.stringify(alertView);
  assert.equal(serialized.includes('req_source_0001'), false, '视图不得带出请求追踪标识');
  assert.equal(serialized.includes('"mode"'), false, '视图告警不得带出模式字段');
});

test('V-视图 源码级字段白名单：接口声明与契约逐一相等，且无账户 / 请求追踪字段名', () => {
  assert.deepEqual(interfaceMembers('LiveHealthView'), VIEW_FIELDS);
  assert.deepEqual(interfaceMembers('LiveHealthAlertView'), ALERT_VIEW_FIELDS);

  const code = viewCode();
  assert.equal(/\baccount_id\b/.test(code), false, '视图源码不得出现账户字段名');
  assert.equal(/\brequest_id\b/.test(code), false, '视图源码不得出现请求追踪字段名');

  // 视图不新增领域层没有的判定：不得出现 stale / ok 这类派生字段。
  const viewMembers = interfaceMembers('LiveHealthView');
  for (const forbidden of ['stale', 'ok']) {
    assert.ok(!viewMembers.includes(forbidden), `视图不得新增 ${forbidden} 判定字段`);
  }
});

test('A-28 视图来源字段：恰 11 字段，synthetic / adapter 两值逐字透传（R11 §1.5）', () => {
  const synthetic = buildLiveHealthView(viewInput({ data_source: 'synthetic' }));
  assert.equal(Object.keys(synthetic).length, VIEW_FIELDS.length);
  assert.equal(synthetic.data_source, 'synthetic', '合成路径必须标注 synthetic');

  const adapter = buildLiveHealthView(viewInput({ data_source: 'adapter' }));
  assert.equal(adapter.data_source, 'adapter', 'adapter 对照必须原样透传，不得改写');
  assert.equal(Object.keys(adapter).at(-1), 'data_source', 'data_source 必须位于字段末尾');
});

test('A-28 视图构造拒绝缺失 / 非法 data_source ⇒ TradeError（trade_invalid_argument）', () => {
  for (const invalid of [undefined, null, 'other', 'Synthetic']) {
    assert.throws(
      () => buildLiveHealthView(viewInput({ data_source: invalid })),
      error => {
        assert.ok(error instanceof TradeError, '必须是 TradeError');
        assert.equal(error.code, 'trade_invalid_argument');
        assert.equal(String(invalid).length > 0 && error.message.includes(String(invalid)), false, '错误不得回显来源原值');
        return true;
      },
    );
  }
});

test('V-视图 账户明文零外泄：视图 JSON 不含原始账户标识', () => {
  const raw = 'acct_live_local';
  const view = buildLiveHealthView(viewInput({ rawAccount: raw }));
  assert.equal(view.account_masked, `acct_${'*'.repeat(6)}ocal`);
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes(raw), false, '视图不得含账户标识明文');
  assert.ok(!Object.keys(view).includes('account_id'));
});

/* -------------------------------------------------------------------------- */
/* 掩码规则                                                                    */
/* -------------------------------------------------------------------------- */

test('掩码规则：保留 acct_ 前缀与末 4 位、总长度一致、永不返回明文', () => {
  const cases = [
    { input: 'acct_live_local', expected: `acct_${'*'.repeat(6)}ocal` },
    { input: 'acct_abcdefghij', expected: `acct_${'*'.repeat(6)}ghij` },
    { input: 'acct_live_health_view', expected: `acct_${'*'.repeat(12)}view` },
    { input: 'acct_okx_live_main_01', expected: `acct_${'*'.repeat(12)}n_01` },
  ];
  for (const row of cases) {
    const masked = maskLiveAccountId(row.input);
    assert.equal(masked, row.expected, `${row.input} 掩码结果`);
    assert.equal(masked.length, row.input.length, `${row.input} 掩码后长度必须与原 id 一致`);
    assert.ok(masked.startsWith('acct_'), '必须保留 acct_ 前缀');
    assert.equal(masked.endsWith(row.input.slice(-4)), true, '必须保留末 4 位');
    assert.notEqual(masked, row.input, '永不返回明文');
  }
});

test('掩码规则：剩余可保留字符不足 4 位 ⇒ 前缀之后全部掩码（长度不变）', () => {
  const cases = [
    { input: 'acct_abcd', expected: 'acct_****' },
    { input: 'acct_abc', expected: 'acct_***' },
    { input: 'acct_v1', expected: 'acct_**' },
    { input: 'acct_ab', expected: 'acct_**' },
    { input: 'acct_a', expected: 'acct_*' },
  ];
  for (const row of cases) {
    const masked = maskLiveAccountId(row.input);
    assert.equal(masked, row.expected, `${row.input} 全掩码结果`);
    assert.equal(masked.length, row.input.length, `${row.input} 长度必须保持一致`);
    assert.equal(masked.slice('acct_'.length).includes('*'), true);
    assert.notEqual(masked, row.input, '永不返回明文');
  }
});

test('掩码规则：输入不合 ACCOUNT_ID_PATTERN ⇒ 固定串 acct_****', () => {
  assert.equal(MASKED_ACCOUNT_FALLBACK, 'acct_****');
  const invalid = ['', 'live-1234', 'acct_', 'acct_ab cd', 'acct_abc$def', `acct_${'x'.repeat(65)}`];
  for (const input of invalid) {
    assert.equal(maskLiveAccountId(input), MASKED_ACCOUNT_FALLBACK, `${input} 必须回固定串`);
  }
  assert.equal(maskLiveAccountId(null), MASKED_ACCOUNT_FALLBACK);
  assert.equal(maskLiveAccountId(undefined), MASKED_ACCOUNT_FALLBACK);
  assert.equal(maskLiveAccountId(42), MASKED_ACCOUNT_FALLBACK);
});

test('掩码规则：账户标识做实体时同口径掩码，无实体固定 invalid', () => {
  assert.equal(maskLiveEntity('invalid'), 'invalid');
  assert.equal(maskLiveEntity(''), 'invalid');
  assert.equal(maskLiveEntity('acct_live_local'), `acct_${'*'.repeat(6)}ocal`);
  // #65 的实体本来就是安全引用形态（非账户标识），原样保留。
  assert.equal(maskLiveEntity('ord_live_local_0001'), 'ord_live_local_0001');
  assert.equal(maskLiveEntity('pos_live_local_0001'), 'pos_live_local_0001');
});

/* -------------------------------------------------------------------------- */
/* 真值透传                                                                    */
/* -------------------------------------------------------------------------- */

test('绿安全真值透传：视图逐字沿用领域层结论，不按 level 自行判定', () => {
  // 合成矛盾形态：level=healthy 但真值 false（若视图自行判定就会变 true）。
  const blocked = buildLiveHealthView(
    viewInput({ level: 'healthy', green_safety_allowed: false }),
  );
  assert.equal(blocked.level, 'healthy');
  assert.equal(blocked.green_safety_allowed, false, '真值必须逐字透传，不得由 level 推导');

  const other = buildLiveHealthView(viewInput({ level: 'unknown', green_safety_allowed: true }));
  assert.equal(other.level, 'unknown');
  assert.equal(other.green_safety_allowed, true, '真值必须逐字透传（视图不做判定）');
});

test('视图恒为只读事实：new_risk_allowed / managed 恒为 false', () => {
  for (const input of [
    viewInput(),
    viewInput({ level: 'unknown', green_safety_allowed: true, has_reconcile_result: true }),
  ]) {
    const view = buildLiveHealthView(input);
    assert.equal(view.new_risk_allowed, false);
    assert.equal(view.managed, false);
  }
});

test('端到端：领域快照 → 视图，字段与告警逐条一致（healthy 分支）', () => {
  const snapshot = healthySnapshot();
  assert.equal(snapshot.level, 'healthy');

  const view = buildLiveHealthView({
    mode: snapshot.mode,
    rawAccount: snapshot.account_id,
    level: snapshot.level,
    green_safety_allowed: snapshot.green_safety_allowed,
    has_reconcile_result: snapshot.has_reconcile_result,
    last_successful_reconcile_at: snapshot.last_successful_reconcile_at,
    evaluated_at: NOW,
    alerts: snapshot.alerts,
    data_source: 'synthetic',
  });

  assert.equal(view.mode, 'live');
  assert.equal(view.level, 'healthy');
  assert.equal(view.green_safety_allowed, true);
  assert.equal(view.has_reconcile_result, true);
  assert.equal(view.last_successful_reconcile_at, NOW);
  assert.equal(view.evaluated_at, NOW);
  assert.deepEqual(view.alerts, []);
  assert.equal(view.account_masked, `acct_${'*'.repeat(12)}view`);
});
