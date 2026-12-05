import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { connectWsThroughProxy } from '../dist/host/ws-client.js';

const root = path.dirname(fileURLToPath(import.meta.url));

function start(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, '..', 'tools', script)], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/(?:WS|PROXY)_PORT=(\d+)/);
      if (output.includes('READY') && match) resolve({ child, port: Number(match[1]) });
    });
    child.on('exit', code => reject(new Error(`${script} exited ${code}`)));
    setTimeout(() => reject(new Error(`${script} did not become ready`)), 5000).unref();
  });
}

test('host websocket client reaches the test server through the HTTP CONNECT proxy', async () => {
  const server = await start('ws-server.mjs', { SPIKE_WS_PORT: '0' });
  const proxy = await start('connect-proxy.mjs', { SPIKE_PROXY_PORT: '0' });
  try {
    const messages = [];
    const client = await connectWsThroughProxy(
      {
        proxyUrl: `http://127.0.0.1:${proxy.port}`,
        host: '127.0.0.1',
        port: server.port,
      },
      message => messages.push(message.data),
    );
    for (let i = 0; i < 30 && messages.length < 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    client.close();
    assert.ok(messages.length >= 2, `expected websocket messages, got ${messages.length}`);
    assert.equal(JSON.parse(messages[0]).source, 'spike-ws-server');
  } finally {
    server.child.kill('SIGTERM');
    proxy.child.kill('SIGTERM');
  }
});
