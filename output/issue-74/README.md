# Issue #74 实现切片证据 —— 停机、人工急停与恢复对账（REQ-T8-04 / REQ-T8-05）

> 本目录为 `zengyufei/trade-keel-74-managed-halt` 分支的自验证据。全部为本地临时
> SQLite + 合成数据 + 测试替身端口：零真实网络、零真实凭证、零真实交易所写。

## 基线

| 项 | 值 |
| :--- | :--- |
| 切片基线 | `dd7bc4ed23f68ec671d6a358a2354d8121716608`（tree `4c3047ffd512a982013a0a3c0c8c6f6e24d31f31`） |
| 契约 | `docs/architecture/issue-74-implementation-contract.md` v1.2（233 行 / 30124 字节 / sha256 `51d33c8778ef0912fcb8a2f9cea94ba93a77a768aefab6f9cd4a8855814583d4`） |
| 测试基线 | `npm test` 1177（本票新增 26 → 1203） |

## 改动面（仅白名单）

| 文件 | 类型 | 内容 |
| :--- | :--- | :--- |
| `apps/desktop/src/trade/managed-halt.ts` | 新增 | 纯函数：`evaluateManagedHalt` / `planEntryCancellations` / `isSignalEligibleAfterResume` |
| `apps/desktop/src/main/live-managed-halt-service.ts` | 新增 | 主进程编排：`applyHalt` / `resume`（零 IPC / UI / 定时器；无新表、无新迁移、无新端口） |
| `apps/desktop/src/trade/index.ts` | 追加导出 | 仅追加 `./managed-halt` 导出块 |
| `apps/desktop/test/trade-issue-74-managed-halt.test.mjs` | 新增 | MH-01…MH-11 共 26 个用例 |
| `output/issue-74/**` | 新增 | 本目录（README + 断言矩阵 + 13 份门禁日志） |

禁止路径 0 diff（实测命令与结果见 `assertion-matrix.md` §4）：`src/storage`、`src/renderer`、
`src/preload`、`apps/desktop/scripts`、`package.json`、`docs/**`、`contracts/**`、既有测试、
`src/trade/live-safety.ts`、`src/main/live-safety-service.ts`、`src/trade/recovery.ts` 等。

## 关键口径落实（v1.2）

### 1. `database` 端口（§6）

- 构造选项新增 `database: TradeTransactionalPort`（`live-managed-halt-service.ts:111`）；
- 旗标写入调用既有 `writeRiskChanges(this.options.database, …)`（`live-managed-halt-service.ts:578`），
  包在 `repository.writeTransaction` 内，与 `host.toggle` 审计同事务；
- **未使用** `as unknown as` 读取 `TradeRepository.db` 私有字段，未给 repository 新增方法。

### 2. `halt_inputs` 四字段取值（§4）

| 字段 | 取值来源 | 赋值点 |
| :--- | :--- | :--- |
| `adjusted_equity` | `queryAccountReport` 实体 `total_equity`（`readAccountEquity`，严格十进制） | `live-managed-halt-service.ts:804` |
| `day.net_pnl` / `week.net_pnl` | `verifyAccountRiskObservation` 校验后的 `net_pnl`（含 `ownership='external'`） | `live-managed-halt-service.ts:808` / `:813` |
| `locked_r` | `evidence.lockedRisk(scope)`，须为正十进制 | `live-managed-halt-service.ts:802` |
| `high_water` | `risk_state.high_water`（`riskDecimal` 解析） | `live-managed-halt-service.ts:803` |

任一缺失/不可解析 → `assessment = null` → `evidence_available = false` → 决策 `unknown`、
`disarm`、零撤单、恰一条 `risk.reject`/`managed_halt`。覆盖用例：

- 「MH-01 服务层：证据不可用 → unknown，disarm + 恰一条 risk.reject，撤单端口 0 调用」
- 「MH-01 服务层：halt_inputs 任一字段缺失/不可解析 → evidence_available=false → unknown」
  （7 个子案例：lockedRisk 缺失 / 非正 / 观测缺失 / equity 不可解析 / high_water 不可解析 / 锚点无法解析 / 无观测标的）

### 3. 审计科目划分（§7 裁定）

- `applyHalt`：`host.toggle`（`kind='managed_halt'`）/ `config.change`+`managed_halt`（撤单结果）/
  `risk.reject`+`managed_halt`（未知证据）；旗标变化沿用既有 `writeRiskChanges` 的
  `config.change`+`risk_state` 格式。
- `resume`：仅在 armed false→true 时写一条 `host.toggle`（`kind='manual_resume'`，payload 含
  `watermark`）；**拒绝路径零审计**；不写 `live_reconcile`。
- `config.change`+`live_reconcile` 只由对账执行步骤写；本票测试直接调用 #67
  `LiveSafetyService.recordReconcile` 一次，证明「对账执行一次 → 一条」，且 `resume` 前后计数不变。
- 停机/急停/恢复/未知拒绝各恰一条；同 `request_id` 重放返回首次 `event_id`，不写第二条。

### 4. 并发与失败语义

- 读观测后进入**同步临界区**：作用域内单调 `stateVersion` 校验，读期间发生 halt/resume 即
  放弃本次（零写、`abandoned:true`、`reason_code='unknown_state_reconcile_required'`）。
- `disarm` 先于一切 IO；审计失败 → 事务回滚（旗标不变）、闸门保持关闭、整体重抛。
- 撤单：`transport.writable !== true` → 零调用、`cancel_status='unconfirmed'`、
  `cancelled_count=0`、`pending_count=N`；可写通道逐条撤、不重试，撤后重查活动入场单
  计数为 0 才 `confirmed`。
- 保护单只经 `LiveProtectionReadOnlyPort` 读取，`createStaticProtectionPort().stats.write_calls === 0`。

## 门禁（真实退出码，network-deny 沙箱）

| 门禁 | rc | 日志 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | `logs/typecheck.log` |
| `npm test` | 0 | `logs/test.log`（`tests 1203 / pass 1203 / fail 0 / skipped 0`） |
| `npm run scan:credential` | 0 | `logs/scan_credential.log` |
| `npm run scan:live` | 0 | `logs/scan_live.log` |
| `npm run scan:safety` | 0 | `logs/scan_safety.log` |
| `npm run scan:compat` | 0 | `logs/scan_compat.log` |
| `npm run scan:health` | 0 | `logs/scan_health.log` |
| `npm run evidence:marker` | 0 | `logs/evidence_marker.log` |
| `npm run drill:live-health` | 0 | `logs/drill_live-health.log` |
| `npm run drill:live-safety` | 0 | `logs/drill_live-safety.log` |
| `npm run scan:recovery` | 0 | `logs/scan_recovery.log` |
| `npm run drill:recovery` | 0 | `logs/drill_recovery.log` |
| `npm run build` | 0 | `logs/build.log` |

`npm test` 内部另跑 `scan:ipc` / `scan:storage` / `scan:trade`，均 0 违规（见 `logs/test.log`）。

## 已知偏差 / 说明

1. **对账行 payload 无 `kind`**：契约 §7 表写 `{kind:'managed_reconcile', status}`，但
   v1.2 裁定要求复用 #67 `LiveSafetyService.recordReconcile` 既有口径（payload 为
   `{status, reference}`）。实现按裁定复用，未改 #67 文件；MH-07 对账行的 `payload.kind`
   因此不成立，改为断言其既有字段与无账户明文。
2. **`risk_state` 行 `entity_id` 沿用既有格式**（`<mode>:<account_id>` 未掩码，来自既有
   `writeRiskChanges`）。MH-07 的「四列无账户明文」扫描覆盖本票作者的四类托管审计行
   （停机 / 撤单 / 恢复 / 未知拒绝，均为 `<mode>:<account_masked>`）；旗标变化行不纳入
   该扫描，因为其格式由既有 `writeRiskChanges` 写死且本票禁改。
3. **Q-74-2**：撤单 `confirmed` 仅在测试替身可写通道成立；真实适配器属 owner 授权后项，本票不建。
4. 未新增 `TradeError` 稳定码与 `reason_code`；`LATEST_SCHEMA_VERSION` 未变（仍为 7）。
5. 本票未 push、未开 PR、未合并、未关闭 issue。
