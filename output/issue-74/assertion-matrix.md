# Issue #74 断言矩阵（MH-01…MH-11）

测试文件：`apps/desktop/test/trade-issue-74-managed-halt.test.mjs`（33 个用例 = MH 26 + R-74-1 5 + R-74-2 2，全部随
`npm test` 运行；无 `.skip`、无空断言）。所有用例均为本地临时 SQLite + 合成数据 +
测试替身端口。

## 1. MH → 用例映射

| MH | 断言要点 | 用例（测试名） |
| :--- | :--- | :--- |
| MH-01 | 日/周/回撤等号触发、低于阈值 none | `MH-01 日停机…`、`MH-01 周停机…`、`MH-01 回撤停机…` |
| MH-01 | `+08:00` 跨日/跨周重置 | `MH-01 +08:00 锚点…` |
| MH-01 | `ownership='external'` 盈亏计入 `net_pnl` | `MH-01 外部归属…` |
| MH-01 | 证据不可用 → unknown、零撤单 | `MH-01 未知证据…`、`MH-01 服务层：证据不可用…` |
| MH-01 | 四字段缺失/不可解析 → unknown | `MH-01 服务层：halt_inputs 任一字段缺失/不可解析…`（7 子案例） |
| MH-01 | 服务层停机落旗标 + 撤单 + 闸门关闭 + 保护零写 | `MH-01 服务层：日亏损等于阈值…` |
| MH-02 | 撤单分类（入场/减仓/终结态/空头/关闭持仓） | `MH-02 撤单计划…`（3 例） |
| MH-02 | 重放不再撤、不写第二条 | `MH-02 服务层：同 request_id 重放…` |
| MH-03 | 无写通道 → unconfirmed、零写、计数如实 | `MH-03 服务层：无写通道…`（含 `DisabledExchangeTransport`） |
| MH-04 | 急停恰一条 `host.toggle(manual_estop)`；已停再急停零审计 | `MH-04 服务层：人工急停…` |
| MH-05 | 对账未过/保护未确认/旗标未清/重评估触发 → 拒绝零审计 | `MH-05 服务层：对账未通过…`（5 子案例） |
| MH-05 | 通过后显式 resume → armed true、恰一条 `manual_resume`；对账结果不自动 arm | `MH-05/06 服务层：对账通过后…` |
| MH-06 | `received_at ≤ watermark` 为 false、相等 false、不可解析 false | `MH-06 isSignalEligibleAfterResume…` |
| MH-06 | resume 后订单/委托/持仓/成交计数零变化 | `MH-05/06 服务层：对账通过后…`（`tableCounts`） |
| MH-07 | 停机/撤单/恢复/对账/未知拒绝各恰一条，字段与 `payload.kind`，脱敏，幂等 | `MH-07 审计完整性…` |
| MH-08 | 审计失败 → 回滚、闸门 false、重抛、无半条 | `MH-08 审计失败…` |
| MH-09 | 非 `increase_risk` 恒放行 + 沙盘手工路径基线/停机各复跑 | `MH-09 停机/急停后…` |
| MH-10 | 临界区唯一，arm ≤ 1，无双份 `host.toggle` | `MH-10 恢复与停机并发…` |
| MH-11 | 无新表/迁移、IPC 13 通道、renderer/preload 0 命中 | `MH-11 边界：…`（2 例）、`MH-11 静态守卫…`（2 例） |

## 1.1 R-74-1 幂等键分域（ArchBot 裁定 msg_b6293c69aa09）

| 既有 `host.toggle` payload | `applyHalt` | `resume` | 用例 |
| :--- | :--- | :--- | :--- |
| `kind='managed_halt'` | 重放 | `trade_duplicate_id` | `R-74-1 跨类重放：applyHalt 成功后 resume…` |
| `kind='manual_halt'` + `disengage` | 重放（`status:'stop'`） | `trade_duplicate_id` | `R-74-1 kind 判定：#67 manual_halt(disengage)…` |
| `kind='manual_halt'` + `reengage` | `trade_duplicate_id` | 重放 | `R-74-1 kind 判定：#67 manual_halt(reengage)…` |
| `kind='manual_resume'` | `trade_duplicate_id` | 重放 | `R-74-1 跨类重放：resume 成功后 applyHalt…` |
| 不可解析 / 无 kind / 未知 kind | `trade_duplicate_id` | `trade_duplicate_id` | `R-74-1 不可解析 / 无 kind…`（3 子案例） |

## 1.2 R-74-2 外来 `risk_state` 行（ArchBot 裁定自 ReviewBot F1，msg_e44f131c6394）

| 既有同 `request_id` 行 | `applyHalt` | 用例 |
| :--- | :--- | :--- |
| `risk.reject`/`managed_halt` 或 `config.change`/`managed_halt` | 重放（原 `replayOutcome`，含旗标+撤单组合） | `R-74-2 本服务旗标+撤单重放…` |
| 仅 `config.change`/`risk_state`（外来 `writeRiskChanges` 调用方） | `trade_duplicate_id`（零写零 IO、闸门原状） | `R-74-2 外来 risk_state 行…` |
| 三者皆无 | 正常新请求 | 既有 MH-01/MH-02 等 |

自检：把 `risk_state` 单独恢复为「认重放」的变异后，`R-74-2 外来 risk_state 行…` 转红
（Missing expected rejection），已复原并全绿。

## 1.3 R-74-3 重放 `reason_code` 对齐（ArchBot msg_1a25e23cfd3e）

`replayOutcome.reason_code` 依次取：`risk.reject` 行 `reason_code` → `config.change`/`risk_state`
行 `reason_code`（`writeRiskChanges` 已写入）→ 按重放时 `storedFlags()` 经 `haltRejection`
推导 → `null`。不改审计 payload、不读端口、`audit_event_id` 与幂等语义不变。

断言位置（未新增用例，总数仍 33）：

- armed 停机重放：`MH-02 服务层：同 request_id 重放…` 内 `replay.reason_code === first.reason_code`；
- disarmed 旗标+撤单重放：`R-74-2 本服务旗标+撤单重放…` 内 `first.reason_code === 'risk_daily_stop'`
  且 `replay.reason_code === first.reason_code`。

自检：把 `reason_code` 变异为恒 `null` 后，上述两条断言均转红（armed / disarmed 两路径），已复原并全绿。

跨类拒绝断言：`TradeError('trade_duplicate_id', …, { request_id })`、零审计、闸门原状；
`applyHalt` 另断言端口查询计数为 0（判定先于一切 IO）。既有 MH-02/MH-08 重放用例未改断言。

`npm test` 内部同时执行 `scan:ipc`、`scan:storage`、`scan:trade`；外部 13 门禁另含
`scan:credential/live/safety/compat/health`、`evidence:marker`、三项 drill 与 `build`。

## 2. `halt_inputs` 取值点（§4）

| 字段 | 赋值点 | 缺失 → unknown 用例 |
| :--- | :--- | :--- |
| `adjusted_equity` | `src/main/live-managed-halt-service.ts:820` | `MH-01 服务层：halt_inputs…`（`adjusted_equity 不可解析`） |
| `day.net_pnl` | `src/main/live-managed-halt-service.ts:824` | 同上（`风险观测缺失` / `无持仓无委托`） |
| `week.net_pnl` | `src/main/live-managed-halt-service.ts:829` | 同上 |
| `locked_r` | `src/main/live-managed-halt-service.ts:818` | 同上（`lockedRisk 缺失` / `非正`） |
| `high_water` | `src/main/live-managed-halt-service.ts:819` | 同上（`high_water 不可解析`） |

锚点缺失：`resolveRiskAnchors` 返回 null → 同上（`锚点无法解析`）。

## 3. 审计科目划分（§7 裁定）

| 动作 | 本票写入 | 测试观察 |
| :--- | :--- | :--- |
| 停机 armed→false | `host.toggle` / `trading_arm_gate` / `kind='managed_halt'` | MH-01、MH-07 |
| 撤单结果 | `config.change` / `managed_halt` / `kind='managed_halt_cancel'` | MH-01、MH-03、MH-07 |
| 旗标变化 | 既有 `writeRiskChanges`（`config.change` / `risk_state`） | MH-01 flag 行 `reason_code='risk_daily_stop'` |
| 未知证据拒绝 | `risk.reject` / `managed_halt` / `kind='managed_halt_unknown'` | MH-01、MH-07 |
| 显式恢复 armed→true | `host.toggle` / `trading_arm_gate` / `kind='manual_resume'`（含 `watermark`） | MH-05、MH-07 |
| 恢复被拒 | **零审计** | MH-05（5 子案例断言 `audits.length === 0`） |
| 对账结论 | 仅由 #67 `recordReconcile` 写（一次执行 → 一条） | MH-07（resume 前后 `live_reconcile` 计数恒为 1） |

## 4. 禁止路径 0 diff（实测；下列 `dd7bc4ed..HEAD` 为合流前历史读数，合流后判据见本节末）

```text
$ git diff --name-status dd7bc4ed23f68ec671d6a358a2354d8121716608..HEAD
M  apps/desktop/src/trade/index.ts
A  apps/desktop/src/main/live-managed-halt-service.ts
A  apps/desktop/src/trade/managed-halt.ts
A  apps/desktop/test/trade-issue-74-managed-halt.test.mjs
A  output/issue-74/README.md
A  output/issue-74/assertion-matrix.md
A  output/issue-74/logs/*.log
```

（首提交 `b10d21d`，R-74-1 修复追加提交仅改
`apps/desktop/src/main/live-managed-halt-service.ts`、测试文件与 `output/issue-74/**`；
合入 main 后以 `M = git merge-base origin/main HEAD` 为基线（`git diff --name-status <M>..HEAD`）；
`dd7bc4ed` 仅用于祖先断言。除上述白名单外 0 文件。）

自动化守卫：

- `MH-11 边界：无新表/迁移…` 断言 `git diff M..HEAD -- src/storage src/renderer
  src/preload scripts package.json` 为空（`M = git merge-base origin/main HEAD`），且这些路径工作区干净；
  并断言 `git merge-base --is-ancestor dd7bc4ed M` 退出码为 0；
- `MH-11 边界：IPC 仍 13 通道…` 断言 `IPC_CHANNELS` 恰 13 且无 `managed` 通道；
- `MH-11 静态守卫…` 断言 `managed-halt.ts` 无阈值字面量、只 import 同目录、不复制
  live-safety 保护判定。

## 5. 门禁读数

| 门禁 | rc | 关键读数 |
| :--- | :--- | :--- |
| `typecheck` | 0 | 无输出 |
| `test` | 0 | `tests 1236 / pass 1236 / fail 0 / skipped 0`；`scan:ipc`/`scan:storage`/`scan:trade` 0 违规 |
| `scan:credential` | 0 | 见日志 |
| `scan:live` | 0 | 见日志 |
| `scan:safety` | 0 | 见日志 |
| `scan:compat` | 0 | 见日志 |
| `scan:health` | 0 | 见日志 |
| `evidence:marker` | 0 | 见日志 |
| `drill:live-health` | 0 | 见日志 |
| `drill:live-safety` | 0 | 见日志 |
| `scan:recovery` | 0 | 见日志 |
| `drill:recovery` | 0 | 见日志 |
| `build` | 0 | `bundled: dist/preload/preload.js, dist/renderer/renderer.js` |

计数：基线 1177；本票新增 33（MH 26 + R-74-1 5 + R-74-2 2）→ 1210；合流 #72（PR #247）后 1236 = 1210 + 26。

## 6. 未验证 / 已知限制

- 真实 OKX 写适配器与凭证（Q-74-2）：本票只用 `DisabledExchangeTransport` 与测试替身，
  `confirmed` 仅在替身成立。
- Electron 实窗口、启停入口/状态机/UI（#224）、断线即停机口径（Q-74-1 / #233）。
- 契约 §7 对账行 `payload.kind` 与既有 #67 口径不一致，按 v1.3 裁定复用 #67（详见 README §已知偏差）。
- `risk_state` 旗标行 `entity_id` 含账户明文（既有 `writeRiskChanges` 写死、本票禁区），另行开票；
  MH-07 明文扫描仅覆盖本票作者的四类行。
- 人工急停为直接 `gate.disarm()`，写 §7 口径 `host.toggle(kind='managed_halt', trigger='manual_estop')`，
  与 #67 `toggleHalt` 并行，两处 disarm 语义等价。
- `resume` 的 `ManagedResumeContext` 未带读时版本号：读完观测到调用 resume 之间发生「不落旗标的急停」
  无法识别；以实时读 `risk_state` 旗标重评估兜底（非 `none` 即拒绝）。如需该语义由 ArchBot 出后续版本扩上下文。
- #67 侧跨服务重放不在本票范围。
- ReviewBot 非阻断项 2（仅记录，本提交不改）：`resume` 对 history 中其它科目的同 `request_id` 不拒绝
  （只查 `host.toggle`）；当前由 `host.toggle` 分域与实时旗标重评估兜底。
