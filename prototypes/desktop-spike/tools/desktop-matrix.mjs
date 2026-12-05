// Runs the 36 desktop cells of the #10 proxy matrix against the real harness.
// Every cell gets its own harness process, kernel-assigned ports and raw dir.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..', '..');
const harnessBin = process.env.HARNESS_BIN ?? path.join(repo, 'prototypes/proxy-harness/.bin/harness');
const outDir = process.env.OUT_DIR ?? path.join(repo, 'output/issue-10/desktop');
const rawDir = path.join(outDir, 'raw');
const probeBin = path.join(root, 'dist/proxy/probe.js');
const canary = `canary_${crypto.randomBytes(12).toString('hex')}`;

fs.mkdirSync(rawDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(rawDir, '.canary'), canary, { mode: 0o600 });

const links = [
  { name: 'desktop-okx', endpoint: 'A' },
  { name: 'desktop-kline_service', endpoint: 'B' },
];
const schemes = ['http', 'https', 'socks5'];
const protos = ['rest', 'ws'];
const faults = ['unreachable', 'auth', 'cut'];

const specs = [];
for (const link of links) {
  for (const scheme of schemes) {
    for (const proto of protos) {
      specs.push({
        name: `success/${link.name}/${scheme}/${proto}`,
        cell: 'success',
        endpoint: link.endpoint,
        scheme,
        proto,
        // Target TLS is independent of the proxy scheme: https proxy + https
        // target, plus http proxy + wss and socks5 proxy + wss targets.
        targetTls: scheme === 'https' || proto === 'ws',
      });
    }
  }
}
for (const link of links) {
  for (const scheme of schemes) {
    for (const fault of faults) {
      specs.push({
        name: `fail/${link.name}/${scheme}/${fault}`,
        cell: 'fail',
        endpoint: link.endpoint,
        scheme,
        proto: 'rest',
        fault,
        wrongAuth: fault === 'auth',
        // The 36-grid 'unreachable' fault is accept-then-RST -> class=disconnect;
        // the refused (ECONNREFUSED -> class=unreachable) and timeout cases are the
        // separate supplementary cells in extra-cells.txt.
        expect_class: fault === 'auth' ? 'auth' : 'disconnect',
      });
    }
  }
}
for (const link of links) {
  for (const scheme of schemes) {
    specs.push({
      name: `reconnect/${link.name}/${scheme}`,
      cell: 'reconnect',
      endpoint: link.endpoint,
      scheme,
      proto: 'ws',
      fault: 'cut-after-connect',
      recover: true,
    });
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function withEnv(env, key, value) {
  return { ...env, [key]: value };
}

function startHarness(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(harnessBin, [], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    const timer = setTimeout(() => reject(new Error('harness did not become ready')), 10000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const line = output.split('\n').find(entry => entry.trim().startsWith('{'));
      if (!line) return;
      try {
        const info = JSON.parse(line);
        if (info.ready) {
          clearTimeout(timer);
          resolve({ child, info });
        }
      } catch {
        // Keep waiting for the readiness line.
      }
    });
    child.on('exit', code => reject(new Error(`harness exited ${code}`)));
  });
}

function stopHarness(child) {
  return new Promise(resolve => {
    child.once('exit', resolve);
    child.kill('SIGINT');
    setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000).unref();
  });
}

async function adminCall(port, route) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`);
  if (!response.ok) throw new Error(`${route} returned ${response.status}`);
  return response.json();
}

async function directCount(addr, port) {
  try {
    const body = await (await fetch(`http://${addr}:${port}/_admin/requests`)).json();
    return body.direct;
  } catch {
    return -1;
  }
}

function runProbe(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [probeBin, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk.toString()));
    child.stderr.on('data', chunk => (stderr += chunk.toString()));
    child.on('exit', code => resolve({ stdout, stderr, code }));
  });
}

function field(line, key) {
  const match = new RegExp(`(?:^|\\s)${key}=(?:"([^"]*)"|(\\S+))`).exec(line);
  return match ? (match[1] ?? match[2]) : '';
}

function targetUrl(entry, runId, proto, targetTls) {
  const tls = proto === 'ws' ? targetTls : targetTls;
  const port = tls ? entry.https_port : entry.http_port;
  const scheme = proto === 'ws' ? (tls ? 'wss' : 'ws') : tls ? 'https' : 'http';
  const suffix = proto === 'ws' ? 'ws' : 'rest/ok';
  return `${scheme}://${entry.addr}:${port}/${runId}/${suffix}`;
}

async function runCell(spec) {
  const slug = spec.name.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const dir = path.join(rawDir, slug);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const fault = spec.fault ?? 'none';
  let env = { ...process.env };
  env = withEnv(env, 'RUN_ID', slug);
  env = withEnv(env, 'CA_DIR', path.join(dir, 'ca'));
  env = withEnv(env, 'LOG_DIR', path.join(dir, 'logs'));
  env = withEnv(env, 'PROXY_AUTH_USER', 'proxy_user');
  env = withEnv(env, 'PROXY_AUTH_PASS', spec.wrongAuth ? `wrong_${canary}` : canary);
  env = withEnv(env, 'PROXY_FAULT', fault);
  env = withEnv(env, 'PROXY_CUT_DELAY_MS', '600');

  const { child, info } = await startHarness(env);
  try {
    const entry = info.endpoints[spec.endpoint];
    const proxyUrl = `${spec.scheme}://127.0.0.1:${info.proxies[spec.scheme]}`;
    const target = targetUrl(entry, info.run_id, spec.proto, Boolean(spec.targetTls));
    // The harness holds the wrong password in auth cells; the probe always sends
    // the real one, so the proxy rejects it with 407 / socks5 auth failure.
    let probeEnv = { ...process.env, NODE_EXTRA_CA_CERTS: info.ca_cert, PROBE_PROXY_USER: 'proxy_user', PROBE_PROXY_PASS: canary };
    probeEnv = withEnv(probeEnv, 'DESKTOP_ADMIN_PORT', String(info.admin_port));
    probeEnv = withEnv(probeEnv, 'DESKTOP_PROXY_SCHEME', spec.scheme);

    let args = [spec.proto, '--proxy', proxyUrl, '--target', target, '--timeout', '5s'];
    if (spec.recover) args = args.concat(['--recover', '8', '--recover-deadline', '20s']);
    const result = await runProbe(args, probeEnv);
    fs.writeFileSync(path.join(dir, 'probe.log'), `${result.stdout}${result.stderr}`, { mode: 0o600 });
    const line = result.stdout.trim().split('\n').at(-1) ?? '';
    const directA = await directCount(info.endpoints.A.addr, info.endpoints.A.http_port);
    const directB = await directCount(info.endpoints.B.addr, info.endpoints.B.http_port);
    const direct = directA < 0 || directB < 0 ? -1 : directA + directB;
    const cls = field(line, 'class');
    let status = 'FAIL';
    if (spec.recover) status = result.code === 0 && line.includes('final=recovered') ? 'pass' : 'FAIL';
    else if (spec.cell === 'fail') {
      status = result.code === 1 && cls === spec.expect_class ? 'pass' : 'FAIL';
    }
    else status = result.code === 0 ? 'pass' : 'FAIL';
    if (direct !== 0) status = 'FAIL';
    return {
      ...spec,
      status,
      class: cls || (status === 'pass' ? 'none' : 'error'),
      direct,
      detail: `${line} (exit=${result.code})`,
    };
  } finally {
    await stopHarness(child);
  }
}

function writeMatrix(file, header, rows, withExpect = false) {
  const columns = withExpect ? 'cell\tstatus\tclass\texpect_class\tdirect\tdetail' : 'cell\tstatus\tclass\tdirect\tdetail';
  const body = [`# ${header}`, '# 桌面链路：prototypes/desktop-spike 的 Node 代理栈（http/https/socks5 + TLS 解耦）', '', columns];
  for (const row of rows) {
    const line = withExpect
      ? `${row.name}\t${row.status}\t${row.class}\t${row.expect_class ?? ''}\t${row.direct}\t${row.detail}`
      : `${row.name}\t${row.status}\t${row.class}\t${row.direct}\t${row.detail}`;
    body.push(line);
  }
  fs.writeFileSync(path.join(outDir, file), `${body.join('\n')}\n`);
}

const results = [];
for (const spec of specs) {
  process.stderr.write(`cell ${spec.name}\n`);
  results.push(await runCell(spec));
}

writeMatrix('success-matrix.txt', '成功矩阵（桌面 12 格）', results.filter(r => r.cell === 'success'));
writeMatrix('fail-matrix.txt', '失败矩阵（桌面 18 格）', results.filter(r => r.cell === 'fail'), true);
writeMatrix('reconnect.txt', '重连矩阵（桌面 6 格）', results.filter(r => r.cell === 'reconnect'));

// Supplementary cells (NOT part of the 36-cell contract): they make the
// refused -> class=unreachable and silent-proxy -> class=timeout paths
// reproducible inside the evidence file itself (not just via exit codes).
async function runExtraCells() {
  const rows = [];

  // refused: accept listener closed -> client sees ECONNREFUSED -> class=unreachable
  {
    const slug = 'extra/refused';
    const dir = path.join(rawDir, 'extra_refused');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const env = { ...process.env };
    env.RUN_ID = 'extra_refused';
    env.CA_DIR = path.join(dir, 'ca');
    env.LOG_DIR = path.join(dir, 'logs');
    env.PROXY_AUTH_USER = 'proxy_user';
    env.PROXY_AUTH_PASS = canary;
    env.PROXY_FAULT = 'none';
    const { child, info } = await startHarness(env);
    try {
      const entry = info.endpoints.A;
      const proxyUrl = `http://127.0.0.1:${info.proxies.http}`;
      const target = targetUrl(entry, info.run_id, 'rest', false);
      const probeEnv = { ...process.env, NODE_EXTRA_CA_CERTS: info.ca_cert };
      await adminCall(info.admin_port, '/_admin/proxy/close?scheme=http');
      await sleep(150);
      const result = await runProbe(['rest', '--proxy', proxyUrl, '--target', target, '--timeout', '5s'], probeEnv);
      fs.writeFileSync(path.join(dir, 'probe.log'), `${result.stdout}${result.stderr}`, { mode: 0o600 });
      const line = result.stdout.trim().split('\n').at(-1) ?? '';
      const cls = field(line, 'class');
      rows.push({ name: slug, expect: 'unreachable', cls, status: result.code === 1 && cls === 'unreachable' ? 'pass' : 'FAIL', detail: `${line} (exit=${result.code})` });
    } finally {
      await stopHarness(child);
    }
  }

  // timeout: proxy accepts but never replies to CONNECT -> class=timeout
  {
    const slug = 'extra/timeout';
    const dir = path.join(rawDir, 'extra_timeout');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const silentSockets = new Set();
    const silent = net.createServer(socket => {
      silentSockets.add(socket);
      socket.on('close', () => silentSockets.delete(socket));
      socket.on('error', () => {});
      // Intentionally never respond.
    });
    await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
    try {
      const proxyUrl = `http://127.0.0.1:${silent.address().port}`;
      const target = 'http://127.0.0.1:9/extra/rest/ok';
      const result = await runProbe(['rest', '--proxy', proxyUrl, '--target', target, '--timeout', '1200ms'], { ...process.env });
      fs.writeFileSync(path.join(dir, 'probe.log'), `${result.stdout}${result.stderr}`, { mode: 0o600 });
      const line = result.stdout.trim().split('\n').at(-1) ?? '';
      const cls = field(line, 'class');
      rows.push({ name: slug, expect: 'timeout', cls, status: result.code === 1 && cls === 'timeout' ? 'pass' : 'FAIL', detail: `${line} (exit=${result.code})` });
    } finally {
      for (const socket of silentSockets) socket.destroy();
      silent.close();
    }
  }

  const body = [
    '# 补充 2 格（不计入 36 格契约）',
    '# 用途：36 格里 unreachable 是 accept 后 RST（class=disconnect）；这里单独覆盖',
    '#   refused（监听关闭 -> ECONNREFUSED -> class=unreachable）与 timeout（代理静默 -> class=timeout）两档。',
    '',
    'cell\texpect_class\tstatus\tclass\tdetail',
  ];
  for (const row of rows) body.push(`${row.name}\t${row.expect}\t${row.status}\t${row.cls}\t${row.detail}`);
  fs.writeFileSync(path.join(outDir, 'extra-cells.txt'), `${body.join('\n')}\n`);
  return rows;
}

const extraRows = await runExtraCells();

const directLines = ['# 零直连判定：端点记账，非代理源地址的请求即直连', '', 'cell\tdirect'];
let totalDirect = 0;
let unavailable = 0;
for (const row of results) {
  directLines.push(`${row.name}\t${row.direct}`);
  if (row.direct > 0) totalDirect += row.direct;
  if (row.direct < 0) unavailable += 1;
}
directLines.push('', `total_direct_requests=${totalDirect}`, `direct_unavailable_cells=${unavailable}`);
fs.writeFileSync(path.join(outDir, 'no-direct.txt'), `${directLines.join('\n')}\n`);

const canaryHits = [];
const walk = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name !== '.canary' && fs.readFileSync(full).includes(canary)) canaryHits.push(path.relative(outDir, full));
  }
};
walk(outDir);
const authHits = results.filter(row => row.detail.includes(canary) || row.detail.includes('wrong_')).length;
fs.writeFileSync(
  path.join(outDir, 'redaction.txt'),
  [
    `# 凭证脱敏实测（${new Date().toISOString()}）`,
    '# canary 每次运行随机生成，只经环境变量传给 harness 与 probe，命令回显不含值',
    `canary_length=${canary.length}`,
    `canary_hits=${canaryHits.length}`,
    `canary_hit_files=${canaryHits.length ? canaryHits.join(',') : 'none'}`,
    `auth_marker_hits=${authHits}`,
    'note: raw/ 下 probe 日志为按格证据，不写 canary；矩阵只把占位值写进 evidence',
  ].join('\n') + '\n',
);

const pass = results.filter(r => r.status === 'pass').length;
if (pass !== results.length) {
  console.error(`matrix: ${results.length - pass} cells did not pass`);
  process.exit(1);
}
const extraPass = extraRows.filter(r => r.status === 'pass').length;
if (extraPass !== extraRows.length) {
  console.error(`matrix: extra cells ${extraRows.length - extraPass} did not pass`);
  process.exit(1);
}
console.log(
  `matrix: ${results.length} desktop cells passed; direct=${totalDirect}; canary_hits=${canaryHits.length}; extra=${extraPass}/${extraRows.length}`,
);
