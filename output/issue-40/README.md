# #40 部分成交保护与重启恢复闭环（REQ-T2-09 + REQ-T2-15）— 交付说明与取证

> 票号：#40　实施：FrontendBot 角色（`apps/desktop/**`）
> 源方案：`交易策略与产品方案.md` §3.1.1（保护与对账 / 分批与退出顺序 / 暂停与人工接管）
> 实现契约：`docs/architecture/t2-execution-contract.md` §6、§7、§8、§9.2、§9.2.1、§9.2.2
> 尺寸口径基线：`output/issue-37/README.md` §10「已裁决（ArchBot 2026-12-07）」十二条
> 保护口径裁决：`output/issue-40/README.md` §10「已裁决（ArchBot 2026-12-07）」十条
> （契约侧对应条款为 PR #144 新增的 §7.1 / §7.2）
> 状态：**实现与单测完成；`typecheck` / `build` / `npm test` / `scan:trade` 全绿；
> 复核通过、口径已裁决；PR 未合并（合并顺序：#144 契约 → #143 实现）。**

## 1. 结论摘要（两条验收分别给结论）

### 1.1 REQ-T2-09 部分成交保护 —— 通过

- 新增 `apps/desktop/src/trade/protection.ts`：本地沙盘语义下的保护单生命周期，
  `confirmation_source` 恒为 `sandbox_sim`，**不接交易所、不声称 OKX 已确认**。
- 状态机 `none → pending → active`（`active → triggered`），
  `pending / active → failed / canceled`；非法迁移抛参数层码 `trade_invalid_argument`。
- **保护标识写死**为 `sha256(mode|account_id|position_id|kind|epoch)[:32]`；
  SHA-256 在 `protection.ts` 内纯 TypeScript 实现（`node:crypto` 被 `scan:trade` 禁止）。
  同一份成交证据重放两次得到同一个 id，数据库里只有一行。
- **覆盖数量是结构化字段**：`filled_quantity` / `covered_quantity` /
  `uncovered_quantity = filled − covered`；`uncovered_quantity > 0` 即
  `protection_unconfirmed`。测试断言 `uncovered_quantity` 的**具体数值**
  （3 张成交、只覆盖 2 张 → `1`），不是只断言「被拒」。
- 保护覆盖数量的来源**只有已对清成交**：`fills` 里已记录、且与订单回报对清
  （订单存在、状态已推进、`orders.filled_quantity ≥` 该订单已记录成交量合计）的成交。
  未对清成交不计入。
- 保护数量**永不超过**已对清成交量；不建第二行、不复活终态行（`triggered` / `failed` /
  `canceled` 原样返回）。
- **只收紧不放宽**：逐方向不等式表见 §5；候选被拒时**不写库**、保留原保护。

### 1.2 REQ-T2-15 重启恢复 —— 通过

- 新增 `apps/desktop/src/trade/recovery.ts`：从 `orders` / `fills` / `positions` /
  `protections` / `exit_plans` / `ledger_entries` / `risk_state` 重建
  `(mode, account_id)` 的执行状态，产出结构化对账报告。
- 逐持仓给出：`Q0` 是否锁定、逐类保护的覆盖口径、未覆盖数量、正常中间态、未知部分。
- **「未知」判定收窄**：只有 §4 表格里的六条不变量被破坏才记
  `unknown_state_reconcile_required`；部分成交待继续、保护 `pending` 未确认、
  退出计划未完成、`new` / `open` 订单尚无成交都是**正常中间态**，只报告。
- `exit_plans` **只读**：只报告「缺失 / 未完成」，不改写、不实现退出顺序。
- **恢复完成后自动开仓仍关闭**：闸门 `armed = false`，新增风险一律被拒，
  原因码 `risk_trading_disarmed`（契约 §9.2.2）。本票**只留闸门与显式 `arm`**，
  **不实现自动恢复开仓**；arm 不随重启、跨日或时间推进自动解除。

## 2. 改动文件

| 路径 | 说明 |
| :-- | :-- |
| `apps/desktop/src/trade/protection.ts` | 新增：SHA-256、确定性保护标识、成交回放与对清、覆盖口径、只收紧判定、`ProtectionManager` |
| `apps/desktop/src/trade/recovery.ts` | 新增：`recoverAfterRestart` 对账报告、六条未知规则、预算 / 账本核对、`TradingArmGate` |
| `apps/desktop/src/trade/index.ts` | 仅追加两个模块的导出 |
| `apps/desktop/test/trade-protection.test.mjs` | 新增 14 条单测 |
| `apps/desktop/test/trade-recovery.test.mjs` | 新增 10 条单测 |
| `output/issue-40/**` | 本 README 与 typecheck / build / test / scan 取证日志 |

未改：数据库迁移、协议、UI / IPC、`sizing.ts`、`repository.ts`、`position-book.ts`、
`sandbox-executor.ts`、共享契约文档、`AGENTS.md`、`GLOSSARY.md`。

## 3. 公开 API

### 3.1 `protection.ts`

```ts
// 确定性键
computeProtectionId(identity: {
  mode: string; account_id: string; position_id: string;
  kind: ProtectionKind; epoch: number;
}): string;                       // = sha256(mode|account_id|position_id|kind|epoch)[:32]

sha256Hex(input: string): string; // 标准 SHA-256（FIPS 180-4）十六进制摘要

// 成交回放与对清
replayFills(fills: readonly FillEvidence[]): FillReplay;
reconcileFills(fills: readonly FillRow[], orders: readonly OrderEvidence[]): FillReconciliation;

// 覆盖口径
computeCoverage(filled: Decimal, covered: Decimal): ProtectionCoverage;
assessProtection(input: AssessProtectionInput): ProtectionAssessment; // 纯函数，不写库

// 只收紧判定
evaluateTightening(input: {
  kind: ProtectionKind; direction: 'long' | 'short';
  previous_trigger_price: string; candidate_trigger_price: string;
  last_fill_price?: string;
}): { decision: ProtectionTightenDecision; comparison: -1 | 0 | 1 };

// 证据读取源（保护管理器与对账模块必须共用，否则算出的 epoch 会不同）
createSqlProtectionEvidence(port: TradeSqlPort): ProtectionEvidenceSource;

// 生命周期管理（只写 protections 表，不发任何订单）
new ProtectionManager(repository: TradeRepository, evidence: ProtectionEvidenceSource);
  .assess(scope, position, kind): ProtectionAssessment;
  .ensure(request): ProtectionEnsureOutcome;      // 幂等建 / 更新保护
  .tighten(request): ProtectionTightenOutcome;    // 只收紧；被拒不写库
  .transition(request): ProtectionRow;            // pending/active → failed/canceled
```

### 3.2 `recovery.ts`

```ts
recoverAfterRestart(
  database: TradeSqlPort,          // 已打开的本机状态库的 SQL 端口
  scope: TradeScope,
  options?: { sizing_plans?: readonly { position_id: string; outcome: EntrySizingOutcome }[] },
): RecoveryReport;

evaluateRiskGate(report: RecoveryReport, action: RiskAction, armed: boolean): RiskGateDecision;
new TradingArmGate(scope: TradeScope);  // .arm() / .disarm() / .isArmed / .evaluate(report, action)
```

`RecoveryReport` 的结构：

| 字段 | 含义 |
| :-- | :-- |
| `positions[]` | 逐持仓：`quantity` / `net_quantity` / `q0_locked` / `entry_epoch` / `filled_quantity` / `covered_quantity` / `uncovered_quantity` / `protections[]` / `exit_plan` / `pending[]` / `unknowns[]` / `planned_risk` |
| `orders[]` | 逐订单：状态、声称成交量、已记录成交量、是否对清 |
| `ledger` | 已实现盈亏、手续费、资金费、出入金、净额、**成交费用汇总** |
| `budget` | `risk_state` 的持久化占用 + **直接消费** `planEntry` 结果的计划风险占用 |
| `unknowns[]` | 逐条未知（规则号 + 实体 + 触发说明） |
| `unknown_state` | 是否存在未知 |
| `new_risk_allowed` | 恒为 `false`（恢复完成 ≠ 开仓权限恢复） |
| `new_risk_reason_code` | `unknown_state_reconcile_required` / `protection_unconfirmed` / `risk_trading_disarmed` |

## 4. 未知规则表（契约 §7.2 / §9.2 `unknown_state_reconcile_required`）

**只有下表六条不变量被破坏才记未知。** 其余全部是正常中间态，只报告、不标未知。

| # | 触发条件 | 判定依据 |
| :-- | :-- | :-- |
| 1 | `orders.filled_quantity > sum(fills.quantity)` | 逐订单比较**该订单已记录成交合计**：订单声称的成交量大于成交表里实际记录的数量 → 成交缺口，订单状态不可信 |
| 2 | 存在 `state='active'` 的保护但该持仓没有对应成交 | 逐持仓检查：该持仓**没有任何成交记录**（`fills` 里该 `instId` 为空）却已有生效保护 → 保护无依据 |
| 3 | `protection.quantity > position.quantity` | 逐保护比较：保护数量大于持仓数量 → 保护过量（可能导致多卖） |
| 4 | 有 `fills` 但对应订单状态仍是 `new` | 逐订单检查两个子条件：①有成交但订单状态停在 `new` / `open`；②`orders.filled_quantity <` 该订单已记录成交合计。两者都是**状态机滞后于事实** |
| 5 | `positions.quantity ≠ filled − closed` 的记账恒等式破裂 | 逐持仓把该 `instId` 的成交按时间回放，净敞口必须等于持仓数量；不等即记账恒等式破裂 |
| 6 | `ledger_entries` 与成交费用汇总不一致 | 逐作用域比较：`ledger_entries` 里 `entry_type='fee'` 的金额绝对值合计，必须等于 `fills.fee_amount` 合计；不等即账本与成交对不上 |

**正常中间态（只报告，不标未知）**：

| 现象 | 报告标签 | 出现在 |
| :-- | :-- | :-- |
| `new` / `open` 订单尚无成交 | `entry_order_not_final` | `positions[].pending` |
| 订单有未成交余量（部分成交待继续，余量不补） | `partial_fill_remaining` | `positions[].pending` |
| 保护已建但尚未确认生效（`pending`） | `protection_not_confirmed_yet` | `positions[].pending` |
| 该确定性键下还没有保护行 | `protection_row_absent` | `positions[].pending` |
| 退出计划缺失 | `exit_plan_missing` | `positions[].pending` |
| 退出计划未完成（`draft` / `active`） | `exit_plan_incomplete` | `positions[].pending` |

「有成交无保护」属正常中间态：它表现为**未覆盖数量 > 0**（`protection_unconfirmed`），
**不是** `unknown_state_reconcile_required`。

## 5. 保护只收紧的逐方向不等式表（契约 §7.1）

| 类型 | 允许的变化 | 拒绝的变化 |
| :-- | :-- | :-- |
| long 止损 | `new_stop > old_stop` | `new_stop <= old_stop`（相等记 `unchanged`） |
| short 止损 | `new_stop < old_stop` | `new_stop >= old_stop` |
| long 止盈 | `new_tp > old_tp` | `new_tp <= old_tp` |
| short 止盈 | `new_tp < old_tp` | `new_tp >= old_tp` |
| trailing 锚点 | 按方向单调（long 锚点只上移、short 只下移），且候选价必须仍在最新成交价正确一侧（long 锚点低于最新成交价，short 锚点高于最新成交价） | 反向移动（`rejected_would_loosen`）或跨到反侧（`rejected_wrong_side`） |

拒绝时**不写库**：原保护行保持不动，返回值的 `trigger_price` 仍是原值，
`applied = false`，判定结果以结构化 `decision` 字段返回（**不是**领域原因码）。

## 6. 原因码分工（契约 §9.2 / §9.2.2，不得互相顶替）

| 码 | 触发事实 | 影响的动作 |
| :-- | :-- | :-- |
| `protection_unconfirmed` | 覆盖不足（`uncovered_quantity > 0`）——覆盖**事实**问题 | 拦新增风险；平仓 / 减仓 / 撤单 / 保护维护仍允许 |
| `unknown_state_reconcile_required` | 六条不变量被破坏——状态**未知**，需人工核对 | 拦新增风险；降风险动作仍放行，但 `manual_review_required = true` |
| `risk_trading_disarmed` | 状态清楚、覆盖完整，但**尚未显式 arm**——**权限闸门** | 拦新增风险；平仓 / 减仓 / 撤单 / 保护维护 / 对账复核一律放行 |

实现内**没有** §9.2 / §9.2.1 / §9.2.2 之外的新原因码拼写。收紧判定用
`decision` 结构化字段（`tightened` / `unchanged` / `rejected_would_loosen` /
`rejected_wrong_side` / `not_found`），正常中间态用 `pending` 标签
（§4 第二张表），两者都不是原因码。`protections.reason_code` 列只写
`protection_unconfirmed` 或 `null`。

## 7. 实现口径与取舍（摘要；已裁决台账见 §10）

| # | 口径 | 理由 |
| :-- | :-- | :-- |
| 1 | **开仓轮次 `epoch` 由成交回放重建**，不直接取 `positions.opened_at` | `position-book.ts` 在反手翻仓时沿用旧 `opened_at`，因此 `opened_at` 本身区分不出轮次。按 `filled_at` 升序回放成交，净头寸「从 0 变为非 0」或「跨 0 翻转」各算一轮，得到第几次进入 `opening/open`。审计事件（`entity_type='position'` 且 `after_state ∈ {opening, open}`）给出同样的计数，成交表是**可复算的事实源**，不依赖审计事件是否写全 |
| 2 | **覆盖按 `kind` 分别统计**，而「是否受保护」以 **`stop_loss` 口径**判定 | 止盈与移动止损不是风险覆盖：把它们计入会让同一笔仓量被重复覆盖。`trailing_stop` 是止损的细化，`stop_loss` 行缺失即视为未覆盖 |
| 3 | **只有与当前 `(position, kind, epoch)` 确定性键一致、且 `state='active'` 的那一行计入覆盖** | 旧轮次遗留的 `active` 行不计入，否则跨轮次重复覆盖。宁可少算（少算 → 未覆盖 → 拒绝新增风险），不可多算 |
| 4 | **`ensure` 把保护数量对齐到已对清成交量**（可增可减），但**永不超过**该值 | 增：覆盖新到的成交；减：持仓减仓后保护必须跟着减，否则触发规则 3（保护过量）并可能导致多卖 |
| 5 | **`ensure` 不改已有保护的触发价** | 触发价只能由 `tighten` 改，且只许收紧；`ensure` 只管数量与状态 |
| 6 | **`Q0` 锁定 = 该持仓的入场侧订单都已离开 `new` / `open`，且没有未对清成交** | 契约 §6「`Q0` 在全部入场回报对账后锁定」。只看入场侧（与持仓同向的订单），退出单不参与判定 |
| 7 | **对账输入用结构端口 `TradeSqlPort`** | 契约 §1 规定 `src/trade` 是纯 TypeScript、不得 import `src/storage`；`LocalDatabase` 本身不暴露 T2 业务表的 SQL 能力，因此由主进程把已打开库的 SQL 端口注入。测试按仓库既有约定用 `SqliteDriver` + `migrateUp` 打开**同一个库文件**模拟「重启」（关闭 → 重新打开） |
| 8 | **对账报告里没有任何内部生成的时间戳或随机量** | 保证「同一份证据重放两次得到相同报告」可被逐字节断言 |
| 9 | **预算占用直接消费 `planEntry` 结果** | 契约要求不得重算数量或风险额：报告只取 `quantity` / `planned_risk` / `budget_breakdown.binding_constraint`，由调用方通过 `sizing_plans` 传入 |
| 10 | **保护管理器与对账模块共用同一个证据读取源**（`createSqlProtectionEvidence(port)`，无条数上限） | 两者算出的开仓轮次 `epoch` 必须一致，否则 `protection_id` 不同，对账会「找不到」管理器刚写的保护行。仓储层的 `list*` 有 1000 行硬上限且按时间**升序**截断（留下最旧的成交），成交多了会让轮次算错，因此证据不走仓储层的 `list*` |

> 本节是实现摘要。**这十条的正式裁决台账在 §10**（ArchBot 2026-12-07 逐条裁决），
> 契约侧对应条款为 PR #144 新增的 §7.1（保护单确定性标识与覆盖口径）与
> §7.2（未知状态的判定）。§7 与 §10 若有出入，以 §10 为准。

## 8. 测试清单（新增 24 条，全仓 249 条全绿）

`apps/desktop/test/trade-protection.test.mjs`（14 条）：

| 用例 | 断言要点 |
| :-- | :-- |
| SHA-256 标准向量 | `sha256Hex('')` / `sha256Hex('abc')` 与标准摘要一致 |
| 保护标识生成规则 | 等于 `sha256(mode\|account_id\|position_id\|kind\|epoch)[:32]`；同输入恒等；epoch / kind 变化即变化 |
| 开仓轮次可重建 | 4 笔成交回放出 `epoch = 2`、净敞口 1、方向 long、最新成交价 |
| **用例 1** | 3 张成交只覆盖 2 张 → `uncovered_quantity` 数值为 **1**、`reason_code = protection_unconfirmed`、新增风险被拒且返回 `uncovered_quantity = 1`、`unknown_state = false` |
| 未对清成交不计入 | 订单回报停在 `new` → 成交不计入覆盖，可覆盖成交量为 0 |
| **用例 2** | 崩溃在「成交已写库、保护尚未更新」→ 重启后 `max_uncovered = 3`、新增风险被拒（`protection_unconfirmed`）、**保护表仍为 0 行**（不重复建保护、不放大保护量） |
| **用例 4** | 同一份证据重放两次 → 同 id、库里 1 行、`state = active`、`confirmation_source = sandbox_sim` |
| 只按已成交量建保护 | 保护数量 = 实际成交量（不是委托量），缺口 0 |
| **用例 5** | 逐方向不等式表 18 组（每条正反用例）逐条断言 |
| **用例 5** | 拒绝放宽 → `applied = false`、原触发价不变；收紧 → 触发价上移并落库 |
| **用例 5** | trailing 锚点跨到反侧 → `rejected_wrong_side`、原锚点保留 |
| 状态机 | `none → pending → active`；`active → failed`；终态再迁移抛错 |
| 确认来源 | 恒为 `sandbox_sim` |
| 证据一致性 | 管理器写下的保护 id 与对账报告里的 id 相同，对账能认出它、缺口为 0 |

`apps/desktop/test/trade-recovery.test.mjs`（10 条）：

| 用例 | 断言要点 |
| :-- | :-- |
| **用例 3** | 重启前后报告 `deepStrictEqual`；持仓 / 净敞口 / 覆盖 / `Q0` 锁定 / 账本费用一致；预算占用直接等于 `planEntry` 的 `planned_risk` |
| **用例 3** | 恢复只读：订单 / 成交 / 持仓 / 保护 / 退出计划 / 账本 / 风险状态快照前后一致 |
| **用例 3** | 六条不变量逐条注入，每条都产生对应规则号的 `unknown_state_reconcile_required` |
| 正常中间态 | 部分成交待继续 + 保护 `pending` + 退出计划 `draft` → `unknown_state = false`，三个中间态标签都出现；退出计划不被改写 |
| 正常中间态 | `open` 订单尚无成交 → 不算未知，该订单 `reconciled = false` |
| **用例 4** | 同一份证据重放两次报告一致；订单 / 成交 / 持仓 / 保护 / 退出计划行数不增长 |
| **用例 6** | 对账干净、覆盖完整、无未知 → 新增风险被拒，原因码 **`risk_trading_disarmed`**；显式 `arm()` 后放行；再次重启后又回到 `armed = false` |
| **用例 6** | 未 arm 时 `reduce_risk` / `cancel` / `protection_maintenance` / `reconcile` 全部放行 |
| 原因码分工 | 干净未 arm → `risk_trading_disarmed`；覆盖不足（已 arm）→ `protection_unconfirmed`；不变量破坏（已 arm）→ `unknown_state_reconcile_required` |
| 命名空间隔离 | 另一个账户看不到本作用域的持仓 / 订单 / 账本 |

## 9. 取证

| 文件 | 内容 |
| :-- | :-- |
| `output/issue-40/typecheck.txt` | `npm run typecheck`（0 错误） |
| `output/issue-40/build.txt` | `npm run build` |
| `output/issue-40/npm-test.txt` | `npm test`：**249 tests / 249 pass / 0 fail / 0 skipped**；三个静态扫描各 0 违规 |
| `output/issue-40/scan-trade.txt` | `npm run scan:trade`：0 违规 |

环境备注：本机 `node` 需用 nvm 的 `v24.11.1`（`/opt/homebrew/bin/node` 25.2.1 的
`libsimdjson.29.dylib` 缺失，无法启动）。

## 10. 已裁决（ArchBot 2026-12-07）

> **裁决人 / 日期**：ArchBot，2026-12-07。
> **契约配套**：契约 PR #144（分支 `arch/t2-protection-contract`）把下列口径提升为
> 契约 §7.1（保护单确定性标识与覆盖口径）与 §7.2（未知状态的判定）。
> **合并顺序**：**#144（契约）→ #143（实现）**。
> 本节十条**全部已裁决，没有悬空项**；实现侧不得再自行改动这十条口径。

### 10.1 开仓轮次 `epoch` 由成交回放重建

- **读法 A（已裁决采用）**：`epoch` 由该持仓 `instId` 的成交按 `filled_at` 升序回放重建 ——
  净敞口「从 0 变为非 0」或「跨 0 翻转」各算一轮，从 1 开始，无持仓为 0。
  回放范围**按 `instId`**（同账户不同品种互不影响）；`ownership='external'` 的持仓
  **不参与**策略覆盖判定。
- **读法 B**：直接取 `positions.opened_at` 或审计事件里的 `opening/open` 次数。
- **裁决理由**：`position-book.ts` 反手翻仓时用 `...previous` 展开，`opened_at` 沿用旧值，
  本身**区分不出轮次**；审计事件的计数依赖事件是否写全，不是可复算的事实源。
  成交表是**可复算的事实源**，回放口径唯一。
- **依据**：契约 §7.1「开仓轮次 `epoch`」条；源码 `apps/desktop/src/trade/protection.ts:298`
  （`replayFills`）、`apps/desktop/src/trade/position-book.ts:149-158`（翻仓分支沿用旧
  `opened_at`）、`apps/desktop/src/trade/position-book.ts:104`（新仓才写 `opened_at`）。
- **若当初选 B 会差在**：翻仓一次后两种口径给出**不同的 `epoch`** → `protection_id`
  不同 → 新一轮的保护与旧轮次的保护各算各的；对账按另一口径找不到刚写的保护行 →
  报「未覆盖」→ 拒绝新增风险（本该可用的资金被白白锁住）；反向情形（旧轮次保护被
  当成新轮次的保护）会重复计入同一笔仓量。

### 10.2 覆盖按 `kind` 分别统计，以 `stop_loss` 判是否受保护

- **读法 A（已裁决采用）**：覆盖数量**按 `kind` 分别统计**，是否「受保护」以
  **`stop_loss` 口径**判定；`take_profit` / `trailing_stop` 不计入风险覆盖。
- **读法 B**：把三种保护的数量一并相加，作为该持仓的已覆盖量。
- **裁决理由**：止盈与移动止损**不是风险覆盖**：把它们计入会让**同一笔仓量被重复覆盖**
  （止损 3 张 + 止盈 3 张 = 覆盖 6 张，而仓位只有 3 张）。`trailing_stop` 是止损的细化，
  `stop_loss` 行缺失即视为未覆盖。
- **依据**：契约 §7.1「按 `kind` 分别统计」条；源码
  `apps/desktop/src/trade/protection.ts:485-500`（`assessProtection` 逐 `kind` 评估）、
  `apps/desktop/src/trade/recovery.ts:439`（`kind === 'stop_loss'` 汇总为持仓级覆盖）。
- **若当初选 B 会差在**：持仓 3 张、止损 3 张 + 止盈 3 张时，B 口径算出「覆盖 6 张」→
  `uncovered_quantity = max(0, 3 − 6) = 0` → **漏报**真实缺口；若止盈先于止损成交、
  止损尚未建立，B 口径还会把「已止盈离场」误判成「已受保护」，放过真正没有止损保护的仓位。

### 10.3 只认当前 `(position, kind, epoch)` 键且 `state='active'` 的那一行

- **读法 A（已裁决采用）**：只有与当前 `(position, kind, epoch)` 确定性键一致、且
  `state='active'` 的**那一行**计入覆盖；旧轮次遗留的 `active` 行**不计入**。
- **读法 B**：把该持仓该 `kind` 下所有 `active` 行一并计入覆盖。
- **裁决理由**：**宁可少算（少算 → 未覆盖 → 拒绝新增风险），不可多算**
  （多算 → 以为有保护 → 放过裸仓）。确定性键保证同一 `(position, kind, epoch)`
  只有一行，多算只能来自跨轮次的旧行。
- **依据**：契约 §7.1「只认当前轮次那一行」条；源码
  `apps/desktop/src/trade/protection.ts:489-492`（只取 `protection_id` 命中的那一行）。
- **若当初选 B 会差在**：旧轮次留了 2 张的 `active` 保护、当前轮次只建了 1 张时，
  B 口径算出「覆盖 3 张」→ 缺口被抹平 → **该拒的新增风险被放行**；A 口径算「覆盖 1 张、
  缺 2 张」→ 报 `protection_unconfirmed` 并拒绝新增风险。

### 10.4 `ensure` 把保护数量对齐到已对清成交量（可增可减，永不超过）

- **读法 A（已裁决采用）**：保护数量对齐到**已对清成交量**（可增可减），但
  **永不超过**该值。
- **读法 B**：只在成交增加时上调保护数量；成交减少（减仓）时保留原数量不动。
- **裁决理由**：减仓后保护必须跟着减，否则触发**规则 3（保护过量）**并**可能导致多卖**
  （源方案 §3.1.1「平仓或撤保护前后必须核对，不能多卖或反手」）。
  「永不超过」保证保护数量不会大于实际可保仓量。
- **依据**：契约 §7.1「`ensure` 的数量对齐」条；源码
  `apps/desktop/src/trade/protection.ts:783`（`coveredQuantity = filled`）、
  `apps/desktop/src/trade/recovery.ts:397`（规则 3 判定）。
- **若当初选 B 会差在**：持仓 3 张、保护覆盖 3 张，减仓 1 张后仓位变 2 张而保护仍是 3 张 →
  规则 3 触发 → 整个作用域被标 `unknown_state_reconcile_required` → 新增风险与降风险
  动作都要人工核对；且保护触发时会卖出 3 张而只剩 2 张可卖，**多卖 1 张**。

### 10.5 `ensure` 不改已有保护的触发价

- **读法 A（已裁决采用）**：`ensure` **不改**已有保护的触发价 —— 触发价只由 `tighten` 改，
  且只许收紧。
- **读法 B**：`ensure` 顺带把触发价更新成调用方传入的最新价。
- **裁决理由**：触发价的唯一合法变更路径是 `tighten`，而 `tighten` 受**逐方向收紧
  不等式**约束（契约 §7.1「只收紧不放宽」条）。若 `ensure` 也能改价，收紧约束就被
  绕过 —— 调用方传一个更松的价就能放宽保护。
- **依据**：契约 §7.1「`ensure` 的数量对齐」与「只收紧不放宽」条；源码
  `apps/desktop/src/trade/protection.ts:778-781`（已有保护沿用原 `trigger_price`）、
  `apps/desktop/src/trade/protection.ts:552`（`evaluateTightening` 收紧判定）。
- **若当初选 B 会差在**：多头止损原 95、调用方传 96 → 保护被**放宽**（离价更远），
  而 `tighten` 的不等式明确拒绝 `new_stop <= old_stop`；两种入口对同一动作给出相反结果，
  「只收紧」这条硬约束形同虚设，且放宽后的止损不再满足最大亏损口径。

### 10.6 `Q0` 锁定 = 入场侧订单都已离开 `new`/`open` 且无未对清成交

- **读法 A（已裁决采用）**：`q0_locked` = 该持仓**入场侧**订单都已离开 `new` / `open`，
  且该 `instId` 没有未对清成交。**退出单不参与判定**。
- **读法 B**：把该 `instId` 的**全部**订单（含退出单）都纳入判定，任一订单仍在
  `new` / `open` 就不算锁定。
- **裁决理由**：契约 §6「`Q0` 在**全部入场回报**对账后锁定」—— 锁的是入场，
  退出单挂在那儿不影响入场是否已经对账完；按 B 会让一个挂着减仓单的持仓永远显示
  「未锁定」，把已锁定的净可平数量永久标成不确定。
- **依据**：契约 §6（intent 状态机）与 §7.1（覆盖来源）；源码
  `apps/desktop/src/trade/recovery.ts:453-462`（`entrySide` 过滤 + `q0Locked` 计算）。
- **若当初选 B 会差在**：一个已完全成交入场、且挂着 reduce-only 减仓单的持仓 →
  `q0_locked = false` → 上层把「净可平数量尚未锁定」当成未对账完 → 反复触发对账、
  拒绝一切基于 `Q0` 的判断（含减仓额度计算），属于**误报**且会一直误报。

### 10.7 对账输入用结构端口 `TradeSqlPort`，不 import `LocalDatabase`

- **读法 A（已裁决采用）**：`src/trade` 用**结构端口**（如 `TradeSqlPort`）描述
  已打开的本机状态库，由主进程注入 SQL 能力；`src/trade` **不 import** `src/storage`。
- **读法 B**：在 `src/trade` 里直接 `import { LocalDatabase } from '../storage'`。
- **裁决理由**：契约 §1 规定 `src/trade` 是**纯 TypeScript**、不得 import 存储层 /
  主进程 / 渲染进程（`scripts/scan-trade-boundary.mjs` 静态锁定这条边界）。
  另外 `LocalDatabase` 本身**不暴露 T2 业务表的 SQL 能力**（只暴露 `data: LocalStore`
  与迁移 / 敏感值扫描接口），即便放开 import 也拿不到 `orders` / `fills` 的行。
- **依据**：契约 §1、§7.1「对账输入边界」条；源码
  `apps/desktop/src/trade/recovery.ts:218-224`（对账入口按端口读取）、
  `apps/desktop/src/trade/protection.ts:620`（`createSqlProtectionEvidence`）。
- **若当初选 B 会差在**：`scan:trade` 直接报「`src/trade` 只能 import 自身目录下的相对模块」
  违规 → **CI 静态扫描不绿，本票无法交付**；即使改扫描规则，领域层也会被拖上
  `node:sqlite` 与文件路径依赖，破坏「可无窗口单测」这条硬约束。

### 10.8 报告里无内部生成的时间戳或随机量

- **读法 A（已裁决采用）**：对账报告里**没有**任何内部生成的时间戳或随机量，
  报告是库状态的**纯函数**。
- **读法 B**：在报告里带上「本次对账时间」「恢复批次号」等运行时生成的字段。
- **裁决理由**：要能断言「**同一份证据重放两次得到相同对账报告**」，报告里就不能有
  随调用变化的量。证据（订单、成交、保护、账本）本身都带持久化时间戳，那些是**事实**，
  不算「内部生成」。
- **依据**：契约 §8「重启恢复：持仓、订单、保护、预算占用与停机锁必须与重启前一致」；
  源码 `apps/desktop/src/trade/recovery.ts:218`（`recoverAfterRestart` 无时钟 / 随机输入）、
  `apps/desktop/test/trade-recovery.test.mjs`（重启前后 `deepStrictEqual` 断言）。
- **若当初选 B 会差在**：两次对账的报告因时间戳不同而**永远不相等** → 幂等性无法断言，
  上层也无法区分「状态真的变了」与「只是又对账了一次」；恢复流程会把每次对账都当成
  一次状态变化来告警。

### 10.9 预算占用直接消费 `planEntry` 结果，不重算数量或风险额

- **读法 A（已裁决采用）**：对账报告里的计划风险占用**直接消费** #37 `planEntry` 的
  结果（`quantity` / `planned_risk` / `budget_breakdown.binding_constraint`），
  由调用方通过 `sizing_plans` 传入；本模块**不重算**数量或风险额，也**不改** `sizing.ts`。
- **读法 B**：对账侧按 `position.quantity × |触发价 − 均价|` 自己算一遍风险占用。
- **裁决理由**：#37 的 `per_unit_loss` 已经把**双边吃单费、止损滑点缓冲、永续资金费
  缓冲**折算进每订单单位的计划亏损（口径见 `output/issue-37/README.md` §10 十二条），
  对账侧再算一遍必然与尺寸口径不一致，且会绕过「六个上限取最小 + 向下取交易单位」
  这一整套裁决。
- **依据**：契约 §5（账户风险 E 与停机）与 §7.1；源码
  `apps/desktop/src/trade/recovery.ts:524-548`（只汇总传入的 `planned_risk`，不重算）。
- **若当初选 B 会差在**：同一笔入场在尺寸侧算出 `planned_risk = 4.99998000`
  （含费与滑点缓冲），对账侧按价差重算得 `3.00000000`（不含费与缓冲）→ 两者差
  `1.99998 USDT`；对账报出的预算占用与尺寸侧预留**对不上** → 风险预算既被低估
  （超卖）又被误判为不一致（无谓停机）。

### 10.10 管理器与对账共用同一证据读取源、且无条数上限

- **读法 A（已裁决采用）**：保护管理与恢复对账**共用同一个证据读取源**
  （`createSqlProtectionEvidence(port)`），且该读取**无条数上限**。
- **读法 B**：管理器走仓储层的 `list*`（`repository.ts`），对账走自己的无上限 SQL。
- **裁决理由**：这**不是风格选择，是正确性要求**。仓储层 `list*` 有 1000 行硬上限
  （`normalizeLimit` 截断），且按时间**升序**截断（留下**最旧**的成交）；成交多了，
  管理器看到的只是历史开头，算出的 `epoch` 与对账算出的**不同** → `protection_id`
  对不上 → 对账「认不出」管理器刚写的保护行 → 误报未覆盖 → 白白拒绝新增风险；
  更糟的情形是管理器把**旧轮次**的保护行原地改写，破坏那一轮的历史。
- **依据**：契约 §7.1「对账输入边界」条（明写「必须共用同一证据读取源，且该读取无条数
  上限」）；源码 `apps/desktop/src/trade/protection.ts:620`（共用源）、
  `apps/desktop/src/trade/protection.ts:917-931`（管理器按 `instId` 取证据）、
  `apps/desktop/src/trade/recovery.ts:224`（对账用同一个源）、
  `apps/desktop/src/trade/repository.ts:166-175` 与 `:388`（1000 行上限 + 升序截断）。
- **若当初选 B 会差在**：某品种成交累计超过 1000 行后，管理器算出的 `epoch` 落后于
  对账 → 两者写的 / 找的是**不同的 `protection_id`**；对账看到的保护永远是
  `none` → 报「未覆盖」→ 该持仓的新增风险被长期拒绝，而库里明明有一张有效保护。

### 10.11 已核验：多品种并存的回放按 `instId` 隔离

- **核验结论**：保护管理的成交回放**按 `position.instId` 过滤**
  （`protection.ts` 的 `readEvidence`），同账户内多品种并存时**互不污染**。
- **核验方式**：同一 `sandbox / acct_alpha` 作用域内先落 BTC-USDT 3 张、ETH-USDT 2 张
  两笔入场，再对两个持仓各调一次 `ensure`。
- **核验结果**：BTC 持仓得到 `epoch = 1`、保护数量 `3.00000000`、`state = active`、
  缺口 0；ETH 持仓得到 `epoch = 1`、保护数量 `2.00000000`、`state = active`、
  缺口 0；`protections` 表共 2 行，两行分别挂在 `pos-ord-btc` / `pos-ord-eth` 下，
  数量互不串。**结论：多品种并存时 `epoch` 与数量都不互相影响。**

### 10.12 已发现的边界（非阻塞遗留）

- **事实**：`readEvidence` 只按 `instId` 过滤成交，**没有**按 `ownership` 过滤。
- **当前不可达**：目前没有代码路径会产生**带成交**的 `external` 持仓 ——
  `external` 目前只是持仓归属类型（契约 §7 / 迁移 v3 的 `CHECK (ownership IN ('strategy','external'))`），
  本机没有任何路径写入带成交的外部仓位，所以这条过滤缺失暂时不可达，不影响本票。
- **跟进票（不在本 PR 改代码）**：#30 接交易所回报后会出现真实的外部仓位，
  **保护 / 覆盖判定必须按 `(instId, ownership)` 过滤外部仓位**，
  否则外部仓位的成交会混进策略仓的覆盖计算（`epoch` 算错、`protection_id` 对不上）。
  已记入 §11「未做与后续」的跟进项。

## 11. 未做与后续

- **不发任何订单**：`protection.ts` / `recovery.ts` 里没有 `submitOrder` /
  `cancelOrder` 调用点（仅在注释里声明其不存在）。交易所托管保护（OKX 回报确认）
  属于 T6 / T8 的范围。
- **不实现退出顺序**：退出计划只读；`+nR` 分批、移动止损上移与零头对账归 REQ-T2-17。
- **不实现自动恢复开仓**：本票只留闸门与 `armed = false` 状态 + 显式 `arm()`；
  arm 的持久化、跨日与停机锁联动归后续票。
- **未新增迁移**：`protections` / `exit_plans` / `ledger_entries` / `risk_state` 的
  现有列已够用（迁移 v3）。本次没有发现必须加列的缺口。
- **跟进票：保护 / 覆盖判定需按 `(instId, ownership)` 过滤外部仓位**。
  `readEvidence` 目前只按 `instId` 过滤成交、**未**按 `ownership` 过滤；当前不可达
  （没有代码路径会产生带成交的 `external` 持仓），但 #30 接交易所回报后会出现外部仓位，
  届时外部仓位的成交会混进策略仓的覆盖计算，导致 `epoch` 算错、`protection_id` 对不上。
  详见 §10.12。本 PR **不改代码**。
- 外部 / 手动仓位的归属与风险纳入归 REQ-T2-16；本票的逐持仓规则只对
  `ownership = 'strategy'` 的持仓判定（外部仓位的数量不来自本机成交）。
