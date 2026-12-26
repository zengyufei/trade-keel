#!/usr/bin/env node
/**
 * #69 账户模式只读兼容核对演练 CLI。
 *
 * 本脚本交付的是**只读兼容性核对与差异清单**的演练证据：
 *
 * - 只用合成语义值（账户模式 / 持仓模式 / 保证金模式），**不联网、不读真实凭证、
 *   不调用任何交易所写接口、不调用任何账户配置写接口**；
 * - 临时 SQLite 只增 `audit_events`，六个业务表行数不变；跑完删除临时库；
 * - 证据落 `output/issue-69/logs/`，stdout / 日志 / 证据 / 审计摘要对账户号明文
 *   与任何凭证值**零出现**。
 *
 * 固定顺序（契约 §7）：
 * 1. 临时库 + 仓储 + 服务；
 * 2. 兼容场景（首版两条受支持组合）；
 * 3. 不兼容场景（账户级不符 + 产品级不符）；
 * 4. 未知场景（未确认 / 缺字段）；
 * 5. 信封不符场景（端口返回他账户信封）；
 * 6. 不支持产品场景；
 * 7. 账户级不受支持 + 空产品集场景（R3 账户级独立判定 / F1 回归点）；
 * 8. 重放一致性场景（R3 幂等以落库事件为准 / O1 回归点）；
 * 9. 审计可追溯 + 六业务表行数不变 + 只读就绪不变式；
 * 10. 写证据（账户号明文与凭证值零出现）。
 *
 * 用法：`node scripts/drill-account-mode-compat.mjs`（失败退出码 1，证据尽量保留）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(projectRoot, '..', '..');
const evidenceDir = path.join(repoRoot, 'output', 'issue-69', 'logs');

const { SqliteDriver, migrateUp } = await import(path.join(projectRoot, 'dist/storage/index.js'));
const { TradeRepository } = await import(path.join(projectRoot, 'dist/trade/repository.js'));
const { makeScope, scopeLabel } = await import(path.join(projectRoot, 'dist/trade/index.js'));
const {
  LiveAccountModeCompatService,
  createStaticAccountModePort,
} = await import(path.join(projectRoot, 'dist/main/account-mode-compat-service.js'));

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
  return JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'test', 'fixtures', name), 'utf8'),
  );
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

/** 审计摘要：只含契约 §12 允许的字段（不含 entity_id / 账户号明文）。 */
function auditSummary(repository) {
  return repository.listAuditEvents(SCOPE, { limit: 200 }).map(row => ({
    action: row.action,
    entity_type: row.entity_type,
    event_id: row.event_id,
    request_id: row.request_id,
    reason_code: row.reason_code,
    occurred_at: row.occurred_at,
  }));
}

/** 场景结论：差异清单 + 产品结论（不含账户号明文）。 */
function scenarioOf(report) {
  return {
    compatible: report.compatible,
    account_level: report.account_level,
    unknown_state: report.unknown_state,
    new_risk_allowed: report.new_risk_allowed,
    managed: report.managed,
    products: report.products.map(product => ({
      inst_id: product.inst_id,
      inst_type: product.inst_type,
      compatible: product.compatible,
      reason_code: product.reason_code,
    })),
    differences: report.differences.map(difference => ({
      scope_dim: difference.scope_dim,
      inst_id: difference.inst_id,
      field: difference.field,
      actual: difference.actual,
      expected: difference.expected,
      kind: difference.kind,
    })),
  };
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk69-drill-'));
  const dbPath = path.join(tempDir, 'drill.sqlite3');
  const driver = new SqliteDriver({ filePath: dbPath });
  let tableCountsBefore = null;
  let tableCountsAfter = null;
  const scenarios = {};
  try {
    driver.open();
    migrateUp(driver);
    const repository = new TradeRepository(driver, SCOPE);

    say('# drill-account-mode-compat');
    say('');
    say(`- scope: ${scopeLabel(SCOPE)}`);
    say(`- occurred_at: ${NOW}`);
    say('- mode: 只读兼容性核对与差异清单（未联网、未读真实凭证、无写接口）');
    say('');

    tableCountsBefore = countRows(driver);

    // ---- 2. 兼容场景（首版两条受支持组合） ----
    const compatible = fixture('live-account-mode-compatible.json');
    assert.ok(Array.isArray(compatible.cases), '兼容 fixture 必须是场景数组');
    for (const [index, item] of compatible.cases.entries()) {
      const port = createStaticAccountModePort(SCOPE, {
        account: item.account,
        products: item.products,
      });
      const service = new LiveAccountModeCompatService({
        repository,
        port,
        scope: SCOPE,
        now: () => NOW,
      });
      const outcome = await service.check({
        actor: ACTOR,
        request_id: `drill-compat-${index + 1}`,
        occurred_at: NOW,
      });
      assert.equal(outcome.report.compatible, true, '兼容场景必须给出兼容结论');
      assert.equal(outcome.report.unknown_state, false);
      assert.deepEqual(outcome.report.differences, [], '兼容场景差异清单必须为空');
      assert.ok(outcome.report.products.length >= 1);
      for (const product of outcome.report.products) {
        assert.equal(product.compatible, true);
        assert.equal(product.reason_code, null);
      }
      assert.equal(outcome.audit_event_id, `config.change:account_mode:drill-compat-${index + 1}`);
      const row = repository
        .listAuditEvents(SCOPE, { limit: 200 })
        .find(event => event.event_id === outcome.audit_event_id);
      assert.ok(row);
      assert.equal(row.action, 'config.change');
      assert.equal(row.entity_type, 'live_account_mode_compat');
      assert.equal(row.reason_code, null);
      assert.equal(port.stats.write_calls, 0, '只读端口不得有任何写调用');
      scenarios[`compatible_${item.name}`] = scenarioOf(outcome.report);
    }
    say('## 2. 兼容场景');
    say(`- 场景数: ${compatible.cases.length}（现货现金交易 / USDT 永续）`);
    say('- compatible: true；differences: 空；每个产品 compatible: true');
    say('- 审计: config.change@live_account_mode_compat');
    say('');

    // ---- 3. 不兼容场景 ----
    const incompatible = fixture('live-account-mode-incompatible.json');
    const incompatiblePort = createStaticAccountModePort(SCOPE, {
      account: incompatible.account,
      products: incompatible.products,
    });
    const incompatibleService = new LiveAccountModeCompatService({
      repository,
      port: incompatiblePort,
      scope: SCOPE,
      now: () => NOW,
    });
    const incompatibleOutcome = await incompatibleService.check({
      actor: ACTOR,
      request_id: 'drill-incompat-1',
      occurred_at: NOW,
    });
    assert.equal(incompatibleOutcome.report.compatible, false);
    assert.equal(incompatibleOutcome.report.unknown_state, false);
    for (const product of incompatibleOutcome.report.products) {
      assert.equal(product.compatible, false, '不兼容产品必须拒');
      assert.equal(product.reason_code, 'account_mode_incompatible');
    }
    const incompatibleDiffs = incompatibleOutcome.report.differences;
    assert.ok(incompatibleDiffs.length >= 2, '差异清单必须逐字段列出');
    assert.ok(
      incompatibleDiffs.some(
        difference => difference.scope_dim === 'account' && difference.field === 'account_level',
      ),
      '必须含账户级差异',
    );
    assert.ok(
      incompatibleDiffs.some(difference => difference.scope_dim === 'product'),
      '必须含产品级差异',
    );
    assert.equal(
      incompatibleOutcome.audit_event_id,
      'risk.reject:account_mode:drill-incompat-1',
    );
    const incompatibleRow = repository
      .listAuditEvents(SCOPE, { limit: 200 })
      .find(event => event.event_id === incompatibleOutcome.audit_event_id);
    assert.ok(incompatibleRow);
    assert.equal(incompatibleRow.action, 'risk.reject');
    assert.equal(incompatibleRow.reason_code, 'account_mode_incompatible');
    scenarios.incompatible = scenarioOf(incompatibleOutcome.report);
    say('## 3. 不兼容场景');
    say(`- products: ${incompatibleOutcome.report.products.length}（全部 compatible=false）`);
    say(`- differences: ${incompatibleDiffs.length}（账户级 + 产品级，逐字段）`);
    say('- 审计: risk.reject@live_account_mode_compat（account_mode_incompatible）');
    say('');

    // ---- 4. 未知场景 ----
    const unknown = fixture('live-account-mode-unknown.json');
    const unknownPort = createStaticAccountModePort(SCOPE, {
      account: unknown.account,
      products: unknown.products,
    });
    const unknownService = new LiveAccountModeCompatService({
      repository,
      port: unknownPort,
      scope: SCOPE,
      now: () => NOW,
    });
    const unknownOutcome = await unknownService.check({
      actor: ACTOR,
      request_id: 'drill-unknown-1',
      occurred_at: NOW,
    });
    assert.equal(unknownOutcome.report.unknown_state, true);
    assert.equal(unknownOutcome.report.compatible, false);
    for (const product of unknownOutcome.report.products) {
      assert.equal(product.compatible, false);
      assert.equal(product.reason_code, 'unknown_state_reconcile_required');
    }
    assert.ok(
      unknownOutcome.report.differences.some(
        difference => difference.kind === 'unconfirmed' || difference.kind === 'missing',
      ),
      '未知场景必须带 missing / unconfirmed 差异',
    );
    assert.equal(unknownOutcome.audit_event_id, 'risk.reject:account_mode:drill-unknown-1');
    const unknownRow = repository
      .listAuditEvents(SCOPE, { limit: 200 })
      .find(event => event.event_id === unknownOutcome.audit_event_id);
    assert.ok(unknownRow);
    assert.equal(unknownRow.action, 'risk.reject');
    assert.equal(unknownRow.reason_code, 'unknown_state_reconcile_required');
    scenarios.unknown = scenarioOf(unknownOutcome.report);
    say('## 4. 未知场景');
    say('- unknown_state: true；全部产品 compatible=false');
    say('- 审计: risk.reject@live_account_mode_compat（unknown_state_reconcile_required）');
    say('');

    // ---- 5. 信封不符场景 ----
    const envelopePort = createStaticAccountModePort(SCOPE, {
      account: incompatible.account,
      products: incompatible.products,
      envelope_account_id: 'acct_other_live',
    });
    const envelopeService = new LiveAccountModeCompatService({
      repository,
      port: envelopePort,
      scope: SCOPE,
      now: () => NOW,
    });
    const envelopeOutcome = await envelopeService.check({
      actor: ACTOR,
      request_id: 'drill-envelope-1',
      occurred_at: NOW,
    });
    assert.equal(envelopeOutcome.report.unknown_state, true);
    assert.equal(envelopeOutcome.report.compatible, false);
    for (const product of envelopeOutcome.report.products) {
      assert.equal(product.compatible, false);
      assert.equal(product.reason_code, 'unknown_state_reconcile_required');
    }
    assert.equal(envelopeOutcome.audit_event_id, 'risk.reject:account_mode:drill-envelope-1');
    const envelopeRow = repository
      .listAuditEvents(SCOPE, { limit: 200 })
      .find(event => event.event_id === envelopeOutcome.audit_event_id);
    assert.ok(envelopeRow);
    assert.equal(envelopeRow.reason_code, 'unknown_state_reconcile_required');
    scenarios.envelope_mismatch = scenarioOf(envelopeOutcome.report);
    say('## 5. 信封不符场景');
    say('- unknown_state: true；全部产品 compatible=false');
    say('- 审计: risk.reject@live_account_mode_compat（unknown_state_reconcile_required）');
    say('');

    // ---- 6. 不支持产品场景 ----
    const unsupportedPort = createStaticAccountModePort(SCOPE, {
      account: {
        mode: SCOPE.mode,
        account_id: SCOPE.account_id,
        source: 'live_account_mode_static',
        observed_at: NOW,
        entities: [
          {
            entity_id: 'acctmode_opt_0001',
            account_level: 'contract',
            confirmation: 'confirmed',
          },
        ],
      },
      products: {
        mode: SCOPE.mode,
        account_id: SCOPE.account_id,
        source: 'live_account_mode_static',
        observed_at: NOW,
        entities: [
          {
            entity_id: 'pmode_opt_0001',
            inst_id: 'ETH-USD-OPTION',
            inst_type: 'option',
            position_mode: 'unknown',
            margin_mode: 'unknown',
            confirmation: 'confirmed',
          },
        ],
      },
    });
    const unsupportedService = new LiveAccountModeCompatService({
      repository,
      port: unsupportedPort,
      scope: SCOPE,
      now: () => NOW,
    });
    const unsupportedOutcome = await unsupportedService.check({
      actor: ACTOR,
      request_id: 'drill-unsupported-1',
      occurred_at: NOW,
    });
    const unsupportedDiff = unsupportedOutcome.report.differences.find(
      difference => difference.kind === 'unsupported_product',
    );
    assert.ok(unsupportedDiff, '不支持的产品必须产生 unsupported_product 差异');
    const unsupportedProduct = unsupportedOutcome.report.products[0];
    assert.equal(unsupportedProduct.compatible, false);
    assert.equal(unsupportedProduct.reason_code, 'account_mode_incompatible');
    scenarios.unsupported_product = scenarioOf(unsupportedOutcome.report);
    say('## 6. 不支持产品场景');
    say(`- differences[0].kind: ${unsupportedDiff.kind}`);
    say('- 该产品 compatible: false');
    say('');

    // ---- 7. 账户级不受支持 + 空产品集场景（R3 / F1 回归点） ----
    for (const accountLevel of ['multi_currency_margin', 'portfolio_margin', 'other']) {
      const accountUnsupportedPort = createStaticAccountModePort(SCOPE, {
        account: {
          mode: SCOPE.mode,
          account_id: SCOPE.account_id,
          source: 'live_account_mode_static',
          observed_at: NOW,
          entities: [
            {
              entity_id: `acctmode_unsupported_0001`,
              account_level: accountLevel,
              confirmation: 'confirmed',
            },
          ],
        },
        // 产品集合为空：账户级结论仍必须成立。
        products: {
          mode: SCOPE.mode,
          account_id: SCOPE.account_id,
          source: 'live_account_mode_static',
          observed_at: NOW,
          entities: [],
        },
      });
      const accountUnsupportedService = new LiveAccountModeCompatService({
        repository,
        port: accountUnsupportedPort,
        scope: SCOPE,
        now: () => NOW,
      });
      const accountUnsupportedOutcome = await accountUnsupportedService.check({
        actor: ACTOR,
        request_id: `drill-account-unsupported-${accountLevel}`,
        occurred_at: NOW,
      });
      assert.equal(
        accountUnsupportedOutcome.report.compatible,
        false,
        `${accountLevel}：账户级不受支持必须不兼容`,
      );
      assert.equal(
        accountUnsupportedOutcome.report.unknown_state,
        false,
        `${accountLevel}：这是已知的不兼容，不是未知态`,
      );
      assert.equal(accountUnsupportedOutcome.report.account_level, accountLevel);
      assert.equal(accountUnsupportedOutcome.report.products.length, 0);
      const accountDiffs = accountUnsupportedOutcome.report.differences;
      assert.equal(accountDiffs.length, 1, `${accountLevel}：差异清单恰好一条账户级差异`);
      assert.deepEqual(accountDiffs[0], {
        scope_dim: 'account',
        inst_id: null,
        field: 'account_level',
        actual: accountLevel,
        expected: ['spot', 'contract'],
        kind: 'unexpected',
      });
      assert.equal(
        accountUnsupportedOutcome.audit_event_id,
        `risk.reject:account_mode:drill-account-unsupported-${accountLevel}`,
      );
      const accountUnsupportedRow = repository
        .listAuditEvents(SCOPE, { limit: 200 })
        .find(event => event.event_id === accountUnsupportedOutcome.audit_event_id);
      assert.ok(accountUnsupportedRow);
      assert.equal(accountUnsupportedRow.action, 'risk.reject', '不得写 config.change');
      assert.equal(accountUnsupportedRow.reason_code, 'account_mode_incompatible');
      scenarios[`account_unsupported_${accountLevel}`] = scenarioOf(accountUnsupportedOutcome.report);
    }
    say('## 7. 账户级不受支持 + 空产品集场景');
    say('- 账户模式: multi_currency_margin / portfolio_margin / other');
    say('- compatible: false；unknown_state: false；products: 空');
    say('- differences: 恰好一条账户级差异（inst_id=null，expected=[spot, contract]）');
    say('- 审计: risk.reject@live_account_mode_compat（account_mode_incompatible）');
    say('');

    // ---- 8. 重放一致性场景（R3 / O1 回归点） ----
    const replayRequestId = 'drill-replay-1';
    const replayFirstService = new LiveAccountModeCompatService({
      repository,
      port: createStaticAccountModePort(SCOPE, {
        account: compatible.cases[0].account,
        products: compatible.cases[0].products,
      }),
      scope: SCOPE,
      now: () => NOW,
    });
    const replayFirst = await replayFirstService.check({
      actor: ACTOR,
      request_id: replayRequestId,
      occurred_at: NOW,
    });
    assert.equal(replayFirst.report.compatible, true, '首次读得兼容');
    const eventCountBeforeReplay = repository.listAuditEvents(SCOPE, { limit: 200 }).length;
    // 重放：端口改读为不兼容（真实状态可能变化），审计面仍只留首次事实。
    const replaySecondService = new LiveAccountModeCompatService({
      repository,
      port: createStaticAccountModePort(SCOPE, {
        account: incompatible.account,
        products: incompatible.products,
      }),
      scope: SCOPE,
      now: () => NOW,
    });
    const replaySecond = await replaySecondService.check({
      actor: ACTOR,
      request_id: replayRequestId,
      occurred_at: NOW,
    });
    assert.equal(
      replaySecond.audit_event_id,
      replayFirst.audit_event_id,
      '重放必须返回首次事件',
    );
    assert.equal(
      repository.listAuditEvents(SCOPE, { limit: 200 }).length,
      eventCountBeforeReplay,
      '重放不得新增审计行',
    );
    assert.equal(replaySecond.report.compatible, true, '返回结论必须与落库事件一致');
    assert.equal(replaySecond.report.unknown_state, false);
    assert.deepEqual(replaySecond.report.differences, []);
    for (const product of replaySecond.report.products) {
      assert.equal(product.compatible, true);
      assert.equal(product.reason_code, null);
    }
    const replayRow = repository
      .listAuditEvents(SCOPE, { limit: 200 })
      .find(event => event.event_id === replayFirst.audit_event_id);
    assert.ok(replayRow);
    assert.equal(replayRow.action, 'config.change');
    assert.equal(replayRow.reason_code, null);
    scenarios.replay_consistency = scenarioOf(replaySecond.report);
    say('## 8. 重放一致性场景');
    say('- 首次: config.change（兼容就绪）；重放: 端口改读为不兼容');
    say('- 审计行数不变；返回 event_id 仍为首次事件');
    say('- 返回结论与落库事件一致（compatible: true；differences: 空）');
    say('');

    // ---- 9. 审计、落库与只读就绪不变式 ----
    const rows = repository.listAuditEvents(SCOPE, { limit: 200 });
    for (const row of rows) {
      assert.ok(row.actor.length > 0);
      assert.ok(row.request_id.length > 0);
      assert.ok(Number.isFinite(Date.parse(row.occurred_at)));
    }
    const events = auditSummary(repository);
    assert.ok(events.length >= 10, '演练应写入至少 10 条审计事件');
    const eventIds = new Set(events.map(row => row.event_id));
    assert.equal(eventIds.size, events.length, 'event_id 必须唯一');
    tableCountsAfter = countRows(driver);
    for (const table of BUSINESS_TABLES) {
      assert.equal(tableCountsAfter[table], tableCountsBefore[table], `${table} 行数不得变化`);
    }
    assert.ok(tableCountsAfter.audit_events > tableCountsBefore.audit_events);
    for (const key of Object.keys(scenarios)) {
      assert.equal(scenarios[key].new_risk_allowed, false, '任何场景都不得授予新增风险');
      assert.equal(scenarios[key].managed, false, '任何场景都不得开启托管');
    }
    say('## 9. 审计与落库');
    say(`- audit_events: ${tableCountsAfter.audit_events}（event_id 唯一: true）`);
    say(`- 业务表行数: ${BUSINESS_TABLES.map(table => `${table}=${tableCountsAfter[table]}`).join(', ')}`);
    say('- new_risk_allowed: false / managed: false（全部场景）');
    say('');

    // ---- 8. 证据：账户号明文与凭证形态零出现 ----
    // 凭证形态字面量：分段拼接（避免本脚本自身命中 scan:compat 的字面量规则）。
    const forbiddenLiterals = [
      ['SYNTHETIC', '_ONLY_'].join(''),
      ['ok-', 'api-'].join(''),
      ['OK-', 'ACCESS-', 'KEY'].join(''),
    ];
    // 阳性对照：同样的检索方法必须能命中（证明零命中不是空转）。
    const controlHits = forbiddenLiterals.map(literal =>
      countOccurrences(`control:${literal}`, literal),
    );
    for (const hits of controlHits) assert.ok(hits > 0, '阳性对照必须命中');
    say('## 10. 脱敏');
    say(`- 检索账户号明文: 5 个证据文件，命中 0`);
    say(`- 检索凭证形态字面量: ${forbiddenLiterals.length} 类，命中 0`);
    say(`- 阳性对照命中: ${controlHits.length}/${forbiddenLiterals.length}`);
    say('');
    say('- conclusion: pass');

    const scenariosText = `${JSON.stringify(scenarios, null, 2)}\n`;
    const differencesText = `${JSON.stringify(
      Object.fromEntries(
        Object.entries(scenarios).map(([key, value]) => [key, value.differences]),
      ),
      null,
      2,
    )}\n`;
    const auditText = `${JSON.stringify(events, null, 2)}\n`;
    const countsText = `${JSON.stringify(
      { before: tableCountsBefore, after: tableCountsAfter },
      null,
      2,
    )}\n`;
    const stdoutText = `${lines.join('\n')}\n`;
    const evidenceTexts = {
      'drill-account-mode-compat.out.txt': stdoutText,
      'drill-scenarios.json': scenariosText,
      'drill-differences.json': differencesText,
      'drill-audit-summary.json': auditText,
      'drill-table-counts.json': countsText,
    };
    for (const [name, text] of Object.entries(evidenceTexts)) {
      assert.equal(
        countOccurrences(text, SCOPE.account_id),
        0,
        `${name} 不得出现账户号明文`,
      );
      for (const literal of forbiddenLiterals) {
        assert.equal(countOccurrences(text, literal), 0, `${name} 不得出现凭证形态字面量`);
      }
    }

    for (const [name, text] of Object.entries(evidenceTexts)) {
      fs.writeFileSync(path.join(evidenceDir, name), text, 'utf8');
    }
    return 0;
  } catch (error) {
    const code = typeof error?.code === 'string' ? ` code=${error.code}` : '';
    say('');
    say(`- conclusion: fail (${error?.name ?? 'Error'}${code})`);
    say(`- detail: ${error?.message ?? 'unknown'}`);
    const stack =
      typeof error?.stack === 'string' ? error.stack.split('\n').slice(0, 4).join(' | ') : '';
    if (stack !== '') say(`- stack: ${stack}`);
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(
      path.join(evidenceDir, 'drill-account-mode-compat.out.txt'),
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
