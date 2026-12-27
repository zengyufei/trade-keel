#!/usr/bin/env node
/**
 * #68 崩溃 / 休眠恢复的静态边界扫描（`npm run scan:recovery`）。
 *
 * 扫描对象（只扫本切片五个文件；对应 `dist/` 产物若存在则一并扫描）：
 *
 * - `src/trade/live-recovery.ts`（领域状态机：零 IO、零 import）
 * - `src/main/power-lifecycle-bridge.ts`（电源端口：成员白名单 + 只读断言）
 * - `src/main/live-recovery-service.ts`（编排：只写审计，不调交易写接口）
 * - `src/main/live-recovery-wiring.ts`（装配：闸门缓存 + 仓储透传）
 * - `scripts/drill-live-recovery.mjs`（五场景演练）
 *
 * 扫描项：
 *
 * 1. **零写接口标识**：下单 / 撤单 / 改单 / 保护写 / 意图写 / 账户写 / 交易所写端点；
 * 2. **禁网络**：`fetch` / `WebSocket` / 交易所域名 / 外部 URL；
 * 3. **禁环境变量**：`process.env`；
 * 4. **凭证占位 / 键值字面量零出现**；
 * 5. **禁裸 SQL 写审计**：审计只走 `appendAuditEvent`；
 * 6. **禁自建数据库连接 / 仓储**：本切片只复用会话既有仓储；
 * 7. **禁 renderer 运行时引用**：新文件不得 import 渲染层；
 * 8. **领域层依赖方向**：`src/trade/live-recovery.ts` 只允许同目录相对 import（当前为 0 import）；
 * 9. **端口成员白名单**：`PowerLifecyclePort` 只允许 `{ name, writable, subscribe }`；
 * 10. **只读断言必须为 true**：`POWER_LIFECYCLE_PORT_IS_READ_ONLY` 与类型别名同在且为 true；
 * 11. **`arm()` 生产调用 0**：四个生产源文件不得出现 `arm()`（本票不实现重新启用）。
 *
 * 扫描自身带**阳性对照样本自检**：每一类规则至少一条样本，且必须被对应规则命中
 * （证明扫描不是空转）。
 *
 * 用法：`node scripts/scan-live-recovery-boundary.mjs`（有违规时退出码 1）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripComments } from './scan-trade-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 本切片源文件（只扫这五个）。 */
const SOURCE_FILES = [
  'src/trade/live-recovery.ts',
  'src/main/power-lifecycle-bridge.ts',
  'src/main/live-recovery-service.ts',
  'src/main/live-recovery-wiring.ts',
  'scripts/drill-live-recovery.mjs',
];

/** 对应构建产物（同口径；未构建时跳过，不判违规）。 */
const BUILD_FILES = [
  'dist/trade/live-recovery.js',
  'dist/main/power-lifecycle-bridge.js',
  'dist/main/live-recovery-service.js',
  'dist/main/live-recovery-wiring.js',
];

const DOMAIN_FILE = 'src/trade/live-recovery.ts';
const BRIDGE_FILE = 'src/main/power-lifecycle-bridge.ts';

/** 端口接口上允许存在的成员（其余一律判为写方法）。 */
const PORT_ALLOWED_MEMBERS = new Set(['name', 'writable', 'subscribe']);

/** 四个生产源文件（`arm()` 生产调用必须为 0）。 */
const PRODUCTION_FILES = [
  'src/trade/live-recovery.ts',
  'src/main/power-lifecycle-bridge.ts',
  'src/main/live-recovery-service.ts',
  'src/main/live-recovery-wiring.ts',
];

const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\s+['"]([^'"]+)['"]/g,
];

/** 凭证形态字面量（键名 + 4 字符以上取值）。 */
const CREDENTIAL_LITERAL_PATTERN =
  /(?:api[_-]?key|apikey|secret|token|passphrase|password|credential|signature)\s*[:=]\s*["'][^"'\n]{4,}["']/gi;

/** 占位凭证值形态（不得作为字面量出现在源文件任何位置，注释也算）。 */
const CREDENTIAL_PLACEHOLDER = /SYNTHETIC_ONLY_[A-Za-z0-9_-]+/g;

const RULES = [
  {
    id: '下单写入口标识',
    check: source => countMatches(source, /\b(?:placeOrder|createOrder)\b/g),
  },
  {
    id: '撤单写入口标识',
    check: source => countMatches(source, /\bcancelOrder\b/g),
  },
  {
    id: '改单写入口标识',
    check: source => countMatches(source, /\b(?:modifyOrder|amendOrder)\b/g),
  },
  {
    id: '保护写入口标识',
    check: source => countMatches(source, /\bensureProtection\b/g),
  },
  {
    id: '意图写入口标识',
    check: source => countMatches(source, /\bsubmitIntent\b/g),
  },
  {
    id: '账户写入口标识',
    check: source => countMatches(source, /\b(?:setLeverage|withdraw|transfer)\b/g),
  },
  {
    id: '交易所写端点字面量',
    check: source => countMatches(source, /api\/v\d+\/(?:trade|account|asset)\b/gi),
  },
  {
    id: '网络 fetch 调用',
    check: source => countMatches(source, /\bfetch\s*\(/g),
  },
  {
    id: '网络 WebSocket',
    check: source => countMatches(source, /\bWebSocket\b/g),
  },
  {
    id: '交易所域名 / 外部 URL',
    check: source =>
      countMatches(source, /\b(?:www\.)?okx\.com\b/gi) + countMatches(source, /\bhttps?:\/\//g),
  },
  {
    id: '环境变量读取',
    check: source => countMatches(source, /\bprocess\s*\.\s*env\b/g),
  },
  {
    id: '凭证形态字面量',
    check: source => countMatches(source, CREDENTIAL_LITERAL_PATTERN),
  },
  {
    id: '凭证占位字面量',
    raw: true,
    check: source => countMatches(source, CREDENTIAL_PLACEHOLDER),
  },
  {
    id: '裸 SQL 写审计',
    check: source =>
      countMatches(
        source,
        /\b(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?audit_events\b/gi,
      ),
  },
  {
    id: '自建数据库连接或仓储',
    only: PRODUCTION_FILES,
    check: source =>
      countMatches(source, /\bnew\s+(?:SqliteDriver|TradeRepository)\b/g),
  },
  {
    id: 'renderer 运行时引用',
    check: source =>
      collectImportSpecifiers(source).filter(specifier => /renderer/.test(specifier)).length,
  },
  {
    id: '领域层依赖方向',
    only: [DOMAIN_FILE, 'dist/trade/live-recovery.js'],
    check: source =>
      collectImportSpecifiers(source).filter(
        specifier => !/^\.\/[^/]+$/.test(specifier.replace(/\.[jt]s$/, '')),
      ).length,
  },
  {
    id: '端口成员白名单',
    only: [BRIDGE_FILE],
    check: source => portInterfaceViolations(source),
  },
  {
    id: '只读断言必须为 true',
    only: [BRIDGE_FILE],
    check: source => readOnlyAssertionViolations(source),
  },
  {
    id: 'arm() 生产调用',
    only: PRODUCTION_FILES,
    check: source => countMatches(source, /\barm\s*\(\s*\)/g),
  },
];

/** 阳性对照：每一类规则至少一条样本；每条样本必须被对应规则命中。 */
const POSITIVE_CONTROLS = [
  { id: '下单写入口标识', sample: 'const a = port => port.placeOrder({ side: "buy" });' },
  { id: '撤单写入口标识', sample: 'const b = port => port.cancelOrder("ord_1");' },
  { id: '改单写入口标识', sample: 'const c = port => port.amendOrder("ord_1");' },
  { id: '保护写入口标识', sample: 'const d = port => port.ensureProtection("pos_1");' },
  { id: '意图写入口标识', sample: 'const e = port => port.submitIntent("intent_1");' },
  { id: '账户写入口标识', sample: 'const f = port => port.withdraw("USDT");' },
  { id: '交易所写端点字面量', sample: 'const g = "api/v5/trade/order";' },
  { id: '网络 fetch 调用', sample: 'const h = () => fetch("https://example.test/");' },
  { id: '网络 WebSocket', sample: 'const i = new WebSocket("wss://example.test/");' },
  { id: '交易所域名 / 外部 URL', sample: 'const j = "https://www.okx.com/api/v5/public/time";' },
  { id: '环境变量读取', sample: 'const k = process.env.TK68_PROBE;' },
  { id: '凭证形态字面量', sample: 'const l = { apiKey: "AKIAIOSFODNN7EXAMPLE" };' },
  { id: '凭证占位字面量', sample: 'const m = "SYNTHETIC_ONLY_TK68_PROBE_VALUE";' },
  { id: '裸 SQL 写审计', sample: 'const n = db.run("INSERT INTO audit_events VALUES (?)");' },
  { id: '自建数据库连接或仓储', sample: 'const db = new SqliteDriver({ filePath: "probe" });' },
  {
    id: 'renderer 运行时引用',
    sample: 'import { renderApp } from "../renderer/renderer";',
  },
  { id: '领域层依赖方向', sample: 'import { readFileSync } from "node:fs";' },
  {
    id: '端口成员白名单',
    sample:
      'interface PowerLifecyclePort {\n  readonly name: string;\n  readonly writable: false;\n  placeOrder(payload: string): void;\n}\n',
  },
  {
    id: '只读断言必须为 true',
    sample:
      'export type PowerLifecyclePortIsReadOnly = true;\n' +
      'export const POWER_LIFECYCLE_PORT_IS_READ_ONLY: PowerLifecyclePortIsReadOnly = false;\n',
  },
  { id: 'arm() 生产调用', sample: 'gate.arm();' },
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

/** 端口接口成员：只允许 `{ name, writable, subscribe }`；接口缺失也判违规。 */
function portInterfaceViolations(source) {
  const match = /interface\s+PowerLifecyclePort\s*\{([\s\S]*?)\n\}/.exec(source);
  if (match === null) return 1;
  const members = [...match[1].matchAll(/^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[?:(]/gm)].map(
    found => found[1],
  );
  if (members.length === 0) return 1;
  return members.filter(member => !PORT_ALLOWED_MEMBERS.has(member)).length;
}

/** 只读断言：类型别名存在，且运行时常量必须是 `true`。 */
function readOnlyAssertionViolations(source) {
  const hasAlias = /export\s+type\s+PowerLifecyclePortIsReadOnly\s*=/.test(source);
  const isTrue = /export\s+const\s+POWER_LIFECYCLE_PORT_IS_READ_ONLY[^=]*=\s*true\b/.test(source);
  return hasAlias && isTrue ? 0 : 1;
}

function positiveControlHits() {
  const source = POSITIVE_CONTROLS.map(row => row.sample).join('\n');
  const runtime = stripComments(source);
  return POSITIVE_CONTROLS.map(control => {
    const rule = RULES.find(candidate => candidate.id === control.id);
    if (rule === undefined) return { id: control.id, hits: 0 };
    const haystack = rule.raw === true ? source : runtime;
    return { id: control.id, hits: rule.check(haystack) };
  });
}

function scanTargets() {
  return [
    ...SOURCE_FILES.map(file => ({ file, build: false })),
    ...BUILD_FILES.map(file => ({ file, build: true })),
  ];
}

function scanFiles() {
  const violations = [];
  const rows = [];
  for (const target of scanTargets()) {
    const source = readIfExists(target.file);
    if (source === null) {
      if (target.build) continue; // 未构建时跳过产物，不判违规。
      violations.push({ id: '待扫描文件缺失', file: target.file, detail: '未找到源文件' });
      continue;
    }
    const runtime = stripComments(source);
    const byRule = {};
    let hits = 0;
    for (const rule of RULES) {
      if (rule.only !== undefined && !rule.only.includes(target.file)) continue;
      const ruleHits = rule.check(rule.raw === true ? source : runtime);
      byRule[rule.id] = ruleHits;
      hits += ruleHits;
      if (ruleHits > 0) violations.push({ id: rule.id, file: target.file, detail: `命中 ${ruleHits} 次` });
    }
    rows.push({ file: target.file, build: target.build, hits, byRule });
  }
  return { rows, violations };
}

function main() {
  const { rows, violations } = scanFiles();
  const control = positiveControlHits();
  const controlHits = control.reduce((sum, row) => sum + row.hits, 0);
  const uncoveredControls = control.filter(row => row.hits === 0);
  const totalHits = rows.reduce((sum, row) => sum + row.hits, 0);
  const writeHits = rows.reduce((sum, row) => sum + (row.byRule['下单写入口标识'] ?? 0), 0);
  const envHits = rows.reduce((sum, row) => sum + (row.byRule['环境变量读取'] ?? 0), 0);
  const credentialHits = rows.reduce(
    (sum, row) => sum + (row.byRule['凭证形态字面量'] ?? 0) + (row.byRule['凭证占位字面量'] ?? 0),
    0,
  );
  const networkHits = rows.reduce(
    (sum, row) =>
      sum +
      (row.byRule['网络 fetch 调用'] ?? 0) +
      (row.byRule['网络 WebSocket'] ?? 0) +
      (row.byRule['交易所域名 / 外部 URL'] ?? 0),
    0,
  );
  const armHits = rows.reduce((sum, row) => sum + (row.byRule['arm() 生产调用'] ?? 0), 0);
  const pass =
    violations.length === 0 &&
    controlHits > 0 &&
    uncoveredControls.length === 0 &&
    control.length >= 6;

  const lines = [
    '# live recovery boundary scan',
    '',
    `- scanned source files: ${rows.filter(row => !row.build).length}`,
    `- scanned build files: ${rows.filter(row => row.build).length}`,
    `- violation hits: ${totalHits}`,
    `- write-interface hits: ${writeHits}`,
    `- network hits: ${networkHits}`,
    `- process.env hits: ${envHits}`,
    `- credential literal hits: ${credentialHits}`,
    `- arm() production call hits: ${armHits}`,
    `- positive-control classes: ${control.length}`,
    `- positive-control hits: ${controlHits}`,
    '',
    '| file | build | hits |',
    '| --- | --- | ---: |',
    ...rows.map(row => `| ${row.file} | ${row.build ? 'yes' : 'no'} | ${row.hits} |`),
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
