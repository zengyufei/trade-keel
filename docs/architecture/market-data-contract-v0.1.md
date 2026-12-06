# 行情数据契约 v0.1（草案）

> 关联：REQ-M0-01、REQ-G-02、REQ-K2-03、REQ-K2-04、ADR-0003、ADR-0005
> 契约版本：`kline.contract/v1`
> 状态：草案。字段与语义可评审；样本与校验脚本由 REQ-M0-04 建立。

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
| 400 | `invalid_time_range` | `end <= start`、`end > now`、区间超上限 | 修正请求 |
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
