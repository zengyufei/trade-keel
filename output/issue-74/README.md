# Issue #74 实现切片证据 —— 停机、人工急停与恢复对账（REQ-T8-04 / REQ-T8-05）

> 本目录为 `zengyufei/trade-keel-74-managed-halt` 分支的自验证据。全部为本地临时
> SQLite + 合成数据 + 测试替身端口：零真实网络、零真实凭证、零真实交易所写。

## 基线

| 项 | 值 |
| :--- | :--- |
| 切片基线 | `dd7bc4ed23f68ec671d6a358a2354d8121716608`（tree `4c3047ffd512a982013a0a3c0c8c6f6e24d31f31`） |
| 契约 | `docs/architecture/issue-74-implementation-contract.md` v1.3（235 行 / 32363 字节 / sha256 `d28ad279398e8eebede97ee0cc5bee452c2ecdc4e2481040fd303f412fe86b15`）；入档方式：doc-only PR #249，merge commit `3eacba64f4e289347ae4d0f1e15401aa96e32723` 已入 main |
| 测试基线 | `npm test` 1177（本票新增 33 → 1210；合流 #72（PR #247）后 1236 = 1210 + 26） |

## 改动面（仅白名单）

| 文件 | 类型 | 内容 |
| :--- | :--- | :--- |
| `apps/desktop/src/trade/managed-halt.ts` | 新增 | 纯函数：`evaluateManagedHalt` / `planEntryCancellations` / `isSignalEligibleAfterResume` |
| `apps/desktop/src/main/live-managed-halt-service.ts` | 新增 | 主进程编排：`applyHalt` / `resume`（零 IPC / UI / 定时器；无新表、无新迁移、无新端口） |
| `apps/desktop/src/trade/index.ts` | 追加导出 | 仅追加 `./managed-halt` 导出块 |
| `apps/desktop/test/trade-issue-74-managed-halt.test.mjs` | 新增 | MH-01…MH-11 共 26 个用例 |
| `output/issue-74/**` | 新增 | 本目录（README + 断言矩阵 + 13 份门禁日志） |

禁止路径 0 diff（判据为 `git diff merge-base(origin/main,HEAD)..HEAD`；`dd7bc4ed` 仅作祖先断言，
实测命令与结果见 `assertion-matrix.md` §4）：`src/storage`、`src/renderer`、
`src/preload`、`apps/desktop/scripts`、`package.json`、`docs/**`、`contracts/**`、既有测试、
`src/trade/live-safety.ts`、`src/main/live-safety-service.ts`、`src/trade/recovery.ts` 等。

## 关键口径落实（v1.3）

### 1. `database` 端口（§6）

- 构造选项新增 `database: TradeTransactionalPort`（`live-managed-halt-service.ts:111`）；
- 旗标写入调用既有 `writeRiskChanges(this.options.database, …)`（`live-managed-halt-service.ts:594`），
  包在 `repository.writeTransaction` 内，与 `host.toggle` 审计同事务；
- **未使用** `as unknown as` 读取 `TradeRepository.db` 私有字段，未给 repository 新增方法。

### 2. `halt_inputs` 四字段取值（§4）

| 字段 | 取值来源 | 赋值点 |
| :--- | :--- | :--- |
| `adjusted_equity` | `queryAccountReport` 实体 `total_equity`（`readAccountEquity`，严格十进制） | `live-managed-halt-service.ts:820` |
| `day.net_pnl` / `week.net_pnl` | `verifyAccountRiskObservation` 校验后的 `net_pnl`（含 `ownership='external'`） | `live-managed-halt-service.ts:824` / `:829` |
| `locked_r` | `evidence.lockedRisk(scope)`，须为正十进制 | `live-managed-halt-service.ts:818` |
| `high_water` | `risk_state.high_water`（`riskDecimal` 解析） | `live-managed-halt-service.ts:819` |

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

### 5. R-74-1 幂等键分域（ArchBot 裁定 msg_b6293c69aa09）

`applyHalt` 与 `resume` 共用 `(request_id, 'host.toggle', 'trading_arm_gate')` 幂等键，
原实现不看 `payload.kind`，会把跨类重放互相冒充（停机 fail-open / 恢复 fail-open）。
现在按 kind 分域，判定先于急停的零 IO 快返回：

| 既有 `host.toggle` 行 `payload` | `applyHalt` 同 request_id | `resume` 同 request_id |
| :--- | :--- | :--- |
| `kind='managed_halt'`（任何 trigger） | 重放（`duplicate:true`，零新增审计） | `trade_duplicate_id` |
| `kind='manual_halt'` + `toggle='disengage'`（#67） | 重放（`status:'stop'`） | `trade_duplicate_id` |
| `kind='manual_halt'` + `toggle='reengage'`（#67） | `trade_duplicate_id` | 重放 |
| `kind='manual_resume'` | `trade_duplicate_id` | 重放 |
| 不可解析 / 无 `kind` / 未知 kind | `trade_duplicate_id` | `trade_duplicate_id` |

- 跨类拒绝：抛既有 `TradeError('trade_duplicate_id', …, { request_id })`，零写、零 IO
  （不读端口、不切闸门、不写审计）；闸门保持原状。
- 同一 `applyHalt` 请求的 `risk.reject`/`managed_halt`、`config.change`/`managed_halt`、
  `config.change`/`risk_state` 重放行为不变（MH-02/MH-08 原断言不变）。
- R-74-2：`risk_state` 行只有在同请求存在托管行（`risk.reject` 或 `config.change`/`managed_halt`）
  时才认作重放；仅有外来的 `config.change`/`risk_state` 行 → `trade_duplicate_id`（零写零 IO、闸门原状），
  防止返回 `status:'stop'` 却不落旗标/不切闸门的停机 fail-open。
- 未新增错误码、表、action、端口。

## 门禁（真实退出码，network-deny 沙箱）

| 门禁 | rc | 日志 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | `logs/typecheck.log` |
| `npm test` | 0 | `logs/test.log`（`tests 1236 / pass 1236 / fail 0 / skipped 0`） |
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

1. **对账行 payload 无 `kind`**（偏差 1，保留）：契约 §7 表写 `{kind:'managed_reconcile', status}`，
   v1.3 裁定要求复用 #67 `LiveSafetyService.recordReconcile` 既有口径（payload 为
   `{status, reference}`）。实现按裁定复用，未改 #67 文件；MH-07 对账行的 `payload.kind`
   因此不成立，改为断言其既有字段与无账户明文。§7 表措辞属 v1.3 已知不一致。
2. **`risk_state` 行 `entity_id` 含账户明文**（偏差 2，裁定要求记为已知限制）：沿用既有
   `writeRiskChanges` 的 `<mode>:<account_id>` 未掩码格式（本票禁区，禁改既有写入器），
   另行开票处理。MH-07 的「四列无账户明文」扫描覆盖本票作者的四类托管审计行
   （停机 / 撤单 / 恢复 / 未知拒绝，均为 `<mode>:<account_masked>`）；旗标变化行不纳入
   该扫描。
3. **人工急停与 #67 闸门切换并行**（偏差 3，裁定要求注明）：人工急停为直接
   `gate.disarm()`，写 §7 口径 `host.toggle(kind='managed_halt', trigger='manual_estop')`，
   与 #67 `LiveSafetyService.toggleHalt` 并存；两处 `disarm` 语义等价。
4. **`resume` 上下文不带读时版本号**（偏差 4，裁定要求记为已知限制）：`ManagedResumeContext`
   未携带读时版本号；调用方读完观测到调用 `resume` 之间若发生「不落旗标的急停」，本服务
   无法识别。`resume` 以实时读 `risk_state` 旗标重评估兜底（非 `none` 即拒绝）；若 #224
   需要该语义，由 ArchBot 出后续版本扩上下文。
5. **Q-74-2**：撤单 `confirmed` 仅在测试替身可写通道成立；真实适配器属 owner 授权后项，本票不建。
6. 未新增 `TradeError` 稳定码与 `reason_code`；`LATEST_SCHEMA_VERSION` 未变（仍为 7）。
7. **重放返回的已知限制**（R-74-3 记录）：`replayOutcome` 的 `protection_orders` 恒为 0；
   `audit_event_ids` 顺序与首次可能不同（集合与主 `audit_event_id` 相同）。两者不影响状态与幂等；
   修正 `protection_orders` 需后续版本扩展审计 payload。
8. **ReviewBot 非阻断项 2（记录，本提交不改）**：`resume` 对 history 中其它科目的同 `request_id`
   不拒绝（只查 `host.toggle`）；当前由 `host.toggle` 分域与实时旗标重评估兜底，后续如需拒绝由 ArchBot 裁定。
9. 本票未 push、未开 PR、未合并、未关闭 issue；#67 侧跨服务重放不在本票范围。
