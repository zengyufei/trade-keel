# Issue #60 / REQ-T6-02 意图准入判定与拒绝路径 — 验证记录

## 1. 基线与交付 SHA（冻结口径）

- 授权基线 / `origin/main`：`5f1f79b2044fe845e584bbd80edb94d85aae7dc4`（开工前用 `git log -1 --oneline --decorate` 核实 `origin/main`、`origin/HEAD`、`main` 均指向它）。
- 开工时 worktree：`/Users/Zhuanz1/orca/workspaces/trade-keel/albacore`，分支 `feat-intent-admission-rejection`，`git status --short --branch` 仅输出 `## feat-intent-admission-rejection`（干净）。
- **冻结实现 SHA（代码 + 测试）**：`c995d11d90aa40e203fe8bffbe35aca19ea77f61`（`feat(trade): add pure intent admission decision and rejection path (#60)`）。
- 证据提交：在冻结实现 SHA 之上**仅**新增本文件 `output/issue-60/README.md`；`git diff --stat <冻结实现 SHA>..HEAD` 只列出本 README，故代码冻结状态以 `c995d11d90aa40e203fe8bffbe35aca19ea77f61` 为准。PR head 指向包含本 README 的分支头，PR 与最终回报里给出其实际 SHA。

## 2. 环境与禁网证明

- OS：macOS；Node `v24.11.1`。
- 依赖：本工作区没有 `node_modules`，**未联网安装或下载任何依赖**。验证期间临时把同机已存在的离线依赖
  `/Users/Zhuanz1/orca/wt-qa-192/apps/desktop/node_modules` 以符号链接挂到 `apps/desktop/node_modules`
  （只读复用），验证与提交前已删除该链接（未进入提交）。
- 禁网方式：全部构建、类型检查、测试与扫描都在
  `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行。
- 禁网 profile 可证伪的探针（同一 profile）：
  - 建连探针：`sandbox-exec -p '(version 1) (deny network*) (allow default)' node -e "require('node:net').connect(443,'1.1.1.1')…"`
    → 输出 `DENIED EPERM`，退出码 `0`（错误分支按预期命中，证明 deny network 生效）。
  - 本地执行探针：同一 profile 下 `node -e "console.log('local exec ok')"` → `local exec ok`，退出码 `0`（证明 profile 不是拒绝执行）。
- 仅使用合成 fixture 与本地假端口；未连接任何交易 API、外网或读取真实凭证。

## 3. 实现概要

- 新文件 `apps/desktop/src/trade/intent-admission.ts`（经 `apps/desktop/src/trade/index.ts` 导出）。
- 唯一入口 `admitIntent(intent, snapshot, context): IntentAdmissionDecision`；`admitManualIntent` / `admitStrategyIntent`
  只是标注 `source` 后调用**同一** `admitIntent`，判定结果逐字段相同（`admission:<mode>:<account>:<intent_id>` 不含来源）。
- 纯判定：只读入参、只读调用 #34 权威实现，不持有提交端口 / 连接器 / 网络客户端，不写订单、不占预算、不改阈值。
  构建产物 `dist/trade/intent-admission.js` 的 `require` 只有 `./account-risk`、`./capital-budget`、`./time-gate`。
- 只读消费的权威实现：`evaluateAccountRisk`（含 `risk_trading_disarmed` 臂闸门所在的 arm 状态判定与各风险阈值）、
  `calculateAccountRiskBase`、`checkBudgetAvailability`、`calculateSchedule`、`normalizeHaltFlags`。本模块未定义、复制或重算任何阈值；
  `single_trade_risk_rate` 不传，沿用 evaluator 自身默认值。
- 快照端口（纯输入，D3）：`AdmissionSnapshot` 含 `source`（固定 `synthetic_fixture`）、`schema_version`、`as_of`，
  逐字段 `{state: 'known'|'unknown'|'stale', value}`；字段缺失 / 非记录 / 解析失败一律按 `unknown`，绝不以零、空值或空集合代填。
  显式常量：`ADMISSION_MAX_DATA_AGE_MS = 60_000`、`ADMISSION_SNAPSHOT_SCHEMA_VERSION = 1`、`ADMISSION_CONFIG_VERSION = 'admission-config-v1'`
  （测试固定这些值）。
- 判定顺序（第一个失败闸门的码是唯一对外拒绝码）：
  1. 输入形态与版本：意图形态（参数层码 `trade_invalid_argument`）；快照 `source`/`schema_version`（不符 → `unknown_state_reconcile_required`）。
  2. 增风险类的状态 known+fresh：`(account / config known 且版本匹配 / positions known 且可解析 / pending_entries known)` 与 `as_of` 新鲜度
     （账户 / 配置 / 快照 → `unknown_state_reconcile_required`；持仓 / 待入场风险 → `risk_unknown_position`）。
  3. 授权白名单：注入的 #35 `InstrumentAuthorization.checkRiskIncrease` 端口（原样返回 `product_unauthorized` / `short_not_supported`）。
  4. 时间窗：`calculateSchedule` 命中禁止时段 → `time_window_blocked`。
  5. 预算：`checkBudgetAvailability` → `risk_budget_exhausted` / `risk_insufficient_balance`。
  6. arm 闸门 + #34 风险阈值：`armed !== true` → `risk_trading_disarmed`；否则 `evaluateAccountRisk` 原样返回其拒绝码。
- 减仓 / 平仓 / 撤单：按持仓事实复核方向（`reduce_only === true`、方向与持仓相反、数量不超过现有持仓、快照新鲜）。
  成立则放行，**不经过**白名单 / 时间窗 / 预算 / 阈值闸门；任一前提不成立或方向无法判定，按「增风险」处理并走完整序列（fail closed）。
  `risk_context_version` 在降风险路径可为 `null`（配置未知时不阻断降风险）。判定不修改意图、快照、预算或配置。
- 拒绝码只用契约 §9.2 既有领域码（及 §9.2.1 参数层码 `trade_invalid_argument`）；v2 的六个大写类别**不写入** `reason_code` 与审计 `payload`。
- 脱敏理由：`ADMISSION_SAFE_REASONS` 每码一句固定文案（无数字、无账户内容）；注入端口抛出的异常不外泄，统一映射为
  `unknown_state_reconcile_required`。审计事件写入失败**不吞异常**（让调用方感知），避免静默丢记录。
- 判定事件：每次判定恰好一条结构化事件交给 `context.sink`；`createRepositoryAdmissionSink` 按仓库 `audit_events` 约定只把**拒绝**
  落行为 `action='risk.reject'`、`entity_type='order_intent'`，`event_id = risk.reject:admission:<intent_id>`（幂等），
  `payload` 仅含 `decision_id/source/intent_class/safe_reason/risk_context_version`。通过判定不落审计行（§9.1 动作集无「准入通过」动作，
  留痕由真正的提交路径负责）。

### 映射表（D1，实际 `reason_code`）

| v2 追溯标签（仅文档，不入码/不入 payload） | 本实现实际可发的 `reason_code` |
| :--- | :--- |
| INVALID_INTENT | `trade_invalid_argument`（参数层码） |
| RISK_STATE_UNKNOWN | `risk_unknown_position`、`unknown_state_reconcile_required`（保持区分） |
| NOT_ALLOWLISTED | `product_unauthorized`、`short_not_supported`（保持区分；不使用授权变更码 `whitelist_denied`） |
| OUTSIDE_ALLOWED_WINDOW | `time_window_blocked` |
| BUDGET_EXCEEDED | `risk_budget_exhausted`、`risk_insufficient_balance`（保持区分） |
| RISK_LIMIT_EXCEEDED | `risk_trade_limit`、`risk_total_limit`、`risk_daily_stop`、`risk_weekly_stop`、`risk_drawdown_stop`（evaluator 实际输出的既有码，保持区分） |
| 契约外保留 | `risk_trading_disarmed`（arm 闸门，独立于限额码） |

未新增任何领域码或同义拼写；`whitelist_denied` 不在可发集合内（有测试断言）。

## 4. 命令与退出码（全部在禁网 sandbox 下，符号链接依赖生效期间）

| 命令（工作目录 `apps/desktop`，除注明外） | 退出码 | 结果摘要 |
| :--- | :--- | :--- |
| `sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck` | 0 | `tsc -p tsconfig.json --noEmit` 无错误 |
| 同上 profile `npm run build` | 0 | `tsc` + `scripts/build-bundles.mjs` + 拷贝 renderer 资源 |
| 同上 profile `node --test test/trade-intent-admission.test.mjs` | 0 | 23 tests / 23 pass / 0 fail |
| 同上 profile `npm test`（build + 全部 `test/*.test.mjs` + `scan:ipc` + `scan:storage` + `scan:trade`） | 0 | 531 tests / 531 pass / 0 fail；IPC / storage / 交易边界扫描均 0 违规 |
| 同上 profile `npm run scan:trade` | 0 | 扫描 `src/trade/**` 与 `dist/trade/**`，0 违规 |
| `git diff --check`（仓库根目录） | 0 | 无空白 / 冲突标记问题 |
| 禁网探针（建连 / 本地执行，见 §2） | 0 / 0 | `DENIED EPERM` / `local exec ok` |

## 5. 关键断言（`apps/desktop/test/trade-intent-admission.test.mjs`，23 个测试）

- 同入口：`admitManualIntent`、`admitStrategyIntent('strategy_a')`、`admitStrategyIntent('strategy_b')` 对同一意图给出深度相等的判定；7 类场景下手动与策略结果深度相等。
- 映射表逐行：每个类别至少一条测试命中其实际 `reason_code`；`risk_trade_limit` ≠ `risk_total_limit`；`risk_daily_stop` / `risk_weekly_stop` / `risk_drawdown_stop` 互不顶替且不等于 `risk_total_limit`；
  `risk_budget_exhausted` ≠ `risk_insufficient_balance`；`risk_unknown_position` ≠ `unknown_state_reconcile_required`；`product_unauthorized` ≠ `short_not_supported` ≠ `trade_invalid_argument`；
  `risk_trading_disarmed` 独立于 `risk_trade_limit` 与 `unknown_state_reconcile_required`。
- unknown / stale 矩阵（20 个用例）：账户缺失 / unknown / stale、停机锁不可解析、配置缺失 / unknown / 版本不一致 / `armed` 非布尔、`schema_version` 不一致、
  来源非 `synthetic_fixture`、`as_of` 不可解析 / 未来 / 陈旧 → `unknown_state_reconcile_required`；持仓缺失 / unknown / stale / 解析错误 / 重复品种、
  待入场风险缺失 / 解析错误 → `risk_unknown_position`。零值 / 空集合快照不放行；状态被重新确认后同一意图恢复放行。
- 固定顺序与优先级：状态未知 > 白名单 > 时间窗 > 预算 > arm > 风险阈值（逐对构造同时触发多个闸门的输入，断言只出现第一个失败码）。
- 降风险通道：在「白名单拒绝 + 禁止时段 + 预算枯竭 + 停机锁 + 未 arm」同时成立时，减仓 / 平仓 / 撤单仍放行，且预算快照指纹与持仓阈值快照前后相等；
  同向加仓、数量超持仓、未声明 `reduce_only`、无持仓品种均按增风险处理（拿到白名单码而非降风险放行）；
  方向不可判（持仓未知）的 `close`/`reduce_only` 归为 `increase_risk` 并以 `risk_unknown_position` 拒绝。
- 零副作用与审计（真实 SQLite 迁移库，`withReplayDatabase`）：拒绝后 `orders` / `order_intents` / `positions` / `ledger_entries` / `risk_state` 行与内容前后一致；
  `audit_events` 仅新增 1 行，`action='risk.reject'`、`entity_type='order_intent'`、`entity_id`/`request_id` 对应意图与关联请求、`reason_code='product_unauthorized'`；
  `payload` 键仅为 `decision_id/intent_class/risk_context_version/safe_reason/source`；同一意图重复拒绝仍只有 1 行（幂等 `event_id`）；通过判定不写审计行。
- 脱敏：注入白名单端口抛出的异常消息含凭证哨兵 `sk-sentinel-…` 与 `Bearer` → 判定只返回固定 `safe_reason`，判定对象与事件序列化后均不含哨兵、`Bearer`、`sk-`；
  审计 `payload` 不含预算总额、持仓数量或哨兵；`ADMISSION_SAFE_REASONS` 文案不含数字。
- 能力边界：源码与构建产物均不含 `fetch(`、`WebSocket`、`XMLHttpRequest`、`node:`、外部 URL；构建产物 `require` 仅 `./account-risk`、`./capital-budget`、`./time-gate`。
- 审计写入失败时 `admitIntent` 抛错（不静默通过）。
- 样本自检：`calculateSchedule(NOW)` 允许、`calculateSchedule(BLOCKED_NOW)` 禁止；常量值与 D3 一致（60_000 / `synthetic_fixture` / 1 / `admission-config-v1`）。

## 6. 范围边界与未决项

- 本票不实现下单 / 订单同步（#61）：未把 `admitIntent` 接入 `ManualDesk.submit` 或 `StrategyAEntry` 的提交路径；已提供 `admissionRejectionBridge(decision)`
  供 #61 挂到既有 `prepareSubmission` admission 钩子。
- 真实 OKX demo 账户 / 仓位数据源不在 #60（D3）：本票只提供调用方注入的合成快照端口与明确的最大数据年龄常量；接入真实数据源需另行立项。
- PR checks / review：合并前未自批、未合并、未部署；仓库未配置 CI，需由协调者 / 审查者确认。
- 未验证项：真实 Electron 窗口 / 打包应用（本票只涉及纯领域判定，未改变 host/IPC 路径）。
