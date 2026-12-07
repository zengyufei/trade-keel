# k1-cli-and-config — K1 运行入口与配置契约（冻结）

> **状态**：**已确认**（ADR-0007 `Accepted`，owner 于 #13 拍板）
> **适用**：Kline 0.1（K1）。本文件是 `services/kline/` 实现期必须遵守的配置与命令契约；`prototypes/kline-bootstrap/` 为冻结参考，不是契约。

## 1. 子命令

| 子命令 | 行为 | 退出码 |
| :--- | :--- | :--- |
| `validate --config <path>` | 加载并严格校验配置；成功向 stdout 打印 `ok config=<path>` | `0` 通过 / `2` 配置错误 / `1` IO 或用法错误 |
| `run --config <path>` | 校验配置 → stdout 打印 `ready` → 等 SIGINT/SIGTERM → 在 `shutdown_timeout_seconds` 内优雅退出 | `0` 正常 / `2` 配置错误 / `1` 其它 |
| `health --config <path>` | 纯 CLI 诊断，**不监听端口**；分类报告「进程就绪 / 配置有效 / 各外部依赖状态」 | 依赖全部可用或未接入 `0`；已配置依赖探测失败非零；配置错误 `2` |
| `migrate up --config <path>` | 应用所有未应用的 schema 版本（单事务 + advisory lock） | `0` 成功 / `2` 配置或用法错误 / `1` 执行或连接错误 |
| `migrate down --config <path> [--to <version>] [--force]` | 显式回退；先打印将删除的对象与行数，有数据时必须 `--force` | 同上；拒绝执行时为 `1` |
| `migrate status --config <path>` | 只读报告当前版本、已应用版本与待应用版本 | 同上 |

退出码约定之外不得引入；`health`（命令）≠ `data_health`（行情新鲜度四态），见 GLOSSARY。

当 `okx.realtime.enabled=true` 时，`run` 改用 WebSocket 实时采集（重连时先 REST 补缺、确认无缺口后再订阅），`validate`/`health`/`migrate` 的语义与退出码不变；`health` 仍把 `okx` 聚合为 `not_connected`。

## 2. 配置 schema（K1 `version=1`，全部字段必填）

| 字段 | 类型 | 约束 |
| :--- | :--- | :--- |
| `version` | 整数 | 必须为 `1` |
| `service.name` | 字符串 | 非空，≤ 64 字节 |
| `service.environment` | 字符串 | `dev` / `staging` / `prod` |
| `logging.level` | 字符串 | `debug` / `info` / `warn` / `error` |
| `logging.format` | 字符串 | `text` / `json` |
| `shutdown_timeout_seconds` | 整数 | `1`–`300` |
| `database` | 对象 | 可选分节；出现时以下五个字段全部必填 |
| `database.host` | 字符串 | 非空主机名或 IP |
| `database.port` | 整数 | `1`–`65535` |
| `database.dbname` | 字符串 | 非空 |
| `database.user` | 字符串 | 非空 |
| `database.sslmode` | 字符串 | `disable` / `require` / `verify-ca` / `verify-full`；`disable` 仅限隔离测试库，生产按 #12 至少 `require`/`verify-*` |
| `okx` | 对象 | 可选分节；出现时以下五个字段全部必填（#17） |
| `okx.rest_base_url` | 字符串 | HTTPS URL，非空、无末尾 `/` |
| `okx.request_timeout_seconds` | 整数 | `1`–`120` |
| `okx.requests_per_second` | 整数 | `1`–`10` |
| `okx.inst_ids` | 数组 | 非空、无重复；仅 `BTC-USDT` / `ETH-USDT`（SPOT）与 `BTC-USDT-SWAP` / `ETH-USDT-SWAP`（SWAP），`-SWAP` 后缀即 category |
| `okx.bars` | 数组 | 非空、无重复；仅 `5m` / `1h` / `4h` / `1d` |
| `okx.realtime` | 对象 | 可选分节（#26）；出现时下列字段均可选，缺省取默认值；`enabled` 缺省 `false` |
| `okx.realtime.enabled` | 布尔 | 缺省 `false`；`true` 时 `ws_url` 必填，缺省时 `run` 维持 REST 轮询 |
| `okx.realtime.ws_url` | 字符串 | `wss://` URL；仅本机回环测试端点允许 `ws://127.0.0.1` / `ws://[::1]` |
| `okx.realtime.heartbeat_seconds` | 整数 | `1`–`30`（必须小于固定的 30s 故障窗口）；缺省 `5` |
| `okx.realtime.reconnect_backoff_ms` | 整数 | `1`–`60000`；缺省 `1000` |
| `okx.realtime.reconnect_max_backoff_ms` | 整数 | 不小于 `reconnect_backoff_ms` 且不超过 `600000`；缺省 `30000` |
| `okx.realtime.frames_per_second` | 整数 | `1`–`10`；缺省 `5` |
| `proxy` | 对象 | 可选；当前仅定义 `proxy.okx`（#17） |
| `proxy.okx.type` | 字符串 | `http` / `https` / `socks5` |
| `proxy.okx.host` | 字符串 | 非空主机名或 IP |
| `proxy.okx.port` | 整数 | `1`–`65535` |
| `proxy.okx.username` | 字符串 | 可选；出现时代理密码必须由 `TRADE_KEEL_OKX_PROXY_PASSWORD` 提供 |

- 配置为 JSON，标准库解析；**每一层未知键一律拒绝**。
- `database` 由 #15、`okx`/`proxy` 由 #17 增量冻结（见上表）。仍由后续票增量加入的分节：其它代理链路（REQ-M0-05，不属 #88）。增量加入前出现这些键仍按未知键拒绝，避免静默吞键；加入时须更新本文件与坏配置样本。
- `okx.realtime` 由 #26 增量冻结：`enabled=false` 时不校验 `ws_url`（保留未启用的草稿配置），`enabled=true` 时按上表严格校验。采集侧存活判据固定为「心跳窗口告警、30s 故障窗口判 failed」，因此 `heartbeat_seconds` 上限为 `30`，不允许出现「故障先于告警」的组合。
- 数据库密码只从 `TRADE_KEEL_DB_PASSWORD` 读取；OKX 代理密码只从 `TRADE_KEEL_OKX_PROXY_PASSWORD` 读取。配置中无密码字段，任何日志、错误与证据不得包含其值。
- 显式配置 `proxy.okx` 后，代理不可达/认证失败/中断即失败，禁止回退直连。
- 错误只向 stderr 打印**单行**：`config error: <file>:<line>:<col>: <field path>: <reason>`，不打印任何配置值或环境变量（REQ-G-03 脱敏）。

## 3. 坏配置矩阵（27 类，继承原型 `testdata/bad/` 并固化）

| # | 类别 | 期望 |
| :-- | :--- | :--- |
| 1 | 缺必填字段（如缺 `service.environment`） | exit `2`，定位到字段 |
| 2 | 类型错误 | exit `2`，定位到字段 |
| 3 | 未知键（顶层或子对象内） | exit `2`，报未知键路径 |
| 4 | 非法枚举（`logging.level`/`format`/`environment`） | exit `2` |
| 5 | 数值越界（`shutdown_timeout_seconds` 为 0 或 301） | exit `2` |
| 6 | 空文件 | exit `2` |
| 7 | JSON 语法错（第 3 行缺逗号） | exit `2`，带行列 |
| 8 | 顶层是数组而非对象 | exit `2` |
| 9 | 配置文件不存在 | exit `2`（IO 归类为配置错误） |
| 10 | 路径是目录 | exit `2` |
| 11 | `database` 存在但缺字段（如缺 `database.host`） | exit `2`，定位到字段 |
| 12 | `database.port` 为 0 或 65536 | exit `2` |
| 13 | `database.sslmode` 非法枚举 | exit `2` |
| 14 | `database` 内未知键（如 `database.timeout_seconds`） | exit `2`，报未知键路径 |
| 15 | `okx` 存在但缺字段（如缺 `okx.rest_base_url`） | exit `2`，定位到字段 |
| 16 | `okx.rest_base_url` 非 HTTPS 或带末尾 `/` | exit `2` |
| 17 | `okx.request_timeout_seconds` / `requests_per_second` 越界 | exit `2` |
| 18 | `proxy.okx` 存在但缺 `type`/`host`/`port` 或端口越界 | exit `2` |
| 19 | `proxy.okx.type` 非法枚举 | exit `2` |
| 20 | `okx`/`proxy` 内未知键 | exit `2`，报未知键路径 |
| 21 | `okx.inst_ids` 为空、含白名单外标的或重复项 | exit `2`，定位到字段 |
| 22 | `okx.bars` 为空、含枚举外周期或重复项 | exit `2`，定位到字段 |
| 23 | `okx.realtime` 存在但类型不是对象 | exit `2`，定位到字段 |
| 24 | `okx.realtime` 启用时 `ws_url` 非 `wss://` 或非本机回环 `ws://` | exit `2`，定位到字段 |
| 25 | `okx.realtime.heartbeat_seconds` 为 0 或 31 | exit `2`，定位到字段 |
| 26 | `okx.realtime.reconnect_backoff_ms` 为 0/60001，或 `reconnect_max_backoff_ms` 小于 base 或超过 600000 | exit `2`，定位到字段 |
| 27 | `okx.realtime.frames_per_second` 为 0 或 11 | exit `2`，定位到字段 |

## 4. `health` 报告语义

- 三类分区输出：`process_ready`、`config_valid`、各外部依赖（`postgres`、`okx` 等）。
- 每个外部依赖状态字面量固定为 `ok` | `unconfigured` | `not_connected` | `unreachable`：`ok`=已配置且探测可达；`unconfigured`=配置无该分节；`not_connected`=已配置但按设计不连接；`unreachable`=已配置且探测失败（非零退出）。**任何情况下不得对依赖输出 `healthy`**。
- K1 配置了 `database` 时 `postgres` 必须报 `not_connected`：K1 的 `run`/`health` 不建立 PostgreSQL 连接，只有 `migrate` 会连接。不得因配置存在就报 `ok`，也不得尝试连接后报 `unreachable`。
- `okx` 未配置报 `unconfigured`；已配置但 `health` 不发起采集探测时报 `not_connected`；不得因配置存在就报 `ok`。
- 仅当存在 `unreachable`（已配置依赖探测失败）时进程非零退出；`unconfigured` / `not_connected` 不导致非零退出。

## 4.1 迁移与 schema

- schema v1 的表、唯一键、状态与 Up/Down 数据影响见 `docs/architecture/k1-postgres-schema.md`。
- `migrate` 的每个版本含可评审的 Up/Down，内嵌于二进制；单事务 + advisory lock；`schema_migration` 记录版本、`name`、`checksum_up`、`checksum_down` 与应用时间。
- `up` 已在 head、`down` 已在 base 均退出 `0` 并打印 `already up to date` / `already at base`；`down --to <已应用版本>` 退出 `0` 并打印 `already at version <n>`；`down --to` 目标非法为 `2`；有数据未带 `--force` 为 `1`；`status` 检测到 checksum 漂移为 `1`，`up`/`down` 遇漂移同为 `1`；并发 `up` 由 advisory lock 串行化，后到者等待后按已最新返回 `0`（锁超时 `1`）。
- 整库 `down` 到 base 保留 `schema_migration` 表，空库/基线时 `status` 报版本 `0`。
- Down 只响应显式命令，有数据时必须 `--force`，执行前打印对象与行数。
- 实测只承诺 PostgreSQL 18/19（PGDG 容器）；其它主版本不承诺。

## 4.2 测试库约束

- 测试库必须唯一命名并带测试前缀（如 `tk_test_<run-id>`），避免碰到共享或生产库；这是测试环境要求，不是生产库名规则。
- 连接密码只从 `TRADE_KEEL_DB_PASSWORD` 读取；证据脱敏。

## 5. 干净目标机验收口径

- macOS Apple Silicon：出**实测**证据（`validate`/`run`/`health` 三命令 + 优雅退出）。
- Linux x86_64：只做**构建 + 容器冒烟**，实机运行标「未验证」。
- Windows：不承诺、不声明。
- 证据落 `output/issue-13/`，脱敏（家目录、凭证、绝对路径）。

## 6. 与原型的关系

`prototypes/kline-bootstrap/`（#7）保持冻结只读。产品代码位于 `services/kline/`（独立 Go module），**不得 import 或复制原型包路径**；可参考其校验、错误定位与优雅退出纪律，但以本契约与 ADR-0007 为准。
