# Issue #197 demo-sync 接线（R1 / R2 / R3 + 契约 v1.2 两条强制输入）— 验证记录

## 1. 基线与本次交付 SHA

- 授权基线 / PR base：`main` = `654c3f9386e9a94745b8462cea118a3b48f817fe`（#196 / #61 合并提交）。开工与交付时 `git ls-remote origin refs/heads/main` 均为该值，**main 未前进**，无需处置。
- 实现工作区：`/Users/Zhuanz1/orca/workspaces/trade-keel/paddlefish`（**不是** `/Users/Zhuanz1/orca/trade-keel`）。
- 分支：`feat/issue-61-wiring`（从 `654c3f93` 新建，工作区干净）。
- **冻结实现 SHA（仅代码 + 测试 + 契约文档）**：`6a4d64614bcc6ce1542d7d72b4896c8469be2c51`（`fix(trade): align rule-2 evidence source and sync T2 rule 2 wording (#197)`，父提交 `007b2864`）。
- **冻结 head SHA**：本文档所在证据提交（在 `6a4d646` 之上仅修改 `output/issue-197/README.md`）。`git diff --stat 6a4d646..<head>` 只显示 `output/issue-197/README.md`，无任何代码 / 测试 / 文档改动。
- 上一轮冻结（实现 `0a254dc` / head `007b2864`）已被本次取代：其结论仅对旧 SHA 有效；本次补做了任务 A（§7.2 措辞同步）与任务 B（已确认成交证据来源修正，见 §4），复核方须以新 SHA 为准。
- PR：https://github.com/zengyufei/trade-keel/pull/198 （base `main` @ `654c3f93`；同一事项，无无关 PR）。
- 分支 head URL：https://github.com/zengyufei/trade-keel/tree/feat/issue-61-wiring
- 合并由 PMBot 决定；本轮不自批、不合并、不部署、不发布。

## 2. 实现范围与边界

改动面（`git diff --stat 654c3f93..6a4d646`，11 文件 +827 / −25）：

| 文件 | 类型 | 内容 |
|---|---|---|
| `apps/desktop/src/trade/order-state-facts.ts` | 新增 | R1 订单状态事实来源读取路径 |
| `apps/desktop/src/trade/recovery.ts` | 修改 | R2 / 契约 v1.2 ①：规则 2 判据统一为「快照已确认成交」 |
| `apps/desktop/src/trade/demo-sync.ts` | 修改 | 意图关联行标记 `role: 'link_only'`；**任务 B**：`DemoSyncResult` 新增只读字段 `confirmed_fills`（闸门 3 已校验通过的成交）与 `rule_checks_evaluated`；未改任何判据 |
| `apps/desktop/src/main/demo-sync-service.ts` | 新增 | R3 主进程 trade 服务层同步编排（唯一调用方 / 端口注入方）；**任务 B**：喂给 #40 的证据改为 `sync.confirmed_fills` |
| `apps/desktop/src/main/demo-sync-fixture.ts` | 新增 | R3 本地合成 fake 快照（自洽数值） |
| `apps/desktop/src/main/trade-session.ts` | 修改 | `TradeSession.syncDemoSnapshot()`（仅 demo 模式） |
| `apps/desktop/src/main/index.ts` | 修改 | 启动时调用一次 `syncDemoSnapshot()`（日志脱敏；失败不拖垮启动） |
| `apps/desktop/test/trade-demo-sync-wiring.test.mjs` | 新增 | 7 个接线 / R1 / R2 / v1.2 验收用例（含任务 B 的「同一证据来源」用例） |
| `apps/desktop/test/trade-recovery.test.mjs` | 修改 | 规则 2 断言改为契约 v1.2 ① 口径（无证据 → pending；有证据 → 规则 2） |
| `docs/architecture/t2-execution-contract.md` | 修改 | **任务 A**：§7.2 规则 2 判定依据措辞同步为「快照已确认成交」，并补规则 2/3 与规则 6 的适用范围说明 |

边界核对：

- **未新增渲染侧 IPC 通道**：`apps/desktop/src/main/ipc-manifest.ts` 未改动；测试断言 `Object.values(IPC_CHANNELS)` 无匹配 `/sync|demo/i` 的通道。调用方在主进程 trade 服务层（`TradeSession` → `DemoSyncService`），不存在 renderer→main 的同步触发通道，也不需要 ADR-0009 三件套。
- **端口只注入 fake**：唯一注入点是 `DemoSyncService.syncOnce()`（`demo-sync-service.ts:90`），注入 `FakeDemoReadOnlyQueryPort(this.dataset)`；数据全部由 `demo-sync-fixture.ts` 本地合成。无真实虚拟盘适配器、无 API / 外网、无 `process.env` 或真实凭证读取（`scan:trade` / `scan:storage` 0 违规覆盖 `src/trade` 与 `src/main`）。
- **单写路径所有者**：demo-sync 只经既有仓储的 append-only / 幂等路径写 `orders` / `fills` / `positions` / `ledger_entries`；`order_intents` 只经既有 `ensureOrderIntent` 写最小关联行。下单 / 撤单仍只属 `trade:intent-submit` / `trade:intent-cancel`；`DemoReadOnlyQueryPort` 类型上没有 `submitOrder` / `cancelOrder`（测试断言 `port.submitOrder === undefined`、`port.cancelOrder === undefined`、`port.writable === false`）。未改写 #59 `FakeDemoTransport`。
- **未改 #60 意图状态机与 `admitIntent` 语义**：意图行状态仍由仓储写为 `awaiting_submit`；未加 `awaiting_submit→filled` 迁移。
- **未改 T2 六条不变量 / §9.2 码**：规则 2 的未知仍用 `unknown_state_reconcile_required`；`rule_2_requires_confirmed_fills` 是 `RecoveryPendingNote`（边界提示，不是 unknown，不是 reason_code）。
- **未改 `order_fee_mismatch` 判据**：`demo-sync.ts:1005-1016` 与 #61 合并态完全一致（严格等式，无容差、无例外分支）。见 §5。
- **规则适用对象未变**：规则 2 / 3 仍只对 `ownership='strategy'` 持仓（`demo-sync.ts:1133`、`recovery.ts:408`）；规则 6 适用于全部成交（`demo-sync.ts:1150` 起）——测试 `契约 v1.2 ①：规则 2 / 3 只对 strategy 持仓判定` 覆盖外部持仓不判。
- 未接真实 API / 外网 / 真实凭证；未下单 / 撤单；未做实盘 / 资金 / 提币划转；未做 T7 / T8 / AI；未部署发布。
- **契约文档改动仅限 ArchBot 指定的两处**（§7.2 表格第 2 行判定依据 + 表下一行适用范围说明），依据：契约补充说明 v1.1（ownership 口径）与 v1.2 ①（规则 2 判据）；未改 §7.2 其他行、§9.2 码与 §7 其余小节。

## 3. R1 / R2 / R3 实现与理由

### R1 订单状态事实来源（落地与读取路径）

架构决定的路线：「同步路径以独立事实来源承载该状态」，**不给 #60 意图状态机添加 `awaiting_submit→filled` 迁移**；订单成交事实唯一来源是「已确认快照」；意图行只是最小关联行，不是订单状态来源。

- **落点**：demo-sync 写入阶段（`demo-sync.ts:1232-1241`）在写订单行前调用既有 `ensureOrderIntent`，payload 为 `{ source: 'demo_sync', role: 'link_only', entity }`（常量 `DEMO_SYNC_INTENT_ROLE = 'link_only'`，`demo-sync.ts:66`；payload 在 `demo-sync.ts:1235-1239`）。订单行由 `insertOrder` 写入，`exchange_order_id` 填快照实体号，状态为快照确认态。
- **读取路径**：`order-state-facts.ts:44-56` `readOrderStateFacts(repository, scope)` 只读 `listAllOrders` + `listAllFills`，**代码中不存在 `order_intents` 的任何引用**；`source` 由 `exchange_order_id !== null` 判定为 `'exchange_confirmed_snapshot'`，否则 `'local_execution'`（`order-state-facts.ts:58-68`）。
- **#40 恢复对账不读意图行**：`recoverAfterRestart` 本来就只读 orders / fills / positions / protections / ledger_entries / sizing_plans，不含 `order_intents`；接入 `confirmed_fills` 后仍不读。
- **测试证据**（`trade-demo-sync-wiring.test.mjs:164-196`）：同步后意图行 `state='awaiting_submit'`、payload `role='link_only'`；`order_facts[0].source='exchange_confirmed_snapshot'`、`state='filled'`；随后直接把意图行 `UPDATE order_intents SET state='unknown'` 再同步，`recovery.unknown_state` 仍为 false、`recovery.orders[0].state='filled'`、`order_facts[0].state='filled'`、`sync.status='consistent'` —— 意图行状态不影响订单状态与恢复结论。
- **与 #60 的冲突核对**：未改 `order-intent.ts`、`repository.ts` 的 `ensureOrderIntent` 状态机与 `admitIntent`；不冲突，未触发停工条件。

### R2 规则 2 一致性（#40 恢复对账 ↔ #61 重连对账）

- **#61 口径**（未改）：`demo-sync.ts:1132-1148` 4.5b，仅 `ownership==='strategy'` 持仓；有覆盖态保护（`PROTECTION_COVERING_STATES`）且该品种已确认成交为空 → `protection_without_fills`（`demo-sync.ts:1140-1142`）；保护数量 > 持仓 → `protection_exceeds_position`。
- **#40 口径**（本轮统一，契约 v1.2 ①）：`recovery.ts:194-206` 新增 `RecoveryOptions.confirmed_fills`（已确认成交证据，可选）；`recovery.ts:375-381` 建索引；`recovery.ts:408-425` 规则 2 判定：
  - `confirmed_fills !== undefined`（有已确认快照证据）：`hasActiveProtection && 该品种已确认成交为空` → 规则 2 unknown（`reason_code: 'unknown_state_reconcile_required'`，detail「存在已生效保护但该持仓没有任何已确认成交记录」），与 #61 同一判据、同一结论；
  - `confirmed_fills === undefined`（拿不到已确认快照证据）：**不判缺成交**，不产出规则 2 unknown，只在 `pending` 里报 `rule_2_requires_confirmed_fills`（`recovery.ts:75`、`recovery.ts:423-424`），也不得出相反结论（不声称有成交）。
- **接线把它接成同一份证据（任务 B 后）**：`DemoSyncService.syncOnce()`（`demo-sync-service.ts:95-131`）把 **#61 已校验通过的那一份**已确认成交（`sync.confirmed_fills`，闸门 3 产物）转成 `FillEvidence[]`（`demo-sync-service.ts:133-146`）喂给 `recoverAfterRestart`（`demo-sync-service.ts:109-111`）；并计算 `rule_2_agrees = rule_2_sync_unknown === rule_2_recovery_unknown`（`demo-sync-service.ts:116-127`），主进程启动日志记录该值（`index.ts:394-401`）。
- **两侧结论的比较口径**：#61 完成规则检查 → 取其 `protection_without_fills` 诊断；#61 在闸门 1~3 早退（证据不完整）→ 规则 2 **没有**结论，只能记未知侧，不得据此断言「规则 2 成立」（`demo-sync-service.ts:116-118`；`DemoSyncResult.rule_checks_evaluated` 见 `demo-sync.ts:262`）。
- **场景与实测**（`trade-demo-sync-wiring.test.mjs:198-238`）：
  - 场景 A：生效保护 + 快照已确认成交（本地持仓已同步）→ `sync.status='consistent'`，无 `protection_without_fills`，规则 2 unknown 0 条，`rule_2_agrees=true`；
  - 场景 B：生效保护 + 该品种（ETH-USDT）快照无成交 → `sync.status='unknown'`，诊断含 `protection_without_fills`，`recovery` 规则 2 unknown 1 条，`rule_2_agrees=true`。
- **基线测试更新**：`trade-recovery.test.mjs:286-306` 用例 3（六条不变量逐条标 unknown）规则 2 断言改为：无 `confirmed_fills` → 规则 2 unknown 0 条且 `pending` 含 `rule_2_requires_confirmed_fills`；传 `confirmed_fills: []` → 规则 2 被标记（entity `position:pos-orphan`）。
- 复核确认：两者都不因意图行状态把已对账一致的场景翻成 unknown（R1 测试中把意图行改成 `unknown` 后 `recovery.unknown_state=false`、`sync.status='consistent'`）。

### R3 调用方契约

1. **端口注入方**：唯一 = 主进程 trade 服务层 `DemoSyncService`（`demo-sync-service.ts:63-115`），注入 `new FakeDemoReadOnlyQueryPort(this.dataset)`（`:90`）。`FakeDemoReadOnlyQueryPort` 为 #61 既有形状（query-only，`writable:false`，无下单 / 撤单方法）。`dataset` 由 `buildLocalDemoDataset(scope, observedAt)`（`demo-sync-fixture.ts:26`）本地合成：BTC-USDT 1 笔已成交订单（0.4 @ 99.5，`fee_total=0.01990000`）、1 笔成交、1 个策略多仓（0.4）、账户 `fee_total=0.01990000`，数值自洽使同步走一致路径。
2. **单写路径所有者**：demo-sync 经既有仓储幂等 / append-only 路径写 `orders` / `fills` / `positions` / `ledger_entries`；下单 / 撤单唯一所有者仍是 `trade:intent-submit` / `trade:intent-cancel`；本票未新增任何 IPC 通道、未新增写入口、未改写 `FakeDemoTransport`。
3. **写入与顺序 / 幂等**：沿用 #61 —— 先最小意图关联行（`ensureOrderIntent`，`demo-sync.ts:1232-1241`），再订单行（`insertOrder` / 内容一致跳过 / 可变进度更新）；成交按 `fill_id` 幂等（`demo-sync.ts:1299` `localFillById.has` 跳过并计 `skipped_duplicates`，否则 `appendFill`）；手续费账本按既有 `<fill_id>-fee` 键（`getLedgerEntry` 存在性检查 / `appendLedgerEntry`，缺失即补）。测试 `R3 接线`（`trade-demo-sync-wiring.test.mjs:128-162`）实测：首次 `applied.orders=1, fills=1, positions=1, ledger_entries=1`；重复调用 `applied` 全 0、`skipped_duplicates=3`，各表仍为 1 行。
4. **启动挂载**：`TradeSession.syncDemoSnapshot()`（`trade-session.ts:221-233`）仅 `mode==='demo'` 执行；`index.ts:390-407` 在交易会话就绪后调用一次，结果只记脱敏日志（`{mode, status, unknown_count, rule_2_agrees}`），异常记 `redact(describeError(error))` 且不影响启动。

## 4. 契约 v1.2 ① 强制输入：规则 2 判据统一与「不反向误报」实测

复核方式：`RecoveryOptions.confirmed_fills` 可缺省（向后兼容既有调用方）；缺省时规则 2 只报边界、不判未知；接线路径始终喂入同一份已确认成交证据，因此与 #61 同结论。

「快照确认成交、本地无成交」不反向误报场景（`trade-demo-sync-wiring.test.mjs:240-265`）：

| 步骤 | 断言 | 实测结果 |
|---|---|---|
| 本地先写持仓 `pos_demo_local_0001` + 生效保护，`listAllFills` = 0 行 | 构造前提 | 0 行 |
| `recoverAfterRestart(driver, SCOPE)`（无已确认快照证据） | 规则 2 unknown = 0；该持仓 `pending` 含 `rule_2_requires_confirmed_fills` | 通过（不判缺成交，也不声称有成交） |
| `DemoSyncService.syncOnce()`（快照已确认 BTC 成交 0.4） | `sync.status='consistent'`，无 `protection_without_fills`，`recovery` 规则 2 unknown = 0，`rule_2_agrees=true` | 通过 |

运行命令与退出码：`node --test test/trade-demo-sync-wiring.test.mjs`（禁网 profile）→ 退出码 **0**，6 tests / 6 pass / 0 fail，其中该用例 `✔ 契约 v1.2 ①：本地无成交但快照已确认成交时，不得判缺成交（不反向误报）`。

基线用例对照：`node --test test/trade-recovery.test.mjs` → 退出码 **0**，10 / 10 pass，用例 3 验证无证据只报边界、有 `confirmed_fills: []` 时规则 2 仍触发。

## 4bis. 任务 A / 任务 B（owner 裁定前按 ArchBot 要求补做，均与 `order_fee_mismatch` 无关）

### 任务 A：T2 契约文档 §7.2 规则 2 措辞同步

- 改动位置：`docs/architecture/t2-execution-contract.md:165`（§7.2 表格第 2 行「判定依据」）、`docs/architecture/t2-execution-contract.md:171`（表下新增「适用范围」一行）。
- 表格第 2 行新措辞：「逐持仓检查：`state='active'` 的保护存在，而该持仓 `instId` 的**快照已确认成交**为空（证据源为已确认成交集合；无已确认证据时只报告边界 pending `rule_2_requires_confirmed_fills`，不判缺成交、不产出 unknown）」。
- 新增适用范围行：「规则 2、规则 3 只对 `ownership='strategy'` 的持仓判定（外部仓位的数量不来自本机成交）；规则 6（账本与成交费用对不上）适用于全部成交，不按 ownership 区分。（依据：契约补充说明 v1.1（ownership 口径）与 v1.2 ①（规则 2 判据））」。
- 依据：契约补充说明 v1.1（ownership 口径）与 v1.2 ①（规则 2 判据）；改动仅限这两处文字与依据标注。

### 任务 B：喂给 #40 的已确认成交证据来源修正

- 缺口：接线原先把**未校验**的 `dataset.fills` 直接当作 #40 的已确认成交证据。若某条成交未通过 #61 的字段 / 确认状态校验，#61 判 unknown 且不写入，而 #40 仍会把它当成已确认证据 → 两侧可能得出相反结论，破坏契约 v1.2 ① 的「同一结论」前提。
- 修正位置：
  - `demo-sync.ts:255`：`DemoSyncResult` 新增只读字段 `confirmed_fills`（**已通过字段 / 确认状态校验的成交集合**，闸门 3 产物）；`demo-sync.ts:262` 新增 `rule_checks_evaluated`（是否已走到 4.x 并完成规则 2 / 3 判定）。
  - `demo-sync.ts:832-833`：`unknownResult` 透传两个字段；闸门 1 / 2 早退 → `([], false)`（`demo-sync.ts:886`、`:912`）；闸门 3 早退 → `(fills, false)`（`demo-sync.ts:958`）；4.x 之后的未知 → `(fills, true)`（`demo-sync.ts:1242`）；一致结果 → `(fills, true)`（`demo-sync.ts:1411-1412`）。
  - `demo-sync-service.ts:109-111`：喂给 `recoverAfterRestart` 的证据改为 `toFillEvidence(sync.confirmed_fills)`（不再用 `this.dataset.fills`）。
  - 判据与写入语义**未改**：只新增只读输出字段与证据来源，`order_fee_mismatch` / 规则 2 / 规则 3 的判定与落库路径一字未动。
- 新增用例（`trade-demo-sync-wiring.test.mjs:291-337`）：「契约 v1.2 ① 同一证据来源：未通过 #61 校验的成交不得被 #40 当作已确认证据」——构造一条 `confirmation='unconfirmed'` 的 ETH 成交 + 本地 ETH 策略持仓与生效保护：
  - #61：`sync.status='unknown'`，诊断含 `entity_not_confirmed`，`applied.orders/fills` 全 0，本地成交表 0 行；`sync.confirmed_fills.length=1`（只有已校验的 BTC 成交，ETH 未确认成交不在其中）；`sync.rule_checks_evaluated=false`；
  - #40：该未确认成交**未被**当作已确认证据 → ETH 持仓缺已确认成交支撑 → 规则 2 unknown 1 条（entity `position:pos_demo_eth_0001`）；
  - 两侧同结论：`rule_2_sync_unknown=true`、`rule_2_recovery_unknown=true`、`rule_2_agrees=true`。
- RED → GREEN 取证：先把证据来源临时改回未校验的 `this.dataset.fills` 重建并运行定向测试 → 该用例 **失败**（`AssertionError: 0 !== 1`，即 #40 把未确认成交当成了已确认证据、规则 2 unknown 为 0），退出码非 0；恢复为已校验集合并重建后 → 7 tests / 7 pass / 0 fail，退出码 0。

## 5. 契约 v1.2 ② 强制输入：`order_fee_mismatch` 复核（结论②：停工上报）

复核对象：`demo-sync.ts:1005-1016`（4.2b）——订单 `fee_total` 必须严格等于其已确认成交 `fee_amount` 之和，`Decimal.equals`，无容差、无例外分支。本票**未改动**该判据。

复核场景（fake 构造「订单费用含未逐笔 itemize 部分」）：`trade-demo-sync-wiring.test.mjs:291-319`。在自洽快照上只把订单 `fee_total` 由 `0.01990000`（= 逐笔成交手续费合计）改为 `0.02500000`（多出未逐笔部分 `0.00510000`）。

实测结果（命令 `node --test test/trade-demo-sync-wiring.test.mjs`，禁网 profile，退出码 **0**，用例 `✔ 契约 v1.2 ②：「订单费用含未逐笔部分」场景下 order_fee_mismatch 的实测结论`）：

| 步骤 | 断言 | 实测结果 |
|---|---|---|
| 第 1 次 `syncOnce()` | `sync.status='unknown'`；诊断含 `order_fee_mismatch`；`applied.orders/fills/ledger_entries` 全 0；本地 orders 0 行、fills 0 行 | 通过 |
| 重复 `syncOnce()`（同一快照） | 仍 `sync.status='unknown'`，诊断含 `order_fee_mismatch`，`applied.fills=0`，本地 orders / fills 仍 0 行 | 通过 → **持续 unknown** |
| 对照：逐笔手续费对得上的同一场景 | `sync.status='consistent'`，无 `order_fee_mismatch` | 通过 |

**结论：命中允许结论②** —— 严格判据在「订单费用含未逐笔部分」构造场景下确实产生**持续 unknown**（首次与重复同步均 fail-closed 未知，且零行写入）。按停工条件：

- 已停止在 `order_fee_mismatch` 上的任何改动：**未放宽、未引入容差、未加例外分支**，判据与 #61 合并态完全一致；
- 已提交差异证据与待决问题给 ArchBot / owner（见 §7）；
- **owner 已裁定（item 284，2026-12-19）：「接受现状（按 fail-closed 未知）」** —— 该订单在真实费用含未逐笔部分时持续 fail-closed 未知、零写入，直到快照口径能逐笔 itemize 全部费用；PR 198 按现状进入复核 / 合并。任务 A / 任务 B 与该裁定无关，已先行完成（§4bis）。

## 6. 离线命令与退出码（全部在 OS 级禁网沙箱内）

工作目录 `apps/desktop`；禁网 profile 统一为 `sandbox-exec -p '(version 1) (deny network*) (allow default)'`。最终树（= 冻结实现 SHA `6a4d646`）上实测：

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `npm run typecheck` | 0 | TypeScript 通过 |
| `npm run build` | 0 | 编译与 bundle 生成通过 |
| `node --test test/trade-demo-sync-wiring.test.mjs` | 0 | 7 tests / 7 pass / 0 fail / 0 skipped / 0 todo |
| `npm test` | 0 | 567 tests / 567 pass / 0 fail / 0 skipped / 0 todo；末尾串行跑 scan:ipc / scan:storage / scan:trade 各 0 违规 |
| `node --test test/trade-demo-sync.test.mjs` | 0 | 18 / 18 pass（#61 用例回归） |
| `node --test test/trade-recovery.test.mjs` | 0 | 10 / 10 pass（含规则 2 口径更新） |
| `npm run scan:trade` | 0 | 扫描目标 88，0 违规 |
| `npm run scan:ipc` | 0 | 扫描目标 7，0 违规 |
| `npm run scan:storage` | 0 | 扫描目标 14，0 违规 |
| `npm run evidence:marker` | 0 | 合成标记未泄漏到快照 / IPC 错误 / 主进程日志 / 渲染 DOM |
| `node ../../output/issue-197/network-probe.mjs` | 0 | `network_probe_result=EPERM`，`network_probe_target=1.1.1.1:443`（建连被 OS 级拒绝） |
| 仓库根目录 `git diff --check` | 0 | 无空白错误 |

非零命令说明（均已纠正后重跑为 0，无遗留失败）：

- 首次组合运行中网络探针误写路径 `node ../output/issue-61/network-probe.mjs`（应为仓库根下的 `../../output/issue-197/network-probe.mjs`）→ `MODULE_NOT_FOUND`，退出码 1。改用正确路径 `../../output/issue-197/network-probe.mjs` 重跑 → 退出码 0，`EPERM`。属命令路径笔误，非代码或环境失败。
- 任务 B 的 RED 复现：把证据来源临时改回未校验的 `this.dataset.fills` 重建后运行定向测试 → 新用例失败（`0 !== 1`），退出码非 0；恢复修正后重建 → 7 / 7 通过，退出码 0。该 RED 构建仅用于取证，未进入任何提交（`git diff --stat 6a4d646..<head>` 无代码差异）。

依赖来源：本机既有离线工具链，`apps/desktop/node_modules` → 符号链接自 `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-64-config/apps/desktop/node_modules`；未安装、未下载、未 fetch 任何依赖；提交前已移除该链接（`git status` 干净），不进入提交。

### 无 API / 外网 / 真实凭证取证

- 所有验证命令在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下运行；探针实测外连 `EPERM`（`output/issue-197/network-probe.mjs`）。
- `scan:trade` 扫描 `src/trade` 与 `dist/trade`（88 目标，0 违规）：无 Node / Electron API、无 `process.env`、无 `fetch`、无外部 URL / okx.com 字面量；`scan:storage` 扫描存储边界 14 目标 0 违规。
- 新增 `src/main/demo-sync-fixture.ts` 只含合成常量，无 `process.env`、无凭证、无网络；`DemoSyncService` 只注入 `FakeDemoReadOnlyQueryPort`。
- 未读取 `.env` 或任何真实凭证；未调用 `gh` 之外的外部 API（`gh` 仅用于 PR / 分支元数据，不涉及交易 API）。

## 7. `order_fee_mismatch` 待决问题（已裁定）

`order_fee_mismatch` 在「真实交易所费用含未逐笔 itemize 部分」的构造场景下持续判 unknown（§5 结论②）。按停工条件已停下来提交：

- 证据：§5 实测 + `trade-demo-sync-wiring.test.mjs:339-367`；
- 已确认不变式：本票未改判据、未放宽、未加容差或例外分支；PR 198 的代码与该结论一致；
- **owner 裁定（item 284，2026-12-19）：「接受现状（按 fail-closed 未知）」**。含义：该订单在真实费用含未逐笔部分时持续 fail-closed 未知、零写入，直到快照口径能逐笔 itemize 全部费用；真实适配器的逐笔费用口径另开票处理。
- 后续：本 PR 198 按现状进入复核 / 合并（合并由 PMBot 决定）；本轮未对 `order_fee_mismatch` 做任何改动。

## 8. 测试矩阵

| # | 用例（`test/trade-demo-sync-wiring.test.mjs`） | 覆盖 |
|---:|---|---|
| 1 | R3 接线：调用方在主进程 trade 服务层，重复调用幂等，且没有新增渲染侧 IPC 通道 | 幂等写入、IPC_CHANNELS 无 sync/demo、端口无 submit/cancel、`writable=false` |
| 2 | R1 事实来源：订单状态来自已确认快照，意图行只是最小关联行 | `awaiting_submit` + `role='link_only'`；`source='exchange_confirmed_snapshot'`；意图行改 `unknown` 不改变恢复 / 订单状态 |
| 3 | R2 规则 2：#61 与 #40 同结论（场景 A 都有成交 / 场景 B 快照无成交） | `rule_2_agrees=true` 两种结论均一致 |
| 4 | 契约 v1.2 ①：本地无成交但快照已确认成交时，不得判缺成交（不反向误报） | 无证据 → pending 边界；有证据 → 两侧不判未知 |
| 5 | 契约 v1.2 ①：规则 2 / 3 只对 strategy 持仓判定（外部持仓不判） | 外部持仓 + 保护 → 无 `protection_without_fills` / `protection_exceeds_position`，规则 2/3 unknown 0 |
| 6 | 契约 v1.2 ②：「订单费用含未逐笔部分」场景下 order_fee_mismatch 的实测结论 | 首次 + 重复均 unknown、零写入；对照组 consistent |
| 7 | 契约 v1.2 ① 同一证据来源：未通过 #61 校验的成交不得被 #40 当作已确认证据 | #61 判 unknown 且零写入；`confirmed_fills` 只含已校验成交；#40 规则 2 unknown 1 条；两侧 `rule_2_agrees=true` |

回归：`test/trade-demo-sync.test.mjs` 18/18（#61 判据与返工用例未受影响）；`test/trade-recovery.test.mjs` 10/10（规则 2 断言按契约 v1.2 ① 更新）；全量 `npm test` 567/567。

## 9. 已知问题

- **已裁定（见 §7）**：`order_fee_mismatch` 严格判据在「未逐笔 itemize 费用」场景持续 unknown——owner 裁定接受该 fail-closed 口径；真实适配器的逐笔费用口径另开票。
- 启动挂载只在 `mode==='demo'` 运行一次；非 demo 返回 `null`（不写、不报错）。未做定时 / 重连触发（不在本票范围）。
- 规则 2 两侧结论比较中，#61 在闸门 1~3 早退（证据不完整）时没有规则 2 结论，登记为未知侧；若此时 #40 未判规则 2 未知，`rule_2_agrees` 会记为 false（表示「不可比 / 未见一致」，不是发现了相反结论）。该字段只用于启动日志，不参与任何闸门。

## 10. 未验证项

- 未在真实 Electron 进程中启动应用验证 `index.ts:390-407` 的启动路径（无显示环境 / 不启动桌面应用）；该路径经 typecheck、build、`TradeSession.syncDemoSnapshot` 单测与 `DemoSyncService` 单测覆盖。`npm run smoke:app` 未运行。
- 未用真实交易所 / 虚拟盘费用样本验证「未逐笔 itemize 费用」（本票 fake-only，结论见 §5；owner 已裁定接受该口径）。
- 契约文档 §7.2 的新措辞未由独立复核方核对（本轮只能自证改了两处文字与依据标注）。
- 未在新环境 / CI 上重建依赖（离线工具链复用既有 `node_modules`，未安装 / 下载）。
- 未验证多命名空间并发 / 多进程同时同步（不在本票范围；单命名空间幂等已测）。

## 11. 范围外（本票未做）

- 真实虚拟盘适配器、交易 API、外网访问、真实凭证。
- 渲染侧同步触发 IPC 通道（需要 ADR-0009 三件套：`ipc-manifest.ts` + `docs/architecture/desktop-ipc-contract.md` + 测试）。
- 新增下单 / 撤单入口、改写 #59 `FakeDemoTransport`、改 #60 `admitIntent` 语义或意图状态机。
- 改 T2 六条不变量、§9.2 码、风险阈值重算、`halt_flags` / `armed`。
- 放宽 / 容差 / 例外分支处理 `order_fee_mismatch`（停工条件禁止）。
- T7 / T8 / AI 功能、实盘 / 资金 / 提币划转、部署 / 发布、自批 / 合并。
