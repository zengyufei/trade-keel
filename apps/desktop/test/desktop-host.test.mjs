import assert from 'node:assert/strict';
import test from 'node:test';

import { DesktopHost } from '../dist/host/desktop-host.js';
import { HOST_STATES, SERVICE_STATES } from '../dist/host/types.js';
import { createCapturingLogger, createEventLog, createTrackingServices, serviceById } from './helpers.mjs';

test('全部就绪：host_state=ready，快照字段为 service_state / host_state', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'host_context' },
        { id: 'state_store', dependsOn: ['host_context'] },
        { id: 'fixture_registry', required: false, dependsOn: ['host_context'] },
      ],
      log,
    ),
  });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'ready');
  assert.equal(snapshot.startup_error, null);
  assert.deepEqual(log.events, ['start:host_context', 'start:state_store', 'start:fixture_registry']);
  for (const service of snapshot.services) {
    assert.equal(service.service_state, 'ready');
    assert.equal(service.reason, null);
    assert.ok(SERVICE_STATES.includes(service.service_state));
  }
  assert.ok(HOST_STATES.includes(snapshot.host_state));
  assert.deepEqual(Object.keys(serviceById(snapshot, 'state_store')).sort(), [
    'dependsOn',
    'id',
    'reason',
    'reason_code',
    'required',
    'service_state',
    'started_at',
    'stopped_at',
    'title',
  ]);
});

test('required 失败：依赖方 skipped，已启动服务按严格反向顺序停止，host_state=not_ready', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'a', required: true },
        { id: 'b', required: true, dependsOn: ['a'], failStart: 'b 无法启动' },
        { id: 'c', required: false, dependsOn: ['b'] },
        { id: 'd', required: true },
        { id: 'e', required: false, dependsOn: ['d'] },
      ],
      log,
    ),
  });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'not_ready');
  assert.deepEqual(log.events, [
    'start:a',
    'start:d',
    'start:b',
    'start:e',
    'stop:e',
    'stop:d',
    'stop:a',
  ]);

  const b = serviceById(snapshot, 'b');
  assert.equal(b.service_state, 'failed');
  assert.equal(b.reason_code, 'start_failed');
  assert.match(b.reason, /b 无法启动/);

  const c = serviceById(snapshot, 'c');
  assert.equal(c.service_state, 'skipped');
  assert.equal(c.reason_code, 'dependency_not_ready');
  assert.match(c.reason, /b=failed/);

  for (const id of ['a', 'd', 'e']) {
    const service = serviceById(snapshot, id);
    assert.equal(service.service_state, 'stopped');
    assert.equal(service.reason_code, 'stopped_after_required_failure');
  }
});

test('optional 失败：不阻断其它服务，全部必需就绪时 host_state=degraded', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'host_context', required: true },
        { id: 'state_store', required: true, dependsOn: ['host_context'] },
        { id: 'fixture_registry', required: false, dependsOn: ['host_context'], failStart: 'fixture 缺失' },
        {
          id: 'diagnostics_collector',
          required: false,
          dependsOn: ['state_store', 'fixture_registry'],
        },
      ],
      log,
    ),
  });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'degraded');
  assert.deepEqual(log.events, ['start:host_context', 'start:state_store', 'start:fixture_registry']);
  assert.equal(serviceById(snapshot, 'host_context').service_state, 'ready');
  assert.equal(serviceById(snapshot, 'state_store').service_state, 'ready');
  assert.equal(serviceById(snapshot, 'fixture_registry').service_state, 'failed');
  assert.equal(serviceById(snapshot, 'diagnostics_collector').service_state, 'skipped');
});

test('optional 失败 + required 失败：host_state 仍为 not_ready', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'req', required: true, failStart: '必需服务失败' },
        { id: 'opt', required: false },
        { id: 'opt2', required: false, dependsOn: ['opt'], failStart: '可选服务失败' },
      ],
      log,
    ),
  });

  const snapshot = await host.start();

  assert.equal(snapshot.host_state, 'not_ready');
  assert.equal(serviceById(snapshot, 'req').service_state, 'failed');
  assert.equal(serviceById(snapshot, 'opt').service_state, 'stopped');
  assert.equal(serviceById(snapshot, 'opt2').service_state, 'failed');
  assert.deepEqual(log.events, ['start:req', 'start:opt', 'start:opt2', 'stop:opt']);
});

test('缺依赖：启动任何 host_service 之前失败，host_state=not_ready 且逐模块给出原因', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'a', dependsOn: ['ghost'] },
        { id: 'b' },
      ],
      log,
    ),
  });

  const snapshot = await host.start();

  assert.deepEqual(log.events, [], '配置错误时不得启动或停止任何 host_service');
  assert.equal(snapshot.host_state, 'not_ready');
  assert.equal(snapshot.startup_error?.code, 'missing_dependency');
  assert.match(snapshot.startup_error?.message ?? '', /ghost/);
  for (const service of snapshot.services) {
    assert.equal(service.service_state, 'stopped');
    assert.equal(service.reason_code, 'config_error');
    assert.match(service.reason, /未启动任何 host_service/);
  }
});

test('循环依赖：启动任何 host_service 之前失败', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'a', dependsOn: ['b'] },
        { id: 'b', dependsOn: ['a'] },
      ],
      log,
    ),
  });

  const snapshot = await host.start();

  assert.deepEqual(log.events, []);
  assert.equal(snapshot.host_state, 'not_ready');
  assert.equal(snapshot.startup_error?.code, 'dependency_cycle');
});

test('explicit_quit：按启动的严格反向顺序停止，host_state 走 stopping → stopped', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'a' },
        { id: 'b', dependsOn: ['a'] },
        { id: 'c', dependsOn: ['b'] },
      ],
      log,
    ),
  });

  const observed = [];
  host.subscribe(snapshot => observed.push(snapshot.host_state));

  await host.start();
  const snapshot = await host.stop('explicit_quit');

  assert.deepEqual(log.events, ['start:a', 'start:b', 'start:c', 'stop:c', 'stop:b', 'stop:a']);
  assert.equal(snapshot.host_state, 'stopped');
  for (const service of snapshot.services) {
    assert.equal(service.service_state, 'stopped');
    assert.equal(service.reason_code, 'stopped');
    assert.match(service.reason, /explicit_quit/);
  }
  assert.ok(observed.includes('starting'));
  assert.ok(observed.includes('ready'));
  assert.ok(observed.includes('stopping'));
  assert.equal(observed.at(-1), 'stopped');
});

test('停止失败不阻断其它服务停止，并记录 stop_failed', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'a' },
        { id: 'b', dependsOn: ['a'], failStop: '停止时出错' },
      ],
      log,
    ),
  });

  await host.start();
  const snapshot = await host.stop('explicit_quit');

  assert.deepEqual(log.events, ['start:a', 'start:b', 'stop:b', 'stop:a']);
  assert.equal(snapshot.host_state, 'stopped');
  const b = serviceById(snapshot, 'b');
  assert.equal(b.service_state, 'stopped');
  assert.equal(b.reason_code, 'stop_failed');
  assert.match(b.reason, /停止时出错/);
});

test('启动失败后再次 stop：不会重复停止已停止的服务', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices(
      [
        { id: 'a' },
        { id: 'b', dependsOn: ['a'], failStart: '失败' },
      ],
      log,
    ),
  });

  await host.start();
  await host.stop('explicit_quit');

  assert.deepEqual(log.events, ['start:a', 'start:b', 'stop:a']);
});

test('重复 start 不会重复启动；stop 后可重新启动', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }], log),
  });

  await host.start();
  await host.start();
  assert.deepEqual(log.events, ['start:a', 'start:b']);

  await host.stop('explicit_quit');
  const restarted = await host.start();
  assert.equal(restarted.host_state, 'ready');
  assert.deepEqual(log.events, ['start:a', 'start:b', 'stop:b', 'stop:a', 'start:a', 'start:b']);
});

test('并发 start 只启动一次', async () => {
  const log = createEventLog();
  const host = new DesktopHost({
    services: createTrackingServices([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }], log),
  });

  const [first, second] = await Promise.all([host.start(), host.start()]);
  assert.equal(first.host_state, 'ready');
  assert.equal(second.host_state, 'ready');
  assert.deepEqual(log.events, ['start:a', 'start:b']);
});

test('订阅者抛错不影响宿主状态推进', async () => {
  const log = createEventLog();
  const logger = createCapturingLogger();
  const host = new DesktopHost({
    services: createTrackingServices([{ id: 'a' }], log),
    logger,
  });
  host.subscribe(() => {
    throw new Error('订阅者出错');
  });

  const snapshot = await host.start();
  assert.equal(snapshot.host_state, 'ready');
  assert.ok(logger.lines.some(line => line.includes('订阅者出错')));
});

test('启动前快照为 stopped / not_started', () => {
  const host = new DesktopHost({ services: createTrackingServices([{ id: 'a' }], createEventLog()) });
  const snapshot = host.snapshot();
  assert.equal(snapshot.host_state, 'stopped');
  assert.equal(serviceById(snapshot, 'a').service_state, 'stopped');
  assert.equal(serviceById(snapshot, 'a').reason_code, 'not_started');
  assert.equal(host.stateOf('a'), 'stopped');
  assert.equal(host.stateOf('missing'), undefined);
});
