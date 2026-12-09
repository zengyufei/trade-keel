# 行情数据契约 v0.1（草案）

> 关联：REQ-M0-01、REQ-G-02、REQ-K2-03、REQ-K2-04、ADR-0003、ADR-0005
> 契约版本：`kline.contract/v1`
> 状态：草案。字段与语义可评审；样本与校验脚本由 REQ-M0-04 建立。
> K2 增量：第 9 节已冻结（#29/#33/#36），实现按第 9 节执行；不改主版本，不新增字段级协商。

## 1. 范围与三分标注

| 标注 | 内容 |
| :--- | :--- |
| **已确认** | 行情只经本契约提供（ADR-0003）；REST 查询要素与断线补齐顺序（技术方案 §3.4）；10 秒延迟 / 30 秒 stale（技术方案 §3.5、产品方案 §3.1）；周期 `5m`/`1h`/`4h`/`1d` 且 `1d` 在 00:00 UTC 收盘（产品方案 §3.1）；不兼容时消费方拒绝依赖该数据开新仓（REQ-G-02） |
| **待验证假设** | 心跳间隔与推送实际延迟需按 OKX 行为校准（技术方案 §3.5）；回补任务耗时与限速未知 |
| **待 owner 决定** | Q4 部署形态（见 `boundary-map.md` 第 5 节），因此本文不写主机名、端口与 TLS 方案 |

## 2. 名词与唯一键

- **K 线（candle）**：一根周期内的 OHLCV 记录，由 `candle_key` 唯一确定。
- **`candle_key` = `(exchange, instId, bar, open_time)`**。全契约只用这一种表达；`provisional` 与 `closed` 是同一 `candle_key` 的两个状态，**不是两行**。
- `bar` 是周期字面量，取值只能是 `5m`、`1h`、`4h`、`1d`（全小写）；`1h` 与 `1H` 不得并存，服务端只接受小写字面量。
- 时间一律 RFC3339 UTC、以 `Z` 结尾，精确到秒；不用本地时区，不用 epoch 秒。

## 3. 消费方义务（规范条文）

本节是契约的一部分，后续 Track 与 #9 直接引用本节编号。

- **C1（版本）**：服务端与消费方主版本不一致时，消费方必须**拒绝依赖该数据开新仓**（REQ-G-02）。`409 CONTRACT_VERSION_UNSUPPORTED` 只是传输层表达，不能替代这条业务规则；客户端也不得因此改为直连数据库或 OKX 取数（OOS-005）。
- **C2（收盘状态）**：策略、A/B、任何自动化**只消费 `state=closed` 的 K 线**；`state=provisional` 仅用于界面展示与指标预热，**不进入信号计算**（产品方案 §3.1「只使用数据连续且已确认的收盘 K 线」）。
- **C3（修订）**：`closed` 可被同一 `candle_key` 上 `revision` 更大的 `closed` 覆盖（交易所修订）；`closed` **不得回退为 `provisional`**；消费方按 `revision` 递增识别「修订」，不得把它当作「新增 K 线」。修订若发生在信号已触发之后，按策略规则记为异常并上报，具体处置由后续 Track 定义。
- **C4（`close_time`）**：`close_time = open_time + bar 时长`，是**可校验派生量**，不是第二时间源；两者不一致即为无效样本，消费方必须拒收并记异常。
- **C5（唯一键）**：所有去重、覆盖与对账都按 `candle_key` 进行；同一 `candle_key` 在响应或推送中重复出现时，保留 `revision` 最大者。
- **C6（补齐顺序）**：断线恢复必须先 REST 补齐 `[最后确认的 open_time, now)`，再按频道带 `cursor` 恢复订阅；重叠区间按 `candle_key` 覆盖，顺序不变量是 `provisional → closed`，反向不允许。
- **C7（新鲜度）**：`health=delayed`（预期收盘后 10 秒未入库）时，消费方不得把该 K 线用于**信号计算**，也不得据此开**依赖该 K 线**的新仓（缺任一必需收盘数据先等，产品方案 §3.1 原文）；全面暂停依赖该数据的新开仓从 `stale`（30 秒）起，`unavailable` 同样暂停。恢复需数据补齐且服务状态正常。

## 4. REST 同步查询

`GET /api/v1/klines`

### 4.1 请求参数

| 字段 | 类型 | 必填 | 取值 / 约束 | 语义 |
| :--- | :--- | :--- | :--- | :--- |
| `exchange` | string | 是 | 仅 `okx` | 交易所；首版唯一取值 |
| `category` | string | 是 | `SPOT` \| `SWAP` | 产品类别；现货与永续不互相驱动 |
| `instId` | string | 是 | OKX 原生 `instId`，如 `BTC-USDT` | 标的 |
| `bar` | string | 是 | `5m` \| `1h` \| `4h` \| `1d` | 周期字面量，全小写 |
| `start` | string | 是 | RFC3339 UTC | 区间起点，含 |
| `end` | string | 是 | RFC3339 UTC，`end > start` 且不晚于服务端 now | 区间终点，不含 |
| `only_closed` | bool | 否 | 默认 `true` | 只要已收盘 K 线 |
| `limit` | int | 否 | 1–5000，默认 500 | 返回根数上限；超范围明确拒绝，不截断 |

- **源端周期映射（OKX，2026-12-07 裁定）**：`1d` 只能使用 OKX 的 `1Dutc`（00:00 UTC 对齐）。OKX `1D` 以 00:00 UTC+8 对齐（即 16:00 UTC），**不得**用于 `1d`；不得平移、聚合或重分桶去凑 UTC 日线。若某 `instId` 的 `1Dutc` 不可用或返回不对齐，该标的/周期标 unsupported 并拒绝写入。`5m`/`1h`/`4h` 分别映射 OKX `5m`/`1H`/`4H`，入库仍只用契约小写字面量。

### 4.2 响应信封

| 字段 | 类型 | 必填 | 语义 |
| :--- | :--- | :--- | :--- |
| `contract_version` | string | 是 | 固定 `kline.contract/v1` |
| `request_id` | string | 是 | 本次请求标识，用于排障 |
| `generated_at` | string | 是 | 服务端生成时间（RFC3339 UTC） |
| `query` | object | 是 | 回显规范化后的请求参数（`exchange`/`category`/`instId`/`bar`/`start`/`end`/`only_closed`） |
| `coverage` | object | 是 | 覆盖情况，见 4.3 |
| `freshness` | object | 是 | 新鲜度与健康，见 4.4 |
| `backfill` | object | 是 | 回补状态，见 4.5 |
| `candles` | array | 是 | K 线数组，按 `open_time` 升序，见 4.6 |

### 4.3 `coverage`

| 字段 | 类型 | 语义 |
| :--- | :--- | :--- |
| `requested_start` / `requested_end` | string | 规范化后的请求区间（左闭右开） |
| `covered_ratio` | number | `[0,1]`，已覆盖时长 / 请求时长；缺失即小于 1，不用“截断”掩盖 |
| `gaps` | array | `[{ "from": string, "to": string }]`，缺失区间，左闭右开；`covered_ratio < 1` 时**必须非空**，并按 `from` 升序 |

### 4.4 `freshness`

| 字段 | 类型 | 语义 |
| :--- | :--- | :--- |
| `last_closed_open_time` | string \| null | 该 `instId`+`bar` 最新已收盘 K 线的 `open_time` |
| `data_age_ms` | int \| null | `now − 应到达时刻` 的毫秒数，非负整数；不可测时为 `null` |
| `health` | string | `healthy` \| `delayed` \| `stale` \| `unavailable`，阈值见 C7 |

### 4.5 `backfill`

| 字段 | 类型 | 语义 |
| :--- | :--- | :--- |
| `state` | string | `idle` \| `running` \| `scheduled` \| `failed` |
| `task_id` | string \| null | 回补任务标识；`idle` 时为 `null` |

### 4.6 `candles[]`

| 字段 | 类型 | 必填 | 语义 |
| :--- | :--- | :--- | :--- |
| `open_time` | string | 是 | 周期起点，含 |
| `close_time` | string | 是 | 周期终点，不含；必须等于 `open_time + bar 时长`（C4） |
| `open` / `high` / `low` / `close` | string | 是 | 十进制字符串，不用浮点；不允许 `NaN`/科学计数法 |
| `volume` | string | 是 | 基础币成交量 |
| `quote_volume` | string \| null | 是（值可为 `null`） | 计价币成交额；交易所不提供时为 `null` |
| `trade_count` | int \| null | 是（值可为 `null`） | 成交笔数；不提供时为 `null` |
| `state` | string | 是 | `provisional` \| `closed`（C2/C3） |
| `revision` | int | 是 | 同 `candle_key` 内严格递增，从 1 开始（C3） |
| `updated_at` | string | 是 | 本次记录更新时间 |

### 4.7 示例

```json
{
  "contract_version": "kline.contract/v1",
  "request_id": "req-20261204-0001",
  "generated_at": "2026-12-04T09:05:12Z",
  "query": {
    "exchange": "okx", "category": "SWAP", "instId": "BTC-USDT-SWAP",
    "bar": "1h", "start": "2026-12-04T06:00:00Z", "end": "2026-12-04T09:00:00Z",
    "only_closed": true
  },
  "coverage": {
    "requested_start": "2026-12-04T06:00:00Z",
    "requested_end": "2026-12-04T09:00:00Z",
    "covered_ratio": 1.0,
    "gaps": []
  },
  "freshness": {
    "last_closed_open_time": "2026-12-04T08:00:00Z",
    "data_age_ms": 1200,
    "health": "healthy"
  },
  "backfill": { "state": "idle", "task_id": null },
  "candles": [
    {
      "open_time": "2026-12-04T07:00:00Z",
      "close_time": "2026-12-04T08:00:00Z",
      "open": "93120.5", "high": "93580.0", "low": "92980.0", "close": "93450.0",
      "volume": "1823.44", "quote_volume": "170332112.9", "trade_count": 41221,
      "state": "closed", "revision": 1, "updated_at": "2026-12-04T08:00:08Z"
    }
  ]
}
```

## 5. WebSocket 实时订阅

`WSS /api/v1/stream`（连接形态见 Q4，未决）

### 5.1 订阅帧

```json
{ "op": "subscribe", "contract_version": "kline.contract/v1",
  "channels": [{ "channel": "kline", "instId": "BTC-USDT-SWAP", "bar": "1h", "cursor": 1024 }] }
```

| 字段 | 类型 | 必填 | 语义 |
| :--- | :--- | :--- | :--- |
| `op` | string | 是 | `subscribe` \| `unsubscribe` \| `ping` |
| `contract_version` | string | 是 | 主版本必须与服务端一致，否则关闭连接并回 `contract_version_unsupported` |
| `channels[]` | array | 是 | `{channel: "kline", instId, bar, cursor?}`；`bar` 取值同 4.1 |
| `channels[].cursor` | int | 否 | **按频道独立**：该频道上次收到的最大 `seq`；多频道订阅时各频道各自续订，不使用全局游标 |

服务端回 `{ "op": "subscribed", "channel": "kline", "instId": "...", "bar": "1h", "from_seq": N }`；不可用的频道回 `{ "op": "rejected", "code": "unsupported_bar" }`，不影响其它频道。

### 5.2 事件

公共字段：`type`、`contract_version`、`seq`、`event_id`、`exchange`、`category`、`instId`、`bar`、`server_time`。

| `type` | 附带字段 | 语义 |
| :--- | :--- | :--- |
| `kline.update` | `candle`（`state=provisional`） | 未收盘更新，仅供展示与指标预热（C2） |
| `kline.closed` | `candle`（`state=closed`） | 收盘定稿；同一 `candle_key` 可再次出现且 `revision` 更大（C3） |
| `service.status` | `health`、`data_age_ms`、`last_closed_open_time` | 数据服务状态变化，取值同 4.4 |
| `heartbeat` | `seq`、`server_time` | 心跳；连续 3 个心跳间隔未收到即视为连接失效（间隔时长待校准，见第 1 节） |

- `seq` 按 `(instId, bar)` 单调递增，`event_id` 全局唯一；重复投递按 `candle_key` + `revision` 去重（C5）。
- 服务端**不保证** `kline.update` 与 `kline.closed` 的到达顺序，但保证 `closed` 之后同一 `candle_key` 不会出现更小 `revision`（C3）。

## 6. 版本协商与错误

| HTTP | code | 触发条件 | 消费方动作 |
| :--- | :--- | :--- | :--- |
| 200 | — | 正常；允许 `covered_ratio < 1` 并给出 `gaps` | 按 C7 判断是否可用 |
| 400 | `unsupported_bar` | `bar` 不在 4.1 枚举内（含 `1H` 之类大小写变体） | 修正请求；不得猜测降级 |
| 400 | `invalid_time_range` | `end <= start`、`end > now`（区间超上限见 9.1 `range_too_large`） | 修正请求 |
| 400 | `invalid_request` | 缺字段、类型错误、`limit` 越界 | 修正请求 |
| 409 | `contract_version_unsupported` | 请求头 `X-Contract-Version` 主版本未知 | 按 C1 拒绝依赖该数据开新仓 |

- 请求头 `X-Contract-Version: kline.contract/v1`，响应体同时带 `contract_version`；只有主版本参与兼容判断，不做字段级猜测。
- 服务端不得为了兼容旧版本而省略字段或改变字段含义；不兼容只能升主版本。

## 7. 附录 A：JSON Schema 草案

> 内嵌于此供评审；文件化与样本由 REQ-M0-04 完成。字段集合必须与第 4.6 节表格**完全一致**。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:kline-contract:v1",
  "type": "object",
  "required": ["contract_version", "request_id", "generated_at", "query", "coverage", "freshness", "backfill", "candles"],
  "additionalProperties": false,
  "properties": {
    "contract_version": { "const": "kline.contract/v1" },
    "request_id": { "type": "string", "minLength": 1 },
    "generated_at": { "type": "string", "format": "date-time" },
    "query": {
      "type": "object",
      "required": ["exchange", "category", "instId", "bar", "start", "end", "only_closed"],
      "additionalProperties": false,
      "properties": {
        "exchange": { "const": "okx" },
        "category": { "enum": ["SPOT", "SWAP"] },
        "instId": { "type": "string", "minLength": 1 },
        "bar": { "enum": ["5m", "1h", "4h", "1d"] },
        "start": { "type": "string", "format": "date-time" },
        "end": { "type": "string", "format": "date-time" },
        "only_closed": { "type": "boolean" }
      }
    },
    "coverage": {
      "type": "object",
      "required": ["requested_start", "requested_end", "covered_ratio", "gaps"],
      "additionalProperties": false,
      "properties": {
        "requested_start": { "type": "string", "format": "date-time" },
        "requested_end": { "type": "string", "format": "date-time" },
        "covered_ratio": { "type": "number", "minimum": 0, "maximum": 1 },
        "gaps": {
          "type": "array",
          "items": {
            "type": "object",
            "required": ["from", "to"],
            "additionalProperties": false,
            "properties": {
              "from": { "type": "string", "format": "date-time" },
              "to": { "type": "string", "format": "date-time" }
            }
          }
        }
      }
    },
    "freshness": {
      "type": "object",
      "required": ["last_closed_open_time", "data_age_ms", "health"],
      "additionalProperties": false,
      "properties": {
        "last_closed_open_time": { "type": ["string", "null"], "format": "date-time" },
        "data_age_ms": { "type": ["integer", "null"], "minimum": 0 },
        "health": { "enum": ["healthy", "delayed", "stale", "unavailable"] }
      }
    },
    "backfill": {
      "type": "object",
      "required": ["state", "task_id"],
      "additionalProperties": false,
      "properties": {
        "state": { "enum": ["idle", "running", "scheduled", "failed"] },
        "task_id": { "type": ["string", "null"] }
      }
    },
    "candles": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["open_time", "close_time", "open", "high", "low", "close", "volume", "quote_volume", "trade_count", "state", "revision", "updated_at"],
        "additionalProperties": false,
        "properties": {
          "open_time": { "type": "string", "format": "date-time" },
          "close_time": { "type": "string", "format": "date-time" },
          "open": { "$ref": "#/$defs/decimal" },
          "high": { "$ref": "#/$defs/decimal" },
          "low": { "$ref": "#/$defs/decimal" },
          "close": { "$ref": "#/$defs/decimal" },
          "volume": { "$ref": "#/$defs/decimal" },
          "quote_volume": { "type": ["string", "null"], "pattern": "^-?[0-9]+(\\.[0-9]+)?$" },
          "trade_count": { "type": ["integer", "null"], "minimum": 0 },
          "state": { "enum": ["provisional", "closed"] },
          "revision": { "type": "integer", "minimum": 1 },
          "updated_at": { "type": "string", "format": "date-time" }
        }
      }
    }
  },
  "$defs": {
    "decimal": { "type": "string", "pattern": "^-?[0-9]+(\\.[0-9]+)?$" }
  }
}
```

## 8. 附录 B：自检项

- 字段表与附录 A 的 `required` 集合一致；`state` 与 `health` 枚举与 GLOSSARY 第 2 节逐字一致。
- 全文唯一键表述只有 `(exchange, instId, bar, open_time)`。
- `bar` 字面量只有 `5m`/`1h`/`4h`/`1d`，不出现 `1H`、`1D`。
- `close_time` 只作为派生量出现，不参与唯一键。

## 9. 附录 C：K2 冻结增量（#29 / #33 / #36）

本节是对 `kline.contract/v1` 的**规范性补充**：不升主版本，不改变既有字段含义；与第 4–6 节冲突时以本节为准。实现不得自行发明本节未列出的字段、错误码或帧类型。

### 9.1 REST 历史查询边界（#29）

| 规则 | 冻结取值 / 行为 |
| :--- | :--- |
| 单次返回上限 | 最多 `5000` 根；`limit` 默认 `500`，合法范围 `1–5000` |
| 区间超过上限 | 请求区间按 `bar` 折算的根数 > `limit`（或 > 5000）时，**明确拒绝** `400 range_too_large`，不得静默截断、不得部分成功 |
| 分页 | v1 **不提供**分页/`next_cursor`；消费方必须自行按时间窗口切分请求 |
| 空区间 | `start < end` 但库内无数据：`200`，`candles=[]`，`covered_ratio=0`，`gaps=[{from:start,to:end}]` |
| 未知标的 | `404 instrument_not_found` |
| category 与 instId 不匹配 | `400 instrument_category_mismatch`（如 `category=SWAP` + `BTC-USDT`） |
| 只收盘查询 | `only_closed=true` 时响应 `candles[]` 不得含 `provisional`；含则视为服务端违约，消费方拒收 |

错误响应统一信封（所有非 2xx）：

```json
{
  "contract_version": "kline.contract/v1",
  "request_id": "req-20261207-0001",
  "generated_at": "2026-12-07T00:00:05Z",
  "error": { "code": "range_too_large", "message": "requested range exceeds limit" }
}
```

- `error.code` 取第 6 节与本节列出的稳定码；`message` 为固定短句，不含路径、SQL、凭证或堆栈。
- 新增稳定码：`range_too_large`、`instrument_not_found`、`instrument_category_mismatch`。

### 9.2 WebSocket 订阅、游标与断线恢复（#33）

帧集合（新增/补全，除此之外不接受其它 `op`）：

| 方向 | 帧 | 字段 |
| :--- | :--- | :--- |
| client → server | `subscribe` | `contract_version`、`channels[{channel,instId,bar,cursor?}]` |
| client → server | `unsubscribe` | `channels[{channel,instId,bar}]` |
| client → server | `ping` | 无业务字段 |
| server → client | `subscribed` | `channel`、`instId`、`bar`、`from_seq` |
| server → client | `unsubscribed` | `channel`、`instId`、`bar` |
| server → client | `rejected` | `channel`、`instId`、`bar`、`code`、`message`；`code=cursor_expired` 时另带 `oldest_available_seq` |
| server → client | `pong` | `server_time` |
| server → client | `heartbeat` | `seq`、`server_time`（维持连接，不携带 candle） |
| server → client | `error` | `code`、`message`（连接级错误，随后关闭） |

游标语义（冻结）：

- `cursor` 是该 `(instId, bar)` 频道**上次已处理的最大 `seq`**；不得使用全局游标。
- `from_seq` 是服务端即将发送的第一条事件 `seq`：有 `cursor` 时为 `cursor+1`（该区间的第一条可用事件）；省略 `cursor` 时为「订阅时刻该频道已分配的最大 seq + 1」，只推新事件。
- `seq` 按 `(instId, bar)` 单调递增；出现 `seq` 跳号即视为丢事件，消费方必须按 9.3 走 REST 补齐，不得直接继续消费。
- 服务端保留窗口不足时回 `rejected` 且 `code=cursor_expired`，附 `oldest_available_seq`；消费方必须 REST 补齐后**不带 cursor** 重新订阅。
- 订阅被拒只影响该频道，其它频道继续；`rejected` 的 `code` 取 `unsupported_bar` / `instrument_not_found` / `cursor_expired`。
- 慢消费者不得静默丢事件：发送队列超过服务端上限时，服务端发 `error` `code=slow_consumer` 后关闭连接；消费方按 9.3 恢复。
- 连接级 `error.code` 只使用本契约已定义的码：`contract_version_unsupported`、`invalid_request`、`slow_consumer`；实现不得自造新码。
- 心跳：服务端按固定间隔发送 `heartbeat`（间隔待校准，见第 1 节）；客户端连续 3 个间隔未收到即重连。重连后按 9.3 处理。
- **心跳的 `seq` 是连接级计数**，不占用任何频道的 `seq`。频道 `seq` 按 `(instId, bar)` 单调递增（见上），心跳若消耗频道序号，消费方会把它误判为丢事件。客户端判定丢事件时只按该频道**事件帧**的 `seq` 序列，不把心跳帧计入。
- **帧表只列专有字段**：`op` / `type` 帧类型标识按 5.1 / 5.2，不在本表重复列出。心跳帧带 `type='heartbeat'` 与 `seq`、`server_time`，不带频道字段。
- **订阅成功 ≠ 数据可用**：服务端对「标的目录中存在、但本部署未启用采集」的频道仍回 `subscribed`（该频道不产生事件）；`rejected` 的 `code` 仍只取 `unsupported_bar` / `instrument_not_found` / `cursor_expired`，本契约**不为「未启用」新增码**。消费方必须以 REST 的 `freshness`（`health`、`last_closed_open_time`）判定该频道在本部署是否可用：`unavailable` 表示本部署不提供该标的行情，此时不得把订阅成功当作数据可用、不得据此开仓，该频道按 9.3 保持未恢复。

### 9.3 先补缺、后续订（REQ-K2-06，规范顺序）

消费方断线恢复必须按下列顺序，不得先订阅后补缺：

1. 记录断线前最后一条已处理事件的 `seq` 与该 `(instId, bar)` 最后确认的 `closed` K 线 `open_time`。
2. 用 REST `GET /api/v1/klines` 拉 `[最后确认 open_time, now)`，`only_closed=true`；若返回 `range_too_large`，按时间窗口切分直到覆盖完整区间。
3. 校验 REST `freshness` 与 `coverage.gaps`：`health == unavailable` 时**无条件不得宣告恢复、不得重新订阅**，即使缺口过滤后为空；该频道保持未恢复并按 9.4 报告 `data_health`。其它健康状态下仍有真实缺口时也不得宣告恢复；「真实缺口」按本节末尾的**未收盘尾部口径**判定（服务端返回的原始 `gaps` 含尾部段，不等于缺失）。
4. 覆盖确认后，用 `cursor=最后处理的 seq` 重新订阅；服务端若回 `cursor_expired`，回到第 2 步扩大补齐窗口，再不带 cursor 重订。
5. 订阅恢复后按 `(candle_key, revision)` 去重覆盖；重叠区间的 `closed` 只保留更大 `revision`。

**未收盘尾部不是缺口（冻结口径）**

- 补齐窗口 `[最后确认 open_time, now)` 的右端落在**尚未收盘**的 K 线内时，窗口尾部必然有一段「最新已收盘 K 线收盘时刻 → `now`」的空档。那是仍在形成的 K 线，**不是数据缺口**。
- 未解决缺口的判定基准是 `freshness.last_closed_open_time + bar 时长`（该 `(instId, bar)` 最新已收盘 K 线的收盘时刻）：gap 段的起点**早于**该时刻才算真实缺口；起点不早于该时刻的尾段不计。
- 该口径**不改变服务端 `coverage` 的计算**（4.3 / 9.1 保持原样，服务端仍把尾部算进 `gaps` 与 `covered_ratio`）；过滤由消费方在判定「是否仍有缺口」时完成，服务端口径与消费方口径不得互相顶替。
- `last_closed_open_time` 缺失或不可判定时（该窗口内没有任何已收盘 K 线），**不得**据此忽略任何 gap：全部 gap 视为真实缺口，该频道不得宣告恢复，且按 9.4 报 `unavailable`。
- `health == unavailable` 是**独立的恢复阻断条件**，不要求同时存在 gap：包括 `data_age_ms=null`（时钟不可判定）、本部署未启用该标的采集等情形。消费方在该状态下不得宣告恢复、不得重新订阅，必须等后续 REST 检查得到非 `unavailable` 的健康状态后才可继续恢复。
- 消费方用自身时钟计算窗口右端；若服务端以 `invalid_time_range` 拒绝（`end > now`），必须用错误信封里的 `generated_at` 作为**新的窗口右端**重试同一窗口（不是原样重发同一窗口），避免时钟偏差把补齐变成永久拒绝。

### 9.4 数据健康输出（#36）

`data_health` 只出现在两个契约面向消费方的出口，**不进入** `health` CLI（`health` 只报依赖状态，口径见 `k1-cli-and-config.md` §4）：

1. REST `freshness`（第 4.4 节，按 `instId`+`bar`）；
2. WebSocket `service.status` 事件（第 5.2 节）。

阈值与判定（冻结）：

| 条件 | `health` |
| :--- | :--- |
| 最新已收盘 K 线缺失/不可判定 | `unavailable` |
| `data_age_ms >= 30000` | `stale` |
| `10000 <= data_age_ms < 30000` | `delayed` |
| `data_age_ms < 10000` 且请求窗口 `coverage.gaps == []` | `healthy` |
| `data_age_ms < 10000` 但请求窗口仍有缺口 | `delayed`（缺口不得被新消息掩盖） |

- `data_age_ms = now − (last_closed_open_time + bar 时长)`，非负；时钟不可信时给 `null` 并置 `unavailable`，不得给 0。
- `service.status` 无请求窗口，按该 `(instId, bar)` 最新已收盘 K 线判定，并额外带 `unresolved_gaps`（**未解决缺口段数**，不是根数）；存在未解决缺口时最高只能报 `delayed`。
- `unresolved_gaps` 与 9.3 的缺口口径**完全一致**：未收盘尾部不计，起点早于最新已收盘 K 线收盘时刻的 gap 才计入段数；`last_closed_open_time` 缺失时全部 gap 计入，且此时 `health` 最高为 `unavailable`。
- 上表「请求窗口 `coverage.gaps == []`」同样按 9.3 的口径判定：服务端返回的原始 `gaps` 为空，**或**其中的段全部是未收盘尾部段。直接拿服务端原始 `gaps` 非空判 `delayed`，会让任何以 `now` 收尾的窗口恒为 `delayed`。
- 解除行情暂停需同时满足：所需收盘数据已补齐（`gaps == []`）且服务连接正常（非 `unavailable`）。只有连通或只有补齐都不够。
- 输出字段必须与第 4.4 节一致，不得新增未列出的诊断字段；错误与状态文本按脱敏规则输出。
