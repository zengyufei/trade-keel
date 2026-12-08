# Issue #31 — 资金基数 T 与比例预算（REQ-T2-03）

## 1. 范围与基线

- 分支：`zengyufei/ae-issue31-capital-budget`
- 复测基线：`origin/main` `5d079fe9dabd15f60dc06bd37641155977e48ae7`
- `index.ts` 保留 #161 的 `same-coin-priority` 和本票的 `capital-budget` 导出。#32 接续 PR #164 尚未合入此基线。
- 代码范围：`apps/desktop/src/trade/`（新增模块 + `index.ts` 追加导出）、`apps/desktop/test/`
- 本目录：`output/issue-31/`
- 运行模式：**仅本机 `sandbox` 本地模拟**。没有向 OKX 实盘或虚拟盘发送任何写请求，
  没有读取或输出真实凭证。`demo` / `live` 只用测试命名空间 + 合成 T0 验证隔离。

## 2. 口径（唯一事实源，未改写）

- 契约 `docs/architecture/t2-execution-contract.md` **§4「资金基数 T 与预算」**。
- 产品源方案 `交易策略与产品方案.md` **§2.1**（含 §5.1 的账户风险边界，本票不实现）。
- `T = T0 + 已实现盈亏 + 净入金 − 净出金`；**未实现盈亏不改变 T**。
- `r ∈ [0, 0.329]`；`35.7 : 31.4` 是冻结权重：
  `day = (1 − r) × T × 35.7 / 67.1`、`swing = (1 − r) × T × 31.4 / 67.1`、
  `reserve = r × T`。
- 底牌不进入自动交易；日内与波段不互借；占用只扣一次。
- 按 ArchBot 批准的 §4.2 口径，分配额度以 `max(0, T)` 为基数，账本依然保留实际 `T`。

**不涉及契约 §7.3**：本票没有 `R_trade` / `+nR` / 扣费保本价的计算，因此
**没有 import 也没有复制** `r-trade.ts` 的任何公式。任何下游票若要用这三条判定，
仍必须直接 import `computeRTrade` / `netGainPerUnit` / `feeBreakevenPrice` /
`quoteForTargetNet`。

## 3. 实现摘要

新增 `apps/desktop/src/trade/capital-budget.ts`（纯 TypeScript，不 import
Electron / Node API，无时钟、无随机、无 I/O）：

- `computeCapitalBase` / `capitalBaseFromLedger`：`T` 的公式与只追加账本适配；
  已实现净盈亏 = `realized_pnl + fee + funding_fee`。
- `allocateBudget`：按冻结权重分配日内 / 波段 / 底牌；返回 `rounding_residual`
  （三者合计与 `T` 的差）。可交易额度向下取 8 位，余数不分配，避免多分底牌。
- `BudgetOccupancyLedger`：以 `commitment_id` 去重，**订单转持仓不重复计算**。
- `CapitalBudgetBook` 按 `(mode, account_id)` 绑定。主动出金导致 `T` 为负时拒绝，
  已记账损益和费用保留真实 `T` 和重算记录。`T` 为负时仍可分批入金、提高非负初始本金或单独调整底牌比例。
  下调初始本金且候选 `T` 为负时拒绝整次变更。
- `checkBudgetAvailability`：只查指定桶的余量 + 账户可用余额；原因码复用
  §9.2 已有的 `risk_budget_exhausted` / `risk_insufficient_balance`。
- `BudgetRecomputeRecord`：每次重算记录原因、说明、前后状态与逐字段差异；
  `toBudgetConfigAuditEvent` 将配置变更装配为 `config.change`，已用既有 `LocalStore` 验证落库。
  `applyLedgerEntry` 在同一预算账本实例内按账本行标识去重，并记录 `ledger_reference`。
- `toRiskStateRow`：把预算快照装配成 `risk_state` 行，只填本票负责的字段；
  `day_anchor` / `week_anchor` / `high_water` / `halt_flags` 由风险子系统显式提供。

`apps/desktop/src/trade/index.ts` 只**追加**一组导出，未改动既有导出。

**没有数据库结构变更**：`risk_state` 表（#27 的版本 3 迁移）已经具备
`base_equity` / `ratio` / `total_equity` / `realized_pnl` / `net_deposit` /
`day_reserved` / `swing_reserved` 七个字段，正好覆盖本票状态。因此不需要新增
Up/Down 迁移；`trade-capital-budget-store.test.mjs` 在隔离临时库上验证了迁移到版本 3、
`risk_state` 往返、跨命名空间隔离，以及 Down 在数据存在时拒绝回滚（不静默丢数据）。

与 #30 快照口径一致。`base_equity` 为 `T0`，`total_equity` 为 `T`，`net_deposit` 为入金减出金，
`realized_pnl` 为已实现净损益，`ratio` 在 `risk_state` 中保存 `r`。`day_reserved` 和 `swing_reserved`
分别记录两桶的订单和持仓占用。`reserved_margin` 由 #30 独立汇总未平仓保证金，仅用于展示。

## 4. 验收条件逐条映射

### AC1 沙盘初始本金默认 1000 USDT 且可配置；已实现盈亏与模拟入出金改变 T，未实现盈亏不改变 T

| 验收点 | 断言位置 |
| :--- | :--- |
| 默认 `1000 USDT` | `trade-capital-budget.test.mjs`「AC1：沙盘初始本金默认 1000 USDT，且可配置」 |
| 可配置 | 同上（构造参数 `2500.5`、运行中改为 `800`） |
| `T = T0 + 已实现盈亏 + 净入金 − 净出金` | 「AC1：T = T0 + 已实现盈亏 + 净入金 − 净出金」 |
| 已实现盈亏 / 入金 / 出金改变 T | 「AC1：已实现盈亏、入金、出金改变 T」 |
| 未实现盈亏不改变 T | 「AC1：未实现盈亏不改变 T」（用 `unrealizedPnl` 造浮盈，T 不变） |

### AC2 `r ∈ [0, 32.9%]`，日内 / 波段按公式；两端点 + 中间值；两个基础权重不可各自修改

| 验收点 | 断言位置 |
| :--- | :--- |
| 两端点 + 中间值的逐位结果 | 「AC2：r 两端点与中间值…」（`0` / `0.1645` / `0.329`，另有 `0.1` / `0.25` / `0.05`） |
| 与公式一致（独立复算） | 同上，BigInt 有理数复算交叉验证 |
| `r = 32.9%` 等于原始比例 35.7 / 31.4 / 32.9 | 同上：`357 / 314 / 329` |
| `r = 0%` 时日内约 53.2%、波段约 46.8% | 同上：`532.04172876 / 467.95827123` |
| 两权重不可单独修改 | 「AC2：两个基础权重固定…」：`Object.isFrozen`、赋值抛 `TypeError`、拆分比例恒为 35.7 : 31.4、公共 API 无权重形参 |
| `r` 越界被拒 | 「AC2：r 越界被拒绝」（`-0.01` / `0.33`） |

### AC3 底牌不进入自动交易；不互借；区分基数 / 占用 / 余量 / 可用余额；占用不重复计算

| 验收点 | 断言位置 |
| :--- | :--- |
| 底牌不在任何预算桶 | 「AC3：底牌不进入自动交易，日内与波段不互借」：`357 + 314 = 671`，底牌 `329` 单独 |
| 日内 / 波段不互借 | 同上：日预算用尽后波段仍放行、日桶申请底牌额度被拒 |
| 压缩底牌按固定权重重新分配 | 「AC3：压缩底牌后释放的比例按固定权重分配到日内与波段」 |
| 区分基数 / 占用 / 余量 / 可用余额 | 「AC3：区分预算基数、占用、余量与可用余额」 |
| 订单 / 持仓占用不重复计算 | 「AC3：订单转持仓不重复计算占用本金」（同 `commitment_id` 覆盖不累加） |
| 可用余额不足 | 「AC3：可用余额不足时给出 risk_insufficient_balance」 |

### AC4 按模式 / 账户隔离；配置变化与重算原因可解释可审计；固定账本样本与公式一致

| 验收点 | 断言位置 |
| :--- | :--- |
| 模式 / 账户隔离 | 「AC4：预算按模式 / 账户隔离」（跨作用域抛 `trade_scope_violation`） |
| 非沙盘必须显式注入 T0 | 「AC4：非沙盘模式必须显式注入 T0」 |
| 配置变化可解释、可审计 | 「AC4：配置变化与重算原因可解释并可供审计」与隔离库 `config.change` 写入和按请求、模式、账户读回 |
| 固定账本样本 | 「AC4：固定账本样本与公式结果一致」+ `trade-capital-budget-store.test.mjs` 写库读回 |
| 失败关闭 | 「出金超过资金基数时失败关闭，不产生负预算」 |

### 共同交付约束

| 约束 | 落地 |
| :--- | :--- |
| REQ-G-06 证据包 | 本目录：实际命令 `commands.txt`、演示 `demo.mjs` + `demo-output.txt`、测试摘要、已知问题、本版不做清单、`NOT-VERIFIED.md` |
| 配置迁移 | **不适用**：无 schema 变更，复用 #27 版本 3 的 `risk_state`；已用隔离库验证往返与 Down |
| 真实自动化断言 | 新增 34 条测试全部有断言，无 `.skip`、无空断言 |
| 动态端口 | 不适用：本模块无监听端口、无网络 I/O |
| 不读真实凭证 | 全部合成数值；日志只输出十进制与计数 |
| 共享契约 / 术语 / 架构文件 | 未改动 `docs/architecture/**`、`GLOSSARY.md`、`contracts/**`、`docs/requirements/**`、`交易策略与产品方案.md`、`AGENTS.md` |
| 本地模拟 | `sandbox` 本地模拟；无实盘 / 虚拟盘写请求；不依赖 K2 |
| REQ-G-04 隔离 | 预算账本按 `(mode, account_id)` 绑定并逐操作断言；`demo` 只用测试命名空间 |

## 5. 门禁结果（实际执行）

PR #160 的 P1 回归以 `16254a1b` 为基线。修复前定向测试 1 通过、5 失败，修复后 6 项全绿。
已实现亏损、手续费及资金费可将 `T` 降至零或负数，每条账本记录只消费一次。
`T ≤ 0` 时可分配额度和两桶余量归零，已有占用继续保留。`T ≤ 0` 或可用余额耗尽时，
两桶准入均返回 `risk_insufficient_balance`。隔离 SQLite 测试验证 `total_equity = -0.01000000`
原样写入和读回。详见 [修复前](p1-before.txt) 和 [修复后](p1-after.txt) 的输出。

分批入金回归以 `4fdbaa35` 为基线，修复前 2 通过、3 失败，修复后 5 项通过。
两笔入金将 `T` 从 `-1` 依次变为 `-0.5` 和 `0.1`，两桶仅在补足后允许样本申请。
领域测试还验证负 `T` 时的配置留痕、拒绝出金与下调本金的原子性，隔离库测试读回 `T = -0.5` 和净入金 `0.5`。
见 [修复前](p1-installment-before.txt) 和 [修复后](p1-installment-after.txt) 的输出。

| 门禁 | 命令 | 结果 |
| :--- | :--- | :--- |
| 依赖 | `cd apps/desktop && npm ci` | 286 包，exit 0 |
| 全量测试（含构建 + node --test + 三项扫描） | `cd apps/desktop && npm test` | **390/390 pass，0 fail，0 skipped**，构建成功，三项扫描均 0 违规 |
| 类型检查 | `cd apps/desktop && npm run typecheck` | exit 0 |
| IPC 扫描 | `npm run scan:ipc` | 0 违规 |
| 存储边界 | `npm run scan:storage` | 0 违规 |
| 交易边界 | `npm run scan:trade` | 0 违规 |
| 空白检查 | `git diff --check origin/main...HEAD` | exit 0 |

原始日志：`npm-test.txt`、`typecheck.txt`、`scan-ipc.txt`、`scan-storage.txt`、
`scan-trade.txt`、`git-diff-check.txt`、`demo-output.txt`。

> 环境备注：本机 Homebrew 的 `node` 25.2.1 因 `libsimdjson.29.dylib` 缺失无法启动，
> 所有命令都改用 nvm 的 `node v24.11.1` 执行；这不影响仓库本身。

## 6. 配置迁移与演示步骤

### 6.1 配置迁移

**不适用**：本票没有新增表、列或索引。预算状态落在 #27 版本 3 迁移已创建的
`risk_state` 表。验证方式（见 `trade-capital-budget-store.test.mjs`）：

```text
migrateUp(driver)                    → 版本 3
PRAGMA table_info(risk_state)        → base_equity / ratio / total_equity /
                                       realized_pnl / net_deposit /
                                       day_reserved / swing_reserved 均存在且为 TEXT
upsertRiskState → getRiskState       → 逐字段一致
migrateDown(driver, 2) 且有数据       → 拒绝回滚（storage_migration_failed），数据保留
```

### 6.2 演示步骤

```bash
(cd apps/desktop && npm ci && npm run build)
node output/issue-31/demo.mjs
```

`demo.mjs` 会依次打印：固定账本样本的 `T`、`r` 两端点 + 中间值的预算、占用 / 余量 /
可用余额、`risk_state` 往返、以及逐条重算留痕。固定样本的逐项复算见
`fixed-samples.md`。

## 7. 测试摘要

| 测试文件 | 条数 | 覆盖 |
| :--- | ---: | :--- |
| `test/trade-capital-budget.test.mjs` | 26 | 资金基数、固定权重、预算隔离、审计、分批入金、配置和出金保护 |
| `test/trade-capital-budget-store.test.mjs` | 8 | 隔离库的账本重放、分批入金后的负 `T` 持久化、重开读回、配置审计、命名空间隔离及 Down 保护 |
| 全量 | 390 | 基线 356 条 + 本票 34 条，0 fail / 0 skipped |

## 8. 已知问题

- 账本触发的重算可通过 `ledger_reference` 追溯既有账本，配置审计可通过 `config.change` 追溯。
  日常运行中的账本消费和配置审计仍需调用方接线。
- 沙盘可用余额取 `T − 已占用`；`demo` / `live` 的可用余额必须由调用方注入账户快照，
  本票不连接真实余额。两种口径的语义对齐属后续 T6/T7 票。
- 预算按 8 位精度向下取整，固定账本样本在 `r = 0.329` 时有 `0.00000002 USDT` 未分配。

未验证事项见 [NOT-VERIFIED.md](NOT-VERIFIED.md)。

## 9. 本版不做清单

- 不连接真实余额、不调用划转 / 提币、不读取或打包真实凭证。
- 不实现账户风险基数 `E`、单笔 / 总风险阈值、日 / 周停机、高水位回撤（REQ-T2-06 / #34）。
- 不实现下单尺寸、1% 止损距离、杠杆校验（REQ-T2-07 / #37）。
- 不实现白名单、产品授权、时间禁入、订单保护、恢复 arm 闸门（T2-04 / T2-05 / T2-09 / T2-15）。
- 不新增预算权重，不让未实现盈亏进入 `T`，不动底牌比例上界 `32.9%`。
- 不改 UI / IPC / Electron 主进程；不改既有 #43 / #46 实现；不改共享契约 / 术语 / 架构文件。
