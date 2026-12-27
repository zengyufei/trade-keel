# #68 切片 A 断言矩阵（A-01 … A-18）

- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`）
- 契约: v1.3，285 行 / 30511 字节 / sha256 `fff789e73327a4dfacc845a5eef0c0a952aff2c1fa3df0d72cffbb866e07ed48`
  （旧值 `6245e774…37f0` 作废：仅 §13 自述订正，实现不变）
- 测试执行: `npm test`（`node --test test/*.test.mjs`），本切片新增 33 个用例；全量 `ℹ tests 1156 / pass 1156 / fail 0`
- 说明: 下表「结论」均来自真实运行，不是推断。

| 断言 | 测试文件 / 用例名 | 结论 |
| :--- | :--- | :--- |
| A-01 | `test/live-recovery-service.test.mjs` —「A-01 / A-05 suspend：先 disarm，再写恰一条 host.toggle（before armed=true → after armed=false）」；「A-01 写库回调内观察到闸门已关闭：disarm 先于审计写库」；`scripts/drill-live-recovery.mjs` 场景 1（`disarm_before_audit_violations: 0`） | pass |
| A-02 | `test/live-recovery-service.test.mjs` —「A-02 / A-06 resume：已关闭则 armed 幂等，且每次 resume 只写一条 config.change/live_reconcile」；`test/live-recovery.test.mjs` —「resume：armed=false、phase=running、事件计数递增」；drill 场景 2（`armed_after: false`） | pass |
| A-03 | `test/live-recovery-service.test.mjs` —「A-03 启动即关闭：未收到事件不写审计、闸门 false」；`test/live-recovery.test.mjs` —「A-03 启动即 armed=false：状态机初始快照关闭、无事件计数」；drill 前置步（启动 `armed=false`、`audit_events=0`） | pass（**只证明「启动即关闭」**；不证明「电源事件不到达仍关闭」，见契约 §12 L-2 / #233） |
| A-04 | `test/live-recovery.test.mjs` —「A-04 armed=false：increase_risk 被 risk_trading_disarmed 拒；降风险 / 撤单 / 保护维护 / 对账放行」；「A-04 前提口径：unknown_state / 未覆盖持仓先于 disarmed 命中（不互相顶替）」 | pass（**只证明「armed=false 时新增风险被拒」**；不证明「armed=true 且事件丢失时闸门会自动关闭」） |
| A-05 | `test/live-recovery-service.test.mjs` —「A-01 / A-05 suspend：…」逐字段断言（`before_state {"armed":true}` / `after_state {"armed":false}` / `payload {"kind":"lifecycle","event":"suspend"}` / `reason_code null`）；drill 审计行 1 | pass |
| A-06 | `test/live-recovery-service.test.mjs` —「A-02 / A-06 resume：…」断言已关闭时 suspend 不写 `host.toggle`、每次 resume 恰一条 `config.change`；drill 场景 2/3 | pass |
| A-07 | `test/live-recovery-service.test.mjs` —「A-07 审计抛错：仍 disarm、handle 不抛、日志不含异常原文敏感串」；drill 脱敏阳性对照（注入含 canary 的异常文本） | pass |
| A-08 | `test/live-recovery-service.test.mjs` —「A-08 / A-09 / A-10 / A-11 唤醒：健康失效 ⇒ 失败 unknown；成功 healthy 但闸门仍 false」；`test/live-recovery-wiring.test.mjs` —「健康装配 invalidate：丢弃缓存实例，下一次读取新建」 | pass |
| A-09 | 同上（失败 provider ⇒ `level=unknown` / `green_safety_allowed=false` / `has_reconcile_result=false` / `last=null`）；drill 场景 4 | pass |
| A-10 | 同上（成功 provider ⇒ `level=healthy` / `has_reconcile_result=true` / `last_successful_reconcile_at=本次时刻`）；drill 场景 5 | pass |
| A-11 | 同上（成功 evaluate 后 `gate.isArmed === false`）；`test/live-recovery.test.mjs` —「A-11 前置：对账成功判据不给闸门任何启用能力」；drill 场景 5 | pass |
| A-12 | `test/live-recovery-service.test.mjs` —「A-12 同一 request_id 重放：审计不增长」；drill 场景 3（`audit_before 2 → audit_after 2`） | pass |
| A-13 | `test/live-recovery-service.test.mjs` —「A-13 恢复中途再 suspend：保持 disarm，已完成的 evaluate 不改变 armed」；drill 场景 5（`level=healthy` 且 `armed_after=false`） | pass |
| A-14 | `test/live-recovery-service.test.mjs` —「A-14 脱敏：审计 payload/before/after 与日志均无账户号明文、凭证值、价格数量」；drill「审计与脱敏」段 + 证据文件复核（账户明文 0、canary 0） | pass |
| A-15 | `test/power-lifecycle-bridge.test.mjs` —「真实端口：subscribe 成对注册 suspend / resume，一次退订移除两者（A-15）」「假端口：…`listenerCount` 只读（A-15）」；`test/live-recovery-service.test.mjs` —「A-15 dispose 幂等；事件处理不抛错」；`test/live-recovery-wiring.test.mjs` —「dispose 幂等」；drill「退订与释放」段（`listenerCount: 1 → 0`、重复退订无损失） | pass |
| A-16 | `test/power-lifecycle-bridge.test.mjs` — 成员白名单 + `POWER_LIFECYCLE_PORT_IS_READ_ONLY === true`；`test/live-recovery-service.test.mjs` —「A-16 类型级只读与静态扫描：端口只读断言 true、生产文件 arm() 调用 0、零写接口」；门禁 `scan:recovery`（`write-interface hits: 0`、`arm() production call hits: 0`、`violation hits: 0`） | pass |
| A-17 | 门禁 `scan:recovery`（`npm run scan:recovery`）：`positive-control classes: 20` / `positive-control hits: 24`，每类规则均命中，`conclusion: pass` | pass |
| A-18 | 门禁 `drill:recovery`（`npm run drill:recovery`）：五场景按契约结论；证据 `output/issue-68/logs/drill-live-recovery.{out.txt,scenarios.json,audit-events.json,table-counts.json}`；`audit_events 0 → 4`、业务表 0 → 0 | pass |

## 关键构造说明

- **A-04 前提构造**：`buildDrillRecoveryReport(SCOPE, { unknown_state: false, uncovered_quantity: '0.00000000', halt_flags: 'none' })`，
  保证不先命中 `unknown_state_reconcile_required` / `protection_unconfirmed`；另用
  `unknown_state: true` 与 `uncovered_quantity: '0.10000000'` 两个反例证明优先级不被 `risk_trading_disarmed` 顶替。
- **A-07 审计抛错注入**：假仓储 `appendAuditEvent` 在 `onAppend` 中抛
  `new Error('审计写入失败 ' + SYNTHETIC_SECRET_CANARY)`；断言 `handle` 不抛、闸门仍 `false`、
  日志既不含 canary 也不含异常原文。
- **A-15 `listenerCount` 观测**：真实端口用记录式 `powerMonitor` 替身统计 `suspend` / `resume`
  监听数（成对 1/1 → 退订后 0/0）；假端口直接读 `listenerCount`（1 → 0，重复退订仍 0）。
- **本切片不覆盖**：V-01…V-06（切片 B / FrontendBot）；Electron 实窗口睡眠/唤醒目视验收（契约 §12 L-3）。
