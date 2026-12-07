# #40 部分成交保护与重启恢复闭环（REQ-T2-09 + REQ-T2-15）— 交付说明与取证

> 票号：#40　实施：FrontendBot 角色（`apps/desktop/**`）
> 源方案：`交易策略与产品方案.md` §3.1.1（保护与对账 / 分批与退出顺序 / 暂停与人工接管）
> 实现契约：`docs/architecture/t2-execution-contract.md` §6、§7、§8、§9.2、§9.2.1、§9.2.2
> 尺寸口径基线：`output/issue-37/README.md` §10「已裁决（ArchBot 2026-12-07）」十二条
> 状态：**实现与单测完成；`typecheck` / `build` / `npm test` / `scan:trade` 全绿；PR 未合并。**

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

## 4. 未知规则表（契约 §9.2 `unknown_state_reconcile_required`）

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

## 5. 保护只收紧的逐方向不等式表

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

## 7. 实现口径与取舍（供复核）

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

## 10. 未做与后续

- **不发任何订单**：`protection.ts` / `recovery.ts` 里没有 `submitOrder` /
  `cancelOrder` 调用点（仅在注释里声明其不存在）。交易所托管保护（OKX 回报确认）
  属于 T6 / T8 的范围。
- **不实现退出顺序**：退出计划只读；`+nR` 分批、移动止损上移与零头对账归 REQ-T2-17。
- **不实现自动恢复开仓**：本票只留闸门与 `armed = false` 状态 + 显式 `arm()`；
  arm 的持久化、跨日与停机锁联动归后续票。
- **未新增迁移**：`protections` / `exit_plans` / `ledger_entries` / `risk_state` 的
  现有列已够用（迁移 v3）。本次没有发现必须加列的缺口。
- 外部 / 手动仓位的归属与风险纳入归 REQ-T2-16；本票的逐持仓规则只对
  `ownership = 'strategy'` 的持仓判定（外部仓位的数量不来自本机成交）。
