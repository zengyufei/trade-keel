import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { connectWsThroughProxy } from '../dist/host/ws-client.js';

const root = path.dirname(fileURLToPath(import.meta.url));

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

// Minimal SOCKS5 server (RFC 1928 + RFC 1929 username/password) that always
// accepts the credentials and tunnels to any requested host:port. This exercises
// the host's socks5 path (the proxy stack only offers username/password auth).
function startSocks5() {
  return new Promise(resolve => {
    const server = net.createServer(client => {
      let buf = Buffer.alloc(0);
      let stage = 'greeting';
      const onData = chunk => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          if (stage === 'greeting') {
            if (buf.length < 2) return;
            const n = buf[1];
            if (buf.length < 2 + n) return;
            buf = buf.subarray(2 + n);
            client.write(Buffer.from([5, 2])); // choose username/password auth
            stage = 'auth';
          } else if (stage === 'auth') {
            if (buf.length < 2) return;
            const ulen = buf[1];
            if (buf.length < 2 + ulen + 1) return;
            const plen = buf[2 + ulen];
            if (buf.length < 3 + ulen + plen) return;
            buf = buf.subarray(3 + ulen + plen);
            client.write(Buffer.from([1, 0])); // auth success
            stage = 'request';
          } else if (stage === 'request') {
            if (buf.length < 4) return;
            const atyp = buf[3];
            let host = null;
            let offset = 0;
            if (atyp === 1) {
              if (buf.length < 10) return;
              host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
              offset = 8;
            } else if (atyp === 3) {
              const len = buf[4];
              if (buf.length < 5 + len + 2) return;
              host = buf.subarray(5, 5 + len).toString('utf8');
              offset = 5 + len;
            } else {
              client.destroy();
              return;
            }
            const port = buf.readUInt16BE(offset);
            buf = buf.subarray(offset + 2);
            stage = 'pipe';
            client.removeListener('data', onData);
            const upstream = net.connect({ host, port }, () => {
              client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
              if (buf.length > 0) upstream.write(buf);
              client.pipe(upstream);
              upstream.pipe(client);
            });
            upstream.on('error', () => client.destroy());
            client.on('error', () => upstream.destroy());
            return;
          } else {
            return;
          }
        }
      };
      client.on('data', onData);
      client.on('error', () => client.destroy());
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('host websocket client reaches the test server through a SOCKS5 proxy', async () => {
  const ws = await startServer('ws-server.mjs', { SPIKE_WS_PORT: '0' });
  const socks = await startSocks5();
  try {
    const messages = [];
    const client = await connectWsThroughProxy(
      {
        proxyUrl: `socks5://proxy_user:proxy_pass@127.0.0.1:${socks.port}`,
        host: '127.0.0.1',
        port: ws.port,
      },
      message => messages.push(message.data),
    );
    for (let i = 0; i < 50 && messages.length < 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    client.close();
    assert.ok(messages.length >= 2, `expected websocket messages through socks5, got ${messages.length}`);
    assert.equal(JSON.parse(messages[0]).source, 'spike-ws-server');
  } finally {
    ws.child.kill('SIGTERM');
    socks.server.close();
  }
});
