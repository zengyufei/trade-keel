# #72 实现契约 v1.2 —— 实盘托管配置与二次确认（REQ-T8-02）

> 状态：**v1.2（定稿，替代 v1.1）** · 作者：ArchBot（系统架构） · 日期：2026-12-27
> 核对基线：`origin/main` = `587b2e8c`（#71 收口后）· v1.1 入档后 main = `aef6f586`（本版入档前 main）· 对象 `apps/desktop`
> 上游：PMBot #72 准入（`#72 comment 2026-12-27T13:00:29Z`）· 前置 #71 / #64 均 CLOSED · 与 #74 并行，均属 #224 前置
> v1.1 相对 v1 的变更：①§5 与 MC-10 的「renderer/preload 对 `managed` 0 命中」判据改为**基线感知**——收窄为 `managed_config|managed_confirmation` 且新增 0 命中，并注明基线既有 1 处 `renderer.ts:270 auto_managed_label` 保持不动；②新增 **MC-11**（审计写失败 → 状态不变）。
> v1.2 相对 v1.1 的变更（**解除 v1.1 内部冲突**：迁移 v8 使 `LATEST_SCHEMA_VERSION` 变 8，而两个既有测试硬编码 7，「既有 test/** 0 diff」与「迁移 v8」不可兼得）：§5 授权对两个既有测试做**仅版本数字/列表/latest 名称/含版本号测试标题**的最小机械改动（逐处列明），其余既有测试仍 0 diff；§8 新增 **MC-12**（v8 迁移 up/down 行为，放在新测试文件内）。裁定 A1–A4、其余断言与顺序不变。
> 本文件即本票**唯一实现契约**；冻结后任何口径变化出新版本（v1.3、v1.4…），不就地编辑本版。

---

## §1 依据与基线（架构侧只读核对，已核实）

| 编号 | 事实 | 证据（main 587b2e8c 实测） |
| :--- | :--- | :--- |
| F-1 | 迁移统一来源 `storage/migrations.ts`，当前最高版本 v7（`time_gate_config`），`LATEST_SCHEMA_VERSION` 由数组推导；每张新表都配「有行即回滚」down 守卫 | `apps/desktop/src/storage/migrations.ts:483-519`（v7 守卫 `:500-511`；`LATEST_SCHEMA_VERSION` `:512-515`） |
| F-2 | `app_config` 是 v1 通用键值缓存（`key/value/updated_at`，无 scope、无外键、无值域约束），供本机配置缓存用，不是领域真值 | `migrations.ts:31-39`；`src/storage/store.ts:133-168` |
| F-3 | 账户表 `trading_accounts`：`(mode, account_id)` 主键，`mode CHECK IN ('sandbox','demo','live')`，含 `venue`；账户标识形态 `ACCOUNT_ID_PATTERN = /^acct_[A-Za-z0-9_-]{1,64}$/` | `migrations.ts:114-128`；`src/trade/modes.ts:36` |
| F-4 | 白名单真值已存在：`instrument_authorizations`（v4，`(mode, account_id, base_ccy, product)` 主键，`product IN ('spot','perp')`），领域读入口 `listInstrumentAuthorizations`，增删入口在 `upsertTradingAccountInTransaction` / 显式历史方法 | `migrations.ts:363-386`；`src/trade/repository.ts:410-435` |
| F-5 | 风控状态表 `risk_state` 已存在（`halt_flags` / `day_anchor` / `week_anchor` / `high_water` 等，`(mode, account_id)` 主键） | `migrations.ts:299-318`；`repository.ts:869,893` |
| F-6 | 审计写入口唯一强入口 `TradeRepository.appendAuditEvent`（列 `event_id/occurred_at/actor/action/entity_type/entity_id/request_id/before_state/after_state/reason_code/payload`）；幂等查重 `findAuditEventByRequest(scope, request_id, action, entity_type)` | `repository.ts:284-316`、`:318-323`；要素校验 `src/trade/audit-event-rules.ts:60-79` |
| F-7 | 审计 `action` 六值白名单：`order_intent.submit / order.cancel / risk.reject / protection.update / config.change / host.toggle`；扩展语义一律用 `payload.kind` 区分，不新增 action（#67/#68 先例） | `docs/architecture/t2-execution-contract.md:268,283`；`docs/architecture/issue-68-implementation-contract.md:26,71-76` |
| F-8 | 本票产物零实现：全仓无托管配置/二次确认模块，`output/issue-72/` 不存在；`managed` 恒 `false`（类型级字面量） | `src/main/live-health-view.ts:52,188`；`src/trade/account-mode-compat.ts:8`；`git grep` 0 命中 |
| F-9 | `#71` 契约 §6 前置条件已入 main：live/托管入场对 `increase_risk` 只能取 `AutoOpenOwnerStore.resolve()`；`auto_open_owner` 表 `owner ∈ none/strategy_a/strategy_b`（本票**不消费、不重复判定**，冲突由 #224 判） | `docs/architecture/issue-71-implementation-contract.md` §6；`migrations.ts:457-480` |
| F-10 | IPC 通道清单 13 条（`IPC_CHANNELS` 对象）；`#66` 视图字段白名单 11 字段 | `src/main/ipc-manifest.ts:30`；`test/renderer-live-health.test.mjs` |
| F-11 | 测试计数基线：`npm test` 实测 **1177 tests**（#71 切片冻结读数，`/tmp/archbot-71-gates.log`） | 本契约 §9 |
| F-12 | 领域层纪律：`src/trade/**` 禁 `node:*` / electron / 网络 / `process.env`，只允许同目录相对 import；金额/比例/数量禁用 `number` / `bigint` | `scripts/scan-trade-boundary.mjs` |

**本票不消费 #71 的所有者判定**：`strategy` 只是配置字段（`strategy_a` / `strategy_b`），与 `auto_open_owner` 是否一致由 `#224` 在启用入口判定（其票面已列「所有者冲突」）。本票调用 `resolve()` 即属重复实现，返工。

---

## §2 范围与不做

**做**：托管配置的持久化（新表 v8）、字段校验与**缺项清单**、二次确认记录（创建 / 撤销 / 原子消费）与「是否可启用」的只读判定；全部经 `config.change` 审计，先审计后提交，同 `request_id` 幂等。

**不做（硬边界）**：
1. **不建启用入口/状态机**（归 #224）；本票不写任何 `enabled` 字段、不发「托管已启用」事件、不改 `managed` 语义（`live-health-view.ts:52,188` 零 diff）；
2. 不新增 IPC 通道、UI、可写通道、调度器/定时器；不调用任何交易所接口；不读真实凭证；不含提币/划转；不纳入 AI；
3. 不新增 `audit_events.action`；不改既有表、既有扫描脚本、`package.json`；
4. 不消费 `AutoOpenOwnerStore`、不复制 owner 判定（§1 末）；
5. 不改 `docs/**`、`contracts/**`、根《交易系统技术实现方案.md》、`.env*` 与任何凭证文件。

---

## §3 四项裁定（A1–A4）与被否方案

**A1 配置真值存放 → 新表（迁移 v8 两张表 + 回滚守卫），否既有 `app_config`、否「只落审计」。**
- 裁定：`managed_config`（`(mode, account_id)` 主键、`mode CHECK = 'live'`、值域 CHECK、FK `trading_accounts`）持配置；`managed_config_confirmation`（同键）持确认记录。up **只建表不写默认行**（缺行 = 未配置，天然 fail-closed）；down 用 `has_rows` 守卫覆盖两表，有行即整版本事务回滚并报错，绝不静默丢用户配置（同 v7 口径）。
- 被否 **`app_config`**（F-2）：通用 KV 缓存，无 scope 隔离、无外键、无值域约束，把领域真值塞进缓存会留下「哪个 key 才算真」的第二解释面。代价：新增迁移面与回滚守卫。
- 被否 **只落审计**：读端必须重放全部 `config.change` 才能得到「当前配置」，缺项清单每次重算却无当前值可比，重启后无法直接断言「已配置/未配置」。代价：每次启用都要全量重放审计且判定不可静态观测。

**A2 审计动作 → 复用 `config.change`，不新增 action；按 `entity_type` + `payload.kind` 分义。**
- `config.change` 下两个 entity_type：`managed_config`（配置写入）、`managed_config_confirmation`（确认/撤销/消费）。
- 依据六值白名单与 #67/#68 先例（F-7）。被否「新增 `managed.*` action」：违反白名单，且 #39 审计口径多一条未验收路径，须 owner 单独裁定（本票不请）；代价仅是 `config.change` 语义靠 `payload.kind` 区分。

**A3 二次确认载体 → 主进程侧一次性确认记录（落库、绑定配置摘要、可过期、原子消费），否渲染层 token。**
- 记录含 `config_digest`（对规范化配置文本的 sha256）、`confirmed_at`、`expires_at`、`consumed_at`/`consumed_request_id`；失败态（未确认/过期/摘要不符/已消费/已撤销）全部 fail-closed。
- 被否 **渲染层 token**：需新增可写 IPC 通道（本票禁止）、可被伪造/重放，且渲染层不是可信判定面。
- 被否 **仅内存态**：进程重启后已完成的确认也丢失，令 #224 每次启用都强制重新确认，与「未完成确认不延续」混为一谈（要求只约束未完成者）。代价：确认持久化后靠「摘要 + 过期 + 消费 + 撤销」四条件失效，每条都要断言。

**A4 白名单与门禁 → 复用既有十三项，不新增/不改扫描脚本；单一真值源守卫放进新测试。**
- 静态守卫（新测试内）：读/写 `managed_config`、`managed_config_confirmation` 的 SQL 只允许出现在 `trade/managed-config-store.ts`（与既有 `repository.ts` 口径）；`instrument_authorizations` 之外不得出现第二张白名单表；`managed` 字面量仅既有两处。
- 被否「给共享扫描器加规则」：牵动全仓扫描面、与 #66/#67/#68 契约耦合，收益不抵风险。

---

## §4 口径（本票必须成立的语义）

- **七个字段**（完整性与缺项清单的字段名，顺序固定）：`account`、`mode`、`strategy`、`whitelist`、`budget`、`leverage`、`on_disconnect`。
  - `account` / `mode` 来自 scope：`mode` 必须 `live`，`account_id` 必须匹配 `ACCOUNT_ID_PATTERN`（`acct_…`，F-3）；
  - `strategy ∈ {strategy_a, strategy_b}`（与 #71 owner 同形，仅记录，不判定冲突）；
  - `whitelist` **引用** `instrument_authorizations`（F-4），至少 1 行；**禁止**新建白名单表/列，禁止在此表写第二份清单；
  - `budget` = 底牌比例 `reserve_ratio`（8 位小数、`0 ≤ r ≤ 0.329`，复用 `assertReserveRatio`，`capital-budget.ts:214`）；日/波段预算由它派生（`allocateBudget`），不入配置；
  - `leverage ∈ {'1','2','3'}`（`SizingLeverage`，`sizing.ts:43`）；
  - `on_disconnect` 本期唯一合法值 `'halt'`（失联即停机，fail-closed）；其它取值拒写（其它行为口径未定义，见 Q-72-2）。
- **完整性**：`read()` 有行且七字段全部合法 → `complete=true`；任一缺失/非法 → `complete=false` 且给出缺项字段名（只给字段名，不给值）。缺行 → 七项全缺、零写、不建默认行。
- **配置写入**：单写事务内「同 `request_id` 幂等判定 → 读前值 → 全字段校验 → UPSERT → 写一条审计 → 删除该账户确认行（确认失效）」。任一失败整事务回滚，**不留半条记录**、不留半行配置。同 `request_id` 不同内容 → `trade_duplicate_id`，零写。
- **二次确认**：仅当配置 `complete=true` 才允许创建；创建覆盖同账户旧确认（旧确认立即失效）；`expires_at` 必填、必须可解析且晚于 `confirmed_at`（有效期长度由调用方 #224 决定，本票不设固定 TTL）。
- **失效条件**（任一成立，`validateEnablement` 判 `confirmation_valid=false`）：无确认行；`at ≥ expires_at`；当前配置摘要 ≠ 确认摘要（配置或白名单改动后重算摘要即可发现，无需额外失效标记）；已 `consumed_at`；已撤销（行被删除）。
- **原子消费**（供 #224 启用）：`UPDATE … SET consumed_at=?, consumed_request_id=? WHERE mode=? AND account_id=? AND config_digest=? AND consumed_at IS NULL AND confirmed_at <= ? AND expires_at > ?`，影响行数 1 = 唯一赢家；0 = 拒绝（本地原因 `managed_confirmation_unavailable`，不新增领域码）。并发两次消费恰一次成功、仅写一条消费审计。
- **无启用态**：本票不写 `enabled`、不发启用事件、不改 `LiveHealthView`「三恒 false」；「已启用/已停机」只属 #224 状态机。
- **脱敏**：审计/日志/payload 的 `entity_id`、`before_state`、`after_state`、`payload` 只出现 `account_masked`（复用 `main/live-health-view.ts` 的掩码函数），不出现 `account_id` 明文、不出现凭证键名或凭证值；`audit_events` 表自身按 scope 绑定的 `account_id` 列是库表结构固有列，不在本约束内（断言时排除该列）。

---

## §5 写入白名单与复核判据

**允许的文件面**（新增 4 个 + 改写 4 个（其中 2 个既有测试仅机械改版本号）+ 证据目录）：
1. `apps/desktop/src/storage/migrations.ts`（只追加 v8 迁移块与版本推导不变；既有迁移 0 改动）；
2. `apps/desktop/src/trade/managed-config.ts`（新，纯函数）；
3. `apps/desktop/src/trade/managed-config-store.ts`（新，SQL 与事务，无审计）；
4. `apps/desktop/src/main/managed-config-service.ts`（新，主进程编排：摘要、审计、掩码、事务）；
5. `apps/desktop/src/trade/index.ts`（只追加导出）；
6. `apps/desktop/test/trade-issue-72-managed-config.test.mjs`（新）；
7. `apps/desktop/test/trade-migration.test.mjs`（**仅授权下列机械改动**，其它断言与结构 0 变化）：`:74` `LATEST_SCHEMA_VERSION` 期望 `7→8`；`:78` latest 名称 `'007_time_gate_config'→'008_managed_live_config'`；`:110` `appliedVersions` `[1..7]→[1..8]`、`:111` `to 7→8`、`:116` `again.to 7→8`；`:395` `[6, 7]→[6, 7, 8]`、`:396` `to 7→8`；`:484` `[7]→[7, 8]`、`:485` `to 7→8`；标题中含「版本 7」的用例名（`:104` 一带）可同步为「版本 8」；
8. `apps/desktop/test/trade-audit-request-id-kind.test.mjs`（**仅授权** `:165` 版本列表期望 `[1, 2, 3, 4, 5, 6, 7]→[1, 2, 3, 4, 5, 6, 7, 8]` 及其断言消息措辞，其它 0 变化）；
9. `output/issue-72/**`（证据：README、断言矩阵、十三门禁日志）。

**禁区（0 diff）**：`src/renderer/**`、`src/preload/**`、其余既有 `test/**`（除新文件与上面第 7、8 两文件的授权行）、`apps/desktop/scripts/**`、`package.json`、`docs/**`、`contracts/**`、`src/trade/live-safety.ts`、`src/main/live-safety-service.ts`、`src/main/live-*.ts` 其余文件、`src/trade/auto-open-owner.ts`、`src/trade/account-risk*.ts`、`.env*` 与任何凭证文件。`sqlite-storage.test.mjs`、`default-services.test.mjs` 已用 `LATEST_SCHEMA_VERSION` 动态值，**不得改**。

**复核判据**（以**切片基线** `<BASE>` 表达：`<BASE>` = 本契约入档后、派单时的 `origin/main`）：
- `git diff --name-status <BASE>..HEAD` 只出现上述九类路径；
- `git diff <BASE>..HEAD -- apps/desktop/test/trade-migration.test.mjs apps/desktop/test/trade-audit-request-id-kind.test.mjs` 的改动行只落在第 7、8 项列明的位置（数字 `7→8`、列表追加 `8`、名称 `008_managed_live_config`、含版本号的标题），无其它语义改动；
- `git diff --stat <BASE>..HEAD -- apps/desktop/src/renderer apps/desktop/src/preload apps/desktop/scripts apps/desktop/package.json` 为空；
- `git diff <BASE>..HEAD -- apps/desktop/src/storage/migrations.ts` 只新增 v8 块，v1–v7 逐字节不变；
- 既有扫描脚本 0 diff；`git grep -n -E 'managed_config|managed_confirmation' apps/desktop/src/renderer apps/desktop/src/preload` = 0（无 UI/通道）；`git diff <BASE>..HEAD -- apps/desktop/src/renderer apps/desktop/src/preload` 为空。**基线既有 1 处含 `managed` 的文本**（`renderer.ts:270` 的 `auto_managed_label`，属既有「自动管理」展示标签）不在本约束内、不得因本票改动或删除；判据按词元 `managed_config|managed_confirmation` 收窄，不按裸 `managed` 判。

---

## §6 接口与错误语义

```ts
// apps/desktop/src/trade/managed-config.ts（纯函数，零 IO）
export const MANAGED_CONFIG_FIELDS = ['account','mode','strategy','whitelist','budget','leverage','on_disconnect'] as const;
export const MANAGED_STRATEGIES = ['strategy_a','strategy_b'] as const;
export const MANAGED_LEVERAGES = ['1','2','3'] as const;
export const MANAGED_ON_DISCONNECT = ['halt'] as const;
export interface ManagedConfigInput { readonly reserve_ratio: string; readonly strategy: ManagedStrategy;
  readonly leverage: ManagedLeverage; readonly on_disconnect: ManagedOnDisconnect; }
export interface ManagedConfigRecord extends ManagedConfigInput { readonly mode: string; readonly account_id: string; readonly updated_at: string; }
export interface ManagedConfigCompleteness { readonly complete: boolean; readonly missing: readonly ManagedConfigField[]; }
export function assertManagedConfigInput(input: ManagedConfigInput): ManagedConfigInput; // 非法 → trade_invalid_argument
export function canonicalManagedConfigText(record: ManagedConfigRecord, whitelist: readonly { base_ccy: string; product: string }[]): string;
export function evaluateManagedConfigCompleteness(record: ManagedConfigRecord | null,
  whitelist: readonly { base_ccy: string; product: string }[]): ManagedConfigCompleteness;

// apps/desktop/src/trade/managed-config-store.ts（scope 绑定，SQL 唯一入口）
export class ManagedConfigStore {
  read(): ManagedConfigRecord | null;
  listWhitelist(): readonly { readonly base_ccy: string; readonly product: string }[];
  upsert(config: ManagedConfigInput, ctx: ManagedConfigContext): void;       // 事务内删除确认行
  readConfirmation(): ManagedConfirmationRow | null;
  writeConfirmation(digest: string, input: { confirmed_at: string; expires_at: string; request_id: string }): void;
  revokeConfirmation(): void;
  consumeConfirmation(digest: string, input: { consumed_at: string; request_id: string; at: string }): boolean; // 原子，唯一赢家
}

// apps/desktop/src/main/managed-config-service.ts（主进程编排；零 IPC、零 UI）
export function managedConfigDigest(canonicalText: string): string; // sha256(UTF-8) 小写 hex
export class ManagedConfigService {
  validateEnablement(scope: TradeScope, at: string):
    | { readonly config_complete: true; readonly missing: readonly []; readonly confirmation_valid: boolean;
        readonly confirmation_reason: 'none' | 'missing' | 'expired' | 'digest_mismatch' | 'consumed' | 'revoked'; }
    | { readonly config_complete: false; readonly missing: readonly ManagedConfigField[]; readonly confirmation_valid: false;
        readonly confirmation_reason: 'missing' | 'expired' | 'digest_mismatch' | 'consumed' | 'revoked'; };
  setConfig(input: ManagedConfigContext & ManagedConfigInput): { readonly audit_event_id: string };
  confirm(input: ManagedConfigContext & { readonly expires_at: string }): { readonly audit_event_id: string; readonly digest: string };
  revoke(input: ManagedConfigContext): { readonly audit_event_id: string };
  consume(input: ManagedConfigContext): { readonly ok: true; readonly audit_event_id: string } | { readonly ok: false; readonly reason: 'managed_confirmation_unavailable' };
}
```

**错误语义**：不新增 `TradeError` 稳定码。配置/确认前置不满足 → 抛 `trade_invalid_argument`（`detail` 只带字段名或 `managed_config_incomplete`）；同 `request_id` 不同内容 → `trade_duplicate_id`；消费竞争失败以**返回值** `ok:false` 表达（不抛、不包装成 `ipc_internal`）。

---

## §7 审计口径（复用 `config.change`，不新增 action）

| 事件 | action | entity_type | event_id | before / after | payload（`kind` 固定） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 配置写入 | `config.change` | `managed_config` | `config.change:managed_config:<request_id>` | 逐字段 JSON（仅字段值；首写 before 为 `null` 或全 `null`） | `{kind:'managed_config_change', fields_changed:[…]}` |
| 二次确认 | `config.change` | `managed_config_confirmation` | `config.change:managed_confirmation:confirm:<request_id>` | `{confirmed:false}` → `{confirmed:true, expires_at}` | `{kind:'managed_confirmation'}` |
| 撤销 | `config.change` | `managed_config_confirmation` | `config.change:managed_confirmation:revoke:<request_id>` | `{confirmed:true}` → `{confirmed:false}` | `{kind:'managed_confirmation_revoke'}` |
| 消费 | `config.change` | `managed_config_confirmation` | `config.change:managed_confirmation:consume:<request_id>` | `{consumed:false}` → `{consumed:true}` | `{kind:'managed_confirmation_consume', consumed_request_id:'…'}` |

- `entity_id` = `<mode>:<account_masked>`；`actor` / `request_id` 沿用 `CONTEXT_IDENTIFIER` 形态（`live-safety-service.ts:56`），`occurred_at` 必须可解析（`audit-event-rules.ts:71`）。
- 幂等：以 `findAuditEventByRequest(scope, request_id, 'config.change', entity_type)` 为准；同请求重放返回首次结果、不再写第二条。
- 顺序：审计与数据变更在**同一写事务**内，先写审计后提交；审计写失败 → 整体回滚，配置/确认状态不变。
- 事件时刻由主进程 `now()` 注入（服务构造参数），不在领域层读时钟。

---

## §8 断言清单（MC-01…MC-12，可观察、全自动化）

| 编号 | 断言 | 观察点 |
| :--- | :--- | :--- |
| MC-01 | 表约束：`managed_config` 对 `mode<>'live'`、`strategy` / `leverage` / `on_disconnect` 非法值、重复 `(mode,account_id)` 被 SQLite 拒绝；FK 拒绝无 `trading_accounts` 行的账户 | 直接 SQL + 行数 |
| MC-02 | 缺行 = 未配置：`validateEnablement` 返回 `config_complete:false`、七项全缺、`zero` 行零写（不建默认行） | 行数 + 返回 |
| MC-03 | 七字段完整性逐项：缺 `strategy` / `budget` / `leverage` / `on_disconnect` 各自单独构造 → 缺项清单只报对应字段；删除该账户 `instrument_authorizations` 全部行 → 缺 `whitelist`；补齐后 `complete=true` | 返回 + 行数 |
| MC-04 | 配置写入审计：恰一条 `config.change` / `managed_config`（before/after 逐字段、`payload.kind` 正确）；`entity_id` 含掩码，`entity_id`/`before_state`/`after_state`/`payload` 四列文本不含 `account_id` 明文与凭证键名（`audit_events.account_id` 为库表固有 scope 列，排除） | 审计行 + 文本扫描 |
| MC-05 | 幂等：同 `request_id` 同内容重放 → 第二条审计 0、结果一致；同 `request_id` 不同内容 → `trade_duplicate_id`、配置行不变 | 审计计数 + 行 |
| MC-06 | 二次确认 fail-closed：未确认 / 已过期（`at ≥ expires_at`）/ 已撤销 / 已消费 → `validateEnablement` 的 `confirmation_valid=false` 且原因正确，零写；配置不完整时 `confirm()` 抛 `trade_invalid_argument` 且无确认行、无审计 | 返回 + 行数 |
| MC-07 | 配置变更使确认失效：确认后改 `reserve_ratio`（或白名单增删）→ 摘要变化 → `confirmation_reason='digest_mismatch'`；配置写事务同时删除确认行 | 返回 + 行数 |
| MC-08 | 并发消费唯一赢家：同一摘要两次 `consume` → 第 1 次 `ok:true` + 恰一条消费审计，第 2 次 `ok:false` + 零新增审计；已消费后再 `confirm` 覆盖后消费成功（旧消费不复活） | 返回 + 审计计数 |
| MC-09 | 重启语义：被拒（不完整）的确认请求零持久化，重开数据库后仍 `confirmation_valid=false`；已完成的确认持久存在，但过期/摘要不符时判失效 | 重开 DB 后返回 |
| MC-10 | 边界：`validateEnablement` 对未配置账户恒 `config_complete:false`；IPC 通道数仍 13 且无 `managed_config` 类通道；`managed_config` / `managed_confirmation` 在 `src/renderer`/`src/preload` 0 命中且这两目录 0 diff（基线既有 `renderer.ts:270 auto_managed_label` 保持，不按裸 `managed` 判）；`scan:credential` / `scan:live` / `scan:safety` / `scan:compat` / `scan:health` / `scan:trade` / `scan:ipc` / `scan:storage` 全 0 | 门禁 + 静态断言 |
| MC-11 | 审计写失败 ⇒ 状态不变：注入 `appendAuditEvent` 抛错 → 配置写入/确认/撤销/消费四路径各自整体回滚（配置行与确认行均为调用前值、`audit_events` 行数不变）、异常整体重抛、不留半条记录；重试同一 `request_id` 可在修复后成功且只落一条 | 行数 + 抛出 + 重试 |
| MC-12 | 迁移 v8 行为（写在新测试文件 `trade-issue-72-managed-config.test.mjs` 内，不改既有迁移用例语义）：`migrateUp` 后 `managed_config`/`managed_config_confirmation` 两表存在且 **0 行**（up 不写默认行）、`LATEST_SCHEMA_VERSION=8`；空表 `migrateDown` 到 7 成功且再 `migrateUp` 的 `appliedVersions=[8]`；任一表写入 1 行后 `migrateDown` 到 7 抛错并整事务回滚（两表仍在、行仍在、版本仍 8）；`schema_migrations` 含 `008_managed_live_config` | 迁移结果 + 行数 + 抛出 |

**说明**：MC-07 的「白名单变更」以 `instrument_authorizations` 既有增删入口操作（不新增接口）；MC-09 的「重启」用关闭驱动后重开同一 SQLite 文件实测。测试不得写死总数，以实测为准。

---

## §9 门禁与证据

**十三项门禁全绿（真实退出码，禁管道吞码）**：
`npm run typecheck` · `npm test` · `npm run scan:credential` · `npm run scan:live` · `npm run scan:safety` · `npm run scan:compat` · `npm run scan:health` · `npm run evidence:marker` · `npm run drill:live-health` · `npm run drill:live-safety` · `npm run scan:recovery` · `npm run drill:recovery` · `npm run build`。

**不新增门禁脚本**；MC-10 的静态守卫随 `npm test` 生效。**证据**：`output/issue-72/README.md`（现状引用 + MC 映射）、断言矩阵、十三门禁日志（含 `npm test` 真实计数；基线 1177，不写死总数）。证据不含账户号明文、凭证值。

---

## §10 分流、顺序、回交

- **单切片 → BackendBot**（非界面；本票无界面部分）。分支从**切片基线** `<BASE>`（= 本契约入档后的 `origin/main`）起，命名 `zengyufei/trade-keel-72-managed-config`，单提交或按阶段提交均可，父 `<BASE>`。
- **与 #74 并行**：两票文件面不重叠（本票只改 `migrations.ts` + 新增 managed-config 三件套；#74 不改迁移）；唯一共享文件是 `apps/desktop/src/trade/index.ts`（各自只追加导出）。若两票同窗口合入，按合并顺序：**先合入者对 index.ts 追加完成后，后合入者用 merge 把 main 并入分支**（不 rebase / 不 amend / 不 squash），解决同文件冲突后重跑门禁。
- 流程：实现（代码 + 迁移 + 测试 + 证据）+ 自跑十三门禁 → 回交 head/tree/父链/提交数/门禁真实读数 → **ArchBot 复核冻结** → **ReviewBot 独立复核**（MC-01…MC-12，含迁移 down 守卫、审计脱敏与写失败回滚、两既有测试仅版本号机械改动）→ **PMBot 推送/PR/全量复跑/请 owner 授权** → merge commit 合入 → 删远端分支。
- 若断言暴露与 #71 §6 冲突、或需要新增表/接口/通道：**停并回报**（§2 例外），不自行扩范围；我出新版本或另开票。

---

## §11 迁移与回滚

- 迁移 **v8**（`008_managed_live_config`）：up 建两表 + 索引无（主键足够）；**不写默认行**。down：`has_rows` 守卫表 = `managed_config` 与 `managed_config_confirmation` 行数之和，>0 即整版本事务回滚报错；空表可回滚并重升。
- 兼容：既有表与迁移 0 改动；`LATEST_SCHEMA_VERSION` 自动变为 8（推导式不变）；`drill:*` 与 `evidence:marker` 在 v8 下照常运行（`migrator` 的 `DATA_TABLE_NAMES` 不含新表，若实现中发现需要加入，属改代码但同白名单外文件 → **停并回报**）。
- 回滚：revert 本票提交（产品代码 + 迁移）。若数据库已升 v8 且有配置行 → 先导出配置（测试替身级），再回滚；无行则可直接回滚。**无协议变化**（IPC、错误码、审计 action 均不变）。

---

## §12 待决与已知限制

- **Q-72-1（待 owner/PM）**：`whitelist` 本期解释为 `instrument_authorizations`（既有授权表，F-4）。若产品意图是「用户可编辑的自选白名单」（例如按 instId 而非 `base_ccy+product`），属新口径，须新票；本票不扩表。
- **Q-72-2（待 owner）**：`on_disconnect` 仅定义 `'halt'`；「断线仅对账/继续持仓」等其它行为未定义，本期拒写其它值。
- **L-72-1（未验证/不在本票）**：启用入口、状态机与界面归 #224（主人为 FrontendBot 的界面部分另出契约）；真实 OKX 适配器与凭证、Electron 实窗口目视不在本票。
- **L-72-2**：`managed` 恒 `false` 属既有事实，本票不提供任何「已启用」呈现；任何文档/UI 不得暗示托管已启用。
- **L-72-3**：确认过期时长由 #224 传入；本票只校验「合法且在未来」，不设默认 TTL，避免凭空引入产品数值。

---

## §13 版本与冻结

- 本文件为 **v1.2** 定稿，冻结后公布：行数、字节数、sha256（在定稿字节上计算；公布后不再编辑，修订出新版本号）。
- 版本历史：v1（A1 新表 v8 + 回滚守卫（否 app_config / 否只落审计）；A2 复用 `config.change` 两 entity_type；A3 主进程一次性确认记录 + sha256 摘要 + 原子消费；A4 复用十三门禁、静态守卫入新测试；MC-01…MC-10；白名单 4 新 2 改 + 测试 + 证据）→ v1.1（§5 与 MC-10 的 renderer/preload 判据收窄为 `managed_config|managed_confirmation` 并注明基线既有 `auto_managed_label` 1 处保持；新增 MC-11 审计写失败状态不变）→ v1.2（本版：解除「迁移 v8 使 `LATEST_SCHEMA_VERSION`=8」与「既有 test/** 0 diff」的冲突——§5 授权 `trade-migration.test.mjs` 与 `trade-audit-request-id-kind.test.mjs` 仅版本数字/列表/latest 名称/标题的机械改动并逐处列明，其余既有测试仍 0 diff；新增 MC-12 v8 up/down 行为放新测试文件内；其余不变）。
- 版本号规则：v1.3、v1.4… 每次口径变化（裁定、断言、边界、迁移、顺序）出一版；实现者遇未覆盖冲突必须**停并回报**，不得自行解释。
