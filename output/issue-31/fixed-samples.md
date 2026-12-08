# 固定样本与逐项复算 — Issue #31

全部数值为定点十进制。日内和波段额度向下取 8 位，底牌金额以 8 位四舍五入展示，残差不分配。测试用独立的 BigInt 有理数计算核对这些固定值。

1. 测试文件里的 BigInt 有理数复算（`referenceBudget`，与 `Decimal` 实现无关）；
2. 本文件与测试里的写死字面量（固定样本，可人工核对）。

## 1. 公式（契约 §4 / 产 §2.1）

```text
T            = T0 + 已实现盈亏 + 净入金 − 净出金
day_budget   = (1 − r) × T × 35.7 / 67.1
swing_budget = (1 − r) × T × 31.4 / 67.1
reserve      = r × T
day_remaining   = day_budget   − day_occupied
swing_remaining = swing_budget − swing_occupied
available（沙盘）= T − (day_occupied + swing_occupied)
```

底牌 `r ∈ [0, 0.329]`；`35.7 : 31.4` 为冻结权重，任何入口都**不接受**单独调整。

## 2. r 的两端点与中间值（T = 1000）

| r | 日内预算 | 波段预算 | 底牌 | 取整残差 |
| ---: | ---: | ---: | ---: | ---: |
| 0（下端点） | 532.04172876 | 467.95827123 | 0.00000000 | 0.00000001 |
| 0.1645（中间值） | 444.52086438 | 390.97913561 | 164.50000000 | 0.00000001 |
| 0.329（上端点） | 357.00000000 | 314.00000000 | 329.00000000 | 0.00000000 |

- `r = 0.329` 时日内 / 波段 / 底牌 = 35.7% / 31.4% / 32.9%，与产 §2.1 的初始权重一致。
- `r = 0` 时日内约 53.2%、波段约 46.8%，与产 §2.1「`r = 0%` 时，日内约 `53.2%`、
  波段约 `46.8%`」一致。

## 3. 固定账本样本（沙盘 T0 = 1000）

账本条目（`AppendOnlyLedger`，符号约定：正数增加权益、负数减少权益）：

| # | entry_type | amount | 说明 |
| ---: | :--- | ---: | :--- |
| 1 | `fee` | −0.01992000 | 入场手续费 |
| 2 | `realized_pnl` | +0.04000000 | 已实现盈亏（毛） |
| 3 | `funding_fee` | −0.01234567 | 资金费 |
| 4 | `deposit` | +500.00000000 | 模拟入金 |
| 5 | `withdrawal` | −200.00000000 | 模拟出金 |

复算：

```text
已实现盈亏（净额） = 0.04 − 0.01992 − 0.01234567 = 0.00773433
净入金 = 500
净出金 = 200
T = 1000 + 0.00773433 + 500 − 200 = 1300.00773433
```

预算（r = 0.329）：

| 项 | 计算 | 结果 |
| :--- | :--- | ---: |
| 日内预算基数 | 0.671 × 1300.00773433 × 35.7 / 67.1 | 464.10276115 |
| 波段预算基数 | 0.671 × 1300.00773433 × 31.4 / 67.1 | 408.20242857 |
| 底牌 | 0.329 × 1300.00773433 | 427.70254459 |
| 合计（含未分配残差） | 464.10276115 + 408.20242857 + 427.70254459 + 0.00000002 | 1300.00773433 |

占用与余量（订单 / 持仓占用口径）：

| 项 | 结果 |
| :--- | ---: |
| 日内占用（`pos-1`） | 120.50000000 |
| 波段占用（`pos-2`） | 80.00000000 |
| 日内余量 | 343.60276115 |
| 波段余量 | 328.20242857 |
| 沙盘可用余额（T − 占用合计） | 1099.50773433 |

## 4. 占用不重复计算

同一笔本金从「未成交订单」转为「持仓」时，`commitment_id` 不变：

| 步骤 | commitment_id | source | 日内占用 |
| :--- | :--- | :--- | ---: |
| 未成交订单占用 | `cm-1` | `order` | 120.50000000 |
| 成交后转持仓占用 | `cm-1` | `position` | 120.50000000（不叠加） |
| 另一笔独立占用 | `cm-2` | `position` | 150.50000000 |

## 5. 底牌隔离与不互借

| 场景 | 断言 |
| :--- | :--- |
| `r = 0.329` | 日内 357 + 波段 314 = 671；底牌 329 不在任何桶里 |
| 日内桶用尽（占用 357） | `day_remaining = 0`；`swing_remaining = 314` 不变 |
| 日内桶用尽后申请日内 0.00000001 | `risk_budget_exhausted` |
| 日内桶用尽后申请波段 10 | `allowed = true` |
| 日内桶用尽后申请「底牌」329 | `risk_budget_exhausted`（底牌不在日内桶） |

## 6. 配置变更的重算留痕（示例）

`configure(reserve_ratio: 0.329 → 0.1)` 产生：

```text
recompute_reason = reserve_ratio_changed
audit_action     = config.change
changes          = reserve_ratio / reserve_amount / day_budget /
                   swing_budget / day_remaining / swing_remaining
before_state.reserve_ratio = 0.32900000
after_state.reserve_ratio  = 0.10000000
```

`applyRealizedPnl(25.5)` 产生：

```text
recompute_reason = realized_pnl
audit_action     = null            （账本驱动，事实源是只追加的 ledger_entries）
ledger_reference = led-pnl-1
changes          = realized_pnl / capital_base / reserve_amount /
                   day_budget / swing_budget / day_remaining /
                   swing_remaining / available_balance
```
