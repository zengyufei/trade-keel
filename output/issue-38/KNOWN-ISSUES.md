# 已知问题与本版不做的范围（#38）

## Q3：可信时钟来源与阈值

- 契约 §2 已声明：时钟阈值（30s 观测新鲜度 / 2s 超前容忍 / 2s 偏差上限 / 5min 同步年龄）、允许来源白名单与 30s ticker 周期均为**推断级设计判断**，不得由实现自行放宽；owner/PMBot 如不同意须走修订流程改常量与测试。
- 本票只实现 `TrustedClockPort` 消费面：宿主注入 `clockEvidence`，门禁只读校验。
- **sandbox** 缺省由宿主 `now()` 合成 `source='synthetic_fixture'`、`observed_at=synced_at=now`、`sync_healthy=true`、`offset_ms='0'`；该合成性原样进快照 `clock_source`，不伪装 `host_synced`。
- **demo / live** 未接真实时钟证据源：缺 `clockEvidence` 时 `read()` 返回 `null`，门禁一律 `blocked=true`、`reason='clock_unavailable'`、`domain_code='unknown_state_reconcile_required'`、`unlock=null`。这两模式本就没有写通道（返回 `trade_mode_not_executable`），本票不改其语义，也无端到端验证。
- 真实 NTP / 交易所时间同步健康证据不在本票范围；接入时须由宿主提供可验证的来源、同步时刻与偏差，且不得放宽白名单。

## 契约计数差异（A11）

- 契约 G-05 的 `TradeTimeGateView` 接口实际列出 8 个只读属性：`enabled` / `blocked` / `reason` / `unlock_at_beijing` / `clock_status` / `clock_source` / `observed_at` / `domain_code`。实现与测试均按这 8 项落地；`trade-ipc.test.mjs` 的 `Object.keys(snapshot.time_gate)` 断言即 8 项。
- 契约 A11 的「九字段」表述与 G-05 接口清单不一致。本票不新增第九个字段、不新增任何码，也不改接口或快照白名单。
- 该差异留待 ArchBot 冻结复核时裁定：若 A11 意图为增加字段，须走契约修订并同步接口、白名单与测试；本票按 G-05 接口 8 项交付。

## owner 门说明（与 #58 的先后关系）

- 策略 A / 策略 B 的入口顺序固定为：**owner 闸 → 时间门禁 → 同币占用 → 准入/预算**。
- owner 不是本策略时，先返回既有 owner 显示态（策略 B 为 `reason='auto_open_owner_not_strategy_b'`，策略 A 为既有 owner 显示态），**不调用时间门禁、不写门禁回执**；这是 #58 既有语义，本票未改。
- 因此「非 owner 且处于禁入窗口」时，展示原因是 owner 而非时间；这不是漏判——非 owner 本来就不会新增风险。owner 正确时门禁才生效。
- `reason` 是显示态原因，只进快照/回执/展示；`audit_events.reason_code` 与 intent payload 只落 `domain_code`（`time_window_blocked` / `unknown_state_reconcile_required`），不落 `daily_window` / `weekend_lock` / `clock_unavailable` / `disabled`。

## 手动门禁位置

- `ManualDesk.submit` 在**参数校验后、`assertNoForeignPosition` 之前**调用门禁：窗口期不提前暴露「是否存在外部仓/一致性」等其它前置判断，阻断原因单一。
- 仅 `reduce_only !== true && close_position !== true` 时调用；阻断抛 `TradeError('trade_state_conflict', '当前禁止新增风险', { reason_code: gate.domain_code })`，不执行撮合、不写订单/成交/持仓/账本。
- 撤单、平仓、`reduce_only` 提交不进门禁。

## 清扫范围与节拍

- `TimeGateService.refresh(now)` 仅在 `blocked=true` 时清扫：本作用域内 `reduce_only=0`、`exchange_order_id IS NULL`、状态未终态、`intent payload.source` 非 `strategy_*` 的手动来源入场单；只改订单状态。
- 策略来源的未成交入场单由策略 A/B 入口既有 `cancelPendingEntries` 处理（走共享 `listPendingEntryOrders` 查询），保留其释放占用语义；不另算预算释放。
- reduce-only 单不撤；保护单不属于清扫对象。
- 宿主 `setInterval(refreshTimeGate, tickMs)`：`unref()`、单飞布尔护栏（同一时刻最多一个清扫）、异常经脱敏 logger 记录；`before-quit` 与会话切换时 `clearInterval`。`tickMs=0` 不启动。
- 快照 `snapshot()` 只 `evaluate`、不清扫、不写库；`observed_at` 取时钟证据值，不用 `new Date()` 冒充。

## 本版不做

- 界面展示、关闭确认交互与渲染层关闭通道：由 #188 按 ADR-0009 决定；本票不新增 IPC 通道、不改 `ipc-manifest.ts`。
- 渲染进程复算窗口：禁止；渲染只读快照字段。
- 修改 `calculateSchedule` 语义或 `time-gate.ts` / `trade-time-gate.test.mjs`：均未改动。
- 新增领域码、`AdmissionReasonCode` / `TradeErrorCode` 成员：未新增，复用既有码。
- 改 v1–v6 迁移：未改；只追加 v7。
- 改 `capital-budget` / `same-coin-priority` 语义：未改。
- 直写 `audit_events` SQL：未使用；审计一律走 `TradeRepository.appendAuditEvent`。
- demo / live 的时间门禁端到端：无时钟证据源，按 fail closed 处理，未验证放行路径。

## 交付纪律

- 本证据包冻结后实现者不得再改；如需变更常量/语义，先由 ArchBot 走契约修订。
- 本票不 push、不开 PR、不合并、不删远端分支、不关闭 #38；遗留远端分支 `feat/be-issue38-time-gate` 的删除属 PMBot 合并权限。
