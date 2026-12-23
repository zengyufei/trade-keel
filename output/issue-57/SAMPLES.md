# Issue #57 固定样本表（契约 v1 §5）

`record_id` 即 `TRADEKEEL_SIGNAL_SAMPLE` 的取值；缺省 `S57-S16`，未知值回落缺省。所有样本的 `output` 都存在 `output/issue-57/samples/sample-<record_id>.json`（由 `generate-samples.mjs` 从 `dist/trade/signal-evidence-catalog.js` 生成，**勿手改**）。

| record_id | 来源 | 期望 verdict | 冻结变体 | 用途 / 关键断言 |
| :--- | :--- | :--- | :--- | :--- |
| `S57-S16`（缺省） | issue-55 `sample-S16-fib-wait12-trigger.json` 的 `output` 原样 | `established` | pending | A1：zone 来源 / 周期 / 3 时点 / 中心价 / ATR / 区间、前/新极值价格与 DIF、MACD 两条件与 `satisfied=true`、RSI、量 `median_20 1000` / `threshold 900`、阈值 `94.57820000`、`close 94.6000`、触发根 `01:45Z` / `01:50Z`、`wait_bar_index 12`、无拒单无失效 |
| `S57-S11` | issue-55 `sample-S11-no-macd-rsi-volume-satisfied.json` 的 `output` 原样 | `waiting` | pending | A4：`signal=null`、`decision_reasons=['no_macd_divergence']`；主句含「无 MACD 背离（硬条件未满足）→ 不可入场」；无「已触发/满足入场条件」正向元素；观察位显示「不可计算（后端尚未提供）」 |
| `S57-S17` | issue-55 `sample-S17-invalidation-wait-timeout-13.json` 的 `output` 原样 | `invalidated` | pending | A6：R2「失效原因（过程原因 · 非拒单）」+「等待超时（12 根 5m 内未触发）」+ `2026-01-02 01:50 UTC` + bar `01:45Z` + 根序号 309 + 回查；无 R1 |
| `S57-S21` | issue-55 `sample-S21-entry-risk-stop-too-wide.json` 的 `output` 原样 | `rejected` | pending | A7：R1 码 `risk_stop_too_wide`、分组「风险」、中文「止损距离过宽」；`fill_time=null` →「未成交（无成交时点）」；R3 与 R1 分区 |
| `S57-S20` | issue-55 `sample-S20-invalidation-rescan-second-setup.json` 的 `output` 原样 | `established` | pending | 派生优先级：`signal != null` 压过历史 `invalidation`；副行追加「回放未运行：<not_run_reasons 原文>」；失效卡标注「历史失效（属于更早的 setup）」 |
| `S57-OBS` | S16 的 5m 证据 + 构造 observation（示意）；`output` 覆盖为 `state='waiting_trigger'`、`signal=null`、`decision_reasons=['waiting_trigger']`（不得含 `no_macd_divergence`） | `waiting`（观察 ✔ 齐备） | pending | A3：`setup_confirm_time 2026-01-02T00:50:00Z`、`current_bar_open_time 2026-01-02T01:20:00Z`、`current_close "94.20"`、`trigger_threshold "94.57820000"`、`distance_to_trigger "0.3782"`、`distance_ratio "0.3999"`、`wait_bar_index 6`、`wait_max_5m_bars 12`、`remaining_bars 6`、`expires_at 2026-01-02T01:45:00Z` |
| `S57-NOT-RUN` | S11 的 `output` + `conclusion='NOT RUN'`、`state='ended'`、`not_run_reasons=['缺少入场可成交方向报价(ask):2026-01-02T00:55:01Z']` | `not_run` | pending | A2 禁用样本：`context={instId:null,bar:null,instrument_provenance:'synthetic_fixture',kline_jump:'disabled'}`；识别行「回放：未运行（NOT RUN）」+原因原文 |
| `S57-MISSING` | S16 的 `output`，`signal.macd_divergence.previous_dif/new_dif` 置 `null`、`volume_weakening.median_20` 置 `null`（`satisfied` 仍 `true`） | `established` | pending | A5：≥2 个「缺项 · 不可计算」；不出现 `0` / `—` / 空串占位；结论不因展示字段缺失改变 |
| `S57-CONFLICT` | S16 的 `output`，`signal.macd_divergence.satisfied=false`（防御） | `unknown` | pending | 顶部「数据不一致：信号记录与硬条件结论冲突，按未成立展示」；不出现「满足入场条件」 |
| `S57-FROZEN-OWNER` | S16 + `parameter_status={state:'owner_confirmed',frozen:true,owner_decision_ref:'zengyufei/trade-keel#55#issuecomment-7976687311'}` | `established` | 已冻结 | A8：徽章「owner 已确认 · 已冻结」；ref 为非 `http(s)` → 纯文本（不得拼假 URL）；横幅/页脚一致 |
| `S57-FREEZE-UNKNOWN` | S16 + `parameter_status: null` | `established` | 未知 | A8：`data-state='research_baseline_not_frozen'`，横幅「冻结状态未知 — 按未冻结展示，不构成入场依据。」 |

## 目录一致性断言（阶段 1 已绿）

- 5 条真实样本（S16 / S11 / S17 / S21 / S20）的 `record.output` 与 `output/issue-55/samples/sample-<X>.json` 的 `output` **深相等**；`S57-FROZEN-OWNER` 只允许 `parameter_status` 不同，其余与 S16 深相等。
- 变异样本除上表列明的覆盖字段外，与 `S57-S16` / `S57-S11` **深相等**。
- `output/issue-57/samples/*.json` 与 catalog 深相等且**逐字一致**（`JSON.stringify(record, null, 2) + '\n'`）；`generate-samples.mjs --check` 退出码 0。
- 全部样本 `context` 统一为 `{instId:'BTC-USDT', bar:'5m', instrument_provenance:'synthetic_fixture', kline_jump:'preview_only'}`，`S57-NOT-RUN` 例外（`instId/bar = null`、`kline_jump: 'disabled'`）。
- `observation` 只出现在 `S57-OBS`，且该样本 `signal === null && state === 'waiting_trigger'`。

> 契约正文写「12 条样本」，§5 表实际 11 行；本实现以表为准，差异见 `README.md` §6 已知缺口。
