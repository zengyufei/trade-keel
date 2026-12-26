#!/usr/bin/env node
/**
 * #66 只读健康快照的静态边界扫描（`npm run scan:health`）。
 *
 * 扫描对象（对应 `dist/` 产物若存在则一并扫描）：
 *
 * - `src/trade/live-health.ts`
 * - `src/main/live-health-service.ts`
 * - `src/main/live-health-fixture.ts`
 *
 * 扫描项（契约 v1 §11）：
 *
 * 1. **零写接口标识**：不得出现下单 / 撤单 / 改单 / 保护写 / 意图写 / 账户写 /
 *    交易所写端点字面量（口径照 `scan-live-safety-boundary.mjs`）；
 * 2. **零凭证**：不得读环境变量、不得读凭证文件、不得出现凭证形态字面量；
 * 3. **零落库**：不得写 `audit_events`、不得写业务表、不得引用仓储 / 审计写入模块；
 * 4. **零 IPC**：不得引用 IPC 通道常量或清单；
 * 5. **零新阈值常量**：数据年龄 / 新鲜度阈值只允许引用 #65 的 `LIVE_SYNC_MAX_DATA_AGE_MS`；
 * 6. **类型级只读**：`LIVE_HEALTH_PORT_IS_WRITE_FREE` 必须是 `true`，
 *    且只读端口接口上不存在任何写方法。
 *
 * 扫描自身带**阳性对照样本自检**：把注入样本拼进源码副本后重扫，每一类规则都必须命中
 * （证明扫描不是空转）。
 *
 * 用法：`node scripts/scan-live-health-boundary.mjs`（有违规时退出码 1）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripComments } from './scan-trade-boundary.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SOURCE_FILES = [
  'src/trade/live-health.ts',
  'src/main/live-health-service.ts',
  'src/main/live-health-fixture.ts',
];

const BUILD_FILES = [
  'dist/trade/live-health.js',
  'dist/main/live-health-service.js',
  'dist/main/live-health-fixture.js',
];

/** 端口接口上允许存在的成员（其余一律判为写方法）。 */
const PORT_ALLOWED_MEMBERS = new Set(['name', 'writable', 'readHealthInputs']);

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

/**
 * 只读端口接口上的成员：只允许 name / writable / readHealthInputs。
 *
 * 编译产物里接口被擦除，因此该检查只对源文件生效。
 */
function portInterfaceViolations(source) {
  const match = /interface\s+LiveHealthSnapshotProvider\s*\{([\s\S]*?)\n\}/.exec(source);
  if (match === null) return 1;
  const members = [...match[1].matchAll(/^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[?:(]/gm)].map(
    found => found[1],
  );
  if (members.length === 0) return 1;
  return members.filter(member => !PORT_ALLOWED_MEMBERS.has(member)).length;
}

/** 只读断言必须是 `true`。 */
function writeFreeAssertionViolations(source) {
  return /export\s+const\s+LIVE_HEALTH_PORT_IS_WRITE_FREE[^=]*=\s*true\b/.test(source) ? 0 : 1;
}

/** 新增的数据年龄 / 新鲜度阈值常量（只允许引用 #65 既有常量）。 */
const NEW_THRESHOLD_PATTERN =
  /\b[A-Z][A-Z0-9_]*(?:MAX_DATA_AGE|DATA_AGE|MAX_AGE|TTL|FRESHNESS|STALE)[A-Z0-9_]*\b/g;

function newThresholdHits(source) {
  const allowed = new Set(['LIVE_SYNC_MAX_DATA_AGE_MS']);
  return [...source.matchAll(NEW_THRESHOLD_PATTERN)].filter(found => !allowed.has(found[0])).length;
}

/** 扫描规则：每条返回命中数（> 0 即违规）。 */
const RULES = [
  { id: '下单写入口标识', check: source => countMatches(source, /\b(?:placeOrder|createOrder)\b/g) },
  { id: '撤单写入口标识', check: source => countMatches(source, /\bcancelOrder\b/g) },
  { id: '改单写入口标识', check: source => countMatches(source, /\b(?:modifyOrder|amendOrder)\b/g) },
  { id: '保护写入口标识', check: source => countMatches(source, /\bensureProtection\b/g) },
  { id: '意图写入口标识', check: source => countMatches(source, /\bsubmitIntent\b/g) },
  { id: '账户写入口标识', check: source => countMatches(source, /\b(?:setLeverage|withdraw|transfer)\b/g) },
  {
    id: '交易所写端点字面量',
    check: source => countMatches(source, /api\/v\d+\/(?:trade|account|asset)\b/gi),
  },
  { id: '环境变量读取', check: source => countMatches(source, /\bprocess\s*\.\s*env\b/g) },
  {
    id: '凭证文件读取',
    check: source =>
      countMatches(source, /\b(?:loadCredentialVault|forConnector|readCredential|getCredential)\b/g),
  },
  {
    id: '凭证形态字面量',
    check: source =>
      countMatches(
        source,
        /(?:api[_-]?key|apikey|secret|token|passphrase|password|credential|signature)\s*[:=]\s*["'][^"'\n]{4,}["']/gi,
      ),
  },
  { id: '审计落库调用', check: source => countMatches(source, /\bappendAuditEvent\b/g) },
  {
    id: '业务表落库调用',
    check: source =>
      countMatches(
        source,
        /\b(?:writeTransaction|insertInto)\b|\b(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:positions|orders|fills|order_intents|risk_state|trading_accounts)\b/gi,
      ),
  },
  {
    id: '业务表写引用',
    check: source =>
      countMatches(
        source,
        /\b(?:positions|orders|fills|order_intents|risk_state|trading_accounts)\s*\.\s*(?:insert|update|delete)\b/gi,
      ),
  },
  {
    id: '仓储与审计写入模块引用',
    check: source =>
      countMatches(source, /from\s+['"][^'"]*(?:trade\/repository|audit-event-rules|trade\/protection)['"]/g),
  },
  {
    id: 'IPC 通道引用',
    check: source =>
      countMatches(source, /\b(?:IPC_CHANNELS|ipcRenderer|registerHostIpc|ipcMain)\b|ipc-manifest/g),
  },
  { id: '新阈值常量', check: source => newThresholdHits(source) },
  {
    id: '端口无写方法（类型级）',
    check: source => portInterfaceViolations(source),
    only: ['src/main/live-health-service.ts'],
  },
  {
    id: '只读断言必须为 true',
    check: source => writeFreeAssertionViolations(source),
    only: ['src/main/live-health-service.ts'],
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
  { id: '环境变量读取', sample: 'const h = process.env.TK66_PROBE;' },
  { id: '凭证文件读取', sample: 'import { loadCredentialVault } from "../config/credential-vault";' },
  { id: '凭证形态字面量', sample: 'const i = { apiKey: "AKIAIOSFODNN7EXAMPLE" };' },
  { id: '审计落库调用', sample: 'repository.appendAuditEvent(scope, row);' },
  { id: '业务表落库调用', sample: 'sql.insert("INSERT INTO positions VALUES (?)");' },
  { id: '业务表写引用', sample: 'rows.fills.insert(entry);' },
  {
    id: '仓储与审计写入模块引用',
    sample: 'import { TradeRepository } from "../trade/repository";',
  },
  { id: 'IPC 通道引用', sample: 'const j = IPC_CHANNELS.snapshot;' },
  { id: '新阈值常量', sample: 'const HEALTH_MAX_DATA_AGE_MS = 60_000;' },
  {
    id: '端口无写方法（类型级）',
    sample: 'interface LiveHealthSnapshotProvider {\n  readonly name: string;\n  placeOrder(payload: string): void;\n}\n',
  },
  {
    id: '只读断言必须为 true',
    sample: 'export const LIVE_HEALTH_PORT_IS_WRITE_FREE: LiveHealthPortIsWriteFree = false;',
  },
];

function positiveControlHits() {
  const source = POSITIVE_CONTROLS.map(row => row.sample).join('\n');
  const runtime = stripComments(source);
  return POSITIVE_CONTROLS.map(control => {
    const rule = RULES.find(candidate => candidate.id === control.id);
    return { id: control.id, hits: rule === undefined ? 0 : rule.check(runtime) };
  });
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
    let hits = 0;
    for (const rule of RULES) {
      // 类型级检查只对定义端口接口与只读断言的源文件生效（编译产物里接口声明已被擦除）。
      if (rule.only !== undefined && !rule.only.includes(file)) continue;
      const ruleHits = rule.check(runtime);
      hits += ruleHits;
      if (ruleHits > 0) violations.push({ id: rule.id, file, detail: `命中 ${ruleHits} 次` });
    }
    rows.push({ file, hits });
  }
  return { rows, violations };
}

function main() {
  const { rows, violations } = scanFiles();
  const control = positiveControlHits();
  const controlHits = control.reduce((sum, row) => sum + row.hits, 0);
  const uncoveredControls = control.filter(row => row.hits === 0);
  const totalHits = rows.reduce((sum, row) => sum + row.hits, 0);
  const pass =
    violations.length === 0 && controlHits > 0 && uncoveredControls.length === 0 && control.length >= 6;

  const lines = [
    '# live health boundary scan',
    '',
    `- scanned source files: ${rows.filter(row => SOURCE_FILES.includes(row.file)).length}`,
    `- scanned build files: ${rows.filter(row => BUILD_FILES.includes(row.file)).length}`,
    `- violation hits: ${totalHits}`,
    `- positive-control classes: ${control.length}`,
    `- positive-control hits: ${controlHits}`,
    '',
    '| file | hits |',
    '| --- | ---: |',
    ...rows.map(row => `| ${row.file} | ${row.hits} |`),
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
