import assert from 'node:assert/strict';
import test from 'node:test';

import { HostConfigError, planStartupOrder } from '../dist/host/graph.js';
import { createTrackingServices, createEventLog } from './helpers.mjs';

function services(specs) {
  return createTrackingServices(specs, createEventLog());
}

test('拓扑排序：依赖先于被依赖方启动，同层保持声明顺序', () => {
  const order = planStartupOrder(
    services([
      { id: 'c', dependsOn: ['a', 'b'] },
      { id: 'a' },
      { id: 'b', dependsOn: ['a'] },
      { id: 'independent' },
    ]),
  );
  assert.deepEqual(order, ['a', 'independent', 'b', 'c']);
});

test('拓扑排序：声明顺序稳定，可重复得到同一结果', () => {
  const specs = [
    { id: 'x' },
    { id: 'y' },
    { id: 'z', dependsOn: ['x', 'y'] },
  ];
  assert.deepEqual(planStartupOrder(services(specs)), ['x', 'y', 'z']);
  assert.deepEqual(planStartupOrder(services(specs)), ['x', 'y', 'z']);
});

test('缺依赖：抛 missing_dependency，且不返回任何启动顺序', () => {
  assert.throws(
    () => planStartupOrder(services([{ id: 'a', dependsOn: ['ghost'] }, { id: 'b' }])),
    error => {
      assert.ok(error instanceof HostConfigError);
      assert.equal(error.code, 'missing_dependency');
      assert.deepEqual([...error.serviceIds], ['a']);
      assert.match(error.message, /ghost/);
      return true;
    },
  );
});

test('循环依赖：抛 dependency_cycle 并给出环路径', () => {
  assert.throws(
    () =>
      planStartupOrder(
        services([
          { id: 'a', dependsOn: ['b'] },
          { id: 'b', dependsOn: ['c'] },
          { id: 'c', dependsOn: ['a'] },
          { id: 'free' },
        ]),
      ),
    error => {
      assert.ok(error instanceof HostConfigError);
      assert.equal(error.code, 'dependency_cycle');
      assert.match(error.message, /a → b → c → a|b → c → a → b|c → a → b → c/);
      assert.deepEqual([...error.serviceIds].sort(), ['a', 'b', 'c']);
      return true;
    },
  );
});

test('自依赖：按循环依赖处理', () => {
  assert.throws(
    () => planStartupOrder(services([{ id: 'loop', dependsOn: ['loop'] }])),
    error => {
      assert.equal(error.code, 'dependency_cycle');
      assert.match(error.message, /loop → loop/);
      return true;
    },
  );
});

test('重复标识：抛 duplicate_service', () => {
  assert.throws(
    () => planStartupOrder(services([{ id: 'dup' }, { id: 'dup' }])),
    error => {
      assert.equal(error.code, 'duplicate_service');
      return true;
    },
  );
});
