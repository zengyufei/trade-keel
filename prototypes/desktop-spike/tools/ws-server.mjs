import crypto from 'node:crypto';
import http from 'node:http';

const port = Number(process.env.SPIKE_WS_PORT ?? '0');
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('SPIKE_WS_PORT must be 0..65535');
  process.exit(2);
}

const server = http.createServer((_request, response) => {
  response.writeHead(426, { 'content-type': 'text/plain' });
  response.end('websocket only');
});

server.on('upgrade', (request, socket) => {
  const key = request.headers['sec-websocket-key'];
  if (typeof key !== 'string') {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );

  let seq = 0;
  const timer = setInterval(() => {
    seq += 1;
    const payload = Buffer.from(JSON.stringify({ seq, source: 'spike-ws-server', at: Date.now() }));
    const header =
      payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
    try {
      socket.write(Buffer.concat([header, payload]));
    } catch {
      clearInterval(timer);
    }
  }, 250);
  socket.on('close', () => clearInterval(timer));
  socket.on('error', () => clearInterval(timer));
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  console.log(`WS_PORT=${typeof address === 'object' && address ? address.port : port}`);
  console.log('WS_READY');
});

const stop = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
