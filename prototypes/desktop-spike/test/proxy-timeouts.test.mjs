import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';

import { ProxyFailure } from '../dist/proxy/proxy-errors.js';
import { openTargetStream, parseProxy } from '../dist/proxy/proxy-connect.js';

function listen(handler) {
  return new Promise(resolve => {
    const server = net.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('silent proxy -> openTargetStream rejects with class=timeout', { timeout: 8000 }, async () => {
  const sockets = new Set();
  const silent = await listen(socket => {
    sockets.add(socket);
    socket.on('data', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    // never respond
  });
  try {
    await assert.rejects(
      openTargetStream({
        proxy: parseProxy(`http://127.0.0.1:${silent.address().port}`),
        host: '127.0.0.1',
        port: 9,
        targetTls: false,
        timeoutMs: 300,
      }),
      error => error instanceof ProxyFailure && error.failureClass === 'timeout',
    );
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise(r => silent.close(r));
  }
});

test('RST after CONNECT request -> class=disconnect', async () => {
  const rst = await listen(socket => {
    socket.on('error', () => {});
    socket.destroy(); // abrupt close, no response
  });
  try {
    await assert.rejects(
      openTargetStream({
        proxy: parseProxy(`http://127.0.0.1:${rst.address().port}`),
        host: '127.0.0.1',
        port: 9,
        targetTls: false,
        timeoutMs: 1000,
      }),
      error => error instanceof ProxyFailure && error.failureClass === 'disconnect',
    );
  } finally {
    await new Promise(r => rst.close(r));
  }
});

test('refused proxy port -> class=unreachable', async () => {
  const tmp = await listen(() => {});
  const port = tmp.address().port;
  await new Promise(r => tmp.close(r)); // now nothing listens on port
  await assert.rejects(
    openTargetStream({
      proxy: parseProxy(`http://127.0.0.1:${port}`),
      host: '127.0.0.1',
      port: 9,
      targetTls: false,
      timeoutMs: 1000,
    }),
    error => error instanceof ProxyFailure && error.failureClass === 'unreachable',
  );
});

test('CONNECT 200 + extra bytes in one packet are preserved for the next phase', async () => {
  const proxy = await listen(socket => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\nX');
    });
    socket.on('error', () => {});
  });
  try {
    const socket = await openTargetStream({
      proxy: parseProxy(`http://127.0.0.1:${proxy.address().port}`),
      host: '127.0.0.1',
      port: 9,
      targetTls: false,
      timeoutMs: 1000,
    });
    const first = await new Promise((resolve, reject) => {
      socket.once('data', chunk => resolve(chunk.toString('latin1')));
      socket.once('error', reject);
      setTimeout(() => reject(new Error('no leftover byte')), 1000);
    });
    socket.destroy();
    assert.equal(first, 'X');
  } finally {
    await new Promise(r => proxy.close(r));
  }
});
