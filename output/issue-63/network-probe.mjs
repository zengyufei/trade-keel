import net from 'node:net';
const server = net.createServer();
server.once('error', error => {
  process.stdout.write(`network_probe_result=${error.code === 'EPERM' ? 'EPERM' : 'ERROR'}\n`);
  process.exitCode = error.code === 'EPERM' ? 0 : 1;
});
server.listen(0, '127.0.0.1', () => {
  server.close(() => { process.stdout.write('network_probe_result=NETWORK_ALLOWED\n'); process.exitCode = 1; });
});
