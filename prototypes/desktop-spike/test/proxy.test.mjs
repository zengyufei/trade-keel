import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';

import { classifyNetworkError, ProxyFailure } from '../dist/proxy/proxy-errors.js';
import { openTargetStream, parseProxy } from '../dist/proxy/proxy-connect.js';

test('parseProxy keeps scheme, port and credentials independent of target TLS', () => {
  const http = parseProxy('http://127.0.0.1:3128');
  assert.equal(http.kind, 'http');
  assert.equal(http.port, 3128);
  const https = parseProxy('https://proxy.test');
  assert.equal(https.kind, 'https');
  assert.equal(https.port, 443);
  const socks = parseProxy('socks5://u:p@127.0.0.1:1080');
  assert.equal(socks.kind, 'socks5');
  assert.deepEqual(socks.credentials, { username: 'u', password: 'p' });
  assert.throws(() => parseProxy('ftp://127.0.0.1:1'), ProxyFailure);
});

test('network errors map to distinct matrix classes', () => {
  assert.equal(classifyNetworkError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 'p').failureClass, 'unreachable');
  assert.equal(classifyNetworkError(Object.assign(new Error('x'), { code: 'ECONNRESET' }), 'p').failureClass, 'disconnect');
  assert.equal(classifyNetworkError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), 'p').failureClass, 'timeout');
  assert.equal(classifyNetworkError(new Error('unexpected eof'), 'p').failureClass, 'disconnect');
});

function fakeProxy(status) {
  return new Promise(resolve => {
    const server = net.createServer(socket => {
      socket.once('data', chunk => {
        const head = chunk.toString('latin1');
        assert.match(head, /^CONNECT 127\.0\.0\.1:\d+ HTTP\/1\.1/);
        if (status === 407) socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        else socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('http CONNECT tunnel succeeds and 407 is reported as class=auth', async () => {
  const ok = await fakeProxy(200);
  const target = net.createServer(socket => socket.destroy());
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  try {
    const socket = await openTargetStream({
      proxy: parseProxy(`http://127.0.0.1:${ok.address().port}`),
      host: '127.0.0.1',
      port: target.address().port,
      targetTls: false,
      timeoutMs: 2000,
    });
    assert.equal(socket.destroyed, false);
    socket.destroy();
  } finally {
    ok.close();
    target.close();
  }

  const denied = await fakeProxy(407);
  try {
    await assert.rejects(
      openTargetStream({
        proxy: parseProxy(`http://127.0.0.1:${denied.address().port}`),
        host: '127.0.0.1',
        port: 9,
        targetTls: false,
        timeoutMs: 2000,
      }),
      error => error instanceof ProxyFailure && error.failureClass === 'auth',
    );
  } finally {
    denied.close();
  }
});
