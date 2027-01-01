# #261 实现契约 v1 —— 预算参数配置入口与预算重算 `config.change` 审计接线（#39 缺口 G8 承接）

> 状态：**v1（定稿）** · 作者：ArchBot（系统架构） · 日期：2027-01-01
> 核对基线：`origin/main` = `906e0f9cadaecffcdd3663917de726543a120211`（tree `9ddf26ab5bd823239f031ba5a6358ee1248e2d52`）· 对象 `apps/desktop`
> 上游：#261 准入（`#261 comment 8272178977`）· owner 2027-01-01 入口形态裁定 = **甲（主进程服务入口，不做界面；与 #224 同形）**（item 402 event `e5595`）· 前置 #31（REQ-T2-03）、#39 G4（审计单一规则源）、#72、#224 均已落地
> 注记：本票**只清 #39 G8 承接**（预算参数重算 `config.change` 接线），**不重开 #39**（#39 已于 2026-12-31 关闭）；#39 其余缺口（G1–G7、G9、G10）不在本票范围。
> 本文件即本票**唯一实现契约**；冻结后任何口径变化出新版本（v1.1、v1.2…），不就地编辑本版。

---

## §1 目标与范围

在既有 #31 预算账本（`CapitalBudgetBook`）与 #39 审计体系之上，定义**预算参数配置入口**：经真实主进程入口把底牌比例 `r` / 初始本金 `T0` 的变更落到 `CapitalBudgetBook.configure(...)` 触发重算，并把 `toBudgetConfigAuditEvent` 产出的 `config.change` 经 `TradeRepository.appendAuditEvent` 真实落库；参数未实际变化不写审计；同 `request_id` 幂等；审计写失败状态不变并抛出；非法入参 fail-closed 零写。

本票交付：
1. 主进程服务 `apps/desktop/src/main/capital-budget-config-service.ts`：`CapitalBudgetConfigService`（写入入口 `configure(scope, input)`；只读观察面 `snapshot(scope)` / `history()`）。
2. 领域层最小追加：`CapitalBudgetBook.clone()`（`apps/desktop/src/trade/capital-budget.ts`，**只追加方法，不动任何既有行**）——供入口在候选副本上预演，审计写失败原账本零触碰。
3. 验收断言 BC-01…BC-14（14 条）与证据包 `output/issue-261/**`。

**不做**：IPC / preload / renderer / 界面（将来要做另开票，走 DesignBot 界面契约 + ADR-0009 三件套）；新表 / 新列 / 新迁移；新审计 action / 新 `entity_type` / 新 `reason_code`；改 `capital-budget.ts` 的公式 / 阈值 / 常量 / 既有校验 / 既有错误码 / 既有方法；写 `risk_state` 或任何业务表；实盘 / 交易所写请求 / 真实凭证；覆盖 #39 其他缺口；重开 #39。

---

## §2 硬边界（owner 准入裁定，不得放宽）

1. **入口形态 = 甲「主进程服务入口，不做界面」**：不新增 IPC 通道；`apps/desktop/src/main/ipc-manifest.ts`、`apps/desktop/src/main/host-ipc.ts`、`apps/desktop/src/preload/**`、`apps/desktop/src/renderer/**` **零 diff**；IPC 仍 13 通道（既有 `test/ipc-manifest.test.mjs` 不得回归）。入口只在主进程领域/服务层可达（测试直接构造），不预留通道名、不设计「界面稍后接」的可变接口。
2. **不改 `capital-budget.ts` 的公式 / 阈值 / 常量 / 既有校验与错误码**：仅允许**追加** `CapitalBudgetBook.clone()` 一个方法；`DEFAULT_SANDBOX_INITIAL_CAPITAL='1000'`、`RESERVE_RATIO_MIN='0'`、`RESERVE_RATIO_MAX='0.329'`、`BUDGET_BASE_WEIGHTS`、`computeCapitalBase` / `allocateBudget` / `assertReserveRatio` / `configure` / `toBudgetConfigAuditEvent` 的既有行不得改动。
3. **审计不新增 action**：只写既有六值之一 `config.change`；`entity_type='config'`、`entity_id='capital_budget'` 沿用 `toBudgetConfigAuditEvent` 既有输出，不改；`reason_code` 恒 `null`；不新增表 / 列 / 迁移（`LATEST_SCHEMA_VERSION` 与 `MIGRATIONS` 条目数不变）；本服务不写任何业务表，唯一写操作是 `TradeRepository.appendAuditEvent` 追加一行审计。
4. 不做实盘 / 交易所写请求、不读取不输出真实凭证；测试只用本地临时 SQLite + 合成 `acct_drill_*` / `acct_alpha` scope + 合成金额。

---

## §3 现状事实（直接证据，基线 `906e0f9c`）

| # | 事实 | 出处（`apps/desktop/`） |
| :--- | :--- | :--- |
| F-1 | `CapitalBudgetBook.configure(scope, input)` 仅在 `reserve_ratio` / `initial_capital` 与当前值**实际不同**时置 `audit_action='config.change'`；都未变时仍追加一条 `recompute_reason='manual_refresh'`、`audit_action=null` 的留痕记录并返回快照 | `src/trade/capital-budget.ts:726-766` |
| F-2 | `configure` 的校验顺序固定且全部在**变更前**：`assertReserveRatio(toDecimal(reserve_ratio))` → `requireNonNegative(toDecimal(initial_capital),'initial_capital')` → 本金下调时 `assertCapitalAfterDebit`；抛 `trade_invalid_decimal` / `trade_invalid_argument` 时账本尚未修改 | `capital-budget.ts:729-737`；`assertReserveRatio :214`；`requireNonNegative :103`；`assertCapitalAfterDebit :626` |
| F-3 | 两参数都实际变化时 `recompute_reason='initial_capital_changed'`（后写者覆盖 `reserve_ratio_changed`）；`changes` = 14 字段 `BudgetStateDigest` 中实际不同的全部字段（含派生的预算/余量/可用余额字段），顺序 = `DIGEST_FIELDS` | `capital-budget.ts:743-763`、`DIGEST_FIELDS :504`、`diffDigest :521` |
| F-4 | `toBudgetConfigAuditEvent(record, eventId)`：`audit_action !== 'config.change'` 返回 `null`；否则产出 `{...scope, event_id, actor, occurred_at, request_id, action:'config.change', entity_type:'config', entity_id:'capital_budget', before_state:JSON, after_state:JSON, payload:JSON{recompute_reason, changes}}`，**不含** `reason_code` 键 | `capital-budget.ts:1033-1048`；导出 `src/trade/index.ts:268` |
| F-5 | 强入口 `TradeRepository.appendAuditEvent(scope, input)`：必填校验、控制字符拒写、标识安全、JSON 脱敏、payload 键白名单全部来自单一规则源 `audit-event-rules.ts`，失败抛 `trade_invalid_argument` 带 `field`；`payload` 顶层键 `request_id_kind` 仅允许 `request` / `intent_fallback`；`reason_code` 缺省归一为 `null` | `src/trade/repository.ts:285-334`；`src/trade/audit-event-rules.ts:60/87/111/150/186` |
| F-6 | `findAuditEventByRequest(scope, requestId, action, entityType)` 按 `(mode, account_id, request_id, action, entity_type)` 取一条既有行；`writeTransaction(body)` 在有事务能力的端口上包 `BEGIN IMMEDIATE … COMMIT`，回调抛错即 `ROLLBACK` 并原样重抛 | `repository.ts:336`、`:238`；`src/storage/driver.ts:188-217` |
| F-7 | 现状 `src/` 内 `.configure(` **0 命中**；`toBudgetConfigAuditEvent` 仅定义、导出与既有测试使用（`test/trade-capital-budget-store.test.mjs:282` 经弱入口 `LocalStore.appendAuditEvent` 落库），无生产调用点 ⇒ G8 的「无真实入口、事件从不落库」成立 | `git grep '\.configure(' origin/main -- apps/desktop/src` = 0；`git grep toBudgetConfigAuditEvent` = 3 命中 |
| F-8 | 既有 `config.change` 写者的 `entity_type` 无一是 `config`（现有：`managed_config` / `managed_config_confirmation` / `risk_state` / `managed_halt` / `trading_arm_gate` / `live_reconcile` / `credential_profile` / `live_account_mode_compat` / `time_gate`）；`'config'` 是 `toBudgetConfigAuditEvent` 预留科目，本票是首个写者 | `src/main/*-service.ts` 与 `host-ipc.ts` 既有写者；`capital-budget.ts:1042` |
| F-9 | #72 范式（本票同形）：`setConfig` 在单写事务内「`findAuditEventByRequest` 查重 → 内容比对（同内容重放返回首次 `event_id`，不同内容抛 `trade_duplicate_id`）→ 写业务 → `appendAuditEvent`」；`event_id` 形如 `config.change:<实体>:<request_id>`；上下文 `CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/` | `src/main/managed-config-service.ts:271-318`、`:38`；`src/main/live-managed-halt-service.ts:189-201` |
| F-10 | `CapitalBudgetBook` 状态全为私有字段（含 `occupancyLedger` / `appliedLedgerEntries` / `records` / `lastRecord` / `recomputeReason` / `recomputedAt` / `externalAvailableBalance` 等），**无 clone / 回滚接口**；`snapshot(scope)` :900 与 `history()` :906 只读 | `capital-budget.ts:545-612`、`:900-908` |
| F-11 | 策略 A / B 每次操作自建账本并按 `risk_state.base_equity/ratio` + `ledger_entries` 重放（`replayBudget` / `loadBudget`），不共享长驻账本；`toRiskStateRow` 要求调用方显式提供风险字段（`day_anchor`/`week_anchor`/`high_water`/`halt_flags`/`updated_at`），「本模块不发明这些值」 | `src/trade/strategy-a-entry.ts:519-541`；`capital-budget.ts:1007-1030` |
| F-12 | 测试一律 `import '../dist/...'`（`../dist/main/...` 可导入主进程服务）；`npm test` = `build` + 全量 `node --test` + `scan:ipc` + `scan:storage` + `scan:trade`；`scan:trade` 扫 `src/trade` 与 `dist/trade`（禁 `number/bigint` 口径字段、禁跨目录 import） | `package.json:9-11`；`scripts/scan-trade-boundary.mjs:172-230`；`test/trade-issue-224-managed-hosting.test.mjs:14-16` |
| F-13 | 测试文件头引用契约路径与已公布 sha256 是既有先例；静态边界守卫规则（`docs/architecture/static-boundary-guard-rule.md` §1.2）要求新写守卫不得引用当前主分支 | `test/trade-issue-224-managed-hosting.test.mjs:1-6`；`static-boundary-guard-rule.md` §1.2 |
| F-14 | `makeScope` 对非法 mode / account 抛 `trade_invalid_mode`（`{mode_length}`）/ `trade_invalid_account_id`（`{account_id_length}`）；`assertScope` 抛 `trade_scope_violation`；`MIGRATIONS` 当前 8 条、`LATEST_SCHEMA_VERSION = 8` | `src/trade/modes.ts:50-100`；`src/storage/migrations.ts:28/50/110/360/388/457/483/510/554` |

---

## §4 架构裁定（A–E）

### A1 入口 = 主进程服务，独占一本账本，进程内状态（与 #224 A1 同口径）

`CapitalBudgetConfigService` 绑定单一 `scope`，构造时自建 `CapitalBudgetBook`（选项透传 `initial_capital` / `reserve_ratio` / `available_balance_source`），外部只经 `snapshot(scope)` / `history()` 观察，**不暴露内部账本引用**。状态不落库（本票不新增表 / 列 / 迁移；不写 `risk_state`，见 A3）。重启后账本回到构造初值；持久证据只有审计行。

被否：①往 `risk_state` 写 `base_equity/ratio`（见 A3）；②新增预算配置表 / 迁移（owner 硬边界 3 禁止，SQLite down 守卫与回滚成本高）；③复用 `StrategyAEntry` / `StrategyBEntry` 或把入口塞进策略入口（策略是沙盘执行路径、无配置语义，会牵动 #210 / #259 回归面）；④新增 IPC 通道（owner 裁定否决）。

### A2 原子性 = 「候选副本预演 → 事务内写审计 → 提交成功后替换引用」

唯一允许的领域追加：`CapitalBudgetBook.clone(): CapitalBudgetBook` —— 同作用域、同状态的**深拷贝**：复制 `initialCapital` / `reserveRatio` / `realizedPnl` / `netDeposit` / `netWithdrawal`；占用账本逐条 `commit`（`commitment_id` / `bucket` / `source` / `reference_id` / `amount` 原样）；`availableBalanceSource` / `externalAvailableBalance`；`recomputeReason` / `recomputedAt` / `lastRecord`；`records` 副本；`appliedLedgerEntries` 副本；`scope` 同值。**零校验变更、零公式变更、零 IO、不读时钟**；`Decimal` 不可变，字段直接复用或 `.toString()` 重建均可。

入口流程（写死，顺序即契约；①–④ 任何失败都原账本零触碰、DB 零写）：

1. `scope` 与绑定 scope 一致（`repository.assertScope(scope)` → `trade_scope_violation`）。
2. 上下文形态（同 #74 `assertContext` 原文）：`actor` / `request_id` 不满足 `^[A-Za-z0-9_.:@-]{1,128}$`、`occurred_at` 不可 `Date.parse` → `trade_invalid_argument` + `detail.field` ∈ `actor` / `request_id` / `occurred_at`。
3. 至少提供 `reserve_ratio` 或 `initial_capital` 之一 → 否则 `trade_invalid_argument`（`detail = {}`，消息「必须至少提供 reserve_ratio 或 initial_capital 之一」）。
4. 进入 `repository.writeTransaction(() => …)`：
   - a. `candidate = this.book.clone()`；`changedSnapshot = candidate.configure(scope, input)` —— **领域校验在此发生**（F-2 既有错误码；服务不复制校验、不新增错误码、不吞错）；`record = changedSnapshot.last_record`（必非 `null`）。
   - b. 幂等查重：`prior = repository.findAuditEventByRequest(scope, input.request_id, 'config.change', 'config')`；命中即按 **A4** 处理（重放或 `trade_duplicate_id`），**不写、不替换**。
   - c. 未命中且 `record.audit_action !== 'config.change'`（参数未变化）：返回 `changed=false`、`duplicate=false`、`audit_event_id=null`、`before_state=record.before_state`、`after_state=record.after_state`（两者逐字段相等）、`snapshot=this.book.snapshot(scope)`；不写审计、不替换（候选丢弃；正式账本**不**追加 `manual_refresh` 记录）。
   - d. 未命中且 `record.audit_action === 'config.change'`：`eventId = \`config.change:capital_budget:${input.request_id}\``；`event = toBudgetConfigAuditEvent(record, eventId)`（必非 `null`）；`repository.appendAuditEvent(scope, { ...event, reason_code: null })`。
   - e. 回调只返回「候选引用 + 结果」；**事务提交成功后**才 `this.book = candidate` 并返回 `changed=true` 结果；提交失败（异常上抛）不替换。
5. 异常路径：`appendAuditEvent` 抛错、规则源拒写、SQLite 约束冲突、事务提交失败 → **原样上抛**（不吞、不降级、不改写错误）；事务回滚（0 新增行）；`this.book` 仍是调用前对象（`snapshot` 与 `history` 逐项不变）。

被否方案与代价：

| 方案 | 否因 |
| :--- | :--- |
| 先写审计再 `configure` | `record`（before/after 摘要、`changes`）只能由 `configure` 产生，先写无从得知内容 |
| 先 `configure` 正式账本再审计，失败后回滚 | 账本无回滚；反向 `configure` 恢复会追加两条记录且 `recomputeReason` / `recomputedAt` / `records` 不可复原（脏历史） |
| 服务内按 `snapshot()` 摘要重放构造影子账本 | 聚合重放不可还原：合法状态「已实现亏损使 `T<0` 后仍有出金」在 `applyWithdrawal` 拒负下无法重放；且在服务层复制领域私有状态 |
| 拆 `configure` 为 preview / apply 两段 | 动既有 `configure` 与 #31 冻结口径，超出「只追加方法」的最小改动；`clone()` 已足够 |
| 把 `this.book = candidate` 放在事务回调内 | 提交失败时内存已替换、DB 已回滚 → 状态与审计不一致；必须提交成功后再替换 |

### A3 不写 `risk_state`、不做持久化（已决；风险报备 Q-261-1）

`risk_state.base_equity` / `ratio` 是策略 A/B 重放账本的持久来源（F-11），但该行同时承载 #34 风险字段（日 / 周锚点、高水位、停机旗标），`toRiskStateRow` 明确「本模块不发明这些值」；本票入口没有风险证据来源，写 `risk_state` 要么以占位值覆盖风险状态、要么要求先造锚点，均越界 #34 与本票范围。且 #261 的验收面是「真实入口触发 `configure` 重算 + `config.change` 真实落库」，不是「让运行中的策略账本持久吃到新配置」。

- 后果（已知限制）：本服务账本的配置变更不跨进程重启保留；策略 A / B 当前不消费本服务配置。把本服务接入生产装配（由装配层决定配置如何喂给策略账本、是否落 `risk_state`）属后续装配票，另出契约版本；本票不实现。
- 被否：本票顺手写 `risk_state`（覆盖风险字段 / 需造锚点，越界 #34 与 #261 范围）；本票新增预算配置表（违反硬边界 3）。

### A4 幂等与内容匹配（锚点 `(request_id, 'config.change', 'config')`）

- `event_id = config.change:capital_budget:<request_id>`（确定性；落在既有主键 `(mode, account_id, event_id)` 上）。
- 查重只用 `findAuditEventByRequest(scope, request_id, 'config.change', 'config')`（与 #72 / #224 同纪律：只按自己科目锚点判重放；`entity_type` 不同（如 #72 的 `managed_config`）不互相拦截，Q-261-5）。
- 命中既有行时按**内容匹配**判重放（只用落库行，不依赖内存）：
  - 设 `after = JSON.parse(prior.after_state)`；匹配 ⇔ 对 `input` 中**已提供的每个字段**，规范化请求值等于 `after` 同名字段：`reserve_ratio` → `Decimal.parse(input.reserve_ratio).toString() === after.reserve_ratio`；`initial_capital` → `Decimal.parse(input.initial_capital).toString() === after.initial_capital`。
  - **不**用 `payload.changes` 判匹配：`changes` 含全部派生摘要字段（F-3），不代表请求字段集合。
  - 匹配 → 重放：**不写审计、不替换账本、不再执行 `configure`（候选丢弃）**，返回 `changed=true`、`duplicate=true`、`audit_event_id=prior.event_id`、`before_state=JSON.parse(prior.before_state)`、`after_state=JSON.parse(prior.after_state)`、`snapshot=this.book.snapshot(scope)`。首次执行后账本可能被其它 `request_id` 推进：`audit_event_id` / `before_state` / `after_state` 恒与落库行一致，`snapshot` 为调用结束时账本当前状态（Q-261-6）。
  - 不匹配 → 抛 `TradeError('trade_duplicate_id', '同 request_id 已存在不同内容的预算配置变更', { request_id: input.request_id })`；零写、账本不变。
- 无变化请求不写审计 ⇒ 不占 `request_id`（无锚点）；同 `request_id` 之后可用于一次真实变更（Q-261-4）。
- 校验先于查重：候选 `configure` 的领域校验（4a）命中即抛，非法入参不会因存在同 `request_id` 行而被判重放或冲突。

### A5 服务接口（形状固定，命名可微调但语义不得变）

```ts
import type { TradeRepository } from '../trade/repository';
import type {
  AvailableBalanceSource, BudgetRecomputeRecord, BudgetSnapshot, BudgetStateDigest,
  ConfigureBudgetInput, TradeScope,
} from '../trade/index';

export interface CapitalBudgetConfigServiceOptions {
  /** 审计写入口 + 幂等查重；须绑定同一 scope。 */
  readonly repository: TradeRepository;
  /** 本服务绑定的命名空间（构造账本与全部入口的绑定作用域）。 */
  readonly scope: TradeScope;
  /** 透传 CapitalBudgetBook 构造选项（沙盘缺省 1000；非沙盘必须显式提供 initial_capital）。 */
  readonly initial_capital?: string;
  readonly reserve_ratio?: string;
  readonly available_balance_source?: AvailableBalanceSource;
}

export interface BudgetConfigChangeResult {
  /** 参数是否实际发生变化（false ⇒ 未写审计）。 */
  readonly changed: boolean;
  /** 是否同 request_id 重放（true ⇒ 零新写、未重执行）。 */
  readonly duplicate: boolean;
  /** 本次落库的审计事件 id；未变化为 null；重放时为首次落库的 event_id。 */
  readonly audit_event_id: string | null;
  readonly before_state: BudgetStateDigest;
  readonly after_state: BudgetStateDigest;
  /** 调用结束时服务账本的当前快照。 */
  readonly snapshot: BudgetSnapshot;
}

export class CapitalBudgetConfigService {
  constructor(options: CapitalBudgetConfigServiceOptions);
  get boundScope(): TradeScope;
  /** 只读：当前快照（作用域不符 → trade_scope_violation）。 */
  snapshot(scope: TradeScope): BudgetSnapshot;
  /** 只读：正式账本的重算留痕副本（book.history() 的副本）。 */
  history(): readonly BudgetRecomputeRecord[];
  configure(scope: TradeScope, input: ConfigureBudgetInput): BudgetConfigChangeResult;
}
```

- `ConfigureBudgetInput` 沿用领域既有类型（`{occurred_at, actor, request_id, initial_capital?, reserve_ratio?}`，`src/trade/index.ts` 已导出），不另造入参类型。
- 构造期校验（固定顺序，失败即抛、零写）：① `makeScope(scope.mode, scope.account_id)`（既有 `trade_invalid_mode` / `trade_invalid_account_id`）；② `repository.assertScope(scope)`（`trade_scope_violation`）；③ `new CapitalBudgetBook(scope, {initial_capital, reserve_ratio, available_balance_source})`（既有校验：非沙盘缺 `initial_capital` / 比例越界 → `trade_invalid_argument`；非法十进制 → `trade_invalid_decimal`）。
- 服务**不读时钟**（`occurred_at` 全取自入参；无 `now()` 选项、无 `new Date()` / `Date.now()`）；不读不写网络 / 文件 / 环境变量 / 凭证；`configure` 同步返回（领域与仓储均同步），不以 Promise 包装。
- 服务不暴露内部 `CapitalBudgetBook` 引用；只读观察一律走 `snapshot(scope)` / `history()`（后者返回副本，调用方改数组不影响内部）。

### A6 错误语义汇总（AC-5 错误码以此表为准；全部零写、账本不变、异常原样上抛）

| 触发 | 错误码 | `detail` |
| :--- | :--- | :--- |
| `scope` 与绑定不符（`configure` 入参 / `snapshot`） | `trade_scope_violation` | 沿用 `assertScope`（`expected_mode`/`actual_mode` 或 `mode`/`account_id_length`） |
| `actor` / `request_id` 形态非法 | `trade_invalid_argument` | `{field:'actor'}` / `{field:'request_id'}`（消息同 #74「必须是安全引用形态」） |
| `occurred_at` 不可解析 | `trade_invalid_argument` | `{field:'occurred_at'}`（消息「occurred_at 必须是可解析时间」） |
| 两参数都未提供 | `trade_invalid_argument` | `{}`（消息「必须至少提供 reserve_ratio 或 initial_capital 之一」） |
| 参数非十进制字符串或超 8 位小数 | `trade_invalid_decimal` | 沿用 `Decimal.parse`（`{kind:'type'}` / `{length}` / 标度等） |
| `reserve_ratio` 越界 `[0, 0.329]` | `trade_invalid_argument` | 沿用 `assertReserveRatio`：`{reserve_ratio_min:'0', reserve_ratio_max:'0.329'}` |
| `initial_capital` 为负 | `trade_invalid_argument` | 沿用 `requireNonNegative`：`{field:'initial_capital'}` |
| 同 `request_id` 已落库且内容不匹配 | `trade_duplicate_id` | `{request_id}` |
| 审计规则源拒写 / 驱动拒写 | 沿用 `appendAuditEvent` / 驱动既有错误（`trade_invalid_argument` 带 `field`，或 `storage_sensitive_value_rejected`） | 原样上抛，不改写、不包装 |

判定顺序（先命中者为准）：① scope → ② 上下文形态 → ③ 至少一参数 → ④ 候选 `configure` 领域校验（内部顺序按 F-2：`reserve_ratio` → `initial_capital` → 本金下调资金基数）→ ⑤ 幂等查重 / 内容匹配 → ⑥ 无变化 → ⑦ 写审计 → ⑧ 提交后替换。

说明：`assertCapitalAfterDebit`（本金下调致资金基数为负）分支在**本入口可达面内不可达**（入口只暴露 `configure`，账本 `realized_pnl` / 入出金 / 占用恒为构造初值，本金非负 ⇒ 资金基数 = 初始本金 ≥ 0）；该既有分支归 #31 既有测试覆盖，本票不重复断言，也不删改它，也不在契约外造「注入亏损」的后门入口。

---

## §5 审计行形状（逐字段）

| 列 | 值 | 来源 |
| :--- | :--- | :--- |
| `event_id` | `config.change:capital_budget:<request_id>` | 服务生成（A4） |
| `occurred_at` / `actor` / `request_id` | 入参原值 | `ConfigureBudgetInput` |
| `action` | `config.change` | `toBudgetConfigAuditEvent` |
| `entity_type` | `config` | 同上 |
| `entity_id` | `capital_budget` | 同上 |
| `before_state` | `JSON.stringify(record.before_state)`（14 字段 `BudgetStateDigest`） | 同上 |
| `after_state` | `JSON.stringify(record.after_state)` | 同上 |
| `reason_code` | `null` | 服务显式补齐（构造器输出不含该键；`appendAuditEvent` 缺省归一为 `null`） |
| `payload` | `JSON.stringify({recompute_reason, changes})` | `toBudgetConfigAuditEvent` |
| `mode` / `account_id` | 绑定 scope | 仓储以绑定 scope 写入 |

- 不写 `request_id_kind` 等任何额外 payload 键；payload 值只含数字串与字段名，不含账户号明文、绝对路径、凭证键名。
- `toBudgetConfigAuditEvent` 输出含 `mode` / `account_id`（`...record.scope`）；`appendAuditEvent` 以绑定 scope 为准，额外键不入库。实现时先落变量再传（或显式挑出 11 个列字段构造对象），落库形状不变。
- 写入口唯一：`TradeRepository.appendAuditEvent`（强入口）；不调用 `LocalStore.appendAuditEvent`，不写裸 SQL、不出现 `audit_events` 表名字面量。
- `changes` 为 14 字段摘要中实际不同的**全部**字段（含派生预算/余量/可用余额字段），顺序 = `DIGEST_FIELDS`；测试不得假设 `changes` 只含输入字段（例：`reserve_ratio` 0.329→0.2 时 `changes` 字段含 `reserve_ratio`、`reserve_amount`、`day_budget`、`swing_budget`、`day_remaining`、`swing_remaining`，断言以 `computeCapitalBase` / `allocateBudget` 独立复算为准，不写死全部派生串）。

---

## §6 验收断言（逐条自动化，计数固定 = 14：BC-01…BC-14）

前缀 `BC-`（避撞 #224 的 `ST-`/`EN-`/`HL-`/`AU-`、#74 的 `MH-`、#257 的 `CHR-`）。测试文件 `apps/desktop/test/trade-issue-261-budget-config-entry.test.mjs`，文件头注明契约路径与合入后契约文件的 sha256（实现者用 `shasum -a 256 docs/architecture/issue-261-budget-config-entry-contract.md` 计算，F-13）。全部用例：本地临时 SQLite + `migrateUp` + 合成 scope + 固定 `occurred_at`；零网络、零凭证。

### 主路径与重算（AC-1 / AC-2）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| BC-01 | `reserve_ratio` 0.329→0.2（沙盘，`initial_capital` 默认 1000，`actor='user'`，`request_id='req-261-ratio'`）：返回 `changed=true`、`duplicate=false`、`audit_event_id='config.change:capital_budget:req-261-ratio'`；`snapshot.allocation.reserve_ratio` 为 0.2 的 `Decimal`，`reserve_amount` / `day_budget` / `swing_budget` / `day_remaining` / `swing_remaining` 与独立 `allocateBudget({capital_base: computeCapitalBase(...).total, reserve_ratio:'0.2'})` 逐字段相等；`snapshot.recompute_reason='reserve_ratio_changed'`；`last_record.request_id='req-261-ratio'`；`listAuditEvents(scope)` **恰 1 行**：`action='config.change'`、`entity_type='config'`、`entity_id='capital_budget'`、`actor`/`occurred_at`/`request_id` = 入参、`before_state`/`after_state` 解析后与返回的 `before_state`/`after_state` 逐字段相等（14 字段）、`before_state.reserve_ratio` 为 0.329 规范串、`after_state.reserve_ratio` 为 `Decimal.parse('0.2').toString()`、`payload` 解析后 `recompute_reason='reserve_ratio_changed'` 且 `changes` 含 `field='reserve_ratio'`（before/after 为规范串）且不含 `initial_capital`；`service.snapshot(scope)` 与返回 `snapshot` 摘要一致 | 结果 + 审计行 |
| BC-02 | `initial_capital` 1000→2000（`reserve_ratio` 不变）：`changed=true`；恰 1 行；`recompute_reason='initial_capital_changed'`；`changes` 含 `field='initial_capital'` 且不含 `reserve_ratio`；`after_state.initial_capital` = `Decimal.parse('2000').toString()`，`after_state.capital_base` 与 `computeCapitalBase` 重算相等；`day_budget` / `swing_budget` / `reserve_amount` 与 `allocateBudget` 独立复算相等；`snapshot.capital_base.total` 随新本金变化 | 结果 + 审计行 |
| BC-03 | 两参数同时实际变化（`reserve_ratio:'0.1'` + `initial_capital:'2000'`）：**恰 1 行**；`recompute_reason='initial_capital_changed'`（F-3 后写者覆盖）；`changes` 同时含 `initial_capital` 与 `reserve_ratio` 两项，且 `initial_capital` 项排在 `reserve_ratio` 项之前（`DIGEST_FIELDS` 序）；只提供 `reserve_ratio` 且等于当前值、同时 `initial_capital` 变更时：1 行、`recompute_reason='initial_capital_changed'`、`changes` 不含 `reserve_ratio` | 结果 + 审计行 |
| BC-04 | 参数未变化**不写审计**：分别以 `{reserve_ratio: 当前}`、`{initial_capital: 当前}`、两者皆当前调用 → `changed=false`、`duplicate=false`、`audit_event_id=null`、`before_state` 与 `after_state` 逐字段相等、审计行 0 行、`service.history().length` 不变（正式账本不追加 `manual_refresh` 记录）、`service.snapshot(scope).recompute_reason` 与 `recomputed_at` 保持调用前值 | 结果 + 行数 + 留痕 |

### 幂等（AC-3）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| BC-05 | 同 `request_id` 同内容重放：BC-01 首次成功后以完全相同入参再调 → `changed=true`、`duplicate=true`、`audit_event_id` 同首行、`before_state`/`after_state` 与首行解析值逐字段相等、审计行仍 1 行、`service.history().length` 与 `snapshot` 摘要不变（未重执行）。**账本已前进后的重放**：先 R1（0.329→0.2）成功，再 R2（0.2→0.1）成功（2 行），再原样重放 R1 → `duplicate=true`、`after_state.reserve_ratio` 仍为首行值 0.2（与落库行一致）、审计行仍 2 行、`snapshot` 仍为 R2 后的 0.1（账本未被改写） | 结果 + 行数 + 快照 |
| BC-06 | 同 `request_id` 不同内容 → `trade_duplicate_id`、零写：R1 成功后：① 同 `request_id` 请求 `{reserve_ratio:'0.25'}`（目标值不同）→ 抛 `TradeError` 且 `code='trade_duplicate_id'`、`detail.request_id` 命中；② 同 `request_id` 请求 `{reserve_ratio:'0.2', initial_capital:'3000'}`（新字段目标 ≠ 首行 `after_state.initial_capital`）→ 同上；两例后审计行数、`snapshot` 摘要、`history().length` 均不变 | 结果 + 行数 |

### 审计失败与原子性（AC-4）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| BC-07 | 审计写失败（**写入后抛错、真实事务回滚**）：注入包装仓储（`writeTransaction` 委托真实 `SqliteDriver` 事务、`findAuditEventByRequest` / `assertScope` 委托真实仓储、`appendAuditEvent` 先委托真实写入再抛 `Error('injected-audit-failure')`，可切换只失败一次）→ `configure` 原样抛出该错误（不包装、不吞）；回滚后审计行 **0 行**；`service.snapshot(scope)` 与调用前逐字段相等、`history().length` 不变；恢复不失败后同 `request_id` 重试 → `changed=true`、`duplicate=false`、恰 1 行、`snapshot` 为新值（证明无残留锚点、未留脏记录） | 注入 + 行数 + 快照 |
| BC-08 | 审计写直接抛错（未写入）：`appendAuditEvent` 直接抛错 → 同上：异常原样上抛、0 行、`snapshot` 与 `history` 不变、后续同 `request_id` 重试成功且非重放 | 注入 |

### 非法入参与边界（AC-5 / AC-6）

| 编号 | 断言 | 观察 |
| :--- | :--- | :--- |
| BC-09 | 上下文与命名空间非法 fail-closed 零写：`actor` ∈ `''`、`'a b'`、`'x'.repeat(129)`、`'a\nb'` → `trade_invalid_argument` + `detail.field='actor'`；`request_id` 同集合 → `detail.field='request_id'`；`occurred_at` ∈ `''`、`'not-a-time'` → `detail.field='occurred_at'`；`scope` 跨 mode（`makeScope('live', 同账户)`）与跨 account（`makeScope('sandbox', 'acct_other')`）→ `trade_scope_violation`；`service.snapshot(跨 scope)` → `trade_scope_violation`；每例后审计行 0 行、`snapshot` 摘要与 `history().length` 不变 | 结果 + 行数 |
| BC-10 | 参数非法 fail-closed 零写：① `reserve_ratio` `'0.33'` 与 `'-0.01'` → `trade_invalid_argument`，`detail.reserve_ratio_min='0'`、`reserve_ratio_max='0.329'`；② `reserve_ratio` `'abc'` 与 `'0.123456789'` → `trade_invalid_decimal`；③ `initial_capital` `'-1'` → `trade_invalid_argument` + `detail.field='initial_capital'`；④ `initial_capital` `'1.123456789'` → `trade_invalid_decimal`；⑤ 只给上下文、两参数都缺 → `trade_invalid_argument`（消息含「至少提供」）；每例后 0 行、`snapshot` 摘要与 `history().length` 不变；随后一次合法 `reserve_ratio:'0.2'` 的 `before_state` 等于首次非法尝试前的摘要（证明零部分修改） | 结果 + 行数 |
| BC-11 | 审计行形状与规则源一致性：BC-01 行的 `reason_code === null`；`payload` 顶层键集合恰 `{'recompute_reason','changes'}`；`before_state` / `after_state` 解析后键集合恰为 14 字段且值为十进制规范串；`listAuditEvents(scope)` 仅该 1 行；`entity_id` 为 `capital_budget`（不含账户明文）；常量断言 `MIGRATIONS.length === 8` 且 `LATEST_SCHEMA_VERSION === 8`（无新迁移）；本票写入的 `action` 仅 `config.change` | 行内容 + 常量 |
| BC-12 | `CapitalBudgetBook.clone()` 正确性与独立性（直接对领域类）：① 造沙盘账本并施加 `applyRealizedPnl`、`applyDeposit`、`applyWithdrawal`、`commitOccupancy`（day / swing）、`applyLedgerEntry` 后 `copy = book.clone()`：`copy.snapshot(scope)` 与 `book.snapshot(scope)` 摘要逐字段相等、`copy.history()` 与 `book.history()` 内容相等、`copy.scope` 相等；② 对 `copy` 继续 `configure` / `applyRealizedPnl` / `commitOccupancy` / `releaseOccupancy` → `book.snapshot` 与 `book.history()` 不变；③ 对 `book` 继续 `configure` → `copy.snapshot` 不变（`records` 数组与占用账本独立）；④ `appliedLedgerEntries` 被复制：对 `book` 施加某 `entry_id` 后 clone，再以同 `entry_id` 调 `copy.applyLedgerEntry` → 幂等跳过（`copy.history().length` 不变）；⑤ 跨 scope 调 `copy.configure(otherScope, …)` → `trade_scope_violation`；⑥ clone 零 DB 依赖（构造与 clone 不需数据库） | 领域断言 |
| BC-13 | 静态边界与能力面（**内容扫描，不引用 git 历史**，F-13 规则 §1.2）：`Object.keys(IPC_CHANNELS).length === 13`；`src/renderer` 与 `src/preload` 对 `capital-budget-config` / `CapitalBudgetConfigService` 0 命中；`src/main` 内 `.configure(` 命中仅 `capital-budget-config-service.ts`（恰 1 处），其余 `src/main` 文件 0 命中；新服务源码（去注释后）无 `Date.now` / `new Date` / `process.env` / `fetch(` / `node:` / `from 'fs'` / `from 'electron'` / `INSERT INTO` / `audit_events` 字面量，`appendAuditEvent` 调用点恰 1 处、`toBudgetConfigAuditEvent` 调用点恰 1 处；领域常量不变：`DEFAULT_SANDBOX_INITIAL_CAPITAL==='1000'`、`RESERVE_RATIO_MIN==='0'`、`RESERVE_RATIO_MAX==='0.329'`、`BUDGET_BASE_WEIGHTS` = `{day:'35.7', swing:'31.4', total:'67.1'}` | 静态扫描 |
| BC-14 | 构造期 fail-closed：`reserve_ratio:'0.4'` → `trade_invalid_argument`；`reserve_ratio:'abc'` → `trade_invalid_decimal`；`initial_capital:'-1'` → `trade_invalid_argument`；非沙盘（`scope` 为 `live` 合法账户）且不传 `initial_capital` → `trade_invalid_argument`；`repository` 绑定 scope 与 `scope` 不符 → `trade_scope_violation`；非法 mode / 非 `acct_` 账户 → `trade_invalid_mode` / `trade_invalid_account_id`；上述每例审计行 0 行（构造不写 DB） | 结果 |

**负向用例清单（必含）**：BC-04、BC-06、BC-07、BC-08、BC-09、BC-10、BC-14，BC-13（renderer / preload 0 命中）。

---

## §7 门禁清单（回交逐项附读数与 rc）

十六项，全量复跑：`npm test`（= `build` + 全量 `node --test` + `scan:ipc` + `scan:storage` + `scan:trade`）、`npm run typecheck`、`npm run build`、`npm run scan:ipc`、`npm run scan:storage`、`npm run scan:trade`、`npm run scan:credential`、`npm run scan:live`、`npm run scan:safety`、`npm run scan:compat`、`npm run scan:health`、`npm run scan:recovery`、`npm run evidence:marker`、`npm run drill:live-health`、`npm run drill:live-safety`、`npm run drill:recovery`。

- 新增用例数 = 14（BC-01…BC-14）；全量总数 = 基线 1288 + 14 = **1302**（以实际为准，回交给出 `tests N / pass N / fail 0 / skipped 0`）；不得 `.skip` / `.only`。
- 不新增门禁、不放宽任何门禁、不删既有断言。

---

## §8 白名单与禁止路径

允许写入（**仅**这些）：

- `apps/desktop/src/trade/capital-budget.ts`（**仅追加** `CapitalBudgetBook.clone()` 一个方法；既有行 0 改动）
- `apps/desktop/src/main/capital-budget-config-service.ts`（新）
- `apps/desktop/test/trade-issue-261-budget-config-entry.test.mjs`（新）
- `output/issue-261/**`（新：README、assertion-matrix、logs）

禁止路径（切片净变更对以下路径命中必须为 0）：

`apps/desktop/src/storage`、`apps/desktop/src/renderer`、`apps/desktop/src/preload`、`apps/desktop/scripts`、`apps/desktop/package.json`、`docs/**`、`contracts/**`、`apps/desktop/src/main/ipc-manifest.ts`、`apps/desktop/src/main/host-ipc.ts`、`apps/desktop/src/main/managed-config-service.ts`、`apps/desktop/src/main/managed-hosting-service.ts`、`apps/desktop/src/main/live-*.ts`、`apps/desktop/src/trade/audit-event-rules.ts`、`apps/desktop/src/trade/repository.ts`、`apps/desktop/src/trade/modes.ts`、`apps/desktop/src/trade/errors.ts`、`apps/desktop/src/trade/decimal.ts`、`apps/desktop/src/trade/strategy-a-entry.ts`、`apps/desktop/src/trade/strategy-b-entry.ts`、`apps/desktop/src/trade/managed-config*.ts`、`apps/desktop/test/trade-capital-budget.test.mjs`、`apps/desktop/test/trade-capital-budget-store.test.mjs`、`apps/desktop/test/trade-issue-224-managed-hosting.test.mjs`、`apps/desktop/test/trade-issue-74-managed-halt.test.mjs`、`apps/desktop/test/trade-issue-257-audit-identifiers.test.mjs`、`output/issue-39/**`。

为什么禁止改既有文件：本票只调用 #31 / #39 既有能力；任何判定、口径或规则源修正必须回各自的票与契约版本，不得在 #261 内顺手改（避免跨票口径漂移与白名单膨胀）。切片边界由评审按 diff 逐文件核对；**本票不新增 git 历史 diff 守卫**（`static-boundary-guard-rule.md` §1.2：新写守卫不得引用当前主分支）。

---

## §9 分流、顺序、回交

- **单切片 → BackendBot**（非界面）。分支从**切片基线** `<BASE>`（= 本契约入档并合入后的 `origin/main`；不写死 `906e0f9c`）起，命名 `zengyufei/trade-keel-261-budget-config-entry`。
- 若期间 main 前进：用 merge commit 并入（禁 rebase / amend / squash）。
- 流程：实现 + 自跑十六项门禁 → 回交 head / tree / 父链 / 提交数 / 行数·字节·sha256 / 门禁读数 → **ArchBot 复核冻结** → **ReviewBot 独立复核**（BC-01…BC-14 全量，含注入与零写）→ **PMBot** push / PR / 全量复跑 / 请 owner 授权 → merge commit 合入 → 删远端分支。
- 若实现中遇到本契约未覆盖的冲突（如需要新 IPC、新迁移、改既有规则源、改 `capital-budget.ts` 既有行）：**停并回报**（§2），不自行扩范围；我出新版本或另开票。

---

## §10 证据包（REQ-G-06）

`output/issue-261/`：
1. `README.md`：范围、白名单、门禁读数、已知限制（A3）、本版不做、注记「只清 #39 G8 承接、不重开 #39」。
2. `assertion-matrix.md`：BC-01…BC-14 共 **14** 条的编号、断言、证据（结果 / 行数 / 静态）。
3. `logs/`：十六项门禁日志与测试摘要（`tests N / pass N / fail 0 / skipped 0`）。

证据零真实凭证、零真实账户明文、零绝对路径；测试用合成 `acct_drill_*` scope 与合成金额。

---

## §11 与相邻票的边界

| 票 | 本票消费 | 本票不实现 |
| :--- | :--- | :--- |
| #31（REQ-T2-03） | `CapitalBudgetBook`、`configure`、`toBudgetConfigAuditEvent`、`computeCapitalBase`、`allocateBudget`（只调用） | 公式、阈值、权重、预算持久化、账本其他操作入口 |
| #39（已关闭） | G4 单一规则源 `audit-event-rules.ts`、强入口 `appendAuditEvent`、六动作白名单 | 重开 #39；G1–G7、G9、G10；`reason_code` 新码 |
| #72 / #224 / #210 | #72 幂等范式、#224 主进程服务形态 | 写 `managed_config` / `managed_hosting` 科目；托管启停；界面 |
| #34（REQ-T2-06） | `risk_state` 只读事实（不在本票写） | 风险字段（锚点 / 高水位 / 停机旗标）写入与 `toRiskStateRow` 调用 |
| 后续装配票（未开） | 无 | 生产装配、策略账本消费本服务配置、跨重启持久化（A3、Q-261-2） |
| 界面票（未开） | 无 | IPC / preload / renderer / UI（另开票走 DesignBot + ADR-0009） |

---

## §12 待决与记录（Q-261）

- **Q-261-1（已决，A3；风险报备）**：不写 `risk_state`、配置不持久化。决定人：ArchBot；依据：F-11 与 `toRiskStateRow`「不发明风险值」、#224 A1 先例、#261 验收面；适用范围：本票全部路径；代价：重启不保留、策略 A / B 当前不消费；恢复条件：后续装配票另出契约版本接入。
- **Q-261-2（记录，不阻塞）**：策略 A / B 何时、以何路径消费本服务配置归生产装配票；本票只保证真实入口 + 重算 + 审计落库。
- **Q-261-3（记录）**：`initial_capital` 在 `live` / `demo` 下的人工改写是否受限（REQ：非沙盘 `T0` 取自交易所余额快照）。本服务按领域既有口径允许调用方传 `initial_capital`（`configure` 既有行为不收紧）；若生产装配票要对 `live` 禁用该参数，另出版本。
- **Q-261-4（记录）**：无变化请求不写审计 ⇒ 不占 `request_id`（无锚点）；同 `request_id` 之后可用于一次真实变更。理由：不写行即无可重放证据，与 AC-2「未变化不写」一致。
- **Q-261-5（记录）**：跨 `entity_type` 复用 `request_id`（如 #72 `managed_config` 同 `request_id`）不互相拦截（幂等锚点按 `entity_type='config'` 隔离，与 #72 同纪律）。
- **Q-261-6（记录）**：重放返回的 `snapshot` 是调用结束时账本当前状态，`audit_event_id` / `before_state` / `after_state` 与落库行一致（A4）；测试按此断言。
- **Q-261-7（记录）**：`assertCapitalAfterDebit` 分支经本入口不可达（A6 说明）；不造后门入口、不删该既有分支。
- **Q-261-8（记录）**：本票不新增 git 历史 diff 守卫；边界由评审按 diff 核对（`static-boundary-guard-rule.md` §1.2）。

---

## §13 版本与冻结

- 本文件为 **v1** 定稿，冻结后公布：行数、字节数、sha256（在定稿字节上计算；公布后不再编辑，修订出新版本号）。
- 版本历史：v1（首版：主进程服务入口 `CapitalBudgetConfigService` + `CapitalBudgetBook.clone()` 最小追加；A1 独占账本进程内状态 / A2 候选副本预演 + 事务内写审计 + 提交后替换 / A3 不写 `risk_state` 不持久化 / A4 幂等与内容匹配 / A5 接口 / A6 错误语义；BC-01…BC-14 共 14 条断言；白名单与禁止路径；Q-261-1…8）。
- 版本号规则：v1.1、v1.2… 每次口径变化出一版；实现者遇未覆盖冲突必须**停并回报**，不得自行解释。
