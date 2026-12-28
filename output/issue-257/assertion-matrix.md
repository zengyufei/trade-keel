# #257 断言矩阵（契约 v1.1 §5）

| 编号 | 断言 | 用例名（`apps/desktop/test/trade-issue-257-audit-identifiers.test.mjs`） | 子例 | 读数 |
|---|---|---|---|---|
| CHR-01 | 强入口 8 字段各注入 `\n` → `trade_invalid_argument` + `detail.field` 命中 + 零写 | `CHR-01 强入口 8 字段各注入换行 → trade_invalid_argument + detail.field 命中 + 零写` | 8 | pass 8 |
| CHR-01b | 强入口 `account_id` 结构性子例：`makeScope` 期 `trade_invalid_account_id`，`detail` 仅 `account_id_length`，零写 | `CHR-01b 强入口 account_id 含换行在 makeScope 期被拒 → trade_invalid_account_id + 仅 account_id_length + 零写` | 1 | pass 1 |
| CHR-02 | 弱入口 8 字段各注入 `\n` → `storage_invalid_argument` + `detail.field` 命中 + 零写 | `CHR-02 弱入口 8 字段各注入换行 → storage_invalid_argument + detail.field 命中 + 零写` | 8 | pass 8 |
| CHR-02b | 弱入口 `account_id` 结构性子例：`storage_invalid_argument`，`detail` 仅 `account_id_length`（无 `field`），零写 | `CHR-02b 弱入口 account_id 含换行 → storage_invalid_argument + 仅 account_id_length + 零写` | 1 | pass 1 |
| CHR-03 | 边界：U+0000 / U+001F / U+007F 打红；空格与中文放行且回读原值 | `CHR-03 边界：U+0000 / U+001F / U+007F 打红；空格与中文放行且回读原值` | 打红 3（×2 入口）+ 放行 2（×2 入口） | pass 1（用例内多断言） |
| CHR-04 | 判定顺序：`凭证形态 + \n` → 控制字符错误（带 `field`）；纯凭证形态 → `storage_sensitive_value_rejected` | `CHR-04 判定顺序：控制字符先于凭证形态；纯凭证形态仍 storage_sensitive_value_rejected` | 2（每子例覆盖两入口） | pass 1（用例内多断言） |
| CHR-05 | 成功路径零变化：`config.change`、`host.toggle/managed_hosting`、`host.toggle/trading_arm_gate` 两入口写入后字段与回读一致 | `CHR-05 成功路径零变化：config.change / host.toggle(managed_hosting) / host.toggle(trading_arm_gate) 两入口回读一致` | 3 | pass 1（用例内 3 组） |
| CHR-06 | 全量回归与门禁读数 | 门禁（非 `node --test` 用例） | — | `npm test` 1288/1288；typecheck/build/scan:* rc 0（`logs/`） |

CHR-01 的 `occurred_at` 子例：其控制字符由 `assertAuditEventRequired` 的 `Date.parse` 先拒（早层，同一错误码与 `detail.field`、零写）；本子例不证明字符规则覆盖该字段，合法 ISO 形态不可能含控制字符。

## 与变异的对应

| 变异 | CHR-01 | CHR-01b | CHR-02 | CHR-02b | CHR-03 | CHR-04 | CHR-05 |
|---|---|---|---|---|---|---|---|
| A：摘两处调用 | 红 | 绿 | 红 | 绿 | 红 | 红 | 绿 |
| B：只摘强入口 | 红 | 绿 | 绿 | 绿 | 红 | 红 | 绿 |

CHR-01b / CHR-02b / CHR-05 不依赖新规则，故两变异下均绿，证明结构性子例与成功路径独立。CHR-04 未在契约 §8 显式列出，但它同样依赖新规则，因此与 CHR-01/02/03 同步转红。`occurred_at` 子例在变异 A 下仍由 `Date.parse` 早层拒写（CHR-01 整体转红来自其余 7 字段）。
