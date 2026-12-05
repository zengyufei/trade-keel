import { URL } from 'node:url';

import { ProxyFailure } from './proxy-errors';
import { openTargetStream, parseProxy } from './proxy-connect';
import { httpGet } from './rest-client';
import { WsSession } from './ws-socket';

interface Options {
  mode: 'rest' | 'ws';
  proxyUrl: string;
  target: string;
  timeoutMs: number;
  recover: boolean;
  recoverAttempts: number;
  recoverDeadlineMs: number;
  adminPort: number | null;
  scheme: string | null;
}

function parseArgs(argv: string[]): Options {
  const [mode] = argv;
  if (mode !== 'rest' && mode !== 'ws') throw new Error('mode must be rest or ws');
  const options: Options = {
    mode,
    proxyUrl: '',
    target: '',
    timeoutMs: 5000,
    recover: false,
    recoverAttempts: 8,
    recoverDeadlineMs: 20000,
    adminPort: process.env.DESKTOP_ADMIN_PORT ? Number(process.env.DESKTOP_ADMIN_PORT) : null,
    scheme: process.env.DESKTOP_PROXY_SCHEME ?? null,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = (): string => {
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--proxy':
        options.proxyUrl = value();
        break;
      case '--target':
        options.target = value();
        break;
      case '--timeout':
        options.timeoutMs = parseDuration(value());
        break;
      case '--recover':
        options.recover = true;
        options.recoverAttempts = Number(value());
        break;
      case '--recover-deadline':
        options.recoverDeadlineMs = parseDuration(value());
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!options.proxyUrl || !options.target) throw new Error('--proxy and --target are required');
  return options;
}

function parseDuration(value: string): number {
  const match = /^(\d+)(ms|s)?$/.exec(value);
  if (!match) throw new Error(`bad duration: ${value}`);
  return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}

function targetTls(protocol: string): boolean {
  return protocol === 'https:' || protocol === 'wss:';
}

function pathOf(parsed: URL): string {
  return `${parsed.pathname}${parsed.search}` || '/';
}

async function openWs(options: Options, parsed: URL): Promise<WsSession> {
  const socket = await openTargetStream({
    proxy: parseProxy(options.proxyUrl, credentialsFromEnv()),
    host: parsed.hostname,
    port: Number(parsed.port || (targetTls(parsed.protocol) ? 443 : 80)),
    targetTls: targetTls(parsed.protocol),
    timeoutMs: options.timeoutMs,
  });
  return WsSession.upgrade({
    socket,
    host: parsed.hostname,
    port: Number(parsed.port || (targetTls(parsed.protocol) ? 443 : 80)),
    path: pathOf(parsed),
    timeoutMs: options.timeoutMs,
  });
}

function credentialsFromEnv(): { username: string; password: string } | undefined {
  const username = process.env.PROBE_PROXY_USER;
  const password = process.env.PROBE_PROXY_PASS;
  if (!username && !password) return undefined;
  return { username: username ?? '', password: password ?? '' };
}

async function adminGet(port: number, path: string): Promise<Record<string, unknown>> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  if (!response.ok) throw new Error(`admin ${path} returned ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

async function adminCuts(port: number, scheme: string): Promise<number> {
  const body = await adminGet(port, '/_admin/stats');
  const proxies = (body.proxies ?? {}) as Record<string, { cuts?: number }>;
  return proxies[scheme]?.cuts ?? 0;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function runRest(options: Options, parsed: URL): Promise<{ attempts: number; detail: string }> {
  const proxy = parseProxy(options.proxyUrl, credentialsFromEnv());
  const port = Number(parsed.port || (targetTls(parsed.protocol) ? 443 : 80));
  const socket = await openTargetStream({
    proxy,
    host: parsed.hostname,
    port,
    targetTls: targetTls(parsed.protocol),
    timeoutMs: options.timeoutMs,
  });
  try {
    const response = await httpGet(socket, parsed.hostname, port, pathOf(parsed), options.timeoutMs);
    if (response.status < 200 || response.status >= 300) {
      throw new ProxyFailure('error', `rest status ${response.status}`);
    }
    if (!/"(endpoint|run_id)"\s*:/.test(response.body)) {
      throw new ProxyFailure('error', 'rest body missing endpoint marker');
    }
    return { attempts: 1, detail: `status=${response.status}` };
  } finally {
    socket.destroy();
  }
}

async function runRecover(options: Options, parsed: URL): Promise<{ attempts: number; detail: string }> {
  if (!options.adminPort || !options.scheme) throw new Error('recover mode needs DESKTOP_ADMIN_PORT and DESKTOP_PROXY_SCHEME');
  const started = Date.now();
  let session = await openWs(options, parsed);
  const establishedMs = Date.now() - started;
  await session.send('matrix-probe');
  const echo = await session.receive();
  if (!echo.includes('matrix-probe')) throw new ProxyFailure('error', 'websocket echo did not round-trip');

  let cutObserved = false;
  const cutDeadline = Date.now() + options.recoverDeadlineMs;
  while (Date.now() < cutDeadline) {
    if ((await adminCuts(options.adminPort, options.scheme)) >= 1) {
      cutObserved = true;
      break;
    }
    await sleep(50);
  }
  if (!cutObserved) throw new ProxyFailure('error', 'proxy cut was not observed within deadline');
  const cutAtMs = Date.now() - started;
  session.close();

  await sleep(400);
  await adminGet(options.adminPort, `/_admin/fault?scheme=${options.scheme}&mode=none`);

  let attempts = 1;
  let recoveredAt = 0;
  let lastError: unknown = null;
  while (attempts <= options.recoverAttempts) {
    attempts += 1;
    try {
      const recovered = await openWs(options, parsed);
      await recovered.send('recovered');
      const reply = await recovered.receive();
      if (!reply.includes('recovered')) throw new ProxyFailure('error', 'recovered echo mismatch');
      await sleep(1500);
      recoveredAt = Date.now();
      recovered.close();
      return {
        attempts,
        detail: `established_ms=${establishedMs} cut_at_ms=${cutAtMs} recovery_ms=${recoveredAt - (started + cutAtMs)} final=recovered`,
      };
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw new ProxyFailure('disconnect', `reconnect exhausted after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

function field(name: string, value: string): string {
  return `${name}=${JSON.stringify(value)}`;
}

function report(options: Options, result: string, attempts: number, failureClass: string, detail: string): void {
  process.stdout.write(
    [
      `probe result=${result}`,
      `mode=${options.mode === 'ws' && options.recover ? 'recover' : options.mode}`,
      `proxy=${options.proxyUrl}`,
      `target=${options.target}`,
      `attempts=${attempts}`,
      `class=${failureClass}`,
      `detail=${field('message', detail)}`,
    ].join(' ') + '\n',
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const parsed = new URL(options.target);
  const started = Date.now();
  try {
    const outcome =
      options.mode === 'rest'
        ? await runRest(options, parsed)
        : options.recover
          ? await runRecover(options, parsed)
          : await (async () => {
              const session = await openWs(options, parsed);
              await session.send('matrix-probe');
              const reply = await session.receive();
              session.close();
              if (!reply.includes('matrix-probe')) throw new ProxyFailure('error', 'websocket echo mismatch');
              return { attempts: 1, detail: `echo=ok elapsed_ms=${Date.now() - started}` };
            })();
    report(options, 'expected', outcome.attempts, 'none', outcome.detail);
    process.exit(0);
  } catch (error) {
    const failure = error instanceof ProxyFailure ? error : new ProxyFailure('error', error instanceof Error ? error.message : String(error));
    report(options, 'unexpected', 1, failure.failureClass, failure.message);
    process.exit(1);
  }
}

void main();
