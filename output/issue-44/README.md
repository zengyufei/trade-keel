# T2 Trade 0.2 验收证据 · #44 同币互斥与 A setup 优先级

REQ-T2-13 / FN-5.6。实现依据为 `docs/architecture/t2-execution-contract.md` §11 与《交易策略与产品方案》§3.1.1、§3.1.4。

## 工单验收清单

- [x] **AC1 同币占用与账户预留。** `readSameCoinOccupancy` 按基础币合并现货和永续，覆盖已有仓位及未对清增加风险意图。测试夹具在同一个 SQLite 写事务内读取占用并预留账户额度，双连接验证两个步骤都持有写锁。测试验证占用阻断、跨币预算拒绝和异常回滚，逐次比对 `order_intents` 全行保持不变。
- [x] **AC2 已有占用优先，v0.2 可在空闲时抢占，v0.1 必须等新 1h 回撤。** `decideSameCoinSlot` 复用 `resolveSameCoinPriority`，在无占用且已启用 v0.2 赢得槽位时记录作废的 v0.1 setup ID。同一个 ID 即使随后变为已触发也被拒绝，新 ID 可竞争。测试亦验证 v0.2 未启用时不会作废旧状态。
- [x] **AC3 产品方案 §3.1.4 回归。** 覆盖 v0.1 待触发被 v0.2 抢占、v0.1 已成交保留管理、同刻同级做多且现货已授权时优先现货。测试夹具对同次触发只应用一次判定，胜出方预留被拒后重复触发或尝试换成败选永续均不预留、不落单。永续优先适用于现货未授权或做空仅有永续合资格的用例。
- [x] **AC4 模式／账户隔离和可解释输出。** 相同币种在不同模式或账户的占用互不影响，跨作用域传入快照或占用直接拒绝。候选结果区分胜出、仓位／意图占用、产品无权限、败选等理由。`domain_code` 使用已有原因码，`rule_trace` 保留判定过程。

## 共同交付约束

- [x] **REQ-G-06。** 本目录提供命令、配置迁移说明、复现步骤、测试日志、已知问题及范围清单，可纳入 T2 验收包。
- [x] **自动化／迁移／端口。** `trade-same-coin-priority.test.mjs` 的 30 个用例含正反断言。测试和演示用临时隔离 SQLite，沿用 003 的策略仓基础币唯一索引。没有 schema 变更、额外迁移、监听端口及新增配置或环境变量。
- [x] **合成数据和文件权限。** 测试、演示使用合成账户和本地 K 线样本。变更限于新增交易模块、追加 `index.ts` 导出、新测试及本目录。没有凭证读取或打包。
- [x] **本地模拟及 REQ-G-04。** 交易事实由本地沙盘测试构造，其他模式只做命名空间断言。不发交易所写请求，不在线拉 K 线，不依赖 K2。

## 决策与意图的边界

- `same-coin-priority.ts` 只读占用和归属并返回优先级判定。生产入口移除了 `executeSameCoinEntry`。测试中的 `accountDecisionForEvidence` 将判定、测试内的触发去重和账户预留组合起来，覆盖事务行为。
- 在旧 head `83a3b83`，`same-coin-priority.ts:968–985` 的直写是沙盘夹具手段。返工删除了生产代码中的这条路径。测试中的 `seedStrategyFillForEvidence` 仅构造已有成交和已对清的部分成交事实，与决策及预留夹具分开调用。
- 意图生命周期统一归 #32 的 `OrderIntentManager`。真实自动开仓接线标记 **NOT RUN**，依赖 [PR #158](https://github.com/zengyufei/trade-keel/pull/158)。触发收盘至提交 `<30s` 是 §6 / #32 边界，由 ArchBot 后续接线票验证。

## 归属与现有流程的边界

- 沙盘手动仓与策略仓可能都写为 `ownership='strategy'`。识别 A 持仓需要成交意图的策略版本或台账登记。手动与外部占用有独立拒绝理由。未决增加风险订单在部分成交后仍占用，明确只减仓的订单不会新占一个入场位。归属不明时暂停新增风险。
- 策略退出前可调用 `checkSameCoinExitAttribution`。遇到同标的冲突或归属未知时返回拒绝和人工核对提示。现有退出流程未改，本票验证的是这一前置判定。
- A 持仓期间禁止同方向加仓手动单，入口和反向互斥由 #30 手动台账实现。交易所外部改仓后的对账与保护接管沿既有 #45/#46 分工。#44 用本地合成事实验证对新 A 入场的阻断。
- 本模块不计算 `R_trade`、`+nR` 或扣费保本价。

## 配置、命令与演示

变基到 `origin/main` 的 `12d2449` 后使用 Node v24.11.1 运行以下验证。依赖已安装，本次复验复用 `node_modules`。新环境先在 `apps/desktop` 运行 `npm ci`。演示自动建临时库、应用既有迁移，并在结束后清理。

```sh
cd apps/desktop
npm test
npm run typecheck
npm run scan:ipc
npm run scan:storage
npm run scan:trade
node --test test/trade-same-coin-priority.test.mjs
cd ../..
node output/issue-44/demo.mjs > output/issue-44/demo-output.json
git diff --check origin/main...HEAD
```

运行后在 `demo-output.json` 检查永续仓占位、另一账户可入场、v0.2 抢占、v0.2 结束后旧触发仍拒绝、同级现货优先五组决策。测试样本及日志索引见 [fixed-samples.md](fixed-samples.md)。

## 测试摘要与已知问题

- `npm test` 构建及 356 个测试通过，0 失败、0 跳过。IPC、存储、交易边界扫描各 0 违规。日志见 `npm-test.txt` 及 `scan-*.txt`。
- 生产导出回归在旧实现中因 `executeSameCoinEntry` 仍可见而失败，移除后通过。
- 类型检查及 diff 检查结果见 `typecheck.txt` 和 `git-diff-check.txt`。
- Homebrew 的 Node v25.2.1 在本机缺失动态库，验证环境采用现有的 Node v24.11.1。该版本运行 `node:sqlite` 会提示实验性功能。
- 冻结回放路径没有策略来源字段的旧意图，在未注入台账登记时保持未知归属并阻断新增风险。

## 本版不做清单

- 策略 B、AI、并行自动开仓模式、持仓在两个 A setup 之间转移。
- 桌面 IPC 接线、手动台账写入、退出策略重写、实盘／OKX 虚拟盘执行、在线策略行情接入。

## NOT VERIFIED

见 [NOT-VERIFIED.md](NOT-VERIFIED.md)。
