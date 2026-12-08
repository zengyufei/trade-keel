# Issue #32 — 订单意图幂等与超时查单（REQ-T2-08）

## 范围与基线

- 票号：#32（[T2] 订单意图幂等与超时查单，REQ-T2-08）
- 分支：`feat/be-32-order-intent-continuation`，接续已关闭且熔断的 #158。
- 指定起点与初次 `git fetch origin main` 结果均为 `12d2449318086bb3b6443c5c1c0a3947bc237fa1`（#159）。最新对照基线为 `7850255d63c7f857960fafa4f730181a85ec8c29`（#160），通过合并提交保留远端历史。
- 与 #160 的冲突只涉及交易入口。沿用现有分区，完整保留 `capital-budget`、`order-intent`、`r-trade` 和 `same-coin-priority` 导出。订单意图实现与回归仍与已通过语义复核的 `2def1a9f7fda92497c39e350363a3eda088f4e8f` 一致。
- 复用 #158 旧 head `497999fab45b26a4b9897910dab6b428fcc0b5cb` 相对指定起点的实现与回归。#158 和原分支保持原状。
- 代码范围：`apps/desktop/src/trade/order-intent.ts`（新增）、
  `apps/desktop/src/trade/index.ts`（仅追加导出）、
  `apps/desktop/test/trade-order-intent.test.mjs`（新增）
- 本目录：`output/issue-32/`
- 运行模式：**仅本机 `sandbox_sim` 本地模拟**。没有向 OKX 实盘或虚拟盘发送任何写请求，
  没有读取真实凭证，不依赖 K2，不在线获取策略 K 线。

## 实现摘要

新增 `apps/desktop/src/trade/order-intent.ts`（纯 TypeScript，不 import Node/Electron API，
`scripts/scan-trade-boundary.mjs` 静态锁定该边界）：

| 能力 | 落点 |
| :--- | :--- |
| 唯一客户端意图标识 | `makeClientIntentId` / `parseClientIntentId` / `assertClientIntentId`，形态固定为 `intent_<mode>_<account_id>_<ulid>`（契约 §3） |
| 意图状态机 | `ORDER_INTENT_STATES` / `ORDER_INTENT_TRANSITIONS` / `findIntentTransitionPath`（契约 §6） |
| 幂等提交 | `OrderIntentManager.submit`：命中既有意图直接返回，**不调用提交端口** |
| 超时查单查成交 | `OrderIntentManager.reconcile`：只读 `orders` 与 `fills` 后对账 |
| 延迟 / 重复回报 | `OrderIntentManager.applyReport`：按 `report_id` 去重，状态不倒退 |
| 重启识别 | `OrderIntentManager.resume` + `OrderIntentStore` |
| 占用口径 | `intentOccupancy` / `summarizeIntentOccupancy` |
| #30 复用入口 | `createOrderIntentManager(db, scope, submit?)`：主进程一个对象完成生成标识、提交、查单对账、回报与查询 |

### 三条硬纪律

1. **不盲目重发**：本模块**没有**任何「重新提交」入口。超时后的唯一出路是
   `reconcile`（查单 / 查成交）与 `applyReport`（回报）；重复请求走
   `submit` 的重复分支，连提交端口都不调用。
2. **状态不明时保持占用**：意图停在 `unknown` 时 `occupied_risk` 保持原值、
   `occupancy_retained=true`；占用不因超时被悄悄释放。
3. **不重复记账**：回报只推进**意图状态**，不写 `orders` / `fills` / `ledger_entries`
   （那是 #27 沙盘执行器的职责），因此重复回报在结构上就不可能二次记账。

### 口径边界（本票不触及 §7.3）

- 本模块**不计算** `R_trade`、含费净收益、扣费保本价，**不复制任何公式**，
  因此**不 import `r-trade.ts`**（契约 §7.3 的原语保持单一事实源，本票没有第二个口径）。
- 意图携带的 `reserved_risk` 由调用方直接传入（#37 尺寸结果），本模块原样保存、
  按状态计算占用，**不反算价格、不反算风险额度**。
- 本模块**不做准入 / 白名单 / 价格判定**；§7.3 的两个时点（准入用 `P_plan`、
  成交后用实际成交均价）在本模块里都不出现，没有混用点。

### 实现口径说明（与契约 §6 的关系）

- 一次全成按 #159 的 §6 走 `submitted → filled` 或 `acknowledged → filled`。两条路径均按作用域和意图查询订单和成交。落库订单须为 `filled`，原订单量、订单累计成交量和按 `fill_id` 去重后的成交量须完全一致。证据缺失或不一致时保留占用，并记录原因。
- 提交端口返回 `accepted` 后，还须核对回报的状态、累计成交量与订单及去重后的成交证据。通过后才存 `submit_ack`，其字段为 `order_state`、`filled_quantity`、`exchange_order_id`。前两项记录核对通过的提交回报值，订单标识取自 `orders.exchange_order_id`。历史说明固定为「提交回报核对通过」。状态推进始终依据库内证据，`submit_ack` 供追溯。
- 部分成交按同一订单单位精确计算余量，原始预留风险乘余量比例，仅在最终金额向上取整到 8 位。已对清成交移交持仓，最后一次对清结果随意图持久化。证据不足时保留尚未移交的预留，确认余量终结并对清后释放。
- 调用提交端口前持久化 `submitted`。订单写入与回报处理之间中断时，重开 SQLite 后意图仍需对账，原有占用保留。`port_called` 只记录是否调用过提交端口，落库拒单对账使用 `exchange_rejected`。
- `unknown` **不可** `expired`：§6 给 `unknown` 的后继只有三个 `reconciled_*`，
  且「状态不明时保持占用」要求占用不能因超时被无声释放。
- 时间入参一律 `assertTimestamp` 校验：非法时间直接拒绝，避免 `Date.parse` 得到 `NaN` 后
  把 §6 的 30 秒提交窗口**无声跳过**。
- 领域码只取契约 §9.2 已有码：`duplicate_intent`、`intent_expired`、
  `unknown_state_reconcile_required`、`exchange_rejected`。**未自造同义拼写。**

### 与 #30（手动交易台）的接口对齐

- **标识生成只走一个入口**：`makeClientIntentId(scope, ulid)`。主进程生成 ULID 后调用它，
  **不自己拼** `intent_<mode>_<account_id>_<ulid>` 字符串；形态与 `order_intents` 主键
  `(mode, account_id, client_intent_id)` 一致。
- **查询只走一个入口**：`OrderIntentManager.resume(clientIntentId)` 返回
  `state` / `confirmed` / `needs_reconcile` / `order_state` / `recorded_quantity`，并可读到 `intent.submit_ack`，
  直接满足「超时 / 回报延迟 / 重复回报只查单不重发」与「重启后识别已有意图」。
- **一个对象装配**：`createOrderIntentManager(db, scope, submit?)` 把存储、管理器与可选提交端口
  一次装好，主进程只持有它，不分别 new。
- **不新增平行通道**：通道集合仍按契约 §12 冻结为
  `trade:intent-submit` / `trade:intent-cancel`；渲染进程不传 `client_intent_id` 作为幂等键
  （那是本票落地后在同一通道上的扩展）。
- **不改 docs**：#30 的展示层字段见 docs PR #159（`desktop-ipc-contract` §10），
  本票未改动 `docs/architecture/**`。

## 数据库迁移

**本票不需要新增迁移。**

- 意图落在 #20 已建的 `order_intents`
  （`mode` / `account_id` / `client_intent_id` / `state` / `payload` /
  `created_at` / `updated_at`）上：`state` 存契约 §6 的意图状态，
  `payload` 存脱敏后的意图明细、状态历史和可选的 `submit_ack`（JSON 文本）。已有 payload 缺少该字段时仍可读取。
- 契约 §8「与 #20 的边界」要求 T2 迁移**只加列**、不重复 `CREATE TABLE`；
  本票不需要新列，因此不产生第二套迁移、不动 `schema_migrations`。
- 「查单 / 查成交」只读既有的 `orders` 与 `fills` 两张表（#27 建的）。
- 既有迁移的 Up/Down 验证仍在 `apps/desktop/test/trade-migration.test.mjs`
  （`npm test` 内的用例），本票未改动该测试与迁移清单。

## 配置

**本票不新增任何配置项。**

- 模式与账户由调用方按 `makeScope(mode, account_id)` 传入，仓储与存储实例绑定该命名空间；
  跨模式 / 跨账户读写按 `trade_scope_violation` 拒绝。
- 本地模拟撮合的标的参数（`tick_size` / `lot_size` / 费率）由调用方的
  `SandboxExecutor` 持有，本模块不感知标的。
- 监听端口：本模块不监听任何端口；测试库是临时文件（`fs.mkdtempSync`），
  路径由系统临时目录给出，不硬编码。

## 实际运行命令

```sh
# 依赖安装（仓库无 lockfile 变更时按需执行）
cd apps/desktop && npm ci

# 构建
cd apps/desktop && npm run build

# 全量测试（build + node --test + scan:ipc + scan:storage + scan:trade）
cd apps/desktop && npm test

# 类型检查
cd apps/desktop && npm run typecheck

# 三项边界扫描（npm test 内已含，此处单独取证）
cd apps/desktop && npm run scan:ipc
cd apps/desktop && npm run scan:storage
cd apps/desktop && npm run scan:trade

# 订单意图测试与聚焦回归（构建后）
(cd apps/desktop && node --test test/trade-order-intent.test.mjs)
(cd apps/desktop && node --test --test-name-pattern='§6 .* → filled|AC3 重启后识别已有意图及已确认结果' test/trade-order-intent.test.mjs)

# 合成标记脱敏链路（额外取证）
cd apps/desktop && npm run evidence:marker

# 演示脚本（本目录，输出可复算 JSON 摘要）
node output/issue-32/demo/run-demo.mjs

# 最终对照基线与空白检查
git fetch origin main
git rev-parse origin/main
git diff --check origin/main...HEAD
git diff --name-only origin/main...HEAD
```

> 本次取证使用 Node `v24.11.1`（内置 `node:sqlite`）和 npm `11.6.2`。命令从仓库根目录分别执行。

## 演示步骤

演示脚本 `output/issue-32/demo/run-demo.mjs` 一次跑完五个场景，
输出 `output/issue-32/demo/demo-output.json`（可复算，无敏感值）：

| 场景 | 演示内容 | 结果 |
| :--- | :--- | :--- |
| A 幂等 | 同一 `client_intent_id` 提交两次 | 第二次 `duplicate` / `duplicate_intent`，提交端口调用 1 次，订单 1 行、成交 1 行、账本 1 行 |
| B 超时查单查成交 | 撮合完成但受理回报丢失 → `reconcile` | 超时后 `unknown`、占用 `1.00000000` 保留；对账后 `reconciled_filled`；`resubmitted=false`；订单 / 成交 / 账本行数前后一致 |
| C 延迟 + 重复回报 | 延迟回报到达 + 同 `report_id` 再报一次 + 迟到旧回报 | 延迟回报推进到 `reconciled_filled`；重复回报 `duplicate_report` 不改状态；迟到旧回报 `changed=false` 不倒退；成交 1 行、账本 1 行 |
| D 重启识别 | 落库后关闭并重开同一个 SQLite 文件 | `resume` 认出 `filled`、已确认成交 `3.00000000` 和重开前相同的三字段 `submit_ack`，重开后再次提交返回 `duplicate`，提交端口调用 0 次、订单 1 行 |
| E 状态不明 | 请求未送达撮合 → 超时 | 意图 `unknown`、占用 `1.00000000` 保留；`reconcile` 为 `unresolved` 且状态仍 `unknown`；再次提交 `duplicate`、订单 0 行（**不补发**） |

演示输出保留关联标识（`client_intent_id` / `request_id` / `report_id`），
**不含任何凭证、代理认证或绝对路径**。

## 验收条件逐条映射

### AC1 — 每个意图有可追溯的唯一客户端标识；标识作用域包含模式/账户，重复请求对应同一意图而非新订单

- 标识形态：`intent_<mode>_<account_id>_<ulid>`（契约 §3）。
  账户号自身含 `_` 时按**最后一个** `_` 唯一切分，不歧义。
- 作用域：标识里嵌的模式 / 账户与作用域不一致 → `trade_scope_violation`；
  同一后缀在不同模式 / 不同账户下是**不同**标识。
- 重复请求：`submit` 命中既有意图 → `outcome='duplicate'`、
  `reason_code='duplicate_intent'`、**提交端口 0 次调用**、`orders` 行数不变。
- 同一标识但计划不同：仍返回同一意图，并把冲突如实报成 `plan_conflict=true`，
  **既有意图不被覆盖、不新建订单**。
- 断言位置：`apps/desktop/test/trade-order-intent.test.mjs` 的
  「AC1 …」三条用例 + 演示场景 A。

### AC2 — 模拟提交超时、回报延迟及重复回报时，只查单/查成交并对账，不盲目重发

- `reconcile` 只读 `orders`（查单）与 `fills`（查成交），**不调用提交端口**，
  返回值里 `resubmitted` 恒为 `false`。
- 超时（回报丢失）：`unknown` → 查单查成交 → `reconciled_filled`；
  对账前后订单 / 成交 / 账本行数**完全一致**（没有二次记账）。
- 超时（请求未送达）：查单查成交都没有 → `unresolved`，意图仍 `unknown`；
  再次 `submit` 同一标识 → `duplicate`，**订单 0 行**（超时订单不补发）。
- 延迟回报：`applyReport` 推进状态；迟到旧回报 `changed=false`，状态不倒退。
- 重复回报：同一 `report_id` 第二次 → `duplicate_report`，状态不变、成交 / 账本行数不变。
- 失败注入：提交端口抛错 → 意图转 `unknown`、占用保留、不重发。
- 断言位置：「AC2 …」用例、两条全成路径的证据矩阵及演示场景 B、C、E。证据矩阵覆盖缺失、不一致、超量和一致。重复回报断言累计成交量与账本行数不变。
- `submitted` 矩阵分别注入回报状态不符、回报累计成交量不符、库内成交合计不符。三种情况均保持 `unknown`、待对账与原风险占用，原因码为 `unknown_state_reconcile_required`，且 payload 无 `submit_ack`。

### AC3 — 重启后识别已有意图及已确认结果；同一意图不重复下单/记账；状态不明时保持占用与可解释状态

- 持久化重启（关库 → 重开同一个 SQLite 文件）：
  `resume` 给出 `state='filled'` / `confirmed=true` / `order_state='filled'` /
  `recorded_quantity='3.00000000'`；重启后再提交同一标识 → `duplicate`，
  提交端口 0 次调用，订单 1 行、成交 1 行、账本 1 行（**不重复下单、不重复记账**）。
- 「AC3 重启后识别已有意图及已确认结果」还断言 `resume()` 的 `intent.submit_ack` 与提交时的三个字段相同。在重开后用同一 `report_id` 重放不同内容，整个意图行不变。测试让端口的订单标识为 `null`，落库订单标识为合成值，以验证字段来源。
- 重启后状态不明：`resume` 给出 `needs_reconcile=true` / `confirmed=false`，
  占用 `1.00000000` 保留；继续走 `reconcile`（查单查成交）而不是重发。
- 状态可解释：意图 `history` 逐步记录「哪一步、什么时间、什么原因码、什么说明」，
  例如 `unknown → unknown_state_reconcile_required → 提交超时（回报丢失）：…`。
- 占用保留：意图停在 `unknown` 时 `occupied_risk` 保持原值、
  `occupancy_retained=true`；`summarizeIntentOccupancy` 给出
  `occupied_by_unknown_risk='1.00000000'`、`unknown_intent_count=1`。
- 「AC3 …」覆盖订单已落库而回报处理被中断的关库注入，重开后待对账、零重发、订单/成交/账本各 1 行。部分成交重启后，`3.00000000` 的预留由持仓已接收的 `1.00000000` 和订单余量 `2.00000000` 组成。另一用例验证 `1 ÷ 3` 向上取整至 `0.33333334`，证据不一致时保留该值，终结对清后归零。

### AC4 — 上述场景有持久化重启和失败注入测试，输出保留关联标识但不含敏感值

- 持久化重启测试使用隔离 SQLite 文件，关闭后重新打开。
- 失败注入测试：提交端口抛错（撮合进程崩溃）、回报丢失、请求未送达、
  迟到回报、重复回报。
- 关联标识保留：`request_id='req-alpha-0001'`、`client_intent_id`、
  `report_id` 都留在意图明细与演示输出里。
- 不含敏感值：意图明细**字段白名单**断言（`applied_reports` / `client_order_id` /
  `deadline_at` / `history` / `instId` / `limit_price` / `order_type` / `quantity` /
  `reconciled_order` / `reduce_only` / `request_id` / `reserved_risk` / `side` / `source` /
  `strategy_version` / `submit_ack` / `trigger_close_at`，一个不多一个不少），
  并断言序列化文本里没有 `api_key` / `passphrase` / `secret` / `token` / `cookie`、
  没有绝对路径、没有 URL。
- 全程无交易所写请求：测试注入 spy 通道并断言调用次数为 0。
- 断言位置：「AC4 …」两条用例、重启用例的三字段白名单和原始回报合成标记断言，以及演示输出 `demo/demo-output.json`。

## 共同交付约束

| 约束 | 落实 |
| :--- | :--- |
| REQ-G-06 证据包 | 本目录：实际运行命令、迁移与配置说明、演示步骤、测试摘要、已知问题、本版不做清单、NOT VERIFIED |
| 真实自动化断言 | 本票新增 34 条，34/34 通过。全量 `npm test` 424/424 通过，0 跳过 |
| 数据库变更附 Up/Down | **本票无数据库变更**（复用 #20 的 `order_intents`，不新增列、不新增表）；既有迁移的 Up/Down 验证由 #27 票的 `trade-migration.test.mjs` 覆盖，本票未改动 |
| 端口支持环境变量 | 本模块与本票测试**不监听任何端口**；临时库路径由 `os.tmpdir()` 给出 |
| 不读 / 输出真实凭证 | 全部使用合成数据；字段白名单断言 + spy 通道 0 调用；`marker-check.mjs` 脱敏链路仍成立 |
| 共享契约 / 术语 / 架构文件 | **未改动** `docs/architecture/**`、`GLOSSARY.md`、`contracts/**`、`docs/requirements/**`、`交易策略与产品方案.md`、`AGENTS.md` |
| 本阶段全为本地模拟 | 只有 `sandbox` 模式执行；`demo` 模式只验证隔离（沙盘执行器抛 `trade_mode_not_executable`）；无实盘 / OKX 虚拟盘写请求；不依赖 K2 |
| REQ-G-04 状态按模式 / 账户隔离 | 存储与读取都绑定 `(mode, account_id)`；标识作用域含模式 / 账户；跨模式 / 跨账户读写拒绝；用例「REQ-G-04 模式隔离」断言两个作用域互不可见 |

## 门禁结果

| 门禁 | 命令 | 结果 |
| :--- | :--- | :--- |
| 全量测试 | `cd apps/desktop && npm test` | exit 0，424/424 通过，0 失败，0 跳过（`npm-test.txt`） |
| 订单意图测试 | `node --test test/trade-order-intent.test.mjs` | exit 0，34/34 通过，0 失败，0 跳过（`order-intent-test.txt`） |
| 聚焦回归 | 使用上面的 `--test-name-pattern` | 修复前 exit 1，6 通过、5 失败，原因为确认缺失或旧留痕文案（`regression-red.txt`）。修复后 exit 0，11/11 通过（`regression-green.txt`） |
| 类型检查 | `cd apps/desktop && npm run typecheck` | exit 0（`typecheck.txt`） |
| 构建 | `cd apps/desktop && npm run build` | exit 0（`build.txt`） |
| IPC 扫描 | `npm run scan:ipc` | exit 0，0 违规（`scan-ipc.txt`） |
| 存储边界 | `npm run scan:storage` | exit 0，0 违规（`scan-storage.txt`） |
| 交易边界 | `npm run scan:trade` | exit 0，0 违规（`scan-trade.txt`） |
| 脱敏链路 | `npm run evidence:marker` | exit 0，合成标记未出现在快照 / IPC 错误 / 主进程日志 / 渲染进程 DOM（`marker-check.txt`） |
| 空白检查 | `git diff --check origin/main...HEAD` | exit 0，无输出（`git-diff-check.txt`） |
| 文件清单 | `git diff --name-only origin/main...HEAD` | exit 0，18 个文件（`git-diff-check.txt`） |

原始日志：`npm-test.txt`、`typecheck.txt`、`build.txt`、`scan-ipc.txt`、
`scan-storage.txt`、`scan-trade.txt`、`git-diff-check.txt`；
演示摘要：`demo/demo-output.json`。

## 已知问题

1. **`unknown` 不允许 `expired`**：这是刻意收窄（§6 给 `unknown` 的后继只有
   `reconciled_*`，且状态不明时占用不能被无声释放）。若后续 ArchBot 认为
   `unknown` 也需要一条到期出口，需要先改契约 §6 的迁移图。
2. **占用口径落在意图行**：`risk_state.day_reserved` /
   `swing_reserved` 的预算口径归 `sizing.ts` / `recovery.ts`（#37 / #40），
   本票不重复计算，避免与 #40 的恢复预算报告重复计入。
   意图层面的占用通过 `intentOccupancy` / `summarizeIntentOccupancy` 读出。

## 本版不做清单

- **交易所接入**：不实现任何 OKX 适配器，不发实盘 / 虚拟盘写请求
  （`transport.ts` 仍只有禁用的通道）。
- **超时补发**：不提供「重发超时订单」的任何入口；不把重试当掩盖未知状态的手段。
- **保护单**：不实现保护单的建 / 改 / 收紧（归 #40 / #46）。
- **策略**：不实现策略 A / B 的下单编排，不改 `strategy-a-v01.ts` / `strategy-a-v02.ts`。
- **风险额度计算**：不算 `R_trade`、不做 `+nR` / 扣费保本价判定
  （契约 §7.3 原语保持单一事实源）。
- **预算与风控闸门**：不写 `risk_state`，不实现 arm / disarm 闸门（归 #40）。
- **审计事件写入**：不写 `audit_events` 表（REQ-T2-14 归后续票）；
  本票只在意图明细里保留 `request_id` 作为关联标识。
- **UI / IPC**：不新增 IPC 通道、不改渲染进程（ADR-0009 的通道扩展归 #30）。
- **数据库迁移**：不新增表、不新增列、不改 `schema_migrations`。

## NOT VERIFIED

见 `NOT-VERIFIED.md`。
