/**
 * T7 实盘只读健康快照（REQ-T7-03 / #66）领域层验收测试。
 *
 * 覆盖契约 v1 §12 的领域层断言：
 * - A-01 一致且新鲜 ⇒ healthy + 绿色安全；
 * - A-02 无历史且本轮非 healthy ⇒ 无成功时间、无绿色安全；
 * - A-04 / A-05 新鲜度（阈值上界：恰好 30_000 不算过期）；
 * - A-06 观测时刻缺失 / 不可解析 / 落在判定时刻之后；
 * - A-07 未知条目逐条沿用 #65 的诊断 / 实体 / 文案；
 * - A-08 对账未实际执行 ⇒ 完整性告警；
 * - A-11 告警的 mode / occurred_at / request_id；
 * - A-14 新增风险与托管恒关闭；
 * - A-16 一次评估内告警唯一（healthy / degraded / unknown 三分支）；
 * - A-17 快照级新鲜度告警与 #65 同 diagnostic 条目去重（契约 R3 §1）。
 *
 * 全部为本地合成数据：无网络、无真实凭证、无任何写入口。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateLiveHealth,
  LIVE_SYNC_MAX_DATA_AGE_MS,
  LiveHealthTracker,
  makeScope,
} from '../dist/trade/index.js';

const SCOPE = makeScope('live', 'acct_live_health');
const OTHER_SCOPE = makeScope('live', 'acct_live_health_other');
const NOW = '2026-12-27T00:00:30Z';
const REQUEST_ID = 'live-health-test-0001';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** #65 只读同步结论的合成基准（健康层只读引用，不改写）。 */
function syncResult(overrides = {}) {
  return {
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
    account_report: {
      base_currency: 'USDT',
      total_equity: '1000.00000000',
      fee_total: '0.00000000',
      observed_at: NOW,
    },
    rule_checks_evaluated: true,
    ...overrides,
  };
}

/** #65 风格的未知条目（诊断 / 实体 / 文案三件套）。 */
const UNKNOWNS = [
  {
    diagnostic: 'entity_not_confirmed',
    entity: 'ord_live_local_0001',
    detail: '实体未标记为已确认',
  },
  {
    diagnostic: 'position_quantity_mismatch',
    entity: 'pos_live_local_0001',
    detail: '持仓数量与关联成交不自洽',
  },
];

function evaluate(overrides = {}) {
  return evaluateLiveHealth({
    scope: SCOPE,
    sync: syncResult(overrides.sync),
    observed_at: overrides.observed_at === undefined ? '2026-12-27T00:00:00Z' : overrides.observed_at,
    now: overrides.now === undefined ? NOW : overrides.now,
    request_id: overrides.request_id === undefined ? REQUEST_ID : overrides.request_id,
  });
}

test('A-01 一致且新鲜 ⇒ healthy / 无告警 / 允许绿色安全 / 永不授予新增风险', () => {
  const snapshot = evaluate();
  assert.equal(snapshot.level, 'healthy');
  assert.deepEqual(snapshot.alerts, []);
  assert.equal(snapshot.green_safety_allowed, true);
  assert.equal(snapshot.new_risk_allowed, false);
  assert.equal(snapshot.managed, false);
  assert.equal(snapshot.consistent, true);
  assert.equal(snapshot.unknown_state, false);
  assert.equal(snapshot.has_reconcile_result, true);
  assert.equal(snapshot.last_successful_reconcile_at, NOW);
});

test('A-02 无历史且本轮非 healthy ⇒ 无成功时间 / 无对账结果 / 不给绿色安全', () => {
  const snapshot = evaluate({
    sync: {
      status: 'unknown',
      consistent: false,
      unknown_state: true,
      unknowns: UNKNOWNS,
    },
  });
  assert.equal(snapshot.level, 'unknown');
  assert.equal(snapshot.last_successful_reconcile_at, null);
  assert.equal(snapshot.has_reconcile_result, false);
  assert.equal(snapshot.green_safety_allowed, false);
});

test('A-04 快照超龄（>30_000 ms）⇒ freshness/snapshot_stale + unknown', () => {
  const snapshot = evaluate({
    observed_at: '2026-12-27T00:00:00Z',
    now: '2026-12-27T00:00:30.001Z',
  });
  assert.equal(snapshot.level, 'unknown');
  assert.equal(snapshot.green_safety_allowed, false);
  assert.equal(snapshot.alerts.length, 1);
  assert.equal(snapshot.alerts[0].category, 'freshness');
  assert.equal(snapshot.alerts[0].diagnostic, 'snapshot_stale');
  assert.equal(snapshot.alerts[0].entity, 'invalid');
});

test('A-05 新鲜度阈值是上界：恰好 30_000 不算过期，30_001 算过期', () => {
  const fresh = evaluate({
    observed_at: '2026-12-27T00:00:00Z',
    now: '2026-12-27T00:00:30Z',
  });
  assert.equal(LIVE_SYNC_MAX_DATA_AGE_MS, 30_000);
  assert.equal(fresh.alerts.length, 0, '恰好等于阈值不得判过期');
  assert.equal(fresh.level, 'healthy');

  const stale = evaluate({
    observed_at: '2026-12-27T00:00:00Z',
    now: '2026-12-27T00:00:30.001Z',
  });
  assert.equal(stale.alerts.length, 1);
  assert.equal(stale.alerts[0].diagnostic, 'snapshot_stale');
  assert.equal(stale.level, 'unknown');
});

test('A-06 观测时刻缺失 / 不可解析 / 落在判定时刻之后 ⇒ snapshot_time_invalid', () => {
  const missing = evaluate({ observed_at: null });
  assert.equal(missing.level, 'unknown');
  assert.equal(missing.alerts[0].category, 'freshness');
  assert.equal(missing.alerts[0].diagnostic, 'snapshot_time_invalid');

  const unparsable = evaluate({ observed_at: 'invalid-observed-at' });
  assert.equal(unparsable.level, 'unknown');
  assert.equal(unparsable.alerts[0].diagnostic, 'snapshot_time_invalid');

  const future = evaluate({
    observed_at: '2026-12-27T00:01:00Z',
    now: '2026-12-27T00:00:30Z',
  });
  assert.equal(future.level, 'unknown');
  assert.equal(future.alerts[0].diagnostic, 'snapshot_time_invalid');
});

test('A-07 未知条目 ⇒ consistency 告警逐条，诊断 / 实体 / 文案与 #65 同名字段逐一相等', () => {
  const snapshot = evaluate({
    sync: {
      status: 'unknown',
      consistent: false,
      unknown_state: true,
      unknowns: UNKNOWNS,
    },
  });
  const consistency = snapshot.alerts.filter(alert => alert.category === 'consistency');
  assert.equal(consistency.length, UNKNOWNS.length, '一致性告警条数必须与 unknowns 条数相等');
  for (const [index, entry] of UNKNOWNS.entries()) {
    assert.equal(consistency[index].diagnostic, entry.diagnostic);
    assert.equal(consistency[index].entity, entry.entity);
    assert.equal(consistency[index].detail, entry.detail);
  }
  assert.equal(snapshot.level, 'unknown');
  assert.equal(snapshot.green_safety_allowed, false);
});

test('A-08 对账未实际执行 ⇒ completeness/rule_checks_not_evaluated + unknown', () => {
  const snapshot = evaluate({ sync: { rule_checks_evaluated: false } });
  assert.equal(snapshot.level, 'unknown');
  assert.equal(snapshot.green_safety_allowed, false);
  const completeness = snapshot.alerts.filter(alert => alert.category === 'completeness');
  assert.equal(completeness.length, 1);
  assert.equal(completeness[0].diagnostic, 'rule_checks_not_evaluated');
  assert.equal(completeness[0].entity, 'invalid');
});

test('A-11 每条告警的 mode 与 scope 一致、occurred_at 合法、request_id 非空', () => {
  const snapshot = evaluate({
    sync: {
      status: 'unknown',
      consistent: false,
      unknown_state: true,
      unknowns: UNKNOWNS,
    },
  });
  assert.ok(snapshot.alerts.length >= 2);
  for (const alert of snapshot.alerts) {
    assert.equal(alert.mode, SCOPE.mode);
    assert.ok(ISO_UTC.test(alert.occurred_at), 'occurred_at 必须是 ISO 8601 UTC');
    assert.ok(alert.request_id.length > 0, 'request_id 不得为空');
  }
});

test('A-14 任何输入下都永不授予新增风险、永不开启托管', () => {
  const cases = [
    evaluate(),
    evaluate({ observed_at: null }),
    evaluate({ sync: { rule_checks_evaluated: false } }),
    evaluate({
      sync: { status: 'unknown', consistent: false, unknown_state: true, unknowns: UNKNOWNS },
    }),
  ];
  for (const snapshot of cases) {
    assert.equal(snapshot.new_risk_allowed, false);
    assert.equal(snapshot.managed, false);
  }
});

test('A-16 同一次评估内告警按 (category, diagnostic, entity, occurred_at) 唯一', () => {
  const snapshot = evaluate({
    sync: {
      status: 'unknown',
      consistent: false,
      unknown_state: true,
      unknowns: [...UNKNOWNS, ...UNKNOWNS],
    },
  });
  const keys = snapshot.alerts.map(
    alert => `${alert.category}|${alert.diagnostic}|${alert.entity}|${alert.occurred_at}`,
  );
  assert.equal(new Set(keys).size, keys.length, '同一次评估内不得出现重复告警');
});

/* -------------------------------------------------------------------------- */
/* 契约 R3 §1：告警去重（A-17）                                                */
/* -------------------------------------------------------------------------- */

test('A-17 去重：快照级 stale 与 #65 同 diagnostic 条目只报一次，其它条目仍逐条', () => {
  const snapshot = evaluate({
    observed_at: '2026-12-27T00:00:00Z',
    now: '2026-12-27T00:00:30.001Z', // 30_001 ms ⇒ 快照级判 snapshot_stale
    sync: {
      unknowns: [
        {
          diagnostic: 'snapshot_stale',
          entity: 'pos_live_local_0001',
          detail: '快照超出最大数据年龄',
        },
        {
          diagnostic: 'entity_not_confirmed',
          entity: 'ord_live_local_0001',
          detail: '实体未标记为已确认',
        },
      ],
    },
  });

  assert.equal(snapshot.level, 'unknown');
  assert.equal(snapshot.green_safety_allowed, false);

  const stale = snapshot.alerts.filter(alert => alert.diagnostic === 'snapshot_stale');
  assert.equal(stale.length, 1, 'snapshot_stale 只允许出现一次（快照级那条）');
  assert.equal(stale[0].category, 'freshness');
  assert.equal(stale[0].entity, 'invalid', '保留的是快照级告警');

  // 只抑制同 diagnostic 的条目，不抑制整类：另一条 unknowns 仍逐条生成。
  const other = snapshot.alerts.filter(alert => alert.diagnostic === 'entity_not_confirmed');
  assert.equal(other.length, 1);
  assert.equal(other[0].category, 'consistency');
  assert.equal(other[0].entity, 'ord_live_local_0001');
  assert.equal(other[0].detail, '实体未标记为已确认');

  // 契约 R3 §1.5：条数 = unknowns 条数扣除被抑制的同 diagnostic 条数。
  assert.equal(snapshot.alerts.length, 1 + (2 - 1));
});

test('A-17 去重互不抑制：快照级 stale 不抑制 #65 的 snapshot_time_invalid 条目', () => {
  const snapshot = evaluate({
    observed_at: '2026-12-27T00:00:00Z',
    now: '2026-12-27T00:00:30.001Z', // 快照级 = snapshot_stale
    sync: {
      unknowns: [
        {
          diagnostic: 'snapshot_time_invalid',
          entity: 'ord_live_local_0002',
          detail: '快照观测时刻不可解析或落在判定时刻之后',
        },
      ],
    },
  });

  const diagnostics = snapshot.alerts.map(alert => `${alert.category}|${alert.diagnostic}`);
  assert.equal(
    diagnostics.filter(entry => entry === 'freshness|snapshot_stale').length,
    1,
    '快照级 stale 一条',
  );
  assert.equal(
    diagnostics.filter(entry => entry === 'freshness|snapshot_time_invalid').length,
    1,
    '另一 diagnostic 的 freshness 条目不得被抑制',
  );
  assert.equal(snapshot.level, 'unknown');
  assert.equal(snapshot.green_safety_allowed, false);
});

/* -------------------------------------------------------------------------- */
/* 契约 R3 §2：合成 degraded（真实 #65 路径不可达）                            */
/* -------------------------------------------------------------------------- */

/**
 * 合成形态说明（契约 R3 §2.1）：
 *
 * `unknowns` 非空而 `unknown_state === false` 在真实 #65 路径上**不可达**
 * （#65 中 unknowns 非空通常伴随 unknown_state=true）。
 * 本用例只为把 A-16「绿安全真值来源 = level === 'healthy'」在 degraded 分支上钉死。
 */
const SYNTHETIC_DEGRADED_SYNC = {
  status: 'consistent',
  consistent: true,
  unknown_state: false,
  rule_checks_evaluated: true,
  unknowns: UNKNOWNS,
};

test('A-16/A-02 合成 degraded（真实路径不可达）：不给绿色安全、无对账结果、告警逐条仍在', () => {
  const snapshot = evaluate({ sync: SYNTHETIC_DEGRADED_SYNC });

  assert.equal(snapshot.level, 'degraded', '合成 degraded 形态必须落到 degraded');
  assert.equal(snapshot.green_safety_allowed, false, 'degraded 恒不得给绿色安全');
  assert.equal(snapshot.has_reconcile_result, false, 'degraded 不算成功对账');
  assert.equal(snapshot.last_successful_reconcile_at, null);
  assert.equal(snapshot.new_risk_allowed, false);
  assert.equal(snapshot.managed, false);

  const consistency = snapshot.alerts.filter(alert => alert.category === 'consistency');
  assert.equal(consistency.length, UNKNOWNS.length, '一致性告警必须逐条仍在');
  for (const [index, entry] of UNKNOWNS.entries()) {
    assert.equal(consistency[index].diagnostic, entry.diagnostic);
    assert.equal(consistency[index].entity, entry.entity);
    assert.equal(consistency[index].detail, entry.detail);
  }
});

test('A-16 三分支（healthy / degraded / unknown）各自告警唯一', () => {
  const branches = {
    healthy: evaluate(),
    degraded: evaluate({ sync: SYNTHETIC_DEGRADED_SYNC }),
    // degraded 分支同样做重复注入，验证去重在该分支也生效。
    degraded_duplicated: evaluate({ sync: { ...SYNTHETIC_DEGRADED_SYNC, unknowns: [...UNKNOWNS, ...UNKNOWNS] } }),
    unknown: evaluate({
      sync: { status: 'unknown', consistent: false, unknown_state: true, unknowns: [...UNKNOWNS, ...UNKNOWNS] },
    }),
  };

  assert.equal(branches.healthy.level, 'healthy');
  assert.equal(branches.degraded.level, 'degraded');
  assert.equal(branches.degraded_duplicated.level, 'degraded');
  assert.equal(branches.unknown.level, 'unknown');

  for (const [name, snapshot] of Object.entries(branches)) {
    const keys = snapshot.alerts.map(
      alert => `${alert.category}|${alert.diagnostic}|${alert.entity}|${alert.occurred_at}`,
    );
    assert.equal(new Set(keys).size, keys.length, `${name} 分支告警必须唯一`);
  }
});

test('最后成功对账时间：healthy 才写入，失败保留历史值（tracker）', () => {
  const tracker = new LiveHealthTracker(SCOPE);
  assert.equal(tracker.last_successful_reconcile_at, null);
  assert.equal(tracker.has_reconcile_result, false);

  const healthy = evaluate();
  tracker.record(healthy, NOW);
  assert.equal(tracker.last_successful_reconcile_at, NOW);
  assert.equal(tracker.has_reconcile_result, true);

  const failed = evaluate({
    sync: {
      status: 'unknown',
      consistent: false,
      unknown_state: true,
      unknowns: UNKNOWNS,
    },
  });
  tracker.record(failed, '2026-12-27T00:05:00Z');
  assert.equal(tracker.last_successful_reconcile_at, NOW, '失败不得清空历史成功时间');
  assert.equal(tracker.has_reconcile_result, true);

  tracker.reset();
  assert.equal(tracker.last_successful_reconcile_at, null);
  assert.equal(tracker.has_reconcile_result, false);
});

test('最后成功对账时间按命名空间分别持有，跨命名空间不串用', () => {
  const tracker = new LiveHealthTracker(SCOPE);
  tracker.record(evaluate(), NOW);
  const foreign = evaluateLiveHealth({
    scope: OTHER_SCOPE,
    sync: syncResult({ mode: OTHER_SCOPE.mode, account_id: OTHER_SCOPE.account_id }),
    observed_at: '2026-12-27T00:00:00Z',
    now: '2026-12-27T00:00:30Z',
    request_id: REQUEST_ID,
  });
  tracker.record(foreign, '2026-12-27T00:09:00Z');
  assert.equal(tracker.last_successful_reconcile_at, NOW, '他命名空间的结论不得写进本持有者');
});
