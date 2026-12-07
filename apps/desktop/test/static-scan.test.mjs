import assert from 'node:assert/strict';
import test from 'node:test';

import { scanIpcBoundary, stripComments } from '../scripts/scan-ipc-boundary.mjs';

test('静态扫描：渲染进程与 preload 无 fs / child_process / process.env / 通用 invoke', () => {
  const { scanned, violations } = scanIpcBoundary();
  assert.deepEqual(
    violations,
    [],
    `静态扫描发现违规：\n${violations.map(v => `[${v.id}] ${v.file} — ${v.detail}`).join('\n')}`,
  );
  assert.ok(scanned.length >= 7, '扫描目标必须覆盖 renderer 与 preload 的源码与产物');
  assert.ok(scanned.some(file => file.startsWith('src/renderer/')));
  assert.ok(scanned.some(file => file.startsWith('dist/renderer/')));
  assert.ok(scanned.some(file => file.startsWith('src/preload/')));
  assert.ok(scanned.some(file => file.startsWith('dist/preload/')));
});

test('静态扫描：注释里的能力描述不会被误判为真实调用', () => {
  const stripped = stripComments('const a = 1; // require("fs")\n/* process.env.X */\nconst b = 2;');
  assert.ok(!stripped.includes('require'));
  assert.ok(!stripped.includes('process.env'));
  assert.ok(stripped.includes('const a = 1;'));
  assert.ok(stripped.includes('const b = 2;'));
});

test('静态扫描：字符串字面量里的 require 不会被当成注释吃掉', () => {
  const stripped = stripComments('const msg = "http://example.test/a"; // 注释\nconst b = 2;');
  assert.ok(stripped.includes('http://example.test/a'));
  assert.ok(stripped.includes('const b = 2;'));
});
