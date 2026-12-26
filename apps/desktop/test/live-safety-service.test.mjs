/**
 * #67 主进程编排验收：审计事件口径、request_id 幂等、脱敏与 fail-closed。
 *
 * 覆盖契约 §8 的 A-01（无新增能力面）、A-05、A-06、A-09、A-10、A-11、A-12（脱敏）
 * 与 §6 的审计硬约束。全部为本地临时 SQLite + 合成数据：无网络、无真实凭证、无写接口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { makeScope } from '../dist/trade/index.js';
import { TradeRepository } from '../dist/trade/repository.js';
import { createStaticProtectionPort, LiveHaltControl } from '../dist/trade/live-safety.js';
import {
  LiveSafetyService,
  buildDrillRecoveryReport,
} from '../dist/main/live-safety-service.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = makeScope('live', 'acct_live_service');
const NOW = '2026-12-26T00:00:00Z';
const ACTOR = 'svc-operator';

const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function protectionOrders() {
  return JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'test', 'fixtures', 'live-protection-orders.json'), 'utf8'),
  );
}

function openScope(scope = SCOPE) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk67-service-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const repository = new TradeRepository(driver, scope);
  return { driver, repository };
}

function serviceFor({ repository, protectionPort, halt, now = () => NOW }) {
  return new LiveSafetyService({ repository, protectionPort, halt, now });
}

const BUSINESS_TABLES = [
  'positions',
  'orders',
  'order_intents',
  'fills',
  'risk_state',
  'trading_accounts',
];

function countRows(driver) {
  const counts = {};
  for (const table of [...BUSINESS_TABLES, 'audit_events']) {
    counts[table] = Number(driver.get(`SELECT COUNT(*) AS total FROM ${table}`).total);
  }
  return counts;
}

/** 端口成功且全部已确认的保护报告。 */
function confirmedProtection(orders = protectionOrders()) {
  return { status: 'confirmed', orders };
}

/** 端口成功但存在未确认保护单。 */
function unconfirmedProtection() {
  return {
    status: 'unconfirmed',
    orders: [
      { ...protectionOrders()[0], confirmation: 'unconfirmed' },
      ...protectionOrders().slice(1),
    ],
  };
}

/** 保护未读到（端口失败 / 返回未知）。 */
function unreadProtection() {
  return { status: 'unread', orders: [] };
}

/** 演练前置：闸门处于 armed，才能证明急停把它切到 disarmed。 */
function armedHalt() {
  const halt = new LiveHaltControl(SCOPE);
  const proposal = halt.propose(cleanReport(), confirmedProtection(), 'reengage');
  assert.equal(proposal.result.ok, true);
  halt.commit(proposal);
  assert.equal(halt.armed, true);
  return halt;
}

function events(repository) {
  return repository.listAuditEvents(SCOPE, { limit: 200 });
}

function cleanReport() {
  return buildDrillRecoveryReport(SCOPE, {
    unknown_state: false,
    uncovered_quantity: '0.00000000',
    halt_flags: 'none',
  });
}

test('A-05/A-11 急停写 host.toggle 事件且字段齐全', async () => {
  const { driver, repository } = openScope();
  try {
    const halt = armedHalt();
    const service = serviceFor({ repository, halt });
    const result = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-disengage-1',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    assert.equal(result.result.ok, true);
    assert.equal(result.result.changed, true);
    // R2：结果快照反映切换前；闸门在审计成功后才 commit。
    assert.equal(result.result.snapshot.armed, true);
    assert.equal(halt.armed, false, '审计成功后闸门必须 disarmed');
    const after = halt.snapshot(cleanReport(), confirmedProtection());
    assert.equal(after.armed, false);
    assert.equal(after.new_risk_allowed, false);
    assert.equal(after.new_risk_reason_code, 'risk_trading_disarmed');
    assert.equal(result.audit_event_id, 'host.toggle:svc-disengage-1');
    const rows = events(repository);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.action, 'host.toggle');
    assert.equal(row.entity_type, 'trading_arm_gate');
    assert.equal(row.entity_id, `${SCOPE.mode}:${SCOPE.account_id}`);
    assert.equal(row.event_id, 'host.toggle:svc-disengage-1');
    assert.equal(row.request_id, 'svc-disengage-1');
    assert.equal(row.actor, ACTOR);
    assert.equal(row.occurred_at, NOW);
    assert.equal(row.reason_code, null);
    assert.equal(row.before_state, JSON.stringify({ armed: true }));
    assert.equal(row.after_state, JSON.stringify({ armed: false }));
    assert.deepEqual(JSON.parse(row.payload), { kind: 'manual_halt', toggle: 'disengage' });
    driver.close();
  } finally {
    // 临时目录在 test.after 统一删除。
  }
});

test('A-06 同一 request_id 重放返回首次结果且不重复落库', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, halt: armedHalt() });
    const input = {
      actor: ACTOR,
      request_id: 'svc-replay-1',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    };
    const first = await service.toggleHalt(input);
    const again = await service.toggleHalt(input);
    assert.equal(again.audit_event_id, first.audit_event_id);
    assert.equal(again.result.ok, true);
    assert.equal(again.result.changed, false);
    assert.equal(again.result.snapshot.armed, false);
    assert.equal(events(repository).length, 1);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-06 不同 request_id 重复急停且已 disarmed 时不新增事件', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, halt: armedHalt() });
    await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-disengage-2a',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    const second = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-disengage-2b',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    assert.equal(second.result.ok, true);
    assert.equal(second.result.changed, false);
    assert.equal(second.audit_event_id, '');
    assert.equal(events(repository).length, 1);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-09 未知态解除写 risk.reject 且保持 disarmed', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository });
    await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-disengage-3',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    const rejected = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-reengage-unknown-1',
      occurred_at: NOW,
      toggle: 'reengage',
      report: buildDrillRecoveryReport(SCOPE, { unknown_state: true, halt_flags: 'none' }),
      protection: confirmedProtection(),
    });
    assert.equal(rejected.result.ok, false);
    assert.equal(rejected.result.reason_code, 'unknown_state_reconcile_required');
    assert.equal(rejected.result.snapshot.armed, false);
    assert.equal(rejected.audit_event_id, 'risk.reject:halt:svc-reengage-unknown-1');
    const reject = events(repository).find(row => row.event_id === rejected.audit_event_id);
    assert.ok(reject);
    assert.equal(reject.action, 'risk.reject');
    assert.equal(reject.entity_type, 'trading_arm_gate');
    assert.equal(reject.reason_code, 'unknown_state_reconcile_required');
    assert.equal(reject.before_state, null);
    assert.equal(reject.after_state, null);
    assert.deepEqual(JSON.parse(reject.payload), { kind: 'manual_halt', toggle: 'reengage' });
    driver.close();
  } finally {
    // no-op
  }
});

test('A-09 保护缺口解除写 risk.reject（protection_unconfirmed）', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository });
    await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-disengage-4',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    const rejected = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-reengage-gap-1',
      occurred_at: NOW,
      toggle: 'reengage',
      report: buildDrillRecoveryReport(SCOPE, {
        unknown_state: false,
        uncovered_quantity: '0.00000001',
        halt_flags: 'none',
      }),
      protection: confirmedProtection(),
    });
    assert.equal(rejected.result.ok, false);
    assert.equal(rejected.result.reason_code, 'protection_unconfirmed');
    assert.equal(rejected.result.snapshot.armed, false);
    const reject = events(repository).find(row => row.event_id === rejected.audit_event_id);
    assert.equal(reject.reason_code, 'protection_unconfirmed');
    driver.close();
  } finally {
    // no-op
  }
});

test('A-10 干净报告显式解除写 host.toggle（带 reconcile_reference）', async () => {
  const { driver, repository } = openScope();
  try {
    const halt = new LiveHaltControl(SCOPE);
    const service = serviceFor({ repository, halt });
    await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-disengage-5',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    const requestId = 'svc-reengage-clean-1';
    service.recordReconcile({
      actor: ACTOR,
      request_id: requestId,
      occurred_at: NOW,
      status: 'consistent',
      reference: requestId,
    });
    const reengaged = await service.toggleHalt({
      actor: ACTOR,
      request_id: requestId,
      occurred_at: NOW,
      toggle: 'reengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    assert.equal(reengaged.result.ok, true);
    assert.equal(reengaged.result.changed, true);
    // R2：结果快照反映切换前（disarmed）；commit 后闸门才 armed。
    assert.equal(reengaged.result.snapshot.armed, false);
    assert.equal(halt.armed, true, '审计成功后闸门必须 armed');
    const after = halt.snapshot(cleanReport(), confirmedProtection());
    assert.equal(after.new_risk_allowed, true);
    assert.equal(after.new_risk_reason_code, null);
    const row = events(repository).find(event => event.event_id === reengaged.audit_event_id);
    assert.equal(row.action, 'host.toggle');
    assert.equal(row.before_state, JSON.stringify({ armed: false }));
    assert.equal(row.after_state, JSON.stringify({ armed: true }));
    assert.deepEqual(JSON.parse(row.payload), {
      kind: 'manual_halt',
      toggle: 'reengage',
      reconcile_reference: requestId,
    });
    driver.close();
  } finally {
    // no-op
  }
});

test('A-11 对账事件口径与 request_id 幂等', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository });
    const unknownId = service.recordReconcile({
      actor: ACTOR,
      request_id: 'svc-reconcile-unknown-1',
      occurred_at: NOW,
      status: 'unknown',
      reference: 'svc-evidence-ref-1',
    });
    const consistentId = service.recordReconcile({
      actor: ACTOR,
      request_id: 'svc-reconcile-consistent-1',
      occurred_at: NOW,
      status: 'consistent',
      reference: 'svc-evidence-ref-2',
    });
    assert.equal(unknownId, 'config.change:reconcile:svc-reconcile-unknown-1');
    assert.equal(consistentId, 'config.change:reconcile:svc-reconcile-consistent-1');
    assert.notEqual(unknownId, consistentId);
    const rows = events(repository);
    assert.equal(rows.length, 2);
    const unknownRow = rows.find(row => row.event_id === unknownId);
    assert.equal(unknownRow.action, 'config.change');
    assert.equal(unknownRow.entity_type, 'live_reconcile');
    assert.equal(unknownRow.entity_id, `${SCOPE.mode}:${SCOPE.account_id}`);
    assert.equal(unknownRow.before_state, JSON.stringify({ status: null }));
    assert.equal(unknownRow.after_state, JSON.stringify({ status: 'unknown' }));
    assert.deepEqual(JSON.parse(unknownRow.payload), {
      status: 'unknown',
      reference: 'svc-evidence-ref-1',
    });
    const replay = service.recordReconcile({
      actor: ACTOR,
      request_id: 'svc-reconcile-unknown-1',
      occurred_at: NOW,
      status: 'unknown',
      reference: 'svc-evidence-ref-1',
    });
    assert.equal(replay, unknownId);
    assert.equal(events(repository).length, 2);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-12 审计 payload 与前后状态不含账户号明文与凭证值', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, halt: armedHalt() });
    await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-redact-1',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    service.recordReconcile({
      actor: ACTOR,
      request_id: 'svc-redact-2',
      occurred_at: NOW,
      status: 'unknown',
      reference: 'svc-evidence-ref-3',
    });
    for (const row of events(repository)) {
      for (const text of [row.payload, row.before_state, row.after_state]) {
        assert.equal(text.includes(SCOPE.account_id), false, '审计不得出现账户号明文');
        assert.equal(text.includes('SYNTHETIC_ONLY'), false, '审计不得出现凭证值');
      }
    }
    driver.close();
  } finally {
    // no-op
  }
});

test('上下文非法时拒绝且不写任何事件', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository });
    for (const bad of [
      { actor: 'bad actor', request_id: 'svc-bad-1', occurred_at: NOW },
      { actor: ACTOR, request_id: 'bad/request', occurred_at: NOW },
      { actor: ACTOR, request_id: 'svc-bad-2', occurred_at: 'not-a-time' },
    ]) {
      await assert.rejects(
        () =>
          service.toggleHalt({
            ...bad,
            toggle: 'disengage',
            report: cleanReport(),
            protection: confirmedProtection(),
          }),
        error => error?.code === 'trade_invalid_argument',
      );
    }
    assert.throws(
      () =>
        service.recordReconcile({
          actor: ACTOR,
          request_id: 'svc-bad-3',
          occurred_at: NOW,
          status: 'consistent',
          reference: 'bad reference',
        }),
      error => error?.code === 'trade_invalid_argument',
    );
    assert.equal(events(repository).length, 0);
    driver.close();
  } finally {
    // no-op
  }
});

test('服务只接受实盘命名空间，且保护快照缺省为空', async () => {
  const { driver, repository } = openScope(makeScope('demo', 'acct_demo_service'));
  try {
    assert.throws(
      () => new LiveSafetyService({ repository }),
      error => error?.code === 'trade_invalid_argument',
    );
    driver.close();
  } finally {
    // no-op
  }

  const live = openScope();
  try {
    const service = serviceFor({ repository: live.repository });
    assert.deepEqual(await service.protectionSnapshot(), { status: 'unread', orders: [] });
    const port = createStaticProtectionPort(SCOPE, protectionOrders(), NOW);
    const withPort = serviceFor({ repository: live.repository, protectionPort: port });
    const snapshot = await withPort.protectionSnapshot();
    assert.equal(snapshot.status, 'confirmed');
    assert.equal(snapshot.orders.length, protectionOrders().length);
    assert.equal(port.stats.write_calls, 0);
    assert.equal(port.stats.query_calls, 1);
    live.driver.close();
  } finally {
    // no-op
  }
});

test('A-15 端口抛错 / 返回未知时保护快照为 unread 且不上抛', async () => {
  const { driver, repository } = openScope();
  try {
    const throwingPort = {
      name: 'throwing-protection-port',
      writable: false,
      queryProtectionOrders: () => Promise.reject(new Error('read failed')),
    };
    const failing = new LiveSafetyService({ repository, protectionPort: throwingPort });
    const unread = await failing.protectionSnapshot();
    assert.deepEqual(unread, { status: 'unread', orders: [] });

    const malformedPort = {
      name: 'malformed-protection-port',
      writable: false,
      queryProtectionOrders: () => Promise.resolve({ mode: SCOPE.mode, entities: 'nope' }),
    };
    const malformed = new LiveSafetyService({ repository, protectionPort: malformedPort });
    assert.deepEqual(await malformed.protectionSnapshot(), { status: 'unread', orders: [] });

    const unconfirmedOrders = unconfirmedProtection().orders;
    const unconfirmedPort = createStaticProtectionPort(SCOPE, unconfirmedOrders, NOW);
    const unconfirmed = new LiveSafetyService({ repository, protectionPort: unconfirmedPort });
    const report = await unconfirmed.protectionSnapshot();
    assert.equal(report.status, 'unconfirmed');
    assert.equal(report.orders.length, unconfirmedOrders.length);
    assert.equal(unconfirmedPort.stats.write_calls, 0);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-15 armed + clean 报告时保护未读 / 未确认一律拒新增风险', () => {
  const halt = armedHalt();
  const report = cleanReport();
  const unread = halt.snapshot(report, unreadProtection());
  assert.equal(unread.armed, true);
  assert.equal(unread.new_risk_allowed, false);
  assert.equal(unread.new_risk_reason_code, 'protection_unconfirmed');
  assert.equal(unread.protection_confirmed, false);
  const unconfirmed = halt.snapshot(report, unconfirmedProtection());
  assert.equal(unconfirmed.armed, true);
  assert.equal(unconfirmed.new_risk_allowed, false);
  assert.equal(unconfirmed.new_risk_reason_code, 'protection_unconfirmed');
  assert.equal(unconfirmed.protection_confirmed, false);
});

test('A-15 保护未读 / 未确认时 reengage 被拒、写 risk.reject 且不 arm', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository });
    for (const [index, protection] of [unreadProtection(), unconfirmedProtection()].entries()) {
      const rejected = await service.toggleHalt({
        actor: ACTOR,
        request_id: `svc-reengage-protection-${index}`,
        occurred_at: NOW,
        toggle: 'reengage',
        report: cleanReport(),
        protection,
      });
      assert.equal(rejected.result.ok, false);
      assert.equal(rejected.result.reason_code, 'protection_unconfirmed');
      assert.equal(rejected.result.snapshot.armed, false);
      assert.equal(rejected.result.snapshot.protection_confirmed, false);
      const row = events(repository).find(event => event.event_id === rejected.audit_event_id);
      assert.ok(row);
      assert.equal(row.action, 'risk.reject');
      assert.equal(row.reason_code, 'protection_unconfirmed');
    }
    driver.close();
  } finally {
    // no-op
  }
});

test('A-16 审计失败时 disengage 不改闸门且零新增事件', async () => {
  const { driver, repository } = openScope();
  try {
    const halt = armedHalt();
    const service = serviceFor({ repository, halt });
    const original = repository.appendAuditEvent.bind(repository);
    repository.appendAuditEvent = () => {
      throw new Error('audit write failed');
    };
    try {
      await assert.rejects(
        () =>
          service.toggleHalt({
            actor: ACTOR,
            request_id: 'svc-audit-fail-disengage',
            occurred_at: NOW,
            toggle: 'disengage',
            report: cleanReport(),
            protection: confirmedProtection(),
          }),
        /audit write failed/,
      );
    } finally {
      repository.appendAuditEvent = original;
    }
    assert.equal(halt.armed, true, '审计失败不得改变闸门（保持 armed）');
    assert.equal(events(repository).length, 0, '审计失败不得留下任何事件');
    driver.close();
  } finally {
    // no-op
  }
});

test('A-16 审计失败时 reengage 不改闸门且零新增事件', async () => {
  const { driver, repository } = openScope();
  try {
    const halt = new LiveHaltControl(SCOPE);
    const service = serviceFor({ repository, halt });
    const blank = await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-audit-fail-blank',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    assert.equal(blank.result.changed, false);
    assert.equal(events(repository).length, 0);
    assert.equal(halt.armed, false);

    const original = repository.appendAuditEvent.bind(repository);
    repository.appendAuditEvent = () => {
      throw new Error('audit write failed');
    };
    try {
      await assert.rejects(
        () =>
          service.toggleHalt({
            actor: ACTOR,
            request_id: 'svc-audit-fail-reengage',
            occurred_at: NOW,
            toggle: 'reengage',
            report: cleanReport(),
            protection: confirmedProtection(),
          }),
        /audit write failed/,
      );
    } finally {
      repository.appendAuditEvent = original;
    }
    assert.equal(halt.armed, false, '审计失败不得改变闸门（保持 disarmed）');
    assert.equal(events(repository).length, 0, '审计失败不得留下任何事件');
    driver.close();
  } finally {
    // no-op
  }
});

test('toggleHalt 拒绝非法保护报告', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository });
    for (const protection of [
      { status: 'confirmed', orders: 'not-an-array' },
      { status: 'unknown', orders: [] },
    ]) {
      await assert.rejects(
        () =>
          service.toggleHalt({
            actor: ACTOR,
            request_id: 'svc-bad-protection',
            occurred_at: NOW,
            toggle: 'disengage',
            report: cleanReport(),
            protection,
          }),
        error => error?.code === 'trade_invalid_argument',
      );
    }
    assert.equal(events(repository).length, 0);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-13（服务层）只增 audit_events，六个业务表行数不变', async () => {
  const { driver, repository } = openScope();
  try {
    const before = countRows(driver);
    const service = serviceFor({ repository, halt: armedHalt() });
    await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-rows-disengage-1',
      occurred_at: NOW,
      toggle: 'disengage',
      report: cleanReport(),
      protection: confirmedProtection(),
    });
    await service.toggleHalt({
      actor: ACTOR,
      request_id: 'svc-rows-reengage-1',
      occurred_at: NOW,
      toggle: 'reengage',
      report: buildDrillRecoveryReport(SCOPE, { unknown_state: true, halt_flags: 'none' }),
      protection: confirmedProtection(),
    });
    service.recordReconcile({
      actor: ACTOR,
      request_id: 'svc-rows-reconcile-1',
      occurred_at: NOW,
      status: 'unknown',
      reference: 'svc-rows-ref-1',
    });
    const after = countRows(driver);
    for (const table of BUSINESS_TABLES) {
      assert.equal(after[table], before[table], `${table} 行数不得变化`);
    }
    assert.ok(after.audit_events >= 3, '审计事件应只增不减');
    assert.equal(after.audit_events, before.audit_events + 3);
    driver.close();
  } finally {
    // 临时目录统一清理。
  }
});
