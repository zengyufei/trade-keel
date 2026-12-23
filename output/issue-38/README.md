# Issue #38 证据包（REQ-T2-05 / FN-6.4 可信时钟与时间禁入门禁）

## 目标

按冻结契约 `CONTRACT-v1.md`（sha256 `31dd2b81c0f2236b68fbd5a5df571d3523a6ce17c05067ad8f86e7e8fa507bd7`）实现统一时间禁入后端门禁：

- 可信时钟证据端口与固定阈值校验；不可信一律 fail closed，且不推算解锁时刻。
- 手动新增风险、策略 A、策略 B 三个入口共用同一 `TimeGateService.evaluate`。
- `trade:snapshot` 增只读 `time_gate` 字段，按 G-05 接口 8 项（A11 计数表述差异见 KNOWN-ISSUES）。
- 按 `(mode, account_id)` 的显式启用/关闭持久化（v7 `time_gate_config`）与 `config.change` 审计。
- 宿主 30s 清扫节拍，仅撤本作用域手动未成交入场单；快照读取无副作用。

## 基线

- 基线提交：`c8ea1c241d3e9f775dfcfeebea758d07dd205cf7`（`origin/main` 当时 head）
- 工作分支：`trade-keel-38-time-gate`（worktree `trade-keel-38-time-gate`）
- 实现提交 head：`f420157756d320d3270189ff772956a76cb01b8e`
- 实现提交 tree：`eba951051c894107dad7f9aa70cbf53f02e50ba2`
- 最终本地交付提交（复核非语义修正）head：`19887097f039c0aac5ca7b3f35b6dc4e2c5d5c7a`
- 最终本地交付提交（复核非语义修正）tree：`39a875e7c3721c9c72038258ff8082ef93f95e1c`
- 返工前最终 HEAD：`8f449ebb01b6b92fb745a10e1a6ca515a1ee23cc` / tree `242c071d6fc2347db94a8318734d0471e7564098`
- A6 返工提交（仅测试与证据包，源码零改动）head：`4809efc8a6a13155b9d668798e2939ba5faa98c7`
- A6 返工提交 tree：`7db211d3450aca2959e9872029dd9216e3a626eb`（父提交 `8f449ebb01b6b92fb745a10e1a6ca515a1ee23cc`）
- 本条 README 回填提交仅改本文件，不改变上述提交的代码内容；本地提交，不 push。

## 结论

- A1–A14 全部由自动化用例覆盖；A15/A16 由本包命令输出与文件清单证明。
- `npm run typecheck` 0；`npm test` 810/810（基线 780/780，实现阶段 807/807）；三扫描 0 违规；`npm run evidence:marker` 0。
- 未新增 IPC 通道、领域码或 `TradeErrorCode` 成员；未改 v1–v6 迁移与 `calculateSchedule` 语义。
- A6 返工（ReviewBot AUDIT_INVALID）：仅扩展测试与证据包，补策略 B 门禁撤单/释放占用断言、S38-04 保护保留断言、A/B 构造非函数 `time_gate` 断言；`git diff 8f449ebb..HEAD -- apps/desktop/src` 为空。

## 文件清单

新增：

- `apps/desktop/src/trade/trusted-clock.ts`
- `apps/desktop/src/trade/time-gate-service.ts`
- `apps/desktop/src/trade/pending-entry-orders.ts`
- `apps/desktop/test/trade-trusted-clock.test.mjs`
- `apps/desktop/test/trade-time-gate-service.test.mjs`
- `output/issue-38/*`（本包八项 + `samples/S38-01.json` … `S38-06.json`；既有 `time-gate-scope.md` 未改写）

修改：

- `apps/desktop/src/storage/migrations.ts`（追加 v7）
- `apps/desktop/src/trade/manual-desk.ts`（新增风险门禁）
- `apps/desktop/src/trade/strategy-a-entry.ts` / `strategy-b-entry.ts`（入口门禁 + 共享 pending 查询）
- `apps/desktop/src/trade/trade-ipc-contract.ts`（`TradeTimeGateView` / `TradeSnapshot.time_gate`）
- `apps/desktop/src/main/ipc-boundary.ts`（白名单逐字段拷贝）
- `apps/desktop/src/main/trade-session.ts`（时钟选项、`refreshTimeGate`、`startTimeGateTicker`）
- `apps/desktop/src/main/index.ts`（ticker 启动/清理）
- `apps/desktop/src/trade/index.ts`（导出）
- `docs/architecture/t2-execution-contract.md`（§8 表清单/数量、§12 快照字段）
- 既有测试：`trade-migration` / `trade-ipc` / `trade-manual-desk` / `trade-instrument-authorization` / `trade-strategy-a-entry` / `trade-strategy-b-entry`

## 命令与结果

| 命令（`apps/desktop` 下，均 `sandbox-exec` 禁网） | 结果 |
| :--- | :--- |
| `npm run typecheck` | exit 0，无输出 |
| `npm test` | exit 0；`tests 810 / pass 810 / fail 0`；IPC 扫描目标 7、存储扫描目标 15、交易扫描目标 112，均 0 违规 |
| `npm run evidence:marker` | exit 0；合成标记未出现在快照/IPC 错误/主进程日志/渲染 DOM |

详见 `TEST-RESULTS.md`。

## 哈希与冻结

- `CONTRACT-v1.md` 是契约 v1 冻结副本，sha256 `31dd2b81c0f2236b68fbd5a5df571d3523a6ce17c05067ad8f86e7e8fa507bd7`。
- 该副本与 `/tmp/archbot-trade-keel-38-contract-v1.md` 现版本**不逐字一致**：ArchBot 已在冻结后追加 A11 计数裁定与 §3.1 连带测试说明，现版本 sha256 `b9a3e47f488dded8d7d59089ffc58acb7a447fc9489b1b79e598724aa494dcb6`。按返工指令，本包不重抄追加段，冻结副本保持不变；A11 差异按追加段裁定为笔误，以 G-05 接口 8 项为准（见 `KNOWN-ISSUES.md`）。
- 本包不 push、不开 PR、不合并、不删分支、不关闭 #38。

## 分项索引

- `TEST-RESULTS.md`：命令、前后用例数、真实输出摘要。
- `CONFIG-MIGRATION.md`：v7 Up/Down、表数量口径、隔离测试、端口 N/A 理由。
- `SAMPLES.md`：六类样本判定表与测试映射。
- `UI-CHECKS.md`：N/A 说明。
- `KNOWN-ISSUES.md`：已知问题、本版不做、Q3/owner 门说明。
