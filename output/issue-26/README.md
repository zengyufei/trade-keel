# Issue #26 — K2 实时采集、心跳重连与收盘事件

## 状态

- 分支：`zengyufei/tk26-k2-realtime`，基线 `origin/main` = `1b2f231b`（含 #17、#20）。
- 默认 `kline run` 的 REST 轮询行为不变；只有配置出现并开启 `okx.realtime.enabled=true` 时才进入 WebSocket 实时模式。
- `health` 的命令语义、输出分类与退出码不变；实时配置只让 `okx` 继续报告 `not_connected`。

## 改动

- `services/kline/internal/wsconn/`：仅标准库的 RFC 6455 客户端，覆盖握手、掩码帧、文本/控制帧、1 MiB 上限、ping/pong/close；错误与日志不携带帧载荷。
- `services/kline/internal/wstest/`：本地回环 WebSocket 测试服务端，只被测试代码引用，不进入 `cmd/kline` 依赖。
- `services/kline/internal/okx/ws.go`：OKX 公共 WS 订阅、JSON `"ping"`/`"pong"`、错误分类、显式代理 fail-closed；`candle5m`/`candle1H`/`candle4H`/`candle1Dutc` 频道映射，`1D` 明确拒绝。
- `services/kline/internal/realtime/`：
  - 可注入 `okx.Clock` 的存活判定：任意帧续命；连续 5s 无帧告警，连续 30s 进入 `failed` 数据故障，恢复后回到 `ok`；状态由 `Session.Stats().Liveness` 和 `Session.Liveness()` 可测。
  - 断线顺序固定为「REST 补齐 → 校验连续 → 再连接/订阅」；补齐复用 `okx.Client.HistoryCandles` 与 `okx.Normalize`，只写入 `confirm=1` 的 `closed` 行。
  - 缺口只写连续前缀：出现洞后，洞之后的 candle 不写入，避免 store 的 `LatestClosedOpenTime` 被推进而永久跳过缺口；`ErrGapUnresolved` 分类为 `data_invalid`，不宣告恢复。
  - 同一 `(instId, bar, open_time)` 的 `provisional` 可覆盖；最终 `closed` 事件只产生一次，重复/修订 `closed` 不再发第二次事件；`closed → provisional` 被 store 与 tracker 双重拒绝。
  - 指数退避重连（默认 1s 起，30s 封顶）；稳定日志事件为 `feed.subscribed`、`feed.disconnected`、`feed.liveness_warning`、`feed.data_failure`、`feed.liveness_recovered`、`backfill.complete`、`feed.backfill_incomplete`、`frame.rejected`、`feed.error`、`candle.closed`。
- `services/kline/internal/store/store.go`：新增共享 `WriteCandle` / `WriteResult` / `LatestClosedOpenTime`；K1 REST 采集改为复用同一幂等写入，没有新增第二套 SQL。
- `services/kline/internal/config/config.go`：可选的 `okx.realtime` 段；缺省完全关闭，旧配置不出现该键时行为不变；缺省值在严格校验前填充，显式非法值仍然拒绝。`ws_url` 在开启时必填，只接受 `wss://`，测试端点仅接受 `ws://127.0.0.1` / `ws://[::1]`；显式 HTTP/SOCKS5 代理缺密码或不可达时 fail closed。
- `services/kline/internal/cli/`：`run` 按配置在 REST 轮询与实时模式之间选择；数据库/schema/shutdown/退出码路径共用；新增 `internal/cli/realtime.go`。
- `services/kline/testdata/`：新增 `valid-realtime.json`、`valid-realtime-disabled.json` 与 10 个非法实时配置样本。

## 配置示例

实时模式必须显式开启；不写 `realtime` 段时保持 REST 轮询：

```json
"okx": {
  "rest_base_url": "https://www.okx.com",
  "request_timeout_seconds": 15,
  "requests_per_second": 5,
  "inst_ids": ["BTC-USDT"],
  "bars": ["5m"],
  "realtime": {
    "enabled": true,
    "ws_url": "wss://ws.okx.com:8443/ws/v5/public",
    "heartbeat_seconds": 5,
    "reconnect_backoff_ms": 1000,
    "reconnect_max_backoff_ms": 30000,
    "frames_per_second": 5
  }
}
```

- `heartbeat_seconds` 默认 5，可配置范围 1–30（必须小于 30s 数据故障窗口）；`30s` 故障窗口由契约固定。心跳真实值仍标注为待校准。
- 只有本机测试端点允许 `ws://127.0.0.1:<dynamic-port>` 或 `ws://[::1]:<dynamic-port>`；远程 `ws://` 与 `http://` 一律拒绝。
- `database` 分节仍需满足 K1 规则；实时模式复用 `TRADE_KEEL_DB_PASSWORD` 与 `proxy.okx` 的既有环境变量约束。

## 运行命令

```sh
cd services/kline
gofmt -l .
go vet ./...
go test ./...
go test -race ./internal/realtime ./internal/wsconn -count=1

# 从仓库根目录跑隔离 PostgreSQL 证据；密码只从环境变量读取
PG_IMAGE=postgres:18 LABEL=pg18 TRADE_KEEL_DB_PASSWORD=... ./output/issue-26/run-integration.sh
PG_IMAGE=postgres:19 LABEL=pg19 TRADE_KEEL_DB_PASSWORD=... ./output/issue-26/run-integration.sh
PG_IMAGE=postgres:18 LABEL=pg18 TRADE_KEEL_DB_PASSWORD=... ./output/issue-26/run-rest-regression.sh
PG_IMAGE=postgres:19 LABEL=pg19 TRADE_KEEL_DB_PASSWORD=... ./output/issue-26/run-rest-regression.sh
```

两个 runner 都使用 Docker 动态端口、唯一前缀 `tk_test_<run-id>`，结束删除容器；数据库名中的 `-` 已被避免（PostgreSQL 标识符限制）。

## 测试摘要

最终一次全量门禁（`services/kline` 内，2026-12-07）：

| 命令 | 结果 | 证据 |
| :--- | :--- | :--- |
| `gofmt -l .` | 无输出（PASS） | `gofmt.log` |
| `go vet ./...` | PASS | `vet.log` |
| `go test ./... -count=1` | 全部 PASS | `unit-tests.log` |
| `go test -race ./internal/realtime ./internal/wsconn -count=1` | 全部 PASS | `race.log` |
| PG 18.7 `TestRealtimePersistenceIntegration` | PASS（初始 7 行 + 新增 1 行 = 8 行；重启后 0 个新事件、指纹不变） | `pg18-environment.txt`、`pg18-integration.log` |
| PG 19.0 `TestRealtimePersistenceIntegration` | PASS（同上） | `pg19-environment.txt`、`pg19-integration.log` |
| PG 18.7 REST 回归：`TestCollectIntegration`、`TestCollectRevisionIntegration`、`TestCollectQuoteVolumeAdjudication` | 3/3 PASS | `pg18-rest-environment.txt`、`pg18-rest.log` |
| PG 19.0 REST 回归：同一组 | 3/3 PASS | `pg19-rest-environment.txt`、`pg19-rest.log` |

服务端版本：`postgres:18` = 18.7，`postgres:19` = 19.0（PGDG Debian 容器）。测试库名分别为 `tk_test_<run-id>_realtime`、`tk_test_<run-id>_collect`、`tk_test_<run-id>_revision`、`tk_test_<run-id>_quotevolume`，均唯一；证据未包含密码。

### 验收对应

- 订阅帧：`TestSubscribeFrameUsesInstIDsAndBars` 覆盖 `instId × bar` 与 `1Dutc` 映射。
- 心跳边界：`TestLivenessBoundaries` 用假时钟覆盖 4.9s/5.0s/29.9s/30.0s；`TestAnyFrameCountsAsLifeAndRecoveryClearsFailure` 覆盖任意帧续命与恢复。
- 重连与补缺顺序：`TestSessionReconnectFillsBeforeResubscribe` 断言第二个 `feed.subscribed` 之前出现 `feed.disconnected` 与新的 `backfill.complete`。
- 重复/乱序/缺口：`TestDuplicateAndOutOfOrderMessagesKeepOneClose`、`TestGapBlocksResume`；`TestGapBlocksResume` 断言洞之后的 candle 不写入且 `Resumed=false`。
- 异常行：`TestMalformedFrameIsRejectedWithoutPayloadInLogs` 断言拒收且日志不含帧载荷；`normalize` 的 K1 测试继续覆盖行字段错误。
- 代理失效 fail closed：`TestWSClientProxyFailureFailsClosed` 断言显式代理不可达时返回 `proxy_unreachable` 且不回退直连，错误不含地址。
- 配置严格校验：`TestBadRealtimeConfigMatrix` 覆盖 10 个非法样本；`TestDisabledRealtimeSectionNeedsNoWebSocketURL` 覆盖显式关闭；`TestRealtimeSectionIsOptionalAndOffByDefault` 覆盖旧配置。
- 健康语义：`TestHealthWithRealtimeConfigKeepsK1Semantics` 断言实时配置下 `okx: not_connected`、exit 0，不输出 `okx: ok` 或 `healthy`。

## 已知问题

- 心跳间隔按契约仍为「待校准」；当前默认 5s 告警、30s 故障、配置可调，但没有真实 OKX 长连数据支撑该值。
- 补齐分页上限为 8 页 × 100 根（`maxBackfillPages`）：5m 约 2.8 天、1d 约 800 天。超长断线不会静默跳过缺口，而是保持未恢复并持续重试；当前没有按时间窗口无限扩展的补齐循环。
- `okx.realtime` 是 K2 新增的可选配置段，冻结文件 `docs/architecture/k1-cli-and-config.md` §2 尚未列出这些键。该文件由 ArchBot 维护，本 PR 未修改；需要 ArchBot 在本票复核时同步配置契约与坏配置矩阵（共享文档只读纪律）。
- `wstest` 的帧记录在极快的连接断开下存在测试侧竞态；测试已改为以产品可观察的 `feed.subscribed`/REST 请求/帧等待为准，没有放宽产品断言。
- 实时模式仍只做单 worker 采集与单连接；没有消费端 REST/WS 服务端 API（#29/#33）、多 worker、交易端或账户接口。

## 未验证项

- 真实 OKX WebSocket 长连与真实 OKX 收盘推送：**NOT RUN**。
- 真实 HTTP/SOCKS5 代理链路与真实代理认证：**NOT RUN**（只跑了本地 fail-closed 单测）。
- 真实 OKX `wss://` 端点上的握手、限速与错误码观测：**NOT RUN**。
- Linux x86_64 实机运行：**NOT RUN**（本机 macOS Apple Silicon 上完成 Go 与 PG 容器测试）。
- 交易桌面端、`health` 的数据健康四态输出、消费端新鲜度：不属于本票，**NOT RUN**。

## 证据文件

`gofmt.log`、`vet.log`、`unit-tests.log`、`race.log`、`pg18-environment.txt`、`pg18-integration.log`、`pg19-environment.txt`、`pg19-integration.log`、`pg18-rest-environment.txt`、`pg18-rest.log`、`pg19-rest-environment.txt`、`pg19-rest.log`、`run-integration.sh`、`run-rest-regression.sh`。

所有日志只含稳定字段、公开市场数据或测试库标识，不含凭证、代理地址或完整连接串；数据库密码仅通过 `TRADE_KEEL_DB_PASSWORD` 环境变量传入。
