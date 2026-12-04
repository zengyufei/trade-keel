# 行情契约 v0.1：样本与离线校验

> 契约唯一事实源：`docs/architecture/market-data-contract-v0.1.md`（`kline.contract/v1`）。
> 本目录是它的机器可读副本与样本包，由 `ArchBot` 维护；`BackendBot`、`FrontendBot`、`ReviewBot`、`QABot` 只读消费。

## 1. 目录内容

| 路径 | 内容 |
| :--- | :--- |
| `schema.json` | 从契约文档附录 A 生成的 JSON Schema 副本；不手改，用 `--dump-schema` 重新生成 |
| `expected.json` | `samples/valid/` 的行为断言与 `samples/invalid/` 的期望错误码（`code` + `detail`），校验脚本按它判定 |
| `samples/valid/` | 合法样本，必须零失败 |
| `samples/invalid/` | 非法样本，必须失败且错误码与 `detail` 与 `expected.json` 完全一致 |

## 2. 运行

```bash
python3 scripts/check-kline-contract.py                  # 全量
python3 scripts/check-kline-contract.py --sample contracts/kline/v0.1/samples/valid/rest-1h-basic.json
python3 scripts/check-kline-contract.py --check-sync     # schema.json 是否与契约文档一致
python3 scripts/check-kline-contract.py --dump-schema    # 从契约文档重生成 schema.json
```

输出：每份样本一行 `ok <relpath> ...` 或 `FAIL <relpath> <code> <detail>`，结尾 `RESULT: PASS valid=<n> invalid=<n> failures=<n>`；退出码 0 = 全部符合预期，1 = 有偏差。`--sample` 对合法样本返回 0，对非法样本返回 1。

## 3. V1–V8 与样本对应

| 编号 | 规则（契约位置） | valid | invalid（期望 code / detail） |
| :--- | :--- | :--- | :--- |
| V1 | 周期字面量只有 `5m`/`1h`/`4h`/`1d` | `rest-1h-basic`、`rest-1d-utc` | `v1-bar-uppercase-1H`、`v1-bar-60m`、`v1-bar-empty` → `unsupported_bar` / `bar_literal value=<值>` |
| V2 | 唯一键去重保留最大 `revision`；`candles` 按 `open_time` 升序（同值交给去重规则，不允许倒序） | `rest-duplicate-key-max-revision`（断言 1 根、revision=3、dropped=1） | `v2-candles-unsorted` → `invalid_request` / `candles_unsorted` |
| V3 | `close_time = open_time + bar 时长` | `rest-1h-basic` | `v3-close-time-mismatch`、`v3-close-time-before-open` → `invalid_request` / `close_time_mismatch` |
| V4 | `closed` 不回退为 `provisional`，`revision` 不递减 | `rest-provisional-5m` | `v4-closed-then-provisional`、`v4-closed-lower-revision` → `state_regression`；`v4-state-unknown` → `state_unknown value=settled` |
| V5 | 必填字段缺失即失败；`quote_volume`/`trade_count` 必须存在、值可为 `null` | `rest-null-optional-1h` | `v5-missing-trade-count`、`v5-missing-quote-volume`、`v5-missing-open-time` → `missing_required_field field=<名>` |
| V6 | 主版本不兼容即整体失败 | `rest-1h-basic` | `v6-contract-v2`、`v6-contract-garbage` → `contract_version_unsupported` |
| V7 | `covered_ratio < 1` 时 `gaps` 必须非空、左闭右开且升序；`health` 四值 | `rest-coverage-gap` | `v7-gap-missing`、`v7-gaps-unsorted` → `coverage_gaps_mismatch`；`v7-health-unknown` → `health_unknown value=warn` |
| V8 | 周期按 UTC 对齐，`1d` 落在 00:00 UTC | `rest-1d-utc`、`rest-5m-utc` | `v8-1d-offset`、`v8-1h-un-aligned` → `bar_alignment bar=<bar> open_time=<值>` |

## 4. 错误码口径

只用契约 §6 的四个码：`unsupported_bar`、`invalid_time_range`、`invalid_request`、`contract_version_unsupported`。更细的原因放在 `detail`，不新造码；`invalid_time_range` 供请求区间类错误使用，样本包目前没有这类样本。

## 5. 供 M4 离线页复用

样本是完整响应信封，字段名与契约一致，页面可直接读取而不必启动服务：

```js
const sample = await fetch("contracts/kline/v0.1/samples/valid/rest-1h-basic.json").then(r => r.json());
// sample.candles[0] -> { open_time, close_time, open, high, low, close, volume, quote_volume, trade_count, state, revision, updated_at }
```

工程说明（非契约字段）：样本被视为「可用于信号」的条件是 `state = "closed"` 且 `health` 不属于 `stale`/`unavailable`，依据契约 C2 与 C7；脚本只断言 `state`，`health` 由消费方按 C7 自行判断。

## 6. 变更规则

- 契约语义变更：同一 PR 内改 `docs/architecture/market-data-contract-v0.1.md`、重新 `--dump-schema`、补/改样本与 `expected.json`；CI 缺失时至少跑一次 `--check-sync` 与全量校验。
- 新增样本：先确认所属 V 编号，valid 与 invalid 成对考虑；非法样本必须在 `expected.json` 里给出精确 `code` 与 `detail`。
- 样本一律合成数据：固定 `instId`、UTC 时间戳、十进制字符串金额；不读真实凭证，不含交易所原始响应。
