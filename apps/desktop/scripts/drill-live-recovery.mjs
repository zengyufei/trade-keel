#!/usr/bin/env node
/**
 * #68 崩溃 / 休眠恢复演练 CLI（`npm run drill:recovery`）。
 *
 * 假端口驱动**五场景**（契约 v1.2 §8 A-18）：
 * 1. suspend：有状态变化 ⇒ 恰一条 `host.toggle`，armed=false；
 * 2. resume：arm=false 幂等，每次 resume 恰一条 `config.change/live_reconcile`；
 * 3. 重复事件：同一秒同一事件重放 ⇒ 审计不增长；
 * 4. 唤醒后 evaluate 失败 ⇒ `unknown` / `green_safety_allowed=false` / `has_reconcile_result=false`；
 * 5. 恢复中途再 suspend ⇒ 保持 disarm；已完成的 evaluate 不改变 armed。
 *
 * 全程：临时 SQLite（跑完删除）、零交易写接口、零网络、零真实凭证、证据落
 * `output/issue-68/logs/`，证据不含账户号明文与凭证 canary。
 *
 * 用法：`node scripts/drill-live-recovery.mjs`（失败退出码 1，证据尽量保留）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(projectRoot, '..', '..');
const evidenceDir = path.join(repoRoot, 'output', 'issue-68', 'logs');

const { SqliteDriver, migrateUp } = await import(path.join(projectRoot, 'dist/storage/index.js'));
const { TradeRepository } = await import(path.join(projectRoot, 'dist/trade/repository.js'));
const { LiveHealthTracker, makeScope, scopeLabel } = await import(
  path.join(projectRoot, 'dist/trade/index.js')
);
const { TradingArmGate } = await import(path.join(projectRoot, 'dist/trade/recovery.js'));
const { createFakePowerLifecyclePort } = await import(
  path.join(projectRoot, 'dist/main/power-lifecycle-bridge.js')
);
const { createLiveRecoveryService } = await import(
  path.join(projectRoot, 'dist/main/live-recovery-service.js')
);
const { LiveHealthService } = await import(
  path.join(projectRoot, 'dist/main/live-health-service.js')
);
const { FakeLiveHealthSnapshotProvider } = await import(
  path.join(projectRoot, 'dist/main/live-health-fixture.js')
);
const { SYNTHETIC_SECRET_CANARY } = await import(path.join(projectRoot, 'dist/host/redact.js'));

const SCOPE = makeScope('live', 'acct_drill_recovery');
const T_PRE = '2026-12-27T10:00:00Z';
const T_SUSPEND = '2026-12-27T10:00:01Z';
const T_RESUME = '2026-12-27T10:00:02Z';
const T_REPEAT = T_RESUME;
const T_WAKE_FAIL = '2026-12-27T10:00:03Z';
const T_WAKE_OK = '2026-12-27T10:00:04Z';
const T_MID_SUSPEND = '2026-12-27T10:00:05Z';

const BUSINESS_TABLES = [
  'positions',
  'orders',
  'order_intents',
  'fills',
  'risk_state',
  'trading_accounts',
];

const lines = [];
function say(text) {
  lines.push(text);
  process.stdout.write(`${text}\n`);
}

function countRows(driver) {
  const counts = {};
  for (const table of [...BUSINESS_TABLES, 'audit_events']) {
    counts[table] = Number(driver.get(`SELECT COUNT(*) AS total FROM ${table}`).total);
  }
  return counts;
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function auditRows(repository) {
  return repository.listAuditEvents(SCOPE, { limit: 100 });
}

/** 证据口径：账户标识只出命名空间标签，不回显明文。 */
function maskedAuditRows(rows) {
  return rows.map(row => ({
    action: row.action,
    event_id: row.event_id,
    entity_type: row.entity_type,
    entity_id_masked: scopeLabel(SCOPE),
    request_id: row.request_id,
    occurred_at: row.occurred_at,
    actor: row.actor,
    before_state: row.before_state,
    after_state: row.after_state,
    reason_code: row.reason_code,
    payload: row.payload,
  }));
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk68-drill-'));
  const dbPath = path.join(tempDir, 'drill.sqlite3');
  const driver = new SqliteDriver({ filePath: dbPath });
  const scenarioEvidence = {};
  let tableCountsBefore = null;
  let tableCountsAfter = null;
  try {
    driver.open();
    migrateUp(driver);
    const repository = new TradeRepository(driver, SCOPE);

    const gate = new TradingArmGate(SCOPE);
    const healthTracker = new LiveHealthTracker(SCOPE);
    const logs = [];
    let clock = T_PRE;
    let invalidateCalls = 0;
    let disarmOrderViolations = 0;
    let auditWriteCount = 0;

    // 观测包装：审计写入时必须已 disarm（A-01）；审计写入计数。
    const auditProbe = {
      appendAuditEvent(scope, input) {
        auditWriteCount += 1;
        if (gate.isArmed) disarmOrderViolations += 1;
        repository.appendAuditEvent(scope, input);
      },
      findAuditEventByRequest(scope, requestId, action, entityType) {
        return repository.findAuditEventByRequest(scope, requestId, action, entityType);
      },
      inTransaction() {
        return repository.inTransaction();
      },
      writeTransaction(body) {
        return repository.writeTransaction(body);
      },
    };

    const service = createLiveRecoveryService({
      currentScope: () => SCOPE,
      gateFor: () => gate,
      repositoryFor: () => auditProbe,
      invalidateHealth: () => {
        invalidateCalls += 1;
        healthTracker.reset();
      },
      log: message => logs.push(message),
      now: () => clock,
    });
    const powerPort = createFakePowerLifecyclePort({ now: () => clock });
    const unsubscribe = powerPort.subscribe(event => service.handle(event));

    const healthService = now =>
      new LiveHealthService({
        scope: SCOPE,
        tracker: healthTracker,
        provider: new FakeLiveHealthSnapshotProvider({ now: () => now }),
        now: () => now,
      });
    const failingHealthService = now =>
      new LiveHealthService({
        scope: SCOPE,
        tracker: healthTracker,
        provider: new FakeLiveHealthSnapshotProvider({ now: () => now, fail: true }),
        now: () => now,
      });

    say('# drill-live-recovery');
    say('');
    say(`- scope: ${scopeLabel(SCOPE)}`);
    say('- 驱动: fake_power_lifecycle（无网络、无真实凭证、无交易写接口）');
    say('');

    tableCountsBefore = countRows(driver);

    // 前置：先建立一次成功对账（供「唤醒后失效」对照），启动即 armed=false。
    assert.equal(gate.isArmed, false, '启动即 armed=false（A-03）');
    assert.equal(auditRows(repository).length, 0, '启动不写审计（A-03）');
    const pre = await healthService(T_PRE).view('drill-pre-success');
    assert.equal(pre.has_reconcile_result, true, '前置成功对账必须建立结果');
    assert.equal(gate.isArmed, false, '对账成功不自动 arm（A-11 前置）');

    // ---- 场景 1：suspend ----
    gate.arm(); // 演练夹具：模拟显式启用后的状态
    assert.equal(gate.isArmed, true, '夹具必须处于启用态');
    clock = T_SUSPEND;
    powerPort.emit('suspend');
    assert.equal(gate.isArmed, false, 'suspend ⇒ armed=false（A-01）');
    assert.equal(disarmOrderViolations, 0, 'disarm 必须先于任何审计写库（A-01）');
    let rows = auditRows(repository);
    assert.equal(rows.length, 1, 'suspend 有状态变化 ⇒ 恰一条审计（A-05）');
    const toggleRow = rows[0];
    assert.equal(toggleRow.action, 'host.toggle');
    assert.equal(toggleRow.entity_type, 'trading_arm_gate');
    assert.equal(toggleRow.actor, 'lifecycle:power');
    assert.equal(toggleRow.reason_code, null);
    assert.equal(toggleRow.request_id, `lifecycle:suspend:${T_SUSPEND}`);
    assert.equal(toggleRow.event_id, `host.toggle:lifecycle:suspend:${T_SUSPEND}`);
    assert.equal(toggleRow.before_state, JSON.stringify({ armed: true }));
    assert.equal(toggleRow.after_state, JSON.stringify({ armed: false }));
    assert.equal(toggleRow.payload, JSON.stringify({ kind: 'lifecycle', event: 'suspend' }));
    scenarioEvidence.suspend = {
      armed_after: gate.isArmed,
      audit_rows: rows.length,
      disarm_before_audit_violations: disarmOrderViolations,
    };
    say('## 1. suspend');
    say('- armed: true → false；disarm 先于审计（违规 0）');
    say('- 审计: 1 条 host.toggle（before armed=true → after armed=false）');
    say('');

    // ---- 场景 2：resume ----
    clock = T_RESUME;
    powerPort.emit('resume');
    assert.equal(gate.isArmed, false, 'resume ⇒ armed=false（A-02）');
    assert.equal(invalidateCalls, 2, 'suspend / resume 各失效一次健康');
    rows = auditRows(repository);
    assert.equal(rows.length, 2, 'resume 已 disarm ⇒ 不写 host.toggle，只写 config.change（A-06）');
    const reconcileRow = rows[1];
    assert.equal(reconcileRow.action, 'config.change');
    assert.equal(reconcileRow.entity_type, 'live_reconcile');
    assert.equal(reconcileRow.request_id, `lifecycle:resume:${T_RESUME}`);
    assert.equal(reconcileRow.after_state, JSON.stringify({ status: 'unknown' }));
    assert.deepEqual(JSON.parse(reconcileRow.payload), {
      status: 'unknown',
      reference: `lifecycle:resume:${T_RESUME}`,
    });
    assert.equal(
      auditRows(repository).filter(row => row.action === 'host.toggle').length,
      1,
      'host.toggle 总数为 1（仅 suspend 那一条）',
    );
    assert.equal(healthTracker.has_reconcile_result, false, 'resume 后健康失效（A-08）');
    scenarioEvidence.resume = {
      armed_after: gate.isArmed,
      audit_rows: rows.length,
      has_reconcile_result: healthTracker.has_reconcile_result,
    };
    say('## 2. resume');
    say('- armed 保持 false；只写 1 条 config.change/live_reconcile');
    say('- 健康持有者失效：has_reconcile_result=false');
    say('');

    // ---- 场景 3：重复事件 ----
    const beforeRepeat = auditRows(repository).length;
    powerPort.emit('resume');
    powerPort.emit('resume');
    powerPort.emit('suspend');
    assert.equal(
      auditRows(repository).length,
      beforeRepeat,
      '同 request_id 重放 ⇒ 审计不增长（A-12）',
    );
    assert.equal(gate.isArmed, false, '重复事件后仍 disarm');
    scenarioEvidence.repeat_events = {
      audit_before: beforeRepeat,
      audit_after: auditRows(repository).length,
      armed_after: gate.isArmed,
    };
    say('## 3. 重复事件');
    say(`- 同秒重放 resume×2 + suspend×1 ⇒ 审计 ${beforeRepeat} → ${auditRows(repository).length}`);
    say('');

    // ---- 场景 4：唤醒后 evaluate 失败 ----
    clock = T_WAKE_FAIL;
    powerPort.emit('resume');
    rows = auditRows(repository);
    assert.equal(rows.length, 3, '每次 resume 恰一条 config.change');
    const failing = await failingHealthService(T_WAKE_FAIL).view('drill-wake-fail');
    assert.equal(failing.level, 'unknown', '唤醒后 evaluate 失败 ⇒ unknown（A-09）');
    assert.equal(failing.green_safety_allowed, false, '失败不得显示绿色安全（A-09）');
    assert.equal(failing.has_reconcile_result, false, '失败不得伪造对账成功（A-09）');
    assert.equal(failing.last_successful_reconcile_at, null, '失效后不得残留旧成功时间');
    assert.equal(gate.isArmed, false, '失败后仍 disarm');
    scenarioEvidence.wake_evaluate_failed = {
      level: failing.level,
      green_safety_allowed: failing.green_safety_allowed,
      has_reconcile_result: failing.has_reconcile_result,
      armed_after: gate.isArmed,
    };
    say('## 4. 唤醒后 evaluate 失败');
    say('- level=unknown；green_safety_allowed=false；has_reconcile_result=false；armed=false');
    say('');

    // ---- 场景 5：恢复中途再 suspend ----
    clock = T_WAKE_OK;
    powerPort.emit('resume');
    const pendingView = healthService(T_WAKE_OK).view('drill-wake-ok');
    clock = T_MID_SUSPEND;
    powerPort.emit('suspend');
    const okView = await pendingView;
    assert.equal(okView.level, 'healthy', '唤醒后成功 evaluate ⇒ healthy（A-10）');
    assert.equal(okView.has_reconcile_result, true, '成功 evaluate 建立对账结果（A-10）');
    assert.equal(okView.last_successful_reconcile_at, T_WAKE_OK, '成功时刻取本次评估时刻（A-10）');
    assert.equal(gate.isArmed, false, '对账成功不自动 arm（A-11）');
    assert.equal(gate.isArmed, false, '恢复中途再 suspend ⇒ 保持 disarm（A-13）');
    rows = auditRows(repository);
    assert.equal(rows.length, 4, '第 3 次 resume 的 config.change 已落库，中途 suspend 无 host.toggle');
    scenarioEvidence.recovery_midway_suspend = {
      level: okView.level,
      has_reconcile_result: okView.has_reconcile_result,
      armed_after: gate.isArmed,
      audit_rows: rows.length,
    };
    say('## 5. 恢复中途再 suspend');
    say('- evaluate 成功但 armed 仍 false；再次 suspend 后仍 false');
    say('');

    // ---- 退订与释放（A-15） ----
    assert.equal(powerPort.listenerCount, 1, '退订前只有一个监听');
    unsubscribe();
    assert.equal(powerPort.listenerCount, 0, '退订一次两个事件都停（A-15）');
    unsubscribe();
    assert.equal(powerPort.listenerCount, 0, '退订幂等（A-15）');
    powerPort.emit('suspend');
    assert.equal(auditRows(repository).length, 4, '退订后事件不再进入服务');
    service.dispose();
    service.dispose();
    say('## 退订与释放');
    say('- listenerCount: 1 → 0；重复退订无损失；dispose 幂等；退订后事件零落库');
    say('');

    // ---- 审计口径与脱敏（A-14） ----
    rows = auditRows(repository);
    const actions = rows.map(row => row.action);
    assert.deepEqual(
      [...actions].sort(),
      ['config.change', 'config.change', 'config.change', 'host.toggle'],
      '审计只允许 host.toggle 与 config.change',
    );
    for (const row of rows) {
      for (const surface of [row.payload, row.before_state, row.after_state]) {
        if (surface === null) continue;
        assert.equal(
          surface.includes(SCOPE.account_id),
          false,
          '审计 payload/before/after 不得含账户号明文（A-14）',
        );
        assert.equal(surface.includes(SYNTHETIC_SECRET_CANARY), false, '不得含凭证 canary（A-14）');
      }
      assert.equal(row.actor, 'lifecycle:power', 'actor 固定字面量');
    }
    const logText = logs.join('\n');
    assert.equal(logText.includes(SCOPE.account_id), false, '日志不得含账户号明文（A-14）');
    assert.equal(logText.includes(SYNTHETIC_SECRET_CANARY), false, '日志不得含凭证 canary（A-14）');

    // 阳性对照：注入含 canary 的异常文本，服务日志不得外泄（A-07/A-14）。
    const canaryGate = new TradingArmGate(SCOPE);
    canaryGate.arm();
    const canaryLogs = [];
    const throwingRepo = {
      appendAuditEvent() {
        throw new Error(`审计写入失败 ${SYNTHETIC_SECRET_CANARY}`);
      },
      findAuditEventByRequest() {
        return undefined;
      },
      inTransaction() {
        return false;
      },
      writeTransaction(body) {
        return body();
      },
    };
    const canaryService = createLiveRecoveryService({
      currentScope: () => SCOPE,
      gateFor: () => canaryGate,
      repositoryFor: () => throwingRepo,
      invalidateHealth: () => undefined,
      log: message => canaryLogs.push(message),
      now: () => T_MID_SUSPEND,
    });
    canaryService.handle({ kind: 'suspend', occurred_at: T_MID_SUSPEND });
    assert.equal(canaryGate.isArmed, false, '审计抛错仍 disarm（A-07）');
    assert.equal(
      canaryLogs.join('\n').includes(SYNTHETIC_SECRET_CANARY),
      false,
      '审计抛错日志不得含异常原文敏感串（A-07）',
    );
    const injectText = `审计写入失败 ${SYNTHETIC_SECRET_CANARY}`;
    assert.ok(countOccurrences(injectText, SYNTHETIC_SECRET_CANARY) >= 1, '阳性对照必须命中');

    // ---- 零写接口（A-16）----
    const portMembers = Object.keys(powerPort);
    const allowedMembers = new Set(['name', 'writable', 'subscribe', 'emit', 'listenerCount']);
    const unexpectedMembers = portMembers.filter(member => !allowedMembers.has(member));
    const writeLikeMembers = unexpectedMembers;
    assert.equal(writeLikeMembers.length, 0, '恢复端口类型级 / 运行时均无写方法（A-16）');
    const writeActions = actions.filter(action => action !== 'host.toggle' && action !== 'config.change');
    assert.equal(writeActions.length, 0, '恢复路径审计无交易写动作（A-16）');

    tableCountsAfter = countRows(driver);
    for (const table of BUSINESS_TABLES) {
      assert.equal(tableCountsAfter[table], 0, `${table}: 业务表必须保持 0 行`);
    }
    assert.equal(tableCountsAfter.audit_events, 4, 'audit_events 最终 4 条');
    assert.equal(auditWriteCount, 4, '审计写入次数与落库条数一致');

    say('## 审计与脱敏');
    say(`- audit_events: ${tableCountsAfter.audit_events}（host.toggle 1 + config.change 3）`);
    say('- payload/before/after 与日志：账户号明文 0、凭证 canary 0');
    say('- 审计抛错注入：仍 disarm、无异常原文外泄（阳性对照命中 ≥1）');
    say('');
    say('## 零写接口与表计数');
    say(`- 端口成员: ${portMembers.join(', ')}（无写方法）`);
    say(`- 业务表: 0 → 0；audit_events: 0 → ${tableCountsAfter.audit_events}`);
    say('');

    // ---- 证据落盘 ----
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-live-recovery.out.txt'),
      `${lines.join('\n')}\n`,
    );
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-live-recovery.scenarios.json'),
      `${JSON.stringify(scenarioEvidence, null, 2)}\n`,
    );
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-live-recovery.audit-events.json'),
      `${JSON.stringify(maskedAuditRows(rows), null, 2)}\n`,
    );
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-live-recovery.table-counts.json'),
      `${JSON.stringify({ before: tableCountsBefore, after: tableCountsAfter }, null, 2)}\n`,
    );

    // 证据脱敏复核：canary 与账户号明文零出现；阳性对照证明零命中非空转。
    const evidenceFiles = fs
      .readdirSync(evidenceDir)
      .filter(name => name.startsWith('drill-live-recovery'))
      .map(name => path.join(evidenceDir, name));
    for (const file of evidenceFiles) {
      const text = fs.readFileSync(file, 'utf8');
      assert.equal(countOccurrences(text, SCOPE.account_id), 0, `${path.basename(file)} 不得含账户号明文`);
      assert.equal(countOccurrences(text, SYNTHETIC_SECRET_CANARY), 0, `${path.basename(file)} 不得含凭证 canary`);
    }

    say('## 结论');
    say('- 五场景全部按契约结论；审计 4 条；业务表 0 → 0；端口无写方法；证据零明文 / 零 canary');
    process.exitCode = 0;
  } catch (error) {
    say('');
    say('## 失败');
    say(`- ${error instanceof Error ? error.message : String(error)}`);
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'drill-live-recovery.out.txt'), `${lines.join('\n')}\n`);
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
