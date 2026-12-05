import net from 'node:net';

const port = Number(process.env.SPIKE_PROXY_PORT ?? '0');
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('SPIKE_PROXY_PORT must be 0..65535');
  process.exit(2);
}

/** Minimal HTTP CONNECT proxy used only by the spike tests. */
const server = net.createServer(client => {
  client.once('data', chunk => {
    const head = chunk.toString('latin1');
    const match = head.match(/^CONNECT\s+([^\s:]+):(\d+)\s+HTTP\/1\.1/i);
    if (!match) {
      client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: match[1], port: Number(match[2]) }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest = head.slice(head.indexOf('\r\n\r\n') + 4);
      if (rest) upstream.write(rest, 'latin1');
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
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
