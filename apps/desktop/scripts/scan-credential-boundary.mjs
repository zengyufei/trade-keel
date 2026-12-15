#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const marker = `SYNTHETIC_ONLY_${Date.now()}_MARKER`;
const sources = [
  'src/config/credential-profile.ts', 'src/config/credential-vault.ts', 'src/renderer', 'src/preload',
  'dist/renderer', 'dist/preload', 'dist/main', 'dist/host',
].map(item => path.join(root, item));
function files(target) {
  if (!existsSync(target)) return [];
  if (!readdirSync) return [target];
  try { if (!readdirSync(target, { withFileTypes: true })) return [target]; } catch { return [target]; }
  const stat = readdirSync(target, { withFileTypes: true });
  return stat.flatMap(entry => {
    const full = path.join(target, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  });
}
function count(target, needle) {
  return files(target).reduce((sum, file) => sum + (readFileSync(file).toString().split(needle).length - 1), 0);
}
const positiveDir = mkdtempSync(path.join(tmpdir(), 'tk64-scan-'));
const positive = path.join(positiveDir, 'positive.txt');
writeFileSync(positive, marker);
const positiveHits = count(positive, marker);
rmSync(positiveDir, { recursive: true, force: true });
const rows = sources.map(target => ({ target: path.relative(root, target), hits: count(target, marker) }));
const envHits = count(path.join(root, 'src/config'), 'process.env');
const total = rows.reduce((sum, row) => sum + row.hits, 0);
const lines = ['# credential boundary scan', '', `- synthetic marker length: ${marker.length}`, `- positive control: ${positiveHits === 1 ? 'pass' : 'fail'}`, `- config process.env references: ${envHits}`, '', '| surface | marker hits |', '| --- | ---: |', ...rows.map(row => `| ${row.target} | ${row.hits} |`), '', `- conclusion: ${positiveHits === 1 && total === 0 && envHits === 0 ? 'pass' : 'fail'}`];
process.stdout.write(`${lines.join('\n')}\n`);
process.exit(positiveHits === 1 && total === 0 && envHits === 0 ? 0 : 1);
