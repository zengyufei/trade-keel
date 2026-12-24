/**
 * 时间禁入切片 B 的静态扫描断言（设计契约 §7.2 A-14 / A-15 / A-16）。
 *
 * 扫描对象：`src/renderer/**`（源码）与构建产物 `dist/renderer/renderer.js`。
 * 不修改任何既有扫描脚本；本文件只做只读断言。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readProjectFile } from './fake-dom.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, '..');

function rendererSources() {
  const dir = path.join(projectRoot, 'src', 'renderer');
  return fs
    .readdirSync(dir)
    .filter(name => /\.(ts|css)$/.test(name))
    .sort()
    .map(name => ({ name, source: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

function rendererTypeSources() {
  return rendererSources().filter(file => file.name.endsWith('.ts'));
}

/* -------------------------------------------------------------------------- */
/* A-14：时区 / 窗口计算字面量                                                  */
/* -------------------------------------------------------------------------- */

const TIMEZONE_TOKENS = [
  ['America/New_York', /America\/New_York/],
  ['Asia/Shanghai', /Asia\/Shanghai/],
  ['Intl.DateTimeFormat', /Intl\.DateTimeFormat/],
  ['getDay', /\bgetDay\b/],
  ['weekday', /\bweekday\b/i],
  ['夏令时', /夏令时/],
  ['DST', /\bDST\b/],
  ['Intl.DateTimeFormat().resolvedOptions', /resolvedOptions\s*\(/],
];

test('A-14：renderer 源码与产物不含时区 / 窗口计算字面量', () => {
  const targets = [
    ...rendererSources().map(file => ({ label: `src/renderer/${file.name}`, source: file.source })),
    { label: 'dist/renderer/renderer.js', source: readProjectFile('dist/renderer/renderer.js') },
  ];
  for (const target of targets) {
    for (const [token, re] of TIMEZONE_TOKENS) {
      assert.ok(!re.test(target.source), `A-14 ${target.label} 不得出现「${token}」`);
    }
  }
});

test('A-14：时间禁入组件不做任何日期计算（`new Date` 仅用于写通道 occurred_at，`Date.now` 仅用于 request_id）', () => {
  const files = rendererTypeSources().filter(file => file.name.startsWith('time-gate-'));
  assert.ok(files.length >= 10, '时间禁入组件族必须存在');
  for (const file of files) {
    const dateUses = file.source.match(/\bnew Date\b/g) ?? [];
    const nowUses = file.source.match(/\bDate\.now\b/g) ?? [];
    if (file.name === 'time-gate-api.ts') {
      assert.equal(dateUses.length, 1, 'occurred_at 是唯一允许的 new Date');
      assert.equal(nowUses.length, 1, 'request_id 是唯一允许的 Date.now');
    } else {
      assert.equal(dateUses.length, 0, `${file.name} 不得构造日期`);
      assert.equal(nowUses.length, 0, `${file.name} 不得读取当前时间`);
    }
  }
});

/* -------------------------------------------------------------------------- */
/* A-15：窗口常量                                                              */
/* -------------------------------------------------------------------------- */

const WINDOW_CONSTANTS = [
  ['04:45', /\b04:45\b/],
  ['05:15', /\b05:15\b/],
  ['06:00', /\b06:00\b/],
  ['07:00', /\b07:00\b/],
  ['285', /\b285\b/],
  ['315', /\b315\b/],
  ['360', /\b360\b/],
  ['420', /\b420\b/],
];

test('A-15：renderer 源码不含窗口起止常量与分钟数字面量（后端下发的 unlock_at_beijing 原串属数据）', () => {
  const targets = [
    ...rendererSources().map(file => ({ label: `src/renderer/${file.name}`, source: file.source })),
    { label: 'dist/renderer/renderer.js', source: readProjectFile('dist/renderer/renderer.js') },
  ];
  for (const target of targets) {
    for (const [token, re] of WINDOW_CONSTANTS) {
      assert.ok(!re.test(target.source), `A-15 ${target.label} 不得出现窗口常量「${token}」`);
    }
  }
});

/* -------------------------------------------------------------------------- */
/* A-16：无新的独立 IPC 通道调用                                                */
/* -------------------------------------------------------------------------- */

const CHANNEL_LITERAL = /['"`][a-z][a-z0-9-]*:[a-z][a-z0-9-]+['"`]/g;

test('A-16：renderer 源码不含 IPC 通道字面量 / invoke / ipcRenderer', () => {
  for (const file of rendererTypeSources()) {
    const channels = file.source.match(CHANNEL_LITERAL) ?? [];
    assert.deepEqual(channels, [], `A-16 ${file.name} 不得出现 IPC 通道字面量`);
    assert.ok(!/\.invoke\s*\(/.test(file.source), `A-16 ${file.name} 不得直接 invoke 通道`);
    assert.ok(!/\bipcRenderer\b/.test(file.source), `A-16 ${file.name} 不得接触 ipcRenderer`);
  }
  const bundle = readProjectFile('dist/renderer/renderer.js');
  assert.ok(!/\bipcRenderer\b/.test(bundle), 'A-16 产物不得含 ipcRenderer');
  assert.ok(!/\.invoke\s*\(/.test(bundle), 'A-16 产物不得直接 invoke 通道');
});

test('A-16：写通道只通过已冻结的宿主方法 setTradeTimeGate（窄化能力），调用点只在面板一处', () => {
  const callSites = rendererTypeSources()
    .map(file => ({ name: file.name, count: (file.source.match(/\.setTradeTimeGate\s*\(/g) ?? []).length }))
    .filter(entry => entry.count > 0);
  assert.deepEqual(callSites, [{ name: 'time-gate-panel.ts', count: 1 }]);

  const api = readProjectFile('src/renderer/time-gate-api.ts');
  assert.ok(api.includes('typeof candidate !== \'function\''), '必须做可选方法判定，缺失时降级');
  assert.ok(api.includes('return null'), '宿主缺失写能力时返回 null，由面板按不可用降级');
});

test('A-16：renderer 不新增快照字段之外的读取；只消费 time_gate 的 8 个字段', () => {
  const files = rendererTypeSources().filter(file => file.name.startsWith('time-gate-'));
  const fieldUses = new Set();
  for (const file of files) {
    for (const match of file.source.matchAll(/gate\.([a-z_]+)/g)) {
      fieldUses.add(match[1]);
    }
  }
  const allowed = new Set([
    'enabled',
    'blocked',
    'reason',
    'unlock_at_beijing',
    'clock_status',
    'clock_source',
    'observed_at',
    'domain_code',
  ]);
  for (const field of fieldUses) {
    assert.ok(allowed.has(field), `time-gate-* 只允许消费 8 个字段，发现 gate.${field}`);
  }
  assert.equal(fieldUses.size, 8, `必须覆盖全部 8 个字段，实际：${[...fieldUses].sort().join(', ')}`);
});
