#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const work = mkdtempSync(path.join(tmpdir(), 'tk64-boundary-'));
const profile = path.join(root, 'test/fixtures/credential-profile-valid.json');
const { loadCredentialVault } = await import(path.join(root, 'dist/config/credential-vault.js'));
const { createRedactingLogger, describeError, redact, registerSecretValue } = await import(path.join(root, 'dist/host/redact.js'));
const { DiagnosticsCollector } = await import(path.join(root, 'dist/services/diagnostics.js'));
const { LocalDatabase, scanDatabaseForSecrets } = await import(path.join(root, 'dist/storage/index.js'));
const vault = loadCredentialVault(profile, 'live');
const connector = vault.forConnector('okx');
const fields = ['apiKey', 'secretKey', 'passphrase'];
const loaded = fields.map(field => connector.read(field));
const loadedCount = loaded.filter(value => typeof value === 'string' && value.startsWith('SYNTHETIC_ONLY_')).length;
for (const value of loaded) registerSecretValue(value);
const fingerprint = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
const observations = new Map();
function observe(surface, field, args) {
  const strings = args.flatMap(value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).filter(item => typeof item === 'string') : []);
  const value = loaded[fields.indexOf(field)];
  const count = strings.reduce((sum, text) => sum + text.split(value).length - 1, 0);
  observations.set(`${surface}:${field}`, { count, fingerprint: fingerprint(strings.join('|')) });
}
function files(target) {
  if (!existsSync(target)) return [];
  try { if (!statSync(target).isDirectory()) return [target]; } catch { return []; }
  return readdirSync(target, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(target, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  });
}
function text(target) { return files(target).map(file => readFileSync(file).toString()).join('\n'); }
function countValue(content, value) { return Buffer.from(content).toString('utf8').split(value).length - 1; }
const staticSurfaces = [
  ['renderer source', path.join(root, 'src/renderer')], ['preload source', path.join(root, 'src/preload')],
  ['renderer build', path.join(root, 'dist/renderer')], ['preload build', path.join(root, 'dist/preload')],
];
const staticRows = staticSurfaces.map(([name, target]) => [name, loaded.reduce((sum, value) => sum + countValue(text(target), value), 0)]);
const forbidden = /credential-profile|credential-vault|loadCredentialVault|forConnector|readCredential|getCredential|credential(?:_|\.)?read|(?:invoke|send)\s*\([^)]*credential|credential[^)]*\b(?:invoke|send)\b/iu;
const forbiddenRows = staticSurfaces.map(([name, target]) => [name, forbidden.test(text(target)) ? 1 : 0]);

const logLines = [];
const logger = createRedactingLogger({ sink: line => logLines.push(line), scope: 'credential-boundary-test' });
const logStart = logLines.length;
for (const [index, field] of fields.entries()) {
  const message = `credential value ${loaded[index]}`;
  observe('logger', field, [message]);
  logger.log('error', message);
}
const logOutput = logLines.slice(logStart).join('\n');

const errorOutputs = [];
for (const [index, field] of fields.entries()) {
  const message = `credential failure ${loaded[index]}`;
  observe('error', field, [message]);
  errorOutputs.push(redact(describeError(new Error(message))));
}
const diagnostics = new DiagnosticsCollector();
for (const [index, field] of fields.entries()) {
  const message = `diagnostic credential ${loaded[index]}`;
  observe('diagnostics', field, [message]);
  diagnostics.record(message);
}
const diagnosticOutput = diagnostics.drain().join('\n');

const sqlitePath = path.join(work, 'boundary.sqlite3');
const database = LocalDatabase.open({ filePath: sqlitePath, logger });
const originalSetConfig = database.data.setConfig.bind(database.data);
for (const [index, field] of fields.entries()) {
  const args = ['ui.theme', loaded[index]];
  observe('sqlite', field, args);
  try {
    originalSetConfig(...args);
  } catch (error) {
    errorOutputs.push(redact(describeError(error)));
  }
}
database.close();
const sqliteScan = scanDatabaseForSecrets(sqlitePath);
const sqlitePaths = [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`].filter(file => existsSync(file));
const sqliteBytes = sqlitePaths.map(file => readFileSync(file));
const sqliteByteHits = sqliteBytes.reduce((sum, bytes) => sum + loaded.reduce((fieldSum, value) => fieldSum + countValue(bytes, value), 0), 0);
const sqliteScanHits = sqliteScan.totalHits;
const sqliteCoverage = existsSync(sqlitePath) && sqliteBytes.length >= 1;
const outputRows = [
  ['SQLite', sqliteScanHits + sqliteByteHits, sqliteCoverage],
  ['logger', loaded.reduce((sum, value) => sum + countValue(logOutput, value), 0), logLines.length >= fields.length],
  ['error', errorOutputs.reduce((sum, content) => sum + loaded.reduce((fieldSum, value) => fieldSum + countValue(content, value), 0), 0), errorOutputs.length >= fields.length],
  ['diagnostics', loaded.reduce((sum, value) => sum + countValue(diagnosticOutput, value), 0), diagnostics.count() === 0],
];
const ingressRows = outputRows.map(([surface]) => [surface, fields.map(field => observations.get(`${surface === 'SQLite' ? 'sqlite' : surface.toLowerCase()}:${field}`)?.count ?? 0)]);
const ingressComplete = ingressRows.every(([, counts]) => counts.length === fields.length && counts.every(count => count === 1));
const outputsClean = outputRows.every(([, count, covered]) => count === 0 && covered);
const modelFiles = [path.join(root, 'src')];
const modelInputReferences = modelFiles.reduce((sum, dir) => sum + (text(dir).match(/(?:model\s*\.\s*(?:invoke|generate|complete)|provider\s*\.\s*(?:invoke|generate|complete)|chatcompletion|generatecontent)/giu)?.length ?? 0), 0);
const modelDisposition = modelInputReferences === 0 ? 'NOT APPLICABLE' : 'REVIEW REQUIRED';
const positiveHits = loaded.reduce((sum, value) => sum + countValue(`independent-positive-control:${value}`, value), 0);
const envHits = (text(path.join(root, 'src/config')).match(/process\.env/gu) ?? []).length;
const forbiddenHits = forbiddenRows.reduce((sum, [, hits]) => sum + hits, 0);
const staticHits = staticRows.reduce((sum, [, hits]) => sum + hits, 0);
const pass = loadedCount === fields.length && ingressComplete && outputsClean && positiveHits === fields.length && envHits === 0 && forbiddenHits === 0 && staticHits === 0 && modelDisposition === 'NOT APPLICABLE';
const lines = [
  '# credential boundary scan', '', `- loaded fields: ${loadedCount}/${fields.length}`,
  `- positive-control hits: ${positiveHits}/${fields.length}`, `- config process.env references: ${envHits}`,
  `- renderer/preload forbidden references: ${forbiddenHits}`, `- model-input source references: ${modelInputReferences}; disposition: ${modelDisposition}`, '',
  '| surface | apiKey ingress | secretKey ingress | passphrase ingress | output hits | coverage |',
  '| --- | ---: | ---: | ---: | ---: | --- |',
  ...outputRows.map(([name, count, covered]) => {
    const ingress = ingressRows.find(([surface]) => surface === name)?.[1] ?? [];
    return `| ${name} | ${ingress[0] ?? 0} | ${ingress[1] ?? 0} | ${ingress[2] ?? 0} | ${count} | ${covered ? 'pass' : 'fail'} |`;
  }),
  `| model-input | N/A | N/A | N/A | N/A | ${modelDisposition} |`, '',
  `- SQLite byte files scanned: ${sqliteBytes.length}; registered-secret DB scanner hits: ${sqliteScanHits}; direct byte hits: ${sqliteByteHits}`,
  `- conclusion: ${pass ? 'pass' : 'fail'}`,
];
process.stdout.write(`${lines.join('\n')}\n`);
rmSync(work, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
