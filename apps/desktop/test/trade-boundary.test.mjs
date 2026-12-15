/**
 * 交易执行边界的静态扫描（#27 验收条件第 2 条）。
 *
 * `src/trade/**` 必须是纯 TS：不含 Electron / Node API / fetch / 交易所端点，
 * 且口径字段不得用 number / bigint 标注。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { scanTradeBoundary, stripComments } from '../scripts/scan-trade-boundary.mjs';

test('静态扫描：src/trade 与 dist/trade 均无违规', () => {
  const { scanned, violations } = scanTradeBoundary();
  assert.deepEqual(
    violations,
    [],
    `静态扫描发现违规：\n${violations.map((item) => `[${item.id}] ${item.file} — ${item.detail}`).join('\n')}`,
  );
  assert.ok(scanned.length >= 10, '扫描目标必须覆盖全部交易领域源码');
  assert.ok(scanned.some((file) => file.startsWith('src/trade/')));
  assert.ok(scanned.some((file) => file.startsWith('dist/trade/')));
});

test('静态扫描：注释里的能力描述不会被误判为真实调用', () => {
  const stripped = stripComments('const a = 1; // fetch("https://example.test")\n/* node:fs */\nconst b = 2;');
  assert.ok(!stripped.includes('fetch('));
  assert.ok(!stripped.includes('node:fs'));
  assert.ok(stripped.includes('const a = 1;'));
  assert.ok(stripped.includes('const b = 2;'));
});

test('静态扫描：仅 transport 的审计白名单 host 字面量获准', () => {
  const { violations } = scanTradeBoundary({ roots: ['src/trade/transport.ts'] });
  assert.deepEqual(violations, []);
});

test('静态扫描：字符串字面量里的端点不会被当成注释吃掉', () => {
  const stripped = stripComments('const url = "https://example.test/api/v5/trade/order"; // 注释');
  assert.ok(stripped.includes('https://example.test/api/v5/trade/order'));
});

test('静态扫描：能抓到注入的违规样本', () => {
  const probe = 'test/__trade_probe__.ts';
  fs.writeFileSync(
    probe,
    `import fs from 'node:fs';\nimport { readFileSync } from 'fs';\nconst price: number = 1.5;\nfetch('https://www.okx.com/api/v5/trade/order');\n`,
  );
  try {
    const { scanned, violations } = scanTradeBoundary({ roots: [probe] });
    assert.deepEqual(scanned, ['test/__trade_probe__.ts']);
    const ids = violations.map((item) => item.id);
    for (const expected of [
      'node: 内置模块',
      'fs 模块',
      'fetch 调用',
      '外部 URL',
      '交易所域名',
      '交易所下单端点',
      '口径字段不得用 number / bigint 标注',
      'src/trade 只能 import 自身目录下的相对模块',
    ]) {
      assert.ok(ids.includes(expected), `应抓到违规：${expected}`);
    }
  } finally {
    fs.rmSync(probe, { force: true });
  }
});
