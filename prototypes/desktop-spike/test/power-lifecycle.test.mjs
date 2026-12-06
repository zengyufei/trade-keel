import assert from 'node:assert/strict';
import test from 'node:test';

import { HostPowerBridge } from '../dist/power/power-bridge.js';

class FakeMonitor {
  constructor() {
    this.listeners = new Map();
  }

  on(event, listener) {
    const current = this.listeners.get(event) ?? [];
    current.push(listener);
    this.listeners.set(event, current);
  }

  removeListener(event, listener) {
    const current = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      current.filter(candidate => candidate !== listener),
    );
  }

  emit(event) {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  count(event) {
    return (this.listeners.get(event) ?? []).length;
  }
}

function fakeHost(pid) {
  const writes = [];
  return {
    pid,
    exitCode: null,
    killed: false,
    writes,
    stdin: {
      writable: true,
      destroyed: false,
      write(chunk) {
        writes.push(chunk);
        return true;
      },
    },
  };
}

test('#108 start→stop→start: each suspend/resume writes once and the old host gets nothing', () => {
  const monitor = new FakeMonitor();
  const bridge = new HostPowerBridge({ monitor });
  const oldHost = fakeHost(1001);
  const newHost = fakeHost(1002);

  bridge.start(oldHost);
  bridge.stop();
  bridge.start(newHost);

  monitor.emit('suspend');
  monitor.emit('resume');

  assert.deepEqual(newHost.writes, ['suspend\n', 'resume\n']);
  assert.deepEqual(oldHost.writes, []);
  assert.equal(monitor.count('suspend'), 1);
  assert.equal(monitor.count('resume'), 1);
  assert.equal(bridge.isListening, true);
});

test('#108 repeated startHost rebinds instead of stacking listeners', () => {
  const monitor = new FakeMonitor();
  const bridge = new HostPowerBridge({ monitor });
  const hosts = [fakeHost(2001), fakeHost(2002), fakeHost(2003)];

  for (const target of hosts) bridge.start(target);
  monitor.emit('suspend');
  monitor.emit('resume');

  assert.deepEqual(hosts[0].writes, []);
  assert.deepEqual(hosts[1].writes, []);
  assert.deepEqual(hosts[2].writes, ['suspend\n', 'resume\n']);
  assert.equal(monitor.count('suspend'), 1);
  assert.equal(monitor.count('resume'), 1);
});

test('#108 stop removes both listeners and nothing is written afterwards', () => {
  const monitor = new FakeMonitor();
  const bridge = new HostPowerBridge({ monitor });
  const target = fakeHost(3001);

  bridge.start(target);
  bridge.stop();
  bridge.stop();
  monitor.emit('suspend');
  monitor.emit('resume');

  assert.deepEqual(target.writes, []);
  assert.equal(monitor.count('suspend'), 0);
  assert.equal(monitor.count('resume'), 0);
  assert.equal(bridge.isListening, false);
});

test('#108 an exited or closed host never receives suspend/resume', () => {
  const monitor = new FakeMonitor();
  const bridge = new HostPowerBridge({ monitor });
  const exited = fakeHost(4001);
  exited.exitCode = 1;
  bridge.start(exited);
  monitor.emit('suspend');

  const closed = fakeHost(4002);
  closed.stdin.destroyed = true;
  bridge.start(closed);
  monitor.emit('resume');

  const broken = fakeHost(4003);
  broken.stdin.write = () => {
    throw new Error('EPIPE');
  };
  bridge.start(broken);
  monitor.emit('suspend');

  assert.deepEqual(exited.writes, []);
  assert.deepEqual(closed.writes, []);
  assert.deepEqual(broken.writes, []);
  assert.equal(bridge.isListening, true);
  bridge.stop();
});
