# #261 交付说明：预算参数配置入口与预算重算 `config.change` 审计接线（G8 承接，契约 v1）

> 契约（唯一实现依据）：`docs/architecture/issue-261-budget-config-entry-contract.md` **v1**
> （317 行 / 42691 字节 / sha256 `3d66cd0cb85dd69518aafd9f5a6bca7e10984668ba61e642b028074fb2b00b0f`，实测核对）。
> 基线：`origin/main` = `e30cdc28cdfb7cb984d06f095a6f306aa1589f40`（契约合入 PR #265 merge commit）。
> 分支：`zengyufei/trade-keel-261-budget-config-entry`；只本地提交，不推送、不开 PR、不合并 main。
> 注记：本票**只清 #39 G8 承接**（预算参数重算 `config.change` 接线），**不重开 #39**。

## 1. 范围与交付文件（白名单 4 项）

| 文件 | 变更 | 说明 |
| :--- | :--- | :--- |
| `apps/desktop/src/trade/capital-budget.ts` | M（仅追加） | 仅追加 `CapitalBudgetBook.clone()` 一个方法（同作用域、同状态深拷贝）；既有行 0 改动，公式 / 阈值 / 常量 / 既有校验 / 既有错误码不变 |
| `apps/desktop/src/main/capital-budget-config-service.ts` | A | `CapitalBudgetConfigService`（`boundScope` / `snapshot` / `history` / `configure`）+ `BudgetConfigChangeResult` / `CapitalBudgetConfigServiceOptions`；候选副本预演 → 事务内写审计 → 提交成功后替换账本；不读时钟、不读不写网络 / 文件 / 环境变量 / 凭证 |
| `apps/desktop/test/trade-issue-261-budget-config-entry.test.mjs` | A | BC-01…BC-14 共 14 条自动化断言；本地临时 SQLite + 合成 `acct_drill_261` / `acct_other` scope + 固定 `occurred_at` |
| `output/issue-261/**` | A | 本文件、`assertion-matrix.md`、`logs/`（十六项门禁日志与测试摘要） |

白名单外文件零改动（含既有测试、规则源、仓储、ipc-manifest、host-ipc、renderer、preload、storage、docs、contracts、`output/issue-39/**`）。

## 2. 关键口径

- 入口形态 = **甲（主进程服务入口，不做界面）**：零 IPC / preload / renderer / UI 改动；IPC 通道仍 13。
- 领域最小追加 `CapitalBudgetBook.clone()`：复制 `initialCapital` / `reserveRatio` / `realizedPnl` / `netDeposit` / `netWithdrawal`、占用账本逐条 `commit`、`availableBalanceSource` / `externalAvailableBalance`、`recomputeReason` / `recomputedAt` / `lastRecord`、`records` 副本、`appliedLedgerEntries` 副本、`scope` 同值；零 IO、不读时钟。
- `configure` 固定顺序：① scope → ② 上下文形态（`^[A-Za-z0-9_.:@-]{1,128}$` / `Date.parse`）→ ③ 至少提供 `reserve_ratio` 或 `initial_capital` 之一 → ④ `repository.writeTransaction`：候选 `clone()` → `candidate.configure`（领域校验原样抛出）→ `findAuditEventByRequest(scope, request_id, 'config.change', 'config')` 命中按内容匹配（重放或 `trade_duplicate_id`）→ 参数未变化 `changed=false` 零写零替换 → 实际变化 `event_id = config.change:capital_budget:<request_id>` 经 `toBudgetConfigAuditEvent` + `TradeRepository.appendAuditEvent` 落库（显式 11 列 + `reason_code: null`）→ ⑤ **事务提交成功后**才 `this.book = candidate`；异常原样上抛、事务回滚、账本不变。
- 错误码全部沿用既有：`trade_invalid_argument` / `trade_invalid_decimal` / `trade_scope_violation` / `trade_duplicate_id`，不新增错误码。
- 不写 `risk_state`、不新增表 / 列 / 迁移（`LATEST_SCHEMA_VERSION` = 8、`MIGRATIONS.length` = 8 不变）、不新增 action / `entity_type` / `reason_code`。

## 3. 门禁读数（十六项全量复跑）

执行方式：`apps/desktop` 下 `sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run <script>`。
依赖：`apps/desktop/node_modules` 以同 `package-lock.json`（sha256 `c8d0eb133233cff75b9971cf717e132d8edf8425725ad1fa084df8511829ebda`）的只读依赖 `cp -cR` 克隆补齐并保留。
门禁为**清依赖前所测**（本切片未清理 `node_modules` 与 `dist`，清理时点：无）。

| # | 门禁 | rc | 日志 |
| :--- | :--- | ---: | :--- |
| 1 | `npm test`（= build + 全量 node --test + scan:ipc + scan:storage + scan:trade） | 0 | `logs/test.log` |
| 2 | `typecheck` | 0 | `logs/typecheck.log` |
| 3 | `build` | 0 | `logs/build.log` |
| 4 | `scan:ipc` | 0 | `logs/scan_ipc.log` |
| 5 | `scan:storage` | 0 | `logs/scan_storage.log` |
| 6 | `scan:trade` | 0 | `logs/scan_trade.log` |
| 7 | `scan:credential` | 0 | `logs/scan_credential.log` |
| 8 | `scan:live` | 0 | `logs/scan_live.log` |
| 9 | `scan:safety` | 0 | `logs/scan_safety.log` |
| 10 | `scan:compat` | 0 | `logs/scan_compat.log` |
| 11 | `scan:health` | 0 | `logs/scan_health.log` |
| 12 | `scan:recovery` | 0 | `logs/scan_recovery.log` |
| 13 | `evidence:marker` | 0 | `logs/evidence_marker.log` |
| 14 | `drill:live-health` | 0 | `logs/drill_live-health.log` |
| 15 | `drill:live-safety` | 0 | `logs/drill_live-safety.log` |
| 16 | `drill:recovery` | 0 | `logs/drill_recovery.log` |

全量测试摘要（`logs/test.log`）：

```
tests 1302
pass 1302
fail 0
cancelled 0
skipped 0
todo 0
```

基线 1288 + 新增 14（BC-01…BC-14）= 1302；无 `.skip` / `.only`，未删既有断言、未新增或放宽门禁。
三项边界扫描（`scan:ipc` / `scan:storage` / `scan:trade`）均 0 违规。

## 4. 已知限制（契约 A3 / Q-261-1…8）

- **不写 `risk_state`、配置不持久化**：服务账本为进程内状态，重启后回到构造初值；持久证据只有 `config.change` 审计行。
- 策略 A / B 当前不消费本服务配置；生产装配、策略账本消费本服务配置、跨重启持久化属后续装配票（另出契约版本）。
- `assertCapitalAfterDebit` 分支经本入口不可达（入口只暴露 `configure`，账本 `realized_pnl` / 入出金 / 占用恒为构造初值）；不造后门入口、不删既有分支。
- 非沙盘模式下调用方仍可按领域既有口径传入 `initial_capital`（`configure` 既有行为不收紧，Q-261-3）。

## 5. 本版不做

- IPC / preload / renderer / 界面（另开票走 DesignBot 界面契约 + ADR-0009 三件套）。
- 新表 / 新列 / 新迁移；新审计 action / 新 `entity_type` / 新 `reason_code`。
- 改 `capital-budget.ts` 的公式 / 阈值 / 常量 / 既有校验 / 既有错误码 / 既有方法。
- 写 `risk_state` 或任何业务表；实盘 / 交易所写请求 / 真实凭证。
- 覆盖 #39 其他缺口（G1–G7、G9、G10）；重开 #39。
- 新增 git 历史 diff 守卫（切片边界由评审按 diff 核对，`static-boundary-guard-rule.md` §1.2）。

## 6. 与契约的偏离

无（0 项）。
