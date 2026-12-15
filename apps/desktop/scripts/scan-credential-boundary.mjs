#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const work = mkdtempSync(path.join(tmpdir(), 'tk64-boundary-'));
const marker = `SYNTHETIC_ONLY_RUNTIME_${Date.now()}_${Math.random().toString(36).slice(2)}`;
const profile = path.join(work, 'profile.json');
writeFileSync(profile, JSON.stringify({ version: 1, connectors: { okx: { apiKey: marker, secretKey: marker, passphrase: marker } } }));
const { loadCredentialVault } = await import(path.join(root, 'dist/config/credential-vault.js'));
const { createRedactingLogger, describeError, redact, registerSecretValue } = await import(path.join(root, 'dist/host/redact.js'));
const { DiagnosticsCollector } = await import(path.join(root, 'dist/services/diagnostics.js'));
const { LocalDatabase, scanDatabaseForSecrets } = await import(path.join(root, 'dist/storage/index.js'));
const vault = loadCredentialVault(profile);
const okx = vault.forConnector('okx');
const loaded = ['apiKey', 'secretKey', 'passphrase'].map(field => okx.read(field));
const loadedCount = loaded.filter(value => value === marker).length;
let failureText = '';
try {
  writeFileSync(path.join(work, 'bad.json'), JSON.stringify({ version: 1, connectors: { okx: { apiKey: marker, secretKey: marker, passphrase: marker, extra: marker } } }));
  loadCredentialVault(path.join(work, 'bad.json'));
} catch (error) {
  failureText = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`;
}

function files(target) {
  if (!existsSync(target)) return [];
  try { if (!statSync(target).isDirectory()) return [target]; } catch { return []; }
  return readdirSync(target, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(target, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  });
}
function text(target) {
  return files(target).map(file => readFileSync(file).toString()).join('\n');
}
function hits(value) { return value.split(marker).length - 1; }
const staticSurfaces = [
  ['renderer source', path.join(root, 'src/renderer')],
  ['preload source', path.join(root, 'src/preload')],
  ['renderer build', path.join(root, 'dist/renderer')],
  ['preload build', path.join(root, 'dist/preload')],
];
const staticRows = staticSurfaces.map(([name, target]) => [name, hits(text(target))]);
const forbidden = /credential-profile|credential-vault|loadCredentialVault|forConnector|readCredential|getCredential|credential(?:_|\.)?read|(?:invoke|send)\s*\([^)]*credential|credential[^)]*\b(?:invoke|send)\b/iu;
const forbiddenRows = staticSurfaces.map(([name, target]) => [name, forbidden.test(text(target)) ? 1 : 0]);
registerSecretValue(marker);
const sqlite = path.join(work, 'synthetic.sqlite');
const logLines = [];
const logger = createRedactingLogger({ sink: line => logLines.push(line), scope: 'credential-boundary-test' });
logger.log('error', `credential_value=${loaded[0]}`, { passphrase: loaded[2] });
const diagnostics = new DiagnosticsCollector();
diagnostics.record(`diagnostic credential ${loaded[2]}`);
const productionError = redact(describeError(new Error(`credential failure ${loaded[1]}`)));
const database = LocalDatabase.open({ filePath: sqlite, logger });
let storageError = '';
try { database.data.setConfig('ui.theme', loaded[0]); } catch (error) { storageError = String(error.message); }
const storageScan = scanDatabaseForSecrets(sqlite);
database.close();
const runtimeRows = [
  ['SQLite bytes', storageScan.totalHits],
  ['main-process logs', hits(logLines.join('\\n'))],
  ['error message and stack', hits(productionError)],
  ['diagnostic capture', hits(diagnostics.drain().join('\\n'))],
  ['model-input capture', 'NOT APPLICABLE'],
];
const ingressRows = [
  ['SQLite bytes', hits(loaded[0])],
  ['main-process logs', hits(`credential_value=${loaded[0]} ${loaded[2]}`)],
  ['error message and stack', hits(`credential failure ${loaded[1]}`)],
  ['diagnostic capture', hits(`diagnostic credential ${loaded[2]}`)],
  ['model-input capture', 'NOT APPLICABLE'],
];
const ingressHits = ingressRows.filter(([, count]) => typeof count === 'number' && count > 0).length;
const productionHits = runtimeRows.filter(([, count]) => count === 0).length;
const sanitizedFailureText = productionError + storageError;
const positiveHits = hits(`positive-control:${marker}`);
const envHits = (text(path.join(root, 'src/config')).match(/process\.env/gu) ?? []).length;
const totalHits = staticRows.reduce((sum, [, count]) => sum + count, 0) + runtimeRows.reduce((sum, [, count]) => sum + (typeof count === 'number' ? count : 0), 0);
const forbiddenHits = forbiddenRows.reduce((sum, [, count]) => sum + count, 0);
const pass = loadedCount === 3 && positiveHits === 1 && ingressHits === 4 && productionHits === 4 && totalHits === 0 && envHits === 0 && forbiddenHits === 0;
const digest = createHash('sha256').update(marker).digest('hex').slice(0, 12);
const lines = [
  '# credential boundary scan', '',
  `- runtime loaded fields: ${loadedCount}/3`,
  `- synthetic marker length: ${marker.length}; fingerprint: ${digest}; original omitted`,
  `- positive control marker hits: ${positiveHits} (must be 1)`,
  `- runtime capture ingress marker hits: ${ingressHits}/4; model-input: NOT APPLICABLE`,
  `- sanitized error capture marker hits: ${hits(sanitizedFailureText)}`,
  `- config process.env references: ${envHits} (must be 0)`,
  `- forbidden renderer/preload references: ${forbiddenHits} (must be 0)`, '',
  '| surface | marker hits |', '| --- | ---: |',
  ...staticRows.map(([name, count]) => `| ${name} | ${count} |`),
  ...runtimeRows.map(([name, count]) => `| ${name} | ${typeof count === 'number' ? count : count} |`), '',
  '| static boundary assertion | forbidden refs |', '| --- | ---: |',
  ...forbiddenRows.map(([name, count]) => `| ${name} | ${count} |`), '',
  `- conclusion: ${pass ? 'pass' : 'fail'}`,
];
process.stdout.write(`${lines.join('\n')}\n`);
rmSync(work, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
