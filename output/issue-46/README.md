# Issue #46 — v0.1 分批退出、移动保护与零头对账

## 范围与基线

- 分支：`zengyufei/ae-issue46-partial-exit`
- 基线：`origin/main` `4886196e7176ef3b4316965d334dd974c857d4bc`
- 代码范围：`apps/desktop/src/trade/`、`apps/desktop/test/`
- 本目录：`output/issue-46/`
- 运行模式：**仅本机 `sandbox_sim` 模拟**。没有向 OKX 实盘或虚拟盘发送任何写请求，没有读取真实凭证。

## 契约 §7.3 口径（未改写）

本票不复制、不重写、不内联任何资金公式，直接 import `r-trade.ts` 的公开原语：

- `R_trade` 的平仓吃单费按初始止损价 `S × taker` 估算（`computeRTrade`）。
- `+1R` / `+3R` 逐报价评估按候选报价 `X × taker` 估算（`netGainPerUnit`），
  再与 `n × R_trade` 比较；不反解价位。
- 扣费保本价由 `feeBreakevenPrice` 计算，按 tick **向内**取整
  （long 向上、short 向下），取整后净收益 >= 0；未使用 `roundStopPrice`。
- `quoteForTargetNet` 只输出 `risk_metrics` / `exit_plans.target_price` 的诊断值，
  不参与退出判定。

## 实现摘要

- 新增 `src/trade/exit-plan.ts`：
  - `+1R` 以**原始 Q0** 为基数，减 `floor(Q0 / 2)` 到交易单位；同一计划只减一次，不回拿余仓反复减半。
  - 第一目标量低于最小量但整仓可交易时，改为全平可交易余仓。
  - 全平/风险退出按交易单位向下取整；低于交易单位的零头单列，不发单。
  - `reconcile` 只把已与订单回报对清的成交计入确认量；未对清量 > 0 时回放停止继续补量。
  - 回放开始前对当前品种做订单/成交对账；任何未对清成交都会阻止退出管理，而不是把成交当成已确认。
  - 同样在回放开始前拦截仍处于 `new` / `open` / `partially_filled` 的减仓侧订单，避免失联后重复提交退出单。
  - 退出计划账本只有一个首次分批与一个全平计划；全平意图一旦存在，不再新建分批或替换全平计划。
  - 重启承接已确认的 `+1R` 分批量，原始 Q0 由成交回放给出。
- `strategy-a-v01.ts`：
  - 退出顺序：已有退出计划先对账补缺 → 保护止损/风险退出 → 到期全平 → `+3R` 全平 → `+1R` 首次分批 → 止损上移。
  - 分批/到期部分成交只补同一计划确认缺量；成交计划分片按缺量裁剪，不超卖。
  - 半仓确认后只用 `feeBreakevenPrice` 与确认摆动点 ± `0.2×ATR` 收紧；只收紧，拒绝时不写库。
  - 全平后保护收尾到终态；部分退出后保护数量对齐剩余仓位。
  - 同根止损与 `+1R`/`+3R` 同时命中时止损先判，`same_bar_stop_first=true`。
- `sandbox-executor.ts` / `sandbox-match.ts`：
  - 退出委托必须 `reduce_only`；数量不得超过当前策略持仓，不得反手。
  - `close_position` 仅允许与 `reduce_only` 同用，允许低于最小量的全平收尾。
- `protection.ts`：新增 `retire`，全平后把当前轮次保护收尾并把数量归零；`pending → triggered` 按 `canceled` 处理。

## 固定样本 A/B 与断言

完整逐项断言见 `fixed-samples.md`。摘要：

| 样本 | 断言结果 |
| :--- | :--- |
| A：同一固定输入重复回放 | JSON 与 `database_dump` 逐字节一致；同刻报价换序结果一致 |
| B：含费 `+nR` | 毛价差到 1R/3R 但净收益不足时不触发；净收益达到才触发（#148 原语） |
| Q0 `0.149` | `+1R` 卖 `0.074`，`+3R` 卖余仓 `0.075`，最终平仓、零头 0 |
| 分批 `0.030 + 0.044` | 第二次只补确认缺量 `0.044`，不按余仓重新减半；保护数量 `0.075` |
| 第一目标低于最小量 | 整仓 `0.006` 一次全平，`close_position=true` |
| 到期部分成交 | `0.030 + 0.050 + 0.069`，只补同一到期计划缺量 |
| 零头 `0.1005` | 止损卖 `0.100`，剩余/零头 `0.0005`，未显示为已卖 |
| 同根止损 vs `+1R` | 止损先、报价顺序不影响结果 |
| 重启已有半仓 | 原始 Q0 `0.149`、半仓确认 `0.074` 完成，直接 `+3R` 卖 `0.075`，不再 `+1R` 减半 |
| 未对清退出成交 | 订单回报回退为 `new` 时结论 `NOT RUN`，0 笔新退出，`exit_plan=null`，trace 含 `exit_unreconciled_setup` |
| 未完成退出订单 | 启动时已有 `partially_filled` 减仓单时结论 `NOT RUN`，0 笔新退出，trace 含 `exit_order_open_setup` |

## 门禁结果

| 门禁 | 命令 | 结果 |
| :--- | :--- | :--- |
| 全量测试 | `cd apps/desktop && npm test` | 302/302 pass，0 fail，0 skipped；build 成功；三项 scan 均 0 违规 |
| 类型检查 | `cd apps/desktop && npm run typecheck` | exit 0 |
| IPC 扫描 | `npm run scan:ipc` | 7 个目标，0 违规 |
| 存储边界 | `npm run scan:storage` | 14 个目标，0 违规 |
| 交易边界 | `npm run scan:trade` | 52 个目标，0 违规 |
| 空白检查 | `git diff --check 4886196e..HEAD` | exit 0 |

原始日志：`npm-test.txt`、`typecheck.txt`、`scan-ipc.txt`、`scan-storage.txt`、`scan-trade.txt`。

## 零头口径

`ReplayDustReport` 中：

- `sold_quantity`：成交表已确认卖出量，不含未成交零头。
- `remaining_quantity`：当前仍持仓数量。
- `dust_quantity`：低于交易单位或低于最小量、无法再进入订单的零头。
- `unfilled_exit_quantity`：仍可交易、但全平计划尚未完成的余量；它不是 dust，也不是已卖出。

## 未验证项

见 `NOT-VERIFIED.md`。
