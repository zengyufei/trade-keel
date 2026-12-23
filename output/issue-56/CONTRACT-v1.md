# trade-keel #56 实现契约 v1（策略 B 无未来函数与信号时间验证，REQ-T4-02）

- 状态：生效，供 BackendBot 实现、ReviewBot 独立复核。
- 基线：`origin/main = 21162e90ee97e3bcf7247b1b4e33718faf579ad8`（#55 合并后，PR #203 merge commit）。
- 依据：issue #56 正文与准入评论 `issuecomment-7978631345`；`交易策略与产品方案.md` §3.2（原文为准）；`docs/requirements/01-requirements-by-sequence.md` REQ-T4-02、§7.3、Q3；`docs/architecture/t2-execution-contract.md` §2、§5、§6、§7、§9.2、§9.3、§10.1、§11、§12、§13；#55 契约 v1（`output/issue-55/CONTRACT-v1.md`）及其产出 `strategy-b-v01.ts` 的确定回放。
- 范围：在 #55 策略 B v0.1 确定性回放之上，独立验证摆动点确认时序、信号时间后移、前缀不变性、成交模拟时序；仅使用既有回放原语与受控合成样本，**不另建第二套引擎**。
- 明确不做：不新增交易引擎或第二套回放；不修改 `strategy-b-v01.ts` 等产品逻辑（只读复用）；不新增 §9.2 领域码；不接真实账户/交易所写接口；不部署、不发布；不做信号解释 UI（#57/REQ-T4-03）；不做 A/B 共用预算账本与唯一开仓所有者（#58/REQ-T4-04）；不做 AI/T8。

## 1. 参数与 Q3：沿用 #55（不自行冻结或改参数）

- 策略 B 固定参数快照沿用 #55：`rule_version='B-v0.1'`，`semantics_version='B-v0.1-contract-v1'`，`snapshot_id='B-v0.1-research-2040ff951dbca4d8'`（由 `canonicalJson({semantics, params})` sha256 前 16 位复算，见 `strategy-b-params.ts`）。
- 参数状态沿用 #55 `OWNER-DECISION.json` 已确认记录（`status='owner_confirmed'`，`decision_owner='曾玉飞'`，`decided_at='2026-12-22'`，`approval_of_values=true`，`binding_samples` 指向 #55 评论 `7930101120`，`decision_ref` 指向 #55 owner 评论 `7976687311`）。#56 证据包中的 `OWNER-DECISION.json` 若存在，与 #55 记录一致，不得由研发或测试代填新快照或新冻结时间。
- 任何参数或机制变化：停止当前验收，由 ArchBot 出新版本契约/快照并重新走 Q3 决策门，不得原地改常量或绕过快照 id。#56 本身不修改任何参数值。
- 产品回放默认 `parameter_status` 仍按 `STRATEGY_B_PARAMETER_STATUS`（#55 代码定义），测试通过不替代收益或验收结论。

## 2. 口径定死（八项）

| # | 口径 | 定死要求 |
|---|------|----------|
| 1 | 与 #55 回放衔接 | 复用 `strategy-b-v01.ts` 的确定回放、摆动/关键区/背离/Fib/退出原语与样本（如 `sample-S41-no-future-prefix`、`sample-S42-determinism-new-db`）；本票只做独立前缀性质/时序验证，不另建第二套引擎；不修改 `strategy-b-v01.ts` 产品逻辑。 |
| 2 | 摆动点确认口径 | 摆动点（1h/1d/5m）中心 K 线高/低严格大于/小于左右各 3 根已收盘 K 线；平高/平低不算。右侧第 3 根已收盘 K 线 `close_time` 为确认时刻，**确认前不得产生依赖该摆动点的信号、不得回填到中心时刻**。逐根回放在 `setup_confirm_time` 前必须输出 `waiting_trigger` 或无 setup，且断言以 `center_index+3` 根收盘为准。 |
| 3 | 时间线口径 | 逐条记录并可核对：极值发生时点 `extreme_time`、摆动确认时点 `setup_confirm_time`（右侧第 3 根收盘）、信号触发时点 `trigger_close_time`、模拟提交 `submit_time = trigger_close_time + submit_offset_seconds`、成交时点 `fill_time`。信号时间后移到真实可知时点，不回填中心 K 线。`submit_time − trigger_close_time >= 30s` → `intent_expired`；命中 `blocks` → `time_window_blocked`（沿用既有语义，不新增时间规则）。 |
| 4 | 前缀追加不变性 | 同一历史前缀截断运行 vs 追加未来 K 线后运行：在截断时点前已产生的 setup/触发/失效/入场/退出决定逐项一致。数据不足（未达右侧 3 根或未收盘）只等待，不读取后续值，不提前决定。 |
| 5 | 成交模拟时序 | 回放成交不直接取信号 K 线收盘价；入场须由提交时点报价（`event_time <= submit_time`，年龄 0..2s，过期/缺失按既有 `stale_market_data`/NOT RUN）经 `SandboxExecutor` 按 `reference_price/fill_plan/slippage_rate` 撮合；确认延迟、费用、滑点按既有模型计入；固定样本多次回放输出 JSON 深相等；可成交方向缺失不猜价，价格超限价按 `exchange_rejected`。 |
| 6 | 参数与 Q3 | 测试使用明确标注的 #55 研究或 owner 已批准快照 `B-v0.1-research-2040ff951dbca4d8`；任何参数变化重新记录版本并重新走 Q3 决策门，不由研发或测试代填。 |
| 7 | 证据与边界 | REQ-G-06 证据落 `output/issue-56/`（README/CONTRACT-v1/PARAMETERS/OWNER-DECISION/SAMPLES/TEST-RESULTS/samples），可复现；不新增领域码（决策/过程原因用 `StrategyBDecisionReason`/`rule_trace`，不写 `reason_code`）；不接真实账户/交易所；不部署不发布；与 #57（信号解释 UI）、#58（A/B 账本）边界明确，不新增 IPC/schema/迁移/共享账本。 |
| 8 | 验收、下一责任人与分流 | 自动化测试真实可执行断言 + 离线验证（typecheck/build/`npm test`/边界扫描/断网探测）；ReviewBot 冻结后只读独立复核，给出 `AUDIT_VALID`/`AUDIT_BLOCKED`；PMBot 在复核通过且取得 owner 明确合并授权后按合并提交口径合并（保留历史、不 squash/rebase、合并后清理远端分支、关闭原票）；下一责任人：BackendBot（实现与证据）→ ArchBot（冻结/复核分派）→ ReviewBot（独立复核）→ PMBot（合并与关闭）。 |

## 3. 规则链与代码归属

新增/只读文件（均不得 import Electron/Node API、不得读环境变量/时钟/网络）：

1. **只读复用（不修改）**：`apps/desktop/src/trade/strategy-b-params.ts`、`strategy-b-indicators.ts`、`strategy-b-v01.ts`、`strategy-b-fixtures.mjs`（作为受控夹具输入，只读），既有 `indicators/ema.ts`、`atr.ts`、`rounding.ts`、`sizing.ts`、`protection.ts`、`exit-plan.ts`、`r-trade.ts`、`sandbox-*`、`same-coin-priority.ts`、`time-gate.ts`。
2. **新增验证测试**：`apps/desktop/test/trade-strategy-b-prefix.test.mjs`（前缀不变性、摆动确认、时间线、成交时序、确定性）；可在 `strategy-b-fixtures.mjs` 内仅追加 #56 专用合成夹具，不改既有夹具语义。
3. **证据包**：`output/issue-56/{README.md,CONTRACT-v1.md,PARAMETERS.md,OWNER-DECISION.json,SAMPLES.md,TEST-RESULTS.md,samples/}`（含 `sample-*.json` 与 `params-and-owner-gate.json` 若适用）。
4. 不新增 `apps/desktop/src/trade/` 产品源码文件；`apps/desktop/src/trade/index.ts` 不改（#56 无新对外导出，或仅复用已导出）。

### 3.1 前缀验证测试必须覆盖

- 摆动点右侧 3 根已收盘确认前，逐根回放不得出现依赖该摆动点的 `setup`/`signal`；确认后才可用，并以 `setup_confirm_time` 输出。
- 时间线：`extreme_time`、`setup_confirm_time`、`trigger_close_time`、`submit_time`、`fill_time` 分开输出，信号不回填中心 K 线；`submit_time − trigger_close_time < 30s` 不导致 `intent_expired`（阈值边界）；成交均价来自提交时点报价/滑点模型，与信号 close 明显不同。
- 前缀不变性：同一前缀截断运行与追加 30 根未来 5m K 线后运行，截断时点前所有 setup/触发/失效/入场/退出决定 JSON 深相等；追加未来 K 线不改变历史值。
- 不足确认数据：未收盘/缺根/窗口不足返回 `observable_only` 或保持 `waiting_trigger`，不读取后续值，不提前触发。
- 成交时序：固定样本多次回放输出 JSON 深相等；每次使用全新临时 SQLite 库；不以信号收盘价假设成交。
- 参数门：输出携带 `rule_version='B-v0.1'`、`snapshot_id='B-v0.1-research-2040ff951dbca4d8'`、`parameter_status`；`evaluateOwnerDecision(#55 OWNER-DECISION记录, snapshot_id)` 返回 `owner_confirmed/frozen=true`；错快照/缺字段/自填 `frozen` 均 fail closed。

## 4. 接口、输出与原因层次

- 输入：复用 #55 `StrategyBReplayFixture`（`sample_id`、`scope`、`instrument`、`candles`、`quotes`、`blocks`、`submit_offset_seconds`、`direction`、`sizing`、`database`），夹具使用独立新 SQLite 库与独立 `sample_id`，不得复用生产库或读真实凭证。
- 输出 `StrategyBPrefixVerifyOutput`（不可变、可 JSON 序列化、确定性）：`sample_id`、`rule_version`、`semantics_version`、`snapshot_id`、`parameter_status`、`params`、`conclusion`（`PASS`/`NOT RUN`）、`state`、`prefix_decisions`（截断时点前已产生的 setup/触发/失效/入场/退出快照，用于前缀不变性对比）、`timeline`（`extreme_time`/`setup_confirm_time`/`trigger_close_time`/`submit_time`/`fill_time`，信号不回填中心）、`signal`、`invalidation`、`decision_reasons`、`rejection_reason`（§9.2码|null）、`entry`、`exits`、`same_bar_stop_first`、`rule_trace`、`database_dump`。
- `decision_reasons` 覆盖 `observable_only`、`no_key_zone_touch`、`no_confirmed_extreme_in_key_zone`、`no_macd_divergence`、`rsi_divergence_absent`、`volume_weakening_absent`、`waiting_trigger`、`triggered`、`invalidated_new_extreme`、`invalidated_left_key_zone`、`invalidated_wait_timeout`、`superseded_by_newer_setup`、`prefix_stable`、`prefix_diverges` 等；显式标注**非领域码**。输出必须逐项说明无信号/触发/失效/拒单原因，不得输出胜率或无据收益结论。
- `rule_trace` 继续 `<动词>:<参数>` 流水，不是领域码、不写 `reason_code`。

## 5. 与既有策略 A / 账户基线衔接

- 只读复用 `Decimal`、`indicators/ema.ts`/`atr.ts`、`rounding.ts`、`planEntry`、`SandboxExecutor`、`SandboxMatch`、`ProtectionManager`、`Recovery`/`TradeSession`、`planFirstTargetQuantity`/`planFullExitQuantity`/`trimFillPlanToQuantity`/`reconcileFills`、`computeRTrade`/`feeBreakevenPrice`、`readSameCoinOccupancy`、`ReplayQuote` 报价新鲜度/限价/撮合与证据导出。
- 不修改策略 A 回放行为，不改 `same-coin-priority.ts` 的 A 归属/优先级，不改 `sizing.ts`/`time-gate.ts`/`indicators/*` 既有输出；不把 B 接入主进程、IPC、共享账户账本、A/B 唯一开仓所有者或产品授权接线（#58）；不新增跨策略优先级规则。B 在独立夹具作用域内只按既有同币占用键阻止叠仓，与 REQ-T2-13 不冲突。
- 数据迁移：无新增表/列/配置/迁移脚本；“配置迁移”写明不适用及理由。若发现必须改 schema/IPC/共享文件或需要新增领域码，停止并回报 ArchBot，不得自行扩展。

## 6. 无未来函数与信号时序（接口与必测断言）

- 可选 K 线只取 `state='closed'`；所有决定只依赖 `close_time <= 决策时点` 的数据，未来 K 线不得影响任何前缀决定。摆动点确认时间固定中心右侧第 3 根收盘；`setup_confirm_time`、`trigger_close_time`、`submit_time`、`fill_time` 分开输出并可核对，信号不得回填到极值中心。
- 前缀性质：同一历史前缀截断运行与追加未来 K 线后运行，在截断时点前已产生的决定逐项一致；不足右侧 3 根或未收盘只等待/不读取后续。
- 回放成交不直接取信号收盘价：入场由提交时点报价经 `SandboxExecutor` 撮合，测试样本让报价与信号 close 明显不同并断言成交均价来自报价/滑点模型；确认延迟、费用、滑点计入；固定样本多次回放一致。

## 7. 必测断言与 REQ-G-06 证据包

### 7.1 自动化测试（`apps/desktop/test/`，真实可执行断言）

必含：`trade-strategy-b-prefix.test.mjs`（可复用 `strategy-b-fixtures.mjs` 的受控合成数据，无真实行情直连/凭证）。

至少断言：
1. 摆动点确认：严格 3+3，平高/平低不确认；右侧第 3 根收盘前无依赖该摆动点的信号；确认时刻 = `center_index+3` 根 `close_time`，此前 `waiting_trigger` 或无 setup。
2. 时间线：`extreme_time`、`setup_confirm_time`、`trigger_close_time`、`submit_time`、`fill_time` 分开且可核对；信号不回填中心 K 线；`submit_time − trigger_close_time >= 30s` → `intent_expired`；命中 `blocks` → `time_window_blocked`。
3. 前缀不变性：同一前缀截断 vs 追加未来 K 线，截断时点前全部决定 JSON 深相等；追加未来 K 线不改历史值。
4. 数据不足：未收盘/缺根/窗口不足只等待/返回 `observable_only`，不读后续值、不提前触发。
5. 成交时序：不以信号 K 线收盘价假设成交；计入确认延迟与费用/滑点；固定样本多次回放 JSON 深相等；每次全新临时 SQLite 库；可成交方向缺失不猜价。
6. 参数门：输出 `rule_version/snapshot_id/parameter_status` 沿用 #55；`evaluateOwnerDecision(#55 OWNER-DECISION记录, B-v0.1-research-2040ff951dbca4d8)` 为 `owner_confirmed/frozen=true`；错快照/缺字段/自填 `frozen` fail closed。
7. 既有回归：`npm test` 全套通过；#55 既有策略 B 测试（27/27）及 A/sizing/exit 等无改动通过；证明未新增 IPC/schema/迁移（文件清单检查）。

### 7.2 验收包 `output/issue-56/`（REQ-G-06）

必须包含并可复现：
- `README.md`：实际运行/验证命令与结果；配置迁移“不适用+理由”；演示步骤；测试摘要；已知问题；本版不做清单（链接 #57/#58 与本票明确不做）；脱敏声明。
- `CONTRACT-v1.md`：本契约副本（与本文逐字一致）。
- `PARAMETERS.md`：沿用 #55 快照 `B-v0.1-research-2040ff951dbca4d8` / rule `B-v0.1`，标注“沿用 #55 owner 已批准，不自行冻结或改参数”。
- `OWNER-DECISION.json`：与 #55 记录一致（`owner_confirmed`，六项字段齐全，无 `frozen` 字段，`decision_ref` 指向 #56 准入评论 `issuecomment-7978631345` 与 #55 owner 评论 `issuecomment-7976687311`）；不由研发代填。
- `SAMPLES.md` + 可复算样本（JSON/脚本）：每条 #56 验收条件映射到样本 id、输入 K 线/报价摘要、断言与输出；尤其覆盖摆动确认前无信号、时间线后移、前缀不变性、成交不取信号 close、多次回放一致。
- `TEST-RESULTS.md`（脱敏输出）与 `OWNER-DECISION` 校验结果：任何“已冻结/验收通过”声明若缺少匹配 owner 记录必须由校验失败并保留 pending；#56 沿用 #55 owner_confirmed 快照，声明时应出示该引用。
- 脱敏：仅合成样本，不读取/输出/提交/打包真实凭证，不写绝对路径、密钥、账户隐私；日志/错误栈脱敏。

## 8. 冻结、复核与合并流程

1. BackendBot 在基线 `21162e90` 上以唯一分支实现并提交 PR；自测（既有 offline deps + sandbox-exec 禁网验证）、typecheck/build/`npm test` 与证据包完成后，向 ArchBot 报告：分支 head/tree SHA、基线 SHA、改动文件清单、测试结果、证据包验证代码 SHA、参数快照 id、所有限制/未决项。
2. ArchBot 核对后发冻结通知（head/tree/base/文件白名单/证据 SHA/参数快照 id/owner 状态）并派 ReviewBot 只读复核；冻结后任何代码改动需重新冻结。
3. ReviewBot 给出 `AUDIT_VALID` / `AUDIT_BLOCKED`；阻断由 BackendBot 返工后重新冻结复核。
4. PMBot 在复核通过且取得 owner 明确合并授权后按合并提交口径合并（保留历史、不 squash/rebase、合并后清理远端分支、关闭原票）；Q3 owner 决定记录已绑定 #55 快照与样例，否则不得宣称参数已冻结或本票验收通过。
5. 下一责任人：BackendBot（实现与证据）→ ArchBot（冻结/复核分派）→ ReviewBot（独立复核）→ PMBot（合并与关闭）。
