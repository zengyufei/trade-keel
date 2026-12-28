# #74 实现契约 v1.3 —— 停机、人工急停与恢复对账（REQ-T8-04 / REQ-T8-05）

> 状态：**v1.3（定稿，替代 v1.2）** · 作者：ArchBot（系统架构） · 日期：2026-12-28
> 核对基线：`origin/main` = `587b2e8c`（#71 收口后）· v1.1 入档后 main = `aef6f586`（v1.2 入档前 main）· v1.2 入档后 main = `dd7bc4ed`（切片 `<BASE>`）· 本版入档前 main = `18d2201b`（#72 合入后）· 对象 `apps/desktop`
> 上游：PMBot #74 准入（`#74 comment 2026-12-27T13:01:20Z`）· 前置 #34 / #67 均 CLOSED · 与 #72 并行，均属 #224 前置
> v1.1 相对 v1 的变更：①§5 与 MH-11 的「renderer/preload 对 `managed` 0 命中」判据改为**基线感知**（收窄词元 + 基线既有 `auto_managed_label` 保持）；②MH-01/MH-07 并入未知证据路径观察点。
> v1.2 相对 v1.1 的变更（**补齐 §6 构造选项缺口**）：`LiveManagedHaltService` 构造选项追加 `database: TradeTransactionalPort`——旗标持久化必须调用既有 `writeRiskChanges(db, …)`（`account-risk-state.ts:27`），而 `TradeRepository` 的 `db` 为私有（`repository.ts:217-229`）且无公开取值口；该端口是**既有端口**、与 `TimeGateService` 先例一致，**不是新增端口/新增表**。另把 `halt_inputs` 四项取值口径写死（见 §4），避免实现自行推算。裁定 B1–B4、白名单、断言与顺序不变。
> v1.3 相对 v1.2 的变更（**解除 §10 集成 merge 与 §5/§8 MH-11 基线判据的内部冲突**）：§10 要求 #72 先合入后用 merge 把 main 并入本分支并重跑门禁，但 §5 复核判据与 MH-11 以切片基线 `<BASE>`（`dd7bc4ed`，早于 #72 合入）作 `git diff <BASE>..HEAD`，合入 main 后会把 #72 的 `src/storage/migrations.ts` 等计入本票 diff，MH-11 必红。v1.3 新增**合入后判据**：集成 merge 发生后，「本票某路径 0 diff」一律以 `git merge-base origin/main HEAD`（并入的 main 侧）为基线，且 `<BASE>` 须为其祖先；合入前 merge-base = `<BASE>`，判据与 v1.2 等价。其余口径、接口、断言、白名单不变。
> 本文件即本票**唯一实现契约**；冻结后任何口径变化出新版本（v1.4、v1.5…），不就地编辑本版。

---

## §1 依据与基线（架构侧只读核对，已核实）

| 编号 | 事实 | 证据（main 587b2e8c 实测） |
| :--- | :--- | :--- |
| F-1 | 日/周/回撤停机判定已是纯函数：`shanghaiRiskPeriods` 以 +08:00 锚点定日/周周期；`assessAccountHalt` 阈值 = 日 `min(日内开盘 E×1.5%, locked_r×3)`、周 `min(周开盘 E×3%, locked_r×6)`、回撤 `high_water×5%`，触发条件 `observed ≥ threshold`（含等号） | `src/trade/account-risk.ts:128-137`、`:139-171` |
| F-2 | 停机旗标存在性与拦截口径：`haltRejection` 把旗标映射为 `risk_daily_stop` / `risk_weekly_stop` / `risk_drawdown_stop`，未知值 → `unknown_state_reconcile_required`；`evaluateAccountRisk` 只拦 `increase_risk`，减仓/平仓/撤单不受影响 | `account-risk.ts:75-80`、`:82-109` |
| F-3 | 旗标持久化与审计：`risk_state.halt_flags`（列见迁移 v3）；`writeRiskChanges` 在单事务内 upsert `risk_state` + 每个变化一条 `config.change` / `risk_state`（`event_id='risk_state:<i>:<request_id>'`，`before/after` 含 `halt_flags`、日/周锚点）；`wasRiskChangeApplied` 按审计幂等 | `migrations.ts:299-318`；`src/trade/account-risk-state.ts:19`、`:27-52`；`repository.ts:869,893` |
| F-4 | 急停闸门与审计已存在（#67）：`LiveHaltControl` 的 `propose` 纯评估 + `commit` 审计后置；`disengage` 幂等；`reengage` fail-closed（`unknown_state_reconcile_required` / `protection_unconfirmed`）；服务层 `toggleHalt` 写 `host.toggle`（`event_id='host.toggle:<request_id>'`）或 `risk.reject`，同 `request_id` 幂等 | `src/trade/live-safety.ts:148-272`；`src/main/live-safety-service.ts:261-332`、`:284,307` |
| F-5 | 闸门判定：`evaluateRiskGate` 对非 `increase_risk` 动作恒放行；`increase_risk` 依次被 `unknown_state_reconcile_required` → `protection_unconfirmed` → `risk_trading_disarmed` → `risk_*_stop` 拦截；`TradingArmGate` 默认 disarmed，只有显式 `arm()` | `src/trade/recovery.ts:678-733`、`:749-774`、`:165-169` |
| F-6 | 恢复对账判据已存在：`isReconcileSuccess({level, has_reconcile_result})` = `level==='healthy' && has_reconcile_result===true`（只用于呈现，不作 arm 条件）；生命周期服务「先 disarm 再 IO」 | `src/trade/live-recovery.ts:46-58`；`src/main/live-recovery-service.ts:187-228` |
| F-7 | live 只读同步结论 `LiveSyncResult`：`status/consistent/unknown_state`、`new_risk_allowed:false`、`persisted:false`、`account_report.observed_at`；只读端口 `LiveReadOnlyQueryPort` 四类查询（含 `queryOrders`），类型上无写方法 | `src/trade/live-sync.ts:98-163`、`:202-220`、`:139-158` |
| F-8 | 回放侧「停机撤入场单、留保护单」规则已定义但**只在回放**：`cancelOpenEntriesForBlock` 只撤「非反向」订单（`isReduceSideForPosition`：订单方向 ≠ 该 instId 持仓的入场方向 ⇒ 视为减仓，保留） | `src/trade/strategy-a-v01.ts:684-711`（`cancelOpenEntriesForBlock`）、`:709` 附近；live 侧无对应实现 |
| F-9 | 交易所写通道端口存在但**无适配器**：`ExchangeTransport.submitOrder/cancelOrder`，`DisabledExchangeTransport` 一律抛 `trade_transport_disabled`（默认真值）；无任何真实端点字面量 | `src/trade/transport.ts:55-64`、`:131-139` |
| F-10 | 审计 `action` 六值白名单；扩展语义用 `payload.kind`，不新增 action（#67/#68 先例） | `docs/architecture/t2-execution-contract.md:268,283`；`issue-68-implementation-contract.md:26,71-76` |
| F-11 | 迁移统一来源，当前最高 v7；本票**不新增表**（旗标复用 `risk_state`，闸门为内存态） | `migrations.ts:483-519`；`LATEST_SCHEMA_VERSION` `:512-515` |
| F-12 | IPC 通道 13 条；测试基线 `npm test` **1177**（#71 冻结读数） | `src/main/ipc-manifest.ts:30`；`/tmp/archbot-71-gates.log` |
| F-13 | 领域层纪律：`src/trade/**` 禁 `node:*`/electron/网络/`process.env`，只允许同目录 import；金额/数量禁 `number`/`bigint`；`live-safety` 扫描器只扫 #67 三文件（本票新文件不在其扫描面，但必须过 `scan:trade`） | `scripts/scan-trade-boundary.mjs`；`scripts/scan-live-safety-boundary.mjs:1-30` |

---

## §2 范围与不做

**做**：托管停机/急停的**判定与对账件**——(i) 用既有 `assessAccountHalt` 产出日/周/回撤停机结论（含外部成交与 `+08:00` 边界）；(ii) 停机时「撤未成交入场单、留保护单」的纯规划与执行（经注入端口，无真实适配器）；(iii) 急停 → 对账 → 用户显式恢复的三段与恢复后旧信号/自动新仓的负向防护；(iv) 上述事件各一条 `config.change` / `host.toggle` / `risk.reject` 审计，先审计后提交、同 `request_id` 幂等。

**不做（硬边界）**：
1. **不定义「可启用/停用」用户入口与状态机**（归 #224）；本票不建启停入口、不改 `managed` 语义、不写 `enabled` 字段；
2. 不接真实 OKX / 不读真实凭证 / 不调用任何真实下单、撤单、改单、保护单写接口；不使用真实端点；执行只经**注入的测试替身或 `DisabledExchangeTransport`**；
3. 不建第二套 protection 判定：保护单只读一律复用 `LiveProtectionReport` / `LiveProtectionReadOnlyPort`（`live-safety.ts:63-126`）；不新增保护写入口；
4. 不新增 IPC 通道、UI、调度器/定时器、可写通道；不新增迁移/表；不新增 `audit_events.action`；不改既有扫描脚本与 `package.json`；
5. 不消费/不复制 `AutoOpenOwnerStore` 判定（#71 §6 前置条件照旧，冲突与 owner 判定归 #224）；
6. 不改 `docs/**`、`contracts/**`、根《交易系统技术实现方案.md》、`.env*` 与任何凭证文件。

---

## §3 四项裁定（B1–B4）与被否方案

**B1 停机判定真值源 → 判定谓词仍归 `account-risk.ts`（阈值唯一来源，0 diff），live 侧只新增「输入组装 + 决策」纯模块；无新表、无迁移。**
- 裁定：`assessAccountHalt` / `haltRejection` / `shanghaiRiskPeriods` **逐字节不改**；新模块 `src/trade/managed-halt.ts` 只做三件事：把 live 观测（持仓/委托/账户权益与外部成交盈亏，经既有 `StrategyRiskEvidencePort` 口径校验）组装成 `HaltAssessmentInput`、调用 `assessAccountHalt`、产出可断言的决策与撤单计划。旗标持久化复用 `risk_state` + `writeRiskChanges`（F-3）。
- 被否 **扩展 `account-risk.ts` 内加 live 组装函数**：该模块是零 IO 纯函数层（F-13），塞入观测校验与订单分类会把两种职责混在一起；且 `account-risk.ts` 已 199 行、被 A/B 入口与回放共用，改动风险面最大。
- 被否 **新模块自带阈值**：会产生第二套日/周/回撤阈值，违反「一处定义」（与 #71 §6 同纪律）。代价：新模块只多一层组装，无新数值常量。

**B2 恢复对账输入面 → 复用 `LiveSyncResult` + `LiveHealth` 的两个呈现字段 + `LiveProtectionReport`；不新增只读端口。**
- 恢复判据 = `isReconcileSuccess({level, has_reconcile_result})`（F-6）∧ 保护 `status==='confirmed'` ∧ `LiveHaltControl.propose(reengage)` 通过 ∧ 停机旗标重评估为 `none`。
- 撤单所需委托集合：直接调用注入的既有 `LiveReadOnlyQueryPort.queryOrders`（F-7，只读、类型无写方法），不新增「托管对账端口」。
- 被否 **新增 `managed:reconcile` 端口/通道**：与 #66/#68 已有健康与同步结论重复，且新增端口就要新增装配与断言面。代价：恢复判据分散在两条既有来源（health + sync），契约把组合顺序写死以免歧义。

**B3 审计动作与幂等粒度 → 复用 `host.toggle` / `config.change` / `risk.reject`，不新增 action；幂等键 = `(request_id, action, entity_type)`。**
- 映射见 §7：闸门切换 → `host.toggle`（`trading_arm_gate`）；旗标变化 → 既有 `config.change` / `risk_state`（由 `writeRiskChanges` 写，不重复）；撤单结果 → `config.change` / `managed_halt`；未知证据拒绝 → `risk.reject` / `managed_halt`；对账结论 → `config.change` / `live_reconcile`（既有 #67 口径）。
- 被否 **新增 `managed_halt.*` action**：违反六值白名单（F-10），#39 审计口径多一条未验收路径。被否 **按「每订单」写审计**：N 条撤单会产生 N 条事件，重放语义与「同 request_id 一条」冲突；改为一条事件 + 计数。

**B4 白名单与门禁 → 复用既有十三项；不新增/不改扫描；单一真值源与只读守卫放进新测试。**
- 静态守卫（新测试内）：`assessAccountHalt`/阈值常量在 `src/trade` 只允许 `account-risk.ts` 定义（新模块 0 处阈值字面量）；`managed-halt` 新模块 0 处 `live-safety` 保护判定复制；`src/renderer`/`src/preload` 0 命中。

---

## §4 口径（本票必须成立的语义）

- **决策三态**：`none`（旗标 `none` 且无变化）/ `stop`（重评估产出新旗标变化）/ `unknown`（观测缺失、不可解析或跨 scope → fail-closed，等同「需对账」）。
- **`halt_inputs` 取值口径（写死，不自行推算）**：`adjusted_equity` ← `queryAccountReport` 的 `total_equity`；日/周 `net_pnl` ← `verifyAccountRiskObservation` 校验后的值（含 `ownership='external'` 盈亏）；`locked_r` ← `evidence.lockedRisk(scope)`；`high_water` ← `risk_state` 行既有值；任一缺失/不可解析 → `evidence_available=false` → 决策 `unknown`。旗标持久化经注入的 `database: TradeTransactionalPort` 调既有 `writeRiskChanges(db, scope, …)`（`TradeRepository` 无公开 `db` 取值口，`repository.ts:217-229`；不得用类型转换越权读私有成员）。
- **停机触发顺序（fail-closed）**：①先 `disarm`（同步、零 IO）；②落旗标（`writeRiskChanges`，单事务）；③撤入场单计划执行；④写审计。任何一步异常不得让闸门回到 armed。
- **撤单计划（纯函数）**：输入 = 只读委托集合 + 持仓集合；
  - 活动委托 = `state ∈ {new, open, partially_filled}`；
  - **保留**「减仓侧」委托：订单方向 ≠ 同 `instId` 未平仓持仓的入场方向（入场方向 = 多头 `buy`、空头 `sell`，与回放 F-8 同规则）；
  - **其余活动委托一律列入撤单目标**（含无持仓的裸入场单）；
  - **保护单不在委托集合内，永不参与撤单**：保护单只从 `LiveProtectionReport` 只读读取，端口类型上无写方法（F-4/#67）；断言「保护单计数不变、保护端口写调用 0」。
- **撤单执行**：经注入的 `ExchangeTransport`（F-9）。仅当 `transport.writable === true` 才调用 `cancelOrder({exchange_order_id: target.entity_id})`；`writable === false` / `DisabledExchangeTransport` → **零调用**、`cancel_status='unconfirmed'`，不声称「入场单归零」。执行后**重新查询**委托集合，按计数给 `cancel_status`：`confirmed`（目标全部消失且再查无活动入场单）/ `partial`（有失败）/ `unconfirmed`（未能执行）。失败单逐条只记计数，不重试放大、不放宽闸门。
- **恢复（用户显式，三段可单独断言）**：①急停（`disengage`，复用 #67 `toggleHalt`，已 disarmed 时 `changed:false` 零审计）；②对账（`isReconcileSuccess` + 保护 confirmed + 旗标重评估 `none`）；③用户显式 `reengage`（`LiveHaltControl.propose` 通过才 `commit`）。对账结论**永不自动 arm**；进程重启默认 disarmed。
- **恢复后防护（负向必须存在）**：`resume` 返回 `watermark` = 恢复请求 `occurred_at`；纯函数 `isSignalEligibleAfterResume(received_at, watermark)` 仅在 `received_at > watermark`（严格大于、可解析）时为真，其余（≤、不可解析、未知）一律 `false`。`resume` 不创建任何 order / intent / position / fill；不补发离线旧信号。
- **停机/急停期间**：`evaluateRiskGate` 对 `reduce_risk` / `cancel` / `protection_maintenance` / `reconcile` 恒放行（F-5），本票断言减仓/平仓/撤单仍可用；`increase_risk` 一律拒（含旗标 `risk_*_stop`）。
- **未知证据**：观测快照缺失/过期/跨 scope → 决策 `unknown`：disarm、写 `risk.reject`（`reason_code='unknown_state_reconcile_required'`）、**不撤单**（无法区分入场/减仓）、不声称任何计数；重试不得放宽（重试仍按同一判据重算）。
- **并发**：「读观测（可 await）」与「决策 + 落库 + commit」不得跨异步边界混合——决策与审计、commit 必须在同一**同步临界区**内完成；临界区开始前用作用域内状态版本号（内存单调整数）校验，若期间发生过任何 halt/resume 事件则放弃本次并返回稳定原因，不产生第二次恢复。
- **幂等**：同一 `request_id` 重放返回首次结论与 `event_id`，不重复落库、不重复撤单。

---

## §5 写入白名单与复核判据

**允许的文件面**（新增 3 个 + 改写 1 个 + 证据目录）：
1. `apps/desktop/src/trade/managed-halt.ts`（新，纯函数：决策、撤单计划、恢复资格、水印判定）；
2. `apps/desktop/src/main/live-managed-halt-service.ts`（新，主进程编排：读观测、撤单执行、审计、临界区）；
3. `apps/desktop/src/trade/index.ts`（只追加导出）；
4. `apps/desktop/test/trade-issue-74-managed-halt.test.mjs`（新）；
5. `output/issue-74/**`（证据：README、断言矩阵、十三门禁日志）。

**禁区（0 diff）**：`src/renderer/**`、`src/preload/**`、既有 `test/**`（除新文件）、`apps/desktop/scripts/**`、`package.json`、`src/storage/**`（含 `migrations.ts`，**无迁移**）、`docs/**`、`contracts/**`、`src/trade/live-safety.ts`、`src/main/live-safety-service.ts`、`src/trade/recovery.ts`、`src/trade/account-risk*.ts`、`src/trade/live-sync.ts`、`src/trade/live-recovery*.ts`、`src/main/live-recovery*.ts`、`src/trade/auto-open-owner.ts`、`.env*` 与任何凭证文件。

**复核判据**（以**切片基线** `<BASE>` 表达：`<BASE>` = 本契约入档后、派单时的 `origin/main`）：
- `git diff --name-status <BASE>..HEAD` 只出现上述 5 类路径；
- `git diff --stat <BASE>..HEAD -- apps/desktop/src/renderer apps/desktop/src/preload apps/desktop/scripts apps/desktop/package.json apps/desktop/src/storage` 为空；
- `git grep -n -E '\b(0\.05|0\.015|0\.03|1\.5|0\.329|35\.7|31\.4|67\.1)\b' apps/desktop/src/trade/managed-halt.ts` = 0（阈值/权重字面量零出现）；`assessAccountHalt` / `haltRejection` 只从 `./account-risk` 导入并调用（不复制阈值）；
- `git grep -n -E 'managed_halt|managed_config|managed_confirmation' apps/desktop/src/renderer apps/desktop/src/preload` = 0；`git diff <BASE>..HEAD -- apps/desktop/src/renderer apps/desktop/src/preload` 为空。**基线既有 1 处含 `managed` 的文本**（`renderer.ts:270` 的 `auto_managed_label`，属既有「自动管理」展示标签）不在本约束内、不得因本票改动或删除；判据按词元收窄，不按裸 `managed` 判。
- **合入后判据（v1.3）**：§10 的集成 merge（把含先合入票改动的 `origin/main` merge 进本分支）发生后，`git diff <BASE>..HEAD` 会把 main 侧已合入的其它票改动计入本票 diff，不再用于「本票某路径 0 diff」判定。届时上述所有「相对基线 0 diff」判据（本 § 复核判据、§8 MH-11）一律改以 `M = git merge-base origin/main HEAD`（即并入的 main 侧父提交）为基线：`git diff M..HEAD -- <同一禁止路径>` 必须为空，且须断言 `<BASE>` 是 `M` 的祖先（`git merge-base --is-ancestor <BASE> M` 退出码 0），以证明范围未越过切片基线之前的 main 历史。合入前 `M = <BASE>`，两种写法等价。禁止改用 `git diff origin/main..HEAD` 直接比较（main 之后若再有他人提交会把不属于本票的差异计入，产生假红）。

---

## §6 接口与错误语义

```ts
// apps/desktop/src/trade/managed-halt.ts（纯函数，零 IO；只 import 同目录相对模块）
export type ManagedHaltStatus = 'none' | 'stop' | 'unknown';
export type ManagedCancelStatus = 'confirmed' | 'partial' | 'unconfirmed';
export interface ManagedCancelTarget { readonly entity_id: string; readonly client_order_id: string; readonly instId: string; }
export interface ManagedHaltDecision {
  readonly status: ManagedHaltStatus;
  readonly halt_flags: HaltFlags;
  readonly changes: readonly HaltChange[];                 // 复用 account-risk 类型
  readonly cancel_targets: readonly ManagedCancelTarget[];
  readonly kept_reduce_orders: number;
  readonly reason_code: RecoveryGateReasonCode | null;     // 复用既有码，不新增
}
export function planEntryCancellations(
  orders: readonly LiveOrder[], positions: readonly LivePosition[]): readonly ManagedCancelTarget[];
export function evaluateManagedHalt(input: {
  readonly at: string;
  /** 由组装层从上文 F-1 的既有输入构造；本模块内部调用 `assessAccountHalt`，不自带阈值。 */
  readonly halt_inputs: Omit<HaltAssessmentInput, 'at'>;
  readonly orders: readonly LiveOrder[]; readonly positions: readonly LivePosition[];
  readonly evidence_available: boolean;
}): ManagedHaltDecision;
export function isSignalEligibleAfterResume(received_at: string, watermark: string): boolean;

// apps/desktop/src/main/live-managed-halt-service.ts（主进程编排；零 IPC、零 UI、零定时器）
export class LiveManagedHaltService {
  constructor(options: {
    readonly repository: TradeRepository;                    // scope 绑定 live（审计/读）
    readonly database: TradeTransactionalPort;                // 既有端口：旗标持久化 writeRiskChanges(db, …)
    readonly gate: TradingArmGate;                            // 装配层缓存同一实例
    readonly halt: LiveHaltControl;                           // #67 既有类
    readonly ordersPort: LiveReadOnlyQueryPort;               // 既有只读端口
    readonly protectionPort: LiveProtectionReadOnlyPort;      // 既有只读端口
    readonly transport: ExchangeTransport;                    // 注入；默认 DisabledExchangeTransport
    readonly evidence: StrategyRiskEvidencePort;              // 既有 #34 观测端口
    readonly health: () => { readonly level: string; readonly has_reconcile_result: boolean } | null;
    readonly now: () => string;
  });
  applyHalt(input: ManagedHaltContext): Promise<ManagedHaltOutcome>;   // 停机/急停判定 + 撤单 + 审计
  resume(input: ManagedResumeContext): ManagedResumeOutcome;            // 显式恢复（闸门判定同步完成）
}
```

**错误语义**：**不新增** `TradeError` 稳定码与 `reason_code`。拒绝复用既有：`unknown_state_reconcile_required`（证据未知/对账未通过）、`protection_unconfirmed`、`risk_trading_disarmed`、`risk_daily_stop` / `risk_weekly_stop` / `risk_drawdown_stop`；撤销道不可用 → 返回 `cancel_status:'unconfirmed'`（不抛、不包装 `ipc_internal`、不伪造成功）。`actor` / `request_id` 沿用 `CONTEXT_IDENTIFIER`（`live-safety-service.ts:56`）。

---

## §7 审计口径（复用三动作，不新增 action）

| 事件 | action | entity_type | event_id | before / after | payload（`kind` 固定） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 闸门 armed→false | `host.toggle` | `trading_arm_gate` | `host.toggle:<request_id>` | `{armed:true}` → `{armed:false}` | `{kind:'managed_halt', trigger:'daily_stop'|'weekly_stop'|'drawdown_stop'|'manual_estop'}` |
| 闸门 armed→true（显式恢复） | `host.toggle` | `trading_arm_gate` | `host.toggle:<request_id>` | `{armed:false}` → `{armed:true}` | `{kind:'manual_resume', watermark:'…'}` |
| 旗标变化 | `config.change` | `risk_state` | `risk_state:<i>:<request_id>` | 既有 `writeRiskChanges` 格式 | 既有格式 |
| 撤单结果 | `config.change` | `managed_halt` | `config.change:managed_halt:<request_id>` | `null` → `{cancel_status}` | `{kind:'managed_halt_cancel', cancel_status, cancelled_count, kept_count, pending_count}` |
| 未知证据拒绝 | `risk.reject` | `managed_halt` | `risk.reject:managed_halt:<request_id>` | `null` → `null` | `{kind:'managed_halt_unknown'}` |
| 对账结论 | `config.change` | `live_reconcile` | `config.change:reconcile:<request_id>` | `{status:null}` → `{status}` | `{kind:'managed_reconcile', status}` |

- 幂等：`findAuditEventByRequest(scope, request_id, action, entity_type)`；同 `request_id` 重放返回首次 `event_id`，不写第二条。
- 脱敏：`entity_id` = `<mode>:<account_masked>`（复用 `live-health-view.ts` 掩码），payload 只含计数与状态，不含账户明文、凭证键名/值、价格与数量。
- 顺序：`disarm` 先于一切 IO；旗标与审计同事务；审计失败 → 事务回滚、闸门保持关闭并整体重抛（不回滚 disarm）。
- **科目划分（本版写死）**：`resume` 路径只写 `host.toggle`（`kind='manual_resume'`），**resume 被拒时零审计**（MH-05 字面成立）；`config.change`/`live_reconcile` 行只由**对账执行步骤**写（复用 #67 `LiveSafetyService.recordReconcile` 既有口径），**不得由 resume 内部触发**；本票不新增对账入口。MH-07 的「对账结论恰一条」按「对账执行一次 → 一条」判，resume 拒绝用例不计入。

---

## §8 断言清单（MH-01…MH-11，可观察、全自动化）

| 编号 | 断言 | 观察点 |
| :--- | :--- | :--- |
| MH-01 | 日/周/回撤边界（`+08:00` 锚点）：跨日/跨周重置后启动；观测恰等于阈值 → 触发（含等号）；低于阈值 → `none`；外部成交（`ownership='external'` 的盈亏）计入 `net_pnl`；`unknown` 证据 → 决策 `status='unknown'`：disarm、**不撤单**（`cancel_targets` 空且撤单端口 0 调用）、恰一条 `risk.reject`/`managed_halt` 审计（`reason_code='unknown_state_reconcile_required'`） | 决策返回 + 旗标 + 端口调用 + 审计 |
| MH-02 | 停机撤单：活动入场单全部进入目标并撤掉；反向（减仓侧）活动单保留；撤后重查活动入场单计数 = 0；保护端口 `write_calls = 0`、保护单计数不变；同 `request_id` 重放不再撤、不写第二条审计 | 计数 + 端口统计 + 审计数 |
| MH-03 | 无写通道：注入 `DisabledExchangeTransport`（或 `writable:false`）→ 写调用 0、`cancel_status='unconfirmed'`、审计计数 `cancelled 0 / pending N`；不得声称归零、闸门保持关闭 | 端口调用 + 审计 |
| MH-04 | 急停三段之①：`disengage` → armed false、恰一条 `host.toggle`（`trigger='manual_estop'`）；已 disarmed 再急停 → `changed:false`、零新审计 | 审计 + 闸门 |
| MH-05 | 三段之②③：对账未通过（health 非 healthy / 保护 unconfirmed / 旗标未清）→ `resume` 拒绝、零新审计、armed 不变；对账通过后显式 `resume` → armed true、恰一条 `host.toggle`（`kind='manual_resume'`）；**任何对账结果都不自动 arm** | 审计 + 闸门 |
| MH-06 | 恢复后负向：`isSignalEligibleAfterResume` 对 `received_at ≤ watermark`（含**相等**）一律 `false`；对 `> watermark` 为 `true`；不可解析 → `false`；`resume` 后 order/intent/position/fill 计数零变化 | 函数表 + 表计数 |
| MH-07 | 审计完整性：停机/撤单/恢复/对账/**未知证据拒绝（`risk.reject`/`managed_halt`）**各恰一条（字段逐项、`payload.kind` 正确）；`entity_id` 含掩码，`entity_id`/`before_state`/`after_state`/`payload` 四列文本无账户明文与凭证键名（`audit_events.account_id` 为库表固有 scope 列，排除）；同 `request_id` 幂等 | 审计行 + 文本扫描 |
| MH-08 | 审计失败：注入 append 失败 → 事务回滚（旗标不变）、armed 保持 false、整体重抛；无半条记录 | 行数 + 闸门 |
| MH-09 | 停机/急停状态下减仓/平仓/撤单仍可用：`evaluateRiskGate` 对非 `increase_risk` 恒 `allowed:true`（沙盘手工路径实测，不停机/急停后各自复跑） | 决策 + 手工路径 |
| MH-10 | 恢复过程中再次停机/急停：临界区唯一 → 回关闭态、**不产生第二次恢复**（arm 次数 ≤ 1）、不产生双份 `host.toggle` | 审计计数 + armed |
| MH-11 | 边界：无新表/迁移（`git diff M..HEAD -- src/storage` 空，`M = git merge-base origin/main HEAD`，合入前 `M = <BASE>`、合入后须断言 `<BASE>` 为 `M` 祖先，见 §5「合入后判据」）、无新 action、IPC 仍 13 通道且无 `managed_halt` 类通道、`managed_halt` / `managed_config` / `managed_confirmation` 在 `src/renderer`/`preload` 0 命中且这两目录 0 diff（基线既有 `renderer.ts:270 auto_managed_label` 保持，不按裸 `managed` 判）、`scan:credential/live/safety/compat/health/trade/ipc/storage` 全 0 | 门禁 + 静态断言 |

**说明**：MH-02/MH-03 的撤单执行以测试替身 `ExchangeTransport`（记录调用的假可写通道）与 `DisabledExchangeTransport` 两种注入实测，**零真实网络**；MH-09 复用既有沙盘手工路径，不新增产品接口。

---

## §9 门禁与证据

**十三项门禁全绿（真实退出码，禁管道吞码）**：
`npm run typecheck` · `npm test` · `npm run scan:credential` · `npm run scan:live` · `npm run scan:safety` · `npm run scan:compat` · `npm run scan:health` · `npm run evidence:marker` · `npm run drill:live-health` · `npm run drill:live-safety` · `npm run scan:recovery` · `npm run drill:recovery` · `npm run build`。

**不新增脚本**；MH-11 静态守卫随 `npm test` 生效。**证据**：`output/issue-74/README.md`（现状引用 + MH 映射）、断言矩阵、十三门禁日志（真实计数，基线 1177，不写死）。证据不含账户明文与凭证值。

---

## §10 分流、顺序、回交

- **单切片 → BackendBot**（非界面）。分支从**切片基线** `<BASE>`（= 本契约入档后的 `origin/main`）起，命名 `zengyufei/trade-keel-74-managed-halt`。
- **与 #72 并行**：文件面不重叠（本票不改迁移、不改 `main/live-safety-service.ts`）；共享仅 `apps/desktop/src/trade/index.ts`（只追加导出）。若 #72 先合入，本票用 merge 把 main 并入分支（禁 rebase/amend/squash），解决 index.ts 追加冲突后重跑门禁；并入后「本票某路径 0 diff」的判据按 §5「合入后判据」改用 `M = git merge-base origin/main HEAD`。
- 流程：实现 + 自跑十三门禁 → 回交 head/tree/父链/提交数/门禁读数 → **ArchBot 复核冻结** → **ReviewBot 独立复核**（MH-01…MH-11，含撤单替身与保护零写）→ **PMBot 推送/PR/全量复跑/请 owner 授权** → merge commit 合入 → 删远端分支。
- 若断言要求真实交易所写或新增表/端口：**停并回报**（§2），不自行扩范围；我出新版本或另开票。

---

## §11 迁移与回滚

- **无迁移**：旗标复用 `risk_state`（F-3），闸门为内存态；`LATEST_SCHEMA_VERSION` 仍为 7。若实现中发现需要新列/新表 → 属契约变更，**停并回报**。
- 回滚 = revert 本票提交（仅两个新模块 + index 导出 + 测试与证据）；产品行为回到「live 只读」基线，零数据残留。
- 兼容：既有 #67 急停/解除、#68 生命周期服务、#66 健康呈现均 0 diff；`host.toggle` / `config.change` 语义按 `payload.kind` 扩容（`managed_halt` / `manual_resume`），不改表、不改枚举。

---

## §12 待决与已知限制

- **Q-74-1（待 owner/PM）**：「失联/断线本身」是否等同于停机在此票未裁定；本票只处理「停机判定与撤单」，断线事件源归 #233（其前置含本票）。若 owner 要求断线即停机，属 #233 口径。
- **Q-74-2（待 owner）**：撤单执行是否需要真实写适配器；当前只有 `DisabledExchangeTransport`（F-9），`confirm` 只能在测试替身上成立。真实适配器属 owner 授权后项，本票不建。
- **L-74-1（未验证/不在本票）**：真实 OKX 适配器、凭证、Electron 实窗口目视；`#224` 启停入口/状态机/界面；`#73`/`#79` 保护单交易所确认（本票只保留「停机时保护单不动」）。
- **L-74-2**：`managed-halt.ts` 的撤单分类复用回放规则（F-8），但 live 侧**重新实现**以保持纯函数边界；两者语义一致性由 MH-02 断言钉住，不共享代码。
- **L-74-3**：恢复后的「不补发旧信号」以纯函数判据 + 计数零断言闭合；真正把判据接入入场路径属 #224。

---

## §13 版本与冻结

- 本文件为 **v1.3** 定稿，冻结后公布：行数、字节数、sha256（在定稿字节上计算；公布后不再编辑，修订出新版本号）。
- 版本历史：v1（B1 既有 `assessAccountHalt` 为唯一阈值源 + 新纯模块组装（无迁移）；B2 复用 `LiveSyncResult`/`LiveHealth`/`LiveProtectionReport` + 既有只读 `queryOrders`；B3 复用 `host.toggle`/`config.change`/`risk.reject`；B4 复用十三门禁；MH-01…MH-11）→ v1.1（§5 与 MH-11 判据收窄；MH-01/MH-07 并入未知证据路径观察点）→ v1.2（§6 构造选项追加 `database: TradeTransactionalPort`（既有端口，供 `writeRiskChanges`）；§4 写死 `halt_inputs` 四项取值口径，禁类型转换越权读私有成员；§7 写死对账审计与 resume 零审计的科目划分（原裁定文本正式入契约）；其余不变）→ v1.3（本版：§5 新增「合入后判据」——集成 merge 后「本票某路径 0 diff」改以 `M = git merge-base origin/main HEAD` 为基线并断言 `<BASE>` 为 `M` 祖先；§8 MH-11 同步改用 `M`；解除 §10 集成 merge 与 MH-11 硬编码 `<BASE>` 的内部冲突；其余不变）。
- 版本号规则：v1.4、v1.5… 每次口径变化出一版；实现者遇未覆盖冲突必须**停并回报**，不得自行解释。
