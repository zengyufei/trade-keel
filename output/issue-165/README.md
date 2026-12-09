# Issue #165 策略 A 本地沙盘入场证据

## 配置与迁移

- 验证环境为 macOS arm64、Node.js `24.11.1`、npm `11.6.2`。起点为 `42266311fec405ae0e4d69375dd62a48ef7ac489`。上游为 #32 (`4c830ccd`)、#44 (`5d079fe9`) 与 #31 (`7850255`)。
- 测试使用合成收盘与报价，在系统临时目录建独立 SQLite 文件，通过 `migrateUp` 应用既有 001–003 迁移。每项测试结束关闭连接并删除临时库。无需端口或凭证。
- `order_intents` 保存状态和计划止损风险，`risk_state` 保存账户资本占用，追加的 `audit_events` 保存同账户、同基础币、同收盘时刻的结果与候选判定。沿用既有表和迁移，本票无新增迁移。测试使用沙盘默认初始本金 `1000 USDT` 和底牌比例 `0.329`。

## 命令与演示

```sh
cd apps/desktop
npm ci
npm run build
node --test --test-name-pattern='演示' test/trade-strategy-a-entry.test.mjs
node --test test/trade-strategy-a-entry.test.mjs
npm test
npm run typecheck
cd ../..
git diff --check 42266311..HEAD
```

1. 演示先用 `buildFixedSmokeCandles` 和 v0.1 回放产生 `2026-01-10T08:35:00Z` 的真实回放触发信号；回放阶段不提供报价，SQLite 尚无订单、成交或意图。
2. 取触发收盘价、止损和 setup 标识，复用 `planEntry` 生成尺寸，将合成 ask `100.05` 与 `收盘 + 29.999 秒` 的时钟送至 `StrategyAEntry.enter`。
3. 接线返回 `filled` 且 `confirmed=true`，读回 SQLite 成交价 `100.05000000`、一张订单及其关联意图。
4. 运行全文件可重演同收盘的截止、换产品重发、独立连接写锁竞争及模拟确认丢失。

## 验收映射

| 条件 | 自动化断言（`apps/desktop/test/trade-strategy-a-entry.test.mjs`） | 观察结果 |
| --- | --- | --- |
| AC1 截止 | [29.999 秒](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L93)、[30.000 与 30.001 秒](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L121) | 同一个毫秒精度收盘原点。29.999 秒端口一次；两条过期路径端口、订单、成交和账本均为零。 |
| AC2 幂等与败选 | [确认后重放](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L138)、[拒单释放后重放](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L161) | 现货胜出，永续败选留痕；换请求 ID、换意图后缀与关闭重开连接后均读回同一意图。拒单且占用已释放时也不会补发。 |
| AC3 占用与预留 | [同币和异币竞争](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L178)、[事务回滚](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L234) | 第二条连接在第一条事务中无法取得写锁。提交后、撮合前分别看到 `submitted`、计划风险 `2.39790000`、日内预留 `300.59940000` 和 0 张订单，同币拒因 `occupied_by_intent`，异币拒因 `risk_budget_exhausted`。SQL 失败撤销意图、额度和审计写入，端口未调用。 |
| AC4 实际确认与恢复 | [成功](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L93)、[确认丢失](../../apps/desktop/test/trade-strategy-a-entry.test.mjs#L278) | 成功路径保存实际全成确认，并比对同作用域订单原量、累计成交和落库成交。丢失确认进入 `unknown` 并保留风险，重开连接后由 #32 对账得 `reconciled_filled`，重复回报不增加业务行。 |
| AC5 证据与门禁 | 本页、[门禁输出](gates.md)、PR 正文 | 命令、配置、演示、通过数量、已知问题和未验证范围可逐项复核。 |

## 已知问题

- 本机 Homebrew 的 Node 25 缺少 `libsimdjson.29.dylib`，最初的 `npm ci` 因此无法启动。切到可用的 Node `24.11.1` 后安装、构建和门禁完成。该版本的 `node:sqlite` 会输出实验性警告。
- 开工检查点 `092b4b6` 已推到远端，阶段记录写在 [GitHub #165](https://github.com/zengyufei/trade-keel/issues/165#issuecomment-7517005855)。Orca item 184 仅允许其 BackendBot 会话写入，派发 worker 的写入请求被拒。由协调会话补录。

## 本版不做与 NOT VERIFIED

- UI、IPC、K2、真实 OKX 实盘/虚拟盘、凭证和网络接线均在票外，未验证。
- 此入口接收调用方已经收齐并执行上游准入的候选批次，未验证行情时钟驱动、自动 arm、止损保护和持仓退出联动。
- 沙盘演示验证全成与拒单。逐笔部分成交、永续实际合约撮合、持仓退出后的资金释放不在此次验证范围。未知提交在没有对账证据时保持预留。
- 竞争测试使用同进程、独立 SQLite 连接，实际竞争同一个文件写锁。未验证多进程运行时的压力和吞吐。
