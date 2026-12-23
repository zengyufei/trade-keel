#!/usr/bin/env node
/**
 * Issue #57 / REQ-T4-03 固定样本导出脚本（无网络、无真实账户/凭证）。
 *
 * 运行方式（仓库根目录，先完成 apps/desktop 构建）：
 *   node output/issue-57/samples/generate-samples.mjs
 *   node output/issue-57/samples/generate-samples.mjs --check   # 只校验、不写盘
 *
 * 唯一数据源是 `apps/desktop/src/trade/signal-evidence-catalog.ts` 的构建产物
 * `apps/desktop/dist/trade/signal-evidence-catalog.js`；脚本只把它序列化成
 * `<record_id>` 对应的 `sample-<record_id>.json`，**不手改 JSON**。
 * 任一文件缺失、内容不一致或多出目录外 JSON 时，`--check` 以退出码 1 失败。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.resolve(
  HERE,
  '../../../apps/desktop/dist/trade/signal-evidence-catalog.js',
);
const checkOnly = process.argv.includes('--check');

if (!fs.existsSync(CATALOG_PATH)) {
  process.stderr.write(`缺少构建产物：${CATALOG_PATH}（先运行 npm run build）\n`);
  process.exit(1);
}

const { DEFAULT_SIGNAL_SAMPLE_ID, SIGNAL_EVIDENCE_SAMPLES } = await import(
  pathToFileURL(CATALOG_PATH).href
);

if (SIGNAL_EVIDENCE_SAMPLES[0]?.record_id !== DEFAULT_SIGNAL_SAMPLE_ID) {
  process.stderr.write('样本目录第一项必须是缺省样本 S57-S16\n');
  process.exit(1);
}

const expectedNames = new Set(
  SIGNAL_EVIDENCE_SAMPLES.map(record => `sample-${record.record_id}.json`),
);
const problems = [];

for (const record of SIGNAL_EVIDENCE_SAMPLES) {
  const fileName = `sample-${record.record_id}.json`;
  const filePath = path.join(HERE, fileName);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (checkOnly) {
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
    if (existing === null) {
      problems.push(`缺失：${fileName}`);
    } else if (existing !== text) {
      problems.push(`内容不一致：${fileName}`);
    }
  } else {
    fs.writeFileSync(filePath, text);
  }
}

const strayJson = fs
  .readdirSync(HERE)
  .filter(name => name.endsWith('.json') && !expectedNames.has(name));
for (const name of strayJson) {
  problems.push(`目录外多余 JSON：${name}`);
}

if (problems.length > 0) {
  process.stderr.write(`样本校验失败：\n${problems.map(item => `- ${item}`).join('\n')}\n`);
  process.exit(1);
}

const mode = checkOnly ? '校验' : '写出';
process.stdout.write(
  `${mode}完成：${SIGNAL_EVIDENCE_SAMPLES.length} 条样本（缺省 ${DEFAULT_SIGNAL_SAMPLE_ID}），目录 ${HERE}\n`,
);
