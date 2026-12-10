# Issue #38 时间禁入：纯函数交付边界（base `cc3d83cc980ec8458c5fa6eaf2069d9f40de0991`）

## 已交付

- `apps/desktop/src/trade/time-gate.ts` 提供纯函数时间窗评估：按 `America/New_York` 工作日计算 09:45–10:15、11:00–12:00 两个窗口，并以 `Asia/Shanghai` 给出北京时间解锁时间。
- 美东夏令时由 IANA 时区数据自动处理；北京时间周六 00:00 至周一 00:00 为独立禁入区间。
- 输入必须是带时区偏移或 `Z` 的可解析 ISO 时间。输入异常时 `clock_unavailable`，`blocked=true` 且 `unlock_at_beijing=null`，不推算解锁时间。
- 未启用/关闭配置时若时间可解析只表示可计算，不表示时钟可信；该辅助函数不接入业务入口。

## 明确未实现（NOT VERIFIED）

- **未接入手动或自动新增风险入口**，未撤销未成交入场单、未修改任何订单状态。
- **未实现启用/关闭持久化与 `config.change` 审计**；未写 `app_config`。
- **未实现可信时钟证据端口**。当前 `TradeSession` 只有调用方 UTC 字符串，仓库无 NTP/同步健康状态、时钟偏差或新鲜度来源。合法 ISO 时间不等于可信时间。
- 若后续接入，必须先由宿主注入含 source、同步健康、observed_at、可验证偏差/新鲜度的 TrustedClock 证据；缺失/无效/过期/不可信必须 fail closed，且不得推算 `unlock_at`。
- 未验证真实业务层的窗口切换、撤单/保护保留、减仓/平仓/撤单可用性及显式开关审计原子性。

## 验证

- `npm ci`：exit 0。
- `npm run typecheck`：exit 0。
- `npm run build`：exit 0。
- `node --test test/trade-time-gate.test.mjs`：6/6，exit 0；覆盖冬夏令时、两个窗口边界、周末、错误的本地日期预期和异常输入。

本文件不代表 Issue #38 可关闭，也不代表任何交易入口已执行时间禁入。
