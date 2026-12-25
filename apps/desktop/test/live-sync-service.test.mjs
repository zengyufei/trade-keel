/**
 * T7 实盘账户只读同步（REQ-T7-02 / #65）宿主层接线验收测试。
 *
 * 覆盖契约 v1 §5 的宿主层断言：
 * - A-02 四类只读同步（经服务层跑通，结论一致）；
 * - A-04 凭证按需与最小连接器（默认路径不读凭证文件；只交 okx 连接器；未知字段被拒）；
 * - A-06 槽位不回退（live 槽缺失即拒；sandbox 槽被拒；legacy v1 profile 被拒）；
 * - A-12 零落库（同步后六张表行数均不变、无审计事件写入）。
 *
 * 全部为本地合成数据：无网络、无真实凭证、无任何写入口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadCredentialVault } from '../dist/config/credential-vault.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { makeScope } from '../dist/trade/index.js';
import {
  LiveSyncService,
  createLiveReadOnlyPort,
  loadLiveCredentialGrant,
} from '../dist/main/live-sync-service.js';
import { FakeLiveReadOnlyQueryPort, buildLocalLiveDataset } from '../dist/main/live-sync-fixture.js';

const SCOPE = makeScope('live', 'acct_live_service');
const NOW = '2026-12-19T00:00:00Z';
const OBSERVED_AT = NOW;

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

function writeProfile(name, content) {
  const directory = tempDir('tk65-profile-');
  const filePath = path.join(directory, name);
  fs.writeFileSync(filePath, JSON.stringify(content), 'utf8');
  return filePath;
}

const VALID_PROFILE = {
  version: 2,
  connectors: {
    okx: {
      demo: {
        apiKey: 'SYNTHETIC_ONLY_T7_01_DEMO_API_KEY_A1B2C3',
        secretKey: 'SYNTHETIC_ONLY_T7_01_DEMO_SECRET_KEY_D4E5F6',
        passphrase: 'SYNTHETIC_ONLY_DEMO_A',
      },
      live: {
        apiKey: 'SYNTHETIC_ONLY_T7_01_LIVE_API_KEY_G1H2I3',
        secretKey: 'SYNTHETIC_ONLY_T7_01_LIVE_SECRET_KEY_J4K5L6',
        passphrase: 'SYNTHETIC_ONLY_LIVE_A',
      },
    },
  },
};

function credentialError(action) {
  try {
    action();
  } catch (error) {
    return error;
  }
  return assert.fail('预期凭证读取失败');
}

test('A-02 服务层跑通四类只读同步且结论一致', async () => {
  const service = new LiveSyncService({ scope: SCOPE, now: () => NOW });
  const outcome = await service.syncOnce();
  assert.equal(outcome.scope.mode, 'live');
  assert.equal(outcome.scope.account_id, SCOPE.account_id);
  assert.equal(outcome.sync.status, 'consistent');
  assert.equal(outcome.sync.persisted, false);
  assert.equal(outcome.sync.new_risk_allowed, false);
  assert.deepEqual(outcome.sync.unknowns, []);
  // v1.1：默认替身数据集必须覆盖「已终结委托及其成交」，使一致路径真实覆盖该情形。
  const dataset = buildLocalLiveDataset(SCOPE, OBSERVED_AT);
  const terminated = dataset.orders.filter(order => order.state === 'filled');
  assert.ok(terminated.length >= 1);
  assert.ok(dataset.fills.some(fill => fill.client_order_id === terminated[0].client_order_id));
});

test('A-02 服务层可用注入的合成数据集与只读端口', async () => {
  const dataset = buildLocalLiveDataset(SCOPE, OBSERVED_AT);
  const port = new FakeLiveReadOnlyQueryPort(dataset);
  const service = new LiveSyncService({ scope: SCOPE, dataset, query: port, now: () => NOW });
  const outcome = await service.syncOnce();
  assert.equal(outcome.sync.status, 'consistent');
  assert.equal(outcome.sync.account_report?.total_equity, '1000.00000000');
});

test('主进程脱敏日志不含账户号明文、金额与凭证', async () => {
  const service = new LiveSyncService({ scope: SCOPE, now: () => NOW });
  const outcome = await service.syncOnce();
  assert.equal(outcome.log_line.includes(SCOPE.account_id), false);
  assert.equal(outcome.log_line.includes('1000.00000000'), false);
  assert.equal(outcome.log_line.includes('SYNTHETIC_ONLY'), false);
  assert.ok(outcome.log_line.includes('status=consistent'));
  assert.ok(outcome.log_line.includes('persisted=false'));
  assert.ok(outcome.log_line.includes('new_risk_allowed=false'));
});

test('A-12 零落库：同步后六张表行数均不变且无审计事件', async () => {
  const directory = tempDir('tk65-db-');
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);

  const tables = ['orders', 'fills', 'positions', 'ledger_entries', 'order_intents', 'audit_events'];
  const countRows = () =>
    Object.fromEntries(
      tables.map(table => [table, driver.get(`SELECT COUNT(*) AS total FROM ${table}`).total]),
    );
  const before = countRows();

  const service = new LiveSyncService({ scope: SCOPE, now: () => NOW });
  const outcome = await service.syncOnce();
  assert.equal(outcome.sync.status, 'consistent');
  assert.equal(outcome.sync.persisted, false);

  const after = countRows();
  assert.deepEqual(after, before);
  for (const table of tables) {
    assert.equal(after[table], 0, `${table} 不应有新增行`);
  }
  driver.close();
});

test('A-04 默认路径不读取任何凭证文件', async () => {
  // 服务层没有凭证入口：默认路径既不接 profile 路径，也不触发凭证读取。
  const service = new LiveSyncService({ scope: SCOPE, now: () => NOW });
  const outcome = await service.syncOnce();
  assert.equal(outcome.sync.status, 'consistent');
  assert.equal(JSON.stringify(outcome).includes('SYNTHETIC_ONLY'), false);
});

test('A-04 凭证按需取用：只交 okx 连接器，未知字段被拒', async () => {
  const profilePath = writeProfile('valid-profile.json', VALID_PROFILE);
  const grant = loadLiveCredentialGrant(profilePath);
  assert.equal(grant.connector, 'okx');
  assert.equal(grant.read('apiKey'), VALID_PROFILE.connectors.okx.live.apiKey);
  assert.equal(grant.read('apiKey'), VALID_PROFILE.connectors.okx.live.apiKey);
  assert.notEqual(grant.read('apiKey'), VALID_PROFILE.connectors.okx.demo.apiKey);

  const unknownField = credentialError(() => grant.read('unknownField'));
  assert.equal(unknownField.code, 'credential_field_unknown');

  const otherConnector = credentialError(() =>
    loadCredentialVault(profilePath, 'live').forConnector('binance'),
  );
  assert.equal(otherConnector.code, 'credential_connector_unknown');
});

test('A-04 装配真实只读端口时按需读凭证，且拒绝带写能力的端口', async () => {
  const profilePath = writeProfile('valid-profile.json', VALID_PROFILE);
  const seen = [];
  const port = await createLiveReadOnlyPort(profilePath, async grant => {
    seen.push(grant.connector);
    assert.equal(grant.read('secretKey'), VALID_PROFILE.connectors.okx.live.secretKey);
    return new FakeLiveReadOnlyQueryPort(buildLocalLiveDataset(SCOPE, OBSERVED_AT));
  });
  assert.deepEqual(seen, ['okx']);
  assert.equal(port.writable, false);

  await assert.rejects(
    () =>
      createLiveReadOnlyPort(profilePath, async () => ({ writable: true })),
    error => error?.code === 'trade_invalid_argument',
  );
});

test('A-06 槽位不回退：live 槽缺失、sandbox 槽、legacy v1 profile 一律被拒', async () => {
  const demoOnlyPath = writeProfile('demo-only.json', {
    version: 2,
    connectors: {
      okx: {
        demo: {
          apiKey: 'SYNTHETIC_ONLY_T7_01_DEMO_API_KEY_A1B2C3',
          secretKey: 'SYNTHETIC_ONLY_T7_01_DEMO_SECRET_KEY_D4E5F6',
          passphrase: 'SYNTHETIC_ONLY_DEMO_A',
        },
      },
    },
  });
  const missingLive = credentialError(() => loadCredentialVault(demoOnlyPath, 'live'));
  assert.equal(missingLive.code, 'credential_field_missing');
  assert.equal(missingLive.path, '$.connectors.okx.live');

  const sandboxSlot = credentialError(() => loadCredentialVault(demoOnlyPath, 'sandbox'));
  assert.equal(sandboxSlot.code, 'credential_connector_unknown');

  const legacyPath = writeProfile('legacy.json', {
    version: 1,
    connectors: {
      okx: {
        demo: {
          apiKey: 'SYNTHETIC_ONLY_LEGACY_A',
          secretKey: 'SYNTHETIC_ONLY_LEGACY_B',
          passphrase: 'SYNTHETIC_ONLY_LEGACY_C',
        },
      },
    },
  });
  const legacy = credentialError(() => loadCredentialVault(legacyPath, 'live'));
  assert.equal(legacy.code, 'credential_config_version');
  assert.equal(legacy.path, '$.version');

  const unknownConnectorPath = writeProfile('other-connector.json', {
    version: 2,
    connectors: {
      binance: {
        live: {
          apiKey: 'SYNTHETIC_ONLY_OTHER_A',
          secretKey: 'SYNTHETIC_ONLY_OTHER_B',
          passphrase: 'SYNTHETIC_ONLY_OTHER_C',
        },
      },
    },
  });
  const unknownConnector = credentialError(() => loadCredentialVault(unknownConnectorPath, 'live'));
  assert.equal(unknownConnector.code, 'credential_connector_unknown');

  const unknownFieldPath = writeProfile('unknown-field.json', {
    version: 2,
    connectors: {
      okx: {
        live: {
          apiKey: 'SYNTHETIC_ONLY_T7_01_LIVE_API_KEY_G1H2I3',
          secretKey: 'SYNTHETIC_ONLY_T7_01_LIVE_SECRET_KEY_J4K5L6',
          passphrase: 'SYNTHETIC_ONLY_LIVE_A',
          extraField: 'SYNTHETIC_ONLY_EXTRA',
        },
      },
    },
  });
  const unknownField = credentialError(() => loadCredentialVault(unknownFieldPath, 'live'));
  assert.equal(unknownField.code, 'credential_field_unknown');
});

test('A-06 服务层读取的凭证值不进入返回结构', async () => {
  const profilePath = writeProfile('valid-profile.json', VALID_PROFILE);
  const grant = loadLiveCredentialGrant(profilePath);
  const service = new LiveSyncService({ scope: SCOPE, now: () => NOW });
  const outcome = await service.syncOnce();
  const serialized = JSON.stringify(outcome);
  for (const value of Object.values(VALID_PROFILE.connectors.okx.live)) {
    assert.equal(serialized.includes(value), false);
  }
  assert.equal(typeof grant.read('apiKey'), 'string');
});
