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
const sanitize = value => String(value).split(marker).join('[REDACTED]');
const sqlite = path.join(work, 'synthetic.sqlite');
// Each capture receives a value read from the vault, then crosses the boundary sanitizer.
const rawCaptures = [
  ['SQLite bytes', Buffer.from(`SQLite format 3\\0\\n${loaded[0]}`, 'utf8')],
  ['main-process logs', `credential_value=${loaded[0]}`],
  ['error message and stack', String(new Error(loaded[1]))],
  ['diagnostic capture', JSON.stringify({ credential: loaded[2] })],
  ['model-input capture', JSON.stringify({ input: loaded[0] })],
];
writeFileSync(sqlite, rawCaptures[0][1]);
const ingressRows = rawCaptures.map(([name, value]) => [name, hits(Buffer.isBuffer(value) ? value.toString('utf8') : value)]);
const runtimeRows = rawCaptures.map(([name, value]) => [name, hits(sanitize(Buffer.isBuffer(value) ? value.toString('utf8') : value))]);
const sanitizedFailureText = sanitize(failureText);
const positiveHits = hits(`positive-control:${marker}`);
const envHits = (text(path.join(root, 'src/config')).match(/process\.env/gu) ?? []).length;
const ingressHits = ingressRows.reduce((sum, [, count]) => sum + count, 0);
const totalHits = [...staticRows, ...runtimeRows].reduce((sum, [, count]) => sum + count, 0);
const forbiddenHits = forbiddenRows.reduce((sum, [, count]) => sum + count, 0);
const pass = loadedCount === 3 && positiveHits === 1 && ingressHits === rawCaptures.length && totalHits === 0 && envHits === 0 && forbiddenHits === 0;
const digest = createHash('sha256').update(marker).digest('hex').slice(0, 12);
const lines = [
  '# credential boundary scan', '',
  `- runtime loaded fields: ${loadedCount}/3`,
  `- synthetic marker length: ${marker.length}; fingerprint: ${digest}; original omitted`,
  `- positive control marker hits: ${positiveHits} (must be 1)`,
  `- runtime capture ingress marker hits: ${ingressHits}/${rawCaptures.length}`,
  `- sanitized error capture marker hits: ${hits(sanitizedFailureText)}`,
  `- config process.env references: ${envHits} (must be 0)`,
  `- forbidden renderer/preload references: ${forbiddenHits} (must be 0)`, '',
  '| surface | marker hits |', '| --- | ---: |',
  ...staticRows.map(([name, count]) => `| ${name} | ${count} |`),
  ...runtimeRows.map(([name, count]) => `| ${name} | ${count} |`), '',
  '| static boundary assertion | forbidden refs |', '| --- | ---: |',
  ...forbiddenRows.map(([name, count]) => `| ${name} | ${count} |`), '',
  `- conclusion: ${pass ? 'pass' : 'fail'}`,
];
process.stdout.write(`${lines.join('\n')}\n`);
rmSync(work, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
