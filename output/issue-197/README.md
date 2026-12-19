# Issue #197 demo-sync 接线（R1 / R2 / R3 + 契约 v1.2 / v1.3）— 验证记录

## 1. 基线与本次交付 SHA

- 授权基线 / PR base：`main` = `654c3f9386e9a94745b8462cea118a3b48f817fe`（#196 / #61 合并提交）；做恢复前，`git ls-remote origin refs/heads/main` 确认为该值，本轮不改 PR base。
- 实现工作区：`/Users/Zhuanz1/orca/workspaces/trade-keel/paddlefish`（**不是** `/Users/Zhuanz1/orca/trade-keel`）。
- 分支：`feat/issue-61-wiring`（C 直接后继 B；D 直接后继 C；本轮 E 是 D 的 README-only 后继。不 rebase、不强推）。
- **历史快照 A**：`e0d04c11f45dfa9d6a3e8c0d352e07603b559f9b`（`revert(issue-197): restore base contract doc for ownership separation`，父 `6493b52`；仅将 `docs/architecture/t2-execution-contract.md` 恢复为 base `654c3f93` 的完整内容；仅为历史）。
- **新冻结实现快照 C**：`145bad7ad88a92c3f30d12c47fbcb29c712244e0`（R2 产品代码 + wiring 测试，父 `4a1b633`；仅修改 `apps/desktop/src/trade/demo-sync.ts` 与 `apps/desktop/test/trade-demo-sync-wiring.test.mjs`）。

- **新冻结 head D**：`2964a51a832ded2eec9ca924b6995055141bea19`（C 之上仅修改本 README）。
- **ArchBot 预检修订候选 E**：D 之上仅修订本 README；等待 ArchBot 冻结核准后转 ReviewBot 最终独立复核，**仍非合并批准**。
- 前一候选：实现 `f35921c`、证据 `6493b52`；此前产品代码/测试树与 A 相同（`git diff --stat f35921c A -- apps/desktop` 为空），该候选的 B1/B2 实测对应当时同一产品树；其时序背景见 §6 历史记录。
- 更早冻结（`0a254dc` / `007b2864`、`6a4d646` / `e17fcf3`）仅作历史记录；这些结论不替代本节所列 C 验证与 ArchBot / ReviewBot 审核。
- PR：https://github.com/zengyufei/trade-keel/pull/198 （base `main` @ `654c3f93`；同一事项，无无关 PR）。
- 分支 head URL：https://github.com/zengyufei/trade-keel/tree/feat/issue-61-wiring
- 当前为归属分离并重新冻结后的待复核候选；ArchBot 已做只读预检，待 ArchBot 冻结核准后转 ReviewBot 最终复核；**仍非合并批准**。合并由 PMBot 决定；本轮不自批、不合并、不部署、不发布。

## 2. 实现范围与边界

新冻结候选相对 `654c3f93` 的改动面：以下十个应用/测试文件，另有本 README 和 `output/issue-197/network-probe.mjs`。本次归属分离未再改产品代码或测试。

| 文件 | 类型 | 内容 |
|---|---|---|
| `apps/desktop/src/trade/order-state-facts.ts` | 新增 | R1 订单状态事实来源读取路径 |
| `apps/desktop/src/trade/recovery.ts` | 修改 | R2 / 契约 v1.2 ①：规则 2 判据统一为「快照已确认成交」 |
| `apps/desktop/src/trade/demo-sync.ts` | 修改 | 意图关联行标记 `role: 'link_only'`；**任务 B**：`DemoSyncResult` 新增只读字段 `confirmed_fills`（闸门 3 已校验通过的成交）与 `rule_checks_evaluated`；未改任何判据 |
| `apps/desktop/src/main/demo-sync-service.ts` | 新增 | R3 主进程 trade 服务层同步编排（唯一调用方 / 端口注入方）；**任务 B**：喂给 #40 的证据改为 `sync.confirmed_fills` |
| `apps/desktop/src/main/demo-sync-fixture.ts` | 新增 | R3 本地合成 fake 快照；B1 分离观测时间与实体不可变事实 |
| `apps/desktop/src/main/trade-session.ts` | 修改 | `TradeSession.syncDemoSnapshot()`（仅 demo 模式）；B1 跨会话从持久库复用不可变事实 |
| `apps/desktop/src/main/index.ts` | 修改 | 启动时调用一次 `syncDemoSnapshot()`（日志脱敏；失败不拖垮启动）；日志区分规则 2 未比较 |
| `apps/desktop/test/trade-demo-sync-wiring.test.mjs` | 新增 | 14 个接线 / R1 / R2 / v1.2 验收用例（含 B1 跨重启、旧库兼容、B2 三闸门早退与完整空集） |
| `apps/desktop/test/trade-recovery.test.mjs` | 修改 | 规则 2 断言改为契约 v1.2 ① 口径（无证据 → pending；有证据 → 规则 2） |

边界核对：

- **未新增渲染侧 IPC 通道**：`apps/desktop/src/main/ipc-manifest.ts` 未改动；测试断言 `Object.values(IPC_CHANNELS)` 无匹配 `/sync|demo/i` 的通道。调用方在主进程 trade 服务层（`TradeSession` → `DemoSyncService`），不存在 renderer→main 的同步触发通道，也不需要 ADR-0009 三件套。
- **端口只注入 fake**：唯一注入点是 `DemoSyncService.syncOnce()`（`demo-sync-service.ts:90-99`，注入位置 `:93`），注入 `FakeDemoReadOnlyQueryPort(this.dataset)`；数据全部由 `demo-sync-fixture.ts` 本地合成。验证只用 OKX 虚拟盘口径的合成数据，未接真实适配器、API 或外网，未读取真实凭证；扫描范围见 §6。
- **单写路径所有者**：demo-sync 只经既有仓储的 append-only / 幂等路径写 `orders` / `fills` / `positions` / `ledger_entries`；`order_intents` 只经既有 `ensureOrderIntent` 写最小关联行。下单 / 撤单仍只属 `trade:intent-submit` / `trade:intent-cancel`；`DemoReadOnlyQueryPort` 类型上没有 `submitOrder` / `cancelOrder`（测试断言 `port.submitOrder === undefined`、`port.cancelOrder === undefined`、`port.writable === false`）。未改写 #59 `FakeDemoTransport`。
- **未改 #60 意图状态机与 `admitIntent` 语义**：意图行状态仍由仓储写为 `awaiting_submit`；未加 `awaiting_submit→filled` 迁移。
- **未改 T2 六条不变量 / §9.2 码**：规则 2 的未知仍用 `unknown_state_reconcile_required`；`rule_2_requires_confirmed_fills` 是 `RecoveryPendingNote`（边界提示，不是 unknown，不是 reason_code）。
- **未改 `order_fee_mismatch` 判据**：`demo-sync.ts:1021-1032` 与 #61 合并态完全一致（严格等式，无容差、无例外分支）。见 §5。
- **规则适用对象未变**：规则 2 / 3 仍只对 `ownership='strategy'` 持仓（C 的 `demo-sync.ts:1149`、`recovery.ts:420`）；规则 6 适用于全部成交（C 的 `demo-sync.ts:1166-1200`）——测试覆盖外部持仓不判。
- 未接真实 API / 外网 / 真实凭证；未下单 / 撤单；未做实盘 / 资金 / 提币划转；未做 T7 / T8 / AI；未部署发布。
- **受保护文档不随本 PR**：A 按 ArchBot 的单文件授权机械恢复基线；base→D 无 `docs/architecture/` 改动，D→E 仅 README。规范文字改动由 ArchBot 另案独立提审/归档（§4bis、§6）。

## 3. R1 / R2 / R3 实现与理由

### R1 订单状态事实来源（落地与读取路径）

架构决定的路线：「同步路径以独立事实来源承载该状态」，**不给 #60 意图状态机添加 `awaiting_submit→filled` 迁移**；订单成交事实唯一来源是「已确认快照」；意图行只是最小关联行，不是订单状态来源。

- **落点**：demo-sync 写入阶段（`demo-sync.ts:1248-1257`）在写订单行前调用既有 `ensureOrderIntent`，payload 为 `{ source: 'demo_sync', role: 'link_only', entity }`（常量 `DEMO_SYNC_INTENT_ROLE = 'link_only'`，`demo-sync.ts:66`；payload 在 `demo-sync.ts:1251-1255`）。订单行由 `insertOrder` 写入，`exchange_order_id` 填快照实体号，状态为快照确认态。
- **读取路径**：`order-state-facts.ts:44-56` `readOrderStateFacts(repository, scope)` 只读 `listAllOrders` + `listAllFills`，**不读取 `order_intents`**；`source` 由 `exchange_order_id !== null` 判定为 `'exchange_confirmed_snapshot'`，否则 `'local_execution'`（`order-state-facts.ts:58-68`）。
- **#40 恢复对账不读意图行**：`recoverAfterRestart` 本来就只读 orders / fills / positions / protections / ledger_entries / sizing_plans，不含 `order_intents`；接入显式 `confirmed_evidence` 后仍不读。
- **测试证据**（`trade-demo-sync-wiring.test.mjs:338-370`）：同步后意图行 `state='awaiting_submit'`、payload `role='link_only'`；`order_facts[0].source='exchange_confirmed_snapshot'`、`state='filled'`；随后直接把意图行 `UPDATE order_intents SET state='unknown'` 再同步，`recovery.unknown_state` 仍为 false、`recovery.orders[0].state='filled'`、`order_facts[0].state='filled'`、`sync.status='consistent'` —— 意图行状态不影响订单状态与恢复结论。
- **与 #60 的冲突核对**：未改 `order-intent.ts`、`repository.ts` 的 `ensureOrderIntent` 状态机与 `admitIntent`；不冲突，未触发停工条件。

### R2 规则 2 一致性（#40 恢复对账 ↔ #61 重连对账）

- **#61 口径**（未改）：`demo-sync.ts:1147-1164` 4.5b，仅 `ownership==='strategy'` 持仓（`:1149`）；有覆盖态保护（`PROTECTION_COVERING_STATES`）且该品种已确认成交为空 → `protection_without_fills`（`demo-sync.ts:1157`）；保护数量 > 持仓 → `protection_exceeds_position`（`:1161`）。
- **#40 口径**（本轮统一，契约 v1.2 ①）：`recovery.ts:203-216` 新增显式 `RecoveryConfirmedEvidence` / `RecoveryOptions.confirmed_evidence`（已确认成交证据，可选）；`recovery.ts:386-393` 建索引；`recovery.ts:420-437` 规则 2 判定：
  - `confirmed_evidence.available === true`（有完整已确认快照证据）：`hasActiveProtection && 该品种已确认成交为空` → 规则 2 unknown（`reason_code: 'unknown_state_reconcile_required'`，detail「存在已生效保护但该持仓没有任何已确认成交记录」），使用与 #61 同批的确认成交，§3 所列两种场景实测结论一致；
  - `confirmed_evidence.available === false`（拿不到完整已确认快照证据）：**不判缺成交**，不产出规则 2 unknown，只在 `pending` 里报 `rule_2_requires_confirmed_fills`（`recovery.ts:75`、`recovery.ts:436`），也不得出相反结论（不声称有成交）。
- **接线把它接成同一份证据（任务 B 后）**：`DemoSyncService.syncOnce()`（`demo-sync-service.ts:90-129`）在规则检查完成时把 **#61 已校验通过的那一份**成交（`sync.confirmed_fills`）转成 `FillEvidence[]`，以 `confirmed_evidence: { available: true, fills }` 喂给 `recoverAfterRestart`（`demo-sync-service.ts:104-108`）；闸门 1~3 早退则显式传 `available:false`。仅在两侧实际完成规则 2 时比较，`rule_2_agrees` / 两侧结论均为 `null` 表示未比较；主进程日志同时记录三者（`index.ts:393-402`）。
- **两侧结论的比较口径**：#61 完成规则检查 → 取其 `protection_without_fills` 诊断；#61 在闸门 1~3 早退（证据不完整）→ 规则 2 **没有**结论，记未比较，不得据此断言「规则 2 成立」（`demo-sync-service.ts:111-127`；`DemoSyncResult.rule_checks_evaluated` 见 `demo-sync.ts:257`）。
- **场景与实测**（`trade-demo-sync-wiring.test.mjs:372-412`）：
  - 场景 A：生效保护 + 快照已确认成交（本地持仓已同步）→ `sync.status='consistent'`，无 `protection_without_fills`，规则 2 unknown 0 条，`rule_2_agrees=true`；
  - 场景 B：生效保护 + 该品种（ETH-USDT）快照无成交 → `sync.status='unknown'`，诊断含 `protection_without_fills`，`recovery` 规则 2 unknown 1 条，`rule_2_agrees=true`。
- **基线测试更新**：`trade-recovery.test.mjs:286-305` 用例 3（六条不变量逐条标 unknown）规则 2 断言改为：无完整证据 → 规则 2 unknown 0 条且 `pending` 含 `rule_2_requires_confirmed_fills`；传 `confirmed_evidence: { available: true, fills: [] }` → 规则 2 被标记（entity `position:pos-orphan`）。
- 复核确认：两者都不因意图行状态把已对账一致的场景翻成 unknown（R1 测试中把意图行改成 `unknown` 后 `recovery.unknown_state=false`、`sync.status='consistent'`）。

### R3 调用方契约

1. **端口注入方**：唯一 = 主进程 trade 服务层 `DemoSyncService`（`demo-sync-service.ts:66-129`），注入 `new FakeDemoReadOnlyQueryPort(this.dataset)`（`:93`）。`FakeDemoReadOnlyQueryPort` 为 #61 既有形状（query-only，`writable:false`，无下单 / 撤单方法）。`dataset` 由 `buildLocalDemoDataset(scope, observedAt)`（`demo-sync-fixture.ts:30-34`）本地合成：BTC-USDT 1 笔已成交订单（0.4 @ 99.5，`fee_total=0.01990000`）、1 笔成交、1 个策略多仓（0.4）、账户 `fee_total=0.01990000`，数值自洽使同步走一致路径。
2. **单写路径所有者**：demo-sync 经既有仓储幂等 / append-only 路径写 `orders` / `fills` / `positions` / `ledger_entries`；下单 / 撤单唯一所有者仍是 `trade:intent-submit` / `trade:intent-cancel`；本票未新增任何 IPC 通道、未新增写入口、未改写 `FakeDemoTransport`。
3. **写入与顺序 / 幂等**：沿用 #61 —— 先最小意图关联行（`ensureOrderIntent`，`demo-sync.ts:1248-1257`），再订单行（`insertOrder` / 内容一致跳过 / 可变进度更新）；成交按 `fill_id` 幂等（`demo-sync.ts:1315` `localFillById.has` 跳过并计 `skipped_duplicates`，否则 `appendFill` `:1320`）；手续费账本按既有 `<fill_id>-fee` 键（`getLedgerEntry` 存在性检查 / `appendLedgerEntry`，缺失即补，`demo-sync.ts:1342`）。测试 `R3 接线`（`trade-demo-sync-wiring.test.mjs:302-336`）实测：首次 `applied.orders=1, fills=1, positions=1, ledger_entries=1`；重复调用 `applied` 全 0、`skipped_duplicates=3`，各表仍为 1 行。
4. **启动挂载**：`TradeSession.syncDemoSnapshot()`（`trade-session.ts:223-239`）仅 `mode==='demo'` 执行；`index.ts:390-410` 在交易会话就绪后调用一次，结果只记脱敏日志（`{mode, status, unknown_count, rule_2_agrees, rule_2_sync_unknown, rule_2_recovery_unknown}`），异常记 `redact(describeError(error))` 且不影响启动。

## 4. 契约 v1.2 ① 强制输入：规则 2 判据统一与「不反向误报」实测

复核方式：显式 `RecoveryOptions.confirmed_evidence` 可缺省（缺省等同 `available:false`）（向后兼容既有调用方）；缺省时规则 2 只报边界、不判未知；接线路径仅在证据完整时把 #61 同批确认成交交给 #40 并比较结论，早退不比较。

「快照确认成交、本地无成交」不反向误报场景（`trade-demo-sync-wiring.test.mjs:414-439`）：

| 步骤 | 断言 | 实测结果 |
|---|---|---|
| 本地先写持仓 `pos_demo_local_0001` + 生效保护，`listAllFills` = 0 行 | 构造前提 | 0 行 |
| `recoverAfterRestart(driver, SCOPE)`（无已确认快照证据） | 规则 2 unknown = 0；该持仓 `pending` 含 `rule_2_requires_confirmed_fills` | 通过（不判缺成交，也不声称有成交） |
| `DemoSyncService.syncOnce()`（快照已确认 BTC 成交 0.4） | `sync.status='consistent'`，无 `protection_without_fills`，`recovery` 规则 2 unknown = 0，`rule_2_agrees=true` | 通过 |

运行命令与退出码：`node --test test/trade-demo-sync-wiring.test.mjs`（禁网 profile）→ 退出码 **0**，14 tests / 14 pass / 0 fail，含 B1 旧合成库兼容与 B2 三闸门矩阵。

基线用例对照：`node --test test/trade-recovery.test.mjs` → 退出码 **0**，10 / 10 pass，用例 3 验证无完整证据只报边界、有 `confirmed_evidence: { available: true, fills: [] }` 时规则 2 仍触发。

## 4bis. 历史补做：任务 A（已撤回）/ 任务 B（保留且与本 PR 相关）

### 任务 A：受保护文档改动已撤回（不在本 PR）

- 前候选 `6a4d646` 曾修改 `docs/architecture/t2-execution-contract.md`（§7.2 两处 hunk）。
- 新快照 A `e0d04c11f45dfa9d6a3e8c0d352e07603b559f9b` 仅将 `docs/architecture/t2-execution-contract.md` 恢复为 base `654c3f9386e9a94745b8462cea118a3b48f817fe` 的完整内容，逐字一致；`git diff --name-only 654c3f93 B` 不再包含该受保护文件，PR 不携带任何规范文字改动。
- 规范修订如需要，由 ArchBot 另行独立提审 / 归档，不在本 PR 中提出。

### 任务 B：喂给 #40 的已确认成交证据来源修正

- 缺口：接线原先把**未校验**的 `dataset.fills` 直接当作 #40 的已确认成交证据。若某条成交未通过 #61 的字段 / 确认状态校验，#61 判 unknown 且不写入，而 #40 仍会把它当成已确认证据 → 两侧可能得出相反结论，破坏契约 v1.2 ① 的「同一结论」前提。
- 修正位置：
  - `demo-sync.ts:255`：`DemoSyncResult.confirmed_fills` 保留为只读输出；**闸门 3 任一实体不合规时整批不可用，返回空数组**；`demo-sync.ts:257` 的 `rule_checks_evaluated` 仍明确表示是否已完成 4.x 规则检查。
  - `demo-sync.ts:806-829`：`unknownResult` 透传两个字段；闸门 1 / 2 早退 → `([], false)`（`:881`、`:907`；查询失败 `:869` 同口径）；闸门 3 早退 → `([], false)`（`:955`）；4.x 之后的未知 → `(fills, true)`（`:1239`）；一致结果 → `(fills, true)`（`:1408-1409`）。
  - `demo-sync-service.ts:104-108`：喂给 `recoverAfterRestart` 的证据改为显式 `confirmed_evidence`；早退不再从空数组猜测「已确认无成交」。
  - 判据与写入语义**未改**：只新增只读输出字段与证据来源，`order_fee_mismatch` / 规则 2 / 规则 3 的判定与落库路径一字未动。
- 新增用例（`trade-demo-sync-wiring.test.mjs:240-300` 的闸门 3「有 / 无 ETH 策略保护」两案及 `:465-494` 的完整空集用例）：混合有效 BTC / 未确认 ETH 成交时，闸门 3 整批不可用 → #61 判 `unknown` 且零写入，`confirmed_fills=[]`、`rule_checks_evaluated=false`；#40 显式收到 `available:false`，只对有生效保护的策略持仓报 `rule_2_requires_confirmed_fills` pending（无 ETH 保护时不报 ETH），不产生规则 2 unknown；三项规则比较值为 `null`（早退未比较）。完整但确认无成交时空数组按规则 2 判 unknown，两侧均产生规则 2 unknown 且 `rule_2_agrees=true`。
- RED → GREEN 取证（历史记录）：先把证据来源临时改回未校验的 `this.dataset.fills` 重建并运行定向测试 → 原 B2 同源用例失败（`0 !== 1`），退出码非 0；恢复为已校验集合并重建后 → 定向用例通过。该 RED 构建仅用于取证，未进入任何提交；这是早期任务 B 的单项实验，不是本次 B2 矩阵的 RED 记录。

## 4ter. ReviewBot 阻断返工：B1 / B2（产品树保持不变）

### B1：跨 TradeSession / 持久库重开后的同一实体幂等

- 根因：原 fixture 每次用当前观测时刻同时写入 `filled_at` / `opened_at`，同一固定实体 ID 在重开后被当成不可变内容变化。
- 修正：`demo-sync-fixture.ts:25-34` 引入固定的 `FROZEN_DEMO_FACT_TIME` 与 `factAt`；`observedAt` 只作为快照观测时间与订单/持仓可变更新时间（`:49`、`:82`），不再写入订单创建、成交发生、持仓打开等不可变事实（`:48`、`:64`、`:81`）。
- 兼容路径：`trade-session.ts:223-232` 在每次 demo 同步时按固定合成订单 ID 与 `exchange_order_id` 读取已有订单的创建事实；匹配时复用该事实时间，未知来源不复用。因此已有候选库中的同源合成行可以继续复用，不需要清库、重置库或换实体 ID；无既有行时使用 fixture 固定事实时间。
- 时间注入：`TradeSession` 保存 `options.now`（`trade-session.ts:80-85`），测试可推进观测时钟而不改变实体事实；未削弱 `demo-sync.ts` 的不可变字段比较或快照新鲜度校验。未改变其他会话时间写入路径。
- 回归用例：`trade-demo-sync-wiring.test.mjs:157-227` 同一持久 SQLite 文件先由第一 `TradeSession` 同步，再关闭会话，推进 65 秒后第二 `TradeSession` 重开并同步；第二次 `status='consistent'`、订单 / 成交 / 持仓 / 账本 `applied=0`、`updated=0`、`skipped_duplicates=3`、无冲突诊断，并逐表逐行比较持久行；另测旧候选时间口径与同 ID 非同源拒绝；非 demo 返回 `null` 且不接线。

### B2：闸门 1 / 2 / 3 早退的证据可用性显式化

- 根因：闸门 3 曾把部分已校验成交以 `(fills, false)` 泄给 #40；同时 `RecoveryOptions` 仅以数组是否定义区分「完整证据」与「证据缺失」，空数组会被误解为「已确认无成交」。
- 修正：`recovery.ts:203-216` 新增 `RecoveryConfirmedEvidence`：`available:false` = 未取得完整证据，只报 pending `rule_2_requires_confirmed_fills`；`available:true` + 空 `fills` = 完整证据明确确认无成交，按规则 2 判 unknown。`demo-sync-service.ts:104-108` 显式传递这两个状态。
- `demo-sync.ts:952-955` 闸门 3 任一实体不合规时统一返回 `confirmed_fills=[]`、`rule_checks_evaluated=false`；闸门 1 / 2 亦为 `[] / false`（`:881`、`:907`）。
- 早退比较：`demo-sync-service.ts:111-127` 只有 `rule_checks_evaluated=true` 时才计算规则 2 两侧结论；早退时 `rule_2_agrees=null`、`rule_2_sync_unknown=null`、`rule_2_recovery_unknown=null`，启动日志同步输出三者，明确「未比较」。
- 三闸门矩阵：`trade-demo-sync-wiring.test.mjs:240-300` 覆盖信封非法、快照过期、混合有效 / 未确认成交的「有 / 无 ETH 策略保护」两案；每案均断言 `confirmed_fills=[]`、`rule_checks_evaluated=false`、三项规则比较值为 `null`、同步 fail-closed 且无写入，恢复侧 `available:false` 时有生效保护的策略持仓只报该 pending，不产出规则 2 unknown。
- 完整空集：`trade-demo-sync-wiring.test.mjs:465-494` 明确 `available:true + fills:[]`，两侧均产生规则 2 unknown；快照有成交而本地无成交（`:414-439`）、无证据直接恢复、R1 `link_only`（`:338-370`）均有独立断言。

## 5. 契约 v1.2 ② 强制输入：`order_fee_mismatch` 复核（结论②：停工上报）

复核对象：`demo-sync.ts:1021-1032`（4.2b）——订单 `fee_total` 必须严格等于其已确认成交 `fee_amount` 之和，`Decimal.equals`，无容差、无例外分支。本票**未改动**该判据。

复核场景（fake 构造「订单费用含未逐笔 itemize 部分」）：`trade-demo-sync-wiring.test.mjs:496-524`。在自洽快照上只把订单 `fee_total` 由 `0.01990000`（= 逐笔成交手续费合计）改为 `0.02500000`（多出未逐笔部分 `0.00510000`）。

实测结果（命令 `node --test test/trade-demo-sync-wiring.test.mjs`，禁网 profile，退出码 **0**，用例 `✔ 契约 v1.2 ②：「订单费用含未逐笔部分」场景下 order_fee_mismatch 的实测结论`）：

| 步骤 | 断言 | 实测结果 |
|---|---|---|
| 第 1 次 `syncOnce()` | `sync.status='unknown'`；诊断含 `order_fee_mismatch`；`applied.orders/fills/ledger_entries` 全 0；本地 orders 0 行、fills 0 行 | 通过 |
| 重复 `syncOnce()`（同一快照） | 仍 `sync.status='unknown'`，诊断含 `order_fee_mismatch`，`applied.fills=0`，本地 orders / fills 仍 0 行 | 通过 → **持续 unknown** |
| 对照：逐笔手续费对得上的同一场景 | `sync.status='consistent'`，无 `order_fee_mismatch` | 通过 |

**结论：命中允许结论②** —— 严格判据在「订单费用含未逐笔部分」构造场景下确实产生**持续 unknown**（首次与重复同步均 fail-closed 未知，且零行写入）。按停工条件：

- 已停止在 `order_fee_mismatch` 上的任何改动：**未放宽、未引入容差、未加例外分支**，判据与 #61 合并态完全一致；
- 已提交差异证据与待决问题给 ArchBot / owner（见 §7）；
- **owner 已裁定（item 284，2026-12-19）：「接受现状（按 fail-closed 未知）」** —— 该订单在真实费用含未逐笔部分时持续 fail-closed 未知、零写入，直到快照口径能逐笔 itemize 全部费用；该裁定不改变本轮返工仍为待整合候选的状态。任务 A / 任务 B 与该裁定无关（§4bis）。

## 6. 离线命令与退出码（历史候选 A 记录；C/E 结构核验另列）

应用命令从 `apps/desktop` 执行，Git 命令从仓库根执行；禁网 profile 统一为 `sandbox-exec -p '(version 1) (deny network*) (allow default)'`。下表为 BackendBot 在新快照 A 上重跑的结果，不是 B 的应用重跑，也不是 ReviewBot 独立结论。

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `npm run typecheck` | 0 | TypeScript 通过 |
| `npm run build` | 0 | 编译与 bundle 生成通过 |
| `node --test test/trade-demo-sync-wiring.test.mjs` | 0 | 14 tests / 14 pass / 0 fail / 0 skipped / 0 todo；含跨 TradeSession / 持久库重开、旧合成库兼容、同 ID 非同源拒绝、闸门 1/2/3 早退矩阵与完整空集 |
| `npm test` | 0 | 574 tests / 574 pass / 0 fail / 0 skipped / 0 todo；scan:ipc、scan:storage、scan:trade 各 0 违规 |
| `node --test test/trade-demo-sync.test.mjs` | 0 | 18 / 18 pass（#61 用例回归） |
| `node --test test/trade-recovery.test.mjs` | 0 | 10 / 10 pass（含规则 2 口径更新） |
| `npm run scan:trade` | 0 | 扫描目标 88，0 违规 |
| `npm run scan:ipc` | 0 | 扫描目标 7，0 违规 |
| `npm run scan:storage` | 0 | 扫描目标 14，0 违规 |
| `npm run evidence:marker` | 0 | 合成标记未泄漏到快照 / IPC 错误 / 主进程日志 / 渲染 DOM |
| `node ../../output/issue-197/network-probe.mjs` | 0 | `network_probe_result=EPERM`，`network_probe_target=1.1.1.1:443`（建连被 OS 级拒绝） |

### 新冻结结构与行号核对

在同一 OS 级禁网 profile 下核验历史候选 A/B 与新冻结 C/D/E；历史行号只用于对应历史快照，不当作当前 HEAD 行号。下表的 `BASE`、`A`、`B`、`C`、`D`、`E` 指 §1 或 §11 的提交。

| 命令（仓库根目录） | 退出码 | 输出 / 断言 |
|---|---:|---|
| `git diff --check "$BASE" "$B"` | 0 | 无输出、无空白错误 |
| `git diff --name-only "$BASE" "$D"` | 0 | §2 的 10 个应用/测试文件、本 README 与 network probe，共 12 个路径；无 `docs/architecture/` 或其他受保护路径 |
| `git diff --stat f35921c "$C" -- apps/desktop` | 0 | 仅 `src/trade/demo-sync.ts` 的规则 2 修订与 `test/trade-demo-sync-wiring.test.mjs` 的 wiring 矩阵 |
| `git diff --name-only "$D" "$E"` | 0 | 仅 `output/issue-197/README.md` |
| `git diff --stat 6493b52 "$A"` | 0 | 只有 `docs/architecture/t2-execution-contract.md`，+1/−3；其 Git blob 与 base 相同 |

全树 `f35921c`→C 还包含中间 `6493b52` 已提交的证据 README，不是只有契约文档；限于 `apps/desktop` 的 diff 仅为 R2 源码和 wiring 回归。排除证据文件后，更早的候选差异是契约文档恢复。E 不触及产品代码。保留旧提交历史，不变基。

在 A 的完整 SHA 上重新定位历史 README 所述的源码与测试行号，以下两个 `git grep -n` 均退出 **0**；用 A 中的文件行号核对对应历史事实：

```bash
A=e0d04c11f45dfa9d6a3e8c0d352e07603b559f9b
git grep -n -E 'confirmed_fills|rule_checks_evaluated|unknownResult\(|DEMO_SYNC_INTENT_ROLE|ensureOrderIntent|localFillById.has|appendFill\(|getLedgerEntry\(|order_fee_mismatch|protection_without_fills|protection_exceeds_position|PROTECTION_COVERING_STATES|4\.5|4\.6|feeSumByOrder|^export class DemoSyncService|syncOnce\(|FakeDemoReadOnlyQueryPort\(this.dataset|confirmed_evidence|rule_2_agrees|rule_2_sync_unknown|rule_2_recovery_unknown|FROZEN_DEMO_FACT_TIME|buildLocalDemoDataset|factAt|updated_at: observedAt|this.now =|syncDemoSnapshot|storedOrder|redact\(describeError|RecoveryConfirmedEvidence|rule_2_requires_confirmed_fills|hasActiveProtection|position.ownership|listAllOrders|listAllFills|exchange_confirmed_snapshot|local_execution' "$A" -- apps/desktop/src/main/{demo-sync-service,demo-sync-fixture,trade-session,index}.ts apps/desktop/src/trade/{demo-sync,recovery,order-state-facts}.ts
git grep -n -E '^test\(|^for \(|^  test\(|^function |^async function |pos-orphan|confirmed_evidence|rule_2_requires_confirmed_fills' "$A" -- apps/desktop/test/trade-demo-sync-wiring.test.mjs apps/desktop/test/trade-recovery.test.mjs
```

### ReviewBot 独立预检（仅旧候选）

ReviewBot 在 item 286（`e3872` / `msg_e208a83e06c4`）对旧实现 `f35921c`、旧 head `6493b52` 独立做过禁网预检：typecheck/build 退出 0，定向 14/18/10、全量 574/574，三扫描 0 违规，marker 通过，probe `EPERM`，diff check 退出 0；独立合成探针覆盖 B1 跨会话重开、旧库兼容、非同源冲突，B2 三闸门与完整空集、严格手续费比较。旧预检指出 README 自述及行号过期；不能当作对 A/B 的独立重跑或最终结论。新候选仍待 ReviewBot 独立复核，不是合并批准。

A 的本地日志：`/tmp/tk197-A-{wiring,demo,recovery,full,scan-trade,scan-ipc,scan-storage,marker,probe}.log`。typecheck/build 退出码由执行结果记录。

依赖来源：本机既有离线工具链，验证时临时使用符号链接，未安装、未下载、未 fetch 任何依赖；验证后已移除链接，不进入提交。

### 无 API / 外网 / 真实凭证取证

- 所有验证命令在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下运行；探针实测外连 `EPERM`（`output/issue-197/network-probe.mjs`）。
- `scan:trade` 扫描 `src/trade` 与 `dist/trade`（88 目标，0 违规）：无 Node / Electron API、无 `process.env`、无 `fetch`、无外部 URL / okx.com 字面量；`scan:storage` 扫描存储边界 14 目标 0 违规。
- 新增 `src/main/demo-sync-fixture.ts` 只含合成常量，无 `process.env`、无凭证、无网络；`DemoSyncService` 只注入 `FakeDemoReadOnlyQueryPort`。
- 未读取 `.env` 或任何真实凭证。应用验证不联网；Git 推送、`git ls-remote` 和 `gh pr view` 仅用于经授权的 PR 交付及远端核对，不涉及交易 API。

## 7. `order_fee_mismatch` 待决问题（已裁定）

`order_fee_mismatch` 在「真实交易所费用含未逐笔 itemize 部分」的构造场景下持续判 unknown（§5 结论②）。按停工条件已停下来提交：

- 证据：§5 实测 + `trade-demo-sync-wiring.test.mjs:496-524`；
- 已确认不变式：本票未改判据、未放宽、未加容差或例外分支；PR 198 的代码与该结论一致；
- **owner 裁定（item 284，2026-12-19）：「接受现状（按 fail-closed 未知）」**。含义：该订单在真实费用含未逐笔部分时持续 fail-closed 未知、零写入，直到快照口径能逐笔 itemize 全部费用；真实适配器的逐笔费用口径另开票处理。
- 后续：本 PR 198 的当前版本仍是待整合候选；需 ArchBot 核准新冻结树并转 ReviewBot 独立复核后，才由 PMBot 决定是否合并。本轮未对 `order_fee_mismatch` 做任何改动。

## 8. 测试矩阵

历史候选按当时报告列示 14 个 wiring 用例；C 的新增矩阵见 §11。

| # | 用例分组 | 覆盖 |
|---:|---|---|
| 1 | R3 接线：调用方在主进程 trade 服务层，重复调用幂等，且没有新增渲染侧 IPC 通道 | 幂等写入、IPC_CHANNELS 无 sync/demo、端口无 submit/cancel、`writable=false` |
| 2 | R1 事实来源：订单状态来自已确认快照，意图行只是最小关联行 | `awaiting_submit` + `role='link_only'`；`source='exchange_confirmed_snapshot'`；意图行改 `unknown` 不改变恢复 / 订单状态 |
| 3 | R2 规则 2：#61 与 #40 同结论（场景 A 都有成交 / 场景 B 快照无成交） | `rule_2_agrees=true` 两种结论均一致 |
| 4 | 契约 v1.2 ①：本地无成交但快照已确认成交时，不得判缺成交（不反向误报） | 无证据 → pending 边界；有证据 → 两侧不判未知 |
| 5 | 契约 v1.2 ①：规则 2 / 3 只对 strategy 持仓判定（外部持仓不判） | 外部持仓 + 保护 → 无 `protection_without_fills` / `protection_exceeds_position`，规则 2/3 unknown 0 |
| 6 | 契约 v1.2 ②：「订单费用含未逐笔部分」场景下 order_fee_mismatch 的实测结论 | 首次 + 重复均 unknown、零写入；对照组 consistent |
| 7 | 契约 v1.2 ① 同一证据来源：未通过 #61 校验的成交不得被 #40 当作已确认证据 | #61 判 unknown 且零写入；混合早退时 `confirmed_fills=[]` 且 `rule_checks_evaluated=false`；早退时两侧规则值均为 null |
| 8 | B1 跨 TradeSession / 持久库重开与时间推进 | 第二次仍 consistent；orders/fills/positions/ledger 全部 applied=0、updated=0、skipped_duplicates=3；逐表逐行不变；旧合成时间口径兼容且非同源同 ID 不复用；非 demo 返回 null |
| 9 | B2 闸门 1/2/3 早退 | 每案 `confirmed_fills=[]`、`rule_checks_evaluated=false`、三项比较值 null；恢复侧 `available:false` 时适用策略保护只报 pending，不给规则 2 unknown |
| 10 | B2 完整空成交集 | `available:true` 且 `fills:[]` 时，两侧均产生规则 2 unknown，`rule_2_agrees=true` |

历史回归报告：`test/trade-demo-sync.test.mjs` 18/18（当时 #61 判据与返工用例）；`test/trade-recovery.test.mjs` 10/10（当时规则 2 断言按契约 v1.2 ① 更新）；当时全量 `npm test` 574/574。C 上重新执行的当前数值见 §11。

## 9. 已知问题

§1–10 为历史记录；截至 D 的已知项见当时裁定。当前 E 的审阅阶段及状态见 §1、§11、§12。

- **已裁定（见 §7）**：`order_fee_mismatch` 严格判据在「未逐笔 itemize 费用」场景持续 unknown——owner 接受该 fail-closed 口径；真实适配器的逐笔费用口径另开票。C/D 沿用该结果；C 的测试复跑见 §11，非 owner 核准或合并批准。
- 启动挂载只在 `mode==='demo'` 运行一次；非 demo 返回 `null`（不写、不报错）。未做定时 / 重连触发（不在本票范围）。
- 规则 2 两侧结论比较中，#61 在闸门 1~3 早退（证据不完整）时没有规则 2 结论；早退时 #40 也以 `available:false` 运行，仅报 pending；`rule_2_agrees` / 两侧规则结论均记为 `null`，表示未比较，不伪装成业务结论。完整证据下两侧结论不一致时，`rule_2_agrees=false`；该字段只用于启动日志，不参与任何闸门。

## 10. 未验证项

- 未在真实 Electron 进程中启动应用验证 `index.ts:390-410` 的启动路径（无显示环境 / 不启动桌面应用）；该路径经 typecheck、build、`TradeSession.syncDemoSnapshot` 单测与 `DemoSyncService` 单测覆盖。`npm run smoke:app` 未运行。
- 未用真实交易所 / 虚拟盘费用样本验证「未逐笔 itemize 费用」（本票 fake-only，结论见 §5；owner 已裁定接受该口径）。
- 已撤回的契约文档措辞不在本 PR 的复核范围；ArchBot 另行独立提审/归档。

## 11. 契约补充 v1.3：R2 比较域修复（PR #198）

§1–10 保留 C/D 冻结历史，源码和测试行号按 §6 所述历史快照核对；其中 §3 的旧 #61 规则 2 比较域及 §8 的计数由本节更新。实现 C 为 `145bad7ad88a92c3f30d12c47fbcb29c712244e0`，直接父提交 B 为 `4a1b633fddced94b72d7a377e0a562043b514d3d`；证据提交 D `2964a51a832ded2eec9ca924b6995055141bea19` 直接以 C 为父且仅追加本节。

### 复现 → 修复 → 验证

1. **复现**：在 B 的产品树上只加 wiring 回归，用完整有效 fake 快照（仅 BTC-USDT 仓位及已确认成交）对账；本地有 `pos_demo_eth_0001` 策略仓和两条 active 保护，无本地成交、无快照 ETH 成交或仓位。禁网下跑 `node --test --test-name-pattern='契约 v1.3 R2' test/trade-demo-sync-wiring.test.mjs` 两次，每次退出 1（1 pass、1 fail）：映射仓位对照通过，漏仓案实际仅有 `local_position_not_confirmed`，少了 `protection_without_fills`。
2. **修复**：`demo-sync.ts:1104-1109` 的完整已验证成交索引按 `instId` 分桶；`:1140-1145` 保留本地未确认仓位诊断；`:1147-1157` 规则 2 只遍历本地策略仓，用同 scope 的覆盖态保护判定，每仓最多报一次。`:1159-1168` 的规则 3 仍用快照仓位及其数量。`recovery.ts:385-393`、`:406-437` 与 `demo-sync-service.ts:101-119` 不改；闸门 1–3 早退、`available:false` 仅报规则 2 pending 的证据语义不变。`demo-sync.ts:1021-1032` 的 `Decimal.equals` 仍严格比较累计手续费，无容差、无例外，保留 owner 接受的 fail-closed 未知。
3. **矩阵**（C 中 `trade-demo-sync-wiring.test.mjs`，行号经 `git grep -n` 核对）：

| 行号 | 输入 | 断言 |
|---|---|---|
| `:414-447` | 完整 BTC 快照漏掉本地 ETH，或有可映射的 ETH 快照仓；同仓两条 active 保护、无 ETH 成交；各同步两次 | 漏仓保留 `local_position_not_confirmed`；映射案仍报 `position_quantity_mismatch`。两案每次均只报一条 `protection_without_fills` 和一条恢复规则 2 unknown；`rule_2_sync_unknown=true`、`rule_2_recovery_unknown=true`、`rule_2_agrees=true`；同步 fail-closed，计数为零且表行不变。 |
| `:449-471` | 同仓位 / 保护 ID 出现在其他 demo 账户和同账户 sandbox 模式；当前 demo 仓只有 pending 保护 | 仅 `local_position_not_confirmed`，双方规则 2 均为 false、同结论，零写入。 |
| `:372-412`、`:473-498` | 可映射仓位且快照有成交；以及快照有确认成交但本地无成交 | 两侧均不误报规则 2；另断言无可用证据时只报 pending。 |
| `:524-553`、`:240-300` | 完整空成交集；对照闸门 1–3 无可用证据 | 完整空集两侧规则 2 unknown；早退保留 `confirmed_fills=[]`、`rule_checks_evaluated=false`、三项比较值为 null，恢复不产出规则 2 unknown；两类同步均零写入。 |
| `:500-522`、`:555-583` | 外部仓位；订单费用含未逐笔部分 | 外部仓不适用规则 2/3；严格 `order_fee_mismatch` 持续 fail-closed 且零写入。 |

### C 禁网核验（历史证据，不是 E 重新运行产品验证）

以下命令从 `apps/desktop` 运行，均使用 `sandbox-exec -p '(version 1) (deny network*) (allow default)'`。这是 C 时运行记录，不代表对 E 重新运行产品验证。日志：`/tmp/tk197-v13-*.log`。

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `npm run typecheck`、`npm run build` | 各 0 | 类型检查及构建通过 |
| `node --test test/trade-demo-sync-wiring.test.mjs` | 0 | 17/17 |
| `node --test test/trade-demo-sync.test.mjs` | 0 | 18/18 |
| `node --test test/trade-recovery.test.mjs` | 0 | 10/10 |
| `npm test` | 0 | 577/577；失败、跳过、待办均为 0，内含三扫描 |
| `npm run scan:trade`、`npm run scan:ipc`、`npm run scan:storage` | 各 0 | 目标分别 88 / 7 / 14，均 0 违规 |
| `npm run evidence:marker` | 0 | 5 项检查均未泄漏合成标记 |
| `node ../../output/issue-197/network-probe.mjs` | 0 | `network_probe_result=EPERM` |

提交边界证据在原 handoff 回执；以上命令仅作候选结构核验参考。E 的父提交为 D；验收实际执行记录见本节 §11 表格后的补充。E 非审批；待 ArchBot 冻结核准后转 ReviewBot 最终独立复核。
- 未在新环境 / CI 上重建依赖（离线工具链复用既有 `node_modules`，未安装 / 下载）。
- 未验证多命名空间并发 / 多进程同时同步（不在本票范围；C 的单命名空间幂等已测）。

## 12. 范围外（本票未做）

- 真实虚拟盘适配器、交易 API、外网访问、真实凭证。
- 渲染侧同步触发 IPC 通道（需要 ADR-0009 三件套：`ipc-manifest.ts` + `docs/architecture/desktop-ipc-contract.md` + 测试）。
- 新增下单 / 撤单入口、改写 #59 `FakeDemoTransport`、改 #60 `admitIntent` 语义或意图状态机。
- 改 T2 六条不变量、§9.2 码、风险阈值重算、`halt_flags` / `armed`。
- 放宽 / 容差 / 例外分支处理 `order_fee_mismatch`（停工条件禁止）。
- T7 / T8 / AI 功能、实盘 / 资金 / 提币划转、部署 / 发布、自批 / 合并。
