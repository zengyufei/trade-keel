# Issue #23 evidence — K1 备份到独立库的恢复演练（REQ-K1-09）

本目录是 #23 的验收包。演练结论：**三组演练全部 PASS**（PostgreSQL 18、PostgreSQL 19、
PG18 源库 → PG19 独立目标库），恢复失败或任一核对不一致都会被判为失败，不存在「部分通过」。

依据（只读，未改写）：

- `docs/architecture/production-postgres-compose.md` §6 备份、§7 恢复演练（到独立库）、§8 验收包与证据边界。
- `docs/architecture/k1-postgres-schema.md` 表语义、迁移命令与 Up/Down 数据影响、§4 安全与验证。

本轮只写 `services/kline/**` 与 `output/issue-23/**`，未触碰 `apps/desktop/**`、
`docs/architecture/**`、`contracts/**`、`docs/requirements/**`、`GLOSSARY.md`、`AGENTS.md`。

## 1. 交付物

| 交付物 | 路径 | 说明 |
| :--- | :--- | :--- |
| 演练核心库 | `services/kline/internal/drill/` | 加密产物、快照、逐项核对、pg_dump/pg_restore 编排、脱敏、样例数据 |
| 演练 CLI | `services/kline/cmd/kline-drill/` | `drill` / `backup` / `restore` / `snapshot` / `reconcile` / `seed-sample` / `scan` 子命令 |
| 隔离集成测试 | `services/kline/internal/drilltest/` | 两个真实 PostgreSQL 容器上的加密备份 → 校验 → 恢复 → 核对，含失败路径 |
| 证据脚本 | `output/issue-23/run-evidence.sh` | 产出本目录全部证据；容器用动态端口，密码只走环境变量 |

`kline-drill` 是独立的 Go 无头单 worker 工具，不接入桌面 UI、Harness 或 Cordis（REQ-G-01 / REQ-G-07）。
它不读任何凭证文件：数据库密码只来自 `TRADE_KEEL_DB_PASSWORD`，备份密钥只来自
`TRADE_KEEL_BACKUP_KEY`。

## 2. 实际运行命令

```sh
# 1) 数据库无关门禁：build / gofmt / vet / test
TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> ./output/issue-23/run-evidence.sh unit

# 2) PostgreSQL 18：源库与独立目标库各一个一次性容器，端口由 Docker 分配
TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> PG_IMAGE=postgres:18 TARGET_IMAGE=postgres:18 \
  LABEL=pg18 ./output/issue-23/run-evidence.sh pg

# 3) PostgreSQL 19
TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> PG_IMAGE=postgres:19 TARGET_IMAGE=postgres:19 \
  LABEL=pg19 ./output/issue-23/run-evidence.sh pg

# 4) 跨大版本：PG18 源库恢复到 PG19 独立目标库
TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> PG_IMAGE=postgres:18 TARGET_IMAGE=postgres:19 \
  LABEL=cross ./output/issue-23/run-evidence.sh pg

# 5) Linux x86_64 只做交叉编译验证，未在 Linux 主机运行
#    见 linux-cross-build.log
```

`run-evidence.sh pg` 内部按顺序执行（全部为真实运行）：

```sh
kline migrate up --config <source.json>
kline-drill seed-sample --config <source.json> --candles 24
kline-drill snapshot --config <source.json>                 # 演练前源库快照
kline-drill drill \
  --source-config <source.json> --target-config <target.json> \
  --artifact-dir <artifacts> --key-label k1-drill-pg18 \
  --report output/issue-23/pg18-report.json \
  --pg-dump docker --pg-dump-arg=exec --pg-dump-arg=-i --pg-dump-arg=<source container> \
  --pg-dump-arg=pg_dump --pg-dump-connect=socket \
  --pg-restore docker --pg-restore-arg=exec --pg-restore-arg=-i --pg-restore-arg=<target container> \
  --pg-restore-arg=pg_restore --pg-restore-connect=socket
kline-drill snapshot --config <source.json>                 # 演练后源库快照
kline-drill reconcile --source-config <source.json> --target-config <target.json>
kline-drill scan --path <evidence files> --secret-env TRADE_KEEL_DB_PASSWORD
kline-drill scan --path <evidence files> --secret-env TRADE_KEEL_BACKUP_KEY
```

`pg_dump` / `pg_restore` 用 `--pg-dump-connect=socket` 在容器内走本地 socket，
因此密码不会出现在任何命令行参数里；本机没有安装 pg_dump，直接把工具调用放进
数据库容器是该环境的实测方式。生产 Linux 主机可用默认的
`--pg-dump pg_dump --pg-dump-connect=tcp`，密码同样只从环境变量进入子进程。

## 3. 配置与迁移步骤

演练配置复用产品已冻结的 `database` 配置节，没有新增配置格式（无契约变更）：

```json
{
  "version": 1,
  "service": {"name": "kline", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 2,
  "database": {"host": "<redacted>", "port": <dynamic>, "dbname": "tk_test_issue23_pg18_source",
               "user": "kline", "sslmode": "disable"}
}
```

- 源库与目标库各用一份配置。目标库名须为 `tk_test_*`，库名、端点及 PostgreSQL 实例标识须与源库不同。`*-config.diff` 记录脱敏后非目标字段的一致性。
- `sslmode=disable` 只用于一次性隔离测试库；生产按 §5 至少 `require`，
  真机 TLS 属于 NOT VERIFIED。
- 迁移只走产品命令 `kline migrate up`，演练不另写迁移。
  目标库由 pg_restore 建表，不预先跑迁移（`drill` 会先断言目标库为空）。
- 密钥注入只作占位说明：`TRADE_KEEL_DB_PASSWORD` 与 `TRADE_KEEL_BACKUP_KEY`
  由运行环境注入，不落盘、不进配置、不进镜像。

## 4. 演练结果（真实运行）

| 组 | 源库 | 目标库（独立标记） | 结果 | 证据 |
| :--- | :--- | :--- | :--- | :--- |
| pg18 | PostgreSQL 18.7 | PostgreSQL 18.7，`tk_test_issue23_pg18_restore_target` | **PASS**，核对差异 0，源库前后差异 0 | `pg18-report.json`、`pg18-drill.log` |
| pg19 | PostgreSQL 19.0 | PostgreSQL 19.0，`tk_test_issue23_pg19_restore_target` | **PASS**，核对差异 0，源库前后差异 0 | `pg19-report.json`、`pg19-drill.log` |
| cross | PostgreSQL 18.7 | PostgreSQL 19.0，`tk_test_issue23_cross_restore_target` | **PASS**，核对差异 0，源库前后差异 0 | `cross-report.json`、`cross-drill.log` |

每组演练的数据量与耗时（**均为演练小样本，不得当作首版数据量或月度可用性承诺**）：

| 组 | 源库 `pg_database_size` | 备份明文 | 加密产物 | 备份耗时 | 恢复耗时 | 恢复环境 |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| pg18 | 8,287,935 B | 10,853 B | 11,022 B | 129 ms | 62 ms | `darwin/arm64`，Docker 29.8.2，postgres:18 |
| pg19 | 8,280,607 B | 10,855 B | 11,024 B | 92 ms | 69 ms | `darwin/arm64`，Docker 29.8.2，postgres:19 |
| cross | 8,287,935 B | 10,860 B | 11,030 B | 161 ms | 67 ms | `darwin/arm64`，Docker 29.8.2，PG18→PG19 |

每组样本均为：4 个 `(exchange, inst_id, bar)` 分组 × 24 根 K 线 = 96 行，
`collect_task` 覆盖全部 5 个 state 各 1 行，`backfill_cursor` 4 行。
首次发布数据量下的复测方法相同：把同一 `drill` 命令指向首版规模的库，记录
`report.backup` / `report.restore` 的字节数与 `elapsed_ms` 即可。

## 5. 逐条验收对照

### 5.1 可重复备份 + 恢复，加密副本、密钥分离、校验和、恢复前校验、独立目标

- **PASS**。`kline-drill drill` 一条命令完成：逻辑备份（`pg_dump --format=custom`）→
  AES-256-GCM 分块加密（1 MiB/块，每块绑定头部与块序号）→ 生成
  `<name>.tkbk` 与 `<name>.tkbk.sha256` → **先校验产物 SHA-256** → 解密并校验明文
  SHA-256 与认证标签 → `pg_restore --single-transaction --exit-on-error` 到独立目标。
- 密钥只来自 `TRADE_KEEL_BACKUP_KEY`（64 hex 或 32 字节 base64 作为原始密钥；
  其他字符串走 PBKDF2-HMAC-SHA256）。产物只记录**非机密** `key_label` 与派生参数，
  不记录密钥本身；`manifest.json` 也不含密钥。
- 目标隔离由代码强制：目标库名必须 `tk_test_` 前缀、不得等于源库名、
  不得与源库同一端点；目标库必须为空（表数 0）；否则演练直接失败。
- 证据：`pg18-report.json` 的 `checksum_verification.verified=true`、
  `target.independent_target=true`、`pg18-artifact.sha256`、`pg18-manifest.json`。
- 自动化断言：`TestWriteArtifactRoundTrip`、`TestOpenArtifactRejectsWrongKey`、
  `TestOpenArtifactRejectsTamperedAndTruncatedArtifacts`、
  `TestWriteArtifactFileAndVerifyChecksum`、`TestParseKeyMaterialForms`、
  `TestPBKDF2SHA256MatchesPublishedVectors`、`TestValidateIsolation*`、
  `TestToolSpecArgumentsNeverCarryTheSecret`。
- 说明：本仓库不提交加密产物本身（内含样例数据）；证据保留产物命名、
  字节数、SHA-256、校验和 sidecar 与恢复前校验结果。

### 5.2 恢复前后逐项核对（§7 全部四项）并给出一致性断言与差异结果

- **PASS**。`Snapshot` 覆盖：
  1. `schema_migration`：`version` + `name` + `checksum_up` + `checksum_down`；
  2. `candle`：按 `(exchange, inst_id, bar)` 分组的行数 + 抽样时间范围
     （`min(open_time)` / `max(open_time)`，统一转 RFC3339 UTC）；
  3. `collect_task`：各 `state` 行数（pending/running/succeeded/failed/cancelled 全覆盖）；
  4. `backfill_cursor`：`(inst_id, bar, task_id)` 与 `last_confirmed_open_time`。
  对四张表的完整行（含时间戳与 NULL）计算有序 SHA-256。逐项值可对照 `*-source-before.json` 和 `*-target-after.json`。
- 差异结果：`pg18-reconciliation.json` / `pg19-reconciliation.json` /
  `cross-reconciliation.json` 的 `mismatches` 均为空数组；`reconcile` 退出码 0。
- 自动化断言：`TestCompareReportsConsistentSnapshots`、
  `TestCompareDetectsMigrationChecksumDrift`、`TestCompareDetectsMissingAndExtraMigrations`、
  `TestCompareDetectsCandleCountAndRangeDifferences`、
  `TestCompareDetectsTaskStateAndCursorDifferences`、
  `TestCompareDetectsDigestAndMissingRows`、`TestCompareDetectsExtraTargetGroup`，
  以及集成测试 `TestReconcileDetectsTargetDrift`（真实恢复后改动目标行情内容，行数保持一致，演练须因 `table_digest` 差异判失败）。

### 5.3 演练前后证明源库未被覆盖或改变

- **PASS**。演练内部在备份前、恢复后各取一次源库快照并逐项比对
  （`report.source_unchanged.mismatches` 为空）；验收脚本另用
  `kline-drill snapshot` 在演练前后各落一份独立快照，做语义 diff：
  `pg18-source-unchanged.diff`、`pg19-source-unchanged.diff`、
  `cross-source-unchanged.diff` 均为空文件。
- `database_bytes` 是唯一被排除的字段：它是含空闲空间的物理大小，
  autovacuum / 统计信息会使其漂移而不改变任何一行；两份原始快照都保留在本目录，
  可自行复核。其余字段（迁移校验和、分组行数、抽样时间范围、state 计数、
  游标、四张表摘要）逐字节一致。

### 5.4 记录数据量、恢复环境与耗时，供后续复测；不把小样本当首版数据量或月度可用性

- **PASS**。见 §4 表格与 `report.scope_note`。报告同时记录
  `source.database_bytes`、`backup.plaintext_bytes`、`backup.artifact_bytes`、
  `backup.elapsed_ms`、`restore.elapsed_ms`、源/目标 `server_version`、
  运行平台 `host`，以及镜像 digest（`*-environment.txt`）。
- 报告中 `scope_note` 与 `not_verified` 明确写死：这是小样本，不构成首版数据量
  或月度可用性承诺。

### 5.5 日志与验收包不含密码、连接串或真实凭证

- **PASS**。全部凭证只经环境变量注入；证据目录没有任何连接串。
  脱敏器替换已知密钥值、`password=`/`PGPASSWORD=` 赋值、`postgres://` URI 的
  authority、IPv4、`host=` 与 home 路径（`<PASSWORD_*>` / `<redacted>` / `<home>`）。
- 机器校验：`kline-drill scan` 对每组证据分别用 `TRADE_KEEL_DB_PASSWORD` 与
  `TRADE_KEEL_BACKUP_KEY` 扫两遍，结果均为 `0 findings`
  （`pg18-redaction-scan.log`、`pg19-redaction-scan.log`、`cross-redaction-scan.log`）。
- 自动化断言：`TestRedactorReplacesKnownSecretsAndCredentialShapes`、
  `TestRedactorIgnoresShortValues`、`TestRedactorReplacesTheHomeDirectory`；
  集成测试还断言 manifest 不含密码与密钥。

### 5.6 核心逻辑有真实自动化断言；恢复失败或核对不一致 = 演练失败

- **PASS**。`internal/drill` 的单元测试不依赖数据库，随 `go test ./...` 每次都跑；
  `internal/drilltest` 在设置环境变量后对两个真实容器跑完整演练（本包日志即实测输出）。
- 失败即失败：`Run` 的判定只有 pass / fail；恢复命令非零退出、产物校验失败、
  明文摘要不符、目标非空、目标隔离不满足、核对有任一差异，都会让
  `verdict=fail` 且命令退出码非 0。
- 集成测试专门覆盖失败路径：`TestDrillFailsWhenTheRestoreFails`（恢复命令失败）、
  `TestDrillRefusesANonEmptyTarget`（目标已有表）、
  `TestDrillRefusesTheSourceAsTarget`（目标就是源库）、
  `TestReconcileDetectsTargetDrift`（目标数据漂移）。

## 6. 测试摘要

命令：`cd services/kline && go test ./... -count=1`（结果见 `unit-tests.log`）。

| 范围 | 数量 | 说明 |
| :--- | ---: | :--- |
| `internal/drill` 单元测试 | 20 | 加密产物往返/错钥/篡改/截断、校验和 sidecar、PBKDF2 公开向量、密钥形态、脱敏、逐项核对差异、隔离判定、命令行参数不含密钥 |
| `internal/drilltest` 集成测试 | 5 | 两个真实容器的完整演练 + 4 条失败路径 |
| 其余既有包 | 12 个包 | 全部 `ok`，未出现新的失败 |

集成测试的实测输出见 `pg18-integration.log`、`pg19-integration.log`、
`cross-integration.log`。证据脚本以 `go test -tags=drill_integration ./internal/drilltest/ -v -count=1` 运行实库集成，缺少环境即失败。默认 `go test ./...` 运行 20 个演练单元测试及仓库既有测试。

Linux 交叉编译：`linux-cross-build.log`（`GOOS=linux GOARCH=amd64` 编译通过，
**未在 Linux 主机运行**）。

## 7. 已知问题

1. `pg_dump 18.7` 把 `--file=-` 当成字面文件名（会在容器 cwd 写一个叫 `-` 的文件），
   因此工具不带 `--file`，依赖 pg_dump 默认写 stdout；已在 `pgtool.go` 注释说明。
2. 本机没有安装 PostgreSQL 客户端，`pg_dump` / `pg_restore` 只在数据库容器内存在，
   所以证据用 `docker exec` + 本地 socket 调用；生产 Linux 可用默认的 TCP 模式
   （密码仍只走 `PGPASSWORD` 子进程环境）。
3. 内容摘要在内存里对全表做 `string_agg`，首版数据量下可能很重；
   本次只在小样本上验证（见 NOT VERIFIED）。
4. `database_bytes` 会因 autovacuum / 统计信息漂移，不参与源库前后等价判断；
   语义字段（校验和、分组行数与时间范围、state 计数、游标、内容摘要）逐字节一致。
5. 目标必须是**独立实例**（host/port 不同）且库名 `tk_test_*`；同实例换库会被拒绝，
   这是刻意收紧的隔离（`ValidateIsolation`）。
6. 本次没有做备份账号最小权限分离，容器内使用初始化超级用户；
   生产应按 §4 拆分备份/迁移/运行账号（NOT VERIFIED）。

## 8. 本版不做（明确范围外）

- 定时备份调度、保留策略、备份失败告警（§6 的运维侧，本票只做演练与工具）。
- 异地存储上传、"备份与数据不同盘"的实际落地。
- 数据库高可用、多副本、自动故障切换。
- 生产 Compose 文件与部署。
- 备份密钥的 KMS/密钥托管与轮换流程。
- 首版数据量下的性能测量与容量规划。
- K2 实时服务、桌面端、Harness、Cordis 的任何接入（本工具是独立无头二进制）。
- Windows 支持。

## 9. NOT VERIFIED（未验证，缺项不当作通过）

| 项 | 状态 | 原因 |
| :--- | :--- | :--- |
| 首版数据量下的备份/恢复耗时与内存 | 未验证 | 本次只演练 96 行小样本 |
| 月度可用性、RPO、RTO 承诺 | 未验证 | 本票不做可用性承诺 |
| 异地存储、备份与数据不同盘 | 未验证 | 本环境只有单机 Docker |
| 真机 TLS（`sslmode=require` / `verify-ca` / `verify-full`） | 未验证 | 隔离测试库按 §4 允许 `disable` |
| Linux x86_64 实际运行 | 未验证 | 只做了交叉编译 |
| PostgreSQL 18/19 之外的版本 | 未验证 | 只承诺并实测这两个大版本 |
| 生产密钥托管与轮换 | 未验证 | 本次密钥来自运行时环境变量 |
| 备份账号最小权限 | 未验证 | 演练使用容器初始化用户 |

## 10. 复现与门禁

```sh
# 复现三组演练（会创建并清理两个一次性容器，端口由 Docker 分配）
TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> PG_IMAGE=postgres:18 TARGET_IMAGE=postgres:18 \
  LABEL=pg18 ./output/issue-23/run-evidence.sh pg
TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> PG_IMAGE=postgres:19 TARGET_IMAGE=postgres:19 \
  LABEL=pg19 ./output/issue-23/run-evidence.sh pg
TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> PG_IMAGE=postgres:18 TARGET_IMAGE=postgres:19 \
  LABEL=cross ./output/issue-23/run-evidence.sh pg

# 门禁
cd services/kline
go build ./...
go test ./... -count=1
gofmt -l .        # 必须无输出
go vet ./...
cd ../..
git diff --check ae4523df..HEAD   # 退出码 0
```

演练判定为 **PASS** 的硬条件：产物校验和一致、明文摘要一致、恢复命令退出 0、
目标库为空且被标记为独立目标、§7 四项核对差异为空、源库前后差异为空。
任一不满足即 `verdict=fail`、命令退出码非 0，本包不得被引用为通过。
