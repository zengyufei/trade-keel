/**
 * #30 取证脚本：给三种模式各造一份**本机合成**样本，产出快照 JSON 与操作日志。
 *
 * 用途：
 * - 沙盘：走真实的 ManualDesk / SandboxExecutor 路径（下单 → 成交 → 撤单 → 平仓），
 *   证明「未成交后撤销」与「成交后平仓」两条闭环；
 * - 虚拟盘 / 实盘：只有只读快照与一个外部持仓样本，没有任何执行入口。
 *
 * 全部数据是本地合成数据，不连任何交易所、不读真实凭证。
 *
 * 用法：node output/issue-30/seed-sample.mjs --db <db 路径> --out <输出目录>
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..', '..', 'apps', 'desktop');

const { SqliteDriver, migrateUp } = await import(path.join(desktopRoot, 'dist/storage/index.js'));
const { TradeRepository, makeScope } = await import(path.join(desktopRoot, 'dist/trade/index.js'));
const { TradeSession } = await import(path.join(desktopRoot, 'dist/main/trade-session.js'));

function parseArgs(argv) {
  const args = { db: null, out: here, keepOpen: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--db') args.db = argv[++index];
    else if (key === '--out') args.out = argv[++index];
    else if (key === '--keep-open') args.keepOpen = true;
    else throw new Error(`未知参数 ${key}`);
  }
  if (!args.db) throw new Error('必须指定 --db <db 路径>');
  return args;
}

const args = parseArgs(process.argv.slice(2));
fs.mkdirSync(args.out, { recursive: true });

const log = [];
function record(line) {
  log.push(line);
  process.stdout.write(`${line}\n`);
}

// 1) 建库并迁移到最新 schema。
const driver = new SqliteDriver({ filePath: args.db });
driver.open();
migrateUp(driver);
record(`# 建库完成：${path.basename(args.db)}`);

// 2) 沙盘：真实执行路径。
const sandboxScope = makeScope('sandbox', 'acct_sandbox_local');
const sandboxSession = new TradeSession({
  mode: 'sandbox',
  accountId: 'acct_sandbox_local',
  databaseFilePath: args.db,
});
record(`# 沙盘会话命名空间：${sandboxSession.scope.mode}/${sandboxSession.scope.account_id}`);

const filled = sandboxSession.submitIntent({
  mode: 'sandbox',
  account_id: 'acct_sandbox_local',
  inst_id: 'BTC-USDT',
  side: 'buy',
  order_type: 'market',
  quantity: '0.010',
});
record(`# 沙盘市价买入 0.010 BTC-USDT → ${filled.state}（${filled.message}）`);

const openOrder = sandboxSession.submitIntent({
  mode: 'sandbox',
  account_id: 'acct_sandbox_local',
  inst_id: 'ETH-USDT',
  side: 'buy',
  order_type: 'limit',
  limit_price: '1.00',
  quantity: '0.001',
});
record(`# 沙盘限价挂单 ETH-USDT（远离市价，不成交）→ ${openOrder.state}`);
const canceled = sandboxSession.cancelIntent({ client_intent_id: openOrder.client_intent_id });
record(`# 沙盘撤单 ${openOrder.client_intent_id} → ${canceled.state}（${canceled.message}）`);

const sandboxSnapshotBeforeClose = sandboxSession.snapshot();
fs.writeFileSync(
  path.join(args.out, 'mode-sandbox-open.json'),
  `${JSON.stringify(sandboxSnapshotBeforeClose, null, 2)}\n`,
);
record(`# 沙盘快照已写出：持仓 ${sandboxSnapshotBeforeClose.positions.length} 行`);

const positionId = sandboxSnapshotBeforeClose.positions[0]?.position_id;
if (!positionId) {
  throw new Error('沙盘样本没有成交持仓，无法演示平仓');
}
if (args.keepOpen) {
  record(`# --keep-open：跳过平仓，保留一笔未平仓手动持仓用于界面截图`);
} else {
  const closeResult = sandboxSession.closePosition({ position_id: positionId });
  record(`# 沙盘全平 ${positionId} → ${closeResult.state}（${closeResult.message}）`);
}

const sandboxSnapshot = sandboxSession.snapshot();
if (!args.keepOpen) {
  fs.writeFileSync(
    path.join(args.out, 'mode-sandbox-after-close.json'),
    `${JSON.stringify(sandboxSnapshot, null, 2)}\n`,
  );
}
record(
  `# 沙盘收尾快照：持仓 ${sandboxSnapshot.positions.length} 行 / 委托 ${sandboxSnapshot.orders.length} 行 / 一致性 ${sandboxSnapshot.consistency_ok}`,
);
sandboxSession.close();

// 3) 虚拟盘 / 实盘：只读样本（外部持仓 + 禁用连接），无执行入口。
for (const mode of ['demo', 'live']) {
  const accountId = mode === 'demo' ? 'acct_demo_local' : 'acct_live_local';
  const scope = makeScope(mode, accountId);
  const repository = new TradeRepository(driver, scope);
  const now = new Date().toISOString();
  repository.upsertTradingAccount(scope, {
    display_name: mode === 'demo' ? '虚拟盘账户（离线样本）' : '实盘账户（离线样本）',
    venue: 'okx',
    connection_state: 'disabled',
    base_currency: 'USDT',
    created_at: now,
    updated_at: now,
  });
  repository.upsertPosition(scope, {
    mode,
    account_id: accountId,
    position_id: `pos-${mode}-sample-1`,
    instId: 'ETH-USDT',
    base_ccy: 'ETH',
    quote_ccy: 'USDT',
    ownership: 'external',
    direction: 'long',
    state: 'open',
    quantity: '0.005',
    average_entry_price: '3000.00',
    realized_pnl: '0.00000000',
    margin: '15.00000000',
    leverage: '1',
    opened_at: now,
    updated_at: now,
  });

  const session = new TradeSession({ mode, accountId, databaseFilePath: args.db });
  const snapshot = session.snapshot();
  fs.writeFileSync(
    path.join(args.out, `mode-${mode}.json`),
    `${JSON.stringify(snapshot, null, 2)}\n`,
  );
  record(
    `# ${mode} 快照已写出：命名空间 ${snapshot.namespace} / 可执行 ${snapshot.executable} / 持仓 ${snapshot.positions.length} 行`,
  );
  try {
    session.submitIntent({
      mode,
      account_id: accountId,
      inst_id: 'ETH-USDT',
      side: 'buy',
      order_type: 'market',
      quantity: '0.001',
    });
    record(`# ${mode} 写通道：没有拒绝，这是异常`);
  } catch (error) {
    record(`# ${mode} 写通道被拒：${error.code ?? error.name}（${error.message}）`);
  }
  session.close();
}

driver.close();
fs.writeFileSync(path.join(args.out, 'manual-desk-run.txt'), `${log.join('\n')}\n`);
record(`# 日志已写出：manual-desk-run.txt`);
