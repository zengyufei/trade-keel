/**
 * 渲染进程 / preload 的静态越权扫描（契约文档 §9「静态扫描」）。
 *
 * 扫描目标：
 * - `src/renderer/**` 与 `dist/renderer/renderer.js`：不得出现 fs / child_process / process.env /
 *   require / ipcRenderer / electron —— 渲染进程只拿到具名方法，没有 Node 能力。
 * - `src/preload/**` 与 `dist/preload/preload.js`：不得出现 fs / child_process / process.env；
 *   `ipcRenderer` 只允许以 `.invoke(` / `.send(` / `.on(` 调用形式出现，**不得**作为值被传递或暴露；
 *   暴露 API 的定义模块不得含 electron / ipcRenderer，也不得定义通用 invoke / send 逃生口。
 *
 * 用法：`node scripts/scan-ipc-boundary.mjs`（有违规时退出码 1）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const NODE_FS_PATTERNS = [
  { id: 'node:fs', re: /\bnode:fs\b/ },
  { id: 'fs 模块引用', re: /\bfrom\s+['"]fs(?:\/promises)?['"]/ },
  { id: 'require(fs)', re: /\brequire\s*\(\s*['"]fs(?:\/promises)?['"]/ },
  {
    id: 'fs 调用',
    re: /\bfs\s*\.\s*(?:readFile|writeFile|readdir|existsSync|statSync|unlink|rmSync|createReadStream|createWriteStream)\b/,
  },
];

const FORBIDDEN_RENDERER_PATTERNS = [
  ...NODE_FS_PATTERNS,
  { id: 'child_process', re: /\bchild_process\b/ },
  { id: 'process.env', re: /\bprocess\s*\.\s*env\b/ },
  { id: 'require 调用', re: /\brequire\s*\(/ },
  { id: 'ipcRenderer', re: /\bipcRenderer\b/ },
  { id: 'electron 模块', re: /\bfrom\s+['"]electron['"]|\brequire\s*\(\s*['"]electron['"]/ },
  { id: 'window.require', re: /\bwindow\s*\.\s*require\b/ },
  { id: 'eval', re: /\beval\s*\(/ },
  { id: 'new Function', re: /\bnew\s+Function\s*\(/ },
];

const FORBIDDEN_PRELOAD_PATTERNS = [
  ...NODE_FS_PATTERNS,
  { id: 'child_process', re: /\bchild_process\b/ },
  { id: 'process.env', re: /\bprocess\s*\.\s*env\b/ },
];

/** ipcRenderer 只允许以调用形式出现：ipcRenderer.invoke( / .send( / .on( */
const IPC_RENDERER_ALLOWED_CALLS = ['invoke', 'send', 'on'];

/** 暴露 API 上禁止出现的通用逃生口方法名。 */
const FORBIDDEN_EXPOSED_METHODS = ['invoke', 'send', 'postMessage', 'emit', 'ipcRenderer'];

/**
 * @typedef {{ id: string, file: string, detail: string }} Violation
 */

function readIfExists(relativePath) {
  const absolute = path.join(projectRoot, relativePath);
  if (!fs.existsSync(absolute)) {
    return null;
  }
  return { relativePath, source: fs.readFileSync(absolute, 'utf8') };
}

/**
 * 去掉注释后再扫描：注释里的能力描述不是运行时能力。
 * 逐字符处理，正确跳过字符串与模板字面量里的 `//` 与 `/*`。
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
        output += current;
        index += 1;
        if (current === '\\') {
          if (index < length) {
            output += source[index];
            index += 1;
          }
          continue;
        }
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

function scanPatterns(file, source, patterns) {
  const violations = [];
  for (const pattern of patterns) {
    if (pattern.re.test(source)) {
      violations.push({ id: pattern.id, file, detail: pattern.re.source });
    }
  }
  return violations;
}

function scanIpcRendererUsage(file, source) {
  const violations = [];
  // import 语句里的绑定名不是「被暴露的值」，先去掉再判定。
  const code = source.replace(/\bimport\s+[^;\n]*\bfrom\s*['"][^'"]+['"]\s*;?/g, '');
  const re = /\bipcRenderer\b/g;
  let match = re.exec(code);
  while (match !== null) {
    const rest = code.slice(match.index + match[0].length);
    const allowed = IPC_RENDERER_ALLOWED_CALLS.some(name => rest.startsWith(`.${name}(`) || rest.startsWith(`.${name} (`));
    if (!allowed) {
      violations.push({
        id: 'ipcRenderer 未以调用形式出现',
        file,
        detail: `出现位置附近：${code.slice(Math.max(0, match.index - 40), match.index + 60).replace(/\s+/g, ' ')}`,
      });
    }
    match = re.exec(code);
  }
  return violations;
}

function scanExposedApiModule(file, source) {
  const violations = [];
  if (/\belectron\b/i.test(source)) {
    violations.push({ id: '暴露 API 模块不得依赖 electron', file, detail: 'electron' });
  }
  if (/\bipcRenderer\b/.test(source)) {
    violations.push({ id: '暴露 API 模块不得依赖 ipcRenderer', file, detail: 'ipcRenderer' });
  }
  for (const name of FORBIDDEN_EXPOSED_METHODS) {
    const re = new RegExp(`(^|[{,\\s])["']?${name}["']?\\s*:`, 'm');
    if (re.test(source)) {
      violations.push({
        id: '暴露 API 不得提供通用逃生口',
        file,
        detail: `${name}:`,
      });
    }
  }
  return violations;
}

function scanInlineScript(file, source) {
  const re = /<script(?![^>]*\ssrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/;
  if (re.test(source)) {
    return [{ id: '不得内联脚本', file, detail: '<script> without src' }];
  }
  return [];
}

function scanRequireLiterals(file, source, allowed) {
  const violations = [];
  const re = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match = re.exec(source);
  while (match !== null) {
    if (!allowed.includes(match[1])) {
      violations.push({ id: '不得 require 非白名单模块', file, detail: match[1] });
    }
    match = re.exec(source);
  }
  return violations;
}

/**
 * 执行全部静态扫描。
 * @returns {{ scanned: string[], violations: import('./scan-ipc-boundary.mjs').Violation[] }}
 */
export function scanIpcBoundary() {
  const scanned = [];
  const violations = [];

  const rendererTargets = [
    'src/renderer/renderer.ts',
    'src/renderer/index.html',
    'dist/renderer/renderer.js',
    'dist/renderer/index.html',
  ];
  const preloadTargets = [
    'src/preload/preload.ts',
    'src/preload/host-api.ts',
    'dist/preload/preload.js',
  ];

  for (const target of rendererTargets) {
    const file = readIfExists(target);
    if (!file) {
      violations.push({ id: '目标文件缺失', file: target, detail: '文件不存在（先跑 npm run build）' });
      continue;
    }
    scanned.push(target);
    const code = stripComments(file.source);
    violations.push(...scanPatterns(target, code, FORBIDDEN_RENDERER_PATTERNS));
    violations.push(...scanRequireLiterals(target, code, []));
    if (target.endsWith('.html')) {
      violations.push(...scanInlineScript(target, file.source));
    }
  }

  for (const target of preloadTargets) {
    const file = readIfExists(target);
    if (!file) {
      violations.push({ id: '目标文件缺失', file: target, detail: '文件不存在（先跑 npm run build）' });
      continue;
    }
    scanned.push(target);
    const code = stripComments(file.source);
    violations.push(...scanPatterns(target, code, FORBIDDEN_PRELOAD_PATTERNS));
    violations.push(...scanRequireLiterals(target, code, ['electron']));
    violations.push(...scanIpcRendererUsage(target, code));
    if (target === 'src/preload/host-api.ts') {
      violations.push(...scanExposedApiModule(target, code));
    }
  }

  return { scanned, violations };
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const { scanned, violations } = scanIpcBoundary();
  process.stdout.write(`静态扫描目标（${scanned.length}）：\n`);
  for (const file of scanned) {
    process.stdout.write(`  - ${file}\n`);
  }
  if (violations.length === 0) {
    process.stdout.write('静态扫描结果：0 违规\n');
    process.exit(0);
  }
  process.stdout.write(`静态扫描结果：${violations.length} 违规\n`);
  for (const violation of violations) {
    process.stdout.write(`  ! [${violation.id}] ${violation.file} — ${violation.detail}\n`);
  }
  process.exit(1);
}
