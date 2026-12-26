#!/usr/bin/env node
/**
 * #67 安全演练 / 闸门就绪件的静态边界扫描。
 *
 * 扫描对象（对应 `dist/**` 产物若存在则一并扫描）：
 *
 * - `src/trade/live-safety.ts`
 * - `src/main/live-safety-service.ts`
 * - `scripts/drill-live-safety.mjs`
 *
 * 扫描项：
 *
 * 1. **零写接口标识**：不得出现下单 / 撤单 / 改单 / 保护写 / 意图写 / 设置杠杆 /
 *    提币 / 划转 / 交易所写端点字面量；
 * 2. **领域层依赖方向**：`src/trade/live-safety.ts` 只允许同目录相对 import，
 *    禁 `node:` / `../main` / `../config` / `../host` / `../storage`；
 * 3. **无网络能力**：领域层禁 `fetch` / `WebSocket` / `okx.com` / 外部 URL；
 * 4. **不读环境变量**：三段新源文件均禁 `process.env`；
 * 5. **凭证值零字面量**：`SYNTHETIC_ONLY_*` 占位值不得作为字面量写进源文件。
 *
 * 扫描自身带**阳性对照样本自检**：把注入样本拼进源码副本后重扫，每一类规则都必须命中
 * （证明扫描不是空转）。
 *
 * 用法：`node scripts/scan-live-safety-boundary.mjs`（有违规时退出码 1）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripComments } from './scan-trade-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SOURCE_FILES = [
  'src/trade/live-safety.ts',
  'src/main/live-safety-service.ts',
  'scripts/drill-live-safety.mjs',
];

const BUILD_FILES = [
  'dist/trade/live-safety.js',
  'dist/main/live-safety-service.js',
];

const DOMAIN_FILE = 'src/trade/live-safety.ts';

/** 写接口 / 写端点标识。 */
const WRITE_PATTERNS = [
  {
    id: '下单写入口标识',
    re: /\b(?:placeOrder|createOrder)\b/g,
  },
  {
    id: '撤单写入口标识',
    re: /\bcancelOrder\b/g,
  },
  {
    id: '改单写入口标识',
    re: /\b(?:modifyOrder|amendOrder)\b/g,
  },
  {
    id: '保护写入口标识',
    re: /\bensureProtection\b/g,
  },
  {
    id: '意图写入口标识',
    re: /\bsubmitIntent\b/g,
  },
  {
    id: '账户写入口标识',
    re: /\b(?:setLeverage|withdraw|transfer)\b/g,
  },
  {
    id: '交易所写端点字面量',
    re: /api\/v\d+\/(?:trade|account|asset)\b/gi,
  },
];

/** 领域层禁止的依赖方向与非网络能力。 */
const DOMAIN_FORBIDDEN_IMPORTS = ['node:', '../main', '../config', '../host', '../storage'];
const DOMAIN_FORBIDDEN_CAPABILITIES = [
  { id: '领域层 fetch 调用', re: /\bfetch\s*\(/g },
  { id: '领域层 WebSocket', re: /\bWebSocket\b/g },
  { id: '交易所域名', re: /\b(?:www\.)?okx\.com\b/gi },
  { id: '领域层外部 URL', re: /\bhttps?:\/\//g },
];

/** 三段文件均禁环境变量读取。 */
const ENV_PATTERN = /\bprocess\s*\.\s*env\b/g;

/** 占位凭证值形态：不得作为字面量出现在源文件中。 */
const CREDENTIAL_LITERAL = /SYNTHETIC_ONLY_[A-Za-z0-9_-]+/g;

const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\s+['"]([^'"]+)['"]/g,
];

function readIfExists(relativePath) {
  const absolute = path.join(projectRoot, relativePath);
  if (!fs.existsSync(absolute)) return null;
  return fs.readFileSync(absolute, 'utf8');
}

function collectImportSpecifiers(source) {
  const specifiers = [];
  for (const pattern of IMPORT_SPECIFIER_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    let matched = re.exec(source);
    while (matched !== null) {
      specifiers.push(matched[1]);
      matched = re.exec(source);
    }
  }
  return specifiers;
}

function countMatches(source, re) {
  const pattern = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let count = 0;
  let matched = pattern.exec(source);
  while (matched !== null) {
    count += 1;
    if (matched.index === pattern.lastIndex) pattern.lastIndex += 1;
    matched = pattern.exec(source);
  }
  return count;
}

/** 阳性对照：每一类规则至少一条样本；每条样本必须被对应规则命中。 */
const POSITIVE_CONTROLS = [
  { id: '下单写入口标识', sample: 'const a = port => port.placeOrder({ side: "buy" });' },
  { id: '撤单写入口标识', sample: 'const b = port => port.cancelOrder("ord_1");' },
  { id: '改单写入口标识', sample: 'const c = port => port.amendOrder("ord_1");' },
  { id: '保护写入口标识', sample: 'const d = port => port.ensureProtection("pos_1");' },
  { id: '意图写入口标识', sample: 'const e = port => port.submitIntent("intent_1");' },
  { id: '账户写入口标识', sample: 'const f = port => port.withdraw("USDT");' },
  { id: '账户写入口标识', sample: 'const g = port => port.transfer({ amount: "1" });' },
  { id: '交易所写端点字面量', sample: 'const h = "api/v5/trade/order";' },
  { id: '环境变量读取', sample: 'const i = process.env.TK67_PROBE;' },
  { id: '凭证值字面量', sample: 'const j = "SYNTHETIC_ONLY_TK67_PROBE_VALUE";' },
  { id: '领域层依赖方向', sample: 'import { readFileSync } from "node:fs";' },
  { id: '领域层外部 URL', sample: 'const k = "https://example.test/probe";' },
  { id: '领域层 fetch 调用', sample: 'const l = () => fetch("https://example.test/");' },
  { id: '领域层 WebSocket', sample: 'const m = new WebSocket("wss://example.test/");' },
];

function positiveControlHits() {
  const domain = readIfExists(DOMAIN_FILE) ?? '';
  const drill = readIfExists(SOURCE_FILES[2]) ?? '';
  const controlSource = `${domain}\n${drill}\n${POSITIVE_CONTROLS.map(row => row.sample).join('\n')}\n`;
  const runtime = stripComments(controlSource);
  const results = [];
  for (const control of POSITIVE_CONTROLS) {
    let hits = 0;
    const writePattern = WRITE_PATTERNS.find(pattern => pattern.id === control.id);
    if (writePattern !== undefined) hits = countMatches(runtime, writePattern.re);
    const capability = DOMAIN_FORBIDDEN_CAPABILITIES.find(pattern => pattern.id === control.id);
    if (capability !== undefined) hits = countMatches(runtime, capability.re);
    if (control.id === '环境变量读取') hits = countMatches(runtime, ENV_PATTERN);
    if (control.id === '凭证值字面量') hits = countMatches(controlSource, CREDENTIAL_LITERAL);
    if (control.id === '领域层依赖方向') {
      const specifiers = collectImportSpecifiers(runtime);
      hits = specifiers.filter(specifier =>
        DOMAIN_FORBIDDEN_IMPORTS.some(prefix => specifier.startsWith(prefix)),
      ).length;
    }
    results.push({ id: control.id, hits });
  }
  return results;
}

function scanFiles() {
  const violations = [];
  const rows = [];
  for (const file of [...SOURCE_FILES, ...BUILD_FILES]) {
    const source = readIfExists(file);
    if (source === null) {
      if (BUILD_FILES.includes(file)) continue; // 未构建时跳过产物，不判违规。
      violations.push({ id: '待扫描文件缺失', file, detail: '未找到源文件' });
      continue;
    }
    const runtime = stripComments(source);
    let writeHits = 0;
    for (const pattern of WRITE_PATTERNS) {
      const hits = countMatches(runtime, pattern.re);
      writeHits += hits;
      if (hits > 0) violations.push({ id: pattern.id, file, detail: `命中 ${hits} 次` });
    }
    const envHits = countMatches(runtime, ENV_PATTERN);
    if (envHits > 0) violations.push({ id: '环境变量读取', file, detail: `命中 ${envHits} 次` });

    // 凭证值字面量：注释也算（占位值不得写进源文件任何位置）。
    const literalHits = countMatches(source, CREDENTIAL_LITERAL);
    if (literalHits > 0) {
      violations.push({ id: '凭证值字面量', file, detail: `命中 ${literalHits} 次` });
    }

    let domainHits = 0;
    if (file === DOMAIN_FILE || file === 'dist/trade/live-safety.js') {
      for (const specifier of collectImportSpecifiers(runtime)) {
        if (DOMAIN_FORBIDDEN_IMPORTS.some(prefix => specifier.startsWith(prefix))) {
          domainHits += 1;
          violations.push({ id: '领域层依赖方向', file, detail: specifier });
        }
      }
      for (const pattern of DOMAIN_FORBIDDEN_CAPABILITIES) {
        const hits = countMatches(runtime, pattern.re);
        domainHits += hits;
        if (hits > 0) violations.push({ id: pattern.id, file, detail: `命中 ${hits} 次` });
      }
    }
    rows.push({ file, writeHits, envHits, literalHits, domainHits });
  }
  return { rows, violations };
}

function main() {
  const { rows, violations } = scanFiles();
  const control = positiveControlHits();
  const controlHits = control.reduce((sum, row) => sum + row.hits, 0);
  const uncoveredControls = control.filter(row => row.hits === 0);
  const writeHits = rows.reduce((sum, row) => sum + row.writeHits, 0);
  const envHits = rows.reduce((sum, row) => sum + row.envHits, 0);
  const literalHits = rows.reduce((sum, row) => sum + row.literalHits, 0);
  const domainHits = rows.reduce((sum, row) => sum + row.domainHits, 0);
  const pass =
    violations.length === 0 &&
    controlHits > 0 &&
    uncoveredControls.length === 0 &&
    control.length >= 6;

  const lines = [
    '# live safety boundary scan',
    '',
    `- scanned source files: ${rows.filter(row => SOURCE_FILES.includes(row.file)).length}`,
    `- scanned build files: ${rows.filter(row => BUILD_FILES.includes(row.file)).length}`,
    `- write-interface identifier hits: ${writeHits}`,
    `- process.env hits: ${envHits}`,
    `- credential literal hits: ${literalHits}`,
    `- domain direction / capability hits: ${domainHits}`,
    `- positive-control classes: ${control.length}`,
    `- positive-control hits: ${controlHits}`,
    '',
    '| file | write | env | credential | domain |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...rows.map(row => `| ${row.file} | ${row.writeHits} | ${row.envHits} | ${row.literalHits} | ${row.domainHits} |`),
    '',
    '| positive control | hits |',
    '| --- | ---: |',
    ...control.map(row => `| ${row.id} | ${row.hits} |`),
    '',
  ];
  if (!pass) {
    lines.push('| violation | file | detail |', '| --- | --- | --- |');
    for (const violation of violations) {
      lines.push(`| ${violation.id} | ${violation.file} | ${violation.detail} |`);
    }
    for (const row of uncoveredControls) {
      lines.push(`| 阳性对照未命中 | ${row.id} | hits=0 |`);
    }
    lines.push('');
  }
  lines.push(`- conclusion: ${pass ? 'pass' : 'fail'}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exit(pass ? 0 : 1);
}

main();
