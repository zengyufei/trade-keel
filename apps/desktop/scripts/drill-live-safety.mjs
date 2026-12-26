#!/usr/bin/env node
/**
 * #67 安全演练 CLI：密钥轮换演练 + 人工急停 / 解除 + 恢复对账 + 保护只读呈现。
 *
 * 本脚本交付的是「只读模式下的安全演练与闸门就绪件」：
 *
 * - 只用本地占位凭证与合成数据，**不联网、不读真实凭证、不调用任何交易所写接口**；
 * - 临时 SQLite 只增 `audit_events`，业务表行数不变；跑完删除临时库；
 * - 证据落 `output/issue-67/logs/`，stdout / 日志 / 证据 / 审计 payload 对
 *   A / B / stale 三份占位 profile 的全部凭证值**零出现**。
 *
 * 固定顺序（契约 §7）：
 * 1. 临时库 + 仓储 + 服务；
 * 2. 轮换演练（stale → 同步 unknown；B → 同步 consistent）+ 两条对账事件；
 * 3. 急停（increases 拒、只减风险放行）；
 * 4. 保护保留（S0/S1 深比较、端口写调用 0）；
 * 5. 解除 fail-closed（未知态、保护缺口两次拒绝）；
 * 6. 显式解除（干净报告）；
 * 7. 审计可追溯 + 业务表行数不变 + persisted:false；
 * 8. 写证据（任何凭证值零出现）。
 *
 * 用法：`node scripts/drill-live-safety.mjs`（失败退出码 1，证据尽量保留）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(projectRoot, '..', '..');
const evidenceDir = path.join(repoRoot, 'output', 'issue-67', 'logs');

const { loadCredentialVault } = await import(path.join(projectRoot, 'dist/config/credential-vault.js'));
const { FIELDS } = await import(path.join(projectRoot, 'dist/config/credential-profile.js'));
const { SqliteDriver, migrateUp } = await import(path.join(projectRoot, 'dist/storage/index.js'));
const { TradeRepository } = await import(path.join(projectRoot, 'dist/trade/repository.js'));
const { makeScope } = await import(path.join(projectRoot, 'dist/trade/index.js'));
const { runLiveSync } = await import(path.join(projectRoot, 'dist/trade/live-sync.js'));
const {
  createStaticProtectionPort,
  LiveHaltControl,
} = await import(path.join(projectRoot, 'dist/trade/live-safety.js'));
const {
  evaluateRiskGate,
} = await import(path.join(projectRoot, 'dist/trade/recovery.js'));
const {
  LiveSafetyService,
  buildDrillRecoveryReport,
} = await import(path.join(projectRoot, 'dist/main/live-safety-service.js'));
const {
  buildLocalLiveDataset,
  FakeLiveReadOnlyQueryPort,
} = await import(path.join(projectRoot, 'dist/main/live-sync-fixture.js'));

const SCOPE = makeScope('live', 'acct_drill_live');
const NOW = '2026-12-26T00:00:00Z';
const ACTOR = 'drill-operator';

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

function fixture(name) {
  return path.join(projectRoot, 'test', 'fixtures', name);
}

function readProtectionOrders() {
  const parsed = JSON.parse(fs.readFileSync(fixture('live-protection-orders.json'), 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('保护单 fixture 必须是非空数组');
  }
  return parsed;
}

function loadProfileValues(profilePath) {
  const vault = loadCredentialVault(profilePath, 'live');
  const connector = vault.forConnector('okx');
  return FIELDS.map(field => connector.read(field));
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

function auditSummary(repository) {
  return repository.listAuditEvents(SCOPE, { limit: 200 }).map(row => ({
    actor: row.actor,
    action: row.action,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    event_id: row.event_id,
    request_id: row.request_id,
    occurred_at: row.occurred_at,
    reason_code: row.reason_code,
    before_state: row.before_state,
    after_state: row.after_state,
    payload: row.payload,
  }));
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk67-drill-'));
  const dbPath = path.join(tempDir, 'drill.sqlite3');
  const driver = new SqliteDriver({ filePath: dbPath });
  let tableCountsBefore = null;
  let tableCountsAfter = null;
  try {
    driver.open();
    migrateUp(driver);
    const repository = new TradeRepository(driver, SCOPE);
    const protections = readProtectionOrders();
    const confirmedProtection = { status: 'confirmed', orders: protections };
    const port = createStaticProtectionPort(SCOPE, protections, NOW);
    const cleanReport = buildDrillRecoveryReport(SCOPE, {
      unknown_state: false,
      uncovered_quantity: '0.00000000',
      halt_flags: 'none',
    });
    // 演练前置：闸门处于 armed（急停演练要证明 armed → disarmed 的切换）。
    const halt = new LiveHaltControl(SCOPE);
    const armProposal = halt.propose(cleanReport, confirmedProtection, 'reengage');
    assert.equal(armProposal.result.ok, true);
    halt.commit(armProposal);
    assert.equal(halt.armed, true);
    const service = new LiveSafetyService({
      repository,
      protectionPort: port,
      halt,
      now: () => NOW,
    });

    say('# drill-live-safety');
    say('');
    say(`- scope: ${SCOPE.mode}:${SCOPE.account_id}`);
    say(`- occurred_at: ${NOW}`);
    say('- mode: 只读模式下的安全演练与闸门就绪件（未联网、未读真实凭证、无写接口）');
    say('');

    tableCountsBefore = countRows(driver);

    // ---- 2. 轮换演练 ----
    const rotation = await service.rotationDrill({
      actor: ACTOR,
      request_id: 'drill-rotation-001',
      occurred_at: NOW,
      before: fixture('live-credential-a.json'),
      after: fixture('live-credential-b.json'),
      stale: fixture('live-credential-stale.json'),
      profile_refs: { before: 'synthetic_a', after: 'synthetic_b', stale: 'stale' },
    });
    assert.equal(rotation.before_readable, true);
    assert.equal(rotation.after_readable, true);
    assert.equal(rotation.stale_rejected, true);
    assert.equal(rotation.active_profile_ref, 'synthetic_b');
    assert.equal(rotation.values_emitted, 0);
    say('## 2. 轮换演练');
    say('- before_readable: true');
    say('- after_readable: true');
    say('- stale_rejected: true（旧凭证失效 → 只读同步 unknown）');
    say('- active_profile_ref: synthetic_b');
    say('- values_emitted: 0');
    say(`- audit_event_id: ${rotation.audit_event_id}`);
    say('');

    const reconcileUnknown = service.recordReconcile({
      actor: ACTOR,
      request_id: 'drill-reconcile-unknown-001',
      occurred_at: NOW,
      status: 'unknown',
      reference: 'drill-rotation-001',
    });
    const reconcileConsistent = service.recordReconcile({
      actor: ACTOR,
      request_id: 'drill-reconcile-consistent-001',
      occurred_at: NOW,
      status: 'consistent',
      reference: 'drill-rotation-001',
    });
    say('- reconcile unknown event: 已写入');
    say('- reconcile consistent event: 已写入');
    say(`- reconcile event ids: ${reconcileUnknown} / ${reconcileConsistent}`);
    say('');

    // ---- 3. 急停演练 ----
    const s0 = await service.protectionSnapshot();
    assert.equal(s0.status, 'confirmed');
    const liveStopLoss = s0.orders.filter(order => order.kind === 'stop_loss' && order.state === 'live');
    assert.ok(liveStopLoss.length >= 1, 'fixture 必须含至少一条在挂 stop_loss');
    const disengage = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'drill-halt-disengage-001',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport,
      protection: s0,
    });
    assert.equal(disengage.result.ok, true);
    assert.equal(disengage.result.changed, true);
    // R2：结果快照反映切换前；审计成功后才 commit。
    assert.equal(disengage.result.snapshot.armed, true);
    assert.equal(halt.armed, false);
    const haltedSnapshot = halt.snapshot(cleanReport, s0);
    assert.equal(haltedSnapshot.armed, false);
    assert.equal(haltedSnapshot.halted, true);
    assert.equal(haltedSnapshot.new_risk_allowed, false);
    assert.equal(haltedSnapshot.new_risk_reason_code, 'risk_trading_disarmed');
    assert.equal(haltedSnapshot.protection_confirmed, true);
    const increase = evaluateRiskGate(cleanReport, 'increase_risk', false);
    assert.equal(increase.allowed, false);
    assert.equal(increase.reason_code, 'risk_trading_disarmed');
    for (const action of ['reduce_risk', 'cancel', 'protection_maintenance', 'reconcile']) {
      const decision = evaluateRiskGate(cleanReport, action, false);
      assert.equal(decision.allowed, true, `${action} 在急停后仍应放行`);
    }
    say('## 3. 人工急停');
    say('- armed: false / halted: true');
    say('- new_risk_allowed: false（reason_code=risk_trading_disarmed）');
    say('- increase_risk: 拒；reduce_risk/cancel/protection_maintenance/reconcile: 放行');
    say(`- audit_event_id: ${disengage.audit_event_id}`);
    say('');

    // ---- 4. 保护保留（只读） ----
    const s1 = await service.protectionSnapshot();
    assert.deepEqual(s1, s0);
    const portStats = port.stats;
    assert.equal(portStats.write_calls, 0, '保护端口不得有任何写调用');
    assert.equal(portStats.query_calls, 2, '应恰好两次只读查询');
    say('## 4. 保护保留（只读呈现）');
    say(`- protection_orders: ${s0.orders.length}（live stop_loss: ${liveStopLoss.length}）`);
    say('- S0 与 S1 deepEqual: true');
    say(`- 端口写调用: ${portStats.write_calls}；只读查询: ${portStats.query_calls}`);
    say('');

    // ---- 5. 解除 fail-closed ----
    const unknownReport = buildDrillRecoveryReport(SCOPE, {
      unknown_state: true,
      uncovered_quantity: '0.00000000',
      halt_flags: 'none',
    });
    const rejectedUnknown = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'drill-halt-reengage-unknown-001',
      occurred_at: NOW,
      toggle: 'reengage',
      report: unknownReport,
      protection: s1,
    });
    assert.equal(rejectedUnknown.result.ok, false);
    assert.equal(rejectedUnknown.result.reason_code, 'unknown_state_reconcile_required');
    assert.equal(rejectedUnknown.result.snapshot.armed, false);

    const gapReport = buildDrillRecoveryReport(SCOPE, {
      unknown_state: false,
      uncovered_quantity: '0.00000001',
      halt_flags: 'none',
    });
    const rejectedGap = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'drill-halt-reengage-uncovered-001',
      occurred_at: NOW,
      toggle: 'reengage',
      report: gapReport,
      protection: s1,
    });
    assert.equal(rejectedGap.result.ok, false);
    assert.equal(rejectedGap.result.reason_code, 'protection_unconfirmed');
    assert.equal(rejectedGap.result.snapshot.armed, false);
    say('## 5. 解除 fail-closed');
    say('- 未知态解除: 拒（unknown_state_reconcile_required），保持 disarmed');
    say('- 保护缺口解除: 拒（protection_unconfirmed），保持 disarmed');
    say(`- risk.reject event ids: ${rejectedUnknown.audit_event_id} / ${rejectedGap.audit_event_id}`);
    say('');

    // ---- 6. 显式解除 ----
    const cleanReengageRequest = 'drill-halt-reengage-clean-001';
    service.recordReconcile({
      actor: ACTOR,
      request_id: cleanReengageRequest,
      occurred_at: NOW,
      status: 'consistent',
      reference: cleanReengageRequest,
    });
    const reengage = await service.toggleHalt({
      actor: ACTOR,
      request_id: cleanReengageRequest,
      occurred_at: NOW,
      toggle: 'reengage',
      report: cleanReport,
      protection: s1,
    });
    assert.equal(reengage.result.ok, true);
    assert.equal(reengage.result.changed, true);
    // R2：结果快照反映切换前（disarmed）；commit 后闸门才 armed。
    assert.equal(reengage.result.snapshot.armed, false);
    assert.equal(halt.armed, true);
    const armedSnapshot = halt.snapshot(cleanReport, s1);
    assert.equal(armedSnapshot.armed, true);
    assert.equal(armedSnapshot.halted, false);
    assert.equal(armedSnapshot.new_risk_allowed, true);
    assert.equal(armedSnapshot.new_risk_reason_code, null);
    assert.equal(evaluateRiskGate(cleanReport, 'increase_risk', true).allowed, true);
    // A-10：新进程默认 disarmed，不自动恢复。
    assert.equal(new LiveHaltControl(SCOPE).armed, false);
    say('## 6. 显式解除');
    say('- changed: true / armed: true / new_risk_allowed: true');
    say(`- audit_event_id: ${reengage.audit_event_id}`);
    say('- 新进程默认 disarmed（不自动恢复）: true');
    say('');

    // ---- 6.5 保护未读 / 未确认 fail-closed（R2 / A-15） ----
    const unreadPort = {
      name: 'okx-live-unread-protection-readonly',
      writable: false,
      queryProtectionOrders: () => Promise.reject(new Error('protection read failed')),
    };
    const unreadService = new LiveSafetyService({
      repository,
      protectionPort: unreadPort,
      halt,
      now: () => NOW,
    });
    const unreadProtection = await unreadService.protectionSnapshot();
    assert.deepEqual(unreadProtection, { status: 'unread', orders: [] });
    const unreadSnapshot = halt.snapshot(cleanReport, unreadProtection);
    assert.equal(unreadSnapshot.armed, true);
    assert.equal(unreadSnapshot.protection_confirmed, false);
    assert.equal(unreadSnapshot.new_risk_allowed, false);
    assert.equal(unreadSnapshot.new_risk_reason_code, 'protection_unconfirmed');
    const unconfirmedOrders = protections.map((order, index) =>
      index === 0 ? { ...order, confirmation: 'unconfirmed' } : order,
    );
    const unconfirmedProtection = { status: 'unconfirmed', orders: unconfirmedOrders };
    const unconfirmedSnapshot = halt.snapshot(cleanReport, unconfirmedProtection);
    assert.equal(unconfirmedSnapshot.protection_confirmed, false);
    assert.equal(unconfirmedSnapshot.new_risk_allowed, false);
    assert.equal(unconfirmedSnapshot.new_risk_reason_code, 'protection_unconfirmed');
    const freshHalt = new LiveHaltControl(SCOPE);
    const unreadProposal = freshHalt.propose(cleanReport, unreadProtection, 'reengage');
    assert.equal(unreadProposal.result.ok, false);
    assert.equal(unreadProposal.result.reason_code, 'protection_unconfirmed');
    assert.equal(unreadProposal.next_armed, false);
    freshHalt.commit(unreadProposal);
    assert.equal(freshHalt.armed, false, '保护未读时不得 arm');
    say('## 6.5 保护未读 / 未确认 fail-closed');
    say('- protectionSnapshot（端口抛错）: unread（未上抛）');
    say('- armed + unread: new_risk_allowed=false（protection_unconfirmed）');
    say('- armed + unconfirmed: new_risk_allowed=false（protection_unconfirmed）');
    say('- 未读时 reengage: 拒且不 arm');
    say('');

    // ---- 7. 审计、落库与只读结论 ----
    const events = auditSummary(repository);
    assert.ok(events.length >= 8, '演练应写入至少 8 条审计事件');
    const eventIds = new Set(events.map(row => row.event_id));
    assert.equal(eventIds.size, events.length, 'event_id 必须唯一');
    for (const row of events) {
      assert.ok(row.actor.length > 0);
      assert.ok(row.request_id.length > 0);
      assert.ok(Number.isFinite(Date.parse(row.occurred_at)));
      assert.equal(row.before_state === undefined, false);
      assert.equal(row.after_state === undefined, false);
    }
    const dataset = buildLocalLiveDataset(SCOPE, NOW);
    const sync = await runLiveSync({
      scope: SCOPE,
      query: new FakeLiveReadOnlyQueryPort(dataset),
      now: NOW,
    });
    assert.equal(sync.persisted, false);
    assert.equal(sync.new_risk_allowed, false);
    tableCountsAfter = countRows(driver);
    for (const table of BUSINESS_TABLES) {
      assert.equal(tableCountsAfter[table], tableCountsBefore[table], `${table} 行数不得变化`);
    }
    assert.ok(tableCountsAfter.audit_events >= events.length);
    say('## 7. 审计与落库');
    say(`- audit_events: ${tableCountsAfter.audit_events}（event_id 唯一: true）`);
    say(`- 业务表行数: ${BUSINESS_TABLES.map(table => `${table}=${tableCountsAfter[table]}`).join(', ')}`);
    say(`- LiveSyncResult.persisted: ${sync.persisted} / new_risk_allowed: ${sync.new_risk_allowed}`);
    say('');

    // ---- 8. 证据与凭证值零出现 ----
    const profileValues = [
      ...loadProfileValues(fixture('live-credential-a.json')),
      ...loadProfileValues(fixture('live-credential-b.json')),
      ...loadProfileValues(fixture('live-credential-stale.json')),
    ];
    assert.equal(profileValues.length, 9, '三份 profile 共 9 个凭证值');
    const emissions = profileValues.map(value => ({
      length: value.length,
      stdout: countOccurrences(lines.join('\n'), value),
      audit: countOccurrences(JSON.stringify(events), value),
    }));
    for (const row of emissions) {
      assert.equal(row.stdout, 0, 'stdout 不得出现凭证值');
      assert.equal(row.audit, 0, '审计事件不得出现凭证值');
    }
    // 阳性对照：同样的检索方法必须能命中（证明零命中不是空转）。
    const controlHits = profileValues.map(value => countOccurrences(`control:${value}`, value));
    for (const hits of controlHits) assert.ok(hits > 0, '阳性对照必须命中');

    const tableCountsText = JSON.stringify(
      { before: tableCountsBefore, after: tableCountsAfter },
      null,
      2,
    );
    const emissionText = JSON.stringify(
      { profiles: 3, values: profileValues.length, stdout_zero: true, audit_zero: true, positive_control_hits: controlHits.length },
      null,
      2,
    );

    say('## 8. 凭证值零出现');
    say(`- 检索凭证值: ${profileValues.length} 个（只比较长度，不输出原值）`);
    say('- stdout 命中: 0；审计 payload 命中: 0');
    say(`- 阳性对照命中: ${controlHits.length}/${profileValues.length}`);
    say('');
    say('- conclusion: pass');

    fs.writeFileSync(
      path.join(evidenceDir, 'drill-live-safety.out.txt'),
      `${lines.join('\n')}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-audit-events.json'),
      `${JSON.stringify(events, null, 2)}\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(evidenceDir, 'drill-table-counts.json'), `${tableCountsText}\n`, 'utf8');
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-credential-scan.json'),
      `${emissionText}\n`,
      'utf8',
    );
    return 0;
  } catch (error) {
    const code = typeof error?.code === 'string' ? ` code=${error.code}` : '';
    say('');
    say(`- conclusion: fail (${error?.name ?? 'Error'}${code})`);
    say(`- detail: ${error?.message ?? 'unknown'}`);
    const stack = typeof error?.stack === 'string' ? error.stack.split('\n').slice(0, 4).join(' | ') : '';
    if (stack !== '') say(`- stack: ${stack}`);
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-live-safety.out.txt'),
      `${lines.join('\n')}\n`,
      'utf8',
    );
    return 1;
  } finally {
    try {
      driver.close();
    } catch {
      // 关闭失败不影响结论；临时库随后整目录删除。
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const exitCode = await main();
process.exit(exitCode);
