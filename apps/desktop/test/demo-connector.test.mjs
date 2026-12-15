import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEMO_HOST,
  DEMO_SIMULATION_MARKER,
  DemoConnectorError,
  createDemoTransport,
} from '../dist/trade/transport.js';

const valid = () => ({
  environment: 'demo',
  host: DEMO_HOST,
  simulatedTrading: true,
  credentialsAvailable: false,
});

test('demo 连接器只接受精确 host、环境和模拟标记', () => {
  const transport = createDemoTransport(valid());
  assert.equal(transport.name, 'okx-demo-fake');
  assert.equal(transport.writable, false);
  assert.deepEqual(transport.connect(), {
    connected: true,
    environment: 'demo',
    host: DEMO_HOST,
    simulation_marker: DEMO_SIMULATION_MARKER,
    authentication: 'disabled',
  });
  for (const bad of [
    { ...valid(), environment: 'live' },
    { ...valid(), host: 'api.example.test' },
    { ...valid(), simulatedTrading: false },
    { ...valid(), host: `https://${DEMO_HOST}` },
  ]) {
    assert.throws(() => createDemoTransport(bad), error => error instanceof DemoConnectorError && error.code === 'demo_environment_rejected');
  }
});

test('缺失或未知配置 fail closed，且不创建 fake 调用', async () => {
  for (const bad of [
    {},
    { ...valid(), credentialsAvailable: true },
    { ...valid(), capability: 'funds' },
    { ...valid(), capability: 'withdraw' },
  ]) {
    assert.throws(() => createDemoTransport(bad), error => error instanceof DemoConnectorError);
  }
  const transport = createDemoTransport(valid());
  await assert.rejects(() => transport.submitOrder({ instrument: 'BTC-USDT', side: 'buy', quantity: '1', price: null }), error => error.code === 'trade_mode_not_executable');
  assert.equal(transport.fakeCallCount, 0);
});

test('每次请求前重新校验边界，禁止生产 fallback', async () => {
  const transport = createDemoTransport(valid());
  transport.setRequestContext({ environment: 'live', host: DEMO_HOST, simulatedTrading: false });
  await assert.rejects(() => transport.cancelOrder({ exchange_order_id: 'order-1' }), error => error.code === 'demo_request_rejected');
  assert.equal(transport.fakeCallCount, 0);
});
