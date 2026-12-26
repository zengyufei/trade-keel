# #69 差异清单样例 — 账户模式只读兼容核对

来源：`npm run drill:account-mode-compat`（原始数据见 `logs/drill-scenarios.json` 与
`logs/drill-differences.json`）。全部为**合成语义值**，不含真实账户信息形态；
`inst_id` 允许出现在差异清单中（差异必须定位到产品），账户号明文零出现。

规则表（契约 §5.1 逐字）：`spot` ⇒ 账户模式 `spot`、持仓 / 保证金模式不适用；
`swap` ⇒ 账户模式 `contract`、持仓 `net`、保证金 `isolated`。

## 场景 1：兼容（现货现金交易）

结论：`compatible=true`、`unknown_state=false`、`new_risk_allowed=false`、`managed=false`。

产品：

| inst_id | inst_type | compatible | reason_code |
| --- | --- | --- | --- |
| BTC-USDT | spot | true | null |

差异清单：**空**。

## 场景 2：兼容（USDT 永续）

结论：`compatible=true`、`unknown_state=false`、`new_risk_allowed=false`、`managed=false`。

产品：

| inst_id | inst_type | compatible | reason_code |
| --- | --- | --- | --- |
| ETH-USDT-SWAP | swap | true | null |

差异清单：**空**。

## 场景 3：不兼容（账户级不符 + 产品级不符）

结论：`compatible=false`、`unknown_state=false`（不是未知，是**已确认不兼容**）。

产品：

| inst_id | inst_type | compatible | reason_code |
| --- | --- | --- | --- |
| BTC-USDT | spot | false | account_mode_incompatible |
| ETH-USDT-SWAP | swap | false | account_mode_incompatible |

差异清单（3 条，逐字段）：

| scope_dim | inst_id | field | actual | expected | kind |
| --- | --- | --- | --- | --- | --- |
| account | BTC-USDT | account_level | contract | spot | unexpected |
| product | ETH-USDT-SWAP | position_mode | long_short | net | unexpected |
| product | ETH-USDT-SWAP | margin_mode | cross | isolated | unexpected |

说明：账户模式为 `contract`，而现货组合要求 `spot` ⇒ 账户级不符；账户级不兼容对该账户下
全部产品生效，故两个产品均拒。永续产品另有持仓模式与保证金模式两条产品级不符。

## 场景 4：未知（未确认 / 缺字段）

结论：`unknown_state=true`、`compatible=false`；全部产品
`compatible=false`、`reason_code='unknown_state_reconcile_required'`。

差异清单：

| scope_dim | inst_id | field | actual | expected | kind |
| --- | --- | --- | --- | --- | --- |
| account | （账户级） | account_level | null | spot / contract / multi_currency_margin / portfolio_margin / other | unconfirmed |
| product | ETH-USDT-SWAP | margin_mode | null | isolated | missing |

说明：账户模式实体未确认 ⇒ 账户级 `unconfirmed`；产品实体缺保证金模式字段 ⇒
产品级 `missing`。任一 `missing` / `unconfirmed` ⇒ `unknown_state=true`，全部产品拒。

## 场景 5：信封不符（端口返回他账户信封）

结论：`unknown_state=true`、`compatible=false`；全部产品
`compatible=false`、`reason_code='unknown_state_reconcile_required'`。

差异清单：

| scope_dim | inst_id | field | actual | expected | kind |
| --- | --- | --- | --- | --- | --- |
| account | （账户级） | account_level | null | （空） | missing |
| product | BTC-USDT | account_level | null | （空） | missing |
| product | ETH-USDT-SWAP | account_level | null | （空） | missing |

说明：端口返回的 `mode` / `account_id` 与请求 scope 不符 ⇒ 信封校验不通过 ⇒ 整体按未知处理。
`expected` 为空表示「无可接受取值（信封不符）」。

## 场景 6：不支持的产品

结论：产品类型 `option` 不在规则表内 ⇒ 该产品拒。

差异清单：

| scope_dim | inst_id | field | actual | expected | kind |
| --- | --- | --- | --- | --- | --- |
| product | ETH-USD-OPTION | account_level | null | spot / swap | unsupported_product |

产品：

| inst_id | inst_type | compatible | reason_code |
| --- | --- | --- | --- |
| ETH-USD-OPTION | option | false | account_mode_incompatible |

说明：规则表未覆盖该产品类型 ⇒ 无法给出账户模式要求，差异记在 `account_level` 维度，
`expected` 列出规则表已覆盖的产品类型。
