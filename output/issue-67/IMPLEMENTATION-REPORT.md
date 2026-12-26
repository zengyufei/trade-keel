# #67 实现报告 — live 只读模式下的安全演练与闸门就绪件（REQ-T7-04）

## 1. 身份

- Issue：trade-keel #67（REQ-T7-04）
- 契约：`/tmp/archbot-67-implementation-contract.md`，**R1**，421 行，sha256 `398461e217fb2dbd8c6617dd6715bec547964aec08bed0448e4faa2d2f653a12`
- 基线：`4979722cd7f63cb926034eff4468bf2baed85343`（= origin/main）
- 分支：`zengyufei/trade-keel-67-live-safety`（未 push、未建 PR、未合并）
- 最终 head / tree / 提交链：见交付回报与 `logs/gate-11-worktree.txt`

## 2. 交付内容

| 文件 | 类型 | 作用 |
| --- | --- | --- |
| `src/trade/live-safety.ts` | 新增（领域层，287 行） | `LiveHaltControl`（急停 / 解除闸门）、`LiveProtectionReadOnlyPort` 与 `LIVE_PROTECTION_PORT_IS_WRITE_FREE` 类型级只读约束、`createStaticProtectionPort`（成员访问计数 + 跨作用域拒绝） |
| `src/main/live-safety-service.ts` | 新增（主进程，656 行） | `LiveSafetyService`：`protectionSnapshot` / `toggleHalt` / `rotationDrill` / `recordReconcile`；审计单点写 `TradeRepository.appendAuditEvent`；`request_id` 幂等；仅接受 `live` 作用域 |
| `scripts/scan-live-safety-boundary.mjs` | 新增（272 行） | 扫 3 段新源 + 2 段构建产物：写接口标识、`process.env`、凭证字面量、领域层依赖 / 网络能力；14 类阳性对照（22 命中） |
| `scripts/drill-live-safety.mjs` | 新增（431 行） | 按契约 §7 固定八步演练，临时 SQLite，证据落 `output/issue-67`，失败也保留证据并退出 1 |
| `test/trade-live-safety.test.mjs` | 新增（11 用例） | 域层只读约束、急停幂等、fail-closed 解除、保护保留、跨作用域拒绝 |
| `test/live-safety-service.test.mjs` | 新增（12 用例） | 审计口径、幂等重放、`risk.reject`、`reconcile_reference`、脱敏、上下文校验、零业务落库 |
| `test/live-credential-rotation.test.mjs` | 新增（5 用例） | 占位凭证轮换、stale → unknown、B → consistent、凭证零外泄、读失败不写成功事件、drill 端到端 |
| `test/fixtures/live-credential-{a,b,stale}.json`、`live-protection-orders.json` | 新增 | 全部为 `SYNTHETIC_ONLY_*` 占位值（9 个互异）；保护单含 live `stop_loss` |
| `src/trade/index.ts` | 修改（仅追加导出） | 暴露域层新类型与工厂 |
| `apps/desktop/package.json` | 修改（仅追加脚本） | `scan:safety`、`drill:live-safety` |
| `output/issue-67/**` | 新增 | 证据包（门禁、演练产物、负向验证、还原证明） |

## 3. 关键行为

- **人工急停 / 解除**：`LiveHaltControl.disengage` 幂等；`reengage` 在 `unknown_state` 或任一 `uncovered_quantity > 0` 时返回 `ok:false`（`unknown_state_reconcile_required` / `protection_unconfirmed`）且不 arm；报告命名空间与控件不一致 → `trade_scope_violation`。
- **新风险判定**：一律由 `evaluateRiskGate(report, 'increase_risk', armed)` 产生，服务层与 drill 都不自行合成 `new_risk_allowed`。
- **保护只读**：端口类型 `writable:false`，只有 `queryProtectionOrders`；静态端口把任何非查询成员访问记入 `stats.write_calls`，drill 断言写 0 / 只读 2。
- **审计口径（R1）**：轮换 `event_id = config.change:rotation:<request_id>`、`action:'config.change'`、`entity_type:'credential_profile'`、`reason_code:null`；急停成功写 `host.toggle`、解除被拒写 `risk.reject`、对账写 `config.change:reconcile:<request_id>`。所有写入经既有 `appendAuditEvent`（含脱敏守卫），未新增 action / entity / IPC / 领域码 / `halt_flags` 值。
- **凭证不外泄**：三份 profile 只在内存读三字段值，用于「9 值零出现」自检；值不进日志、不进审计、不进证据。
- **零业务落库**：演练只写 `audit_events`；`positions/orders/order_intents/fills/risk_state/trading_accounts` 行数 0→0。

## 4. 偏差与判断（均有据可查）

1. **契约 R1（唯一获批偏差）**：R0 的 `config.change:credential:<id>` 被冻结脱敏链路（`redact()` + `assertSafeAuditIdentifier`）判为敏感值并拒写。已按 ArchBot 裁定改为 `config.change:rotation:<request_id>`；其余字段不变。详见 `verification.md`「契约偏差」。
2. **演练前预置 armed**：`LiveHaltControl` 构造即 disarmed（A-10 要求），drill / 服务层 / 域层测试在演练开始前用 `halt.reengage(cleanReport, protections)` 把闸门置为 armed，再验证 disengage 的 `changed:true` 路径；未预置时 disengage 返回 `changed:false`（幂等分支），已单独覆盖。
3. **`reconcile_reference` 取 `request_id`**：解除事件的 `reconcile_reference` 直接复用该次请求的安全引用（契约允许的安全串形态），无额外引用库。
4. **`changed:false` 不写事件**：同一状态重复急停 / 同 request_id 重放不产生新审计行；服务返回空 `audit_event_id`，与「事件唯一」的门禁断言一致。
5. **空保护快照 = 未确认**：未装配端口或快照为空时 `protection_confirmed:false`，解除被判 `protection_unconfirmed`，按 fail-closed 处理。
6. **`recordReconcile` 幂等**：同 `request_id` 重放返回首次事件，不重复落库。
7. **证据日志空白规范化**：原始测试报告行尾空白与 `index.ts` EOF 空行已清理，未改断言与日志语义（见 `logs/gate-11-worktree.txt`）。

## 5. 门禁与验收

十条门禁真实退出码与计数、A-01…A-14 逐条结论、N-01…N-06 负向验证与还原证明：见 `verification.md` 与 `logs/`。要点：

- `npm test`：975 用例全通过（含新增 28 条）。
- `scan:safety`：写接口 / `process.env` / 凭证字面量 / 领域方向命中均 0；14 类阳性对照 22 命中。
- `drill:live-safety`：审计 8 条唯一、六表 0→0、保护 2 条（live stop_loss 1）、端口写 0 / 只读 2、`persisted:false`、9 个凭证值零出现。
- 三个被注入缺陷的文件 sha256 在注入前与还原后完全一致。

## 6. 未验证 / 证据等级

- **未知（本版未验证）**：真实 OKX 旧密钥失效、真实凭证读取、真实轮换、任何交易所写接口、托管任务、生产急停入口、GUI / 打包验证、跨进程重启后的闸门持久化（本版闸门只在单进程内存中）。
- **推断**：只读性由类型级断言 + 运行时成员断言 + 静态扫描三者共同支撑；真实环境下的脱敏行为未在真实凭证上取样。
- 证据等级说明见 `README.md`。

## 7. 本版不做（契约 §14）

真实 OKX 只读 / 写入适配器与真实密钥轮换；下单 / 撤单 / 改单 / 保护单写；托管任务与账户设置；T8 启停入口与 `releaseAccountHalt` 生产门槛（归 #74）；renderer UI / 新 IPC；新增 `halt_flags` 值或审计 action；UI 呈现、监控告警、真实 GUI / 打包验证。

## 8. 已知问题

- 契约 Q3（`t2-execution-contract.md` §9.1 补记 T7 用途）需 ArchBot 在文档分支处理，本分支未改 `docs/**`。
- 契约 Q1（是否提供可见急停按钮）未决，本版按契约默认不做 UI，另立票。
- `scan:safety` 尚未并入 `npm test` 主链（契约列为后续票）。
