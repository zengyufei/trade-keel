#!/usr/bin/env node
/**
 * T2 交易执行边界的静态扫描。
 *
 * 扫描对象：`src/trade/**` 与构建产物 `dist/trade/**`（契约 §1「纯 TypeScript，
 * 不得 import Electron / Node API」；#27 验收条件「沙盘执行器代码路径上不存在
 * OKX 下单调用」）。
 *
 * 扫描项：
 *
 * 1. **Node / Electron 能力**：`electron`、`node:*`、`fs`、`child_process`、
 *    `process.env`、`fetch(`、`WebSocket`、`XMLHttpRequest`、外部 URL 一律不得出现。
 * 2. **交易所下单端点**：交易所域名与下单类 API 路径字面量不得出现。
 * 3. **依赖方向**：`src/trade` 只允许 import **自身目录**下的相对模块
 *    （`./xxx`），不得 import 存储层、主进程、渲染进程或任何第三方包。
 * 4. **数值纪律**：价格 / 数量 / 金额 / 费率等口径字段**不得**用 `number` / `bigint`
 *    标注类型（契约 §2：这些量一律定点 `Decimal` + 十进制字符串）。
 *
 * 用法：`node scripts/scan-trade-boundary.mjs`（有违规时退出码 1）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @typedef {{ id: string, file: string, detail: string }} Violation */

const SOURCE_EXTENSIONS = new Set(['.ts', '.js', '.mjs', '.cjs']);

const FORBIDDEN_PATTERNS = [
  { id: 'electron 模块', re: /\belectron\b/i },
  { id: 'node: 内置模块', re: /\bnode:[a-z_]+/ },
  { id: 'fs 模块', re: /\bfrom\s+['"]fs(?:\/promises)?['"]|\brequire\s*\(\s*['"]fs(?:\/promises)?['"]/ },
  { id: 'fs 调用', re: /\bfs\s*\.\s*(?:readFile|writeFile|readdir|existsSync|statSync|unlink|rmSync)\b/ },
  { id: 'child_process', re: /\bchild_process\b/ },
  { id: 'process API', re: /\bprocess\s*\.\s*(?:env|argv|cwd|exit|platform)\b/ },
  { id: 'fetch 调用', re: /\bfetch\s*\(/ },
  { id: 'WebSocket', re: /\bWebSocket\b/ },
  { id: 'XMLHttpRequest', re: /\bXMLHttpRequest\b/ },
  { id: '外部 URL', re: /\bhttps?:\/\// },
  { id: '交易所域名', re: /\b(?:www\.)?okx\.com\b/i, allow: /DEMO_HOST\s*=\s*['"]www\.okx\.com['"]/ },
  { id: '交易所下单端点', re: /api\/v\d+\/(?:trade|account|asset)\b/i },
];

/**
 * 口径字段名：这些量在契约 §2 里必须是定点 Decimal / 十进制字符串，
 * 不允许用 `number` / `bigint` 标注。
 */
const MONEY_NUMBER = /(?:price|qty|quantity|amount|fee|rate|equity|pnl|notional|balance|reserved|anchor|water|slippage|lot|tick|leverage|margin|fraction)[A-Za-z0-9_]*\s*[?]?\s*:\s*(?:number|bigint)\b/;

/** import / require 的模块说明符。 */
const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\s+['"]([^'"]+)['"]/g,
];

/**
 * 去掉注释后再扫描：注释里的能力描述不是运行时能力。
 * 字符串字面量保留（端点字面量正是要拦的东西）。
 */
export function stripComments(source) {
  let output = '';
  let index = 0;
  const length = source.length;
  while (index < length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      while (index < length && source[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') {
          output += '\n';
        }
        index += 1;
      }
      index += 2;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      output += char;
      index += 1;
      while (index < length) {
        const current = source[index];
        if (current === '\\') {
          output += current + (source[index + 1] ?? '');
          index += 2;
          continue;
        }
        output += current;
        index += 1;
        if (current === quote) {
          break;
        }
      }
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

function walk(rootDir, filter) {
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') {
          continue;
        }
        stack.push(absolute);
      } else if (filter(absolute)) {
        results.push(absolute);
      }
    }
  }
  return results.sort();
}

function relative(absolutePath) {
  return path.relative(projectRoot, absolutePath);
}

function readIfExists(absolutePath) {
  try {
    return fs.readFileSync(absolutePath, 'utf8');
  } catch {
    return null;
  }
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

/**
 * 扫描指定目录下的交易领域代码。
 *
 * @param {{ roots?: string[] }} options
 * @returns {{ scanned: string[], violations: Violation[] }}
 */
export function scanTradeBoundary(options = {}) {
  const roots =
    options.roots === undefined
      ? [path.join(projectRoot, 'src', 'trade'), path.join(projectRoot, 'dist', 'trade')]
      : options.roots.map((root) => (path.isAbsolute(root) ? root : path.join(projectRoot, root)));
  const violations = [];
  const scanned = [];

  for (const root of roots) {
    const stats = fs.existsSync(root) ? fs.statSync(root) : null;
    const isFile = stats !== null && stats.isFile();
    const files = isFile
      ? [root]
      : walk(root, absolute => SOURCE_EXTENSIONS.has(path.extname(absolute)));
    for (const file of files) {
      const source = readIfExists(file);
      if (source === null) {
        continue;
      }
      scanned.push(relative(file));
      const stripped = stripComments(source);

      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.re.test(stripped)) {
          const isAuditedDemoHost = pattern.id === '交易所域名' &&
            (file.endsWith(`${path.sep}src${path.sep}trade${path.sep}transport.ts`) && pattern.allow?.test(stripped) ||
              file.endsWith(`${path.sep}dist${path.sep}trade${path.sep}transport.js`) && /DEMO_HOST\s*=\s*['"]www\.okx\.com['"]/.test(stripped));
          if (!isAuditedDemoHost) {
            violations.push({ id: pattern.id, file: relative(file), detail: pattern.re.source });
          }
        }
      }

      for (const specifier of collectImportSpecifiers(stripped)) {
        const allowed = specifier.startsWith('./') && !specifier.includes('..');
        if (!allowed) {
          violations.push({
            id: 'src/trade 只能 import 自身目录下的相对模块',
            file: relative(file),
            detail: specifier,
          });
        }
      }

      const lines = stripped.split('\n');
      lines.forEach((line, index) => {
        if (MONEY_NUMBER.test(line)) {
          violations.push({
            id: '口径字段不得用 number / bigint 标注',
            file: relative(file),
            detail: `第 ${index + 1} 行：${line.trim().slice(0, 120)}`,
          });
        }
      });
    }
  }

  return { scanned, violations };
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const { scanned, violations } = scanTradeBoundary();
  process.stdout.write(`交易边界扫描目标（${scanned.length}）：\n`);
  for (const file of scanned) {
    process.stdout.write(`  - ${file}\n`);
  }
  if (violations.length === 0) {
    process.stdout.write('交易边界扫描结果：0 违规\n');
    process.exit(0);
  }
  process.stdout.write(`交易边界扫描结果：${violations.length} 违规\n`);
  for (const violation of violations) {
    process.stdout.write(`  ! [${violation.id}] ${violation.file} — ${violation.detail}\n`);
  }
  process.exit(1);
}
