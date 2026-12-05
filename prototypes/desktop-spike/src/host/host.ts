import fs from 'node:fs';
import path from 'node:path';
import { configDir, markerMatches, parseDotEnv, parsePort, redact } from './logic';
import { connectWsThroughProxy } from './ws-client';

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

let ws: { close: () => void } | null = null;
const wsPort = parsePort(env.SPIKE_WS_PORT);
const proxyUrl = env.SPIKE_WS_PROXY;
if (wsPort !== null && proxyUrl) {
  let received = 0;
  connectWsThroughProxy(
    { proxyUrl, host: '127.0.0.1', port: wsPort, path: '/' },
    message => {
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
    error => {
      emit({
        type: 'ws-error',
        connected: false,
        viaProxy: true,
        proxy: redact(proxyUrl),
        messages: received,
        error: redact(error.message),
      });
    },
  )
    .then(client => {
      ws = client;
      emit({ type: 'ws', connected: true, viaProxy: true, proxy: redact(proxyUrl), messages: 0 });
    })
    .catch(error => {
      emit({
        type: 'ws',
        connected: false,
        viaProxy: true,
        proxy: redact(proxyUrl),
        error: redact(error instanceof Error ? error.message : String(error)),
      });
    });
} else {
  emit({
    type: 'ws',
    connected: false,
    viaProxy: false,
    error: 'SPIKE_WS_PORT / SPIKE_WS_PROXY missing from placeholder .env',
  });
}

const shutdown = (): void => {
  ws?.close();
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
