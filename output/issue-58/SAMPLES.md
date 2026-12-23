# #58 五类样本说明与判定表

样本文件：`output/issue-58/samples/S58-01.json … S58-05.json`。每份只有输入摘要与期望码（及不变量），无账户明文以外的敏感值、无路径、无凭证。测试**直接读取同一份 JSON** 作为期望码唯一来源（`trade-auto-open-owner.test.mjs` / `trade-strategy-b-entry.test.mjs`），不在测试里手抄第二份期望值。

| 样本 | 前置 | 动作 | 期望（来自 JSON） | 证据用例 |
| :--- | :--- | :--- | :--- | :--- |
| S58-01 所有者切换 | owner=`strategy_a`；分别存在 A 策略未终结持仓 / 未终态意图 / 未决订单 | 请求切到 `strategy_b` | `owner_switch_blocked`；detail 只给 `position_count` / `intent_count` / `order_count`；不改 owner、不写审计、不撤单/平仓；清理后同一 `request_id` 成功 | `trade-auto-open-owner.test.mjs`「A4/S58-01」 |
| S58-02 同币占用 | owner=`strategy_b`；`BTC` 已有 A 持仓 / A 未对清意图 / 手动仓 / 手动未决单 / 外部仓 / 归属未知 | B 信号触发入场 | `display_only` + 对应既有同币码：`occupied_by_position` / `occupied_by_intent` / `occupied_by_manual_position` / `occupied_by_manual_order` / `occupied_by_external_position` / `occupied_by_unknown_attribution`；不产生 B 意图，既有仓位不变 | `trade-strategy-b-entry.test.mjs`「A9/S58-02」6 项 |
| S58-03 风险不足 | owner=`strategy_b`；共用账本 `swing_reserved=314`（等同 `swing_budget`） | B 触发入场 | `risk_rejected` + `risk_budget_exhausted`；不提交；`risk_state` 仍只有一行，无 B 专属额度 | `trade-strategy-b-entry.test.mjs`「S58-03」 |
| S58-04 时间禁入 | owner=`strategy_b`；`now=2026-12-16T21:00:00Z`、触发收盘在其前 10 秒 | B 触发入场 | `risk_rejected` + `time_window_blocked`；信号与回执仍留存；不提交 | `trade-strategy-b-entry.test.mjs`「S58-04」 |
| S58-05 非所有者/未武装 | (a) owner 缺省 `strategy_a`；(b) owner=`strategy_b` 但未 arm | B 触发入场 | (a) `display_only` + `auto_open_owner_not_strategy_b`；(b) `risk_rejected` + `risk_trading_disarmed`；均无意图、无订单、无交易所写 | `trade-strategy-b-entry.test.mjs`「A6/S58-05a」「S58-05b」 |

补充约束：

- 样本期望码白名单校验见 `trade-auto-open-owner.test.mjs`「A10」：只允许既有 15 个准入码、7 个同币占用码、2 个显示态原因与 `owner_switch_blocked`；JSON 文本不得出现 `/Users`、`/tmp`、`Bearer`、`api_key`、`secret` 等敏感痕迹。
- `risk_insufficient_balance` 与 `risk_budget_exhausted` 共用同一 `checkBudgetAvailability` 判定；本样本选「余量不足」分支落证，余额不足分支由既有 A 侧用例覆盖，未另建样本。
