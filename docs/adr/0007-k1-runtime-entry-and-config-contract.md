# ADR-0007 — K1 运行入口与配置契约（validate / run / health）

- **状态**：Accepted
- **生效日期**：2026-12-06
- **关联 Issue**：#13（REQ-K1-01、REQ-K1-10）
- **替代关系**：—

## 背景

Kline 0.1 需要一个可独立启动与诊断的运行入口。仓库此前只有一次性原型 `prototypes/kline-bootstrap/`（#7，已冻结），其 JSON 配置格式不是产品契约，且没有 `health` 子命令。owner 已在 #13 拍板四项决策，本 ADR 将其固化为产品契约。

## 决策

1. **三子命令，命令名不可更名**：`validate --config <path>`、`run --config <path>`、`health --config <path>`。
2. **退出码**：`0` 成功；`2` 配置错误（校验失败）；`1` 其它 IO / 用法 / 内部错误。约定之外的退出码不得引入，需要时先改本 ADR。
3. **配置校验契约**：配置为 JSON；顶层必须有整数 `version`（K1 为 `1`）；**未知键一律拒绝**；所有字段做严格类型/枚举/区间检查；错误在 stderr 输出**单行**：`config error: <file>:<line>:<col>: <field path>: <reason>`，不回显任何配置值。基础分节（`version`、`service`、`logging`、`shutdown_timeout_seconds`）由本票冻结；`database` / `okx` 分节由归属票（#15/#17）增量加入，`proxy` 随 REQ-M0-05 / K1-03 配置迁移落地（不属 #88）；增量必须保持可定位、升级不得静默吞键。
4. **`run` 边界**：加载并校验配置 → stdout 打印 `ready` → 等待 SIGINT/SIGTERM → 按 `shutdown_timeout_seconds` 在超时内优雅退出、退出码 `0`。K1 不建立 PostgreSQL / OKX 连接，故不被 #15/#17 阻塞。
5. **`health` 语义**：纯 CLI 子命令，**不监听端口**；分别报告「进程就绪 / 配置有效 / 各外部依赖状态」三类。每个外部依赖状态字面量固定为 `ok` | `unconfigured` | `not_connected` | `unreachable`：`ok` 仅用于已配置且探测可达；`unconfigured` 表示配置中无该分节；`not_connected` 表示已配置但 K1 按设计不建立连接；`unreachable` 仅用于已配置且探测失败（此时进程非零退出）。**任何情况下不得对依赖显示 `healthy`**。动态端口规则推迟到引入监听端口的票（K1-06/K2）。
6. **术语隔离**：本 ADR 的 `health` 是命令名，与行情契约 `data_health` / `freshness.health`（`healthy/delayed/stale/unavailable`，指数据新鲜度）语义不同，不得复用同一套四态（见 GLOSSARY）。
7. **干净目标机验收口径**：macOS Apple Silicon 作为「已实测干净目标机」出证据；Linux x86_64 只做构建 + 容器冒烟、实机运行标「未验证」；不承诺 Windows。只声明实测目标。
8. **脱敏**：REQ-G-03——用合成凭证标记写入配置并强制配置/连接失败，断言 stdout/stderr/日志零命中原值；`run`/`health` 从不回显配置值。

## 影响

- `services/kline/` 为产品代码目录（BackendBot 维护），原型目录保持冻结只读。
- 后续票新增配置分节时，必须更新 `docs/architecture/k1-cli-and-config.md` 的 schema 与坏配置样本，不得推翻本 ADR 的校验纪律。

## 增量（2026-12-07，#15）：`database` 分节、`migrate` 子命令、`health` 的 postgres 状态

本增量只扩展既有契约，不推翻第 1–8 条决策。

1. **`database` 分节**：`database` 从「保留但 K1 不解析」转为已冻结分节，字段为 `host`、`port`、`dbname`、`user`、`sslmode`。出现该分节时五个字段全部必填，仍按未知键一律拒绝。连接密码**只从环境变量 `TRADE_KEEL_DB_PASSWORD` 读取**，不得写入 JSON、日志、错误信息、仓库或验收包；配置里不设密码字段。
2. **`migrate` 子命令**：新增 `migrate up|down|status --config <path>`。`up` 应用所有未应用的版本；`down` 只响应显式命令，可用 `--to <version>` 指定回退目标；`status` 只读报告当前版本与待应用版本。退出码沿用既有约定：`0` 成功、`2` 配置/用法错误、`1` 执行或连接错误。边界情形冻结为：

| 情形 | 退出码 | 输出/行为 |
| :--- | ---: | :--- |
| `up` 时已在 head（无待应用版本） | `0` | 打印 `already up to date`，不改任何行 |
| `down` 时已在 base（无可回退版本） | `0` | 打印 `already at base`，不改任何行 |
| `down --to <version>` 目标等于当前已应用版本 | `0` | 打印 `already at version <n>`，不改任何行 |
| `down --to <version>` 目标不存在或越界 | `2` | 用法错误，不连接或立即回滚 |
| `down` 遇到有数据且未带 `--force` | `1` | 打印对象与行数后拒绝，不做变更 |
| checksum 漂移 | `1` | 硬失败，不自动修复 |
| 两个 `up` 并发 | 后到者等待 advisory lock，获得锁后若已最新则 `0` 并打印 `already up to date`；锁等待超时 `1` | 不并行执行迁移 |
| `status` | `0`（无漂移）/ `1`（checksum 漂移） | 始终只读；配置错误 `2`、连接错误 `1`；检测到校验和漂移时 `1` 并明确报告 |

3. **迁移纪律**：每个版本含一对可评审的 Up/Down，内嵌在二进制；单事务执行并持 advisory lock；`schema_migration` 记录版本、`name`、`checksum_up`、`checksum_down` 与应用时间；重复执行按上表语义反馈；任一校验和漂移都是硬失败，不得自动修复。整库 `down` 到 base 时保留 `schema_migration` 表本身，使 `status` 在空库/基线时报告版本 `0`。
4. **Down 的数据保护**：Down 执行前打印将删除的对象与行数；目标表有数据时必须带 `--force` 才继续；任一失败整体回滚，不留半完成状态。
5. **`health` 的 postgres**：配置了 `database` 但 K1 按设计不建立连接时，`postgres` 报 `not_connected`（不是 `ok`、不是 `healthy`，也不导致非零退出）；未配置时报 `unconfigured`。
6. **实测版本**：PostgreSQL 只承诺 18 与 19（PGDG 官方容器）实测；其它主版本不承诺，SQL 不使用超出该范围必需的专有特性。
7. **数据库列名映射**：配置、JSON、API 与契约继续使用 `instId`；数据库列统一 snake_case，`inst_id` ↔ `instId` 一一映射，`candle_key` 在库内写作 `(exchange, inst_id, bar, open_time)`。映射写入 GLOSSARY 与 schema 页，实现与测试断言都按库内列名。

## 增量（2026-12-07，#17）：`okx` 与 `proxy` 分节

1. **`okx` 分节**：`okx` 从「保留但 K1 不解析」转为已冻结分节，字段：
   - `rest_base_url`：HTTPS URL，非空、无末尾 `/`；
   - `request_timeout_seconds`：整数 `1`–`120`；
   - `requests_per_second`：整数 `1`–`10`，仅约束公开 REST 采集速率。
   - `inst_ids`：字符串数组，非空、无重复；取值只允许 `BTC-USDT`、`ETH-USDT`（SPOT）与 `BTC-USDT-SWAP`、`ETH-USDT-SWAP`（SWAP），以 `-SWAP` 后缀区分 category；
   - `bars`：字符串数组，非空、无重复；取值只允许 `5m`、`1h`、`4h`、`1d`。
   出现该分节时以上五个字段全部必填。`inst_ids` × `bars` 即采集范围；初始窗口固定为每组合最近 200 根已收盘 K 线，不作为配置项。
2. **`proxy` 分节**：可选的 `proxy.okx` 对象，字段：
   - `type`：`http` / `https` / `socks5`；
   - `host`：非空主机名或 IP；
   - `port`：`1`–`65535`；
   - `username`：可选、非空字符串。
   出现 `proxy.okx` 时 `type`/`host`/`port` 必填。代理密码只从环境变量 `TRADE_KEEL_OKX_PROXY_PASSWORD` 读取：有 `username` 时该变量必须存在，无 `username` 时必须不设置；密码不得写入 JSON、日志、错误或证据。
3. **失败语义**：显式配置代理后，代理不可达、认证失败或连接中断必须失败（fail-closed），禁止回退直连；错误只报代理链路类别，不回显地址、用户名或密码。
4. **`health`**：`okx` 未配置报 `unconfigured`；已配置但 `health` 不发起采集探测时报 `not_connected`；不得因配置存在就报 `ok`。
