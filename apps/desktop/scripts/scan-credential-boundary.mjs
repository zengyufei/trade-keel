#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const work = mkdtempSync(path.join(tmpdir(), 'tk64-boundary-'));
const profile = path.join(root, 'test/fixtures/credential-profile-valid.json');
const fixtureValues = JSON.parse(readFileSync(profile, 'utf8')).connectors.okx;
const marker = fixtureValues.apiKey;
const { loadCredentialVault } = await import(path.join(root, 'dist/config/credential-vault.js'));
const { createRedactingLogger, describeError, redact, registerSecretValue } = await import(path.join(root, 'dist/host/redact.js'));
const { DiagnosticsCollector } = await import(path.join(root, 'dist/services/diagnostics.js'));
const { LocalDatabase, scanDatabaseForSecrets } = await import(path.join(root, 'dist/storage/index.js'));
const vault = loadCredentialVault(profile);
const connector = vault.forConnector('okx');
const loaded = ['apiKey', 'secretKey', 'passphrase'].map(field => connector.read(field));
const loadedCount = loaded.filter(value => typeof value === 'string' && value.startsWith('SYNTHETIC_ONLY_')).length;
for (const value of loaded) registerSecretValue(value);
const fingerprint = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
const ingress = new Map();
function observe(name, args) {
  const flat = args.flatMap(value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).filter(item => typeof item === 'string') : []);
  ingress.set(name, { hits: flat.reduce((sum, value) => sum + value.split(marker).length - 1, 0), fingerprint: fingerprint(flat.join('|')) });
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
function hits(value) { return String(value).split(marker).length - 1; }
const staticSurfaces = [
  ['renderer source', path.join(root, 'src/renderer')], ['preload source', path.join(root, 'src/preload')],
  ['renderer build', path.join(root, 'dist/renderer')], ['preload build', path.join(root, 'dist/preload')],
];
const staticRows = staticSurfaces.map(([name, target]) => [name, hits(text(target))]);
const forbidden = /credential-profile|credential-vault|loadCredentialVault|forConnector|readCredential|getCredential|credential(?:_|\.)?read|(?:invoke|send)\s*\([^)]*credential|credential[^)]*\b(?:invoke|send)\b/iu;
const forbiddenRows = staticSurfaces.map(([name, target]) => [name, forbidden.test(text(target)) ? 1 : 0]);
const errorInput = `credential failure ${loaded[0]}`;
observe('error', [errorInput]);
const errorOutput = redact(describeError(new Error(errorInput)));
const logLines = [];
const logger = createRedactingLogger({ sink: line => logLines.push(line), scope: 'credential-boundary-test' });
const logMessage = `credential_value=${loaded[0]}`;
const logFields = { scope: 'credential-boundary-test' };
observe('logger', [logMessage, logFields]);
logger.log('error', logMessage, logFields);
const diagnostics = new DiagnosticsCollector();
const diagnosticInput = `diagnostic credential ${loaded[0]}`;
observe('diagnostics', [diagnosticInput]);
diagnostics.record(diagnosticInput);
const diagnosticOutput = diagnostics.drain().join('\n');
const sqlitePath = path.join(work, 'boundary.sqlite3');
const database = LocalDatabase.open({ filePath: sqlitePath, logger });
const originalSetConfig = database.data.setConfig.bind(database.data);
const capturedSetConfig = (...args) => { observe('sqlite', args); return originalSetConfig(...args); };
try { capturedSetConfig('ui.theme', loaded[0]); } catch { /* Expected pre-SQL rejection; never print exception details. */ }
const sqliteScan = scanDatabaseForSecrets(sqlitePath);
const sqlitePaths = [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`];
const sqliteBytes = sqlitePaths.map(file => existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
const sqliteScanned = sqliteBytes.filter(bytes => bytes.length > 0).length;
database.close();
const sqliteByteHits = sqliteBytes.reduce((sum, bytes) => sum + hits(bytes.toString('utf8')), 0);
const outputRows = [
  ['SQLite', sqliteScan.totalHits + sqliteByteHits, sqliteScanned === 3],
  ['logger', hits(logLines.join('\n')), true],
  ['error', hits(errorOutput), true],
  ['diagnostics', hits(diagnosticOutput), true],
];
const modelFiles = ['src', 'test'].map(item => path.join(root, item));
const modelInputReferences = modelFiles.reduce((sum, dir) => sum + ((text(dir).match(/(?:provider|model[-_ ]input|chatcompletion|generatecontent)/giu) ?? []).length), 0);
const modelDisposition = modelInputReferences === 0 ? 'NOT APPLICABLE' : 'REVIEW REQUIRED';
const positiveHits = hits(`independent-positive-control:${marker}`);
const envHits = (text(path.join(root, 'src/config')).match(/process\.env/gu) ?? []).length;
const ingressRows = outputRows.map(([name]) => [name, ingress.get(name === 'SQLite' ? 'sqlite' : name === 'logger' ? 'logger' : name === 'error' ? 'error' : 'diagnostics')?.hits ?? 0]);
const ingressComplete = ingressRows.every(([, count]) => count === 1);
const outputsClean = outputRows.every(([, count, covered]) => count === 0 && covered);
const totalStaticHits = staticRows.reduce((sum, [, count]) => sum + count, 0);
const forbiddenHits = forbiddenRows.reduce((sum, [, count]) => sum + count, 0);
const pass = loadedCount === 3 && ingressComplete && outputsClean && positiveHits === 1 && envHits === 0 && forbiddenHits === 0 && modelDisposition === 'NOT APPLICABLE' && totalStaticHits === 0;
const rows = outputRows.map(([name, count, covered]) => `| ${name} | ${ingress.get(name === 'SQLite' ? 'sqlite' : name.toLowerCase())?.hits ?? 0} | ${count} | ${covered ? 'pass' : 'fail'} |`);
const lines = [
  '# credential boundary scan', '', `- loaded fields: ${loadedCount}/3`,
  `- positive control hits: ${positiveHits}`, `- config process.env references: ${envHits}`,
  `- renderer/preload forbidden references: ${forbiddenHits}`, `- model-input source references: ${modelInputReferences}; disposition: ${modelDisposition}`, '',
  '| surface | actual ingress hits | production-output hits | coverage |', '| --- | ---: | ---: | --- |', ...rows,
  `| model-input | N/A | N/A | ${modelDisposition} |`, '',
  `- conclusion: ${pass ? 'pass' : 'fail'}`,
];
process.stdout.write(`${lines.join('\n')}\n`);
rmSync(work, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
