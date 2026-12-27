# #66 表计数（六业务表 + audit_events）

来源：`npm run drill:live-health` 的 `logs/drill-table-counts.json`（演练脚本在临时 SQLite 上先迁移建表，再跑十场景 + 事件流上限压力步，最后复数）。

本票**零写入**：不落任何业务表、不写 `audit_events`、不写 `risk_state`、不改 schema。

| 表 | 演练前 | 演练后 | 变化 |
| --- | ---: | ---: | --- |
| `positions` | 0 | 0 | 0 → 0 |
| `orders` | 0 | 0 | 0 → 0 |
| `order_intents` | 0 | 0 | 0 → 0 |
| `fills` | 0 | 0 | 0 → 0 |
| `risk_state` | 0 | 0 | 0 → 0 |
| `trading_accounts` | 0 | 0 | 0 → 0 |
| `audit_events` | 0 | 0 | 0 → 0 |

## 支撑证据

| 证据 | 内容 |
| --- | --- |
| `logs/drill-table-counts.json` | 演练脚本写入的逐表前后计数（before / after） |
| `logs/gate-09-drill-live-health.txt` | 演练 CLI 的原始输出，含「六个业务表与 audit_events 行数: 0 → 0」断言 |
| `logs/gate-12-redaction-tables.txt` | 门禁 12 复核逐表计数并断言全为 0 |
| `test/live-health-service.test.mjs` | A-13：健康三文件零落库调用标识（静态断言） |
| `logs/negative/N-08.log` | N-08 变异把健康层写成会落 `audit_events` 的形态 ⇒ A-13 变红 |

## 说明

- 演练用的临时库在脚本结束时删除（`os.tmpdir()` 下的一次性目录），仓库内不留任何数据库文件。
- 「0 → 0」是**恒零**表述：不是「写入了 0 行」，而是本路径根本没有任何写入调用。
- 服务层与领域层**不 import** 交易仓储、审计写入、保护写入或凭证读取模块（`scan:health` 的「仓储与审计写入模块引用」规则零命中）。
