# #68 切片 A 证据包（崩溃 / 休眠恢复保持新增风险关闭 · REQ-T7-05）

- 分支: `zengyufei/trade-keel-68-slice-a`
- 实现 head: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`
- 父链: `148f64b` ← `0f51c96` ← `76e585d2baf7c39aa10dc32f589100b75425b4ba`（基线 `origin/main`）
- 本证据提交只追加 `output/issue-68/**`；实现代码与门禁日志对应的树逐字节一致。
- 未 push / 未建 PR / 未合并 / 未 amend / 未换分支。

## 1. 契约链（本票唯一依据，逐版实算）

| 版本 | 行数 | 字节 | sha256（实算） |
| :--- | ---: | ---: | :--- |
| v1（作废） | 259 | 25341 | `f1a57ccab38d45a8e7ddc4d237bc2c2c917975d8169f182eeeecfd9b4546fe4c` |
| v1.1（作废） | 262 | 26930 | `b879683dbde341a58ff901b6bb1c372b045ca774057e749d53ef93acd6bfa3b1` |
| v1.2（作废） | 284 | 29462 | `6380e0575d675320e099ac6f7e5acb3a43525832ab57e76712ddee8fd5e30991` |
| **v1.3（实施依据）** | **285** | **30511** | **`fff789e73327a4dfacc845a5eef0c0a952aff2c1fa3df0d72cffbb866e07ed48`** |

> v1.3 文档曾在未推送提交内把 §13 自述从 v1.2 订正为 v1.3：
> 旧 `6245e7740179519f737fa5e50fdc571b92e7eae6f29e1440db37c8f4424337f0` → 新 `fff789e7…7ed48`；
> 变动仅 §13 首条与版本示例，`get recoveryRepository()`、断言、白名单、门禁一字未动，实现无需返工。

## 2. 基线登记（测试计数，不写死总数）

| 时点 | 命令 | tests | pass | fail | exit |
| :--- | :--- | ---: | ---: | ---: | ---: |
| 基线 `76e585d2`（切片改动前） | `npm test` | 1123 | 1123 | 0 | 0 |
| 实现 head `148f64b`（本切片后） | `npm test` | 1156 | 1156 | 0 | 0 |

- 本切片新增 4 个测试文件、33 个用例；基线日志见 `logs/baseline-npm-test.md`。

## 3. 十三门禁（`apps/desktop`，沙箱禁网，真实退出码）

汇总见 `gates-summary.md`，逐份日志（含完整 stdout/stderr）见 `logs/gates/`。全部 `exit_code = 0`：

`typecheck` · `test` · `scan:credential` · `scan:live` · `scan:safety` · `scan:compat` · `scan:health` ·
`evidence:marker` · `drill:live-health` · `drill:live-safety` · `scan:recovery` · `drill:recovery` · `build`

关键读数：

- `npm test`: `ℹ tests 1156 / pass 1156 / fail 0`；`scan:ipc` / `scan:storage` / `scan:trade` 均 `0 违规`。
- `scan:recovery`: `violation hits: 0`、`write-interface hits: 0`、`network hits: 0`、`process.env hits: 0`、
  `credential literal hits: 0`、`arm() production call hits: 0`、`positive-control classes: 20 / hits: 24`。
- `drill:recovery`: 五场景按契约结论；`audit_events 0 → 4`（`host.toggle` 1 + `config.change` 3）；业务表 `0 → 0`。

## 4. 演练摘要（`drill:recovery`，假端口驱动）

| 场景 | 结论 |
| :--- | :--- |
| 1 suspend | `armed: true → false`；disarm 先于审计（违规 0）；恰 1 条 `host.toggle` |
| 2 resume | `armed=false` 幂等；只写 1 条 `config.change/live_reconcile`；`has_reconcile_result=false` |
| 3 重复事件 | 同秒 `resume×2 + suspend×1` ⇒ 审计 `2 → 2`（`request_id` 幂等） |
| 4 唤醒后 evaluate 失败 | `level=unknown` / `green_safety_allowed=false` / `has_reconcile_result=false` / `armed=false` |
| 5 恢复中途再 suspend | evaluate 成功（`healthy`、`has_reconcile_result=true`）但 `armed=false`；再 suspend 仍 `false` |

原始证据：`logs/drill-live-recovery.out.txt`、`logs/drill-live-recovery.scenarios.json`、
`logs/drill-live-recovery.audit-events.json`、`logs/drill-live-recovery.table-counts.json`。

## 5. 断言矩阵 A-01 … A-18

见 `assertion-matrix.md`（编号 → 测试文件/用例名 → 结论），含：
A-04 前置构造、A-07 审计抛错注入方式、A-15 `listenerCount` 观测方式；A-03 / A-04 的可证明范围按 v1.3 标注。

## 6. `repository` 访问面

见 `repository-access-audit.md`：`git grep -c '\.repository' -- apps/desktop/src/main` =
`7 / 3 / 10 / 19`（仅基线四文件；trade-session 基线 18 + v1.3 访问器 1），
`trade-session.ts` numstat `1 0`，`index.ts` 复用会话既有 repository（无第二个 `SqliteDriver` / `TradeRepository`）。

## 7. 与契约的偏差 / 实现口径说明

1. **`dispose()` 语义**：服务不持有端口订阅，`dispose()` 是幂等释放标记；端口退订由
   `index.ts` 的 `unsubscribePower()` 在 `before-quit` / `window-all-closed` 成对调用。
   A-15 由「端口退订一次两事件都停」与「`dispose` 幂等」两项分别覆盖。
2. **`host.toggle` 判定**：用 `gate.isArmed`（disarm 前捕获）决定是否落库；域状态机
   `RecoveryLifecycle.changed` 因「领域从不 arm」恒为 false，只作状态记录。
3. **`config.change` 的 `before_state`**：取 `{"status":null}`（与 #67 `recordReconcile` 同形）；
   契约仅固定 `after_state`/`payload`。
4. **`now` 的用途**：仅在事件 `occurred_at` 不可解析 / 形态越界时兜底；状态不以时钟推断。
5. **`package.json`**：净新增 `scan:recovery` / `drill:recovery` 两行；原末行 `drill:live-health`
   追加逗号（JSON 语法必需），未改依赖、未改其它 script。
6. **事件丢失**：不防御（契约 §12 L-2 / 跟进票 #233）；本轮无生产 `arm()` 入口，`arm()` 生产调用 0。
7. **v1.3 sha 订正**：见 §1 注记。

## 8. 未验证项

- Electron 实窗口睡眠 / 唤醒目视验收（契约 §12 L-3）不在本切片；自动化以注入端口 + 离屏断言覆盖。
- 切片 B（`renderer.ts` 的 `focus` 重拉、V-01…V-06）由 FrontendBot 交付，本证据包不含。
- L-1 残留帧路径未被断言（依赖 Electron 实际行为）。

## 9. 环境与清理

- `apps/desktop/node_modules` 缺失期间使用临时只读软链
  `/Users/Zhuanz1/orca/workspaces/trade-keel/ae152-154-fix/apps/desktop/node_modules` 供命令运行。
- 首次移除：`2026-12-27T09:44:35Z`；为在提交树复跑十三门禁再次挂载；**最终移除：`2026-12-27T09:49:02Z`**。
- `node_modules` 未入库（`git status` 无该路径），`dist/` 已被 `.gitignore` 忽略。
- 全程 `sandbox-exec` 禁网；未读真实凭证、未连真实 OKX、未调任何交易写接口。
- 证据中的合成夹具账户标识（如演练 / 测试里的 `acct_*`）已按 `acct#<长度>` 脱敏；凭证 canary 零出现。
