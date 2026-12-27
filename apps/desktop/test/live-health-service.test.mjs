/**
 * T7 实盘只读健康快照（REQ-T7-03 / #66）服务层验收测试。
 *
 * 覆盖契约 v1 §12 的服务层断言：
 * - A-03 端口读取抛错 ⇒ connection 告警（query_failed）+ unknown，异常原文不进文案；
 * - A-09 失败不清空最后成功对账时间；
 * - A-10 恢复后成功时间更新；
 * - A-12 合成凭证 canary 零命中、request_id 不含凭证键名；
 * - A-13 零写入（健康三文件无任何落库调用）；
 * - A-14 全场景永不授予新增风险、永不开启托管；
 * - A-15 端口类型级只读 + 健康三文件零写接口 / 零凭证读取 / 零落库调用；
 * - A-16 重复评估不产生重复条目。
 *
 * 全部为本地合成数据：无网络、无真实凭证、无任何写入口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { LiveHealthTracker, makeScope } from '../dist/trade/index.js';
import { TradeError } from '../dist/trade/errors.js';
import {
  LIVE_HEALTH_PORT_IS_WRITE_FREE,
  LiveHealthService,
} from '../dist/main/live-health-service.js';
import {
  FakeLiveHealthSnapshotProvider,
  buildConsistentLiveHealthInputs,
} from '../dist/main/live-health-fixture.js';
import { SYNTHETIC_SECRET_CANARY } from '../dist/host/redact.js';
import { stripComments } from '../scripts/scan-trade-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = makeScope('live', 'acct_live_health_service');
const T1 = '2026-12-27T01:00:00Z';
const T2 = '2026-12-27T01:00:10Z';
const T3 = '2026-12-27T01:00:20Z';

/** 健康三文件（领域层 + 服务层 + 合成替身）。 */
const HEALTH_FILES = [
  'src/trade/live-health.ts',
  'src/main/live-health-service.ts',
  'src/main/live-health-fixture.ts',
];

const WRITE_IDENTIFIERS =
  /\b(?:placeOrder|createOrder|cancelOrder|modifyOrder|amendOrder|ensureProtection|submitIntent|setLeverage|withdraw|transfer)\b|api\/v\d+\/(?:trade|account|asset)\b/gi;
const CREDENTIAL_READS =
  /\b(?:loadCredentialVault|forConnector|readCredential|getCredential)\b|\bprocess\s*\.\s*env\b/g;
const PERSISTENCE_CALLS =
  /\bappendAuditEvent\b|\bwriteTransaction\b|\b(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:positions|orders|fills|order_intents|risk_state|trading_accounts)\b|from\s+['"][^'"]*trade\/repository['"]/gi;

function healthSource() {
  return HEALTH_FILES.map(file =>
    stripComments(fs.readFileSync(path.join(projectRoot, file), 'utf8')),
  ).join('\n');
}

function countMatches(source, re) {
  const pattern = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let count = 0;
  let matched = pattern.exec(source);
  while (matched !== null) {
    count += 1;
    if (matched.index === pattern.lastIndex) pattern.lastIndex += 1;
    matched = pattern.exec(source);
  }
  return count;
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function serviceWith(options = {}) {
  return new LiveHealthService({
    scope: SCOPE,
    now: options.now ?? (() => T1),
    ...options,
  });
}

test('A-03 端口读取抛错 ⇒ connection 告警（query_failed）+ unknown，异常原文不进文案', async () => {
  const secretText = `连接失败 ${SYNTHETIC_SECRET_CANARY}`;
  const service = serviceWith({
    provider: new FakeLiveHealthSnapshotProvider({
      now: () => T1,
      fail: true,
      failure_message: secretText,
    }),
  });
  const outcome = await service.evaluate('live-health-service-0001');
  assert.equal(outcome.snapshot.level, 'unknown');
  assert.equal(outcome.snapshot.green_safety_allowed, false);
  assert.equal(outcome.snapshot.new_risk_allowed, false);
  assert.equal(outcome.snapshot.managed, false);
  const connection = outcome.alerts.filter(alert => alert.category === 'connection');
  assert.equal(connection.length, 1);
  assert.equal(connection[0].diagnostic, 'query_failed');
  for (const alert of outcome.alerts) {
    assert.equal(countOccurrences(alert.detail, secretText), 0, '异常原文不得出现在 detail');
    assert.equal(countOccurrences(alert.detail, SYNTHETIC_SECRET_CANARY), 0);
  }
  assert.equal(countOccurrences(outcome.log_line, secretText), 0, '异常原文不得出现在日志行');
});

test('A-09 先 healthy（记 t1）再失败 ⇒ 成功时间仍为 t1、unknown、不给绿色安全', async () => {
  const tracker = new LiveHealthTracker(SCOPE);
  const healthyService = serviceWith({
    tracker,
    now: () => T1,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T1 }),
  });
  const healthy = await healthyService.evaluate('live-health-service-0002');
  assert.equal(healthy.snapshot.level, 'healthy');
  assert.equal(healthy.snapshot.last_successful_reconcile_at, T1);

  const failedService = serviceWith({
    tracker,
    now: () => T2,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T2, fail: true }),
  });
  const failed = await failedService.evaluate('live-health-service-0003');
  assert.equal(failed.snapshot.level, 'unknown');
  assert.equal(failed.snapshot.green_safety_allowed, false);
  assert.equal(failed.snapshot.last_successful_reconcile_at, T1, '失败不得清空历史成功时间');
  assert.equal(failed.snapshot.has_reconcile_result, true);
});

test('A-10 恢复后 healthy ⇒ 成功时间更新为恢复后时刻（≥ t1 且不等于 t1）', async () => {
  const tracker = new LiveHealthTracker(SCOPE);
  const healthyService = serviceWith({
    tracker,
    now: () => T1,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T1 }),
  });
  await healthyService.evaluate('live-health-service-0004');

  const recoveredService = serviceWith({
    tracker,
    now: () => T3,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T3 }),
  });
  const recovered = await recoveredService.evaluate('live-health-service-0005');
  assert.equal(recovered.snapshot.level, 'healthy');
  assert.equal(recovered.snapshot.green_safety_allowed, true);
  assert.ok(recovered.snapshot.last_successful_reconcile_at >= T1);
  assert.notEqual(recovered.snapshot.last_successful_reconcile_at, T1);
  assert.equal(recovered.snapshot.last_successful_reconcile_at, T3);
});

test('A-12 注入合成凭证 canary ⇒ 快照 / 告警 / 日志零命中，request_id 不含凭证键名', async () => {
  const canary = SYNTHETIC_SECRET_CANARY;
  const credentialish = 'api_key=AKIAIOSFODNN7EXAMPLE';
  const service = serviceWith({
    now: () => T1,
    provider: new FakeLiveHealthSnapshotProvider({
      now: () => T1,
      fail: true,
      failure_message: `读取失败 ${canary} ${credentialish}`,
    }),
  });
  const outcome = await service.evaluate(`live-health-service-${canary}`);
  const surfaces = {
    snapshot: JSON.stringify(outcome.snapshot),
    alerts: JSON.stringify(outcome.alerts),
    log_line: outcome.log_line,
  };
  for (const [name, text] of Object.entries(surfaces)) {
    assert.equal(countOccurrences(text, canary), 0, `${name} 不得出现凭证 canary`);
    assert.equal(countOccurrences(text, credentialish), 0, `${name} 不得出现凭证形态字面量`);
  }
  for (const alert of outcome.alerts) {
    assert.ok(alert.request_id.length > 0);
    assert.equal(countOccurrences(alert.request_id, canary), 0);
    assert.ok(!/api[_-]?key|secret|token|credential|password|signature/i.test(alert.request_id));
  }
  // 阳性对照：注入文本本身确实含 canary（证明零命中不是空转）。
  assert.ok(countOccurrences(`读取失败 ${canary} ${credentialish}`, canary) >= 1);
});

test('A-13 健康层零写入：三文件无任何落库调用标识', () => {
  const source = healthSource();
  assert.equal(countMatches(source, PERSISTENCE_CALLS), 0, '健康三文件不得出现落库调用');
});

test('A-14 每次评估都永不授予新增风险、永不开启托管', async () => {
  const inputs = await buildConsistentLiveHealthInputs(SCOPE, T1);
  const service = serviceWith({
    now: () => T1,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T1, sync: inputs.sync, observed_at: inputs.observed_at }),
  });
  for (const requestId of ['live-health-service-0006', 'live-health-service-0007']) {
    const outcome = await service.evaluate(requestId);
    assert.equal(outcome.snapshot.new_risk_allowed, false);
    assert.equal(outcome.snapshot.managed, false);
  }
});

test('A-15 端口类型级只读 + 健康三文件零写接口 / 零凭证读取 / 零落库调用', async () => {
  assert.equal(LIVE_HEALTH_PORT_IS_WRITE_FREE, true, '只读端口断言必须为 true');
  const source = healthSource();
  assert.equal(countMatches(source, WRITE_IDENTIFIERS), 0, '健康三文件不得出现写接口标识');
  assert.equal(countMatches(source, CREDENTIAL_READS), 0, '健康三文件不得读取凭证');
  assert.equal(countMatches(source, PERSISTENCE_CALLS), 0, '健康三文件不得落库');

  // 运行时代码路径：端口上没有写方法，访问写方法即不存在。
  const provider = new FakeLiveHealthSnapshotProvider({ now: () => T1 });
  assert.equal(provider.writable, false);
  assert.equal(provider.placeOrder, undefined);
  assert.equal(provider.cancelOrder, undefined);
  assert.equal(provider.appendAuditEvent, undefined);
});

test('A-16 重复评估不产生重复条目（同一次评估内告警唯一 + 事件流去重）', async () => {
  const service = serviceWith({
    now: () => T1,
    provider: new FakeLiveHealthSnapshotProvider({
      now: () => T1,
      fail: true,
      failure_message: '合成读取失败',
    }),
  });
  const first = await service.evaluate('live-health-service-0008');
  const second = await service.evaluate('live-health-service-0009');
  for (const outcome of [first, second]) {
    const keys = outcome.alerts.map(
      alert => `${alert.category}|${alert.diagnostic}|${alert.entity}|${alert.occurred_at}`,
    );
    assert.equal(new Set(keys).size, keys.length, '同一次评估内告警必须唯一');
  }
  assert.equal(second.history.length, first.history.length, '重复评估不得产生重复条目');
  const historyKeys = second.history.map(
    alert => `${alert.category}|${alert.diagnostic}|${alert.entity}|${alert.occurred_at}`,
  );
  assert.equal(new Set(historyKeys).size, historyKeys.length, '事件流不得出现重复条目');
});

test('事件流容量上限 100：超出丢最旧', async () => {
  let tick = 0;
  const base = Date.parse(T1);
  const service = serviceWith({
    now: () => new Date(base + tick * 1000).toISOString(),
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T1, fail: true }),
  });
  for (let index = 0; index < 120; index += 1) {
    tick = index + 1;
    await service.evaluate(`live-health-service-pressure-${index + 1}`);
  }
  const outcome = await service.evaluate('live-health-service-pressure-final');
  assert.equal(outcome.history.length, 100, '事件流容量上限必须是 100');
});

/* -------------------------------------------------------------------------- */
/* A-28：数据来源（R11 §1.1–§1.2 / §1.5）                                     */
/* -------------------------------------------------------------------------- */

function providerWith(properties = {}) {
  return {
    name: 'a28-test-provider',
    writable: false,
    async readHealthInputs(scope) {
      return buildConsistentLiveHealthInputs(scope, T1);
    },
    ...properties,
  };
}

test('A-28 provider 无 source ⇒ LiveHealthService 构造抛 TradeError(trade_invalid_argument)，不猜来源', () => {
  assert.throws(
    () => new LiveHealthService({ scope: SCOPE, now: () => T1, provider: providerWith() }),
    error => {
      assert.ok(error instanceof TradeError, '必须是 TradeError');
      assert.equal(error.code, 'trade_invalid_argument');
      assert.equal(/\bsynthetic\b|\badapter\b/.test(error.message), false, '不得把猜测的来源写进错误');
      return true;
    },
  );
});

test('A-28 provider source 非法 ⇒ 同抛，错误不含来源原值', () => {
  for (const source of ['other', 'Synthetic', 'ADAPTER', '']) {
    assert.throws(
      () => new LiveHealthService({ scope: SCOPE, now: () => T1, provider: providerWith({ source }) }),
      error => {
        assert.ok(error instanceof TradeError, '必须是 TradeError');
        assert.equal(error.code, 'trade_invalid_argument');
        assert.equal(source.length > 0 && error.message.includes(source), false, '错误不得回显来源原值');
        return true;
      },
    );
  }
});

test('A-28 adapter 对照：来源只透传 provider.source，视图 data_source === adapter', async () => {
  const service = new LiveHealthService({
    scope: SCOPE,
    now: () => T1,
    provider: providerWith({ source: 'adapter' }),
  });
  const view = await service.view('live-health-service-a28-adapter');
  assert.equal(view.data_source, 'adapter', 'adapter 来源必须原样透传，不按 name / 模式推断');

  const fakeView = await serviceWith({
    now: () => T1,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T1 }),
  }).view('live-health-service-a28-synthetic');
  assert.equal(fakeView.data_source, 'synthetic', '本地合成 provider 必须标注 synthetic');
});
