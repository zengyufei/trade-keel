import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { connectWsThroughProxy } from '../dist/host/ws-client.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function textFrame(payload) {
  const body = Buffer.from(payload, 'utf8');
  assert.ok(body.length < 126, 'test payload must use a short frame header');
  return Buffer.concat([Buffer.from([0x81, body.length]), body]);
}

/**
 * Minimal CONNECT proxy + WebSocket origin in one socket. It answers CONNECT, then the
 * 101 handshake, and deliberately writes the 101 response and the first text frame in a
 * single socket.write so both land in one TCP segment / one 'data' event for the client.
 */
function startMergedHandshakeServer() {
  return new Promise(resolve => {
    const server = net.createServer(socket => {
      let buffer = Buffer.alloc(0);
      let stage = 'connect';
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buffer.subarray(0, end + 4).toString('latin1');
        buffer = buffer.subarray(end + 4);
        if (stage === 'connect') {
          stage = 'upgrade';
          assert.match(head, /^CONNECT\s+127\.0\.0\.1:\d+\s+HTTP\/1\.1/i);
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          return;
        }
        if (stage === 'upgrade') {
          stage = 'open';
          const key = /sec-websocket-key:\s*(\S+)/i.exec(head)[1];
          const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
          const response = Buffer.from(
            [
              'HTTP/1.1 101 Switching Protocols',
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Accept: ${accept}`,
              '',
              '',
            ].join('\r\n'),
            'latin1',
          );
          socket.write(Buffer.concat([response, textFrame('first-and-only')]));
        }
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('101 response and first frame in one packet deliver exactly one message (P1 regression)', async () => {
  const server = await startMergedHandshakeServer();
  const port = server.address().port;
  const messages = [];
  const errors = [];
  try {
    const client = await connectWsThroughProxy(
      { proxyUrl: `http://127.0.0.1:${port}`, host: '127.0.0.1', port },
      message => messages.push(message.data),
      error => errors.push(error.message),
    );
    await new Promise(resolve => setTimeout(resolve, 400));
    client.close();
    assert.deepEqual(messages, ['first-and-only'], `expected exactly one message, got ${JSON.stringify(messages)}`);
    assert.deepEqual(errors, []);
  } finally {
    server.close();
  }
});

test('CONNECT proxy waits for a fragmented request head instead of rejecting', async () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const child = spawn(process.execPath, [path.join(root, '..', 'tools', 'connect-proxy.mjs')], {
    env: { ...process.env, SPIKE_PROXY_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const proxyPort = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/PROXY_PORT=(\d+)/);
      if (match && output.includes('PROXY_READY')) resolve(Number(match[1]));
    });
    child.on('exit', code => reject(new Error(`proxy exited ${code}`)));
    setTimeout(() => reject(new Error('proxy did not become ready')), 5000).unref();
  });
  const echo = net.createServer(socket => socket.pipe(socket));
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  try {
    const response = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: proxyPort });
      let received = '';
      socket.on('data', chunk => {
        received += chunk.toString('latin1');
        if (received.includes('\r\n\r\n')) {
          socket.destroy();
          resolve(received);
        }
      });
      socket.on('error', reject);
      socket.write('CONN');
      setTimeout(() => socket.write('ECT 127.0.0.1:'), 20);
      setTimeout(() => socket.write(`${echo.address().port} HTTP/1.1\r\nHo`), 40);
      setTimeout(() => socket.write('st: 127.0.0.1\r\n\r\n'), 60);
    });
    assert.match(response, /^HTTP\/1\.1 200 Connection Established/);
  } finally {
    echo.close();
    child.kill('SIGTERM');
  }
});
