# 断线恢复演示（§9.3 规范顺序）

## 自动化（已实跑）

```bash
cd services/kline
go test ./internal/streamclient -run TestRestore -count=1 -v
```

以下用例即恢复场景，全部 PASS：

| 用例 | 场景 |
| :--- | :--- |
| `TestRestoreAfterDisconnectHasNoDuplicateAndNoGap` | 断线期间服务继续推送新 K 线、重复事件与修订；消费者 REST 补缺 → 带 `cursor` 重订 → 去重覆盖，最终 5 根 K 线无重复无缺口 |
| `TestRestoreWidensTheWindowWhenTheCursorExpired` | 保留窗口小于断线跨度 → 服务端回 `cursor_expired` → 消费者扩窗补齐 → 不带 `cursor` 重订 |
| `TestRestoreRefusesToResumeWhileTheCoverageHasAGap` | REST 窗口仍有缺口 → 不宣告恢复、不重订，报告缺口与 `data_health` |
| `TestRestoreSplitsARangeTooLargeWindow` | `range_too_large` → 按时间窗口切分直到覆盖完整区间 |
| `TestRestoreDoesNotResumeOnUnavailableHealth` | `health=unavailable` 且缺口过滤后为空 → 仍不宣告恢复、不重订 |
| `TestRestoreAfterALongDisconnectReplaysEveryEvent` | 断线期间累积 300 条（超过旧默认队列 256）→ 重放全部落地，最终无缺口 |
| `TestRestoreRecoversFromASlowConsumerClose` | 服务端回 `slow_consumer` 并关连接 → 重建连接、重读 REST 窗口、不带 `cursor` 重订 |

## 手工步骤（等价流程）

1. 记录断线前最后处理的 `seq` 与最后确认的 `closed` K 线 `open_time`（`streamclient.Client.State`）。
2. `GET /api/v1/klines?exchange=okx&category=SWAP&instId=…&bar=…&start=<最后确认 open_time>&end=<now>&only_closed=true&limit=5000`；遇 `range_too_large` 按时间窗口切分。
3. 校验 `freshness.health` 与 `coverage.gaps`：`health=unavailable` 时无条件不得宣告恢复、不得重订；其余健康状态下仍有真实缺口（过滤掉未收盘尾部段后）也不得宣告恢复，按 §9.4 报告 `data_health`。
4. 覆盖确认后发 `subscribe` 帧，`cursor=<最后处理的 seq>`；服务端回 `subscribed`（`from_seq=cursor+1`）。
5. 若回 `rejected` 且 `code=cursor_expired`，按 `oldest_available_seq` 扩大补齐窗口，回到第 2 步，然后**不带 `cursor`** 重订。
6. 订阅恢复后按 `(candle_key, revision)` 去重覆盖：同键保留更大 `revision`，`closed` 不得回退为 `provisional`。
7. 若收到 `slow_consumer` 错误并被关连接：重新建连、重新执行 REST 补缺，并**不带 `cursor`** 重订，让 REST 承接未投递的事件。

## 服务端启动（端口动态指定）

```bash
export TRADE_KEEL_HTTP_PORT=0            # 0 表示由操作系统分配
export TRADE_KEEL_DB_PASSWORD=…           # 不落盘、不入日志
export TRADE_KEEL_STREAM_RETENTION=1024   # 可选
export TRADE_KEEL_STREAM_SEND_QUEUE=2048  # 可选，必须 >= RETENTION
export TRADE_KEEL_STREAM_HEARTBEAT_SECONDS=15  # 可选
kline serve --config <path>
```

订阅地址：`ws://<host>:<port>/api/v1/stream`。
