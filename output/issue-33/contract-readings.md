# 契约读法（实现取舍，均不新增字段/错误码/帧类型）

1. **心跳帧字段**：§9.2 的冻结帧表把 `heartbeat` 列为 server→client 帧，字段只有 `seq` 与 `server_time`；§5.2 的公共字段含 `type`。实现发 `{"type":"heartbeat","seq":N,"server_time":"..."}`，不带 `op`，也不带频道字段。
2. **心跳 `seq` 口径**：心跳的 `seq` 是**连接级**计数，不占用任何频道的 `seq`。若心跳消耗频道序号，消费方会把心跳误判为丢事件（§9.2「出现 seq 跳号即视为丢事件」）。
3. **缺失 `contract_version`**：`subscribe` 帧缺版本 → 连接级 `invalid_request` 并关闭；版本存在但主版本不兼容 → `contract_version_unsupported` 并关闭。`unsubscribe` / `ping` 的版本可选，带了不兼容版本同样关闭连接。
4. **`cursor` 超前或为负**：两者都按 `cursor_expired` 拒绝并附 `oldest_available_seq`。超前游标意味着服务端无法证明它覆盖过该区间（典型是服务端重启后 `seq` 归零），按契约让消费方回退到 REST 补齐是唯一安全选择。
5. **未知 `channel`**：不是 `kline` 的频道名属于畸形帧 → 连接级 `invalid_request`；`rejected` 只使用契约列出的三种码（`unsupported_bar` / `instrument_not_found` / `cursor_expired`）。
6. **`unsubscribe` 幂等**：关闭未订阅的频道同样回 `unsubscribed`，不做第二次拒绝。
7. **`close_time` 派生**：服务端发布事件时一律由 `open_time + bar 时长` 计算 `close_time`（C4），发布方无法写入第二个时间源；`kline.update` 只接受 `state=provisional`、`kline.closed` 只接受 `state=closed`。
8. **未收盘尾部区间**：契约 §9.3 要求拉 `[最后确认 open_time, now)` 并在 `coverage.gaps` 非空时不得宣告恢复。窗口若落在尚未收盘的 K 线内，服务端必然报告一段「最新已收盘 K 线收盘时刻之后」的 gap——那不是数据缺口，而是仍在形成的 K 线。消费者只把**起点早于最新已收盘 K 线收盘时刻**的 gap 视为未解决缺口（`TestUnresolvedGapsIgnoresOnlyTheOpenTail`）。此读法需 ArchBot 复核。
9. **时钟偏差**：消费者用自身时钟请求 `end=now`；若服务端以 `invalid_time_range` 拒绝，则改用错误信封里的 `generated_at` 重试同一窗口。
10. **补齐窗口对齐**：回补窗口起点按 bar 时长向下取整，保证窗口边界落在 K 线边界上；`range_too_large` 时按 bar 对齐二分切窗直到覆盖完整区间。
11. **`cursor_expired` 扩窗策略**：契约未规定扩窗幅度。消费者把窗口根数从 `InitialBackfillBars`（默认 100）起逐次翻倍，上限 `MaxBackfillBars`（默认 5000），扩窗后**不带 cursor** 重订。
12. **未启用频道**：契约的 `rejected` 码只有三种，没有「频道未启用」的码。目录中存在但配置未启用的频道仍被接受订阅，只是没有事件；如需拒绝需 ArchBot 先补契约。
13. **消费方存活判定**：消费者按契约「连续 3 个心跳间隔未收到即重连」，实现为读帧截止时间 = `3 × HeartbeatInterval`（未配置时用 `Timeout`）。
