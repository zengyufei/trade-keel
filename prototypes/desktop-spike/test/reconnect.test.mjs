import assert from 'node:assert/strict';
import test from 'node:test';

import { ReconnectController } from '../dist/host/reconnect.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function harness({ failures = 0, backoffMs } = {}) {
  const tasks = [];
  const events = [];
  const messages = [];
  const handlers = [];
  const connections = [];
  let calls = 0;
  const connect = async incoming => {
    calls += 1;
    handlers.push(incoming);
    if (calls <= failures) throw new Error(`connect refused #${calls}`);
    const connection = {
      closed: false,
      close() {
        this.closed = true;
      },
    };
    connections.push(connection);
    return connection;
  };
  const controller = new ReconnectController({
    connect,
    onMessage: message => messages.push(message.data),
    log: (event, detail) => events.push({ event, detail }),
    schedule: (fn, delayMs) => {
      const task = { fn, delayMs, cancelled: false };
      tasks.push(task);
      return task;
    },
    cancel: task => {
      task.cancelled = true;
    },
    backoffMs,
  });
  return { controller, tasks, events, messages, handlers, connections, calls: () => calls };
}

test('connection failure schedules a bounded retry that reconnects and resumes messages', async () => {
  const h = harness({ failures: 1 });
  h.controller.start();
  await flush();

  assert.deepEqual(
    h.events.map(e => e.event),
    ['ws-disconnected'],
  );
  assert.equal(h.events[0].detail.delayMs, 500);
  assert.equal(h.tasks.length, 1);
  assert.equal(h.tasks[0].delayMs, 500);

  h.tasks[0].fn();
  await flush();
  assert.deepEqual(
    h.events.map(e => e.event),
    ['ws-disconnected', 'ws-connected'],
  );

  h.handlers[1].onMessage({ data: 'after-retry' });
  assert.deepEqual(h.messages, ['after-retry']);
  h.controller.stop();
});

test('disconnect schedules backoff, and resume reconnects at once without waiting for it', async () => {
  const h = harness();
  h.controller.start();
  await flush();
  assert.deepEqual(
    h.events.map(e => e.event),
    ['ws-connected'],
  );

  h.handlers[0].onError(new Error('socket closed while waiting for 2 bytes'));
  assert.deepEqual(
    h.events.map(e => e.event),
    ['ws-connected', 'ws-disconnected'],
  );
  assert.equal(h.tasks.length, 1);
  assert.equal(h.tasks[0].delayMs, 500);

  h.controller.reconnectNow();
  await flush();
  assert.equal(h.tasks[0].cancelled, true);
  assert.deepEqual(
    h.events.map(e => e.event),
    ['ws-connected', 'ws-disconnected', 'ws-reconnected'],
  );
  assert.equal(h.connections[0].closed, true);
  assert.equal(h.calls(), 2);

  h.handlers[0].onMessage({ data: 'stale' });
  h.handlers[1].onMessage({ data: 'fresh' });
  assert.deepEqual(h.messages, ['fresh']);
  h.controller.stop();
});

test('backoff grows to the cap and keeps retrying', async () => {
  const h = harness({ failures: Number.MAX_SAFE_INTEGER });
  h.controller.start();
  await flush();
  const scheduled = 7;
  for (let i = 0; i < scheduled - 1; i += 1) {
    h.tasks[h.tasks.length - 1].fn();
    await flush();
    assert.equal(h.tasks.length, i + 2, 'a new retry must be scheduled after every failure');
  }
  assert.deepEqual(
    h.tasks.map(t => t.delayMs),
    [500, 1000, 2000, 5000, 10000, 10000, 10000],
  );
  assert.equal(h.tasks.at(-1).cancelled, false);
  h.tasks.at(-1).fn();
  await flush();
  assert.equal(h.tasks.at(-1).delayMs, 10000, 'retry continues at the 10 s cap');
  h.controller.stop();
});
