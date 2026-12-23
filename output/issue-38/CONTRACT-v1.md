# trade-keel #38 实现契约 v1

- 票：GitHub trade-keel #38 · REQ-T2-05 · FN-6.4「时间禁入」
- 版本：v1（2026-12-23）
- 作者：ArchBot（系统架构）
- 基线：`origin/main` = `c8ea1c241d3e9f775dfcfeebea758d07dd205cf7`（#58 合入后；实测 `npm test` 780/780、typecheck/三扫描/marker 全绿）
- 直接证据（在 `origin/main` 上读过）：`apps/desktop/src/trade/time-gate.ts`（纯日程 `calculateSchedule`，118 行，三事实无门禁语义）、`intent-admission.ts`（闸门 4 只读调用 `calculateSchedule`，`input_valid=false` → `trade_invalid_argument`，窗内 → `time_window_blocked`）、`manual-desk.ts`（`submit` 只做授权 + 停机检查，无时间窗）、`sandbox-executor.ts`（风险增加走 `authorizeRiskIncrease`，拒绝抛 `TradeError`；手动单不占预算）、`strategy-a-entry.ts` / `strategy-b-entry.ts`（各有 private `pendingOrders` + `cancelPendingEntries`，策略来源取消时释放占用）、`trade-session.ts`（`now` 可注入；`nowIso()` 固定取 `new Date()`）、`trade-ipc-contract.ts`（`TradeSnapshot` 无时间字段）、`ipc-boundary.ts`（`toTradeIpcSnapshot` 逐字段白名单）、`migrations.ts`（v1–v6，`LATEST_SCHEMA_VERSION=6`）、`output/issue-38/time-gate-scope.md`（NOT VERIFIED 清单）。
- 上游来源：PMBot handoff `msg_6c1eabc044b5`；#38 issue 正文与 comment 7991335276；产§3.3；#188 正文。
- 证据等级：以上为直接证据；本契约中的时钟阈值、允许来源、ticker 周期属**推断级设计判断**（源方案无此数值），已在 §2 标注，PMBot/owner 如不同意按修订流程改常量与测试，研发不得自行放宽。

> 施工机注意：`/Users/Zhuanz1/orca/trade-keel` 本地 checkout 的 HEAD 停在旧提交 `adbfea6`，工作树是旧内容，不能在其上开工。实现者必须从 `origin/main`（c8ea1c24）新建工作区/分支。

---

## 1. 范围与不变量

**做**：可信时钟证据端口 + 门禁层结构化结果（blocked/reason/unlock_at_beijing/clock_status/domain_code）；手动与自动（A/B）新增风险入口统一走同一门禁；门禁阻断时撤销未成交入场委托、保留保护，减仓/平仓/撤单/收紧止损可用；启用/关闭持久化与 `config.change` 审计（默认启用，原子失败回滚）；`trade:snapshot` 增加最小只读字段；迁移 v7 Up/Down + 隔离测试。

**不做**（越界即返工）：
- 不接实盘/虚拟盘，不做任何交易所读写；不依赖浏览器时间；不把禁入当平仓信号；不阻降低风险操作；不新增源方案以外窗口；不复制 #57/#58 已验收链路。
- 不改 `calculateSchedule` 的窗口/DST/周末算法与现有 `trade-time-gate.test.mjs` 期望值；不改 §9.2 领域码语义；不新增 `AdmissionReasonCode` 成员；不新增 IPC 通道（保持 10 条）。
- 不做 #188 的界面展示与关闭确认交互；不预设 UI 组件/文案；如 PMBot 要设计规范，另案转 DesignBot。

**不变量**：
1. 只有一个门禁实现（新 `TimeGateService`），手动、A、B 三条风险增加路径都调用它；任何一条路径自行复算窗口都视为越界。
2. 门禁判定输入只有：持久化的 enabled、注入的可信时钟证据、`calculateSchedule`；**不得**用 `new Date()` 直接裁决、不得在 renderer 复算。
3. 可信时钟缺失/无效/过期/偏差超限/同步不健康 → `blocked=true`、`reason='clock_unavailable'`、`unlock_at_beijing=null`、`domain_code='unknown_state_reconcile_required'`（fail closed；不得由日程候选推算解锁时间）。
4. 阻断只作用于「新增风险」（`reduce_only=false` 且非平仓）；`reduce_only`/平仓/撤单/收紧止损/保护维护一律不经过阻断分支。
5. 阻断时撤单只撤 `reduce_only=0`、`exchange_order_id=null`、状态 `new|open|partially_filled` 的入场委托；不碰 `positions`、`protections`、`exit_plans`。
6. 状态与开关按 `(mode, account_id)` 隔离；跨域抛 `trade_scope_violation`。

---

## 2. 定死结论（G-01 … G-08）

### G-01 可信时钟证据端口

- 新文件 `apps/desktop/src/trade/trusted-clock.ts`，纯 TS（无 Electron/Node import）。
- 端口与证据（宿主注入，门禁只读消费）：

```ts
export type TrustedClockSource = 'synthetic_fixture' | 'host_synced';
export interface TrustedClockEvidence {
  readonly source: string;        // 必须在 TRUSTED_CLOCK_SOURCES 内，否则按不可信
  readonly observed_at: string;   // 采样时刻，RFC3339 带偏移或 Z
  readonly synced_at: string;     // 最近一次成功同步时刻
  readonly sync_healthy: boolean; // 同步健康
  readonly offset_ms: string;     // 有符号偏差（十进制字符串，ms）
}
export interface TrustedClockPort { read(now: string): TrustedClockEvidence | null; }
```

- 固定常量（**推断级**，登记于此，不得由实现自行放宽）：

```ts
TRUSTED_CLOCK_SOURCES = ['synthetic_fixture', 'host_synced']  // 其它 source 一律不可信
CLOCK_MAX_OBSERVATION_AGE_MS = 30_000   // observed_at 距判定时刻 > 30s 即过期
CLOCK_FUTURE_TOLERANCE_MS   = 2_000     // observed_at 超前判定时刻 > 2s 即无效
CLOCK_MAX_OFFSET_MS         = 2_000     // |offset_ms| > 2s 即不可信
CLOCK_MAX_SYNC_AGE_MS       = 300_000   // synced_at 距判定时刻 > 5min 即过期
```

- 校验顺序：source 白名单 → 两个时间字段可解析且有序 → observed_at 新鲜且不超前 → sync_healthy 为 true → |offset| 可解析且 ≤ 2s → synced_at ≤ 5min。任一步失败返回 `null`（不可信），不得抛异常给 UI。
- 沙盘宿主缺省证据：由宿主 `now()` 合成 `source='synthetic_fixture'`、`observed_at=now`、`synced_at=now`、`sync_healthy=true`、`offset_ms='0'`；**仅 sandbox**。demo/live 不在本票范围，缺证据即 fail closed。时钟来源与合成性必须原样出现在快照 `clock_source`，不得伪装成 `host_synced`。

### G-02 门禁结果字段与拒绝码关系

- 新文件 `apps/desktop/src/trade/time-gate-service.ts`：

```ts
export type TimeGateReason = 'open' | 'daily_window' | 'weekend_lock' | 'clock_unavailable' | 'disabled';
export interface TimeGateResult {
  readonly enabled: boolean;
  readonly blocked: boolean;
  readonly reason: TimeGateReason;
  /** 既有 §9.2 码；本模块不新增领域码。 */
  readonly domain_code: 'time_window_blocked' | 'unknown_state_reconcile_required' | null;
  /** 仅 clock 可信且 schedule 有效时给出；其余一律 null。 */
  readonly unlock_at_beijing: string | null;
  readonly clock: {
    readonly status: 'trusted' | 'unavailable';
    readonly source: string | null;
    readonly observed_at: string | null;
    readonly offset_ms: string | null;
  };
}
```

- 映射固定（测试逐条断言）：
  - `enabled=false` → `blocked=false, reason='disabled', domain_code=null, unlock=null`（仍回报 clock 状态供展示；不绕过其它风控）。
  - 时钟不可信或 `calculateSchedule.input_valid=false` → `blocked=true, reason='clock_unavailable', domain_code='unknown_state_reconcile_required', unlock=null`。
  - 苏州/每日窗口（`matches_restricted_period===true`）→ `reason` 取 `daily_window` 或 `weekend_lock`（周末按北京时间周六 00:00–周一 00:00 优先判定），`domain_code='time_window_blocked'`，`unlock=next_open_candidate_beijing`。
  - 开放 → `blocked=false, reason='open', domain_code=null, unlock=null`。
- **不新增领域码/错误码**：手动与自动拒绝统一沿用既有形态——`TradeError('trade_state_conflict', ...)` + `detail.reason_code = domain_code`（与 `sandbox-executor.ts` 的 `haltRejection` 同款）。`reason` 是**显示态原因**，只允许进快照/回执/展示，不得写入 `reason_code`、`audit_events.reason_code`、`intent payload`。
- 判定时间 `now` 必须是可信时钟采样后的同一时刻；门禁结果与随后 `admitStrategyIntent(context.now)` 使用同一个 `now`，保证「信号解释与实际拒绝原因一致」。

### G-03 入场集成（统一门禁 + 撤单语义）

| 入口 | 集成点 | 阻断时行为 |
|---|---|---|
| 手动新增风险 | `ManualDesk.submit` 在 `executor.execute` 前，仅 `reduce_only!==true && close_position!==true` 时调用门禁 | 抛 `TradeError('trade_state_conflict', '当前禁止新增风险', { reason_code: gate.domain_code })`；不执行撮合、不写订单/成交/持仓/账本 |
| 策略 A | `StrategyAEntry.enter` 入口段（owner 闸之后、同币占用之前） | 返回 `display_only`，`reason = gate.reason`；调用既有 `cancelPendingEntries(now)` 撤未成交入场单并释放策略占用；不建意图 |
| 策略 B | `StrategyBEntry.enter` 同一位置 | 同上，复用其既有 `cancelPendingEntries` |
| 降低风险 | 手动 `cancel` / `closePosition` / `reduce_only` 提交、A/B 退出 | **不检查门禁**（阻断分支永不进入），行为与现状一致 |

- 门禁注入方式：`ManualDeskOptions.time_gate`、`StrategyAEntryOptions.time_gate`、`StrategyBEntryOptions.time_gate` 均为**必填**（TypeScript 必需属性，编译层强制接线，杜绝静默放行）；宿主与既有测试的建店 helper 统一注入同一端口函数。运行时收到非函数值抛 `trade_invalid_argument`。既有测试在 helper 注入「开放态」门禁后，原期望值不得改变。
- 宿主侧清扫（`reason` 为阻断时）：`TimeGateService.refresh(now)` 撤销本作用域内 `reduce_only=0`、`exchange_order_id=null`、状态未终态的手动来源入场单（`intent payload.source` 非 `strategy_*`），只改订单状态；策略来源由各自入口的既有取消路径处理（保留其释放占用语义，不得另算一套预算释放）。
- 共享查询：把 A/B 私有的 `pendingOrders` SQL 提取为 `apps/desktop/src/trade/pending-entry-orders.ts` 的 `listPendingEntryOrders(db, scope)`，A/B 改为调用它（行为与期望值不变）；手动清扫复用同一查询。

### G-04 启用/关闭持久化与审计

- 迁移 v7 新增表：

```sql
CREATE TABLE time_gate_config (
  mode       TEXT NOT NULL,
  account_id TEXT NOT NULL,
  enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT
```

- 缺行 = 默认启用（`enabled=true`）；只持久化显式变更。`TimeGateSettings.setEnabled(scope, enabled, {actor, request_id, occurred_at, evidence})` 在**单写事务**内：作用域校验 → `request_id` 幂等（同请求同结果成功、不同结果 `trade_duplicate_id`）→ 读前值 → 写表 → `TradeRepository.appendAuditEvent`（`action='config.change'`、`entity_type='time_gate'`、`entity_id='time_gate'`、`before/after={"enabled":…}`、`reason_code=null`、`payload=JSON({source, observed_at, sync_healthy, offset_ms})`）；任一步失败整事务回滚，状态不变。审计写一律走 `appendAuditEvent`（#192 后纪律），不直写 SQL。
- 关闭只取消时间窗约束；`domain_code` 不变、其它闸门照常。恢复启用同接口。
- **Down 守卫**：表内任一行（用户显式改过启用状态）即整版本回滚报错，不静默丢选择；空表可回滚并重升。
- 表数量口径：13（12 业务 + `schema_migrations`）→ **14（13 业务 + `schema_migrations`）**；`docs/architecture/t2-execution-contract.md` §8 清单与 `trade-migration.test.mjs` 断言同步更新。

### G-05 快照最小字段（属本票，不属 #188）

- `TradeSnapshot` 增只读字段（ADR-0009 最小契约，逐字段白名单进 `toTradeIpcSnapshot`）：

```ts
readonly time_gate: {
  readonly enabled: boolean;
  readonly blocked: boolean;
  readonly reason: TimeGateReason;
  readonly unlock_at_beijing: string | null;
  readonly clock_status: 'trusted' | 'unavailable';
  readonly clock_source: string | null;
  readonly observed_at: string | null;
  readonly domain_code: 'time_window_blocked' | 'unknown_state_reconcile_required' | null;
};
```

- 本票**不新增 IPC 通道**（#188 首版约束「不新增独立 renderer 调用通道」）；关闭接口是领域/宿主 API + 审计，渲染层通道留待 #188 按 ADR-0009 决定。
- 快照读取必须无副作用：`snapshot()` 只调用 `evaluate`，不做清扫、不写库；清扫只在提交路径与宿主 tick 触发。
- `updated_at` 保持现有语义；新增字段的 `observed_at` 取时钟证据，不得用 `new Date()` 冒充。
- `renderer` 不改：新增字段对现有渲染是未知字段，类型扩展不破坏其读取；`trade-ipc.test.mjs` / `host-ipc.test.mjs` 的快照断言按新白名单更新。

### G-06 宿主时钟与清扫节拍

- `TradeSessionOptions` 增：`clockEvidence?: () => TrustedClockEvidence | null`（沙盘缺省合成见 G-01）、`timeGateTickMs?: number`（缺省 `30_000`，`0` 关闭节拍）。
- `TradeSession` 暴露 `refreshTimeGate(): { result, canceled: string[] }`：取一次可信时钟 → `TimeGateService.evaluate` → 仅在 `blocked` 时清扫手动未成交入场单。主机 `main/index.ts` 在构造会话后启动 `setInterval(refreshTimeGate, tickMs)`，退出/关闭时 `clearInterval`，`unref()`；同一时刻最多一个清扫在跑（布尔护栏），异常经脱敏 logger 记录，不输出凭证/路径。
- 测试用注入时钟与假调度器，不依赖真实 30s 等待；ticker 存在性由一次「假时间推进 → 清扫发生」用例证明。

### G-07 分支处置与复用边界

- 遗留远端分支 `feat/be-issue38-time-gate`（head `e0f4ba78533cdc0384fcc39e32fab362f9626541`）**处置：删除**。直接证据：`time-gate.ts` / `trade-time-gate.test.mjs` / `output/issue-38/time-gate-scope.md` 与 main 逐字一致（`git diff origin/main..origin/feat/be-issue38-time-gate -- <这三者>` 为空）；其余差异只是该分支停在旧基线、缺 main 后续文件，无独有内容。远端分支删除属合并权限，由 PMBot 执行，本票不引用该分支、不 rebase、不合并它。
- 复用 #57/#58：拒绝原因沿既有码（`time_window_blocked` / `unknown_state_reconcile_required`）；A/B 的 owner 闸、同币占用、预算闸门不动；时间门禁插在 owner 闸之后、同币之前。
- **#188**：界面展示与关闭确认交互不在本票；本票只保证 `trade:snapshot.time_gate` 字段与后端关闭 API 可用。DesignBot 不派工，FrontendBot 不派工。

### G-08 证据包（REQ-G-06 八项）

`output/issue-38/`（保留既有 `time-gate-scope.md` 作为历史边界，不改写）：

```
CONTRACT-v1.md     契约副本（与 /tmp 版本 cmp 一致；README 记 sha256）
README.md          目标/范围/结论/命令/哈希/head/tree/基线
TEST-RESULTS.md    命令 + 输出摘要（before/after 用例数）
CONFIG-MIGRATION.md v7 Up/Down 证据、表数量口径、隔离测试、端口 N/A 理由
SAMPLES.md         六类样本判定表
samples/S38-01.json … S38-06.json
UI-CHECKS.md       「N/A：本票无界面变更，#188 负责」
KNOWN-ISSUES.md    已知问题、本版不做、Q3/owner 门说明
```

必跑：`apps/desktop` 下 `npm run typecheck`、`npm test`（含 build + `node --test test/*.test.mjs` + `scan:ipc`/`scan:storage`/`scan:trade`）、`npm run evidence:marker`。基线 c8ea1c24 实测 780/780。

---

## 3. 写入白名单与分流

### 3.1 BackendBot（唯一实现者）

新增：
- `apps/desktop/src/trade/trusted-clock.ts`
- `apps/desktop/src/trade/time-gate-service.ts`
- `apps/desktop/src/trade/pending-entry-orders.ts`
- `apps/desktop/test/trade-trusted-clock.test.mjs`
- `apps/desktop/test/trade-time-gate-service.test.mjs`
- `output/issue-38/*`（八项，含样本）

修改：
- `apps/desktop/src/storage/migrations.ts`（追加 v7；不动 v1–v6）
- `apps/desktop/src/trade/trade-ipc-contract.ts`（`TradeSnapshot.time_gate`）
- `apps/desktop/src/main/ipc-boundary.ts`（白名单逐字段拷贝）
- `apps/desktop/src/main/trade-session.ts`（时钟选项、`time_gate` 组装、`refreshTimeGate`）
- `apps/desktop/src/main/index.ts`（ticker 启动/清理）
- `apps/desktop/src/trade/manual-desk.ts`（submit 门禁、手动清扫）
- `apps/desktop/src/trade/strategy-a-entry.ts` / `strategy-b-entry.ts`（入口门禁 + 改用共享 `listPendingEntryOrders`；其余逻辑零改动）
- `apps/desktop/src/trade/index.ts`（导出）
- `docs/architecture/t2-execution-contract.md`（§8 表清单/数量、§12 快照字段一行）
- 既有测试增补：`trade-migration.test.mjs`（v7/数量 14/Down 列表）、`trade-ipc.test.mjs` + `host-ipc.test.mjs`（快照新字段）、`trade-manual-desk.test.mjs`（门禁阻断/降险不受阻）、`trade-strategy-a-entry.test.mjs` + `trade-strategy-b-entry.test.mjs`（阻断 display_only/撤单/释放）
- **不动** `time-gate.ts` 与 `trade-time-gate.test.mjs`；不动 `intent-admission.ts` 的判定语义（其闸门 4 保持防线，调用方传同一个可信 `now`）。

禁止：新增 IPC 通道或改 `ipc-manifest.ts` 通道集；新增领域码/`AdmissionReasonCode` 成员/`TradeErrorCode` 成员；改 v1–v6 迁移；改 `capital-budget`、`same-coin-priority` 语义；直写 `audit_events` SQL；在 renderer 复算窗口。

### 3.2 FrontendBot / DesignBot

本票无界面切片，不派工；#188 单独走 DesignBot → FrontendBot。

### 3.3 共享文件

`trade-session.ts`、`trade-ipc-contract.ts`、`ipc-boundary.ts`、`migrations.ts` 均为单执行者顺序写入；当前无其它开放 PR，无并行冲突。

---

## 4. 六类样本（固定）

| 样本 | 场景 | 期望 |
|---|---|---|
| S38-01 | 冬令时每日窗口（北京时间 04:45–05:15 内） | `blocked=true, reason='daily_window', domain='time_window_blocked'`，`unlock_at_beijing` 为该窗结束的北京时间；手动/A/B 均拒绝、零订单零账本，手动平仓仍成功 |
| S38-02 | 夏令时窗口（03:45–04:15）与切换日 | 同上，窗口按 `America/New_York` 自动前移；`calculateSchedule` 期望值不变 |
| S38-03 | 周末锁定（北京时间周六 00:00–周一 00:00） | `reason='weekend_lock'`，解锁为北京时间周一 00:00；周末内窗口不重复判定 |
| S38-04 | 触发在窗外交付在窗内（手动/A/B） | 提交时刻被拒 `time_window_blocked`；不补单、不追单；未成交入场单被撤销、保护保留 |
| S38-05 | 时钟缺失/过期/偏差超限/同步不健康/时区数据异常 | `blocked=true, reason='clock_unavailable', domain='unknown_state_reconcile_required', unlock=null`；不为任何候选推算解锁；减仓/平仓/撤单可用 |
| S38-06 | 显式关闭后窗口内提交，再恢复启用 | 关闭时 `reason='disabled'`、允许新增风险（其它闸门照常）；恢复后窗口内重新拒绝；两次 `config.change` 审计各一条，失败注入时状态与审计都不变 |

样本 JSON 只放输入摘要与期望字段（脱敏、无路径/凭证）；测试直接读取同一份 JSON 断言，不手抄第二份期望值。

---

## 5. 自动化断言（ReviewBot 逐条核对）

- A1 可信时钟六种不可信输入（缺 source/未知 source/observed 过旧/observed 超前/sync_healthy=false/offset 超限/synced 过旧）均返回不可信；成功路径 `status='trusted'`。
- A2 门禁四态映射（open/daily_window/weekend_lock/clock_unavailable/disabled）与 `domain_code`、`unlock` 规则逐条一致。
- A3 时区/夏令时/周末/窗口边界与既有 `calculateSchedule` 结果一致（复用既有测试期望，不改其值）。
- A4 手动门禁：阻断抛 `trade_state_conflict` + `detail.reason_code`，无订单/成交/持仓/账本写入；`reduce_only`/平仓/撤单不受阻。
- A5 策略 A 阻断：`display_only(reason)`、零意图；未成交入场单被撤、策略占用释放；owner/同币/预算逻辑未变（既有用例全绿）。
- A6 策略 B 同上。
- A7 触发窗外、提交窗内：提交被拒；不补单；既有 `intent` 状态与撤销结果自洽。
- A8 时钟不可信 fail-closed：解锁为 null、不推算；清扫仍执行；降险可用。
- A9 v7 Up：STRICT/PK/FK/CHECK；缺行默认启用；Down 有行报错库不变、空表可回滚重升；跨账户隔离。
- A10 开关：关闭后窗内允许增风险、`reason='disabled'`；恢复后重新拒绝；`config.change` 幂等、失败原子回滚。
- A11 快照：`time_gate` 九字段齐全、逐字段白名单拷贝、无路径/凭证；读取无副作用（调用前后库状态不变）。
- A12 一致性：快照 `reason/domain_code/unlock` 与实际拒绝原因取同一 `TimeGateResult`；A/B/手动三处一致。
- A13 宿主 tick：假时间推进进入窗口后清扫一次、仅撤手动入场单、deny 不重复清扫；退出时定时器清理。
- A14 接线强制：`time_gate` 选项为必填属性（类型层）；运行时非函数值抛 `trade_invalid_argument`；既有入口测试注入开放态门禁后期望值不变。
- A15 无新增领域码/`TradeErrorCode`/IPC 通道；`npm run typecheck` 0、`npm test` 全绿且 >780、三扫描 0、`evidence:marker` 0。
- A16 证据包八项齐备、CONTRACT sha256 一致、`UI-CHECKS.md` 写 N/A；样本 JSON 直读。

---

## 6. 冻结与复核流程

1. BackendBot 完成 → `output/issue-38/README.md` 写 head/tree/base/命令/契约 sha256 → 向 ArchBot 回报「阶段完成」。
2. ArchBot 冻结：逐文件核对白名单、A1–A16 证据、契约 sha256、工作树干净；冻结后实现者不得再改。
3. ArchBot 派 ReviewBot 独立只读复核，输出 `AUDIT_VALID` / `AUDIT_INVALID`（带失败断言编号）。
4. `AUDIT_VALID` 后 ArchBot 回报 PMBot：建 PR、merge commit 合入、删两个远端任务分支（本票分支与遗留 `feat/be-issue38-time-gate`）、关 #38。ArchBot 不 merge、不删分支、不关票。

---

## 7. 待决与需 PMBot 处置

1. **遗留远端分支删除**：`feat/be-issue38-time-gate` 无独有内容（证据见 G-07），请由你（合并权限方）在合并本票时一并删除；ArchBot 不执行删除。
2. **时钟阈值与 ticker 周期**（30s/2s/5min、30s tick）为本契约推断级常量；如 owner/你要求不同值，请在开工前回复，否则按此冻结。
3. **关闭接口的渲染层通道**：本票按 #188「首版不新增独立通道」不做；若 #188 需要，由 #188 按 ADR-0009 另案冻结。

---

## 8. 下一责任人

- 契约：ArchBot（本文件）。
- 实现：BackendBot（从 `origin/main` c8ea1c24 新建工作区/分支；单执行者）。
- 独立复核：ReviewBot（ArchBot 冻结后派工）。
- 合并/删分支/关票/状态：PMBot。
