/**
 * #69 账户模式只读兼容核对 —— 主进程编排验收。
 *
 * 覆盖契约 §8 的 A-07（审计承载与脱敏）、A-08（幂等）、A-09（端口只读与 scope 校验）、
 * A-10（未知 / 缺项 fail closed）、A-12（零业务落库）与审计失败语义。
 *
 * 全部为本地临时 SQLite + 合成语义值：无网络、无真实凭证、无任何写接口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LiveAccountModeCompatService,
  createStaticAccountModePort,
} from '../dist/main/account-mode-compat-service.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { makeScope } from '../dist/trade/index.js';
import { TradeRepository } from '../dist/trade/repository.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = makeScope('live', 'acct_drill_live');
const NOW = '2026-12-26T00:00:00Z';
const ACTOR = 'svc-operator';

const BUSINESS_TABLES = [
  'positions',
  'orders',
  'order_intents',
  'fills',
  'risk_state',
  'trading_accounts',
];

const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(name) {
  return JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'test', 'fixtures', name), 'utf8'),
  );
}

function openScope(scope = SCOPE) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk69-service-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const repository = new TradeRepository(driver, scope);
  return { driver, repository };
}

function serviceFor({ repository, port, now = () => NOW }) {
  return new LiveAccountModeCompatService({
    repository,
    port,
    scope: SCOPE,
    now,
  });
}

function countRows(driver) {
  const counts = {};
  for (const table of [...BUSINESS_TABLES, 'audit_events']) {
    counts[table] = Number(driver.get(`SELECT COUNT(*) AS total FROM ${table}`).total);
  }
  return counts;
}

function events(repository) {
  return repository.listAuditEvents(SCOPE, { limit: 200 });
}

function portFor(name) {
  const parsed = fixture(name);
  const account = parsed.account ?? parsed.cases[0].account;
  const products = parsed.products ?? parsed.cases[0].products;
  return createStaticAccountModePort(SCOPE, { account, products });
}

function compatiblePorts() {
  const parsed = fixture('live-account-mode-compatible.json');
  return parsed.cases.map(item =>
    createStaticAccountModePort(SCOPE, {
      account: item.account,
      products: item.products,
    }),
  );
}

test('A-07 兼容结论写 config.change@live_account_mode_compat', async () => {
  const { driver, repository } = openScope();
  try {
    const ports = compatiblePorts();
    assert.equal(ports.length, 2, '兼容 fixture 覆盖首版两条受支持组合');
    for (const [index, port] of ports.entries()) {
      const service = serviceFor({ repository, port });
      const outcome = await service.check({
        actor: ACTOR,
        request_id: `svc-compat-${index}`,
        occurred_at: NOW,
      });
      assert.equal(outcome.report.compatible, true);
      assert.equal(outcome.report.unknown_state, false);
      assert.deepEqual(outcome.report.differences, []);
      assert.equal(outcome.report.new_risk_allowed, false);
      assert.equal(outcome.report.managed, false);
      assert.equal(outcome.audit_event_id, `config.change:account_mode:svc-compat-${index}`);
      const row = events(repository).find(event => event.event_id === outcome.audit_event_id);
      assert.ok(row);
      assert.equal(row.action, 'config.change');
      assert.equal(row.entity_type, 'live_account_mode_compat');
      assert.equal(row.entity_id, `${SCOPE.mode}:${SCOPE.account_id}`);
      assert.equal(row.request_id, `svc-compat-${index}`);
      assert.equal(row.actor, ACTOR);
      assert.equal(row.reason_code, null);
      assert.equal(row.before_state, null);
      const after = JSON.parse(row.after_state);
      assert.equal(after.status, 'compatible');
      assert.ok(Array.isArray(after.products));
      for (const product of after.products) {
        assert.ok(typeof product.inst_id === 'string');
        assert.equal(product.compatible, true);
      }
      const payload = JSON.parse(row.payload);
      assert.equal(payload.status, 'compatible');
      assert.deepEqual(payload.differences, []);
      assert.equal(port.stats.write_calls, 0);
    }
    driver.close();
  } finally {
    // 临时目录在 test.after 统一删除。
  }
});

test('A-07 不兼容结论写 risk.reject 且 reason_code=account_mode_incompatible', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, port: portFor('live-account-mode-incompatible.json') });
    const outcome = await service.check({
      actor: ACTOR,
      request_id: 'svc-incompat-1',
      occurred_at: NOW,
    });
    assert.equal(outcome.report.compatible, false);
    assert.equal(outcome.report.unknown_state, false);
    for (const product of outcome.report.products) {
      assert.equal(product.compatible, false);
      assert.equal(product.reason_code, 'account_mode_incompatible');
    }
    assert.equal(outcome.audit_event_id, 'risk.reject:account_mode:svc-incompat-1');
    const row = events(repository).find(event => event.event_id === outcome.audit_event_id);
    assert.ok(row);
    assert.equal(row.action, 'risk.reject');
    assert.equal(row.entity_type, 'live_account_mode_compat');
    assert.equal(row.reason_code, 'account_mode_incompatible');
    assert.equal(row.before_state, null);
    assert.equal(row.after_state, null);
    const payload = JSON.parse(row.payload);
    assert.equal(payload.status, 'incompatible');
    assert.equal(payload.products.length, 2);
    for (const product of payload.products) {
      assert.equal(product.compatible, false);
      assert.ok(typeof product.inst_id === 'string');
    }
    assert.ok(payload.differences.length >= 2, '差异清单必须逐字段列出');
    for (const difference of payload.differences) {
      assert.ok(['account', 'product'].includes(difference.scope_dim));
      assert.ok(['account_level', 'position_mode', 'margin_mode'].includes(difference.field));
      assert.ok(Array.isArray(difference.expected));
      assert.ok(
        ['missing', 'unexpected', 'unconfirmed', 'unsupported_product'].includes(difference.kind),
      );
    }
    driver.close();
  } finally {
    // no-op
  }
});

test('A-07/A-10 未知结论写 risk.reject 且 reason_code=unknown_state_reconcile_required', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, port: portFor('live-account-mode-unknown.json') });
    const outcome = await service.check({
      actor: ACTOR,
      request_id: 'svc-unknown-1',
      occurred_at: NOW,
    });
    assert.equal(outcome.report.unknown_state, true);
    assert.equal(outcome.report.compatible, false);
    for (const product of outcome.report.products) {
      assert.equal(product.compatible, false);
      assert.equal(product.reason_code, 'unknown_state_reconcile_required');
    }
    const row = events(repository).find(
      event => event.event_id === 'risk.reject:account_mode:svc-unknown-1',
    );
    assert.ok(row);
    assert.equal(row.action, 'risk.reject');
    assert.equal(row.reason_code, 'unknown_state_reconcile_required');
    assert.equal(row.before_state, null);
    assert.equal(row.after_state, null);
    assert.equal(JSON.parse(row.payload).status, 'unknown');
    driver.close();
  } finally {
    // no-op
  }
});

test('A-15 账户级不受支持时审计为 risk.reject（不得 config.change）', async () => {
  const { driver, repository } = openScope();
  try {
    const port = createStaticAccountModePort(SCOPE, {
      account: {
        mode: SCOPE.mode,
        account_id: SCOPE.account_id,
        source: 'live_account_mode_static',
        observed_at: NOW,
        entities: [
          {
            entity_id: 'acctmode_mcm_0001',
            account_level: 'multi_currency_margin',
            confirmation: 'confirmed',
          },
        ],
      },
      products: {
        mode: SCOPE.mode,
        account_id: SCOPE.account_id,
        source: 'live_account_mode_static',
        observed_at: NOW,
        entities: [],
      },
    });
    const service = serviceFor({ repository, port });
    const outcome = await service.check({
      actor: ACTOR,
      request_id: 'svc-account-unsupported-1',
      occurred_at: NOW,
    });
    assert.equal(outcome.report.compatible, false);
    assert.equal(outcome.report.unknown_state, false);
    assert.equal(outcome.report.account_level, 'multi_currency_margin');
    assert.equal(outcome.report.differences.length, 1);
    assert.deepEqual(outcome.report.differences[0], {
      scope_dim: 'account',
      inst_id: null,
      field: 'account_level',
      actual: 'multi_currency_margin',
      expected: ['spot', 'contract'],
      kind: 'unexpected',
    });
    assert.equal(outcome.audit_event_id, 'risk.reject:account_mode:svc-account-unsupported-1');
    const row = events(repository).find(
      event => event.event_id === 'risk.reject:account_mode:svc-account-unsupported-1',
    );
    assert.ok(row);
    assert.equal(row.action, 'risk.reject');
    assert.equal(row.reason_code, 'account_mode_incompatible');
    assert.equal(row.before_state, null);
    assert.equal(row.after_state, null);
    const payload = JSON.parse(row.payload);
    assert.equal(payload.status, 'incompatible');
    assert.equal(payload.account_level, 'multi_currency_margin');
    assert.equal(payload.unknown_state, false);
    assert.deepEqual(payload.products, []);
    assert.equal(payload.differences.length, 1);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-16 重放以落库事件为准：不新增审计行、返回首次 event_id、结论由落库 payload 重建', async () => {
  const { driver, repository } = openScope();
  try {
    const parsed = fixture('live-account-mode-compatible.json');
    const compatiblePort = createStaticAccountModePort(SCOPE, {
      account: parsed.cases[0].account,
      products: parsed.cases[0].products,
    });
    const input = { actor: ACTOR, request_id: 'svc-replay-consistent-1', occurred_at: NOW };
    const first = await serviceFor({ repository, port: compatiblePort }).check(input);
    assert.equal(first.report.compatible, true);
    assert.equal(first.audit_event_id, 'config.change:account_mode:svc-replay-consistent-1');
    const countAfterFirst = events(repository).length;

    // 重放：端口改读为不兼容（真实状态可能变化），审计面仍只留首次事实。
    const replay = await serviceFor({
      repository,
      port: portFor('live-account-mode-incompatible.json'),
    }).check(input);
    assert.equal(replay.audit_event_id, first.audit_event_id, '必须返回首次事件');
    assert.equal(events(repository).length, countAfterFirst, '重放不得新增审计行');
    assert.equal(replay.report.compatible, true, '返回结论必须与落库事件一致');
    assert.equal(replay.report.unknown_state, false);
    assert.equal(replay.report.account_level, 'spot');
    assert.deepEqual(replay.report.differences, []);
    assert.ok(replay.report.products.length >= 1);
    for (const product of replay.report.products) {
      assert.equal(product.compatible, true);
      assert.equal(product.reason_code, null);
    }
    assert.equal(replay.report.new_risk_allowed, false);
    assert.equal(replay.report.managed, false);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-07 审计 payload 与前后状态不含账户号明文与凭证值', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, port: portFor('live-account-mode-incompatible.json') });
    await service.check({ actor: ACTOR, request_id: 'svc-redact-1', occurred_at: NOW });
    for (const row of events(repository)) {
      for (const text of [row.payload, row.before_state, row.after_state]) {
        if (typeof text !== 'string') continue;
        assert.equal(text.includes(SCOPE.account_id), false, '审计不得出现账户号明文');
        assert.equal(text.includes('SYNTHETIC'), false, '审计不得出现凭证值');
      }
    }
    driver.close();
  } finally {
    // no-op
  }
});

test('A-08 同 request_id 重放不重复落库并返回同一 event_id', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, port: portFor('live-account-mode-incompatible.json') });
    const input = { actor: ACTOR, request_id: 'svc-replay-1', occurred_at: NOW };
    const first = await service.check(input);
    const again = await service.check(input);
    assert.equal(again.audit_event_id, first.audit_event_id);
    assert.equal(events(repository).length, 1);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-14 三份 fixture 不含真实账户信息形态', () => {
  for (const name of [
    'live-account-mode-compatible.json',
    'live-account-mode-incompatible.json',
    'live-account-mode-unknown.json',
  ]) {
    const text = fs.readFileSync(path.join(projectRoot, 'test', 'fixtures', name), 'utf8');
    assert.equal(text.includes('ok-api-'), false, `${name} 不得含 API Key 前缀`);
    assert.equal(text.includes('OK-ACCESS-KEY'), false, `${name} 不得含访问键`);
    assert.equal(text.includes('SYNTHETIC'), false, `${name} 不得含占位凭证值`);
    assert.equal(
      /passphrase\s*[:=]\s*["'][^"']+["']/.test(text),
      false,
      `${name} 不得含非空口令字段`,
    );
  }
});

test('A-09 端口非白名单成员访问计写调用并抛 trade_invalid_argument', async () => {
  const { driver, repository } = openScope();
  try {
    const port = portFor('live-account-mode-compatible.json');
    assert.throws(
      () => port.writeOperation,
      error => error?.code === 'trade_invalid_argument',
    );
    assert.equal(port.stats.write_calls, 1);
    assert.throws(
      () => {
        port.writeOperation = 1;
      },
      error => error?.code === 'trade_invalid_argument',
    );
    assert.equal(port.stats.write_calls, 2);
    assert.deepEqual(Object.keys(port).sort(), [
      'name',
      'readAccountMode',
      'readProductModes',
      'stats',
      'writable',
    ]);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-09 跨 scope 调用端口抛 trade_scope_violation', async () => {
  const { driver, repository } = openScope();
  try {
    const port = portFor('live-account-mode-compatible.json');
    await assert.rejects(
      () => port.readAccountMode(makeScope('demo', 'acct_drill_demo')),
      error => error?.code === 'trade_scope_violation',
    );
    await assert.rejects(
      () => port.readProductModes(makeScope('live', 'acct_other_live')),
      error => error?.code === 'trade_scope_violation',
    );
    assert.equal(port.stats.write_calls, 0);
    driver.close();
  } finally {
    // no-op
  }
});

test('A-09 信封 scope 不符时 fail closed（全部产品拒）', async () => {
  const { driver, repository } = openScope();
  try {
    const parsed = fixture('live-account-mode-compatible.json');
    const port = createStaticAccountModePort(SCOPE, {
      account: parsed.cases[0].account,
      products: parsed.cases[0].products,
      envelope_account_id: 'acct_other_live',
    });
    const service = serviceFor({ repository, port });
    const outcome = await service.check({
      actor: ACTOR,
      request_id: 'svc-envelope-1',
      occurred_at: NOW,
    });
    assert.equal(outcome.report.unknown_state, true);
    assert.equal(outcome.report.compatible, false);
    for (const product of outcome.report.products) {
      assert.equal(product.compatible, false);
      assert.equal(product.reason_code, 'unknown_state_reconcile_required');
    }
    const row = events(repository).find(
      event => event.event_id === 'risk.reject:account_mode:svc-envelope-1',
    );
    assert.ok(row);
    assert.equal(row.reason_code, 'unknown_state_reconcile_required');
    driver.close();
  } finally {
    // no-op
  }
});

test('A-10 端口抛错按未知处理，不得吞成兼容', async () => {
  const { driver, repository } = openScope();
  try {
    const parsed = fixture('live-account-mode-compatible.json');
    const port = createStaticAccountModePort(SCOPE, {
      account: parsed.cases[0].account,
      products: parsed.cases[0].products,
      fail: true,
    });
    const service = serviceFor({ repository, port });
    const outcome = await service.check({
      actor: ACTOR,
      request_id: 'svc-port-fail-1',
      occurred_at: NOW,
    });
    assert.equal(outcome.report.compatible, false);
    assert.equal(outcome.report.unknown_state, true);
    assert.equal(outcome.report.account_level, null);
    const row = events(repository).find(
      event => event.event_id === 'risk.reject:account_mode:svc-port-fail-1',
    );
    assert.ok(row);
    assert.equal(row.reason_code, 'unknown_state_reconcile_required');
    driver.close();
  } finally {
    // no-op
  }
});

test('A-12 只增 audit_events，六个业务表行数不变', async () => {
  const { driver, repository } = openScope();
  try {
    const before = countRows(driver);
    const service = serviceFor({ repository, port: portFor('live-account-mode-compatible.json') });
    await service.check({ actor: ACTOR, request_id: 'svc-rows-1', occurred_at: NOW });
    await service.check({
      actor: ACTOR,
      request_id: 'svc-rows-2',
      occurred_at: NOW,
    });
    const after = countRows(driver);
    for (const table of BUSINESS_TABLES) {
      assert.equal(after[table], before[table], `${table} 行数不得变化`);
    }
    assert.equal(after.audit_events, before.audit_events + 2);
    driver.close();
  } finally {
    // no-op
  }
});

test('审计写失败时抛错且零新增事件', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, port: portFor('live-account-mode-compatible.json') });
    const original = repository.appendAuditEvent.bind(repository);
    repository.appendAuditEvent = () => {
      throw new Error('audit write failed');
    };
    try {
      await assert.rejects(
        () => service.check({ actor: ACTOR, request_id: 'svc-audit-fail-1', occurred_at: NOW }),
        /audit write failed/,
      );
    } finally {
      repository.appendAuditEvent = original;
    }
    assert.equal(events(repository).length, 0);
    driver.close();
  } finally {
    // no-op
  }
});

test('上下文非法时拒绝且不写任何事件', async () => {
  const { driver, repository } = openScope();
  try {
    const service = serviceFor({ repository, port: portFor('live-account-mode-compatible.json') });
    for (const bad of [
      { actor: 'bad actor', request_id: 'svc-bad-1', occurred_at: NOW },
      { actor: ACTOR, request_id: 'bad/request', occurred_at: NOW },
      { actor: ACTOR, request_id: 'svc-bad-2', occurred_at: 'not-a-time' },
    ]) {
      await assert.rejects(
        () => service.check(bad),
        error => error?.code === 'trade_invalid_argument',
      );
    }
    assert.equal(events(repository).length, 0);
    driver.close();
  } finally {
    // no-op
  }
});

test('服务只接受实盘命名空间，且作用域必须与仓储绑定一致', async () => {
  const demo = openScope(makeScope('demo', 'acct_demo_compat'));
  try {
    assert.throws(
      () => new LiveAccountModeCompatService({ repository: demo.repository, port: portFor('live-account-mode-compatible.json'), scope: demo.repository.scope }),
      error => error?.code === 'trade_invalid_argument',
    );
    demo.driver.close();
  } finally {
    // no-op
  }

  const live = openScope();
  try {
    assert.throws(
      () =>
        new LiveAccountModeCompatService({
          repository: live.repository,
          port: portFor('live-account-mode-compatible.json'),
          scope: makeScope('live', 'acct_other_live'),
        }),
      error => error?.code === 'trade_scope_violation',
    );
    live.driver.close();
  } finally {
    // no-op
  }
});
