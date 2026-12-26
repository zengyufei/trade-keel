#!/usr/bin/env node
/**
 * 实盘只读同步（#65 / REQ-T7-02）的静态边界扫描。
 *
 * 扫描对象：`src/trade/live-sync.ts`、`src/main/live-sync-service.ts`、
 * `src/main/live-sync-fixture.ts` 与对应构建产物 `dist/**`。
 *
 * 扫描项：
 *
 * 1. **零写接口标识**：实盘只读相关源码与构建产物中不得出现下单 / 撤单 / 改单 /
 *    保护写接口标识，也不得出现交易所写端点字面量。
 * 2. **表述边界**：运行时可输出文案（去注释后的字符串与标识）不得出现禁用词。
 * 3. **双向隔离**：实盘模块不得 import #61 虚拟盘模块；#61 三个文件也不得 import 实盘模块。
 * 4. **依赖方向**：领域层实盘模块只允许 import 同目录相对模块；主进程实盘模块
 *    不得 import 写能力模块（传输口 / 保护 / 仓储 / 意图）。
 * 5. **环境变量**：实盘模块不得读取环境变量。
 *
 * 扫描自身带**阳性对照样本自检**：把一份写接口调用注入实盘源码副本后重扫，
 * 必须命中（证明扫描不是空转）。
 *
 * 用法：`node scripts/scan-live-readonly-boundary.mjs`（有违规时退出码 1）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripComments } from './scan-trade-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @typedef {{ id: string, file: string, detail: string }} Violation */

const LIVE_SOURCE_FILES = [
  'src/trade/live-sync.ts',
  'src/main/live-sync-service.ts',
  'src/main/live-sync-fixture.ts',
];

const LIVE_BUILD_FILES = [
  'dist/trade/live-sync.js',
  'dist/main/live-sync-service.js',
  'dist/main/live-sync-fixture.js',
];

/** #61 虚拟盘三文件：双向隔离的对照面。 */
const DEMO_FILES = [
  'src/trade/demo-sync.ts',
  'src/main/demo-sync-service.ts',
  'src/main/demo-sync-fixture.ts',
];

/** 写接口标识：下单 / 撤单 / 改单 / 保护 / 写能力传输入口。 */
const WRITE_INTERFACE_PATTERNS = [
  {
    id: '下单写入口标识',
    re: /\b(?:placeOrder|submitOrder|createOrder|newOrder|sendOrder|placeLimitOrder|placeMarketOrder|orderCreate)\b/g,
  },
  {
    id: '撤单写入口标识',
    re: /\b(?:cancelOrder|cancelAllOrders|revokeOrder|cancelIntent|cancelActiveOrder|orderCancel)\b/g,
  },
  {
    id: '改单写入口标识',
    re: /\b(?:modifyOrder|amendOrder|replaceOrder|editOrder|changeOrder|orderAmend)\b/g,
  },
  {
    id: '保护写入口标识',
    re: /\b(?:ensureProtection|createProtection|placeProtection|submitProtection|retireProtection|tightenProtection|transitionProtection)\b/g,
  },
  {
    id: '意图写入口标识',
    re: /\b(?:submitIntent|admitIntent|placeIntent|createIntent)\b/g,
  },
  {
    id: '写能力传输口标识',
    re: /\b(?:ExchangeTransport|FakeDemoTransport|HttpTransport|OkxTransport)\b/g,
  },
  {
    id: '交易所写端点字面量',
    re: /api\/v\d+\/(?:trade|account|asset)\b/gi,
  },
];

/** 表述边界：禁用词（只扫运行时可输出文案，注释中的否定性说明不算）。 */
const FORBIDDEN_WORD_PATTERNS = [
  { id: '禁用词：托管', re: /托管/g },
  { id: '禁用词：自动下单', re: /自动下单/g },
  { id: '禁用词：实盘执行', re: /实盘执行/g },
  { id: '禁用词：自动交易', re: /自动交易/g },
];

/** 领域层实盘模块允许 import 的同目录相对模块。 */
const ALLOWED_DOMAIN_IMPORTS = ['./modes', './errors', './decimal', './account-risk'];

/** 主进程实盘模块禁止 import 的写能力模块。 */
const FORBIDDEN_MAIN_IMPORTS = [
  'transport',
  'protection',
  'repository',
  'intent-admission',
  'order-intent',
  'demo-sync',
];

const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\s+['"]([^'"]+)['"]/g,
];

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

function readIfExists(relativePath) {
  const absolute = path.join(projectRoot, relativePath);
  if (!fs.existsSync(absolute)) return null;
  return fs.readFileSync(absolute, 'utf8');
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

/** 阳性对照：把写接口调用注入实盘源码副本，重扫必须命中（每个扫描项各命中一次）。 */
const POSITIVE_CONTROL_SAMPLES = [
  'const a = port => port.placeOrder({ side: "buy" });',
  'const b = port => port.cancelOrder("ord_1");',
  'const c = port => port.modifyOrder("ord_1");',
  'const d = port => port.ensureProtection("pos_1");',
  'const e = port => port.submitIntent("intent_1");',
  'const f = new ExchangeTransport();',
  'const g = "api/v5/trade/order";',
];

function positiveControlHits() {
  const source = readIfExists(LIVE_SOURCE_FILES[0]) ?? '';
  const control = `${source}\n${POSITIVE_CONTROL_SAMPLES.join('\n')}\n`;
  const perPattern = WRITE_INTERFACE_PATTERNS.map(pattern => ({
    id: pattern.id,
    count: countMatches(control, pattern.re),
  }));
  return { perPattern, total: perPattern.reduce((sum, row) => sum + row.count, 0) };
}

function scanLiveFiles() {
  const violations = [];
  const rows = [];
  const files = [...LIVE_SOURCE_FILES, ...LIVE_BUILD_FILES];
  for (const file of files) {
    const source = readIfExists(file);
    if (source === null) {
      violations.push({ id: '实盘只读文件缺失', file, detail: '未找到待扫描文件' });
      continue;
    }
    const runtime = stripComments(source);
    let writeHits = 0;
    for (const pattern of WRITE_INTERFACE_PATTERNS) {
      const count = countMatches(runtime, pattern.re);
      writeHits += count;
      if (count > 0) {
        violations.push({ id: pattern.id, file, detail: `命中 ${count} 次` });
      }
    }
    let wordHits = 0;
    for (const pattern of FORBIDDEN_WORD_PATTERNS) {
      const count = countMatches(runtime, pattern.re);
      wordHits += count;
      if (count > 0) {
        violations.push({ id: pattern.id, file, detail: `命中 ${count} 次` });
      }
    }
    const envHits = countMatches(runtime, /\bprocess\s*\.\s*env\b/g);
    if (envHits > 0) {
      violations.push({ id: '环境变量读取', file, detail: `命中 ${envHits} 次` });
    }
    rows.push({ file, writeHits, wordHits, envHits });
  }
  return { rows, violations };
}

function scanIsolation() {
  const violations = [];
  // 实盘模块不得 import #61 虚拟盘模块。
  for (const file of [...LIVE_SOURCE_FILES, ...LIVE_BUILD_FILES]) {
    const source = readIfExists(file);
    if (source === null) continue;
    for (const specifier of collectImportSpecifiers(stripComments(source))) {
      if (/(^|\/)demo-sync(\.js)?$/.test(specifier)) {
        violations.push({ id: '实盘模块不得 import 虚拟盘模块', file, detail: specifier });
      }
      if (file.startsWith('src/trade/')) {
        if (!ALLOWED_DOMAIN_IMPORTS.includes(specifier)) {
          violations.push({ id: '领域层实盘模块只能 import 同目录相对模块', file, detail: specifier });
        }
      } else {
        for (const forbidden of FORBIDDEN_MAIN_IMPORTS) {
          if (specifier.includes(forbidden)) {
            violations.push({ id: '主进程实盘模块不得 import 写能力模块', file, detail: specifier });
          }
        }
      }
    }
  }
  // #61 三文件不得 import 实盘模块（双向隔离）。
  for (const file of DEMO_FILES) {
    const source = readIfExists(file);
    if (source === null) continue;
    for (const specifier of collectImportSpecifiers(stripComments(source))) {
      if (/live-sync/.test(specifier)) {
        violations.push({ id: '虚拟盘模块不得 import 实盘模块', file, detail: specifier });
      }
    }
  }
  return violations;
}

function main() {
  const { rows, violations } = scanLiveFiles();
  const isolationViolations = scanIsolation();
  const control = positiveControlHits();
  const controlHits = control.total;
  const uncoveredPatterns = control.perPattern.filter(row => row.count === 0);

  const writeHits = rows.reduce((sum, row) => sum + row.writeHits, 0);
  const wordHits = rows.reduce((sum, row) => sum + row.wordHits, 0);
  const envHits = rows.reduce((sum, row) => sum + row.envHits, 0);
  const allViolations = [...violations, ...isolationViolations];
  const pass = allViolations.length === 0 && controlHits > 0 && uncoveredPatterns.length === 0;

  const lines = [
    '# live readonly boundary scan',
    '',
    `- scanned live files: ${rows.length}`,
    `- write-interface identifier hits: ${writeHits}`,
    `- forbidden-word hits: ${wordHits}`,
    `- process.env hits: ${envHits}`,
    `- isolation violations: ${isolationViolations.length}`,
    `- positive-control hits: ${controlHits}`,
    '',
    '| positive control | hits |',
    '| --- | ---: |',
    ...control.perPattern.map(row => `| ${row.id} | ${row.count} |`),
    '',
    '| file | write hits | forbidden words | env |',
    '| --- | ---: | ---: | ---: |',
    ...rows.map(row => `| ${row.file} | ${row.writeHits} | ${row.wordHits} | ${row.envHits} |`),
    '',
  ];
  if (!pass) {
    lines.push('| violation | file | detail |', '| --- | --- | --- |');
    for (const violation of allViolations) {
      lines.push(`| ${violation.id} | ${violation.file} | ${violation.detail} |`);
    }
    lines.push('');
  }
  lines.push(`- conclusion: ${pass ? 'pass' : 'fail'}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exit(pass ? 0 : 1);
}

main();
