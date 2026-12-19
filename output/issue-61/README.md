# Issue #61 / REQ-T6-03 虚拟盘只读同步与重连对账 — 验证记录（返工版）

## 1. 基线与本次交付 SHA

- 基线（授权基线 / PR base）：`e785264ababd9055642c426c03e7cc61e6fa3c7a`。本工作区只读实测 `git rev-parse origin/main` 仍为该值，**main 未前进**，无需处置；本轮按边界不连外网、不 fetch。
- 实现工作区：`/Users/Zhuanz1/orca/workspaces/trade-keel/paddlefish`（**不是** `/Users/Zhuanz1/orca/trade-keel`）。
- 分支：`feat/issue-61-demo-sync`（同一分支、同一 PR 196 继续，未新开 PR / 分支 / 工作区）。
- **本轮冻结实现 SHA（仅代码 + 测试）**：`94ee1474d037ece6a584d389ec18b64c3f94493e`（`fix(trade): tighten demo sync fail-closed reconciliation (#61)`）。
- 本轮冻结 head SHA：本文档所在证据提交（在 `94ee147` 之上仅新增 `output/issue-61/`）。`git diff --stat 94ee147..<head>` 只显示 `output/issue-61/README.md`（`network-probe.mjs` 内容不变、不产生差异）。
- 新旧 SHA 对照：
  - 旧冻结实现 SHA `b2d851433f23cb054ec320311553349356a382f7` / 旧冻结 head `8d1021b4ff5d554eeacaadc09d81665260f6786a`：上一轮复核结论仅对该旧 SHA 有效。
  - 新冻结 SHA 需由 ArchBot 重新冻结并转 ReviewBot 重审；旧结论不适用于新 SHA。
- 合并由 PMBot 决定；本轮不自批、不合并、不部署、不发布。

## 2. 实现范围与边界

- 本轮改动面只有：`apps/desktop/src/trade/demo-sync.ts`（返工修复）、`apps/desktop/src/trade/repository.ts`（新增无上限只读 `listAll*` 方法，不改既有分页语义与 `MAX_LIST_LIMIT`）、`apps/desktop/test/trade-demo-sync.test.mjs`（新增 9 个回归用例）。
- **未接入任何 host / IPC 调用方**：`git grep -n -E 'runDemoSync|resolveTimedOutOrder|demo-sync' -- apps/desktop/src` 仅命中 `src/trade/demo-sync.ts` 自身与 `src/trade/index.ts` 的再导出；没有 host / IPC / renderer 接入。
- **独立只读查询端口** `DemoReadOnlyQueryPort` 只有四个查询方法，没有下单 / 撤单入口；未改写 #59 `FakeDemoTransport`，未改 #60 `admitIntent` 语义。
- **exchange-confirmed 与 local 分离**、**fail-closed 固定顺序**、**对外只用 §9.2 既有码**（`unknown_state_reconcile_required` / `risk_trading_disarmed`）、**超时只查询零重发**、**跨 scope 隔离**、**保护 / 退出计划 / 阈值只读**、**脱敏** 均保持不变；新增诊断标签仍为模块内部标签，不进入任何 `reason_code` 字段，不新增大写类别码。
- **T2 六条不变量**本轮补齐第 2、3、6 条检测（规则 1、4、5 已由既有 4.x 与 `reconcileFills` / `replayFills` 覆盖）；未改写 T2 六条不变量或 §9.2 码。
- 全部验证为本地 fake / 合成数据、OS 级禁网运行：未连接交易 API 或外网、未读取真实凭证、未下单 / 撤单、未做实盘 / 资金 / 提币划转、未建 T7 / T8 / AI、未部署发布。

## 3. 运行 / 验证命令与退出码

工作目录 `apps/desktop`；禁网 profile 统一为 `sandbox-exec -p '(version 1) (deny network*) (allow default)'`。

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `npm run typecheck`（禁网 profile） | 0 | TypeScript 检查通过 |
| `npm run build`（禁网 profile） | 0 | 编译与 bundle 生成通过 |
| `node --test test/trade-demo-sync.test.mjs`（禁网 profile） | 0 | 18 tests / 18 pass / 0 fail / 0 skipped / 0 todo |
| `npm test`（禁网 profile） | 0 | 560 tests / 560 pass / 0 fail / 0 skipped；含 scan:ipc / scan:storage / scan:trade |
| `npm run scan:trade`（禁网 profile） | 0 | 交易边界扫描：0 违规（含新增 `src/trade/demo-sync.ts`、`repository.ts` 与构建产物） |
| `npm run scan:ipc`（禁网 profile） | 0 | IPC 边界扫描：0 违规 |
| `npm run scan:storage`（禁网 profile） | 0 | 存储边界扫描：0 违规 |
| `npm run evidence:marker`（禁网 profile） | 0 | 合成标记未出现在快照 / IPC 错误 / 主进程日志 / 渲染 DOM；脱敏链路成立 |
| `node ../../output/issue-61/network-probe.mjs`（禁网 profile） | 0 | `network_probe_result=EPERM`（建连被 OS 级拒绝） |
| 仓库根目录 `git diff --check` | 0 | 无空白错误 |

- 依赖来源：本机既有离线工具链 `apps/desktop/node_modules` → 符号链接自 `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-64-config/apps/desktop/node_modules`；未安装、未下载、未 fetch 任何依赖；该链接在提交前已移除，不进入提交。
- 返工 TDD 证据：新用例先在旧冻结构建（`dist` 仍对应 `b2d8514`）上运行，失败 9 例（退出码 1），失败原因与复核复现一致（consistent 被报成一致 / 分页截断 / 作用域未拒绝）；随后重新构建并在新代码上 18/18 通过。

## 4. 返工修复说明（缺陷同源路径 → 改动位置 → 新判定）

行号以新冻结实现 SHA `94ee147` 上 `git grep -n` 实测为准（旧 SHA `b2d8514` 行号为 ReviewBot 实测口径，见括号）。

| 缺陷 | 缺陷同源路径（旧位置） | 改动位置（新冻结 SHA） | 新判定 |
|---|---|---|---|
| **B1** 信封缺 entities 降级为空数组 | `demo-sync.ts:733` 的 `Array.isArray(snapshot.entities) ? ... : []` | `demo-sync.ts:767`（`!Array.isArray(snapshot.entities)` → `entity_field_missing`，`observed_at: null`）；`demo-sync.ts:917-928` 账户回报必须恰好 1 条实体（0 条 → `entity_field_missing`，>1 条 → `entity_not_recognized`）；`demo-sync.ts:929-931` 未知闸门在写入前返回 | 四个信封任一 `entities` 缺失/非数组 → `unknown` + `entity_field_missing`，applied 全 0、一行不写；账户回报缺失/非数组不得进入写入闸门 |
| **B2** 成交同号内容变化被跳过；订单手续费/进度变化走 `updateOrder` | `demo-sync.ts:1139` 只按 `fill_id` 命中即跳过；`demo-sync.ts:977` 订单冲突只比 4 个字段；`demo-sync.ts:1135` 就地更新 | `demo-sync.ts:1029-1047`：本地已有同号成交逐项比对不可变字段（`client_order_id`/`instId`/`side`/`quantity`/`price`/`fee_rate`/`fee_amount`/`fee_currency`/`liquidity`/`filled_at`）→ `fill_content_conflict`；`demo-sync.ts:996-1007` 订单累计手续费必须等于已确认成交手续费之和 → `order_fee_mismatch`；`demo-sync.ts:1049-1072` 订单不可变字段扩展为 `instId`/`side`/`order_type`/`currency`/`quantity`/`price`/已绑定 `exchange_order_id` → `order_content_conflict`；`demo-sync.ts:1252-1283` 命中内容一致才跳，否则只更新可变进度字段（未知态已提前返回，不会更新） | 成交内容冲突 → `unknown`（内部诊断 `fill_content_conflict`，不进 `reason_code`）；订单手续费与成交不符 → `order_fee_mismatch`；本地口径不自相矛盾、不报 consistent |
| **O2 / 规则 6 + O1** 账本幂等分支不校验不修复；T2 第 2、3、6 条未覆盖 | `demo-sync.ts:1139` 成交跳过；`demo-sync.ts:1179` 账本存在性检查；无规则 2/3/6 检测 | `demo-sync.ts:1122-1139` 规则 2/3：策略持仓有生效保护（`PROTECTION_COVERING_STATES`）但无已确认成交 → `protection_without_fills`；任何保护数量 > 持仓数量 → `protection_exceeds_position`；`demo-sync.ts:1141-1175` 规则 6 + 成对条目：已存在的 `<fill_id>-fee` 逐项比对类型/金额/币种/标的/关联号/发生时刻 → `ledger_fee_mismatch`，账本 fee 合计与有对成交费用合计不一致（孤立/多余条目）→ `ledger_fee_mismatch`；`demo-sync.ts:1285-1326` 成交已存在时幂等跳过但仍检查并补齐缺失的成对账本条目（`applied.ledger_entries += 1`） | 缺失成对条目 → 写入阶段补齐；金额/内容不一致或账本合计不等于成交费用 → `unknown`；T2 不变量 2/3/6 沿用既有语义与既有 §9.2 码 |
| **B3** 对账读取受 1000 行硬上限 | `demo-sync.ts:901-903` 的 `list*(..., { limit: 1000 })`；`repository.ts:189` `MAX_LIST_LIMIT=1000`、`repository.ts:198` 截断 | `repository.ts:449-487` 新增无 LIMIT 只读 `listAllOrders/listAllFills/listAllPositions/listAllProtections/listAllLedgerEntries`；`demo-sync.ts:945-949` 全部对账读取改用 `listAll*`；既有 `list*` 与 `MAX_LIST_LIMIT` 未放宽（`repository.ts:188-198`） | 对账看到作用域内全量本地行；1001 行本地成交中最旧 1000 行之外的未确认行必被检出 → `local_fill_not_confirmed`、`unknown`、applied 全 0；未触达/依赖任何截断上限，也不会把「读到上限」当一致 |
| **O3** 新鲜度上限可由调用方放大 | `demo-sync.ts:746` `max_data_age_ms?` 入参；`demo-sync.ts:790` 生效点；`resolveTimedOutOrder` 的 `maxDataAgeMs` 入参 | `demo-sync.ts:775-781` 入参已删除；`demo-sync.ts:825` 固定用 `DEMO_SYNC_MAX_DATA_AGE_MS`（`demo-sync.ts:57` = 60_000）；`resolveTimedOutOrder` 签名 4 参（`demo-sync.ts:1402` 起）且固定常量 | 调用方多传 `max_data_age_ms` 无效；超龄/未来时刻一律 `snapshot_stale` / `snapshot_time_invalid` |
| **O4** 端口作用域拒绝被降级为 `query_failed` | 端口 `assertScope` 落在 try 内（旧 `demo-sync.ts:383-387`，被旧 `:806` catch 吞掉）；快照 scope 抛点旧 `:720` | `demo-sync.ts:392-399` 端口仍抛 `trade_scope_violation`；`demo-sync.ts:841-844` `runDemoSync` catch 中 `isTradeError && code === 'trade_scope_violation'` 直接重抛；`demo-sync.ts:1419-1420`（`resolveTimedOutOrder` catch）同样重抛；`demo-sync.ts:752-757` 快照 scope 不符继续直接抛出 | 端口绑定作用域与请求不符与快照作用域不符同口径，统一 `trade_scope_violation`，不再出现 `query_failed` |

### 4.1 复核清点面全部覆盖（每个写入 / 校验分支的判定）

下表为受核索引；证明以新冻结 SHA 上的代码与测试为准。

| 清点面 | 实测行号（新冻结 SHA） | 新判定 / 结论 |
|---|---|---|
| 订单写入（新订单） | `demo-sync.ts:1222-1250`（`ensureOrderIntent` 1223、`insertOrder` 1229） | 仅在通过全部闸门后事务内写入；`applied.orders += 1`；未见跳过内容校验的旁路 |
| 订单就地更新 | `demo-sync.ts:1252-1283`（`sameContent` 1252、`updateOrder` 1262、`applied.updated` 1282） | 不可变字段已在 `4.4`（1049-1072）比对；`filled_quantity` 由 4.2（980-994）对成交和校验，`fee_total` 由 4.2b（996-1007）对成交费用和校验，回退由 4.4（1069-1071）拦；仅可变进度字段可更新；未知已提前返回 |
| 成交幂等追加 | `demo-sync.ts:1029-1047`（内容比对）、`1285-1311`（写入/跳过，`skipped_duplicates` 1288、`appendFill` 1291） | 同号逐项内容比对，不一致 → `fill_content_conflict`；一致才跳过；无同型缺口 |
| 手续费账本条目（写入与存在性检查） | `demo-sync.ts:1141-1175`（成对/合计校验）、`1312-1326`（`feeEntryFor` 1312、`getLedgerEntry` 1313、`appendLedgerEntry` 1314） | 存在即逐项比对，缺失即补齐（O1），多出/孤立/金额不符 → `ledger_fee_mismatch`；无同型缺口 |
| 持仓 upsert | `demo-sync.ts:1074-1120`（不可变字段 1086-1098、复算 1099-1114、本地未确认 1115-1120）、`1330-1361`（同内容跳过 1340-1343、`upsertPosition` 1344） | `instId`/`base_ccy`/`quote_ccy`/`direction`/`ownership`/`opened_at` 冲突 → `position_content_conflict`；策略持仓数量必须等于 `replayFills` 复算 → `position_quantity_mismatch`；一致才跳过 |
| 账户回报核对 | `demo-sync.ts:853`（信封）、`917-928`（恰一条实体）、`1177-1186`（fee_total 对成交费用和） | 缺失/非数组/多条 → `unknown` 并不进入写入；`fee_total` 不符 → `account_report_mismatch`；无同型缺口 |
| 快照信封 · 订单 | `demo-sync.ts:850` 调用 `checkEnvelope`（`744-771`：非记录 749、scope 不符抛 `trade_scope_violation` 752、来源 759、观测时刻 762、entities 非数组 767） | 缺字段/类型不符 → `entity_field_missing`；归属不符 → `trade_scope_violation`；来源/时间不符 → 对应 unknown；`validateOrder`（453-532）逐字段缺失/不可解析/未确认/不可识别判定 |
| 快照信封 · 成交 | `demo-sync.ts:851` 同上 `checkEnvelope`；`validateFill`（534-600） | 同上；`confirmation` 非 `confirmed` → `entity_not_confirmed`；缺失 vs 不可解析分别判定 |
| 快照信封 · 持仓 | `demo-sync.ts:852` 同上 `checkEnvelope`；`validatePosition`（602-674） | 同上 |
| 快照信封 · 账户回报 | `demo-sync.ts:853` 同上 `checkEnvelope`；`917-928` 恰一条；`validateAccountReport`（676-705） | 同上；实体缺失 → `entity_field_missing`，非数组/多条 → unknown，均不进入写入闸门 |
| 每一处 `list*` 读取点（对账判定用本地状态） | `demo-sync.ts:945-949` 全部为 `listAll*`；`git grep` 确认 `demo-sync.ts` 内除这 5 处外没有 `listOrders/listFills/listPositions/listLedgerEntries/listProtections` 调用；`getLedgerEntry` 为按主键精确查（1313） | 无残余分页上限读取；已核对、无同型缺口。`resolveTimedOutOrder` 不读本地仓储 |
| 端口查询异常 | `demo-sync.ts:835-848`、`1419-1428` | 仅 `trade_scope_violation` 重抛；其他异常仍按 `query_failed` 且不泄露原文；无同型缺口 |

## 5. 测试矩阵（`apps/desktop/test/trade-demo-sync.test.mjs`，18 用例）

| 验收项 | 用例 | 断言要点 |
|---|---|---|
| 虚拟盘 → 本地最终一致（基线） | 最终一致 | 订单 / 成交 / 持仓 / 手续费账本各落一行；`recoverAfterRestart` 无未知 |
| 重连一致 / 幂等（基线） | 重连一致 | 重复同步 `applied.orders/fills/positions/ledger_entries = 0`、`skipped_duplicates = 3`，不放大持仓 |
| 未知 fail-closed 12 例（基线） | 未知态 | 来源 / 超龄 / 时间不可解析 / 查询失败 / 未确认 / 缺字段 / 不可解析 / 不可识别 / 订单成交数量 / 持仓复算 / 账户回报 / 成交无归属 → `unknown` + applied 全 0 + 账本零写入 |
| 本地不一致（基线） | 本地订单未确认 | 本地已终结订单未被完整快照确认 → 未知 |
| 正常中间态（基线） | 正常中间态 | 本地推进中订单只报告 `pending` |
| 超时零重发（基线） | 超时只查询 | `resolveTimedOutOrder` confirmed；spy 提交/撤单 = 0；出货端口无写方法 |
| 跨 scope 隔离（基线） | 隔离 3 段 | 仓储/快照作用域不符 → `trade_scope_violation`；命名空间互不可见 |
| 脱敏（基线） | 哨兵脱敏 | 异常原文与凭证形实体标识不回显 |
| 保护/退出计划/阈值只读（基线） | 只读不变 | 同步前后逐字段相同 |
| **A1**（B1） | 四快照缺 `entities` | 4 条 `entity_field_missing`（orders/fills/positions/account），unknown、applied 全 0、零写入 |
| **A2**（B1） | 仅账户回报缺 `entities` / 非数组 / 非数组对象 | `entity_field_missing(account)`，unknown、applied 全 0、零写入 |
| **C1**（B2） | 首次同步后改成交 `fee_amount` 与账户 `fee_total` | `fill_content_conflict`，本地成交与账本保持原值，不报一致 |
| **C2**（B2） | 首次同步后只改订单 `fee_total` | `order_fee_mismatch`，订单未被就地更新 |
| **D2**（B3） | 本地 1001 条成交，快照确认最旧 1000 条 | `local_fill_not_confirmed(fill_bulk_1000)`，unknown、applied 全 0；`listFills(limit:1000)` 仍截断为 1000、`listAllFills` 为 1001 |
| **O1**（B1 回归） | 本地已有成交缺成对账本条目；成对条目金额不符；孤立多余 fee 条目 | 缺失 → 幂等跳过仍补齐 `ledger_entries = 1` 且 T2 恢复对账转一致；金额不符 → `ledger_fee_mismatch`；孤立条目 → `ledger_fee_mismatch(ledger)` |
| **O2**（T2 规则 2/3） | 生效保护数量 0.6 > 持仓 0.4；ETH 策略持仓有生效保护无成交 | `protection_exceeds_position` / `protection_without_fills`，unknown、保护与持仓只读不变 |
| **O3** | 传入 `max_data_age_ms` 放大 + 2 分钟旧快照 | 仍 `snapshot_stale`；常量 = 60_000；`resolveTimedOutOrder.length === 4` 且超龄返回 unknown |
| **O4** | 端口绑定另一作用域 | `runDemoSync` 与 `resolveTimedOutOrder` 均以 `trade_scope_violation` 拒绝，非 `query_failed` |

## 6. 已知问题与未验证项

### 6.1 已知问题（含挂起项 O5 与接线前置条件）

- **O5 挂起（本票不修）**：同步写入的订单以既有 `ensureOrderIntent` 建立最小意图行（当前 `repository.ts:812` 的 `awaiting_submit`），而契约 §6 意图状态机没有 `awaiting_submit → filled` 路径；`order-intent.ts` 会把 `awaiting_submit` + 已有订单推进为 unknown。实测 `recovery.ts`（#40 恢复对账）不读意图行，故不会因此翻未知；本票未接入任何 host / IPC 调用方。该语义问题已移交接线前置票 **#197**：[T6] demo-sync 接线前置：订单意图行 awaiting_submit 语义与恢复路径复核 — https://github.com/zengyufei/trade-keel/issues/197 （enhancement, ready-for-agent, Blocked by #61），由 PMBot 在 item 279 跟踪。本票不因此扩大改动面。
- **接线前置条件（必须遵守）**：
  1. **#61 合并前不得有 host / IPC 调用方接入 demo-sync**（当前实测无接入，仅 `src/trade/index.ts` 导出）；
  2. 接线前须完成 #197 要求的：意图状态机 `awaiting_submit → filled`（或改为同步路径独立事实来源）语义复核；
  3. 接线后须复核 **#40 恢复对账** 与 **#61 重连对账** 不会因意图行状态翻未知；
  4. 须先明确 demo-sync 调用方契约：端口注入方、写路径唯一所有者、写入与意图建立的先后与幂等。
- 本票不实现真实虚拟盘查询适配器：出货的只有本地合成数据端口（`FakeDemoReadOnlyQueryPort`）与端口契约。
- 快照完整性口径：已确认快照被当作该命名空间的**完整**快照，本地已终结订单 / 成交不在快照中即判不一致；本地 `new` / `open` 订单只报告 `pending`。
- 持仓数量可复算性校验只对 `ownership = strategy` 持仓生效；外部持仓只做不可变字段冲突检查，T2 规则 2/3 也只对策略持仓判定（沿用既有语义）。
- 虚拟盘账户级回报只做「累计手续费 ↔ 已确认成交明细」一致性核对，不写 `risk_state`，不改 `halt_flags` / `armed`。

### 6.2 未验证项

- 真实 Electron GUI 与打包应用（本轮只改纯领域模块与测试，未改 host / IPC / 渲染路径）。
- 真实交易接口、真实凭证、真实虚拟盘数据（按边界禁止接入）。
- 合并、部署与发布（本轮禁止，由 PMBot 决定）。

## 7. 本版不做清单

- 不下单、不撤单、不实现任何写路径；不实现下单超时后的重发。
- 不改写 #59 `FakeDemoTransport` / `ExchangeTransport`，不新增交易所写端口。
- 不连接交易 API 或外网，不读真实凭证，不做实盘 / 资金操作 / 提币划转。
- 不建 T7 / T8 / AI 相关能力，不部署、不发布、不合并。
- 不新增对外原因码，不改契约 §9.2 既有码，不改 T2 六条不变量，不改 #60 `admitIntent` 语义，不改任何风险阈值，不改 `halt_flags` / `armed`。
- 不做 host / IPC 接线（#197 跟踪），不修 O5 意图行语义。
