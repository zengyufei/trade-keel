import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { WsSession } from '../dist/proxy/ws-socket.js';
import { ProxyFailure } from '../dist/proxy/proxy-errors.js';
import { connectWsThroughProxy } from '../dist/host/ws-client.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function textFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

// WS server that completes the handshake, sends one text frame, then goes silent.
function fakeWsOnce() {
  return new Promise(resolve => {
    const sockets = new Set();
    const server = net.createServer(sock => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      let buf = Buffer.alloc(0);
      const onData = chunk => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        sock.removeListener('data', onData);
        const head = buf.subarray(0, end).toString('latin1');
        const key = /sec-websocket-key:\s*(\S+)/i.exec(head)[1];
        const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
        sock.write(
          [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${accept}`,
            '',
            '',
          ].join('\r\n'),
        );
        sock.write(textFrame('hello'));
      };
      sock.on('data', onData);
      sock.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, sockets }));
  });
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => resolve(socket));
    socket.once('error', reject);
  });
}

function startServer(script, env) {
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

test('ws idle: a session that keeps receiving stays up, then times out after the idle window', { timeout: 8000 }, async () => {
  process.env.SPIKE_WS_IDLE_MS = '300';
  const { server, sockets } = await fakeWsOnce();
  try {
    const socket = await connect(server.address().port);
    const session = await WsSession.upgrade({
      socket,
      host: '127.0.0.1',
      port: server.address().port,
      path: '/',
      timeoutMs: 1000,
    });
    const first = await session.receive();
    assert.equal(first, 'hello');
    // No more bytes: the idle deadline must fire with class=timeout.
    await assert.rejects(session.receive(), error => error instanceof ProxyFailure && error.failureClass === 'timeout');
    session.close();
  } finally {
    delete process.env.SPIKE_WS_IDLE_MS;
    for (const s of sockets) s.destroy();
    await new Promise(r => server.close(r));
  }
});

test('ws idle: a healthy connection keeps streaming well past the old 10 s session deadline', { timeout: 30000 }, async () => {
  const ws = await startServer('ws-server.mjs', { SPIKE_WS_PORT: '0' });
  const proxy = await startServer('connect-proxy.mjs', { SPIKE_PROXY_PORT: '0' });
  try {
    const messages = [];
    let errored = null;
    const client = await connectWsThroughProxy(
      { proxyUrl: `http://127.0.0.1:${proxy.port}`, host: '127.0.0.1', port: ws.port },
      message => messages.push(message.data),
      error => {
        errored = error;
      },
    );
    // The server emits ~1 message / 250 ms; keep the connection healthy for 15 s
    // (the previous code armTimeout'd a fixed 10 s session deadline and would have
    // killed it). It must stay open and keep receiving.
    const start = Date.now();
    while (Date.now() - start < 15000) {
      await new Promise(r => setTimeout(r, 250));
    }
    client.close();
    assert.equal(errored, null, 'healthy connection must not error out');
    assert.ok(messages.length > 20, `expected a steady stream over 15 s, got ${messages.length}`);
  } finally {
    ws.child.kill('SIGTERM');
    proxy.child.kill('SIGTERM');
  }
});
