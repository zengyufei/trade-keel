# 策略 B 无未来函数与信号时间可复算样本（#56 / REQ-T4-02，契约 §5、§7.2）

- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`（沿用 #55 owner 已确认）；规则 `B-v0.1`。
- 全部输入来自 `apps/desktop/test/strategy-b-fixtures.mjs` 的受控合成 K 线/报价；每个回放使用全新临时 SQLite 库；不含真实账户、交易所、凭证、网络或绝对路径。
- 每个 `sample-S56-*.json` 包含：`sample_id` / `scenario` / `input_summary` / `assertions`（脚本内同步断言的期望与实际）/ `output`（#55 `StrategyBReplayOutput` 原样 JSON），部分样本附 `timeline` / `prefix_decisions` 派生结构。

## 复算方式

```bash
# 仓库根目录；需先完成 apps/desktop 构建并具备既有离线依赖
cd apps/desktop && npm run build
cd ../..
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node output/issue-56/samples/generate-samples.mjs
```

脚本会重新执行全部样本并在脚本内同步断言，重写本目录全部 `sample-S56-*.json`、`swing-probe.json`、`params-and-owner-gate.json`；任一断言不符即非零退出，不产出不一致样本。

## 必测映射（契约 §5 / §7.1）

| 契约要求 | 样本 | 输入摘要 | 关键断言 |
| :--- | :--- | :--- | :--- |
| 摆动点严格 3+3、平高/平低不算、确认=中心右侧第 3 根收盘 | `swing-probe.json`、`trade-strategy-b-prefix.test.mjs` | 8 根已收盘 5m 探针（strict-low/flat-low/strict-high/flat-high） | 严格低/高点 `center_index=3`、`confirm_index=6`；平高/平低不确认；右侧不足 3 根不确认 |
| 确认根收盘前无依赖该摆动点的 setup/信号 | `sample-S56-02-swing-before-confirm.json`、`sample-S56-03-swing-after-confirm.json`、逐根回放测试 | 5m 截断 0..296 / 0..297 | 0..296 无 `setup_confirm`/`waiting_trigger`；0..297 确认于 `2026-01-02T00:50:00Z` 后形成等待触发 setup |
| 时间线分离、信号不回填中心、阈值 30s、blocks | `sample-S56-01-baseline-timeline.json`、`sample-S56-08-time-gate.json` | 基础样本；提交偏移 29s/30s；blocks news_window | `extreme 00:35 < confirm 00:50 < trigger 00:55 < submit 00:55:01 ≤ fill`；confirm = extreme + 3×5m；29s 成交、30s `intent_expired`；blocks→`time_window_blocked` |
| 前缀不变性：截断 vs 追加未来，历史值不变 | `sample-S56-04-prefix-invariance.json` | 截断 0..297；基础；基础 + 30 根 75/125 交替未来 K 线 | 截断时点前 setup/触发/失效/入场/退出逐项深相等；截断流水是完整流水前缀；追加未来不改 signal/entry |
| 数据不足/未收盘只等待，不读后续 | `sample-S56-06-insufficient-warmup.json`、`sample-S56-07-unclosed-not-read.json` | 5m 仅 150 根；追加 1 根未收盘可触发 K 线 | `observable_only`/`NOT RUN`/`waiting_trigger`；未收盘 K 线不被读取，追加与否流水一致 |
| 成交不取信号收盘价，计费用/滑点，多次回放一致 | `sample-S56-05-fill-from-quote.json`、`trade-strategy-b-prefix.test.mjs` | 提交偏移 2s；ask/ref 94.55、滑点 0.002 | 成交 94.74 ≠ close 94.65；确认延迟 2s；费用=名义额×taker 费率；3 次新库 JSON 深相等；缺 ask 不猜价 |
| 参数与 Q3 门沿用 #55 | `params-and-owner-gate.json`、`trade-strategy-b-prefix.test.mjs` | #55/#56 OWNER-DECISION 记录；错快照/缺字段/自填 frozen | `owner_confirmed`/`frozen=true`；产品 `parameter_status=pending_owner_decision`；fail closed |

## 样本清单

| 文件 | 场景 |
| :--- | :--- |
| `sample-S56-01-baseline-timeline.json` | 基线时间线与成交来源 |
| `sample-S56-02-swing-before-confirm.json` | 确认根前无 setup |
| `sample-S56-03-swing-after-confirm.json` | 确认根后等待触发 |
| `sample-S56-04-prefix-invariance.json` | 截断 vs 追加未来不变性 |
| `sample-S56-05-fill-from-quote.json` | 提交时点报价 + 滑点成交 |
| `sample-S56-06-insufficient-warmup.json` | warm-up 不足只等待 |
| `sample-S56-07-unclosed-not-read.json` | 未收盘不读取 |
| `sample-S56-08-time-gate.json` | 30s 阈值与 blocks |
| `swing-probe.json` | 摆动点严格 3+3 原语 |
| `params-and-owner-gate.json` | 快照复算与 owner 门 |
