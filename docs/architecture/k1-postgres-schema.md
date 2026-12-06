# K1 PostgreSQL schema v1 与迁移（#15）

> **状态**：契约（随 ADR-0007 增量冻结）。实现位于 `services/kline/`，本文件描述表语义、唯一键与 Up/Down 数据影响，不替代迁移脚本。

## 1. 表与语义

### `candle`

一行一根 K 线，由 `candle_key = (exchange, inst_id, bar, open_time)` 唯一确定。

| 列 | 语义 |
| :--- | :--- |
| `exchange` / `inst_id` / `bar` / `open_time` | `candle_key` 四元组；`open_time` 为 RFC3339 UTC |
| `state` | `provisional` \| `closed`，同一行两个状态，不写两行 |
| `revision` | 同一 `candle_key` 内从 1 严格递增；`closed` 可被更高 revision 覆盖，不得回退 |
| `open` / `high` / `low` / `close` / `volume` | 十进制字符串，禁止浮点 |
| `updated_at` | 最近写入时间 |

- **不存 `close_time`**：它等于 `open_time + bar 时长`，是派生量，避免第二时间源（ADR-0005、GLOSSARY）。
- 唯一键：`(exchange, inst_id, bar, open_time)`。

### `collect_task`

K1 单 worker 的采集/回补任务记录，用幂等键去重。

| 列 | 语义 |
| :--- | :--- |
| `task_key` | 幂等键，唯一；重复提交返回既有任务，不新建 |
| `state` | `pending` \| `running` \| `succeeded` \| `failed` \| `cancelled` |
| `attempt` / `max_attempts` | 重试计数与上限 |
| `priority` | 调度优先级 |
| `created_at` / `updated_at` / `last_error` | 生命周期与脱敏错误摘要 |

- 唯一键：`task_key`；同一幂等键只允许一条活动记录。

### `backfill_cursor`

按任务记录回补进度，是「最后确认的 `open_time`」，不是 K2 的 `seq`。

| 列 | 语义 |
| :--- | :--- |
| `inst_id` / `bar` / `task_id` | 游标归属 |
| `last_confirmed_open_time` | 最后确认已入库的 K 线 `open_time` |
| `updated_at` | 最近推进时间 |

- 唯一键：`(inst_id, bar, task_id)`。

### `schema_migration`

| 列 | 语义 |
| :--- | :--- |
| `version` | 迁移版本号，主键 |
| `checksum` | Up 脚本校验和；漂移即硬失败 |
| `applied_at` | 应用时间 |

## 2. 迁移命令与语义

- `migrate up --config <path>`：按版本顺序应用未应用项，单事务 + advisory lock。
- `migrate down --config <path> [--to <version>] [--force]`：只响应显式命令；执行前打印将删除的对象与行数；目标表有数据且未带 `--force` 时拒绝。
- `migrate status --config <path>`：只读报告当前版本与待应用版本。
- 重复执行明确反馈；校验和漂移硬失败，不自动修复；任一失败整体回滚。

## 3. Up/Down 数据影响

| 版本 | Up | Down | 数据影响 |
| :--- | :--- | :--- | :--- |
| v1 | 建四张表、唯一键与必要索引 | 删四张表 | Down 会删除全部 K 线、任务与游标数据；有数据时必须 `--force`，并先打印对象与行数 |

后续版本必须逐条列出新增/变更对象与 Down 的删除范围；不得编写隐式破坏性 SQL。

## 4. 安全与验证

- 连接密码只从 `TRADE_KEEL_DB_PASSWORD` 读取，不入配置、日志、仓库或证据。
- 测试库唯一命名并带测试前缀；证据落 `output/issue-15/` 并脱敏。
- 迁移在 PostgreSQL 18 与 19 容器各跑：空库、已有库、up→down→up、失败注入；只承诺这两个主版本。
