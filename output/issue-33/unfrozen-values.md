# 未冻结项取值与理由（契约 §1 / §9.2 标注「待校准」）

三项均由环境变量调整，默认值写在 `services/kline/internal/stream/stream.go`；契约文件未做任何修改。

| 项 | 默认值 | 环境变量 | 理由 |
| :--- | :--- | :--- | :--- |
| 服务端事件保留窗口 | `1024` 事件/频道 | `TRADE_KEEL_STREAM_RETENTION` | 覆盖一次断线期间的 `5m` 更新与修订（1024 条 ≈ 5m 频道 3.5 天的事件量），同时把单频道内存限制在约 1 MB 量级；窗口不足时按契约回 `cursor_expired`，不会静默丢事件 |
| `slow_consumer` 发送队列上限 | `256` 帧/连接 | `TRADE_KEEL_STREAM_SEND_QUEUE` | 允许一次 `cursor` 重放的突发（保留窗口 1024 中最常见的重放量远小于 256）；超过即判定为慢消费者并按契约发 `error` 后关闭，绝不静默丢事件 |
| 心跳间隔 | `15` 秒 | `TRADE_KEEL_STREAM_HEARTBEAT_SECONDS` | 低于常见反向代理 60 秒空闲超时，客户端按契约「连续 3 个间隔未收到即重连」= 45 秒判定失效；开销可忽略 |

取值校验：非法值（非正整数）直接报错退出，不会静默回落到默认值——保留窗口被静默改小会改变所有游标的含义。

实测用例：`TestOptionsFromEnvironmentReadsTheThreeAdjustableValues`、`TestOptionsFromEnvironmentKeepsTheDefaults`、`TestOptionsFromEnvironmentRefusesAnInvalidValue`。
