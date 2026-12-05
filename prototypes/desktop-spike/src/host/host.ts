import fs from 'node:fs';
import path from 'node:path';
import { configDir, markerMatches, parseDotEnv, parsePort, redact } from './logic';
import { ReconnectController } from './reconnect';
import { connectWsThroughProxy } from './ws-client';
import { parseProxy } from '../proxy/proxy-connect';

const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (file: string) => {
    exec: (sql: string) => void;
    prepare: (sql: string) => {
      run: (...values: unknown[]) => { lastInsertRowid: number | bigint };
      get: () => unknown;
      all: () => unknown[];
    };
    close: () => void;
  };
};

function emit(event: Record<string, unknown>): void {
  process.stdout.write(`SPIKE_EVENT ${JSON.stringify({ at: Date.now(), ...event })}\n`);
}

function fail(stage: string, error: unknown): never {
  emit({ type: 'error', stage, message: redact(error instanceof Error ? error.message : String(error)) });
  process.exitCode = 1;
  // Never re-throw from an uncaughtException/unhandledRejection handler: that re-enters it.
  process.exit(1);
}

const directory = configDir();
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const envPath = path.join(directory, '.env');
const expectedPath = path.join(directory, '.expected-marker');
const dbPath = path.join(directory, 'spike.db');

let env: Record<string, string> = {};
let envLoaded = false;
let markerMatch = false;
try {
  env = parseDotEnv(fs.readFileSync(envPath, 'utf8'));
  envLoaded = true;
  const expected = fs.readFileSync(expectedPath, 'utf8').trim();
  markerMatch = markerMatches(env, expected);
} catch (error) {
  emit({
    type: 'config',
    loaded: false,
    markerMatch: false,
    directory: redact(directory),
    message: redact(error instanceof Error ? error.message : String(error)),
  });
}

if (envLoaded) {
  emit({
    type: 'config',
    loaded: true,
    markerMatch,
    directory: redact(directory),
    envFile: redact(envPath),
    cwd: redact(process.cwd()),
    requiredKeysPresent: ['SPIKE_CONFIG_MARKER', 'SPIKE_WS_PORT', 'SPIKE_WS_PROXY'].every(
      key => typeof env[key] === 'string' && env[key].length > 0,
    ),
  });
}

const db = new DatabaseSync(dbPath);
db.exec(
  'CREATE TABLE IF NOT EXISTS spike_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL)',
);
const insert = db.prepare('INSERT INTO spike_events (kind, payload, created_at) VALUES (?, ?, ?)');
insert.run(
  'sqlite_probe',
  JSON.stringify({ cwd: redact(process.cwd()), note: 'M0 spike write/read probe' }),
  new Date().toISOString(),
);
const countRow = db.prepare('SELECT COUNT(*) AS count FROM spike_events').get() as { count: number };
const lastRow = db.prepare('SELECT id, kind, payload, created_at FROM spike_events ORDER BY id DESC LIMIT 1').get();
const dbBytes = fs.readFileSync(dbPath);
const envLeaked = envLoaded && dbBytes.includes(Buffer.from(env.SPIKE_CONFIG_MARKER || '\u0000'));
emit({
  type: 'sqlite',
  wrote: true,
  rows: Number(countRow.count),
  lastRow,
  dbFile: redact(dbPath),
  directory: redact(path.dirname(dbPath)),
  envLeaked,
});

emit({
  type: 'ready',
  hostPid: process.pid,
  hostCwd: redact(process.cwd()),
  configDirectory: redact(directory),
});

const lifecycleLogPath = path.join(directory, 'sleep-wake-live.log');

function logLifecycle(event: string, detail?: Record<string, unknown>): void {
  const entry = { at: new Date().toISOString(), event, ...(detail ? { detail } : {}) };
  try {
    fs.appendFileSync(lifecycleLogPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    fs.chmodSync(lifecycleLogPath, 0o600);
  } catch (error) {
    emit({ type: 'error', stage: 'lifecycle-log', message: redact(String(error)) });
  }
  emit({ type: 'ws-lifecycle', event, ...(detail ?? {}) });
}

let ws: ReconnectController | null = null;
let received = 0;
const wsPort = parsePort(env.SPIKE_WS_PORT);
const proxyUrl = env.SPIKE_WS_PROXY;
// Parse/validate the configured proxy scheme up front so a bad .env fails with a
// clear lifecycle error instead of only inside the first connect attempt.
let proxyConfig: ReturnType<typeof parseProxy> | null = null;
if (proxyUrl) {
  try {
    proxyConfig = parseProxy(proxyUrl);
  } catch (error) {
    emit({ type: 'error', stage: 'proxy-config', message: redact(String(error)) });
    proxyConfig = null;
  }
}
if (wsPort !== null && proxyConfig) {
  ws = new ReconnectController({
    connect: handlers =>
      connectWsThroughProxy(
        { proxyUrl, host: '127.0.0.1', port: wsPort, path: '/' },
        message => handlers.onMessage(message),
        error => handlers.onError(error),
      ),
    onMessage: message => {
      received += 1;
      try {
        insert.run(
          'ws_message',
          JSON.stringify({ seq: received, body: message.data.slice(0, 500) }),
          new Date().toISOString(),
        );
      } catch (error) {
        emit({ type: 'error', stage: 'sqlite-ws', message: redact(String(error)) });
      }
      emit({
        type: 'ws',
        connected: true,
        viaProxy: true,
        proxy: redact(proxyUrl),
        messages: received,
        message: message.data.slice(0, 200),
      });
    },
    log: (event, detail) => {
      logLifecycle(event, { ...(detail ?? {}), proxy: redact(proxyUrl), messages: received });
    },
  });
  ws.start();
} else {
  emit({
    type: 'ws',
    connected: false,
    viaProxy: false,
    error: 'SPIKE_WS_PORT / SPIKE_WS_PROXY missing from placeholder .env',
  });
}

let stdinBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  stdinBuffer += chunk;
  const lines = stdinBuffer.split('\n');
  stdinBuffer = lines.pop() ?? '';
  for (const line of lines) {
    const command = line.trim();
    if (command === 'suspend') {
      logLifecycle('suspend', { proxy: proxyUrl ? redact(proxyUrl) : null, messages: received });
    } else if (command === 'resume') {
      logLifecycle('resume', { proxy: proxyUrl ? redact(proxyUrl) : null, messages: received });
      ws?.reconnectNow();
    }
  }
});
process.stdin.on('end', () => {
  // Electron keeps the pipe open for the host's lifetime; an early end only means no further control messages.
});

const shutdown = (): void => {
  ws?.stop();
  try {
    db.close();
  } catch {
    // ignore
  }
  emit({ type: 'stopped', hostPid: process.pid });
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', error => fail('uncaught', error));
process.on('unhandledRejection', error => fail('unhandled', error));
