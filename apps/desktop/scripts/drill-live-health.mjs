#!/usr/bin/env node
/**
 * #66 只读健康快照演练 CLI（`npm run drill:live-health`）。
 *
 * 本脚本交付的是**只读路径**的断网 / 恢复演练证据：
 *
 * - 只用本地合成数据（`dist/main/live-health-fixture.js`），**不联网、不读真实凭证、
 *   不调用任何交易所写接口**；
 * - 临时 SQLite 只读不写：六个业务表与 `audit_events` 行数 0 → 0，跑完删除临时库；
 * - 证据落 `output/issue-66/logs/`，快照 / 告警 / 日志 / 证据对凭证 canary **零出现**。
 *
 * 固定十场景（契约 v1 §10）：
 * 1. 一致且新鲜；2. 首次无历史；3. 读取失败（断网）；4. 数据过期；5. 观测时间无效；
 * 6. 未知条目；7. 对账未实际执行；8. 恢复重连；9. 失败不清空历史；10. 脱敏。
 *
 * 另附：事件流容量上限 100 的压力步（注入 120 条后只剩 100）。
 *
 * 用法：`node scripts/drill-live-health.mjs`（失败退出码 1，证据尽量保留）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(projectRoot, '..', '..');
const evidenceDir = path.join(repoRoot, 'output', 'issue-66', 'logs');

const { SqliteDriver, migrateUp } = await import(path.join(projectRoot, 'dist/storage/index.js'));
const { makeScope, scopeLabel, LiveHealthTracker } = await import(
  path.join(projectRoot, 'dist/trade/index.js')
);
const { LiveHealthService } = await import(path.join(projectRoot, 'dist/main/live-health-service.js'));
const {
  FakeLiveHealthSnapshotProvider,
  buildLocalLiveHealthSync,
  withSyncOverrides,
} = await import(path.join(projectRoot, 'dist/main/live-health-fixture.js'));
const { SYNTHETIC_SECRET_CANARY } = await import(path.join(projectRoot, 'dist/host/redact.js'));

const SCOPE = makeScope('live', 'acct_drill_health');

/** 六个业务表 + 审计表（本票零写入，前后都必须是 0）。 */
const BUSINESS_TABLES = [
  'positions',
  'orders',
  'order_intents',
  'fills',
  'risk_state',
  'trading_accounts',
];

const TIMES = {
  consistent: '2026-12-27T00:00:00Z',
  first: '2026-12-27T00:00:05Z',
  offline: '2026-12-27T00:00:10Z',
  stale: '2026-12-27T00:00:15Z',
  invalidTime: '2026-12-27T00:00:20Z',
  unknowns: '2026-12-27T00:00:25Z',
  incomplete: '2026-12-27T00:00:30Z',
  recovered: '2026-12-27T00:00:40Z',
  offlineAgain: '2026-12-27T00:00:45Z',
  canary: '2026-12-27T00:00:50Z',
};

const lines = [];
function say(text) {
  lines.push(text);
  process.stdout.write(`${text}\n`);
}

function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(projectRoot, 'test', 'fixtures', name), 'utf8'));
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function countRows(driver) {
  const counts = {};
  for (const table of [...BUSINESS_TABLES, 'audit_events']) {
    counts[table] = Number(driver.get(`SELECT COUNT(*) AS total FROM ${table}`).total);
  }
  return counts;
}

/** 快照结论（证据里不回显账户号明文，只带命名空间标签）。 */
function snapshotOf(snapshot) {
  return {
    scope_label: scopeLabel(SCOPE),
    mode: snapshot.mode,
    level: snapshot.level,
    consistent: snapshot.consistent,
    unknown_state: snapshot.unknown_state,
    alert_count: snapshot.alerts.length,
    green_safety_allowed: snapshot.green_safety_allowed,
    new_risk_allowed: snapshot.new_risk_allowed,
    managed: snapshot.managed,
    has_reconcile_result: snapshot.has_reconcile_result,
    last_successful_reconcile_at: snapshot.last_successful_reconcile_at,
  };
}

function alertOf(alert) {
  return {
    category: alert.category,
    diagnostic: alert.diagnostic,
    mode: alert.mode,
    occurred_at: alert.occurred_at,
    entity: alert.entity,
    detail: alert.detail,
    request_id: alert.request_id,
  };
}

/** 全场景不变式：本票永不授予新增风险、永不开启托管。 */
function assertBasics(snapshot, label) {
  assert.equal(snapshot.new_risk_allowed, false, `${label}: new_risk_allowed 必须恒为 false`);
  assert.equal(snapshot.managed, false, `${label}: managed 必须恒为 false`);
}

/** 同一次评估内告警按 (category, diagnostic, entity, occurred_at) 唯一。 */
function assertAlertUnique(alerts, label) {
  const keys = alerts.map(
    alert => `${alert.category}|${alert.diagnostic}|${alert.entity}|${alert.occurred_at}`,
  );
  assert.equal(new Set(keys).size, keys.length, `${label}: 同一次评估内告警必须唯一`);
}

function assertNoCredentialKeyName(value, label) {
  const forbidden = [
    'apikey',
    'api_key',
    'api-key',
    'secret',
    'token',
    'password',
    'passwd',
    'pwd',
    'credential',
    'authorization',
    'cookie',
    'session',
    'privatekey',
    'private_key',
    'signature',
  ];
  const lower = String(value).toLowerCase();
  for (const name of forbidden) {
    assert.ok(!lower.includes(name), `${label}: request_id 不得含凭证键名`);
  }
}

/** 按 fixture 场景装配只读端口。 */
async function providerForCase(item, now) {
  const observedAt =
    item.observed_at_mode === 'age'
      ? new Date(Date.parse(now) - Number(item.age_ms)).toISOString()
      : item.observed_at_mode === 'invalid'
        ? 'invalid-observed-at'
        : now;
  const base = await buildLocalLiveHealthSync(SCOPE, now, observedAt);
  let sync = base;
  if (Array.isArray(item.unknowns) && item.unknowns.length > 0) {
    sync = withSyncOverrides(base, {
      status: 'unknown',
      consistent: false,
      unknown_state: true,
      unknowns: item.unknowns,
    });
  } else if (item.rule_checks_evaluated === false) {
    sync = withSyncOverrides(base, { rule_checks_evaluated: false });
  }
  return new FakeLiveHealthSnapshotProvider({ now: () => now, observed_at: observedAt, sync });
}

function offlineProvider(now, message) {
  return new FakeLiveHealthSnapshotProvider({
    now: () => now,
    fail: true,
    ...(message === undefined ? {} : { failure_message: message }),
  });
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk66-drill-'));
  const dbPath = path.join(tempDir, 'drill.sqlite3');
  const driver = new SqliteDriver({ filePath: dbPath });
  const snapshots = {};
  const alerts = {};
  let tableCountsBefore = null;
  let tableCountsAfter = null;
  try {
    driver.open();
    migrateUp(driver);

    say('# drill-live-health');
    say('');
    say(`- scope: ${scopeLabel(SCOPE)}`);
    say('- mode: 只读健康快照 + 可追踪告警 + 最后成功对账时间（纯进程内存）');
    say('- 写入: 零（不落业务表、不写 audit_events、不进 IPC）');
    say('');

    tableCountsBefore = countRows(driver);

    // ---- 1. 一致且新鲜 ----
    const sharedTracker = new LiveHealthTracker(SCOPE);
    const consistentCase = fixture('live-health-consistent.json').cases[0];
    const consistentService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: await providerForCase(consistentCase, TIMES.consistent),
      now: () => TIMES.consistent,
    });
    const consistentOutcome = await consistentService.evaluate('drill-01-consistent');
    assert.equal(consistentOutcome.snapshot.level, 'healthy', '一致且新鲜必须是 healthy');
    assert.equal(consistentOutcome.snapshot.alerts.length, 0, '一致且新鲜不得有告警');
    assert.equal(consistentOutcome.snapshot.green_safety_allowed, true);
    assert.equal(consistentOutcome.snapshot.new_risk_allowed, false);
    assert.equal(consistentOutcome.snapshot.managed, false);
    assert.ok(consistentOutcome.snapshot.last_successful_reconcile_at !== null, '必须记录成功时间');
    assert.equal(consistentOutcome.snapshot.has_reconcile_result, true);
    assertBasics(consistentOutcome.snapshot, '场景 1');
    assertAlertUnique(consistentOutcome.alerts, '场景 1');
    snapshots['01_consistent_fresh'] = snapshotOf(consistentOutcome.snapshot);
    alerts['01_consistent_fresh'] = consistentOutcome.alerts.map(alertOf);
    say('## 1. 一致且新鲜');
    say(`- level: ${consistentOutcome.snapshot.level}`);
    say('- alerts: 0；green_safety_allowed: true');
    say(`- last_successful_reconcile_at: ${consistentOutcome.snapshot.last_successful_reconcile_at}`);
    say('');

    // ---- 2. 首次无历史（全新持有者，本轮非 healthy） ----
    const firstService = new LiveHealthService({
      scope: SCOPE,
      tracker: new LiveHealthTracker(SCOPE),
      provider: offlineProvider(TIMES.first),
      now: () => TIMES.first,
    });
    const firstOutcome = await firstService.evaluate('drill-02-first');
    assert.equal(firstOutcome.snapshot.last_successful_reconcile_at, null, '首次无历史不得有成功时间');
    assert.equal(firstOutcome.snapshot.has_reconcile_result, false, '首次无历史不得有对账结果');
    assert.equal(firstOutcome.snapshot.green_safety_allowed, false, '首次无历史不得给绿色安全');
    assert.equal(firstOutcome.snapshot.level, 'unknown');
    assertBasics(firstOutcome.snapshot, '场景 2');
    assertAlertUnique(firstOutcome.alerts, '场景 2');
    snapshots['02_first_without_history'] = snapshotOf(firstOutcome.snapshot);
    alerts['02_first_without_history'] = firstOutcome.alerts.map(alertOf);
    say('## 2. 首次无历史');
    say('- last_successful_reconcile_at: null；has_reconcile_result: false');
    say('- green_safety_allowed: false（缺少结果不显示绿色「安全」）');
    say('');

    // ---- 3. 读取失败（断网） ----
    const offlineService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: offlineProvider(TIMES.offline),
      now: () => TIMES.offline,
    });
    const offlineOutcome = await offlineService.evaluate('drill-03-offline');
    assert.equal(offlineOutcome.snapshot.level, 'unknown', '断网必须是 unknown');
    assert.equal(offlineOutcome.snapshot.green_safety_allowed, false);
    assert.ok(
      offlineOutcome.alerts.some(
        alert => alert.category === 'connection' && alert.diagnostic === 'query_failed',
      ),
      '断网必须产生 connection 告警（query_failed）',
    );
    assertBasics(offlineOutcome.snapshot, '场景 3');
    assertAlertUnique(offlineOutcome.alerts, '场景 3');
    snapshots['03_offline_read_failed'] = snapshotOf(offlineOutcome.snapshot);
    alerts['03_offline_read_failed'] = offlineOutcome.alerts.map(alertOf);
    say('## 3. 读取失败（断网）');
    say('- alerts: ' + offlineOutcome.alerts.map(alert => `${alert.category}/${alert.diagnostic}`).join(', '));
    say('- level: unknown；green_safety_allowed: false');
    say('');

    // ---- 4. 数据过期 ----
    const staleCase = fixture('live-health-stale.json').cases.find(
      item => item.name === 'stale_snapshot',
    );
    const staleService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: await providerForCase(staleCase, TIMES.stale),
      now: () => TIMES.stale,
    });
    const staleOutcome = await staleService.evaluate('drill-04-stale');
    assert.equal(staleOutcome.snapshot.level, 'unknown', '数据过期必须是 unknown');
    assert.ok(
      staleOutcome.alerts.some(
        alert => alert.category === 'freshness' && alert.diagnostic === 'snapshot_stale',
      ),
      '数据过期必须产生 freshness 告警（snapshot_stale）',
    );
    assertBasics(staleOutcome.snapshot, '场景 4');
    assertAlertUnique(staleOutcome.alerts, '场景 4');
    snapshots['04_stale_snapshot'] = snapshotOf(staleOutcome.snapshot);
    alerts['04_stale_snapshot'] = staleOutcome.alerts.map(alertOf);
    say('## 4. 数据过期');
    say('- alerts: ' + staleOutcome.alerts.map(alert => `${alert.category}/${alert.diagnostic}`).join(', '));
    say('- level: unknown');
    say('');

    // ---- 5. 观测时间无效 ----
    const invalidCase = fixture('live-health-stale.json').cases.find(
      item => item.name === 'invalid_observed_at',
    );
    const invalidService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: await providerForCase(invalidCase, TIMES.invalidTime),
      now: () => TIMES.invalidTime,
    });
    const invalidOutcome = await invalidService.evaluate('drill-05-invalid-time');
    assert.equal(invalidOutcome.snapshot.level, 'unknown', '观测时间无效必须是 unknown');
    assert.ok(
      invalidOutcome.alerts.some(
        alert => alert.category === 'freshness' && alert.diagnostic === 'snapshot_time_invalid',
      ),
      '观测时间无效必须产生 freshness 告警（snapshot_time_invalid）',
    );
    assertBasics(invalidOutcome.snapshot, '场景 5');
    assertAlertUnique(invalidOutcome.alerts, '场景 5');
    snapshots['05_invalid_observed_at'] = snapshotOf(invalidOutcome.snapshot);
    alerts['05_invalid_observed_at'] = invalidOutcome.alerts.map(alertOf);
    say('## 5. 观测时间无效');
    say('- alerts: ' + invalidOutcome.alerts.map(alert => `${alert.category}/${alert.diagnostic}`).join(', '));
    say('- level: unknown');
    say('');

    // ---- 6. 未知条目（一致性告警逐条） ----
    const unknownsCase = fixture('live-health-unknowns.json').cases[0];
    const unknownsService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: await providerForCase(unknownsCase, TIMES.unknowns),
      now: () => TIMES.unknowns,
    });
    const unknownsOutcome = await unknownsService.evaluate('drill-06-unknowns');
    const consistencyAlerts = unknownsOutcome.alerts.filter(alert => alert.category === 'consistency');
    assert.equal(consistencyAlerts.length, unknownsCase.unknowns.length, '一致性告警必须逐条');
    for (const [index, entry] of unknownsCase.unknowns.entries()) {
      const alert = consistencyAlerts[index];
      assert.equal(alert.diagnostic, entry.diagnostic, '一致性告警诊断标签必须沿用 #65');
      assert.equal(alert.entity, entry.entity, '一致性告警实体必须沿用 #65');
      assert.equal(alert.detail, entry.detail, '一致性告警文案必须沿用 #65');
    }
    assert.equal(unknownsOutcome.snapshot.level, 'unknown');
    assert.equal(unknownsOutcome.snapshot.green_safety_allowed, false);
    assertBasics(unknownsOutcome.snapshot, '场景 6');
    assertAlertUnique(unknownsOutcome.alerts, '场景 6');
    snapshots['06_unknown_entries'] = snapshotOf(unknownsOutcome.snapshot);
    alerts['06_unknown_entries'] = unknownsOutcome.alerts.map(alertOf);
    say('## 6. 未知条目');
    say(`- consistency 告警条数: ${consistencyAlerts.length}（与 #65 unknowns[] 条数相等）`);
    say('- 诊断 / 实体 / 文案逐条沿用 #65 同名字段');
    say('- level: unknown');
    say('');

    // ---- 7. 对账未实际执行 ----
    const incompleteCase = fixture('live-health-incomplete.json').cases[0];
    const incompleteService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: await providerForCase(incompleteCase, TIMES.incomplete),
      now: () => TIMES.incomplete,
    });
    const incompleteOutcome = await incompleteService.evaluate('drill-07-incomplete');
    assert.equal(incompleteOutcome.snapshot.level, 'unknown', '对账未执行必须是 unknown');
    assert.ok(
      incompleteOutcome.alerts.some(
        alert => alert.category === 'completeness' && alert.diagnostic === 'rule_checks_not_evaluated',
      ),
      '对账未执行必须产生 completeness 告警',
    );
    assert.equal(incompleteOutcome.snapshot.green_safety_allowed, false);
    assertBasics(incompleteOutcome.snapshot, '场景 7');
    assertAlertUnique(incompleteOutcome.alerts, '场景 7');
    snapshots['07_rule_checks_not_evaluated'] = snapshotOf(incompleteOutcome.snapshot);
    alerts['07_rule_checks_not_evaluated'] = incompleteOutcome.alerts.map(alertOf);
    say('## 7. 对账未实际执行');
    say('- alerts: ' + incompleteOutcome.alerts.map(alert => `${alert.category}/${alert.diagnostic}`).join(', '));
    say('- level: unknown');
    say('');

    // ---- 8. 恢复重连 ----
    const recoveredService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: await providerForCase(consistentCase, TIMES.recovered),
      now: () => TIMES.recovered,
    });
    const recoveredOutcome = await recoveredService.evaluate('drill-08-recovered');
    assert.equal(recoveredOutcome.snapshot.level, 'healthy', '恢复重连必须回到 healthy');
    assert.equal(recoveredOutcome.snapshot.green_safety_allowed, true);
    assert.equal(recoveredOutcome.snapshot.alerts.length, 0);
    assert.ok(
      recoveredOutcome.snapshot.last_successful_reconcile_at >= TIMES.consistent,
      '成功时间必须更新为恢复后时刻',
    );
    assert.notEqual(
      recoveredOutcome.snapshot.last_successful_reconcile_at,
      TIMES.consistent,
      '成功时间必须不等于断网前的旧值',
    );
    assertBasics(recoveredOutcome.snapshot, '场景 8');
    assertAlertUnique(recoveredOutcome.alerts, '场景 8');
    snapshots['08_recovered'] = snapshotOf(recoveredOutcome.snapshot);
    alerts['08_recovered'] = recoveredOutcome.alerts.map(alertOf);
    say('## 8. 恢复重连');
    say(`- level: ${recoveredOutcome.snapshot.level}；green_safety_allowed: true`);
    say(`- last_successful_reconcile_at: ${recoveredOutcome.snapshot.last_successful_reconcile_at}（≥ 断网前 ${TIMES.consistent}）`);
    say('');

    // ---- 9. 失败不清空历史 ----
    const offlineAgainService = new LiveHealthService({
      scope: SCOPE,
      tracker: sharedTracker,
      provider: offlineProvider(TIMES.offlineAgain),
      now: () => TIMES.offlineAgain,
    });
    const offlineAgainOutcome = await offlineAgainService.evaluate('drill-09-offline-again');
    assert.equal(
      offlineAgainOutcome.snapshot.last_successful_reconcile_at,
      TIMES.recovered,
      '断网后成功时间必须仍等于断网前的值',
    );
    assert.equal(offlineAgainOutcome.snapshot.green_safety_allowed, false, '历史成功时间 ≠ 当前安全');
    assert.equal(offlineAgainOutcome.snapshot.level, 'unknown');
    assertBasics(offlineAgainOutcome.snapshot, '场景 9');
    assertAlertUnique(offlineAgainOutcome.alerts, '场景 9');
    snapshots['09_failure_keeps_history'] = snapshotOf(offlineAgainOutcome.snapshot);
    alerts['09_failure_keeps_history'] = offlineAgainOutcome.alerts.map(alertOf);
    say('## 9. 失败不清空历史');
    say(`- last_successful_reconcile_at: ${offlineAgainOutcome.snapshot.last_successful_reconcile_at}（保留断网前值）`);
    say('- green_safety_allowed: false（历史成功时间存在 ≠ 当前安全）');
    say('');

    // ---- 10. 脱敏 ----
    const canary = SYNTHETIC_SECRET_CANARY;
    const credentialish = 'api_key=AKIAIOSFODNN7EXAMPLE';
    const canaryService = new LiveHealthService({
      scope: SCOPE,
      tracker: new LiveHealthTracker(SCOPE),
      provider: offlineProvider(TIMES.canary, `读取失败：${canary} ${credentialish}`),
      now: () => TIMES.canary,
    });
    const canaryOutcome = await canaryService.evaluate(`drill-10-${canary}`);
    const surfaces = {
      snapshot: JSON.stringify(canaryOutcome.snapshot),
      alerts: JSON.stringify(canaryOutcome.alerts),
      log_line: canaryOutcome.log_line,
    };
    for (const [name, text] of Object.entries(surfaces)) {
      assert.equal(countOccurrences(text, canary), 0, `${name} 不得出现凭证 canary`);
      assert.equal(countOccurrences(text, credentialish), 0, `${name} 不得出现凭证形态字面量`);
    }
    for (const alert of canaryOutcome.alerts) {
      assertNoCredentialKeyName(alert.request_id, '场景 10');
      assert.ok(alert.request_id.length > 0, 'request_id 不得为空');
    }
    // 阳性对照：注入文本本身确实含 canary（证明零命中不是空转）。
    const positiveControlHits = countOccurrences(
      `读取失败：${canary} ${credentialish}`,
      canary,
    );
    assert.ok(positiveControlHits >= 1, '阳性对照必须命中（证明零命中不是空转）');
    assertBasics(canaryOutcome.snapshot, '场景 10');
    snapshots['10_redaction'] = snapshotOf(canaryOutcome.snapshot);
    alerts['10_redaction'] = canaryOutcome.alerts.map(alertOf);
    say('## 10. 脱敏');
    say('- 注入：合成凭证 canary + 凭证形态字面量（只在进程内存中出现）');
    say('- 快照 / 告警 / 日志 canary 命中: 0');
    say(`- 阳性对照命中: ${positiveControlHits}（证明零命中不是空转）`);
    say('');

    // ---- 事件流容量上限 100（压力步） ----
    const pressureBase = Date.parse(TIMES.canary);
    let pressureTick = 0;
    const pressureService = new LiveHealthService({
      scope: SCOPE,
      tracker: new LiveHealthTracker(SCOPE),
      provider: offlineProvider(TIMES.canary),
      now: () => new Date(pressureBase + pressureTick * 1000).toISOString(),
    });
    for (let index = 0; index < 120; index += 1) {
      pressureTick = index + 1;
      const outcome = await pressureService.evaluate(`drill-pressure-${index + 1}`);
      assertAlertUnique(outcome.alerts, '压力步');
    }
    const pressureOutcome = await pressureService.evaluate('drill-pressure-final');
    assert.equal(pressureOutcome.history.length, 100, '事件流容量上限必须是 100（超出丢最旧）');
    say('## 附：事件流容量上限');
    say(`- 注入 120 次评估后 history 条数: ${pressureOutcome.history.length}（上限 100）`);
    say('');

    // ---- 全场景不变式汇总 ----
    for (const [name, snapshot] of Object.entries(snapshots)) {
      assert.equal(snapshot.new_risk_allowed, false, `${name}: new_risk_allowed 必须恒为 false`);
      assert.equal(snapshot.managed, false, `${name}: managed 必须恒为 false`);
    }

    tableCountsAfter = countRows(driver);
    for (const table of [...BUSINESS_TABLES, 'audit_events']) {
      assert.equal(tableCountsBefore[table], 0, `${table}: 演练前必须为 0 行`);
      assert.equal(tableCountsAfter[table], 0, `${table}: 演练后必须仍为 0 行（本票零写入）`);
    }

    say('## 全场景不变式');
    say('- new_risk_allowed: false（全部场景）');
    say('- managed: false（全部场景）');
    say('- 六个业务表与 audit_events 行数: 0 → 0');
    say('');

    // ---- 证据落盘 ----
    fs.writeFileSync(path.join(evidenceDir, 'drill-live-health.out.txt'), `${lines.join('\n')}\n`);
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-snapshots.json'),
      `${JSON.stringify(snapshots, null, 2)}\n`,
    );
    fs.writeFileSync(path.join(evidenceDir, 'drill-alerts.json'), `${JSON.stringify(alerts, null, 2)}\n`);
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-table-counts.json'),
      `${JSON.stringify({ before: tableCountsBefore, after: tableCountsAfter }, null, 2)}\n`,
    );

    // ---- 证据脱敏复核：证据文件里 canary 与凭证形态字面量零命中 ----
    const evidenceFiles = fs
      .readdirSync(evidenceDir)
      .filter(name => name.startsWith('drill-'))
      .map(name => path.join(evidenceDir, name));
    for (const file of evidenceFiles) {
      const text = fs.readFileSync(file, 'utf8');
      assert.equal(countOccurrences(text, canary), 0, `${path.basename(file)} 不得出现凭证 canary`);
      assert.equal(
        countOccurrences(text, credentialish),
        0,
        `${path.basename(file)} 不得出现凭证形态字面量`,
      );
    }

    say('## 结论');
    say('- 十个场景全部通过；事件流上限 100 生效；业务表与 audit_events 0 → 0');
    say('- 证据文件对凭证 canary 与凭证形态字面量零命中');
    process.exitCode = 0;
  } catch (error) {
    say('');
    say('## 失败');
    say(`- ${error instanceof Error ? error.message : String(error)}`);
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'drill-live-health.out.txt'), `${lines.join('\n')}\n`);
    process.exitCode = 1;
  } finally {
    try {
      driver.close();
    } catch {
      // 关闭失败不影响结论。
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
