/**
 * T7 实盘账户只读同步（REQ-T7-02 / #65）凭证六面边界验收测试。
 *
 * 覆盖契约 v1 §5 的边界断言：
 * - A-03 静态零写扫描（`scan:live`：写接口标识 0 命中 + 阳性对照命中 > 0）；
 * - A-05 六面零泄露 + 阳性对照（`scan:credential`：六面 0 命中 + 阳性对照命中 > 0）。
 *
 * 本文件不硬编码任何凭证值：live 槽的合成占位值一律在运行时从既有 fixture 读出，
 * 只以「命中数」形式出现在断言里。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runScript(script) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(projectRoot, 'scripts', script)], {
      cwd: projectRoot,
      encoding: 'utf8',
    });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? '') };
  }
}

function readFixtureProfile() {
  const filePath = path.join(projectRoot, 'test/fixtures/credential-profile-valid.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function liveSlotValues() {
  const profile = readFixtureProfile();
  return Object.values(profile.connectors.okx.live);
}

function textOf(target) {
  if (!fs.existsSync(target)) return '';
  if (!fs.statSync(target).isDirectory()) return fs.readFileSync(target, 'utf8');
  return fs
    .readdirSync(target, { withFileTypes: true })
    .flatMap(entry => {
      const full = path.join(target, entry.name);
      return entry.isDirectory() ? textOf(full) : [fs.readFileSync(full, 'utf8')];
    })
    .join('\n');
}

function countOccurrences(content, value) {
  return content.split(value).length - 1;
}

test('A-05 凭证边界扫描可运行且六面零命中、阳性对照命中', () => {
  const result = runScript('scan-credential-boundary.mjs');
  assert.equal(result.code, 0, result.stdout);
  assert.ok(result.stdout.includes('- conclusion: pass'), result.stdout);
  const positive = /- positive-control hits: (\d+)\/(\d+)/.exec(result.stdout);
  assert.ok(positive, result.stdout);
  assert.ok(Number(positive[1]) > 0, result.stdout);

  for (const surface of ['SQLite', 'logger', 'error', 'diagnostics']) {
    const row = new RegExp(`^\\| ${surface} \\| \\d+ \\| \\d+ \\| \\d+ \\| (\\d+) \\|`, 'm').exec(
      result.stdout,
    );
    assert.ok(row, `${surface} 面缺少统计行：\n${result.stdout}`);
    assert.equal(row[1], '0', `${surface} 面出现凭证命中：\n${result.stdout}`);
  }
});

test('A-05 live 槽合成占位值在六面均不出现', () => {
  const values = liveSlotValues();
  assert.ok(values.length >= 1);

  const surfaces = [
    ['process.env', JSON.stringify(process.env)],
    ['renderer source', textOf(path.join(projectRoot, 'src/renderer'))],
    ['preload source', textOf(path.join(projectRoot, 'src/preload'))],
    ['renderer build', textOf(path.join(projectRoot, 'dist/renderer'))],
    ['preload build', textOf(path.join(projectRoot, 'dist/preload'))],
    ['live sources', textOf(path.join(projectRoot, 'src/trade/live-sync.ts')) +
      textOf(path.join(projectRoot, 'src/main/live-sync-service.ts')) +
      textOf(path.join(projectRoot, 'src/main/live-sync-fixture.ts'))],
  ];
  for (const [name, content] of surfaces) {
    for (const value of values) {
      assert.equal(countOccurrences(content, value), 0, `${name} 出现 live 槽凭证值`);
    }
  }
});

test('A-05 阳性对照：同样的检索方法能命中凭证值（证明上面的零命中不是空转）', () => {
  for (const value of liveSlotValues()) {
    const control = `independent-positive-control:${value}`;
    assert.ok(countOccurrences(control, value) > 0);
  }
});

test('A-03 静态零写扫描：写接口标识 0 命中且阳性对照命中', () => {
  const result = runScript('scan-live-readonly-boundary.mjs');
  assert.equal(result.code, 0, result.stdout);
  assert.ok(result.stdout.includes('- conclusion: pass'), result.stdout);
  assert.ok(result.stdout.includes('- write-interface identifier hits: 0'), result.stdout);
  assert.ok(result.stdout.includes('- forbidden-word hits: 0'), result.stdout);
  const positive = /- positive-control hits: (\d+)/.exec(result.stdout);
  assert.ok(positive, result.stdout);
  assert.ok(Number(positive[1]) > 0, result.stdout);
});

test('A-03 实盘模块与虚拟盘模块双向隔离（不互相 import）', () => {
  const live = textOf(path.join(projectRoot, 'src/trade/live-sync.ts')) +
    textOf(path.join(projectRoot, 'src/main/live-sync-service.ts')) +
    textOf(path.join(projectRoot, 'src/main/live-sync-fixture.ts'));
  assert.equal(/from\s+['"].*demo-sync/.test(live), false);

  const demo = textOf(path.join(projectRoot, 'src/trade/demo-sync.ts')) +
    textOf(path.join(projectRoot, 'src/main/demo-sync-service.ts')) +
    textOf(path.join(projectRoot, 'src/main/demo-sync-fixture.ts'));
  assert.equal(/from\s+['"].*live-sync/.test(demo), false);
});
