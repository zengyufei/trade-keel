# trade-keel #58 实现契约 v1

- 票：GitHub trade-keel #58 · REQ-T4-04 · FN-5.6「自动开仓所有者与优先级」
- 版本：v1（2026-12-23）
- 作者：ArchBot（系统架构）
- 基线：`origin/main` = `9fb56cad806fce1f00aa7c80fb42878e04d022a7`（#57 合并后）；**实际开工基线（PMBot 2026-12-23 确认方案甲后）** = `8c8e162bf0dbce596bf93faa23b9356db9775115`（#192 merge commit，保留历史，远端分支 `feat/be-39-audit-close` 已删；main 上测试 302/302、typecheck/扫描全绿）。代码证据取自 9fb56ca 与 8c8e162 两版对比核对（#192 仅涉及审计接线、未改本契约 G-01…G-07 的口径）。
- 直接证据：以下结论均在 9fb56ca 的主干树上读过对应文件（`capital-budget.ts`、`same-coin-priority.ts`、`strategy-a-entry.ts`、`order-intent.ts`、`intent-admission.ts`、`migrations.ts`、`trade-migration.test.mjs`、`docs/architecture/t2-execution-contract.md`）。标注「推断」的结论是设计判断，不是既有事实。
- 上游来源：PMBot handoff `msg_cd9d7c00a829`；#58 issue 正文；T4-01 owner 参数冻结门（沿用 #55 comment 7976687311 的 snapshot `B-v0.1-research-2040ff951dbca4d8` / rule `B-v0.1` / `owner_confirmed`）。
- 本契约副本须落到 `output/issue-58/CONTRACT-v1.md`，并在 `output/issue-58/README.md` 记录 `sha256`（以 `/tmp/archbot-trade-keel-58-contract-v1.md` 的哈希为准，二者 `cmp` 一致）。

> 施工机注意：`/Users/Zhuanz1/orca/trade-keel` 这个本地 checkout 的 HEAD 停在 `adbfea6`，工作树是旧内容，**不能**在它上面开工。实现者必须从 `origin/main`（9fb56ca）新建工作区/分支。

---

## 1. 范围与不变量

**做**：把策略 B 接入策略 A 已在用的资金基数、预算桶、白名单/产品授权、时间禁入、账户风控与订单/持仓账本；同一账户只允许一个自动开仓所有者；所有者切换与占用、拒单样本可验证、可解释。

**不做**（出现任一即视为越界）：
- 不为 B 新建独立账本、独立风险额度或第二套阈值；
- 不让 A/B 并行自动开仓，不让未选中策略产生入场意图；
- 不接实盘/虚拟盘，不连 OKX 写接口，策略 K 线只取本地规范样本或 K 线服务；
- 不静默把既有仓位转给另一策略，不在切换时自动平仓/撤单；
- 不扩展 AI/T7/T8，不新增可视化组件或界面规范；
- 不新增 §9.2 领域码，不新增 IPC 通道。

**不变量**（全程成立，测试须覆盖）：
1. 同一 `(mode, account_id)` 同一时刻只有一个自动开仓所有者，且只有所有者策略能提交 `increase_risk` 入场意图。
2. 预算、授权、时间窗、账户风控只有一套实现；B 走的是 A 已用的同一批函数和同一 `risk_state` 行。
3. 所有者身份只影响「谁开新仓」，不影响减仓、平仓、撤单、保护维护——这些动作在任何所有权状态下都可用。
4. 既有同币占用（A 持仓、A 未对清意图、手动仓/单、外部仓/单、归属未知）继续阻断新开仓。
5. 所有拒绝/跳过原因必须来自既有领域码或本契约登记的显示态原因，二者不得混用。
6. 沙盘模式限定：两个入场实现构造时都要求 `scope.mode === 'sandbox'`，否则抛 `trade_mode_not_executable`（与 `StrategyAEntry` 一致）。

---

## 2. 定死结论（G-01 … G-07）

### G-01 共用预算账本口径

- **唯一账本**：每个 `(mode, account_id)` 只有一条 `risk_state` 行与一个 `CapitalBudgetBook` 视图；A、B 都通过 `loadBudget`/`replayBudget` 同一路径重建 book，并通过 `toRiskStateRow` 把 `day_reserved` / `swing_reserved` 写回同一行。**不新增账本表、不新增预算列、不新增额度来源。**
- **占用不按策略分账**：`BudgetCommitment` 只有 `commitment_id / bucket / source('order'|'position') / reference_id / amount`，没有策略维度；策略归属只体现在意图 `payload` 与审计 `actor`，**不进入预算计算**。
- **commitment_id 约定**：入场占用一律用本次 `client_intent_id`；成交转持仓后保持同一 id（既有契约「订单转持仓计一次」）。释放用同一 id；重复登记是覆盖不累加（`BudgetOccupancyLedger.commit`）。
- **桶映射固定**：A v0.1 → `day`，A v0.2 → `swing`（既有）；**B v0.1 → `swing`**（B 是 1h/1d 关键位 + 5m 触发 + 移动止损的波段策略，持仓无 24h 上限，day 桶是日内口径，不适用）。B 不得借用 `day` 桶，也不得改动桶权重 35.7:31.4 与 `reserve_ratio` 的唯一可调地位。
- **B 无额外预算**：B 的可用量由 `checkBudgetAvailability` 在同一 `BudgetSnapshot` 上判定；被拒返回既有码 `risk_budget_exhausted` / `risk_insufficient_balance`。
- **审计写纪律（#192 合入后新增约束）**：所有 `audit_events` 写入一律走 `TradeRepository.appendAuditEvent`（#192 已强化必填字段 `event_id/occurred_at/actor/action/entity_type/entity_id/request_id` 与 `before_state`/`after_state` 显式提供、安全标识与 JSON 脱敏），禁止直写 SQL；B 的回执/拒绝审计照 `StrategyAEntry.recordReceipt` / `recordRiskRejection` 形制，`actor: 'strategy_b'`、`request_id` 非空。

- **隔离**：账本读写都以 `(mode, account_id)` 为键；跨作用域访问抛 `trade_scope_violation`。

### G-02 唯一自动开仓所有者

- **存储**：新增表 `auto_open_owner`（迁移 v6，见 §4），键 `(mode, account_id)`，`owner ∈ {'none','strategy_a','strategy_b'}`。行缺失时的解析值固定为 **`strategy_a`**（兼容缺省：A 是当前唯一已接线的自动开仓路径，B 必须显式选择；`none` 行等价于「暂停自动开仓」，减仓/平仓不受影响）。
- **唯一入口**：新增 `apps/desktop/src/trade/auto-open-owner.ts`
  - `AutoOpenOwnerStore(db, scope)`：`read()`、`resolve()`、`set(owner, {actor, request_id, occurred_at})`、`switchBlockers()`。
  - `set` 在单写事务内做：作用域校验 → 幂等（同 request_id 同结果视为成功，不同结果抛 `trade_duplicate_id`）→ 读前值 → **切换前置校验** → 写表 → 审计。
  - 审计沿用既有形制（`instrument-authorization.change` 同款）：`audit_events`，`action='config.change'`，`entity_type='auto_open_owner'`，`entity_id = owner`，`before_state/after_state = {"owner": ...}`，`reason_code=null`，`payload='{}'`（不含额度、余额、凭证）。
  - 作用域纪律同 `TradeRepository`：构造函数绑定 scope，读写一律带 `mode/account_id`，跨域抛 `trade_scope_violation`。
- **切换前置校验**（`switchBlockers`）：同作用域内存在任一以下情况即拒绝切换，返回计数而非明细：`ownership='strategy'` 且 `state <> 'closed'` 的持仓；非终态订单意图；`new|open|partially_filled` 的订单。拒绝码 **`owner_switch_blocked`**（本地显示态/错误细节，不是 §9.2 领域码），detail 只给三个计数（`position_count/intent_count/order_count`）。**不自动平仓、不自动撤单、不转移仓位。**
- **入场闸门（两个策略一处一处加）**：
  - `StrategyAEntry.enter` 开头读 `AutoOpenOwnerStore.resolve()`；非 `strategy_a` → 返回 `{kind:'display_only', reason:'auto_open_owner_not_strategy_a'}`，不建意图、不写风险、不动账本（审计回执按 A 既有 `recordReceipt` 形制，`reason_code` 仍为 null）。
  - `StrategyBEntry.enter` 开头同样读；非 `strategy_b` → `{kind:'display_only', reason:'auto_open_owner_not_strategy_b'}`，其余同上。
  - 这两个 `reason` 是**显示态原因**，只允许出现在回执/`rule_trace`/展示层；禁止写入 `reason_code`、`intent payload.strategy_version`、`audit_events.reason_code`（测试静态断言）。
- **并发**：两个入口的「读 owner → 判同币占用 → 建意图」必须在同一个写事务内完成（better-sqlite3 单写者串行化）；再叠加 `order_intents` 主键与 `positions` 唯一索引 `uq_positions_strategy_base_ccy`，达到「并发信号只可能产生一个 owner 的一笔意图」。未选中策略在并发下只得到 `display_only`。

### G-03 复用既有闸门清单（顺序固定）

入场判定顺序（B 与 A 必须一致；B 的实现只是把这些函数按顺序调用，不复制阈值）：

| # | 闸门 | 复用对象（baseline 9fb56ca） | 拒绝/显示依据 |
|---|---|---|---|
| 0 | 作用域与模式 | `makeScope`、`scope.mode==='sandbox'` 校验 | `trade_mode_not_executable` / `trade_scope_violation` |
| 1 | 所有者 | 本契约 `AutoOpenOwnerStore` | 显示态 `auto_open_owner_not_strategy_b` |
| 2 | 同币占用 | `readSameCoinOccupancy` + `decideSameCoinSlot`（A）/ B 用 `readSameCoinOccupancy` 的同币键 `(base_ccy, 现货+永续共用)` | 既有 `SameCoinDecisionReason`：`occupied_by_position` / `occupied_by_intent` / `occupied_by_manual_position` / `occupied_by_manual_order` / `occupied_by_external_position` / `occupied_by_external_order` / `occupied_by_unknown_attribution` |
| 3 | 请求/状态完整性 | `riskReference`、`normalizeHaltFlags`、`wasRiskChangeApplied`、`repository.getRiskState`、账本时点校验（A 的 `assessRisk` 同链） | `unknown_state_reconcile_required` |
| 4 | 产品/白名单授权 | `OrderIntentManager.prepareSubmission` 内 `authorization.checkRiskIncrease`（`InstrumentAuthorization`） | `product_unauthorized` / `short_not_supported` |
| 5 | 时间禁入 | `intent-admission.ts` 的 `calculateSchedule` 判定（B 必须通过 `admitStrategyIntent(..., 'strategy_b', ...)` 进入；A 侧现有调用不强制改造，但 B 必须走同一判定函数） | `time_window_blocked` |
| 6 | 预算 | `CapitalBudgetBook`、`checkBudgetAvailability`、`commitOccupancy` | `risk_budget_exhausted` / `risk_insufficient_balance` |
| 7 | 武装/停机 | `TradingArmGate` / `evaluateAccountRisk(action:'increase_risk')` | `risk_trading_disarmed` / `risk_daily_stop` / `risk_weekly_stop` / `risk_drawdown_stop` / `risk_trade_limit` / `risk_total_limit` |
| 8 | 保护覆盖 | 既有 `recoverAfterRestart` / 保护判定（B 沿用 A 的读取路径） | `protection_unconfirmed` |

- 不得新增 `AdmissionReasonCode`、`SameCoinDomainCode` 或领域码枚举值；只能引用上表既有码。
- 显示态原因（不落 `reason_code`）仅本契约登记的两个：`auto_open_owner_not_strategy_a` / `auto_open_owner_not_strategy_b`；切换拒绝 `owner_switch_blocked` 属错误细节，不落 `reason_code`。
- B 与 A 的拒绝原因必须能一一映射回上表；「信号解释」与「实际拒绝原因」取同一字段来源（B 展示沿用 #57 只读面板的 `rejection_reason` 字段，不新增字段）。

### G-04 五类拒绝/提示样本（固定，不得改名）

| 样本 | 前置 | 动作 | 期望 | 证据落位 |
|---|---|---|---|---|
| S58-01 所有者切换 | owner=A，已有 A 策略持仓或未终态意图/订单 | 请求切到 B | 拒绝 `owner_switch_blocked`，计数≥1；不撤单、不平仓、持仓归属不变；清理后同一请求可成功 | 单测 + `samples/S58-01.json` |
| S58-02 已有持仓/未决订单（同币） | owner=B；同 `base_ccy` 已有 A 持仓 / A 未对清意图 / 手动仓 / 手动未决单 / 外部仓 / 归属未知 | B 信号触发入场 | `display_only`，reason 为对应既有同币码；不产生 B 意图；不减少既有仓位；减仓/平仓路径仍可用 | 单测 + `samples/S58-02.json` |
| S58-03 风险不足 | owner=B，同一账本余量不足或余额不足 | B 触发入场 | `risk_budget_exhausted` 或 `risk_insufficient_balance`；不提交；不出现 B 专属额度或第二账本 | 单测 + `samples/S58-03.json` |
| S58-04 时间禁入 | owner=B，处于禁入时段 | B 触发入场 | `time_window_blocked`；B 信号仍可展示；不提交 | 单测 + `samples/S58-04.json` |
| S58-05 非所有者/未武装 | (a) owner=A（含缺省）时 B 触发；(b) owner=B 且未武装 | B 触发入场 | (a) `auto_open_owner_not_strategy_b`；(b) `risk_trading_disarmed`；均无意图、无订单、无交易所写 | 单测 + `samples/S58-05.json` |

样本 JSON 只放输入摘要与期望码（脱敏：无账户明文以外的敏感值、无路径、无凭证）；由测试直接读取同一份 JSON 断言，禁止测试内手抄第二份期望值。

### G-05 数据与迁移

- **新增表**（迁移 v6 `006_auto_open_owner`，`LATEST_SCHEMA_VERSION` 5→6）：

```sql
CREATE TABLE auto_open_owner (
  mode       TEXT NOT NULL,
  account_id TEXT NOT NULL,
  owner      TEXT NOT NULL CHECK (owner IN ('none', 'strategy_a', 'strategy_b')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT
```

- **Up**：只建表，不写默认行（缺行 = `strategy_a`，见 G-02）。**Down**：沿用 v4/v5 的守卫表模式——表内只要有任意行就整版本事务回滚并报错（不静默丢用户选择）；空表可正常回滚，回滚后可再次 Up。
- **表数量口径**：迁移测试当前断言「12 张 = 11 业务 + `schema_migrations`」（`trade-migration.test.mjs:123-130`）；v6 后改为 **13 张 = 12 业务 + `schema_migrations`**。`docs/architecture/t2-execution-contract.md` 第 187 行仍写「11 张（10 张业务表 + schema_migrations）」，是 v4 之前的旧值，本票一并更正为 13 张口径并注明含 `instrument_authorizations`、`auto_open_owner`。
- **隔离测试**（`trade-migration.test.mjs` 增/改）：v6 Up 后表存在且 STRICT；`migrateDown(6)` 有行时报错且库不变；空表回滚成功并可重升；跨作用域（两个 account）读写不串（读 A 的 owner 不影响 B 的解析）。
- **无其它结构变更**：`positions`、`order_intents`、`risk_state` 不加列；B 的归属靠 `order_intents.payload.strategy_version='B-v0.1'` 与 `source='strategy_b'`，不改表。
- **监听端口**：本票不新增、不修改任何监听服务（K 线服务是 CLI/collector，`services/kline` 无 HTTP 监听；桌面端无新增网络入口），「监听端口可动态配置」不适用，证据包须写明理由（`CONFIG-MIGRATION.md` 的 N/A 条目）。

### G-06 验收证据包结构（REQ-G-06）

`output/issue-58/` 固定结构（缺一项不验收，N/A 必须写理由）：

```
output/issue-58/
  CONTRACT-v1.md        契约副本（与 /tmp 版本 cmp 一致，README 记 sha256）
  README.md             目标、范围、结论、命令清单、sha256、head/tree
  TEST-RESULTS.md       每条命令 + 实际输出摘要（before/after 用例数）
  CONFIG-MIGRATION.md   v6 Up/Down 证据、表数量口径、隔离测试结果、端口 N/A 理由
  SAMPLES.md            五类样本说明与判定表
  samples/S58-01.json … S58-05.json
  UI-CHECKS.md          写「N/A：本票无界面变更」+ 理由
  KNOWN-ISSUES.md       已知问题与「本版不做」清单（含 #192 相关基线说明）
```

必跑命令（在 `apps/desktop`）：`npm run typecheck`、`npm test`（含 build + `node --test test/*.test.mjs` + `scan:ipc` / `scan:storage` / `scan:trade`）、`npm run evidence:marker`。新基线 `8c8e162` 上实测 **302/302 通过**（#57 的 746 是旧口径，以新基线 302 为准）；本票后必须全绿且用例数增加，新增用例数写入 `TEST-RESULTS.md`。

### G-07 与 #57 / #192 / #39 的边界，界面

- **#57**：只读信号证据面板与 `SignalEvidenceRecord` 契约**不改**。B 的拒绝/跳过原因取 `StrategyBReplayOutput.rejection_reason` 与 `decision_reasons` 既有字段；不新增 IPC 通道（保持 10 条）、不改 `ipc-manifest.ts` / preload / renderer。
- **界面**：本票**无前端产品代码改动**；`owner` 状态与跳过原因作为领域结果字段，供后续 T8 托管 UI 消费。若 PMBot 要求界面上显示「当前所有者」提示，须回 PMBot 转 DesignBot 另立界面事项，本契约不预设组件与文案。
- **#192（open PR，`feat/be-39-audit-close`，基线未合入）**：与本票文件交集为 `apps/desktop/src/trade/strategy-a-entry.ts` 与 `apps/desktop/src/trade/index.ts`（外加测试文件 `trade-ipc.test.mjs` 等不冲突）。**实现基线必须取 #192 合入后的 `main`**，否则两票都会改 `strategy-a-entry.ts` 的同一入口段，合并顺序将产生真实语义冲突（不是简单文本冲突）。
- **#39**：`#192` 已含的审计写入/回放行为不在本票复改范围；B 的审计只写自己的 `config.change` 与既有 `risk.reject` 形制。

---

## 3. 写入白名单与分流

### 3.1 BackendBot（唯一实现者）

新建：
- `apps/desktop/src/trade/auto-open-owner.ts`
- `apps/desktop/src/trade/strategy-b-entry.ts`
- `apps/desktop/test/trade-auto-open-owner.test.mjs`
- `apps/desktop/test/trade-strategy-b-entry.test.mjs`

修改（只允许这些行级别的必要改动）：
- `apps/desktop/src/storage/migrations.ts`（追加 v6，不动 v1–v5）
- `apps/desktop/src/trade/same-coin-priority.ts`（`SameCoinAttribution` 增 `'strategy_b'`；`payloadAttribution` 认 `payload.source==='strategy_b'` 与 `payload.strategy_version==='B-v0.1'`；`nonAOccupancyReason` 对 `strategy_b` 返回 `occupied_by_position/occupied_by_intent` 且 detail 写「策略 B」；`SameCoinPositionSource` 的 `setup:null` 分支自然覆盖）
- `apps/desktop/src/trade/order-intent.ts`（`OrderIntentSubmitInput.source` 增 `'strategy_b'`；`prepareSubmission` 的来源白名单、`authorization`、缺准入即拒的判定改为「自动策略来源」判定，`strategy_a`/`strategy_b` 同权；不改既有 payload 字段）
- `apps/desktop/src/trade/strategy-a-entry.ts`（仅在 `enter()` 开头加所有者闸门并返回 `display_only`；其余逻辑零改动）
- `apps/desktop/src/trade/index.ts`（导出新模块类型）
- `apps/desktop/test/trade-migration.test.mjs`（v6 断言、表数量 12→13、Down 版本列表）
- `apps/desktop/test/trade-same-coin-priority.test.mjs`（B 归属与占用 detail）
- `apps/desktop/test/trade-strategy-a-entry.test.mjs`（只增「所有者非 A 时 display_only」与「缺省=A 不变」两类用例）
- `docs/architecture/t2-execution-contract.md`（仅表数量口径一处更正）

产物：`output/issue-58/*`（结构见 G-06；契约副本、样本、结果），**不提交** `/tmp` 路径。

禁止：改 `strategy-b-v01.ts` / `strategy-b-params.ts` / `strategy-a-v01.ts` / `strategy-a-v02.ts` 的行为与参数；改 `ipc-manifest.ts` / preload / renderer；改 v1–v5 迁移；新建 `schema_migrations` 或第二迁移目录；改 `capital-budget.ts` 的桶权重/口径；新增领域码。

### 3.2 FrontendBot

本票无前端代码改动（G-07）。FrontendBot 不派工；若 PMBot 另有界面要求，另立事项。

### 3.3 共享文件顺序

`index.ts` 与 `strategy-a-entry.ts` 与 #192 相交，**必须等 #192 合入后开工**（见 §7 待决）。其余文件与 #192 不冲突，可在其后并行，但同一文件只允许一个执行者。

---

## 4. 实现要点（供 BackendBot，非逐行规范）

1. **`auto-open-owner.ts`**
   - `AutoOpenOwnerStore` 依赖 `TradeTransactionalPort`（与 `TradeRepository` 同一端口），不依赖 Electron/Node API（`scan:trade` 只扫 `src/trade`）。
   - `set` 的幂等与审计照抄 `instrument-authorization.change` 的形制（`findAuditEventByRequest` + `appendAuditEvent`）。
   - `switchBlockers` 三个查询都带 `mode/account_id`；只返回计数。
2. **`strategy-b-entry.ts`**
   - 结构镜像 `StrategyAEntry.enter`：单写事务 → 幂等回执（`evt_b_entry:<base>:<closeMs>`）→ owner 闸 → 同币占用 → `admitStrategyIntent(..., 'strategy_b', snapshot, context)` → 账本/风控链（调用既有函数）→ `checkBudgetAvailability` → `commitOccupancy(commitment_id=client_intent_id, bucket='swing', source='order')` → `toRiskStateRow` 写回同 `risk_state` 行 → `prepareSubmission(source:'strategy_b', strategy_version:'B-v0.1')` → `SandboxExecutor`。
   - 拒绝回执：`intent` 声明的 `reason_code` 只取 G-03 表内码；`display_only` 的 reason 只取本契约显示态原因。
   - 只提交沙盘本地撮合；`submit_local` 注入点与 A 对齐，便于模拟回报丢失。
3. **所有者闸门位置**：`enter()` 第一段（读 owner 之前不做行情/账本写），确保非所有者调用零副作用。
4. **不改 A 行为**：缺 `auto_open_owner` 行时 `resolve()='strategy_a'`，A 的既有 30+ 用例不得改动期望值。
5. **订单/持仓归属**：B 的 `payload.strategy_version` 固定 `B-v0.1`，`source` 固定 `strategy_b`；`same-coin-priority` 的归属推导只加这两条识别，不改 A 的识别。

---

## 5. 自动化断言清单（ReviewBot 按此逐条核对）

- A1 v6 Up 建表 STRICT、主键/外键/CHECK 正确；Down 有行报错库不变（事务回滚）；空表可回滚并重升。
- A2 表数量口径 13 = 12 业务 + `schema_migrations`；文档与测试一致。
- A3 缺省 owner = `strategy_a`；显式 `none` / `strategy_b` 生效；跨作用域读写不串，跨域抛 `trade_scope_violation`。
- A4 切换：有持仓/未终态意图/未决订单时 `owner_switch_blocked` 且计数正确、不改数据；无占用时成功并写一条 `config.change` 审计（幂等 request_id）。
- A5 owner=B 时 `StrategyAEntry.enter` 返回 `auto_open_owner_not_strategy_a`，零意图零订单零账本变更。
- A6 owner=A（含缺省）时 `StrategyBEntry.enter` 返回 `auto_open_owner_not_strategy_b`，同上。
- A7 B 在 owner=B 且无占用时能走完整链：同币通过 → 准入通过 → `swing` 桶占用写入 `risk_state.swing_reserved` → 意图 `source='strategy_b'`/`strategy_version='B-v0.1'` → 沙盘成交；`day_reserved` 不变。
- A8 B 的预算与 A 共享：先 A 占用后 B 触发，B 的 `checkBudgetAvailability` 看到同一余量；反向亦然；无第二账本行。
- A9 同币占用：A 持仓 / A 未对清意图 / 手动仓 / 手动单 / 外部仓 / 归属未知六种各一条，B 均 `display_only` 且 reason 正确；减仓/平仓用例仍成功。
- A10 五类样本 S58-01…05 的期望码与 `samples/*.json` 一致（测试读 JSON，不手抄）。
- A11 显示态原因从不出现在 `reason_code` / 审计 `reason_code`（静态扫描 + 运行断言）。
- A12 未新增领域码：`AdmissionReasonCode`、`SameCoinDomainCode` 的联合成员集合与基线一致。
- A13 `order-intent` 对 `strategy_b` 与 `strategy_a` 同权：授权与缺准入拒绝一致；`sandbox_sim`/`manual` 路径不变。
- A14 并发：同 close 两个 B 信号（不同 suffix）串行进入，第二笔为 `occupied_by_intent`；owner=A 时并发 B 信号零意图。
- A15 `npm run typecheck` 0；`npm test` 全绿且较 746 增加；`scan:ipc` / `scan:storage` / `scan:trade` 0 违规；`evidence:marker` 0。
- A16 证据包结构完整（G-06 八项），CONTRACT sha256 与 `/tmp` 版本一致，`UI-CHECKS.md` 写明 N/A 理由。

---

## 6. 冻结与复核流程

1. BackendBot 完成 → 在 `output/issue-58/README.md` 写 head/tree、命令与结果、契约 sha256；向 ArchBot 回报「阶段完成」。
2. ArchBot 冻结：核对白名单（`git diff --stat` 逐文件）、A1–A16 证据、契约 sha256，记录 head/tree；**冻结后实现者不得再改代码**。
3. ArchBot 派 ReviewBot 独立复核（只读、不看本契约的实现意图，只看契约 + 代码 + 证据），输出 `AUDIT_VALID` 或 `AUDIT_INVALID`（带失败断言编号）。
4. `AUDIT_VALID` 后 ArchBot 回报 PMBot：由 PMBot 建 PR、以 **merge commit** 合入 main、删远端分支、关闭 #58、item 315 Done。ArchBot 不 merge、不删分支、不关闭票。

Mock 与门禁：Q3 owner 参数冻结门的 snapshot/rule/owner_confirmed 三项沿用既有结论；**本票不新增任何参数项**（B 的桶映射是契约口径，不是策略参数），因此不触发新的 owner 决策门；若实现中确需新参数，停工回 PMBot。

---

## 7. 待决问题（需 PMBot 决定）

1. **已决定（2026-12-23，PMBot，答复消息 `msg_ae9b6dc95af3` 所回的 `msg_ed012b79aae9`）：方案甲。** #192（`feat/be-39-audit-close`）先按 #39 的 owner 合并授权与 merge-commit 程序合入 main（保留历史、合并后删远端分支，由 #39 跟踪方发起）；本票**以 #192 合入后的 `origin/main` 为新基线**开工。ArchBot 已挂 `pr_merged`/`pr_closed` 单次唤醒（automation `e151edeb-f5d9-4e7a-83ff-487a3bd54896`），合入后带新 SHA 通知 PMBot；收到 PMBot 开工确认前不派实现。方案乙（在 9fb56ca 开工后再并新 main，承担真实语义合并风险）被否，代价是等待 #192 合入、本票工期顺延。
   - 契约文本其余部分仍以 9fb56ca 为代码证据基线；实现分支基线以本项新 SHA 为准，开工时须在 `output/issue-58/README.md` 记录该 SHA 并重跑 A1–A16 中依赖基线的断言。
2. **已确认（2026-12-23，PMBot，同上答复）：B 的预算桶 = `swing`**，按 G-01 冻结，不改；依据为 G-01 所列设计判断（推断级），属契约口径而非新增参数项。
3. **已确认（2026-12-23，PMBot，同上答复）：界面无改动**，`UI-CHECKS.md` 写 N/A 理由；若后续要求显示「当前自动开仓所有者 / 本策略仅观察」，回 PMBot 转 DesignBot 另立界面事项，本票不扩围。

---

## 8. 下一责任人

- 契约：ArchBot（本文件）。
- 实现：BackendBot（待 §7.1 决定后开工，单工作区单分支，从 `origin/main` 新建）。
- 独立复核：ReviewBot（ArchBot 冻结后派工）。
- 合并/关票/状态：PMBot。
