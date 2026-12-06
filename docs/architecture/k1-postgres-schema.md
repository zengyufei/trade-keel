# K1 PostgreSQL schema v1 与迁移（#15）

> **状态**：契约（随 ADR-0007 增量冻结）。实现位于 `services/kline/`，本文件描述表语义、唯一键与 Up/Down 数据影响，不替代迁移脚本。

## 1. 表与语义

### `candle`

一行一根 K 线，由 `candle_key = (exchange, inst_id, bar, open_time)` 唯一确定。

| 列 | 语义 |
| :--- | :--- |
| `exchange` / `inst_id` / `bar` / `open_time` | `candle_key` 四元组；`open_time` 为 RFC3339 UTC。库内 `inst_id` ↔ 契约 `instId` 一一映射（见 GLOSSARY） |
| `state` | `provisional` \| `closed`，同一行两个状态，不写两行 |
| `revision` | 同一 `candle_key` 内从 1 严格递增；`closed` 可被更高 revision 覆盖，不得回退 |
| `open` / `high` / `low` / `close` / `volume` | 十进制字符串，禁止浮点 |
| `quote_volume` | 计价货币成交额，十进制字符串；交易所提供时必须存，缺失时可 `null` |
| `trade_count` | 成交笔数；K1 不采集，列保留且**读出恒为 `null`**，不得用 0 冒充 |
| `updated_at` | 数据库入库时间；revision 更低或相同的 no-op 写入不得改动它 |

- **不存 `close_time`**：它等于 `open_time + bar 时长`，是派生量，避免第二时间源（ADR-0005、GLOSSARY）。
- 唯一键：`(exchange, inst_id, bar, open_time)`。
- 十进制字符串往返规则：读出与写入都用字符串，不经过浮点；`null` 与空串不同，缺失保持 `null`。

### `collect_task`

K1 单 worker 的采集/回补任务记录，用幂等键去重。

| 列 | 语义 |
| :--- | :--- |
| `exchange` / `category` / `inst_id` / `bar` / `range_start` / `range_end` / `task_type` | 幂等键 `task_key` 的组成列，按这七列建唯一约束；不另存哈希列 |
| `state` | `pending` \| `running` \| `succeeded` \| `failed` \| `cancelled` |
| `attempt` / `max_attempts` | 重试计数与上限 |
| `priority` | 调度优先级 |
| `created_at` / `updated_at` / `last_error` | 生命周期与脱敏错误摘要 |

- 唯一键：七列组成列上的唯一约束（逻辑名 `task_key`）。重复提交（字段完全相同）返回既有行，不新建；重试复用同一行并递增 `attempt`，不新建。`succeeded`/`cancelled` 的既有行同样按幂等键返回；需要新范围时由不同 `range_*` 产生新键。

### `backfill_cursor`

按任务记录回补进度，是「最后确认的 `open_time`」，不是 K2 的 `seq`。

| 列 | 语义 |
| :--- | :--- |
| `inst_id` / `bar` / `task_id` | 游标归属 |
| `last_confirmed_open_time` | 最后确认已入库的 K 线 `open_time` |
| `updated_at` | 最近推进时间 |

- 唯一键：`(inst_id, bar, task_id)`。
- 游标按 `task_id` 归属并随任务行保留：重启后同一任务续跑从该游标继续；只有新建任务才从头开始。

### `schema_migration`

| 列 | 语义 |
| :--- | :--- |
| `version` | 迁移版本号，主键 |
| `name` | 迁移名称，便于评审 |
| `checksum_up` / `checksum_down` | Up 与 Down 各自的校验和；任一漂移即硬失败 |
| `applied_at` | 应用时间 |

整库 `down` 到 base 时保留本表；空库/基线时 `status` 报版本 `0`。

## 2. 迁移命令与语义

- `migrate up --config <path>`：按版本顺序应用未应用项，单事务 + advisory lock。
- `migrate down --config <path> [--to <version>] [--force]`：只响应显式命令；执行前打印将删除的对象与行数；目标表有数据且未带 `--force` 时拒绝。
- `migrate status --config <path>`：只读报告当前版本与待应用版本。
- `up` 已在 head、`down` 已在 base 均退出 `0` 并打印 `already up to date` / `already at base`；`down --to` 目标非法为 `2`；有数据未带 `--force` 为 `1`；`status` 检测到 checksum 漂移为 `1`，`up`/`down` 遇漂移同为 `1`；并发 `up` 由 advisory lock 串行化，后到者等待后按已最新返回 `0`（锁超时 `1`）；任一失败整体回滚。

## 3. Up/Down 数据影响

| 版本 | Up | Down | 数据影响 |
| :--- | :--- | :--- | :--- |
| v1 | 建四张表、唯一键与必要索引 | 删 `candle`/`collect_task`/`backfill_cursor`，保留 `schema_migration` | Down 会删除全部 K 线、任务与游标数据；有数据时必须 `--force`，并先打印对象与行数 |

后续版本必须逐条列出新增/变更对象与 Down 的删除范围；不得编写隐式破坏性 SQL。
- `updated_at` 验收：写入更低或相同 `revision` 的 no-op 请求后，`updated_at` 不变。

## 4. 安全与验证

- 连接密码只从 `TRADE_KEEL_DB_PASSWORD` 读取，不入配置、日志、仓库或证据。
- 测试库唯一命名并带测试前缀（如 `tk_test_<run-id>`，测试环境要求，不是生产库名规则）；证据落 `output/issue-15/` 并脱敏。
- 迁移在 PostgreSQL 18 与 19 容器各跑：空库、已有库、up→down→up、失败注入；只承诺这两个主版本。
- `sslmode=disable` 仅限隔离测试库；生产按 #12 至少 `require`/`verify-*`。
