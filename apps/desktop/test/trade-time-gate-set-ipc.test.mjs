/**
 * `trade:time-gate-set` 写通道（#188 / REQ-T2-05 · FN-6.4 · ADR-0009）。
 *
 * 覆盖契约 §4 的 I-1…I-8：
 * - I-1 清单里有一条 `trade:time-gate-set`，`preloadMethod = 'setTradeTimeGate'`；
 * - I-2 参数缺失 / 未知字段 / 类型不符 / `enabled` 非布尔 → `ipc_bad_args`（不回显被拒值）；
 * - I-3 成功返回 `config.change` 审计字段（前后状态与变更一致）；
 * - I-4 同一 `request_id` 同结果重放幂等（不重复写审计），不同结果 → `trade_duplicate_id`；
 * - I-5 作用域不符 → `trade_scope_violation`；`enabled` 非布尔 → `trade_invalid_argument`；
 * - I-6 sender 被拒 → `ipc_forbidden`（不回显 URL / 路径）。
 *
 * 全程只用本机临时库与合成数据，不接实盘、不读写真实凭证。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeSession } from '../dist/main/trade-session.js';
import { TradeError } from '../dist/trade/errors.js';
import { registerHostIpc } from '../dist/main/host-ipc.js';
import {
  ALL_PRELOAD_METHODS,
  IPC_CHANNELS,
  IPC_MANIFEST,
  RENDERER_CALLABLE_CHANNELS,
  RENDERER_CALLABLE_METHODS,
} from '../dist/main/ipc-manifest.js';
import { createHostApi } from '../dist/preload/host-api.js';
import { createEvent, createFakeBridge, createFakeIpcMain, createFrame } from './ipc-helpers.mjs';

const RENDERER_ENTRY_PATH = '/Applications/TradeKeel.app/Contents/Resources/app/dist/renderer/index.html';
const RENDERER_ENTRY_URL = `file://${RENDERER_ENTRY_PATH}`;
const ACCOUNT = 'acct_sandbox_gate';
const NOW = '2026-12-24T00:00:00Z';

const tempDirs = [];
test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function makeSession(mode = 'sandbox', accountId = ACCOUNT) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-time-gate-set-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  driver.close();
  return {
    session: new TradeSession({ mode, accountId, databaseFilePath: filePath, now: () => NOW }),
    filePath,
  };
}

/** 另开一个只读连接统计审计条数（不打断会话持有的写连接）。 */
function countAuditEvents(filePath, requestId) {
  const reader = new SqliteDriver({ filePath });
  reader.open();
  try {
    const rows = reader.all(
      `SELECT COUNT(*) AS total FROM audit_events WHERE request_id = ? AND action = 'config.change' AND entity_type = 'time_gate'`,
      [requestId],
    );
    return Number(rows[0]?.total ?? 0);
  } finally {
    reader.close();
  }
}

function setup(tradeSession) {
  const ipcMain = createFakeIpcMain();
  const mainFrame = createFrame(RENDERER_ENTRY_URL);
  const log = { lines: [], log(level, message, fields) { this.lines.push({ level, message, fields }); } };
  registerHostIpc({
    ipcMain,
    senderPolicy: { mainFrame, rendererEntryPath: RENDERER_ENTRY_PATH, devOrigin: null },
    getSnapshot: () => { throw new Error('宿主快照不在本测试范围'); },
    requestExplicitQuit: () => undefined,
    hideWindow: () => undefined,
    getLaunchAtLogin: () => false,
    setLaunchAtLogin: () => false,
    tradeSession,
    log: (level, message, fields) => log.log(level, message, fields),
  });
  return { ipcMain, mainFrame, log };
}

function request(overrides = {}) {
  return {
    enabled: false,
    actor: 'local_user',
    request_id: 'req_tg_001',
    occurred_at: NOW,
    evidence: null,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* I-1 清单                                                                     */
/* -------------------------------------------------------------------------- */

test('I-1：清单含 trade:time-gate-set 一条，preload 方法名双向一致', () => {
  const specs = IPC_MANIFEST.filter(spec => spec.channel === 'trade:time-gate-set');
  assert.equal(specs.length, 1, '通道必须只有一条');
  const spec = specs[0];
  assert.equal(spec.direction, 'renderer-to-main');
  assert.equal(spec.transport, 'invoke');
  assert.equal(spec.args, 'trade_time_gate_set');
  assert.equal(spec.returns, 'TradeTimeGateSetResult');
  assert.equal(spec.preloadMethod, 'setTradeTimeGate');
  assert.ok(ALL_PRELOAD_METHODS.includes('setTradeTimeGate'));
  assert.ok(RENDERER_CALLABLE_METHODS.includes('setTradeTimeGate'));

  const api = createHostApi(createFakeBridge());
  assert.ok(Object.keys(api).includes('setTradeTimeGate'));
  assert.deepEqual(Object.keys(api).sort(), [...ALL_PRELOAD_METHODS].sort());
});

/* -------------------------------------------------------------------------- */
/* I-2 参数校验                                                                 */
/* -------------------------------------------------------------------------- */

test('I-2：参数缺失 / 未知字段 / 类型不符 / enabled 非布尔 → ipc_bad_args 且不回显被拒值', async () => {
  const { session } = makeSession();
  const { ipcMain, mainFrame } = setup(session);
  const event = createEvent(mainFrame);
  const secret = 'sk-live-DO-NOT-ECHO-9f3a2c';

  const rejected = [
    ['缺参数', []],
    ['多参数', [request(), request()]],
    ['未知字段', [{ ...request(), extra: secret }]],
    ['未知顶层字段', [{ ...request(), path: '/Users/someone/secret' }]],
    ['enabled 非布尔', [{ ...request(), enabled: 'false' }]],
    ['enabled 缺失', [{ actor: 'local_user', request_id: 'req_tg_002', occurred_at: NOW }]],
    ['actor 非字符串', [{ ...request(), actor: 42 }]],
    ['actor 是路径', [{ ...request(), actor: '/Users/someone/secret' }]],
    ['request_id 非法字符', [{ ...request(), request_id: 'bad id!' }]],
    ['request_id 缺失', [{ enabled: false, actor: 'local_user', occurred_at: NOW }]],
    ['occurred_at 不可解析', [{ ...request(), occurred_at: 'not-a-time' }]],
    ['occurred_at 非字符串', [{ ...request(), occurred_at: 123 }]],
    ['evidence 未知字段', [{ ...request(), evidence: { unknown: 'x' } }]],
    ['evidence 字段类型不符', [{ ...request(), evidence: { sync_healthy: 'yes' } }]],
    ['evidence 非对象', [{ ...request(), evidence: 'x' }]],
  ];

  for (const [label, args] of rejected) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.tradeTimeGateSet, event, ...args),
      error => {
        assert.equal(error.code, 'ipc_bad_args', `${label} 必须是 ipc_bad_args`);
        assert.ok(!error.message.includes(secret), `${label} 不得回显被拒值`);
        assert.ok(!error.message.includes('/Users/'), `${label} 不得回显路径`);
        assert.ok(!error.stack.includes(secret), `${label} 栈不得回显被拒值`);
        return true;
      },
      label,
    );
  }
});

test('I-2：合法载荷（含证据）被接受', async () => {
  const { session } = makeSession();
  const { ipcMain, mainFrame } = setup(session);
  const result = await ipcMain.invoke(
    IPC_CHANNELS.tradeTimeGateSet,
    createEvent(mainFrame),
    request({
      request_id: 'req_tg_ok',
      evidence: {
        source: 'synthetic_fixture',
        observed_at: '2026-12-23T23:59:00Z',
        sync_healthy: true,
        offset_ms: 0,
      },
    }),
  );
  assert.equal(result.payload.source, 'synthetic_fixture');
  assert.equal(result.payload.offset_ms, 0);
});

/* -------------------------------------------------------------------------- */
/* I-3 返回形状                                                                 */
/* -------------------------------------------------------------------------- */

test('I-3：成功返回审计字段，前后状态与变更一致', async () => {
  const { session } = makeSession();
  const { ipcMain, mainFrame } = setup(session);

  const result = await ipcMain.invoke(
    IPC_CHANNELS.tradeTimeGateSet,
    createEvent(mainFrame),
    request({ request_id: 'req_tg_shape' }),
  );

  assert.deepEqual(Object.keys(result).sort(), [
    'action',
    'actor',
    'after_state',
    'before_state',
    'entity_id',
    'entity_type',
    'occurred_at',
    'payload',
    'request_id',
  ]);
  assert.equal(result.action, 'config.change');
  assert.equal(result.entity_type, 'time_gate');
  assert.equal(result.entity_id, 'time_gate');
  assert.equal(result.request_id, 'req_tg_shape');
  assert.equal(result.occurred_at, NOW);
  assert.equal(result.actor, 'local_user');
  assert.deepEqual(result.before_state, { enabled: true });
  assert.deepEqual(result.after_state, { enabled: false });
  assert.deepEqual(result.payload, {
    source: null,
    observed_at: null,
    sync_healthy: null,
    offset_ms: null,
  });
});

/* -------------------------------------------------------------------------- */
/* I-4 幂等重放                                                                 */
/* -------------------------------------------------------------------------- */

test('I-4：同一 request_id 同结果重放幂等且不重复写审计；不同结果 → trade_duplicate_id', async () => {
  const { session, filePath } = makeSession();
  const { ipcMain, mainFrame } = setup(session);
  const event = createEvent(mainFrame);

  const first = await ipcMain.invoke(
    IPC_CHANNELS.tradeTimeGateSet,
    event,
    request({ request_id: 'req_tg_replay' }),
  );
  assert.equal(countAuditEvents(filePath, 'req_tg_replay'), 1, '首次调用写一条审计');

  const replay = await ipcMain.invoke(
    IPC_CHANNELS.tradeTimeGateSet,
    event,
    request({ request_id: 'req_tg_replay' }),
  );
  assert.deepEqual(replay, first, '幂等重放必须返回同一结果');
  assert.equal(countAuditEvents(filePath, 'req_tg_replay'), 1, '重放不得重复写审计');

  await assert.rejects(
    () => ipcMain.invoke(
      IPC_CHANNELS.tradeTimeGateSet,
      event,
      request({ request_id: 'req_tg_replay', enabled: true }),
    ),
    error => {
      assert.equal(error.code, 'trade_duplicate_id');
      assert.ok(!error.message.includes('req_tg_replay'), '不得回显请求标识');
      return true;
    },
  );
  assert.equal(countAuditEvents(filePath, 'req_tg_replay'), 1, '冲突请求不得写第二条审计');
});

/* -------------------------------------------------------------------------- */
/* I-5 作用域与领域参数                                                         */
/* -------------------------------------------------------------------------- */

test('I-5：作用域不符 → trade_scope_violation（跨边界保留领域码且不回显命名空间）', async () => {
  const { session } = makeSession();
  const { ipcMain, mainFrame } = setup(session);

  // 领域层：会话绑定的命名空间与传入的不一致 → 直接拒绝。
  assert.throws(
    () => session.setTimeGateEnabled(
      { mode: 'sandbox', account_id: 'acct_other_account' },
      false,
      { actor: 'local_user', request_id: 'req_tg_scope', occurred_at: NOW },
    ),
    error => {
      assert.ok(error instanceof TradeError);
      assert.equal(error.code, 'trade_scope_violation');
      assert.ok(!error.message.includes('acct_other_account'), '领域错误不得回显账户标识');
      return true;
    },
  );

  // IPC 层：领域码穿透成稳定领域码。
  const boundScope = { mode: 'sandbox', account_id: 'acct_scope_bound' };
  const fakeSession = {
    scope: { mode: 'sandbox', account_id: 'acct_scope_exposed' },
    snapshot: () => { throw new Error('不在本测试范围'); },
    submitIntent: () => { throw new Error('不在本测试范围'); },
    cancelIntent: () => { throw new Error('不在本测试范围'); },
    closePosition: () => { throw new Error('不在本测试范围'); },
    setTimeGateEnabled: () => {
      throw new TradeError('trade_scope_violation', '跨账户的读写一律拒绝');
    },
  };
  assert.notDeepEqual(fakeSession.scope, boundScope);

  const { ipcMain: fakeIpcMain, mainFrame: fakeFrame } = setup(fakeSession);
  await assert.rejects(
    () => fakeIpcMain.invoke(IPC_CHANNELS.tradeTimeGateSet, createEvent(fakeFrame), request()),
    error => {
      assert.equal(error.code, 'trade_scope_violation');
      assert.ok(!error.message.includes('acct_scope'), '不得回显命名空间');
      return true;
    },
  );
});

test('I-5：enabled 非布尔在领域层 → trade_invalid_argument', () => {
  const { session } = makeSession();
  assert.throws(
    () => session.setTimeGateEnabled(
      session.scope,
      'false',
      { actor: 'local_user', request_id: 'req_tg_invalid', occurred_at: NOW },
    ),
    error => {
      assert.ok(error instanceof TradeError);
      assert.equal(error.code, 'trade_invalid_argument');
      return true;
    },
  );
});

/* -------------------------------------------------------------------------- */
/* I-6 sender 校验                                                              */
/* -------------------------------------------------------------------------- */

test('I-6：sender 不是主窗口顶层 frame 或 URL 不合法 → ipc_forbidden 且不回显来源', async () => {
  const { session } = makeSession();
  const { ipcMain, mainFrame } = setup(session);

  const childFrame = { url: RENDERER_ENTRY_URL, top: mainFrame };
  const rejected = [
    createEvent(childFrame),
    createEvent(createFrame(RENDERER_ENTRY_URL)),
    createEvent(createFrame('file:///tmp/evil/index.html')),
    createEvent(createFrame('http://localhost:5173/index.html')),
    createEvent(null),
    createEvent(undefined),
  ];

  for (const event of rejected) {
    await assert.rejects(
      () => ipcMain.invoke(IPC_CHANNELS.tradeTimeGateSet, event, request()),
      error => {
        assert.equal(error.code, 'ipc_forbidden');
        assert.ok(!error.message.includes('/tmp/evil'), '不得回显来源路径');
        assert.ok(!error.message.includes('localhost'), '不得回显来源 URL');
        assert.ok(!error.message.includes('5173'), '不得回显来源端口');
        return true;
      },
    );
  }
});

/* -------------------------------------------------------------------------- */
/* I-7 契约文档与清单双向一致                                                     */
/* -------------------------------------------------------------------------- */

const CONTRACT_DOC_URL = new URL('../../../docs/architecture/desktop-ipc-contract.md', import.meta.url);

function readDoc() {
  return fs.readFileSync(CONTRACT_DOC_URL, 'utf8');
}

/** 抽取某个二级标题到下一个二级/三级标题之间的正文。 */
function section(doc, heading) {
  const start = doc.indexOf(heading);
  assert.ok(start >= 0, `契约文档缺少章节 ${heading}`);
  const rest = doc.slice(start + heading.length);
  const next = rest.search(/\n#{2,3} /);
  return next === -1 ? rest : rest.slice(0, next);
}

/** 取表格行（`| \`channel\` | ... |`），返回各列。 */
function tableRows(block, column0Prefix = '| `') {
  return block
    .split('\n')
    .filter(line => line.startsWith(column0Prefix))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
}

function backticked(cell) {
  return [...cell.matchAll(/`([^`]+)`/g)].map(match => match[1]);
}

test('I-7：契约 §3 通道表与 ipc-manifest 双向一致（含 trade:time-gate-set）', () => {
  const rows = tableRows(section(readDoc(), '## 3. 通道表（唯一事实源）'));
  const docChannels = rows.map(cells => backticked(cells[0])[0]);

  assert.deepEqual(docChannels, IPC_MANIFEST.map(spec => spec.channel));

  for (const cells of rows) {
    const channel = backticked(cells[0])[0];
    const spec = IPC_MANIFEST.find(entry => entry.channel === channel);
    assert.ok(spec, `契约多出清单外的通道 ${channel}`);
    const direction = cells[1].includes('main → renderer') ? 'main-to-renderer' : 'renderer-to-main';
    assert.equal(direction, spec.direction, `${channel} 方向`);
    const transport = cells[2] === '`webContents.send`'
      ? 'subscribe'
      : backticked(cells[2])[0];
    assert.equal(transport, spec.transport, `${channel} 传输形态`);
  }

  const gateRow = rows.find(cells => backticked(cells[0])[0] === 'trade:time-gate-set');
  assert.ok(gateRow, '契约 §3 缺少 trade:time-gate-set 一行');
  assert.ok(gateRow[3].includes('TradeTimeGateSetRequest'), '§3 参数列须指向 §10.6 载荷');
  assert.ok(gateRow[4].includes('TradeTimeGateSetResult'), '§3 返回列须指向 §10.6 返回');
});

test('I-7：契约 §5 参数校验覆盖全部 renderer 可调用通道', () => {
  const rows = tableRows(section(readDoc(), '## 5. 参数校验'));
  const docChannels = rows.map(cells => backticked(cells[0])[0]);
  assert.deepEqual([...docChannels].sort(), [...RENDERER_CALLABLE_CHANNELS].sort());
  const gateRow = rows.find(cells => backticked(cells[0])[0] === 'trade:time-gate-set');
  assert.ok(gateRow, '§5 缺少 trade:time-gate-set 规则');
  assert.ok(gateRow[1].includes('§10.6'), '§5 规则须指向 §10.6 白名单');
  assert.equal(backticked(gateRow[2])[0], 'ipc_bad_args');
});

test('I-7：契约 §10.2 补入 time_gate 及其 8 字段', () => {
  const block = section(readDoc(), '### 10.2 `TradeSnapshot` 字段白名单');
  assert.ok(/^\s+time_gate\s/m.test(block), '§10.2 须列出 time_gate 字段');
  const timeGateBlock = block.slice(block.indexOf('time_gate（TradeTimeGateView'));
  for (const field of [
    'enabled',
    'blocked',
    'reason',
    'unlock_at_beijing',
    'clock_status',
    'clock_source',
    'observed_at',
    'domain_code',
  ]) {
    assert.ok(
      new RegExp(`^\\s+${field}\\s`, 'm').test(timeGateBlock),
      `§10.2 time_gate 缺少字段 ${field}`,
    );
  }
});

test('I-7：契约 §10.6 载荷与返回白名单与实现字段一致', () => {
  const block = section(readDoc(), '### 10.6 `trade:time-gate-set` 载荷与返回白名单');
  const requestBlock = block.slice(block.indexOf('TradeTimeGateSetRequest'), block.indexOf('TradeTimeGateSetEvidence'));
  for (const field of ['enabled', 'actor', 'request_id', 'occurred_at', 'evidence']) {
    assert.ok(new RegExp(`^\\s+${field}\\??\\s`, 'm').test(requestBlock), `§10.6 入参缺少 ${field}`);
  }
  for (const field of ['source', 'observed_at', 'sync_healthy', 'offset_ms']) {
    assert.ok(new RegExp(`^\\s+${field}\\??\\s`, 'm').test(block), `§10.6 证据缺少 ${field}`);
  }
  const resultBlock = block.slice(block.indexOf('TradeTimeGateSetResult'));
  for (const field of [
    'action',
    'entity_type',
    'entity_id',
    'request_id',
    'occurred_at',
    'actor',
    'before_state',
    'after_state',
    'payload',
  ]) {
    assert.ok(new RegExp(`^\\s+${field}\\s`, 'm').test(resultBlock), `§10.6 返回缺少 ${field}`);
  }
});
