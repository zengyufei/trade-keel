import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';

import { ReconnectController } from '../dist/host/reconnect.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('#107 regression: reconnect error is redacted before it reaches lifecycle detail', async () => {
  const events = [];
  const tasks = [];
  const controller = new ReconnectController({
    connect: async () => {
      throw new Error(`connect failed reading ${os.homedir()}/Library/secret`);
    },
    onMessage: () => {},
    log: (event, detail) => events.push({ event, detail }),
    schedule: (fn, delayMs) => {
      const task = { fn, delayMs };
      tasks.push(task);
      return task;
    },
    cancel: () => {},
  });
  controller.start();
  await flush();
  assert.equal(events[0].event, 'ws-disconnected');
  const logged = JSON.stringify(events[0].detail);
  assert.ok(!logged.includes(os.homedir()), `home path leaked into lifecycle detail: ${logged}`);
  assert.ok(logged.includes('<home>'), `expected <home> marker in redacted detail: ${logged}`);
  controller.stop();
});
