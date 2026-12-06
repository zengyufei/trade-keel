# K1 生产 PostgreSQL 部署（Docker Compose）与备份恢复

> **状态**：契约草案（对应 #12），docs-only。本文件只冻结部署与备份的**方案要点与验收口径**，不创建 `deploy/` 文件、不部署任何生产库，也不构成 HA 承诺。
>
> **已确认**：Linux 生产默认用 Docker Compose 部署 PostgreSQL，Kline 二进制仍原生运行（不在容器内）。

## 1. 范围与平台

- **已确认**：PostgreSQL 由 Compose 管理，Kline 服务（`services/kline/`）以原生二进制运行，通过 `database` 配置节连接。
- **已确认**：数据库主版本只支持 **18 与 19**（PGDG 官方镜像），其它主版本不承诺。
- **已确认**：本机/单实例部署，不做多副本、自动故障切换或读写分离；不得把本文当作 HA 方案。
- **待验证假设**：生产宿主为 x86_64 Linux；其它 CPU 架构需在部署前各自验证镜像与数据目录权限。

## 2. Compose 定义要点

| 要点 | 冻结要求 |
| :--- | :--- |
| 镜像 | 使用 PG 18/19 官方镜像，**按 digest pin**（示例见 §3），不用 `latest` 或浮动大版本 tag |
| 数据卷 | 命名卷（named volume），底层落**持久 SSD** 路径；禁止把数据目录挂在容器可写层或临时文件系统上 |
| 监听地址 | 仅绑定 `127.0.0.1` 或可信私网地址；不得默认 `0.0.0.0`。端口映射写成 `127.0.0.1:<host_port>:5432` |
| 健康检查 | 用 `pg_isready` 做 `healthcheck`，设置 `interval`/`timeout`/`retries`/`start_period`；`depends_on` 使用 `condition: service_healthy` |
| 重启策略 | `restart: unless-stopped`，避免崩溃后静默停机 |
| 资源限制 | 设置 `mem_limit`（及必要的 `cpus`），防止数据库吃满宿主内存导致 OOM |
| 日志轮转 | 设置 `logging.options.max-size`/`max-file`，避免日志无限增长 |
| 密码来源 | 密码只从环境变量或 Compose secret 文件读取，**不写进 compose 文件、JSON 配置、日志或仓库** |
| 时区/编码 | 显式设定 `TZ` 与 UTF8 编码，避免与 Kline 的 RFC3339 UTC 口径混淆 |

## 3. 占位 compose 片段

以下为**占位骨架**，`<...>` 处由部署方填入，不得直接复制上线：

```yaml
services:
  postgres:
    image: postgres:18@sha256:<digest>
    restart: unless-stopped
    ports:
      - "127.0.0.1:<host_port>:5432"
    environment:
      POSTGRES_DB: <db_name>
      POSTGRES_USER: <superuser_or_bootstrap>
      POSTGRES_INITDB_ARGS: "--encoding=UTF8"
      TZ: UTC
    env_file:
      - <path_to_db_password_secret>      # 只读 secret 文件，权限 0600
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U <db_user> -d <db_name>"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 30s
    mem_limit: <e.g. 4g>
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "5"

volumes:
  pgdata:
    driver: local
```

- `<digest>` 必须是实际拉取并核对过的镜像 digest；证据里记录 digest，不记浮动 tag。
- `POSTGRES_USER` 仅用于初始化；业务连接不得使用它，见 §4。

## 4. 账号与权限分离

- **Kline 专用最小权限账号**：只对 `candle`、`collect_task`、`backfill_cursor`、`schema_migration` 授予运行所需权限（读/写/更新/序列），不给 `SUPERUSER`、不建库、不改角色。
- **迁移账号**（若与运行账号分离）：具备 DDL 权限，用于 `migrate up|down`；迁移完成后运行账号仍保持最小权限。
- **备份账号**：具备读取全部业务表与复制所需的最小权限，只用于备份与恢复校验。
- 若 owner 决定不分离账号，必须在证据中写明「单账号」及其风险，而不是默认视为已分离。

## 5. TLS 与 `sslmode`

- **已确认**：生产连接至少 `sslmode=require`；涉及可信证书校验时用 `verify-ca`/`verify-full`。
- `disable` 只允许用于隔离测试库，不得出现在生产配置中。
- 证书/私钥只从部署方管理的文件读取，不入仓库；证据里对路径与主机名脱敏。
- **待验证假设**：`require`/`verify-ca`/`verify-full` 需在真实 TLS 端点各跑一遍；仅单元测试覆盖不算验证。

## 6. 备份

- **频率**：每日至少一次逻辑备份（如 `pg_dump`），保留策略由 owner 决定并写入部署记录。
- **加密**：备份文件在离开数据库主机前加密，密钥与备份分离保管。
- **异地**：备份上传到异地存储；**备份与数据不得同盘**。
- **完整性**：备份产物记录校验和，恢复前先校验。
- **边界**：备份任务失败必须可观测（告警或明确日志），不得静默跳过。

## 7. 恢复演练（到独立库）

恢复必须演练到**独立库/独立实例**，不得在原库上验证：

1. 在独立目标库执行恢复，记录耗时与产物校验和。
2. 核对 `schema_migration` 的版本与 `checksum_up`/`checksum_down` 与源库一致。
3. 核对 `candle` 行数（至少按 `(exchange, inst_id, bar)` 分组的行数与抽样时间范围）、`collect_task` 各 `state` 计数、`backfill_cursor` 游标位置。
4. 确认**源库在备份前后行数与关键校验值不变**，证明备份过程未改动生产数据。
- 恢复失败或核对不一致即视为演练失败，必须记录原因，不得降级为「部分通过」。

## 8. 验收包与证据边界

- 交付包含：填充后的 compose 定义（脱敏）、`sslmode` 取值与验证方式、备份与恢复脚本的**命令与输出**、恢复核对结果。
- 证据落 `output/issue-12/`，主机名、IP、路径、密码一律脱敏（`<home>`、`<redacted>`、`<PASSWORD_*>`）。
- 未实际执行的项（如其它架构、真机 TLS、异地存储）必须标「未验证」，不得写成已通过。

## 9. 本文件不包含

- 不创建 `deploy/` 下的 compose 文件或备份自动化脚本（另开 issue）。
- 不部署、不迁移任何生产库。
- 不承诺高可用、多副本或自动故障切换。
- 不改动 Kline 二进制与 `database` 配置契约（见 `k1-cli-and-config.md`）。
