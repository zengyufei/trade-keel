# Issue #38 时间禁入：pure schedule 交付边界（base `cc3d83cc980ec8458c5fa6eaf2069d9f40de0991`）

## 已交付

- `apps/desktop/src/trade/time-gate.ts` 提供 pure schedule 计算：按美东工作日计算北京时间冬令时 04:45–05:15、06:00–07:00 两个窗口，夏令时提前一小时为 03:45–04:15、05:00–06:00；并给出数学上的候选下一个开放时刻。
- 上述北京时间窗口对应纽约本地 15:45–16:15、17:00–18:00（夏令时同样为该本地时段，因纽约时制同时前移一小时）。
- 美东夏令时由 IANA 时区数据自动处理；北京时间周六 00:00 至周一 00:00 为独立禁入区间。
- 输入必须是字段合法且带时区偏移或 `Z` 的 ISO 时间；`2026-02-30`、`24:00` 等会被 `Date.parse` 归一化的非法值也拒绝。
- `ScheduleFacts` 只有 `input_valid`、`matches_restricted_period`、`next_open_candidate_beijing` 三个日程事实，不含 `blocked`、`reason`、`clock_status` 或可交易语义。
- 输入异常时 `input_valid=false`、`matches_restricted_period=null`、`next_open_candidate_beijing=null`，不生成候选开放时刻。

## 明确未实现（NOT VERIFIED）

- **未实现门禁层**：当前没有可验证且获批的 TrustedClock 来源/阈值。若后续保留 `TimeGateResult`，必须由独立门禁层产生，并在 TrustedClock 契约获批前固定 `blocked=true`、`reason=clock_unavailable`、`unlock_at_beijing=null`；不得把本文件的日程候选映射或泄漏为门禁解锁时间。
- **未接入手动或自动新增风险入口**，未撤销未成交入场单、未修改任何订单状态。
- **未实现启用/关闭持久化与 `config.change` 审计**；未写 `app_config`。
- **未实现可信时钟证据端口**。当前 `TradeSession` 只有调用方 UTC 字符串，仓库无 NTP/同步健康状态、时钟偏差或新鲜度来源。合法 ISO 时间不等于可信时间。
- 若后续接入，必须先由宿主注入含 source、同步健康、observed_at、可验证偏差/新鲜度的 TrustedClock 证据；缺失/无效/过期/不可信必须 fail closed，且不得推算 `unlock_at`。
- 未验证真实业务层的窗口切换、撤单/保护保留、减仓/平仓/撤单可用性及显式开关审计原子性。

## 验证

- `npm ci`：exit 0。
- `npm run typecheck`：exit 0。
- `npm run build`：exit 0。
- `node --test test/trade-time-gate.test.mjs`：8/8，exit 0；覆盖冬夏令时、两个窗口边界、周末、候选开放时刻、非法日历/时钟字段和异常输入。

本文件不代表 Issue #38 可关闭，也不代表任何交易入口已执行时间禁入。
