/**
 * #67 轮换演练验收：占位凭证只读、旧凭证失效 fail-closed、新凭证一致、零凭证值外泄。
 *
 * 覆盖契约 §8 的 A-02、A-03、A-04、A-12，以及 `scripts/drill-live-safety.mjs` 的端到端演练。
 * 占位 profile 只用于演练；不读真实凭证、不联网、不调用交易所写接口。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadCredentialVault } from '../dist/config/credential-vault.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { makeScope } from '../dist/trade/index.js';
import { TradeRepository } from '../dist/trade/repository.js';
import { LiveSafetyService } from '../dist/main/live-safety-service.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(projectRoot, '..', '..');
const SCOPE = makeScope('live', 'acct_live_rotation');
const NOW = '2026-12-26T00:00:00Z';
const ACTOR = 'rotation-operator';
const EVIDENCE_DIR = path.join(repoRoot, 'output', 'issue-67', 'logs');

const PROFILE_A = path.join(projectRoot, 'test', 'fixtures', 'live-credential-a.json');
const PROFILE_B = path.join(projectRoot, 'test', 'fixtures', 'live-credential-b.json');
const PROFILE_STALE = path.join(projectRoot, 'test', 'fixtures', 'live-credential-stale.json');

const FIELDS = ['apiKey', 'secretKey', 'passphrase'];

const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function profileValues(profilePath) {
  const vault = loadCredentialVault(profilePath, 'live');
  const connector = vault.forConnector('okx');
  return FIELDS.map(field => connector.read(field));
}

function allValues() {
  return [...profileValues(PROFILE_A), ...profileValues(PROFILE_B), ...profileValues(PROFILE_STALE)];
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function openScope() {
  const directory = tempDir('tk67-rotation-');
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const repository = new TradeRepository(driver, SCOPE);
  return { driver, repository };
}

function rotationInput(requestId, overrides = {}) {
  return {
    actor: ACTOR,
    request_id: requestId,
    occurred_at: NOW,
    before: PROFILE_A,
    after: PROFILE_B,
    stale: PROFILE_STALE,
    profile_refs: { before: 'synthetic_a', after: 'synthetic_b', stale: 'stale' },
    ...overrides,
  };
}

test('A-02 三份占位 profile 各三字段可读，共 9 个互不相同的凭证值', () => {
  const values = allValues();
  assert.equal(values.length, 9);
  assert.equal(new Set(values).size, 9, '九份凭证值必须互不相同');
  for (const value of values) {
    assert.match(value, /^SYNTHETIC_ONLY_[A-Za-z0-9_-]+$/);
  }
});

test('A-02/A-03/A-04 轮换演练：stale fail-closed、B 一致、审计只含引用', async () => {
  const { driver, repository } = openScope();
  try {
    const service = new LiveSafetyService({ repository, now: () => NOW });
    const outcome = await service.rotationDrill(rotationInput('rot-audit-1'));
    assert.equal(outcome.before_readable, true);
    assert.equal(outcome.after_readable, true);
    assert.equal(outcome.stale_rejected, true);
    assert.equal(outcome.active_profile_ref, 'synthetic_b');
    assert.equal(outcome.values_emitted, 0);
    assert.equal(outcome.audit_event_id, 'config.change:rotation:rot-audit-1');

    const rows = repository.listAuditEvents(SCOPE, { limit: 200 });
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.action, 'config.change');
    assert.equal(row.entity_type, 'credential_profile');
    assert.equal(row.entity_id, `${SCOPE.mode}:${SCOPE.account_id}`);
    assert.equal(row.reason_code, null);
    assert.equal(row.before_state, JSON.stringify({ profile_ref: 'synthetic_a' }));
    assert.equal(row.after_state, JSON.stringify({ profile_ref: 'synthetic_b' }));
    assert.deepEqual(JSON.parse(row.payload), {
      slot: 'live',
      profile_version: 2,
      fields: 3,
      from: 'synthetic_a',
      to: 'synthetic_b',
    });

    const surface = JSON.stringify({ outcome, rows });
    for (const value of allValues()) {
      assert.equal(countOccurrences(surface, value), 0, '演练产物不得出现凭证值');
      assert.ok(countOccurrences(`control:${value}`, value) > 0, '阳性对照必须命中');
    }

    // 同一 request_id 重放：返回首次事件，不重复落库。
    const replay = await service.rotationDrill(rotationInput('rot-audit-1'));
    assert.equal(replay.audit_event_id, outcome.audit_event_id);
    assert.equal(repository.listAuditEvents(SCOPE, { limit: 200 }).length, 1);
    driver.close();
  } finally {
    // 临时目录统一清理。
  }
});

test('轮换演练：before/after/stale 任一步读失败即拒且不写成功事件', async () => {
  const { driver, repository } = openScope();
  try {
    const service = new LiveSafetyService({ repository, now: () => NOW });
    const badDir = tempDir('tk67-bad-profile-');
    const missing = path.join(badDir, 'missing-profile.json');
    const legacy = path.join(badDir, 'legacy-profile.json');
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        version: 1,
        connectors: {
          okx: {
            live: {
              apiKey: 'SYNTHETIC_ONLY_LEGACY_API',
              secretKey: 'SYNTHETIC_ONLY_LEGACY_SECRET',
              passphrase: 'SYNTHETIC_ONLY_LEGACY_PASS',
            },
          },
        },
      }),
      'utf8',
    );
    const malformed = path.join(badDir, 'malformed-profile.json');
    fs.writeFileSync(
      malformed,
      JSON.stringify({
        version: 2,
        connectors: {
          okx: {
            live: {
              apiKey: 'NOT_A_PLACEHOLDER',
              secretKey: 'SYNTHETIC_ONLY_TMP_SECRET',
              passphrase: 'SYNTHETIC_ONLY_TMP_PASS',
            },
          },
        },
      }),
      'utf8',
    );

    const cases = [
      { overrides: { before: missing }, code: 'credential_unavailable' },
      { overrides: { after: legacy }, code: 'credential_config_version' },
      { overrides: { stale: malformed }, code: 'credential_format' },
    ];
    for (const [index, item] of cases.entries()) {
      await assert.rejects(
        () => service.rotationDrill(rotationInput(`rot-bad-${index}`, item.overrides)),
        error => error?.code === item.code,
      );
      assert.equal(
        repository.listAuditEvents(SCOPE, { limit: 200 }).length,
        0,
        '失败路径不得写成功轮换事件',
      );
    }
    driver.close();
  } finally {
    // no-op
  }
});

test('轮换演练拒绝非固定引用名', async () => {
  const { driver, repository } = openScope();
  try {
    const service = new LiveSafetyService({ repository, now: () => NOW });
    await assert.rejects(
      () =>
        service.rotationDrill(
          rotationInput('rot-bad-refs', {
            profile_refs: { before: 'synthetic_a', after: 'synthetic_b', stale: 'unknown' },
          }),
        ),
      error => error?.code === 'trade_invalid_argument',
    );
    assert.equal(repository.listAuditEvents(SCOPE, { limit: 200 }).length, 0);
    driver.close();
  } finally {
    // no-op
  }
});

test('drill-live-safety 端到端：退出 0、证据零凭证值、阳性对照命中', () => {
  const script = path.join(projectRoot, 'scripts', 'drill-live-safety.mjs');
  const result = spawnSync(process.execPath, [script], {
    cwd: projectRoot,
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes('- conclusion: pass'), result.stdout);

  const evidenceFiles = [
    path.join(EVIDENCE_DIR, 'drill-live-safety.out.txt'),
    path.join(EVIDENCE_DIR, 'drill-audit-events.json'),
    path.join(EVIDENCE_DIR, 'drill-table-counts.json'),
    path.join(EVIDENCE_DIR, 'drill-credential-scan.json'),
  ];
  const evidence = evidenceFiles.map(file => {
    assert.ok(fs.existsSync(file), `缺少证据文件 ${file}`);
    return fs.readFileSync(file, 'utf8');
  });
  const surface = `${result.stdout}\n${evidence.join('\n')}\n${JSON.stringify(process.env)}`;
  for (const value of allValues()) {
    assert.equal(countOccurrences(surface, value), 0, '演练输出/证据/环境不得出现凭证值');
    assert.ok(countOccurrences(`control:${value}`, value) > 0, '阳性对照必须命中');
  }
  assert.ok(evidence[1].includes('trading_arm_gate'), '审计摘要应含闸门事件');
  assert.ok(evidence[2].includes('audit_events'), '表行数证据应含 audit_events');
});
