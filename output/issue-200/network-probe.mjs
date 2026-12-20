/**
 * 禁网建连探针（#200 证据）。
 *
 * 与 #62 证据同源的口径：在 OS 级 `deny network*` 沙箱内运行，连接外部地址必须以
 * `EPERM` 失败。若返回 `timeout` 或连接成功，说明沙箱没有真正断网，证据不成立。
 *
 * 用法：`node output/issue-200/network-probe.mjs`
 */

import net from 'node:net';

const TARGET_HOST = '1.1.1.1';
const TARGET_PORT = 443;
const TIMEOUT_MS = 5000;

const socket = net.connect({ host: TARGET_HOST, port: TARGET_PORT });

socket.setTimeout(TIMEOUT_MS);

socket.on('error', error => {
  const code = error && typeof error.code === 'string' ? error.code : 'unknown';
  process.stdout.write(`network_probe_result=${code}\n`);
  process.stdout.write(`network_probe_target=${TARGET_HOST}:${TARGET_PORT}\n`);
  process.exit(0);
});

socket.on('timeout', () => {
  socket.destroy();
  process.stdout.write('network_probe_result=timeout\n');
  process.stdout.write(`network_probe_target=${TARGET_HOST}:${TARGET_PORT}\n`);
  process.exit(1);
});

socket.on('connect', () => {
  socket.destroy();
  process.stdout.write('network_probe_result=connected\n');
  process.stdout.write(`network_probe_target=${TARGET_HOST}:${TARGET_PORT}\n`);
  process.exit(1);
});
