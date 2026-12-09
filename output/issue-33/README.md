# trade-keel #33 — 版本化订阅与先补缺后续订契约（证据包）

- Issue：https://github.com/zengyufei/trade-keel/issues/33
- 分支：`feat/be-issue33-k2-stream`；基线：`be270e3b39a97d5b595a82be1d7d0c53100915b6`（当前 `origin/main`，按 ArchBot 裁决 merge 进分支后快进推送）
- 契约依据（只读，未修改）：`docs/architecture/market-data-contract-v0.1.md` §5、§6、§9.1、§9.2、§9.3、§9.4；`contracts/kline/v0.1/**`

## 交付物

| 路径 | 内容 |
| :--- | :--- |
| `services/kline/internal/stream/` | 订阅服务端：闭合帧集合、按 `(instId, bar)` 的 `seq` 与保留窗口、`cursor_expired`（带 `oldest_available_seq`）、`slow_consumer`、心跳；`poller.go` 把库内 K 线变成 `kline.update` / `kline.closed` / `service.status` |
| `services/kline/internal/streamclient/` | 独立测试消费者：只按契约文档实现，先 REST 补缺 → 覆盖确认 → 带 `cursor` 重订 → `cursor_expired` 扩窗 → 按 `(candle_key, revision)` 去重覆盖 |
| `services/kline/internal/cli/serve.go` | `serve` 在同一动态端口（`TRADE_KEEL_HTTP_PORT`）挂载 `/api/v1/stream`，并启动轮询源 |
| `services/kline/internal/httpapi/server.go` | 拆出 `KlinesHandler()` / `UnknownPathHandler()`，供多契约面共用一个 mux |

## 返工（ReviewBot Attempt 1/2，retry-1）

- **Blocker（已修复）**：旧默认 `Retention=1024 > SendQueue=256`，窗口内游标可能被接受后因重放溢出发送队列而被 `slow_consumer` 关闭，§9.3 恢复被误报成功。采用修复方向 (b)：默认发送队列升至 `2048`，并强制 `SendQueue >= Retention`；`cursor_expired` 的拒绝码语义未改。证据：`TestCursorInsideTheRetainedWindowIsAlwaysServable`，以及四个不变量用例 `TestOptionsFromEnvironmentReadsTheThreeAdjustableValues`、`TestOptionsFromEnvironmentKeepsTheDefaults`、`TestOptionsFromEnvironmentRefusesAnInvalidValue`、`TestOptionsFromEnvironmentRefusesAQueueSmallerThanTheWindow`。
- **ArchBot 裁决 (A)（已实现）**：`Restore()` 在 REST `freshness.health == unavailable` 时不宣告恢复、不重订，即使缺口过滤后为空；证据：`TestRestoreDoesNotResumeOnUnavailableHealth`。
- **消费者增强**：`slow_consumer` 关闭后重新建连、重新补缺、不带 `cursor` 重订；心跳看门狗仅由心跳帧刷新；默认读截止从 10s 提到 60s；存储按上限淘汰最旧 K 线；轮询源读库错误不再让整个 `serve` 退出、`seen` 按回看窗口淘汰；保留窗口裁剪改为复制切片；Server 删除未用字段。

## 门禁（实测命令与退出码）

环境：`go version go1.27.4 darwin/arm64`。

| 命令 | 退出码 |
| :--- | :--- |
| `cd services/kline && go vet ./...` | `0` |
| `cd services/kline && go test ./...` | `0`（`internal/itest` 因未设置 `TRADE_KEEL_IT_PG_HOST` 跳过） |
| `git diff --check be270e3b39a97d5b595a82be1d7d0c53100915b6..HEAD` | `0` |
| `git diff --check 7e98a1221485b1e8026f645738fee3beee8048bd..HEAD` | `0` |
| `cd services/kline && go test -race ./internal/stream ./internal/streamclient` | `0` |

`go test ./...` 中与本票直接相关的用例（`go test ./internal/stream ./internal/streamclient -count=1 -v`，含返工新增用例全部 PASS）：

- 服务端：`TestSubscribeReplaysEventsAfterChannelCursor`、`TestSubscribeRejectsCursorOutsideRetentionWindow`、`TestSubscribeWithoutCursorStartsWithNewEventsOnly`、`TestOptionsFromEnvironmentReadsTheThreeAdjustableValues`、`TestOptionsFromEnvironmentKeepsTheDefaults`、`TestOptionsFromEnvironmentRefusesAnInvalidValue`、`TestOptionsFromEnvironmentRefusesAQueueSmallerThanTheWindow`、`TestDefaultsKeepTheQueueAtLeastAsLargeAsTheWindow`、`TestWithDefaultsRaisesAQueueSmallerThanTheWindow`、`TestPollerPublishesCandlesAndStatusOnce`、`TestPollerReportsGapAsDelayed`、`TestPollerNeverRepublishesAClosedCandleAsProvisional`、`TestPollerRunRetriesAfterAReadError`、`TestPollerEvictsSeenOutsideLookbackWindow`
- 消费者：`TestRestoreAfterDisconnectHasNoDuplicateAndNoGap`、`TestRestoreWidensTheWindowWhenTheCursorExpired`、`TestRestoreRefusesToResumeWhileTheCoverageHasAGap`、`TestRestoreSplitsARangeTooLargeWindow`、`TestStoreDeduplicatesOverlapAndKeepsHighestClosedRevision`、`TestUnresolvedGapsIgnoresOnlyTheOpenTail`、`TestConsumerRefusesAnIncompatibleEventVersion`、`TestConsumerTreatsThreeMissedHeartbeatsAsADeadConnection`、`TestConsumerRefusesIncompatibleContractMajor`、`TestRestoreDoesNotResumeOnUnavailableHealth`、`TestRestoreAfterALongDisconnectReplaysEveryEvent`、`TestEventsDoNotCountAsAHeartbeat`、`TestStoreDropsTheOldestCandlesBeyondItsBound`、`TestRestoreRecoversFromASlowConsumerClose`

新增 poller 行为测试分别通过精确命令 `cd services/kline && go test ./internal/stream -run '^TestPollerRunRetriesAfterAReadError$' -v` 与 `cd services/kline && go test ./internal/stream -run '^TestPollerEvictsSeenOutsideLookbackWindow$' -v` 验证，均退出码 `0`。列表中名称均来自仓库实际测试函数。

## 验收对照

| 验收 | 状态 | 证据 |
| :--- | :--- | :--- |
| REQ-K2-04：事件带去重时间键、事件序号/游标、收盘状态，区分未收盘更新、最终收盘与服务状态 | 满足 | `kline.update` / `kline.closed` / `service.status` 三类事件，各自带 `seq`、`event_id`、`candle.open_time`+`revision`、`state`；`TestSubscribeAnswersFromSeqAndDeliversNewEvents`、`TestPollerPublishesCandlesAndStatusOnce` |
| REQ-G-02：事件带显式版本号；不兼容时消费方拒绝依赖，不静默回退 | 满足 | 每个事件带 `contract_version`；消费者对不兼容主版本返回 `ErrIncompatibleContract` 且不写入存储（`TestConsumerRefusesAnIncompatibleEventVersion`）；服务端对不兼容版本回 `contract_version_unsupported` 并关闭连接 |
| 断线后按游标续订，按 `(instId, bar, open_time)` 去重；重复事件、边界重叠与覆盖规则可重现 | 满足 | `TestRestoreAfterDisconnectHasNoDuplicateAndNoGap`（含重复事件、REST/订阅边界重叠、修订覆盖） |
| REQ-K2-06：先 REST 补区间、确认覆盖、再恢复订阅；独立测试消费者能依文档完成断线恢复，最终无重复/缺口 | 满足 | `internal/streamclient` 是只读文档实现的独立消费者；七个 `TestRestore*` 用例覆盖正常恢复（`TestRestoreAfterDisconnectHasNoDuplicateAndNoGap`）、`cursor_expired` 回退扩窗（`TestRestoreWidensTheWindowWhenTheCursorExpired`）、缺口不宣告恢复（`TestRestoreRefusesToResumeWhileTheCoverageHasAGap`）、`range_too_large` 切窗（`TestRestoreSplitsARangeTooLargeWindow`）、`unavailable` 阻断（`TestRestoreDoesNotResumeOnUnavailableHealth`）、长断线完整重放（`TestRestoreAfterALongDisconnectReplaysEveryEvent`）、`slow_consumer` 恢复（`TestRestoreRecoversFromASlowConsumerClose`） |
| 监听端口由环境变量动态指定 | 满足 | 订阅面与 REST 共用 `TRADE_KEEL_HTTP_PORT`；测试使用 `httptest` 动态端口 |

## 未冻结项取值

见 `unfrozen-values.md`：保留窗口、发送队列上限、心跳间隔三项均由环境变量调整，理由与取值写在文件里，契约文件未改。

## 契约读法

见 `contract-readings.md`：心跳帧字段、缺失 `contract_version`、超前/负游标、未知 `channel`、`unsubscribe` 幂等、未收盘尾部区间、时钟偏差重试等。

## 断线恢复演示

见 `recovery-demo.md`。

## 已知问题与 NOT VERIFIED

- **NOT VERIFIED（PostgreSQL 联调）**：本机无 PostgreSQL，`internal/itest` 全部跳过；`stream.Poller` 与 `serve` 的装配只用内存 Store 做过单测，未对真实库跑过端到端。
- **NOT VERIFIED（慢消费者真实 socket）**：`slow_consumer` 用阻塞写入桩验证了「队列溢出 → 发 `error` → 关闭连接」的完整路径；未构造真实 TCP 背压场景。
- **NOT VERIFIED（服务端 `service.status` 的 `unresolved_gaps` 口径）**：轮询源按「窗口内最旧 K 线到最新已收盘 K 线之间」的缺口段计数，与 REST `coverage.gaps` 的口径一致性只做过单测；ArchBot 已按 docs PR #182 冻结消费方判定口径，服务端 `coverage` 计算未变。
- 轮询源每轮重读最近 `50` 根 K 线（`DefaultLookbackBars`），单 worker 部署下足够；更早的修订不会被补发。
- **已知限制**：目录中存在但未在配置 `okx.instIds` / `okx.bars` 启用的频道，订阅仍会被接受（契约未提供对应的拒绝码），但不会产生事件；消费方必须用 REST `freshness` 判定数据可用性，不得把订阅成功当作数据可用（ArchBot 已在 #182 冻结）。
- `go test -race ./internal/stream ./internal/streamclient` 退出码 `0`（并发路径无数据竞争）。

## 本版不做

- 不做多节点、不做完整交易客户端、不接桌面/策略/账户。
- 不新增契约未列出的帧、字段或错误码；不升主版本；不静默回退版本。
- 不修改 `docs/architecture/**`、`contracts/**`、`AGENTS.md`、`GLOSSARY.md`、`docs/adr/**`、`apps/desktop/**`、`prototypes/**`、`.env*`。
- 未改 `okx.WSConfig`（#139 的反射护栏保持原样）。
