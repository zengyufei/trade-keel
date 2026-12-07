import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DesktopHost } from '../dist/host/desktop-host.js';
import { LATEST_SCHEMA_VERSION } from '../dist/storage/index.js';
import { SYNTHETIC_SECRET_CANARY } from '../dist/host/redact.js';
import { HOST_SERVICE_IDS, createDefaultHostServices } from '../dist/services/index.js';
import { serviceById } from './helpers.mjs';

const appInfo = {
  appName: 'TradeKeel',
  appVersion: '0.1.0',
  platform: 'darwin',
  arch: 'arm64',
  launchMode: 'normal',
};

const tempDirs = [];

/**
 * 本机状态库落在用户数据目录里；每个用例用独立临时目录，避免互相踩。
 */
function makeUserDataDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-host-services-'));
  tempDirs.push(directory);
  return directory;
}

function createServices(overrides = {}) {
  return createDefaultHostServices({ appInfo, userDataDir: makeUserDataDir(), ...overrides });
}

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('默认服务图：required / optional 与依赖声明符合 ADR-0008', () => {
  const { services } = createServices();
  const byId = new Map(services.map(service => [service.id, service]));

  assert.equal(byId.get(HOST_SERVICE_IDS.hostContext)?.required, true);
  assert.deepEqual(byId.get(HOST_SERVICE_IDS.hostContext)?.dependsOn, []);

  assert.equal(byId.get(HOST_SERVICE_IDS.localDatabase)?.required, true);
  assert.deepEqual(byId.get(HOST_SERVICE_IDS.localDatabase)?.dependsOn, [HOST_SERVICE_IDS.hostContext]);

  assert.equal(byId.get(HOST_SERVICE_IDS.stateStore)?.required, true);
  assert.deepEqual(byId.get(HOST_SERVICE_IDS.stateStore)?.dependsOn, [HOST_SERVICE_IDS.hostContext]);

  assert.equal(byId.get(HOST_SERVICE_IDS.fixtureRegistry)?.required, false);
  assert.deepEqual(byId.get(HOST_SERVICE_IDS.fixtureRegistry)?.dependsOn, [HOST_SERVICE_IDS.hostContext]);

  assert.equal(byId.get(HOST_SERVICE_IDS.diagnostics)?.required, false);
  assert.deepEqual(byId.get(HOST_SERVICE_IDS.diagnostics)?.dependsOn, [
    HOST_SERVICE_IDS.stateStore,
    HOST_SERVICE_IDS.fixtureRegistry,
  ]);
});

test('全部就绪：静态上下文与注入对象可用，能力位全为 false', async () => {
  const defaults = createServices();
  const host = new DesktopHost({ services: defaults.services });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'ready');
  const context = defaults.contextHolder.require();
  assert.equal(context.appName, 'TradeKeel');
  assert.equal(context.launchMode, 'normal');
  assert.deepEqual(context.capabilities, {
    trading: false,
    aiCustody: false,
    klineService: false,
    okx: false,
  });
  assert.ok(defaults.stateStore.size() > 0);
  assert.equal(defaults.fixtureRegistry.count(), 2);
  assert.equal(defaults.diagnostics.count(), 1);
  // 本机状态库在主进程里真的打开了。
  const database = defaults.localDatabase();
  assert.ok(database, 'local_database 就绪后应能取到数据库句柄');
  assert.equal(database.status().currentVersion, LATEST_SCHEMA_VERSION);

  await host.stop('explicit_quit');
  assert.equal(defaults.contextHolder.get(), null);
  assert.equal(defaults.stateStore.size(), 0);
  assert.equal(defaults.fixtureRegistry.count(), 0);
  assert.equal(defaults.localDatabase(), undefined, '停止后数据库句柄应释放');
});

test('故障注入必需服务：隔离 + 反向停止 + 脱敏原因', async () => {
  const defaults = createServices({
    faultInject: [HOST_SERVICE_IDS.stateStore],
  });
  const host = new DesktopHost({ services: defaults.services });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'not_ready');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.stateStore).service_state, 'failed');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.diagnostics).service_state, 'skipped');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.diagnostics).reason_code, 'dependency_not_ready');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.hostContext).service_state, 'stopped');
  assert.equal(
    serviceById(snapshot, HOST_SERVICE_IDS.hostContext).reason_code,
    'stopped_after_required_failure',
  );
  // local_database 已经启动过，随必需服务失败一起反向停止。
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.localDatabase).service_state, 'stopped');
  assert.equal(
    serviceById(snapshot, HOST_SERVICE_IDS.localDatabase).reason_code,
    'stopped_after_required_failure',
  );
  // fail fast：fixture_registry 与失败的 state_store 无依赖关系，也不应再被启动。
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.fixtureRegistry).service_state, 'stopped');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.fixtureRegistry).reason_code, 'startup_aborted');
  assert.ok(!JSON.stringify(snapshot).includes(SYNTHETIC_SECRET_CANARY));
});

test('故障注入可选服务：host_state=degraded，必需服务仍就绪', async () => {
  const defaults = createServices({
    faultInject: [HOST_SERVICE_IDS.fixtureRegistry],
  });
  const host = new DesktopHost({ services: defaults.services });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'degraded');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.stateStore).service_state, 'ready');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.fixtureRegistry).service_state, 'failed');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.diagnostics).service_state, 'skipped');
});

test('故障注入根上下文：下游全部 skipped，host_state=not_ready', async () => {
  const defaults = createServices({
    faultInject: [HOST_SERVICE_IDS.hostContext],
  });
  const host = new DesktopHost({ services: defaults.services });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'not_ready');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.hostContext).service_state, 'failed');
  for (const id of [
    HOST_SERVICE_IDS.localDatabase,
    HOST_SERVICE_IDS.stateStore,
    HOST_SERVICE_IDS.fixtureRegistry,
    HOST_SERVICE_IDS.diagnostics,
  ]) {
    assert.equal(serviceById(snapshot, id).service_state, 'skipped');
  }
});

test('故障注入本机状态库：必需服务失败，宿主 fail fast 进入 not_ready', async () => {
  const defaults = createServices({
    faultInject: [HOST_SERVICE_IDS.localDatabase],
  });
  const host = new DesktopHost({ services: defaults.services });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'not_ready');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.localDatabase).service_state, 'failed');
  // 必需服务失败后不再启动后续服务。
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.stateStore).service_state, 'stopped');
  assert.equal(serviceById(snapshot, HOST_SERVICE_IDS.stateStore).reason_code, 'startup_aborted');
});
