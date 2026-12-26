# #67 验证记录

- 契约：`/tmp/archbot-67-implementation-contract.md`，R1，421 行，sha256 `398461e217fb2dbd8c6617dd6715bec547964aec08bed0448e4faa2d2f653a12`（开工与续跑两次 `shasum -a 256` 自检相符）。
- 基线：`4979722cd7f63cb926034eff4468bf2baed85343`（= origin/main）。
- 全部命令在 `apps/desktop` 下、`sandbox-exec -p '(version 1) (deny network*) (allow default)'` 中执行，网络不出。
- 原始输出：`logs/gate-01…gate-10`；负向验证：`logs/negative/`。

## 十条门禁（真实退出码与计数）

| # | 命令 | 退出码 | 关键计数 | 日志 |
| --- | --- | ---: | --- | --- |
| 1 | `npm run typecheck` | 0 | 无 TS 报错 | `logs/gate-01-typecheck.txt` |
| 2 | `npm test` | 0 | tests 975 / pass 975 / fail 0；内置 scan:ipc / scan:storage / scan:trade 均 0 违规 | `logs/gate-02-npm-test.txt` |
| 3 | `npm run scan:ipc` | 0 | 7 目标，0 违规 | `logs/gate-03-scan-ipc.txt` |
| 4 | `npm run scan:storage` | 0 | 0 违规 | `logs/gate-04-scan-storage.txt` |
| 5 | `npm run scan:trade` | 0 | 0 违规（覆盖新增 `src/trade/live-safety.ts` 与其 `dist` 产物） | `logs/gate-05-scan-trade.txt` |
| 6 | `npm run scan:credential` | 0 | loaded 3/3、阳性对照 3/3、各面 output hits 0、SQLite 字节命中 0 | `logs/gate-06-scan-credential.txt` |
| 7 | `npm run scan:live` | 0 | 6 文件、写接口 0、禁用词 0、env 0、隔离 0、阳性对照 7 | `logs/gate-07-scan-live.txt` |
| 8 | `npm run scan:safety` | 0 | 5 文件（3 源 + 2 产物）、写接口 0、`process.env` 0、凭证字面量 0、领域方向 0、阳性对照 14 类 / 22 命中 | `logs/gate-08-scan-safety.txt` |
| 9 | `npm run evidence:marker` | 0 | 五个面（快照 / 两类 IPC 错误 / 主进程日志 / 渲染 DOM）命中均 0 | `logs/gate-09-marker.txt` |
| 10 | `npm run drill:live-safety` | 0 | 审计 8 条（event_id 唯一）、六个业务表行数 0→0 不变、保护 2 条（live stop_loss 1）、端口写调用 0 / 只读查询 2、凭证零出现 9/9、阳性对照 9/9 | `logs/gate-10-drill.txt` |
| 11 | `git status --porcelain` 空；`git diff --name-only 4979722c..HEAD` = 白名单 | 见 `IMPLEMENTATION-REPORT.md` 冻结身份节 | — | 提交后复跑记录见 `logs/gate-11-worktree.txt` |

## 新增测试

| 文件 | 用例数 | 覆盖 |
| --- | ---: | --- |
| `test/trade-live-safety.test.mjs` | 11 | 类型级只读断言、端口成员、快照只读、急停、幂等、保护保留、解除 fail-closed、新进程默认 disarmed、命名空间拒绝 |
| `test/live-safety-service.test.mjs` | 12 | 审计口径、request_id 幂等、`risk.reject`、`reconcile_reference`、对账事件、脱敏、上下文校验、服务层零业务落库 |
| `test/live-credential-rotation.test.mjs` | 5 | 9 个占位值可读且互异、stale → unknown、B → consistent、凭证零外泄、读失败不写成功事件、drill 端到端 |

`npm test` 汇总：975 用例全通过（含上述 28 条新增）。

## A-01…A-14 逐条结论

| 验收 | 结论 | 依据 |
| --- | --- | --- |
| A-01 边界与只读 | 通过 | `git diff --name-only 4979722c..HEAD` 严格等于白名单（新增 A 文件 + 两处 M）；`scan:safety` 写接口 0 命中；未改 `ipc-manifest` / preload / renderer / `HALT_FLAGS` / #61 / #65 / 既有扫描与测试；错误码全部复用既有集合 |
| A-02 轮换演练可运行 | 通过 | `live-credential-rotation.test.mjs` 第 1、2 条；drill 第 2 步；9 个占位值在 stdout / 日志 / 证据 / 审计零出现（drill `logs/drill-credential-scan.json`，测试 `countOccurrences===0`） |
| A-03 旧凭证失效 fail-closed | 通过 | stale 端口 → `runLiveSync` `status:'unknown'`、`unknown_state:true`、`new_risk_allowed:false`、`persisted:false`；drill 第 2 步与对账 `unknown` 事件 |
| A-04 新凭证可用 | 通过 | B 端口 → `status:'consistent'` 且 `account_report != null`；仍 `new_risk_allowed:false`；drill 第 7 步复跑 `persisted:false` |
| A-05 人工急停停止新增风险 | 通过 | 域层测试 + 服务层 `host.toggle` 事件；drill 第 3 步：`new_risk_allowed:false` / `risk_trading_disarmed`；`reduce_risk/cancel/protection_maintenance/reconcile` 放行 |
| A-06 幂等 | 通过 | 服务层同 `request_id` 重放返回首次事件、行数不变；不同 `request_id` 重复 disengage（已 disarmed）→ `changed:false`、`audit_event_id` 空、无新增事件 |
| A-07 保护只读呈现 | 通过 | `LIVE_PROTECTION_PORT_IS_WRITE_FREE === true`；静态端口成员仅 `name/writable/stats/queryProtectionOrders`；fixture 含 ≥1 条 `state:'live'` 的 `stop_loss`；快照含 `protection_id/trigger_price/quantity/state` |
| A-08 保护保留 | 通过 | disengage 前后 S0/S1 `deepEqual`；端口写调用 0、只读查询 2；`persisted:false`（drill 第 4、7 步） |
| A-09 解除 fail-closed | 通过 | `unknown_state` → `ok:false/unknown_state_reconcile_required`；`uncovered_quantity>0` → `ok:false/protection_unconfirmed`；两者均保持 disarmed 并写 `risk.reject`（drill 第 5 步） |
| A-10 显式解除 | 通过 | 干净报告 → `changed:true` / armed / `increase_risk` 放行；写 `host.toggle`（`toggle:'reengage'` + `reconcile_reference`）；新 `LiveHaltControl` 默认 disarmed（drill 第 6 步） |
| A-11 事件可追溯 | 通过 | `listAuditEvents` 按 `occurred_at,rowid` 返回 8 条；`event_id` 唯一；`before/after` 显式；`audit-summary.md` |
| A-12 脱敏 | 通过 | `scan:safety` / `scan:credential` / `scan:live` 全绿；9 个占位值在 process.env、日志、错误栈、证据、审计零出现，阳性对照命中（drill 9/9） |
| A-13 零业务落库 | 通过 | drill：只增 `audit_events`（0→8），`positions/orders/order_intents/fills/risk_state/trading_accounts` 0→0；服务层用例同样断言六表不变 |
| A-14 门禁 | 通过 | 上表十条门禁全绿；工作树干净、白名单外零 diff（提交后复跑） |

## N-01…N-06 负向验证（变红用例 + 还原证明）

备份目录 `/tmp/tk67-neg-backup/`；每项「改坏 → 跑出红 → `cp` 原样还原（不手工反改）→ sha256 前后一致 → 全绿复跑」。日志在 `logs/negative/`。

| 项 | 注入缺陷 | 变红信号 | 还原 |
| --- | --- | --- | --- |
| N-01 | `LiveHaltControl.reengage` 去掉 `unknown_state` 判定 | `test/trade-live-safety.test.mjs`：`✖ A-09 状态未知时解除被拒且保持 disarmed`（fail 1） | `live-safety.ts` sha256 前后 `c684ba03…c7d4` 一致，复跑 11/11 绿 |
| N-02 | `disengage` 不 `disarm`、改写 `arm` | 同文件：`✖ A-05/A-08 急停后停止新增风险…`、`✖ A-06 disengage 状态幂等…`（fail 2） | 同一 sha 一致，复跑 11/11 绿 |
| N-03 | 只读端口加写方法（`cancelProtection`） | (a) 实现注入 → `✖ A-07 保护端口类型级无写方法，静态端口只有只读成员`；(b) 接口注入 → `npm run typecheck` 退出 2，`TS2322: Type 'true' is not assignable to type 'false'` | `live-safety.ts` sha 一致；复跑 11/11 绿 |
| N-04 | drill 把占位凭证值拼进 stdout | drill 退出 1（`stdout 不得出现凭证值 1 !== 0`）；`✖ drill-live-safety 端到端…` | `drill-live-safety.mjs` sha 前后 `6c16c6ab…aeec` 一致；drill 退出 0、测试 5/5 绿。原始红日志含凭证值，已用 9 个值替换为 `[CREDENTIAL-VALUE-REDACTED]` 后入库 |
| N-05 | drill 注入 `process.env` | `npm run scan:safety` 退出 1，`process.env hits: 1` | `drill-live-safety.mjs` sha 一致；复扫退出 0 |
| N-06 | 服务层对账时写一行业务表（`trading_accounts`） | `✖ A-13（服务层）只增 audit_events，六个业务表行数不变`（fail 1） | `live-safety-service.ts` sha 前后 `60720cec…b9e02` 一致；复跑 12/12 绿 |

## 契约偏差（已获裁定的 R1）

- R0 的轮换 `event_id` 前缀 `config.change:credential` 与冻结脱敏守卫冲突（`redact()` 将 `credential:<值>` 改写为 `[REDACTED]`，`assertSafeAuditIdentifier` 拒写）。已按 ArchBot R1 裁定改为 `config.change:rotation:<request_id>`，仅改单点常量 `ROTATION_EVENT_ID_PREFIX`；action / entity_type / reason_code / before / after / payload 均按原 §3.2 不变。
- 其余条款零偏差。
