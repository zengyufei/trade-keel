# #67 验证记录（R2）

- 契约：`/tmp/archbot-67-implementation-contract.md`，**R2**，440 行，sha256 `437abf8ee2c9dc92b2afc3807d9e484aeecf2befbba6f5832995a77f9fea4980`（开工 `shasum -a 256` 自检相符）。
- 基线：`4979722cd7f63cb926034eff4468bf2baed85343`（= origin/main）；返工起点 `222fd4bc05e558a426fc16697e81888225891428`。
- 全部命令在 `apps/desktop` 下、`sandbox-exec -p '(version 1) (deny network*) (allow default)'` 中执行，网络不出。
- 原始输出：`logs/gate-01…gate-10`；负向验证：`logs/negative/`。

## 十条门禁（真实退出码与计数）

| # | 命令 | 退出码 | 关键计数 | 日志 |
| --- | --- | ---: | --- | --- |
| 1 | `npm run typecheck` | 0 | 无 TS 报错 | `logs/gate-01-typecheck.txt` |
| 2 | `npm test` | 0 | tests 982 / pass 982 / fail 0；内置 scan:ipc / scan:storage / scan:trade 均 0 违规 | `logs/gate-02-npm-test.txt` |
| 3 | `npm run scan:ipc` | 0 | 0 违规 | `logs/gate-03-scan-ipc.txt` |
| 4 | `npm run scan:storage` | 0 | 0 违规 | `logs/gate-04-scan-storage.txt` |
| 5 | `npm run scan:trade` | 0 | 0 违规（覆盖 `src/trade/live-safety.ts` 与其 `dist` 产物） | `logs/gate-05-scan-trade.txt` |
| 6 | `npm run scan:credential` | 0 | loaded 3/3、阳性对照 3/3、各面 output hits 0 | `logs/gate-06-scan-credential.txt` |
| 7 | `npm run scan:live` | 0 | 6 文件、写接口 0、禁用词 0、env 0、隔离 0、阳性对照 7 | `logs/gate-07-scan-live.txt` |
| 8 | `npm run scan:safety` | 0 | 5 文件（3 源 + 2 产物）、写接口 0、`process.env` 0、凭证字面量 0、领域方向 0、阳性对照 14 类 / 22 命中 | `logs/gate-08-scan-safety.txt` |
| 9 | `npm run evidence:marker` | 0 | 五个面命中均 0 | `logs/gate-09-marker.txt` |
| 10 | `npm run drill:live-safety` | 0 | 审计 8 条（event_id 唯一）、六个业务表 0→0 不变、保护 2 条（live stop_loss 1）、端口写 0 / 只读查询 2、凭证零出现 9/9、阳性对照 9/9 | `logs/gate-10-drill.txt` |
| 11 | `git status --porcelain` 空；`git diff --name-only 4979722c..HEAD` = 白名单 | 见 `logs/gate-11-worktree.txt` | — | 提交后复跑 |

## 测试

| 文件 | 用例数 | 覆盖 |
| --- | ---: | --- |
| `test/trade-live-safety.test.mjs` | 13 | 类型级只读、快照只读、propose/commit、急停、幂等、保护保留、解除 fail-closed、新进程默认 disarmed、命名空间拒绝、A-15 未读/未确认拒新增风险与拒解除 |
| `test/live-safety-service.test.mjs` | 17 | 审计口径、request_id 幂等、`risk.reject`、`reconcile_reference`、对账、脱敏、上下文校验、A-15 快照 unread 不上抛、A-16 审计失败不改闸门、零业务落库 |
| `test/live-credential-rotation.test.mjs` | 5 | 占位凭证轮换、stale → unknown、B → consistent、凭证零外泄、drill 端到端 |

`npm test` 汇总：982 用例全通过（含上述 35 条新增 / 收紧后的用例）。

## A-01…A-16 逐条结论

| 验收 | 结论 | 依据 |
| --- | --- | --- |
| A-01 边界与只读 | 通过 | diff 严格等于白名单；`scan:safety` 写接口 0；未改 IPC / preload / renderer / `HALT_FLAGS` / #61 / #65 / 既有扫描与测试；无新增领域码 |
| A-02 轮换演练可运行 | 通过 | 轮换用例与 drill 第 2 步；9 个占位值零出现（drill `drill-credential-scan.json`） |
| A-03 旧凭证失效 fail-closed | 通过 | stale 端口 → `unknown` / `new_risk_allowed:false` / `persisted:false`；对账 `unknown` 事件 |
| A-04 新凭证可用 | 通过 | B 端口 → `consistent` 且 `account_report != null`；仍 `new_risk_allowed:false` |
| A-05 人工急停停止新增风险 | 通过 | propose/commit 后 `halt.snapshot` 为 `false` / `risk_trading_disarmed`；`host.toggle` 事件 before/after 显式 |
| A-06 幂等 | 通过 | 同 `request_id` 重放返回首次事件、行数不变；不同 `request_id` 重复 disengage → `changed:false`、不写事件 |
| A-07 保护只读呈现 | 通过 | 类型级写自由断言、端口成员集合、fixture 在挂 stop_loss、快照字段齐全 |
| A-08 保护保留 | 通过 | disengage 前后 S0/S1 `deepEqual`；写 0 / 查询 2；`persisted:false` |
| A-09 解除 fail-closed | 通过 | 未知态 → `unknown_state_reconcile_required`；缺口 → `protection_unconfirmed`；均保持 disarmed 并写 `risk.reject` |
| A-10 显式解除 | 通过 | 干净报告 → `changed:true` / commit 后 armed / `increase_risk` 放行；新进程默认 disarmed |
| A-11 事件可追溯 | 通过 | 8 条事件按 `occurred_at,rowid` 返回、`event_id` 唯一、`before/after` 显式 |
| A-12 脱敏 | 通过 | 三个扫描全绿；凭证值零出现且阳性对照命中 |
| A-13 零业务落库 | 通过 | drill 六表 0→0；服务层用例同样断言 |
| A-14 门禁 | 通过 | 十条门禁全绿；工作树干净、白名单外零 diff（提交后复验） |
| A-15 保护未确认 fail-closed | 通过 | 抛错端口 → `protectionSnapshot()` 返回 `{status:'unread',orders:[]}` 不抛；armed+clean 下 unread / unconfirmed 均 `new_risk_allowed:false` + `protection_unconfirmed`；`reengage` 拒绝且不 arm |
| A-16 审计失败不改闸门 | 通过 | 注入 `appendAuditEvent` 抛错：disengage 后仍 armed、reengage 后仍 disarmed、审计 0 新增、整体抛出 |

## N-01…N-08 负向验证（变红用例 + 还原证明）

每项：备份到 `/tmp/tk67-r2-backup/` → 注入 → `npm run build` → 定向测试变红 → `cp` 原样还原 → sha256 对照 → 构建并复跑全绿。日志在 `logs/negative/`，汇总见 `restore-proof.md`。

| 项 | 注入缺陷 | 变红信号 | 还原 sha256 |
| --- | --- | --- | --- |
| N-01 | `propose` 去掉 `unknown_state` 判定 | `✖ A-09 状态未知时解除被拒且保持 disarmed` | `0721159b…ffee3a` |
| N-02 | disengage 的 `next_armed` 改为 true（跳过 disarm） | `✖ A-05/A-08…`、`✖ A-06…`、`✖ A-09…`、`✖ A-10…`、`✖ A-15…` | `0721159b…ffee3a` |
| N-03a | 静态端口增加 `cancelProtection` 写方法并纳入允许成员 | `✖ A-07 保护端口类型级无写方法，静态端口只有只读成员` | `0721159b…ffee3a` |
| N-03b | 只读端口接口增加 `cancelProtection` 方法 | `typecheck` 退出 2，`TS2322: Type 'true' is not assignable to type 'false'` | `0721159b…ffee3a` |
| N-04 | drill stdout 拼入一个占位凭证值 | drill 退出 1（`stdout 不得出现凭证值 1 !== 0`）；`✖ drill-live-safety 端到端…` | `8375808e…a80fe3d` |
| N-05 | drill 注入 `process.env` | `scan:safety` 退出 1，`process.env hits: 1` | `8375808e…a80fe3d` |
| N-06 | `recordReconcile` 写入一行 `trading_accounts` | `✖ A-13（服务层）只增 audit_events，六个业务表行数不变` | `003f6fa9…cb71105` |
| N-07 | `snapshot` 忽略 `protection.status`（只看 `evaluateRiskGate`） | `✖ A-15 armed + clean 报告时…`、`✖ A-15 armed + clean 报告下…`（域层 + 服务层各一） | `0721159b…ffee3a` |
| N-08 | `toggleHalt` 先 `commit` 后写审计 | `✖ A-16 审计失败时 disengage 不改闸门且零新增事件`、`✖ …reengage…` | `003f6fa9…cb71105` |

## 契约偏差与实现口径

- **R1（已获批）**：轮换 `event_id` 用 `config.change:rotation:<request_id>`（R0 前缀被冻结脱敏守卫拒写）。
- **R2 落地口径**：
  - `result.snapshot` 反映切换前 armed；闸门只在审计成功后 `commit`（与 §5.1/§5.2 一致）。
  - `propose` 失败时 `next_armed` 取当前 armed（接口注释口径「ok:false 时等于当前 armed」；在常规 disarmed 场景即 `false`）。
  - 服务层 `protectionSnapshot`：无端口、端口抛错、结构未知一律 `unread`；端口成功但保护单为空按 `unconfirmed`（严于「全部 confirmed」的空集解读，保持 fail-closed；R2 未要求空集放行）。
  - 演练前置仍用干净报告把闸门置 armed，再验证 disengage 的 `changed:true` 路径；`changed:false` 分支单列用例覆盖。
