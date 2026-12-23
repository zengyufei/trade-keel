# #58 测试结果

执行位置：`apps/desktop`。全部命令在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 内运行（网络禁用，本票无网络依赖）。

## 1. 基线（`8c8e162bf0dbce596bf93faa23b9356db9775115`，开工前）

| 命令 | 实际结果 |
| :--- | :--- |
| `npm run typecheck` | exit 0 |
| `npm test` | exit 0；`ℹ tests 749 / pass 749 / fail 0`；`scan:ipc` / `scan:storage` / `scan:trade` 全部 0 违规 |
| `npm run evidence:marker` | exit 0；合成标记未泄露 |

> 计数口径说明：契约 G-06/A15 记录的 `302/302` 为归档口径，本次在开工 worktree 以同一命令实测为 **749/749**（Node 测试运行器按实际 `test()` 执行数计，含循环生成的参数化用例）。本包以实测为准，780 仍高于 302 门槛。

## 2. 实现后（本分支）

| 命令 | 实际结果 |
| :--- | :--- |
| `npm run typecheck` | exit 0；`tsc -p tsconfig.json --noEmit` 无错误 |
| `npm test` | exit 0；`ℹ tests 780 / pass 780 / fail 0`；三扫描 0 违规 |
| `npm run evidence:marker` | exit 0；「合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中；脱敏链路成立」 |

`npm test` 内含：`npm run build`（tsc 产出 `dist/`）→ `node --test test/*.test.mjs` → `scan:ipc` / `scan:storage` / `scan:trade`。三扫描日志：

```
静态扫描结果：0 违规
存储边界扫描结果：0 违规
交易边界扫描结果：0 违规
```

## 3. 新增用例：31（749 → 780）

冻结前补齐（A8/A9/A14，只加测试、未改生产代码）：

| 用例 | 文件 | 断言 |
| :--- | :--- | :--- |
| `#58 A8 共用预算：A 侧 swing 占用后 B 看到同一减少余量，只有一条 risk_state` | `trade-strategy-b-entry.test.mjs` | 用同一 `CapitalBudgetBook → toRiskStateRow` 路径落 A 侧 swing 占用 313.9（余量 0.1）；owner=B 触发时 B 的 `checkBudgetAvailability` 拒绝 `risk_budget_exhausted`、不提交；`risk_state` 仅 1 行、无 budget 表、`swing_reserved` 保持 313.9 |
| `#58 A8 反向：B 侧 swing 占用后 A 看到同一减少余量并拒绝，只有一条 risk_state` | `trade-strategy-a-entry.test.mjs` | 同一路径落 B 侧 swing 占用 313.9；owner=A 的 v0.2（swing 桶）触发被 `risk_budget_exhausted` 拒绝、不提交；`risk_state` 仅 1 行、无第二账本 |
| `#58 A9 owner=B 不影响既有减仓/平仓：ManualDesk 全平与比例减仓均成功` | `trade-strategy-b-entry.test.mjs` | owner=B 下 `ManualDesk` 市价开仓 → `closePosition(fraction:'0.5')` 减仓成功（0.005）→ 全平成功、持仓 `closed`、一致性核对 ok、owner 仍为 B |
| `#58 A14 owner=A 时连续两笔 B 信号均零意图零订单零账本` | `trade-strategy-b-entry.test.mjs` | 两个不同 close/suffix 的 B enter 均返回 `display_only(auto_open_owner_not_strategy_b)`；order_intents/orders/fills/ledger_entries/risk_state 均 0，撮合调用 0 |

| 文件 | 新增执行用例 | 覆盖 |
| :--- | ---: | :--- |
| `test/trade-auto-open-owner.test.mjs`（新增） | 6 | A3 缺省/显式 owner；A4 切换审计与 `request_id` 幂等；A4/S58-01 三类占用阻断切换（计数与不改数据）；A10 五样本齐备与期望码白名单；A11/A12 显示态原因不入 `reason_code`、领域码集合不变；跨账户隔离 |
| `test/trade-strategy-b-entry.test.mjs`（新增） | 17 | A6/S58-05a 缺省 A 时 B `display_only` 零副作用；A7 owner=B 全链（swing 桶、意图归属、沙盘成交、`day_reserved` 不变、单条 `risk_state`）；A8 正向共用预算；A9 ManualDesk 减仓/平仓；A11 审计 `reason_code` 洁净；S58-03 预算不足；S58-04 时间禁入；S58-05b 未武装；A13 授权同权；A14 owner=A 两笔 B 零意图；A9/S58-02 六种同币占用；A14 并发第二笔 `occupied_by_intent` |
| `test/trade-migration.test.mjs`（修改） | 3 | v6 STRICT/PK/FK/CHECK 与 Up 不写默认行；Down 有行报错且库不变、空表可回滚重升；两账户 owner 不串 + 跨域 `trade_scope_violation` |
| `test/trade-same-coin-priority.test.mjs`（修改） | 2 | B 未对清意图与 B 持仓的归属识别、占用理由与 detail「策略 B」 |
| `test/trade-strategy-a-entry.test.mjs`（修改） | 3 | 缺省 owner=A 时 A 行为不变；A8 反向共用预算；owner=B 时 A `display_only`、零意图/订单/账本、回执 `reason_code=null` |

既有 749 项期望值未改动（仅 `trade-migration.test.mjs` 的表数量与版本列表按 v6 契约同步，属结构口径变更）。

## 4. 定向复跑（实现过程中）

```
node --test test/trade-auto-open-owner.test.mjs test/trade-strategy-b-entry.test.mjs
ℹ tests 23 / pass 23 / fail 0
```
