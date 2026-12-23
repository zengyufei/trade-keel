# Issue #58 / REQ-T4-04 自动开仓所有者与共用预算账本（策略 B 接入）证据包

**结论**：按实现契约 v1 完成 G-01…G-07 的后端切片——新增 `auto_open_owner`（迁移 v6）、`AutoOpenOwnerStore`、`StrategyBEntry`，A/B 共用同一预算账本、授权、时间禁入与账户风控；`npm run typecheck`、`npm test`（含 build、`node --test` 与三扫描）、`npm run evidence:marker` 全部退出码 0。代码与证据已本地提交，**未 push / 未开 PR / 未请求评审 / 未合并 / 未关闭 #58**（按派单要求）。

- 原事项：zengyufei/trade-keel #58（REQ-T4-04 / FN-5.6）
- 实现契约：`CONTRACT-v1.md`（与 `/tmp/archbot-trade-keel-58-contract-v1.md` 逐字一致，`cmp` 通过；sha256 `5d0213d4579e86f1595b27269087515125ebcc0b5cde5142516a497b2d54bca3`）
- 分支：`feat/issue-58`（从 `origin/main` 基线 `8c8e162bf0dbce596bf93faa23b9356db9775115` 新建，未 rebase/squash 既有历史）
- 实现提交：`9639f10788e677d23ceb2238f9d4284fd58f7564`（tree `2368f1cc9a5c10e7d62aea741fa96799439b021f`）
- 冻结前补齐提交：`6ecd8283424ab47a3164b3dca64c27d7bab69caa`（tree `1d5a8835b60579e689eb7656ffa684ef7f7ddf4a`，只加 A8/A9/A14 测试与证据，未改生产代码）
- 最终冻结产物 head：`2ea7b3bb18d225e08f17ec4891858082225a5e56`（tree `5e7fe938d31b5990773e586c92b12fad054eb819`）
- 本次 README 回填提交：仅文档，head/tree 以 `git log -1 --format='%H %T'` 为准
- 数据边界：全部用例与样本为受控合成 fixture；不含真实账户凭证、API Key、交易所数据或绝对路径；B 仅走本地沙盘撮合。

## 1. 变更文件（契约 §3.1 白名单逐文件）

新增：

| 文件 | 内容 |
| :--- | :--- |
| `apps/desktop/src/trade/auto-open-owner.ts` | `AutoOpenOwnerStore`（`read/resolve/set/switchBlockers/assertScope`）、`OwnerSwitchBlockedError`、`AUTO_OPEN_OWNERS`、`DEFAULT_AUTO_OPEN_OWNER`；`set` 单写事务内做作用域校验、`request_id` 幂等（冲突 `trade_duplicate_id`）、切换前置校验、写表与 `config.change` 审计（走 `TradeRepository.appendAuditEvent`） |
| `apps/desktop/src/trade/strategy-b-entry.ts` | `StrategyBEntry`：单写事务 → 幂等回执 → owner 闸 → 同币占用（`readSameCoinOccupancy`）→ `admitStrategyIntent(..., 'strategy_b', ...)` → 共用账本 `swing` 桶 → `toRiskStateRow` 写回同一 `risk_state` 行 → `prepareSubmission(source:'strategy_b', strategy_version:'B-v0.1')` → `SandboxExecutor`；非 B 所有者返回 `display_only` 且零副作用 |
| `apps/desktop/test/trade-auto-open-owner.test.mjs` | A3/A4/A10/A11/A12、S58-01、跨账户隔离；样本期望码从 `output/issue-58/samples/*.json` 读取 |
| `apps/desktop/test/trade-strategy-b-entry.test.mjs` | A6/A7/A9/A13/A14、S58-02…05；样本期望码从 JSON 读取 |
| `output/issue-58/*` | 本证据包（契约副本、结果、迁移、样本、界面 N/A、已知问题） |

修改：

| 文件 | 改动 |
| :--- | :--- |
| `apps/desktop/src/storage/migrations.ts` | 追加 `006_auto_open_owner`（STRICT、PK `(mode, account_id)`、FK `trading_accounts`、owner CHECK；Down 有行守卫）；`LATEST_SCHEMA_VERSION` 5→6；未动 v1–v5 |
| `apps/desktop/src/trade/same-coin-priority.ts` | `SameCoinAttribution` 增 `'strategy_b'`；`payloadAttribution` 认 `source==='strategy_b'` 与 `strategy_version==='B-v0.1'`；`nonAOccupancyReason` / detail 标签「策略 B」 |
| `apps/desktop/src/trade/order-intent.ts` | `OrderIntentSubmitInput.source` 增 `'strategy_b'`；`isAutoStrategySource` 使 A/B 在来源白名单、授权、缺准入拒绝上同权；`sandbox_sim`/`manual` 路径不变 |
| `apps/desktop/src/trade/strategy-a-entry.ts` | 仅在 `enter()` 开头加 owner 闸：非 `strategy_a` 返回 `display_only` 回执，其余逻辑零改动 |
| `apps/desktop/src/trade/index.ts` | 导出新模块类型与常量 |
| `apps/desktop/test/trade-migration.test.mjs` | v6 断言、表数量 12→13、Down 版本列表、跨作用域隔离（+3 项） |
| `apps/desktop/test/trade-same-coin-priority.test.mjs` | B 归属识别与占用 detail（+2 项） |
| `apps/desktop/test/trade-strategy-a-entry.test.mjs` | 缺省 A 不变 + owner 非 A 时 display_only（+2 项） |
| `docs/architecture/t2-execution-contract.md` | §8 表清单增 `auto_open_owner`，表数量口径更正为 13（12 业务 + `schema_migrations`），「其余 9 张」→「其余 10 张」并列入 `auto_open_owner`，§9 相关行同步 |

`git diff --stat`（不含新增文件）：9 files changed, 226 insertions(+), 21 deletions(-)。未改 `strategy-b-v01.ts` / `strategy-b-params.ts` / `strategy-a-v01.ts` / `strategy-a-v02.ts` / `ipc-manifest.ts` / preload / renderer；未新增 IPC 通道、领域码或表列。

## 2. 命令与结果（在 `apps/desktop` 执行，网络禁用的 sandbox 内）

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` | exit 0（无输出错误） |
| `npm test` | exit 0；780/780 pass；`scan:ipc` / `scan:storage` / `scan:trade` 各 0 违规 |
| `npm run evidence:marker` | exit 0；合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM |

基线（同一 worktree，开工前 `8c8e162`）：`npm test` 749/749、typecheck/扫描/marker 全绿。本票后 **780 = 749 + 31**。详见 `TEST-RESULTS.md`。

冻结前补齐的 A8/A9/A14 只新增测试与证据，**未改生产代码**：A8 双向共用预算（A→B 与 B→A）、A9 owner 非 A 时 ManualDesk 减仓/平仓仍成功、A14 owner=A 时连续两笔 B 信号均零意图。

## 3. 样本

`output/issue-58/samples/S58-01.json … S58-05.json` 为五类拒绝/提示样本；测试直接读取 JSON 断言期望码（不在测试内手抄第二份期望值）。判定表见 `SAMPLES.md`。

## 4. 界面

本票无界面变更：`UI-CHECKS.md` 写 N/A 及理由。

## 5. 提交记录

- 基线：`8c8e162bf0dbce596bf93faa23b9356db9775115`
- 实现提交：`9639f10788e677d23ceb2238f9d4284fd58f7564`（tree `2368f1cc9a5c10e7d62aea741fa96799439b021f`）
- 冻结前补齐提交：`6ecd8283424ab47a3164b3dca64c27d7bab69caa`（tree `1d5a8835b60579e689eb7656ffa684ef7f7ddf4a`）
- 最终冻结产物 head：`2ea7b3bb18d225e08f17ec4891858082225a5e56`（tree `5e7fe938d31b5990773e586c92b12fad054eb819`）
- 分支：`feat/issue-58`（工作树 `trade-keel-58-auto-owner`）
