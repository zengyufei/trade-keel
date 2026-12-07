#!/usr/bin/env node
/**
 * 合成标记（synthetic_secret_marker）脱敏链路取证脚本。
 *
 * 契约文档 §7：注入合成标记到进程环境，断言快照、IPC 错误、日志与 DOM 文本均不含该值。
 *
 * 用法：node scripts/marker-check.mjs
 * 退出码：0 = 无泄露；1 = 有泄露（并打印泄露位置）。
 *
 * 标记值只在本进程内使用；输出里只显示标记的**长度与指纹**，不显示原值。
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const markerName = 'TK_TEST_SECRET_MARKER';
const markerValue = process.env[markerName] ?? 'SYNTH_MARKER_VALUE_DO_NOT_LEAK_9f3a2c';
process.env[markerName] = markerValue;

const { DesktopHost } = await import(path.join(projectRoot, 'dist/host/desktop-host.js'));
const { registerHostIpc } = await import(path.join(projectRoot, 'dist/main/host-ipc.js'));
const { IPC_CHANNELS } = await import(path.join(projectRoot, 'dist/main/ipc-manifest.js'));
const { createHostApi } = await import(path.join(projectRoot, 'dist/preload/host-api.js'));

const RENDERER_ENTRY_PATH = path.join(projectRoot, 'dist/renderer/index.html');
const RENDERER_ENTRY_URL = `file://${RENDERER_ENTRY_PATH}`;

/* ---------------------------------------------------------------- 最小 DOM -- */

function createElement(tagName) {
  const element = {
    tagName,
    className: '',
    dataset: {},
    hidden: false,
    checked: false,
    childNodes: [],
    listeners: {},
    _text: '',
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          element._text += node;
        } else {
          element.childNodes.push(node);
        }
      }
    },
    replaceChildren(...nodes) {
      element.childNodes = [];
      element._text = '';
      element.append(...nodes);
    },
    addEventListener(type, handler) {
      (element.listeners[type] ??= []).push(handler);
    },
    get textContent() {
      return element._text + element.childNodes.map(child => child.textContent).join('');
    },
    set textContent(value) {
      element._text = String(value);
      element.childNodes = [];
    },
  };
  return element;
}

function createFakeDom(html) {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  const registry = new Map();
  for (const id of ids) {
    registry.set(id, createElement('div'));
  }
  return {
    registry,
    document: {
      getElementById: id => registry.get(id) ?? null,
      createElement: tagName => createElement(tagName),
      allText: () => [...registry.values()].map(element => element.textContent).join('\n'),
    },
  };
}

/* ------------------------------------------------------------------ 场景 -- */

const logLines = [];
const host = new DesktopHost({
  services: [
    {
      id: 'host_context',
      title: '静态宿主上下文',
      required: true,
      dependsOn: [],
      start() {},
      stop() {},
    },
    {
      id: 'state_store',
      title: '本地状态存储',
      required: true,
      dependsOn: ['host_context'],
      start() {
        throw new Error(`连接失败：${markerValue}`);
      },
      stop() {},
    },
  ],
});

const handlers = new Map();
const ipcMain = {
  handle(channel, listener) {
    handlers.set(channel, listener);
  },
  on(channel, listener) {
    handlers.set(channel, listener);
  },
};

const mainFrame = { url: RENDERER_ENTRY_URL, top: null };
mainFrame.top = mainFrame;

registerHostIpc({
  ipcMain,
  senderPolicy: { mainFrame, rendererEntryPath: RENDERER_ENTRY_PATH, devOrigin: null },
  getSnapshot: () => host.snapshot(),
  requestExplicitQuit: () => undefined,
  hideWindow: () => undefined,
  getLaunchAtLogin: () => false,
  setLaunchAtLogin: () => false,
  log: (level, message, fields) => {
    logLines.push(JSON.stringify({ level, message, ...(fields ?? {}) }));
  },
});

await host.start();

const snapshot = await handlers.get(IPC_CHANNELS.snapshot)({ senderFrame: mainFrame });
const snapshotText = JSON.stringify(snapshot);
const logText = logLines.join('\n');

// IPC 错误路径：非法参数
let ipcErrorText = '';
try {
  await handlers.get(IPC_CHANNELS.snapshot)({ senderFrame: mainFrame }, 'extra');
} catch (error) {
  ipcErrorText = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`;
}

// 错误 sender 路径
let forbiddenText = '';
try {
  await handlers.get(IPC_CHANNELS.snapshot)({ senderFrame: { url: RENDERER_ENTRY_URL, top: null } });
} catch (error) {
  forbiddenText = `${error.message}\n${error.stack ?? ''}`;
}

// DOM 渲染
const html = fs.readFileSync(path.join(projectRoot, 'src/renderer/index.html'), 'utf8');
const bundle = fs.readFileSync(path.join(projectRoot, 'dist/renderer/renderer.js'), 'utf8');
const { document } = createFakeDom(html);
const context = vm.createContext({
  window: {
    tradeKeelHost: createHostApi({
      invoke: async channel => (channel === IPC_CHANNELS.snapshot ? snapshot : false),
      send: () => undefined,
      on: () => undefined,
    }),
  },
  document,
  console,
  setTimeout,
  clearTimeout,
  Promise,
  URL,
});
vm.runInContext(bundle, context, { filename: 'renderer.js' });
await new Promise(resolve => setImmediate(resolve));
await new Promise(resolve => setImmediate(resolve));
const domText = document.allText();

/* ------------------------------------------------------------------ 报告 -- */

const checks = [
  ['host:snapshot 载荷', snapshotText],
  ['IPC 错误（ipc_bad_args）', ipcErrorText],
  ['IPC 错误（ipc_forbidden）', forbiddenText],
  ['主进程日志', logText],
  ['渲染进程 DOM 文本', domText],
];

let leaked = 0;
const lines = [];
lines.push('# 合成标记脱敏链路取证');
lines.push('');
lines.push(`- 标记环境变量名：${markerName}`);
lines.push(`- 标记值长度：${markerValue.length} 字符（原值不打印）`);
lines.push(`- 标记值指纹：sha256 前 12 位 = ${(await import('node:crypto')).createHash('sha256').update(markerValue).digest('hex').slice(0, 12)}`);
lines.push('');
lines.push('| 检查项 | 是否含标记 | 含标记的字符数 |');
lines.push('| --- | --- | --- |');

for (const [name, text] of checks) {
  const hits = text.split(markerValue).length - 1;
  if (hits > 0) {
    leaked += 1;
  }
  lines.push(`| ${name} | ${hits === 0 ? '否 ✅' : `是 ❌（${hits} 处）`} | ${hits} |`);
}

const reason = snapshot.services.find(service => service.id === 'state_store')?.reason ?? '';
lines.push('');
lines.push('## 失败原因（已脱敏，可直接展示给渲染进程）');
lines.push('');
lines.push('```text');
lines.push(reason);
lines.push('```');
lines.push('');
lines.push('## 结论');
lines.push('');
lines.push(
  leaked === 0
    ? '合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中；脱敏链路成立。'
    : `合成标记出现在 ${leaked} 处输出中，脱敏链路失效。`,
);

process.stdout.write(`${lines.join('\n')}\n`);
process.exit(leaked === 0 ? 0 : 1);
