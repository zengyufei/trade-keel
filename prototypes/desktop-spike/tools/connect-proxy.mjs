import net from 'node:net';

const port = Number(process.env.SPIKE_PROXY_PORT ?? '0');
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('SPIKE_PROXY_PORT must be 0..65535');
  process.exit(2);
}

/** Minimal HTTP CONNECT proxy used only by the spike tests. */
const server = net.createServer(client => {
  const maxHeadBytes = 16 * 1024;
  let pending = Buffer.alloc(0);

  const onData = chunk => {
    pending = Buffer.concat([pending, chunk]);
    const end = pending.indexOf('\r\n\r\n');
    if (end === -1) {
      if (pending.length > maxHeadBytes) {
        client.removeListener('data', onData);
        client.end('HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n');
      }
      return;
    }
    client.removeListener('data', onData);
    client.pause();
    const head = pending.subarray(0, end + 4).toString('latin1');
    const rest = pending.subarray(end + 4);
    const match = head.match(/^CONNECT\s+([^\s:]+):(\d+)\s+HTTP\/1\.1/i);
    if (!match) {
      client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: match[1], port: Number(match[2]) }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (rest.length > 0) upstream.write(rest);
      client.resume();
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  };
  client.on('data', onData);
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  console.log(`PROXY_PORT=${typeof address === 'object' && address ? address.port : port}`);
  console.log('PROXY_READY');
});

const stop = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
