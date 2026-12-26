# #67 实现报告 — live 只读模式下的安全演练与闸门就绪件（REQ-T7-04，R2）

## 1. 身份

- Issue：trade-keel #67（REQ-T7-04）
- 契约：`/tmp/archbot-67-implementation-contract.md`，**R2**，440 行，sha256 `437abf8ee2c9dc92b2afc3807d9e484aeecf2befbba6f5832995a77f9fea4980`（替代 R1）。
- 基线：`4979722cd7f63cb926034eff4468bf2baed85343`（= origin/main）
- R1 交付起点：`222fd4bc05e558a426fc16697e81888225891428`；R2 返工在该提交之上追加最小提交（单亲链，未换基 / 未 rebase / 未 squash）。
- 分支：`zengyufei/trade-keel-67-live-safety`（未 push、未建 PR、未合并）
- 最终 head / tree / 提交清单：见交付回报与 `logs/gate-11-worktree.txt`

## 2. R2 改动摘要（O1 fail-open + O2 审计顺序）

### 2.1 领域层 `src/trade/live-safety.ts`

- 新增 `LiveProtectionStatus`（`confirmed | unconfirmed | unread`）与 `LiveProtectionReport`（`{ status, orders }`）；`LiveHaltProposal`（`{ result, next_armed }`）。
- `snapshot(report, protection)` 判定顺序（严格）：
  1. 未 armed → `false` / `risk_trading_disarmed`；
  2. armed 但 `protection.status !== 'confirmed'`（含 `unread`）→ `false` / `protection_unconfirmed`；
  3. 否则 `evaluateRiskGate(report,'increase_risk',armed)`。
  `protection_confirmed = protection.status === 'confirmed'`。
- 拆分为 `propose(report, protection, toggle)`（纯评估，不改 gate）与 `commit(proposal)`（只置 `next_armed`）；`result.snapshot` 反映**切换前**的 armed。原 `disengage` / `reengage` 方法及其 `protections: readonly LiveProtectionOrder[]` 入参取消。
- `reengage` 失败：`unknown_state` → `unknown_state_reconcile_required`；`protection.status !== 'confirmed'` 或任一 `uncovered_quantity > 0` → `protection_unconfirmed`；失败一律不 arm。`disengage` 幂等，已 disarmed 时 `changed:false`。

### 2.2 主进程 `src/main/live-safety-service.ts`

- `protectionSnapshot(): Promise<LiveProtectionReport>`：无端口 / 端口抛错 / 返回结构未知 → `{status:'unread', orders:[]}`，**不上抛**；端口成功且全部 `confirmation==='confirmed'` → `confirmed`，否则 `unconfirmed`。
- `toggleHalt`（R2 顺序）：`propose` → 按 `ok` 写 `host.toggle` / `risk.reject` → **审计成功后才 `commit`**。审计抛错则不 commit、闸门保持调用前状态并整体重抛。幂等重放仍返回首次 `event_id`；`changed:false` 不写事件。
- 入参由 `protections` 数组改为 `protection: LiveProtectionReport`；新增同口径形态校验。

### 2.3 演练 `scripts/drill-live-safety.mjs`

- 适配 `LiveProtectionReport` 与 `propose/commit`（急停 / 解除：propose → 审计 → commit）。
- 新增第 6.5 步「保护未读 / 未确认 fail-closed」：抛错端口 → `protectionSnapshot()` 返回 `unread` 不抛；armed + unread / unconfirmed 均 `new_risk_allowed:false` + `protection_unconfirmed`；未读时 `reengage` 拒绝且不 arm。审计条数仍为 8，表行数口径不变。

### 2.4 测试

- 域层 11 → 13 条：新增 A-15「armed + clean 下未读/未确认拒新增风险」「未读/未确认拒解除且不 arm」，并把既有用例改用 propose/commit（断言未放宽，`result.snapshot` 前态断言按 R2 更新）。
- 服务层 12 → 17 条：新增 A-15（抛错/结构未知端口 → unread 不上抛、unconfirmed 结论、armed 拒新增风险、reengage 拒 + `risk.reject`）与 A-16（disengage / reengage 审计失败不改闸门、零新增事件），并将非法入参用例改为保护报告形态。
- 轮换 5 条不变；drill 端到端随脚本更新。
- `npm test`：982/982 通过。

## 3. 交付文件

| 文件 | 类型 | 作用 |
| --- | --- | --- |
| `src/trade/live-safety.ts` | 新增（R1）/ 修改（R2） | 保护报告、propose/commit、fail-closed 快照与解除 |
| `src/main/live-safety-service.ts` | 新增 / 修改 | 未读保护快照、审计后提交的急停 / 解除编排、轮换与对账 |
| `scripts/scan-live-safety-boundary.mjs` | 新增 | 写接口 / `process.env` / 凭证字面量 / 领域方向扫描（14 类阳性对照） |
| `scripts/drill-live-safety.mjs` | 新增 / 修改 | 八步 + 6.5 保护未读/未确认步骤，证据落 `output/issue-67` |
| `test/trade-live-safety.test.mjs` | 新增 / 修改 | 域层验收（13 条） |
| `test/live-safety-service.test.mjs` | 新增 / 修改 | 服务层验收（17 条） |
| `test/live-credential-rotation.test.mjs` | 新增 | 轮换验收（5 条） |
| `test/fixtures/live-credential-{a,b,stale}.json`、`live-protection-orders.json` | 新增 | 全部 `SYNTHETIC_ONLY_*` 占位凭证；保护单含 live `stop_loss` |
| `src/trade/index.ts` | 修改（仅追加导出） | 新增 `LiveHaltProposal`、`LiveProtectionReport`、`LiveProtectionStatus` |
| `apps/desktop/package.json` | 修改（R1 追加两脚本，R2 未动） | `scan:safety`、`drill:live-safety` |
| `output/issue-67/**` | 新增 / 刷新 | 证据包与 R2 证据 |

## 4. 偏差与实现口径

1. **R1（已获批）**：轮换 `event_id` 用 `config.change:rotation:<request_id>`；R0 前缀被冻结脱敏守卫拒写。R2 未改变该口径。
2. **`next_armed` 失败口径**：`propose` 失败时取当前 armed（R2 接口注释「ok:false 时等于当前 armed」）；常规 disarmed 场景即 false，失败不改闸门。
3. **空保护集按未确认**：服务层端口成功但保护单为空时返回 `unconfirmed`，严于「全部 confirmed」的空集解读，保持 fail-closed；R2 未要求空集放行。
4. **演练前置 armed**：新控件默认 disarmed（A-10），drill / 测试在演练前用干净报告 propose + commit 置 armed，再验证 disengage 的 `changed:true`；`changed:false` 分支单列覆盖。
5. **结果快照前态**：`result.snapshot` 按 R2 反映切换前 armed；「急停后 `new_risk_allowed:false`」由 commit 后的 `snapshot` 断言（drill 同时输出）。
6. **证据日志空白规范化**：证据文本行尾空白已清理，不改断言与语义。

## 5. 门禁与验收

十条门禁真实退出码与计数、A-01…A-16 逐条结论、N-01…N-08 负向验证与还原证明：见 `verification.md`、`logs/` 与 `logs/negative/restore-proof.md`。要点：

- `npm test`：982/982；`scan:safety` 四类命中 0、14 类对照 22 命中；`drill` 审计 8 条唯一、六表 0→0、端口写 0 / 只读 2、凭证值零出现。
- N-07 / N-08 分别让 A-15 / A-16 变红；N-01…N-06 全部复跑并还原；三文件 sha256 前后一致。

## 6. 未验证 / 证据等级

- **未知**：真实 OKX 旧密钥失效、真实凭证读取、真实轮换、交易所写接口、托管任务、生产急停入口、GUI / 打包验证、跨进程重启的闸门持久化（本版仅单进程内存）。
- **推断**：只读性由类型级断言 + 运行时成员断言 + 静态扫描共同支撑；脱敏行为未在真实凭证上取样。
- 证据等级说明见 `README.md`。

## 7. 本版不做（契约 §14）

真实 OKX 只读 / 写入适配器与真实密钥轮换；下单 / 撤单 / 改单 / 保护单写；托管任务与账户设置；T8 启停入口与 `releaseAccountHalt` 生产门槛（归 #74）；renderer UI / 新 IPC；新增 `halt_flags` 值或审计 action；UI 呈现、监控告警、真实 GUI / 打包验证。

## 8. 已知问题

- 契约 Q3（`t2-execution-contract.md` §9.1 补记 T7 用途）需 ArchBot 在文档分支处理，本分支未改 `docs/**`。
- 契约 Q1（是否提供可见急停按钮）未决，本版按契约默认不做 UI，另立票。
- `scan:safety` 尚未并入 `npm test` 主链（契约列为后续票）。
