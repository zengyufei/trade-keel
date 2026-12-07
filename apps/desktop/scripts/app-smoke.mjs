#!/usr/bin/env node
/**
 * 未签名 .app 的可重复冒烟驱动：启动 → 读宿主日志 →（可选）重复启动 / 关闭窗口 / 重新唤起 → 退出。
 *
 * 只通过环境变量与 AppleScript 驱动真实应用，不修改产品行为：
 *   node scripts/app-smoke.mjs --out <log> [--fault <ids>] [--login-launch]
 *        [--capture <png>] [--close-after-ms <n>] [--second-instance] [--reopen]
 *        [--hold-ms <n>] [--quit applescript|none] [--app <path>] [--expect-db <path>]
 *
 * `--expect-db <path>`：断言打包后的应用真的在主进程打开了本机状态库：
 * 文件存在、文件头是 WAL 模式、`schema_migrations` 里有版本记账。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultApp = path.join(projectRoot, 'dist-app', 'mac-arm64', 'TradeKeel.app');

function parseArgs(argv) {
  const args = {
    out: null,
    app: defaultApp,
    fault: '',
    loginLaunch: false,
    capture: null,
    closeAfterMs: null,
    settleMs: 1500,
    secondInstance: false,
    reopen: false,
    quit: 'applescript',
    holdMs: 0,
    timeoutMs: 30000,
    expectDb: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    const next = () => argv[++index];
    if (key === '--out') args.out = next();
    else if (key === '--app') args.app = next();
    else if (key === '--fault') args.fault = next();
    else if (key === '--login-launch') args.loginLaunch = true;
    else if (key === '--capture') args.capture = next();
    else if (key === '--close-after-ms') args.closeAfterMs = Number(next());
    else if (key === '--settle-ms') args.settleMs = Number(next());
    else if (key === '--second-instance') args.secondInstance = true;
    else if (key === '--reopen') args.reopen = true;
    else if (key === '--quit') args.quit = next();
    else if (key === '--hold-ms') args.holdMs = Number(next());
    else if (key === '--timeout-ms') args.timeoutMs = Number(next());
    else if (key === '--expect-db') args.expectDb = next();
    else throw new Error(`未知参数 ${key}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.out) {
  throw new Error('必须指定 --out <log 路径>');
}

const binary = path.join(args.app, 'Contents', 'MacOS', 'TradeKeel');
const lines = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function record(line) {
  lines.push(line);
  process.stdout.write(`${line}\n`);
}

function note(message) {
  record(`[smoke] ${message}`);
}

function hasLine(fragment, fromIndex = 0) {
  return lines.slice(fromIndex).some(line => line.includes(fragment));
}

const env = { ...process.env };
if (args.fault) env.TRADEKEEL_HOST_FAULT_INJECT = args.fault;
if (args.loginLaunch) env.TRADEKEEL_VERIFY_LOGIN_LAUNCH = '1';
if (args.capture) {
  env.TRADEKEEL_VERIFY_CAPTURE_PATH = args.capture;
  env.TRADEKEEL_VERIFY_SETTLE_MS = String(args.settleMs);
}
if (args.closeAfterMs !== null) env.TRADEKEEL_VERIFY_CLOSE_WINDOW_MS = String(args.closeAfterMs);

record(`[smoke] 命令：node scripts/app-smoke.mjs ${process.argv.slice(2).join(' ')}`);
record(`[smoke] 产物：${args.app}`);
record(`[smoke] 环境：${JSON.stringify({
  TRADEKEEL_HOST_FAULT_INJECT: env.TRADEKEEL_HOST_FAULT_INJECT ?? null,
  TRADEKEEL_VERIFY_LOGIN_LAUNCH: env.TRADEKEEL_VERIFY_LOGIN_LAUNCH ?? null,
  TRADEKEEL_VERIFY_CAPTURE_PATH: env.TRADEKEEL_VERIFY_CAPTURE_PATH ?? null,
  TRADEKEEL_VERIFY_CLOSE_WINDOW_MS: env.TRADEKEEL_VERIFY_CLOSE_WINDOW_MS ?? null,
})}`);

let exited = null;
const child = spawn(binary, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', chunk => {
  for (const line of String(chunk).split('\n')) {
    if (line.trim()) record(line);
  }
});
child.stderr.on('data', chunk => {
  for (const line of String(chunk).split('\n')) {
    if (line.trim()) record(`[app-stderr] ${line}`);
  }
});
child.on('exit', (code, signal) => {
  exited = { code, signal };
});

async function waitFor(fragment, timeoutMs, fromIndex = 0) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasLine(fragment, fromIndex)) return true;
    if (exited) return false;
    await sleep(100);
  }
  note(`等待超时：${fragment}`);
  return false;
}

async function runCommand(command, commandArgs, timeoutMs) {
  return new Promise(resolve => {
    const proc = spawn(command, commandArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', chunk => {
      stdout += String(chunk);
    });
    proc.stderr.on('data', chunk => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.on('exit', code => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

const summary = { steps: [] };

const started = await waitFor('"message":"启动完成"', args.timeoutMs);
summary.steps.push({ step: 'startup', ok: started });
if (started) {
  const line = lines.find(entry => entry.includes('"message":"启动完成"'));
  note(`启动完成：${line}`);
}

if (args.expectDb) {
  const dbPath = path.resolve(args.expectDb);
  const databaseStep = { path: dbPath };
  // 宿主日志给 host_service 的消息带 `[服务 id]` 前缀，所以只匹配消息体。
  const databaseReady = await waitFor('本机状态库已就绪', 10000);
  databaseStep.serviceReady = databaseReady;
  try {
    await fs.access(dbPath);
    databaseStep.exists = true;
    // SQLite 文件头第 18/19 字节是读写版本：2 = WAL。
    const handle = await fs.open(dbPath, 'r');
    const header = Buffer.alloc(20);
    await handle.read(header, 0, 20, 0);
    await handle.close();
    databaseStep.walHeader = header[18] === 2 && header[19] === 2;
    const { DatabaseSync } = await import('node:sqlite');
    const connection = new DatabaseSync(dbPath);
    const row = connection
      .prepare('SELECT MAX(version) AS version FROM schema_migrations')
      .get();
    databaseStep.schemaVersion = row?.version ?? null;
    const tableRow = connection
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")
      .get();
    databaseStep.tableCount = Number(tableRow?.n ?? 0);
    connection.close();
  } catch (error) {
    databaseStep.exists = false;
    databaseStep.error = error instanceof Error ? error.message : String(error);
  }
  note(`本机状态库检查：${JSON.stringify(databaseStep)}`);
  summary.steps.push({ step: 'database', ...databaseStep });
}

if (args.secondInstance) {
  const mark = lines.length;
  const second = spawn(binary, [], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let secondOut = '';
  second.stdout.on('data', chunk => {
    secondOut += String(chunk);
  });
  second.stderr.on('data', chunk => {
    secondOut += String(chunk);
  });
  const secondExit = await new Promise(resolve => {
    const timer = setTimeout(() => {
      second.kill('SIGKILL');
      resolve({ code: null, signal: 'timeout' });
    }, 15000);
    second.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  note(`第二个实例退出：code=${secondExit.code} signal=${secondExit.signal}`);
  for (const line of secondOut.split('\n')) {
    if (line.trim()) record(`[second-instance] ${line}`);
  }
  // 主窗口本来就可见时 show 事件不会再次触发，因此用「宿主只启动过一次 + 首个实例仍存活」判定。
  const hostStartCount = lines.filter(line => line.includes('"message":"desktop_host 启动开始"')).length;
  const showEventAfterSecondLaunch = hasLine('"message":"主窗口已显示"', mark);
  note(
    `已有实例保持存活：${exited === null}；desktop_host 启动次数：${hostStartCount}；` +
      `第二个实例触发窗口显示事件：${showEventAfterSecondLaunch}`,
  );
  summary.steps.push({
    step: 'second-instance',
    secondExitCode: secondExit.code,
    primaryStillRunning: exited === null,
    desktopHostStartCount: hostStartCount,
    windowShownAgain: showEventAfterSecondLaunch,
  });
}

if (args.closeAfterMs !== null) {
  const closed = await waitFor('"message":"主窗口已隐藏（宿主继续运行）"', 15000);
  note(`关闭窗口后宿主继续运行：${closed}`);
  summary.steps.push({ step: 'close-window-hides', ok: closed, hostAlive: exited === null });
}

if (args.reopen) {
  const mark = lines.length;
  const result = await runCommand('open', ['-a', args.app], 10000);
  note(`重新唤起（open -a）exit=${result.code} ${result.stderr}`);
  const shown = await waitFor('"message":"主窗口已显示"', 10000, mark);
  note(`主窗口重新显示：${shown}`);
  summary.steps.push({ step: 'reopen', ok: shown });
}

if (args.holdMs > 0) {
  await sleep(args.holdMs);
}

if (args.quit === 'applescript') {
  const attempts = [
    ['osascript', ['-e', 'tell application id "com.tradekeel.desktop" to quit']],
    ['osascript', ['-e', 'quit app "TradeKeel"']],
  ];
  let quitOk = false;
  for (const [command, commandArgs] of attempts) {
    const result = await runCommand(command, commandArgs, 15000);
    note(`${command} ${commandArgs.join(' ')} → exit=${result.code} stdout=${result.stdout} stderr=${result.stderr}`);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && exited === null) {
      await sleep(100);
    }
    if (exited) {
      quitOk = true;
      break;
    }
  }
  summary.steps.push({ step: 'explicit-quit', ok: quitOk, exit: exited });
  if (!quitOk && exited === null) {
    note('应用未响应 quit，强制结束进程（非 explicit_quit 路径，仅用于清理）');
    child.kill('SIGKILL');
  }
} else {
  summary.steps.push({ step: 'explicit-quit', skipped: true });
  if (exited === null) {
    child.kill('SIGTERM');
  }
}

note(`进程退出：code=${exited?.code ?? 'null'} signal=${exited?.signal ?? 'null'}`);
summary.exit = exited;
summary.lines = lines.length;

await fs.mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
await fs.writeFile(args.out, `${lines.join('\n')}\n${JSON.stringify({ summary })}\n`, 'utf8');
note(`日志已写入 ${args.out}`);
