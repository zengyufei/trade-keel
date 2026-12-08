# #152 收尾口径 + #154 保本价取整方向

基线：`main` @ `b82b356da5988f8596e6f2aac9baa1a746de1b2d`（#153 合入后）。
契约唯一事实源：`docs/architecture/t2-execution-contract.md` §7.3 与 §10.4 第 5 条；本票未改契约文档。

## 改动一（#154）：扣费保本价改为向内取整

- 契约 §7.3：扣费保本价按 tick **向收紧方向**取整——多头向上、空头向下，取整后在该价位平仓的净收益 ≥ 0；不得沿用初始止损的「向风险不利方向」。
- `apps/desktop/src/trade/rounding.ts` 新增并导出 `roundInwardPrice(price, tick, side)`：多头 `ceilToGrid`、空头 `floorToGrid`。
- `roundStopPrice` 语义保持不变（初始止损/摆动候选仍向风险不利方向）。
- `apps/desktop/src/trade/r-trade.ts` 的 `feeBreakevenPrice` 改为调用 `roundInwardPrice`；`quoteForTargetNet` 仍返回未取整的解。

固定 smoke 样本（入场均价 100.05、taker 0.0005、tick 0.01）前后对照：

| 项目 | before | after |
| :--- | :--- | :--- |
| `risk_metrics.fee_breakeven_price` | `100.15` | `100.16` |
| +1R 当刻写入的保本止损（08:40） | `100.15` | `100.16` |

新增断言直接验证取整方向：多头 `netGainPerUnit(breakeven) >= 0`、`netGainPerUnit(breakeven − 1 tick) < 0`；空头 `netGainPerUnit(breakeven) >= 0`、`netGainPerUnit(breakeven + 1 tick) < 0`。

## 改动二（#152）：收尾反映最后一个 setup

- 删除 `sawSetupExpired` 一次性布尔，改为显式记录 `lastSetupOutcome: 'none' | 'expired' | 'live'`：
  - setup 形成时置 `live`；
  - 该 setup 第 13 根 5m 未触发到期时置 `expired`；
  - 收尾只按最后一个 setup 的结果判定。
- 收尾规则：最后一个 setup 到期 → `state='ended'`、`rejection_reason='setup_expired'`；最后一个 setup 已形成但数据在其到期/触发前结束 → `state='waiting_pullback'`、`rejection_reason=null`；无 setup 维持原有 `waiting_pullback` / `observable_only`；触发路径不变。
- `rule_trace` 不变：到期 setup 的 `expired:<bar>` 与新 setup 的 `intake:1h:<close_time>` 均保留。

样本 A 结果：

| 用例 | state | rejection_reason | rule_trace 关键项 |
| :--- | :--- | :--- | :--- |
| A0（只剩第一个 setup） | `ended` | `setup_expired` | `intake:1h:2026-01-10T08:00:00Z` → `expired:2026-01-10T09:05:00Z` |
| A1（09:00 新 setup，数据提前结束） | `waiting_pullback` | `null` | `intake:1h:2026-01-10T08:00:00Z`、`intake:1h:2026-01-10T09:00:00Z`、`expired:2026-01-10T09:05:00Z` |
| A2（第二个 setup 触发） | `managing_position` | `null` | 上述到期与新 setup 起点保留，并追加 `signal:2026-01-10T09:40:00Z` |

A0/A1 的 `order_intents` 均为 0 行；A2 命中第二次回撤，只产生 1 行 entry intent。

## 改动三：清理 EOF 空行

`output/issue-148/typecheck.txt` 删除了末尾多余空行，其余内容未动。历史提交 `ddcabf3` 本身不可改写，`git diff --check ddcabf3^ ddcabf3` 仍会报告该历史问题；修复后的提交范围检查为空且退出码 0。

## 门禁命令与结果

均在 `apps/desktop/` 执行（依赖先经 `npm ci --no-audit --no-fund` 安装）：

| 命令 | 结果 | 证据 |
| :--- | :--- | :--- |
| `npm test` | 281 pass / 0 fail，三个边界扫描均 0 违规，exit=0 | `npm-test.txt` |
| `npm run typecheck` | exit=0 | `typecheck.txt` |
| `npm run scan:ipc` | 0 违规，exit=0 | `scan-ipc.txt` |
| `npm run scan:storage` | 0 违规，exit=0 | `scan-storage.txt` |
| `npm run scan:trade` | 0 违规，exit=0 | `scan-trade.txt` |
| `git diff --check b82b356..HEAD; echo exit=$?` | 无输出，exit=0 | `git-diff-check.txt`（空） |

`git-diff-check.txt` 为空表示该范围没有空白错误；命令与 `exit=0` 记录在本表。
