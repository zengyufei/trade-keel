# Issue #208 验证：手动交易入口 request_id 透传与审计（REQ-T2-14 遗留 G1）

依据：实现契约 v1.1 `/tmp/archbot-208-implementation-contract.md`（sha256
`f9d4eca0f1662de86881d841542b9d56b71ae8ca6a54b4968235b92a6c261065`，258 行，
2026-12-24 ArchBot 冻结；v1.1 追加 §12 冲突裁定）。开工前核对 sha256 与行数一致。
关联冻结文档 `docs/architecture/t2-execution-contract.md` §9.1 / §9.2 / §9.2.1 零改动。

单切片实现：手动四类操作成功路径审计、手动风控拒绝审计、宿主生成
`req_manual:<uuid v4>` 并透传、审计与业务同事务、按 `request_id` 检索与重放。

## 基线与提交身份

| 项 | 值 |
| :--- | :--- |
| 契约版本 | v1.1（sha256 `f9d4eca0f1662de86881d841542b9d56b71ae8ca6a54b4968235b92a6c261065`，258 行） |
| 基线 `origin/main` | `b8d48d57af4550666910d5035707c69540b2462e`（#188 收口后，PR #219 merge） |
| 工作分支 | `zengyufei/trade-keel-208-manual-audit` |
| 工作区 | `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-208-manual-audit` |
| 实现提交 head | `288fe49d6dcde14b738d4daf02baaaaa4341b81e` |
| 实现提交 tree | `a7bbf8f4d602148981731ab4097c4d7bb9beedb0` |
| 实现提交父提交 | `b8d48d57af4550666910d5035707c69540b2462e`（= 基线，实测 `git rev-parse HEAD^`） |
| 证据提交 | 本文件所在提交，父 = 实现提交 `288fe49…`；最终 head 由交付回报实测回填 |

单父链：`b8d48d57` → 实现提交 `288fe49` → 证据提交。无 rebase / squash / 历史折叠 /
换分支 / 改基；不 push、不建 PR、不合并。

## 变更文件清单（白名单内）

```text
20   3   apps/desktop/src/main/trade-session.ts
11   0   apps/desktop/src/trade/index.ts
322  0   apps/desktop/src/trade/manual-audit.ts        （新建）
230  137 apps/desktop/src/trade/manual-desk.ts
9    1   apps/desktop/src/trade/sandbox-executor.ts
7    5   apps/desktop/test/trade-instrument-authorization.test.mjs
22   2   apps/desktop/test/trade-ipc.test.mjs          （契约 v1.1 §12 仅单断言块）
730  0   apps/desktop/test/trade-manual-audit.test.mjs （新建）
17   17  apps/desktop/test/trade-manual-desk.test.mjs
5    3   apps/desktop/test/trade-strategy-b-entry.test.mjs
3    3   apps/desktop/test/trade-time-gate-service.test.mjs
```

`output/issue-208/**` 为本证据包（本文件 + 命令输出摘要）。

禁区零改动自证（实测）：

```sh
git diff b8d48d57..HEAD -- \
  apps/desktop/src/renderer apps/desktop/preload \
  apps/desktop/src/main/host-ipc.ts apps/desktop/src/main/ipc-manifest.ts \
  apps/desktop/src/trade/trade-ipc-contract.ts \
  apps/desktop/src/storage docs AGENTS.md | wc -l
# → 0
```

`git diff --name-only b8d48d57..HEAD` 仅 11 个白名单文件（不含 `output/issue-208/`，证据在后续提交）；
`apps/desktop/test/trade-ipc.test.mjs` 的改动仅限用例「未成交后撤销走真实 IPC」的
`auditDb` 断言块（契约 v1.1 §12 授权范围），未新增用例、未改 IPC 载荷 / host-ipc /
ipc-manifest / preload / renderer。

## 实现要点

- **request_id 来源**：宿主 `TradeSession` 每次手动入口生成一次
  `req_manual:<uuid v4>`（`TradeSessionOptions.newRequestId?` 仅供确定性测试注入），
  透传给 `ManualDesk.submit / cancel / closePosition`。IPC 载荷、解析器、host-ipc、
  ipc-manifest、preload、renderer 零改动。
- **fail closed 先于读**：`manualRequestId(operation)` 在三入口方法最前执行；
  缺失 / 空白 / 非对象 / 非字符串 / trim 后超 128 字符 → `trade_invalid_argument`
  `{ field: 'request_id' }`，任何仓储读 / 写之前失败。
- **同事务**：`SandboxExecutor` 新增可选 `recordAudit`，在写事务内、`updateOrder`
  之后调用；`submit` / `closePosition` 审计与订单 / 意图 / 成交 / 持仓 / 账本同事务，
  抛错整体回滚。`cancel` 由 `ManualDesk` 用 `repository.writeTransaction`
  包裹 `updateOrder` 与审计。拒绝路径在独立写事务追加 `risk.reject`，写失败抛出。
- **拒绝判定显式集合**（`manual-audit.ts` 纯函数）：`product_unauthorized` /
  `short_not_supported` / `trade_position_conflict`，或 `trade_state_conflict` 且
  `detail.reason_code ∈ {time_window_blocked, unknown_state_reconcile_required,
  risk_daily_stop, risk_weekly_stop, risk_drawdown_stop}`。参数 / 状态 / 实体类错误不审计。
- **now 归一**：三入口各在方法开始取一次 `this.now()`；`closePosition` 原先
  第二次 `this.now()`（`matched_at`）收敛为入口 `now`，业务写入与 `occurred_at` 同值。
- **无迁移**：`audit_events` 仍 13 列，`client_intent_id` 仍无独立列；无 Up/Down。
- **审计写入口**：`manual-audit.ts` 零裸 SQL、无 `audit_events` 字符串，只经
  `TradeRepository.appendAuditEvent(..., { idempotent: true })`。

## 命令与真实数字（REQ-G-06 六项之一）

全部在 `apps/desktop` 下、经
`sandbox-exec -f /tmp/tk208-sandbox.sb`（profile 为 `(version 1) (deny network*) (allow default)`）
执行；纯本地沙箱、合成数据、无实盘 / 交易所写请求、不读写真实凭证。

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` | 退出码 0（`output/issue-208/typecheck.txt`） |
| `npm test` | 退出码 0；**tests 904 / pass 904 / fail 0 / skipped 0 / todo 0**（基线 889/889，本票 +15） |
| `npm test` 内置三扫描 | IPC 边界：目标 7、**0 违规**；存储边界：目标 28、**0 违规**；交易边界：目标 116、**0 违规** |
| `npm run evidence:marker` | 退出码 0；合成标记在快照 / IPC 错误 / 主进程日志 / 渲染进程 DOM 文本中均 0 命中（`output/issue-208/marker-summary.txt`） |
| #208 新增用例（`node --test test/trade-manual-audit.test.mjs`） | **15/15 通过**（含 A-01…A-14 与拒绝判定纯函数例） |

证据摘要：`output/issue-208/npm-test-summary.txt`、`typecheck.txt`、`marker-summary.txt`。

## 配置迁移（REQ-G-06 六项之二）

**无迁移**。本票不改审计表结构：`audit_events` 仍为 13 列（mode / account_id /
event_id / occurred_at / actor / action / entity_type / entity_id / request_id /
before_state / after_state / reason_code / payload），`schema_migrations` 版本仍为
`[1,2,3,4,5,6,7]`（`trade-audit-request-id-kind.test.mjs` B4 断言在本次全量中通过）。
不新增列 / 表 / Up-Down 脚本；回滚为纯代码回退，已追加审计事件 append-only 不删除。

## 演示步骤（REQ-G-06 六项之三）

```sh
cd apps/desktop
npm ci
npm run build
npm run migrate                       # 初始化临时状态库（也可由宿主启动时迁移）

# 自动化演示（真实 SQLite，无假 DOM）：
node --test test/trade-manual-audit.test.mjs

# 宿主透传演示（A-14 口径）：
#   new TradeSession({ mode: 'sandbox', accountId, databaseFilePath, now,
#                      newRequestId: () => 'req_manual:test-N' })
#   session.submitIntent(...) / session.cancelIntent(...) / session.closePosition(...)
#   repository.listAuditEvents(scope, { request_id }) 检索事件
```

隔离：所有命令不触网（sandbox deny network）、不接实盘、不用真实凭证。

## 测试摘要（REQ-G-06 六项之四）

- 全量 `npm test`：**904/904 pass，0 fail，0 skipped，0 todo**（基线 889，新增 15 例只增不减）。
- 新增 `test/trade-manual-audit.test.mjs`：15 例全绿，覆盖 A-01…A-14 与拒绝判定纯函数。
- 既有手动闭环回归不变：未成交撤单、成交后平仓、比例减仓、demo/live 模式拒绝、
  同币互斥、时间禁入阻断 / 降险放行、授权拒绝、reduce-only 不触发时间禁入
  （`trade-manual-desk` / `trade-instrument-authorization` / `trade-time-gate-service` /
  `trade-strategy-b-entry` / `trade-ipc` 全绿）。
- 三扫描 0 违规；`evidence:marker` 0 泄露。

## 验收 A-01…A-15 逐条（契约 §8）

| 断言 | 结果 | 直接证据 |
| :--- | :--- | :--- |
| **A-01** 成功下单 1 条 `order_intent.submit`（字段 / `request_id_kind`） | 通过 | `trade-manual-audit.test.mjs:86`；另含 reduce-only 手动单 `operation='reduce'` |
| **A-02** 成功撤单 1 条 `order.cancel` | 通过 | 同上 `:143`；`before_state.state='open'`、`after_state.state='canceled'` |
| **A-03** 全平 / 比例减仓 `operation=close/reduce` | 通过 | 同上 `:183`；前后持仓快照、`payload.fraction`、无 `order.cancel` |
| **A-04** 时间禁入拒绝 | 通过 | 同上 `:255`；`time_window_blocked` 与 `unknown_state_reconcile_required` 两态，零业务行 |
| **A-05** 账户停机拒绝 | 通过 | 同上 `:298`；daily / weekly / drawdown 三码，零业务行 |
| **A-06** 授权拒绝 | 通过 | 同上 `:328`；`product_unauthorized` / `short_not_supported`，零业务行 |
| **A-07** 同币互斥 | 通过 | 同上 `:360`；`trade_position_conflict` + 1 条 `risk.reject`，零新增业务行 |
| **A-08** 非风控拒绝不写审计 | 通过 | 同上 `:394`；已成交撤单 / 持仓不存在 / 非法数量各 0 条 |
| **A-09** 缺 request_id fail closed | 通过 | 同上 `:431`；8 种非法形态 × 三入口，零业务行零审计行 |
| **A-10** 审计失败回滚 | 通过 | 同上 `:465`；submit / close / cancel 抛错且零新增行，状态保持 |
| **A-11** 检索与重放顺序 | 通过 | 同上 `:516`；时间正序（先写晚事件）、同刻 rowid 追加序、撤单链相接 |
| **A-12** 模式 / 账户隔离 | 通过 | 同上 `:554`；acct_B 检索为空、跨域读写 `trade_scope_violation` |
| **A-13** 无绕过 | 通过 | 同上 `:574`（源码断言）+ 三扫描 0 违规 |
| **A-14** 宿主透传 | 通过 | 同上 `:586`；三次入口 4 次调用 4 个唯一 `req_manual:`，可按 id 检索；IPC 载荷字段集合不变；demo 模式仍拒且零审计 |
| **A-15** 回归 | 通过 | 全量 904/904 fail 0；typecheck 0；三扫描 0；marker 0；既有手动闭环用例全绿 |
| **E-01** 证据包六项 | 通过 | 本文件（运行命令 / 无迁移及原因 / 演示步骤 / 测试摘要 / 已知问题 / 本版不做） |

证据等级：以上均为**直接证据**（真实 SQLite + 真实 repository 的自动化断言、实测命令退出码与计数）；
无推断项。

## 已知问题（REQ-G-06 六项之五）

- **#39 不因本票关闭**：本票补齐手动路径 5 类事件中的下单 / 撤单 / 减仓 / 平仓与手动风控拒绝；
  G10 五路径完整性随 #208/#209/#210 推进，#39 关闭与否由 PMBot / owner 决定。
- `action` 枚举无「平仓 / 减仓」独立值：按契约 §3.4 以 `payload.operation` 区分，不扩枚举。
- 非闸门类拒绝（参数 / 状态 / 实体）按契约 §5.4 显式排除，不写 `risk.reject`；
  如产品要扩围需另开票。
- renderer 不展示 `request_id`（IPC 载荷不变，#208 范围外）。
- 未运行 Electron 真机打包 / GUI 演示与 `npm run build:app`：本票无界面改动，
  且验证在 deny-network 沙箱内完成；不影响 A-01…A-15 的自动化证据。

## 本版不做清单（REQ-G-06 六项之六）

- 不改 IPC 载荷 / 解析 / host-ipc / ipc-manifest / preload / renderer（`request_id` 不经 IPC 上送）。
- 不改 `audit_events` 表结构、不开迁移、不绕过 `TradeRepository.appendAuditEvent`。
- 不新增领域原因码（`reason_code` 只取 §9.2 既有值）；不改其它风险闸门逻辑。
- 不接实盘 / 交易所写请求 / 真实凭证；不伪造或用 `client_intent_id` 替代 `request_id`。
- #209（保护操作审计）/ #210（托管启停审计）不在本票。
- 不 push、不建 PR、不合并、不删分支、不关票、不联系 ReviewBot（由协调者按契约 §10 推进）。

## 工作树与临时依赖

- 运行 `npm test` / `typecheck` 所需的临时软链 `apps/desktop/node_modules`
  （→ 本地已安装依赖的 checkout）**已删除**，不提交；`git status --short` 干净
  （证据提交后复核）。
- 临时 sandbox profile `/tmp/tk208-sandbox.sb` 仅用于命令执行，未入库。
