# 契约读法（实现取舍，均不新增字段/错误码/帧类型）

1. **心跳帧字段**：§9.2 的冻结帧表把 `heartbeat` 列为 server→client 帧，字段只有 `seq` 与 `server_time`；§5.2 的公共字段含 `type`。实现发 `{"type":"heartbeat","seq":N,"server_time":"..."}`，不带 `op`，也不带频道字段。
2. **心跳 `seq` 口径**：心跳的 `seq` 是**连接级**计数，不占用任何频道的 `seq`。若心跳消耗频道序号，消费方会把心跳误判为丢事件（§9.2「出现 seq 跳号即视为丢事件」）。
3. **缺失 `contract_version`**：`subscribe` 帧缺版本 → 连接级 `invalid_request` 并关闭；版本存在但主版本不兼容 → `contract_version_unsupported` 并关闭。`unsubscribe` / `ping` 的版本可选，带了不兼容版本同样关闭连接。
4. **`cursor` 超前或为负**：两者都按 `cursor_expired` 拒绝并附 `oldest_available_seq`。超前游标意味着服务端无法证明它覆盖过该区间（典型是服务端重启后 `seq` 归零），按契约让消费方回退到 REST 补齐是唯一安全选择。
5. **未知 `channel`**：不是 `kline` 的频道名属于畸形帧 → 连接级 `invalid_request`；`rejected` 只使用契约列出的三种码（`unsupported_bar` / `instrument_not_found` / `cursor_expired`）。
6. **`unsubscribe` 幂等**：关闭未订阅的频道同样回 `unsubscribed`，不做第二次拒绝。
7. **`close_time` 派生**：服务端发布事件时一律由 `open_time + bar 时长` 计算 `close_time`（C4），发布方无法写入第二个时间源；`kline.update` 只接受 `state=provisional`、`kline.closed` 只接受 `state=closed`。
8. **未收盘尾部区间**：契约 §9.3 要求拉 `[最后确认 open_time, now)` 并在 `coverage.gaps` 非空时不得宣告恢复。窗口若落在尚未收盘的 K 线内，服务端必然报告一段「最新已收盘 K 线收盘时刻之后」的 gap——那不是数据缺口，而是仍在形成的 K 线。消费者只把**起点早于最新已收盘 K 线收盘时刻**的 gap 视为未解决缺口（`TestUnresolvedGapsIgnoresOnlyTheOpenTail`）；ArchBot 已按 docs PR #182 的冻结文本采纳此读法，服务端 `coverage` 的原始计算不变。
9. **时钟偏差**：消费者用自身时钟请求 `end=now`；若服务端以 `invalid_time_range` 拒绝，则改用错误信封里的 `generated_at` 重试同一窗口。
10. **补齐窗口对齐**：回补窗口起点按 bar 时长向下取整，保证窗口边界落在 K 线边界上；`range_too_large` 时按 bar 对齐二分切窗直到覆盖完整区间。
11. **`cursor_expired` 扩窗策略**：契约未规定扩窗幅度。消费者把窗口根数从 `InitialBackfillBars`（默认 100）起逐次翻倍，上限 `MaxBackfillBars`（默认 5000），扩窗后**不带 cursor** 重订。
12. **未启用频道**：契约的 `rejected` 码只有三种，没有「频道未启用」的码。目录中存在但配置未启用的频道仍被接受订阅，只是没有事件；订阅成功不等于数据可用，消费方必须以 REST `freshness` 判定（见第 14 条），不得据此开仓。
13. **消费方存活判定**：心跳是连接级存活信号，事件帧不能替代心跳。消费者按契约「连续 3 个心跳间隔未收到即重连」，实现为读帧截止时间 = `3 × HeartbeatInterval`（未配置时用 `Timeout`）；只有 `heartbeat` 帧刷新存活时钟（`TestEventsDoNotCountAsAHeartbeat`）。服务端接受二进制帧，帧类型不在本契约文本列举范围，属于底层 WebSocket 帧形态，未作为事件处理。
14. **`health=unavailable` 独立阻断**：§9.3 步骤 3 与 §9.4 冻结口径要求「覆盖补齐」与「服务连接正常」同时成立。`Restore()` 在 REST `freshness.health == unavailable` 时不宣告恢复、不重订，即使缺口过滤后为空（`TestRestoreDoesNotResumeOnUnavailableHealth`）；此字面量已存在，未新增码或字段。
15. **`slow_consumer` 恢复**：服务端关闭后消费者重新建连、重新读 REST 窗口，并**不带 `cursor`** 重订，让 REST 补齐承接未投递的事件，而不是反复重放同一个游标（`TestRestoreRecoversFromASlowConsumerClose`）。`SlowConsumer` 字段属于消费方自己的恢复结果，不是契约帧字段。
16. **保留窗口内的游标必须可服务**：默认 `Retention=1024`、发送队列 `SendQueue=2048`，并强制 `SendQueue >= Retention`；重放与实时帧共用队列但容量足以容纳整个窗口，超过队列才按契约发 `slow_consumer`。`cursor_expired` 只由保留窗口判定，语义未变。
