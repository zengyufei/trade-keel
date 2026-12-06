/**
 * 渲染进程与 preload 的打包步骤。
 *
 * 两者都必须是**单文件、无相对 require** 的产物：
 * - preload 在 sandbox: true 下只能 require 受限的内置模块，不能加载相对路径文件；
 * - 渲染进程由 <script> 直接加载，不能带 CommonJS 的 `exports` 包装。
 * 因此用 esbuild 打成 IIFE，通道常量等共享模块在打包时内联，保持单一事实来源。
 */

import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await build({
  entryPoints: [path.join(projectRoot, 'src/preload/preload.ts')],
  outfile: path.join(projectRoot, 'dist/preload/preload.js'),
  bundle: true,
  platform: 'node',
  format: 'iife',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});

await build({
  entryPoints: [path.join(projectRoot, 'src/renderer/renderer.ts')],
  outfile: path.join(projectRoot, 'dist/renderer/renderer.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome120',
  logLevel: 'warning',
});

process.stdout.write('bundled: dist/preload/preload.js, dist/renderer/renderer.js\n');
