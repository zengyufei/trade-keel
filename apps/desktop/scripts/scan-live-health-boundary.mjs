#!/usr/bin/env node
/**
 * #66 只读健康快照的静态边界扫描（`npm run scan:health`）。
 *
 * 扫描对象（对应 `dist/` 产物若存在则一并扫描）：
 *
 * - **领域 / 服务侧（v1 覆盖，规则不放宽）**：
 *   `src/trade/live-health.ts`、`src/main/live-health-service.ts`、
 *   `src/main/live-health-fixture.ts`；
 * - **UI 边界侧（R2 §6 扩面）**：`src/main/live-health-view.ts`（视图模型 + 掩码）、
 *   `src/preload/host-api.ts`（preload 桥）；
 * - **渲染层（R2 §6 扩面）**：`src/renderer/` 下的全部 `.ts`（切片 B 尚未落地 ⇒ 当前只含既有界面文件，
 *   健康面板文件缺席时本脚本容错并在报告注明「切片 B 落地后需复跑」）。
 *
 * 扫描项（v1 §11 + R2 §6）：
 *
 * 1. **零写接口标识**：不得出现下单 / 撤单 / 改单 / 保护写 / 意图写 / 账户写 /
 *    交易所写端点字面量（口径照 `scan-live-safety-boundary.mjs`）；
 * 2. **零凭证**：不得读环境变量、不得读凭证文件、不得出现凭证形态字面量；
 * 3. **零落库**：不得写 `audit_events`、不得写业务表、不得引用仓储 / 审计写入模块；
 * 4. **零 IPC**：领域 / 服务三文件不得引用 IPC 通道常量或清单
 *    （preload 桥例外：它必须从清单取通道名，改由 R2 规则约束）；
 * 5. **零新阈值常量**：数据年龄 / 新鲜度阈值只允许引用 #65 的 `LIVE_SYNC_MAX_DATA_AGE_MS`；
 *    渲染层**任何**健康阈值常量都不允许；
 * 6. **类型级只读**：`LIVE_HEALTH_PORT_IS_WRITE_FREE` 必须是 `true`，
 *    且只读端口接口上不存在任何写方法；
 * 7. **R2 新增**：preload / 渲染层不得出现 `ipcRenderer` 本体或通用 `invoke` 逃生口；
 *    不得出现账户标识明文常量或字面量；渲染层不得自行判定绿色安全；
 *    视图模型不得出现账户 / 请求追踪字段名。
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

/** 领域 / 服务侧源文件（v1 覆盖）。 */
const DOMAIN_SOURCE_FILES = [
  'src/trade/live-health.ts',
  'src/main/live-health-service.ts',
  'src/main/live-health-fixture.ts',
];

/** 领域 / 服务侧构建产物。 */
const DOMAIN_BUILD_FILES = [
  'dist/trade/live-health.js',
  'dist/main/live-health-service.js',
  'dist/main/live-health-fixture.js',
];

/** UI 边界侧源文件（R2 §6 扩面）：视图模型 + preload 桥。 */
const UI_SOURCE_FILES = ['src/main/live-health-view.ts', 'src/preload/host-api.ts'];

/** UI 边界侧构建产物。 */
const UI_BUILD_FILES = ['dist/main/live-health-view.js', 'dist/preload/host-api.js'];

/** 渲染层源文件目录（切片 B 尚未落地，脚本容错）。 */
const RENDERER_SOURCE_DIR = 'src/renderer';

/** 端口接口上允许存在的成员（其余一律判为写方法）。 */
const PORT_ALLOWED_MEMBERS = new Set(['name', 'writable', 'source', 'readHealthInputs']);

function readIfExists(relativePath) {
  const absolute = path.join(projectRoot, relativePath);
  if (!fs.existsSync(absolute)) return null;
  return fs.readFileSync(absolute, 'utf8');
}

/** 渲染层源文件清单（`.ts`，扁平目录）；目录不存在时返回空。 */
function rendererSourceFiles() {
  const absolute = path.join(projectRoot, RENDERER_SOURCE_DIR);
  if (!fs.existsSync(absolute)) return [];
  return fs
    .readdirSync(absolute, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => `${RENDERER_SOURCE_DIR}/${entry.name}`)
    .sort();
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
  return /export\s+const\s+LIVE_HEALTH_PORT_IS_WRITE_FREE[^=]*=\s+true\b/.test(source) ? 0 : 1;
}

/** 新增的数据年龄 / 新鲜度阈值常量（只允许引用 #65 既有常量）。 */
const NEW_THRESHOLD_PATTERN =
  /\b[A-Z][A-Z0-9_]*(?:MAX_DATA_AGE|DATA_AGE|MAX_AGE|TTL|FRESHNESS|STALE)[A-Z0-9_]*\b/g;

function newThresholdHits(source, allowedNames = ['LIVE_SYNC_MAX_DATA_AGE_MS']) {
  const allowed = new Set(allowedNames);
  return [...source.matchAll(NEW_THRESHOLD_PATTERN)].filter(found => !allowed.has(found[0])).length;
}

/** 凭证形态字面量（键名 + 4 字符以上的取值）。 */
const CREDENTIAL_LITERAL_PATTERN =
  /(?:api[_-]?key|apikey|secret|token|passphrase|password|credential|signature)\s*[:=]\s*["'][^"'\n]{4,}["']/gi;

/** 账户标识明文常量或字面量（`acct_` + 真实形态的字符体）。 */
const ACCOUNT_LITERAL_PATTERN = /\bacct_[A-Za-z0-9_-]{4,}/g;

/** 渲染层自行判定健康等级（必须且只能读 `green_safety_allowed`）。 */
const RENDERER_SELF_JUDGE_PATTERN =
  /\b(?:level|health_level)\s*(?:===|!==|==|!=)\s*['"](?:healthy|degraded|unknown)['"]/g;

/** 渲染层把绿色安全从别的字段推导出来（例如 `const green = view.level === ...`）。 */
const RENDERER_DERIVED_GREEN_PATTERN =
  /\b(?:const|let|var)\s+[A-Za-z_$][A-Za-z0-9_$]*green[A-Za-z0-9_$]*\s*=\s*[^;\n]*(?:level|has_reconcile_result)/gi;

/** 通用 `invoke` / `send` 逃生口（对象属性形态）。 */
const GENERIC_INVOKE_PATTERN = /(?:^|[{,\s])["']?(?:invoke|send)["']?\s*:/m;

/**
 * 扫描规则。
 *
 * `scopes`：该规则作用的文件分组（`domain` / `ui` / `renderer`）；
 * `only`：进一步限定到具体文件（沿用 v1 的类型级检查口径）。
 */
const RULES = [
  // ---- v1：零写接口标识（领域 / 服务侧） ----
  {
    id: '下单写入口标识',
    scopes: ['domain'],
    check: source => countMatches(source, /\b(?:placeOrder|createOrder)\b/g),
  },
  {
    id: '撤单写入口标识',
    scopes: ['domain'],
    check: source => countMatches(source, /\bcancelOrder\b/g),
  },
  {
    id: '改单写入口标识',
    scopes: ['domain'],
    check: source => countMatches(source, /\b(?:modifyOrder|amendOrder)\b/g),
  },
  {
    id: '保护写入口标识',
    scopes: ['domain'],
    check: source => countMatches(source, /\bensureProtection\b/g),
  },
  {
    id: '意图写入口标识',
    scopes: ['domain'],
    check: source => countMatches(source, /\bsubmitIntent\b/g),
  },
  {
    id: '账户写入口标识',
    scopes: ['domain'],
    check: source => countMatches(source, /\b(?:setLeverage|withdraw|transfer)\b/g),
  },
  {
    id: '交易所写端点字面量',
    scopes: ['domain'],
    check: source => countMatches(source, /api\/v\d+\/(?:trade|account|asset)\b/gi),
  },
  // ---- v1：零凭证（领域 / 服务侧 + UI 边界侧） ----
  {
    id: '环境变量读取',
    scopes: ['domain', 'ui'],
    check: source => countMatches(source, /\bprocess\s*\.\s*env\b/g),
  },
  {
    id: '凭证文件读取',
    scopes: ['domain', 'ui'],
    check: source =>
      countMatches(source, /\b(?:loadCredentialVault|forConnector|readCredential|getCredential)\b/g),
  },
  {
    id: '凭证形态字面量',
    scopes: ['domain', 'ui', 'renderer'],
    check: source => countMatches(source, CREDENTIAL_LITERAL_PATTERN),
  },
  // ---- v1：零落库（领域 / 服务侧 + UI 边界侧） ----
  {
    id: '审计落库调用',
    scopes: ['domain', 'ui'],
    check: source => countMatches(source, /\bappendAuditEvent\b/g),
  },
  {
    id: '业务表落库调用',
    scopes: ['domain', 'ui'],
    check: source =>
      countMatches(
        source,
        /\b(?:writeTransaction|insertInto)\b|\b(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:positions|orders|fills|order_intents|risk_state|trading_accounts)\b/gi,
      ),
  },
  {
    id: '业务表写引用',
    scopes: ['domain'],
    check: source =>
      countMatches(
        source,
        /\b(?:positions|orders|fills|order_intents|risk_state|trading_accounts)\s*\.\s*(?:insert|update|delete)\b/gi,
      ),
  },
  {
    id: '仓储与审计写入模块引用',
    scopes: ['domain'],
    check: source =>
      countMatches(source, /from\s+['"][^'"]*(?:trade\/repository|audit-event-rules|trade\/protection)['"]/g),
  },
  // ---- v1：零 IPC（领域 / 服务侧三文件；preload 桥必须从清单取通道名，不在此列） ----
  {
    id: 'IPC 通道引用',
    scopes: ['domain'],
    check: source =>
      countMatches(source, /\b(?:IPC_CHANNELS|ipcRenderer|registerHostIpc|ipcMain)\b|ipc-manifest/g),
  },
  // ---- v1：零新阈值常量（领域 / 服务侧只允许引用 #65 常量） ----
  { id: '新阈值常量', scopes: ['domain'], check: source => newThresholdHits(source) },
  {
    id: '端口无写方法（类型级）',
    scopes: ['domain'],
    check: source => portInterfaceViolations(source),
    only: ['src/main/live-health-service.ts'],
  },
  {
    id: '只读断言必须为 true',
    scopes: ['domain'],
    check: source => writeFreeAssertionViolations(source),
    only: ['src/main/live-health-service.ts'],
  },

  // ---- R2 §6 ①：preload / 渲染层不得出现 ipcRenderer 本体或通用逃生口 ----
  {
    id: 'preload/renderer 出现 ipcRenderer',
    scopes: ['ui', 'renderer'],
    check: source => countMatches(source, /\bipcRenderer\b/g),
  },
  {
    id: 'preload/renderer 通用 invoke 逃生口',
    scopes: ['ui', 'renderer'],
    check: source => (GENERIC_INVOKE_PATTERN.test(source) ? 1 : 0),
  },
  // ---- R2 §6 ②：账户标识明文常量或字面量（UI 边界侧 + 渲染层） ----
  {
    id: '账户标识明文常量或字面量',
    scopes: ['ui', 'renderer'],
    check: source => countMatches(source, ACCOUNT_LITERAL_PATTERN),
  },
  // ---- R2 §6 ③：渲染层不得出现任何健康阈值常量 ----
  {
    id: '渲染层健康阈值常量',
    scopes: ['renderer'],
    check: source => newThresholdHits(source, []),
  },
  // ---- R2 §6 ④：渲染层不得自行判定绿色安全 ----
  {
    id: '渲染层自行判定绿色安全',
    scopes: ['renderer'],
    check: source =>
      countMatches(source, RENDERER_SELF_JUDGE_PATTERN) +
      countMatches(source, RENDERER_DERIVED_GREEN_PATTERN),
  },
  // ---- R2 §6 ⑥：视图模型不得出现账户 / 请求追踪字段名 ----
  {
    id: '视图模型出现账户 / 请求追踪字段名',
    scopes: ['ui'],
    check: source => countMatches(source, /\b(?:account_id|request_id)\b/g),
    only: ['src/main/live-health-view.ts', 'dist/main/live-health-view.js'],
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
  {
    id: 'preload/renderer 出现 ipcRenderer',
    sample: 'const leak = ipcRenderer.invoke(healthChannel, payload);',
  },
  {
    id: 'preload/renderer 通用 invoke 逃生口',
    sample: 'const api = { invoke: (channel, ...args) => bridge.invoke(channel, ...args) };',
  },
  {
    id: '账户标识明文常量或字面量',
    sample: 'const account = "acct_probe1234";',
  },
  {
    id: '渲染层健康阈值常量',
    sample: 'const LOCAL_FRESHNESS_MAX_AGE_MS = 30_000;',
  },
  {
    id: '渲染层自行判定绿色安全',
    sample: 'const green = view.level === "healthy";',
  },
  {
    id: '视图模型出现账户 / 请求追踪字段名',
    sample: 'interface BadView { readonly account_id: string; readonly request_id: string; }',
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

/** 扫描目标：文件 + 归属分组（同一文件可同时归入多个分组）。 */
function scanTargets() {
  return [
    ...DOMAIN_SOURCE_FILES.map(file => ({ file, scope: 'domain', build: false })),
    ...DOMAIN_BUILD_FILES.map(file => ({ file, scope: 'domain', build: true })),
    ...UI_SOURCE_FILES.map(file => ({ file, scope: 'ui', build: false })),
    ...UI_BUILD_FILES.map(file => ({ file, scope: 'ui', build: true })),
    ...rendererSourceFiles().map(file => ({ file, scope: 'renderer', build: false })),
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
    let hits = 0;
    for (const rule of RULES) {
      if (!rule.scopes.includes(target.scope)) continue;
      // 类型级检查只对定义端口接口与只读断言的源文件生效（编译产物里接口声明已被擦除）。
      if (rule.only !== undefined && !rule.only.includes(target.file)) continue;
      const ruleHits = rule.check(runtime);
      hits += ruleHits;
      if (ruleHits > 0) violations.push({ id: rule.id, file: target.file, detail: `命中 ${ruleHits} 次` });
    }
    rows.push({ file: target.file, scope: target.scope, build: target.build, hits });
  }
  return { rows, violations };
}

function main() {
  const { rows, violations } = scanFiles();
  const control = positiveControlHits();
  const controlHits = control.reduce((sum, row) => sum + row.hits, 0);
  const uncoveredControls = control.filter(row => row.hits === 0);
  const totalHits = rows.reduce((sum, row) => sum + row.hits, 0);
  const rendererFiles = rows.filter(row => row.scope === 'renderer');
  const rendererHealthFiles = rendererFiles.filter(row => /health/i.test(row.file));
  const pass =
    violations.length === 0 && controlHits > 0 && uncoveredControls.length === 0 && control.length >= 6;

  const lines = [
    '# live health boundary scan',
    '',
    `- scanned domain source files: ${rows.filter(row => row.scope === 'domain' && !row.build).length}`,
    `- scanned domain build files: ${rows.filter(row => row.scope === 'domain' && row.build).length}`,
    `- scanned ui source files: ${rows.filter(row => row.scope === 'ui' && !row.build).length}`,
    `- scanned ui build files: ${rows.filter(row => row.scope === 'ui' && row.build).length}`,
    `- scanned renderer source files: ${rendererFiles.length}`,
    `- renderer health files: ${rendererHealthFiles.length}（切片 B 尚未落地 ⇒ 落地后需复跑）`,
    `- violation hits: ${totalHits}`,
    `- positive-control classes: ${control.length}`,
    `- positive-control hits: ${controlHits}`,
    '',
    '| file | scope | hits |',
    '| --- | --- | ---: |',
    ...rows.map(row => `| ${row.file} | ${row.scope} | ${row.hits} |`),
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
