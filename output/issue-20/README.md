# #20 本机 SQLite 状态与崩溃恢复 — 交付说明与取证

> 票号：#20（REQ-T1-05）　实施：`apps/desktop/**`（FrontendBot）
> 契约：`docs/architecture/t2-execution-contract.md` §8「与 #20 的边界」
> 取证重跑：`cd apps/desktop && node scripts/evidence-sqlite.mjs`

## 1. 结论摘要

- 本机状态层落在 `apps/desktop/src/storage/`，**只在主进程打开**；渲染进程与 preload 里既没有
  文件能力，也拿不到数据库路径（`npm run scan:storage` 静态扫描锁定）。
- 迁移来源**唯一**：`apps/desktop/src/storage/migrations.ts` 内嵌 Up/Down；
  `schema_migrations` 全库**一张表**，由 `apps/desktop/src/storage/migrator.ts` 创建与维护。
  仓库里没有第二套迁移目录、没有外部 `.sql` 迁移文件。
- 交付 4 张最小表：`app_config`、`short_cache`、`order_intents`、`audit_events`。
  `order_intents` / `audit_events` 是**最小列集合**，T2 后续迁移**只加列**。
- **不实现**成交、持仓、保护、交易账户同步；`order_intents` / `audit_events` 只用测试数据，
  不触发任何下单。

## 2. 数据库位置与打开参数

| 项 | 值 |
| --- | --- |
| 文件 | 用户数据目录下**单文件** `trade-keel.sqlite3` |
| 用户数据目录 | Electron `app.getPath('userData')`（macOS 上是 `~/Library/Application Support/TradeKeel`） |
| 路径覆盖 | 环境变量 `TRADEKEEL_SQLITE_PATH`（测试与取证用） |
| `journal_mode` | `WAL`（持久化在库文件头；实测文件头读写版本字节 = 2） |
| `foreign_keys` | `ON`（SQLite 默认关闭，这里显式打开） |
| `busy_timeout` | `5000` ms |
| `synchronous` | `FULL`（提交即 fsync；最保守口径，牺牲一点写吞吐） |
| 打开位置 | 只在主进程（`src/services/local-database.ts` → `src/main/index.ts`） |

**为什么用内置 `node:sqlite` 而不是 `better-sqlite3`**：`node:sqlite` 是 Node / Electron 自带模块，
**不需要原生编译、不需要 `electron-rebuild`**，`electron-builder` 直接把 `dist/**` 打进 `.app` 即可。
本票已实测打包后的 `.app` 能加载并打开数据库（见 `09-app-smoke-detail.log`）。
代价：`node:sqlite` 在 Node 里仍标记为 experimental（会打 `ExperimentalWarning`；
打包后的 Electron 应用实测**不输出**该警告）。

## 3. Schema 版本与表

### 3.1 版本表 `schema_migrations`（全库唯一）

```sql
CREATE TABLE schema_migrations (
  version       INTEGER NOT NULL PRIMARY KEY,
  name          TEXT NOT NULL,
  checksum_up   TEXT NOT NULL,
  checksum_down TEXT NOT NULL,
  applied_at    TEXT NOT NULL
) STRICT
```

当前版本：**2**（迁移清单见 `apps/desktop/src/storage/migrations.ts`）。

| version | name | 内容 |
| --- | --- | --- |
| 1 | `001_local_config_cache` | `app_config`、`short_cache` + 索引 |
| 2 | `002_execution_intent_tables` | `order_intents`、`audit_events` + 索引 + 追加写触发器 |

`checksum_up` / `checksum_down` 是该版本 SQL 文本的 SHA-256（十六进制，64 字符）。
**改动已发布版本的 SQL 就等于改动校验和**，runner 会拒绝继续（`storage_checksum_drift`）。

### 3.2 业务表（最小集合）

```sql
CREATE TABLE app_config (
  key        TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE short_cache (
  key        TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

CREATE TABLE order_intents (
  mode             TEXT NOT NULL,
  account_id       TEXT NOT NULL,
  client_intent_id TEXT NOT NULL,
  state            TEXT NOT NULL,
  payload          TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, client_intent_id)
) STRICT;

CREATE TABLE audit_events (
  mode         TEXT NOT NULL,
  account_id   TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  occurred_at  TEXT NOT NULL,
  actor        TEXT NOT NULL,
  action       TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  request_id   TEXT NOT NULL,
  before_state TEXT,
  after_state  TEXT,
  reason_code  TEXT,
  payload      TEXT,
  PRIMARY KEY (mode, account_id, event_id)
) STRICT;
```

列类型口径（契约 §8）：金额、价格、数量、费率一律 `TEXT` 十进制；时间一律 RFC3339 UTC 文本。
表用 `STRICT` 约束，杜绝 REAL 混进金额列。

### 3.3 索引与依据

| 索引 | 依据（谁会查） |
| --- | --- |
| `idx_short_cache_expires_at (expires_at)` | `purge_expired_short_cache`：`DELETE ... WHERE expires_at <= ?` 按时间扫描，避免全表扫 |
| `idx_order_intents_state (mode, account_id, state, updated_at)` | 「该模式下仍需推进的意图」列表：命中前 3 列等值 + 第 4 列倒序 |
| `idx_order_intents_updated_at (mode, account_id, updated_at)` | 「最近意图」列表：前 2 列等值 + 第 3 列倒序 |
| `idx_audit_events_occurred_at (mode, account_id, occurred_at)` | 审计时间线：前 2 列等值 + 第 3 列倒序 |
| `idx_audit_events_entity (mode, account_id, entity_type, entity_id)` | 按实体回溯历史：4 列全等值 |
| `idx_audit_events_request_id (mode, account_id, request_id)` | 按请求标识关联：3 列全等值 |

主键自带隐式唯一索引（`sqlite_autoindex_*`），未额外重复建索引。

### 3.4 追加写保证

`audit_events` 上建了两个触发器，UPDATE / DELETE 直接被数据库层拒绝：

```sql
CREATE TRIGGER trg_audit_events_no_update BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
CREATE TRIGGER trg_audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
```

## 4. 迁移 / 回滚命令

迁移 CLI 是唯一迁移 runner 的命令行出口（`apps/desktop/scripts/sqlite-migrate.mjs`）。

```zsh
cd apps/desktop

npm run migrate -- up   --db <path>                        # 升到最高版本
npm run migrate -- down --to <version> --db <path>          # 回滚到指定版本（含该版本）
npm run migrate -- down --to <version> --db <path> --force  # 回滚并丢弃数据
npm run migrate -- status --db <path>                       # 查看版本 / 记账 / 校验和
```

数据库路径取自 `--db`，其次是环境变量 `TRADEKEEL_SQLITE_PATH`；两者都没有时退出 `2`。

退出码：

| 码 | 含义 |
| --- | --- |
| `0` | 成功（含 `already up to date` / `already at version <n>` 幂等 no-op） |
| `1` | 拒绝执行：校验和漂移 / 库版本超前 / 版本不认识 / 迁移失败 / `down` 有数据未带 `--force` |
| `2` | 用法错误：未知子命令、缺 `--to`、`--to` 非法、缺数据库路径 |

硬性语义：

- 库版本高于本 runner 认识的最高版本 → `storage_version_ahead`，**拒绝继续**；
- 库里有本 runner 不认识的版本 → `storage_unknown_version`，**拒绝继续**；
- 已应用版本的校验和与当前代码不一致 → `storage_checksum_drift`，**拒绝继续，不覆盖旧库**；
- 某个版本 DDL 失败 → 该版本事务回滚，`storage_migration_failed`，**不留下半截 schema**。

## 5. 事务边界

- 写事务：`BEGIN IMMEDIATE`（立刻拿写锁，避免锁升级时的写写死锁）。
- 多步写入必须在**同一个**事务里；异常时整体 `ROLLBACK`。
- 嵌套事务被拒绝（`storage_nested_transaction`）。
- 读事务：`BEGIN DEFERRED`。
- 每个迁移版本的 Up / Down 在**自己的单事务**里执行：DDL 与 `schema_migrations` 记账同生共死。

## 6. 崩溃恢复边界

### 已验证（进程级 `SIGKILL`）

| 场景 | 期望 | 实测 |
| --- | --- | --- |
| 写入**已提交**后 `SIGKILL` | 重开库后该事务**全部可见** | `06-crash-recovery.log` 场景 A |
| `BEGIN IMMEDIATE` 后**未提交**就 `SIGKILL` | 重开库后该事务**不可见**（被回滚） | `06-crash-recovery.log` 场景 B |
| 崩溃瞬间 WAL 边车文件仍在 | 重开库能正确恢复 | `wal_sidecar_exists_after_kill: true` |
| 崩溃后残留写锁 | 不挡住后续写入 | `test/sqlite-crash.test.mjs`「未提交事务的写锁在重开后已释放」 |
| 多进程并发写 | 全部行都在，不丢写 | `07-concurrency.log`：4 进程 × 8 事务 = 32 行，丢失 0 |

### 未验证（明确不宣称）

- **真实断电 / 掉电**：`synchronous=FULL` 把提交 fsync 到 WAL，理论上可覆盖，但没有在真实断电、
  磁盘写缓存未落盘的机器上实测过。
- **磁盘满**：写失败（`SQLITE_FULL`）时的回滚路径没有构造过。
- **文件系统损坏 / APFS 损坏 / 换文件系统**：没有 WAL 边车文件损坏或库文件截断的恢复演练。
- **内核崩溃 / panic**：只覆盖到用户态 `SIGKILL`。
- **Intel macOS / Linux / Windows**：只在 macOS Apple Silicon（arm64）+ Electron 45.6.1 + Node 24.11.1 实测。
- **写吞吐与写放大**：`synchronous=FULL` 是最保守口径，没有做基准；长时间高频写入的表现未评估。

## 7. 敏感值防线

凭证、代理认证原值、模型凭证**一律不入库**。三道互相独立的防线：

1. **键名拦截**：`app_config` 的键名命中凭证形态（`api_key` / `secret` / `token` / `password` /
   `credential` / `proxy_auth` / `model_key` …）直接拒绝，错误码 `storage_sensitive_key_rejected`。
2. **值拦截**：值里出现**已登记**的敏感值（`registerSecretValue`，与 `host/redact.ts` 共用同一份登记表）
   直接拒绝，错误码 `storage_sensitive_value_rejected`。订单意图载荷、审计事件载荷同样受检。
3. **事后字节扫描**：`scanDatabaseForSecrets` 扫主库 + `-wal` + `-shm` 三个文件的字节，
   正常情况必须 0 命中。

顺序保证：**先判定，后执行 SQL**。被拒绝的值既没进主库，也没进 WAL。
错误消息与日志里都**不出现**被拒绝的值（错误里只回显键名、作用域与计数）。

合成标记 `TK_TEST_SECRET_MARKER` 只用于验证这条链路，**绝不代表真实凭证**。
实测结果见 `08-secret-scan.log`。

## 8. 证据文件清单

| 文件 | 内容 |
| --- | --- |
| `00-environment.txt` | 平台 / Node / Electron / SQLite 版本 |
| `01-typecheck.log` | `npm run typecheck` 的命令、退出码、输出 |
| `02-build.log` | `npm run build` |
| `03-test.log` | `npm test`（含 `node --test` 的用例计数与两次静态扫描） |
| `04-scan-storage.log` | `npm run scan:storage` |
| `05-migrate-cli.log` | 迁移 CLI 的 10 个场景（空库 status / up / 幂等 / down / 非法目标 / 缺路径 …） |
| `05b-schema-objects.txt` | 从库里读出的迁移版本表与全部 table / index / trigger |
| `06-crash-recovery.log` | `SIGKILL` 两个场景的子进程退出信号与重开库后的可见性 |
| `07-concurrency.log` | 4 进程并发写的行数与丢失数 |
| `08-secret-scan.log` | 合成标记的写入尝试、错误路径、日志路径、库字节扫描 |
| `09-build-app.log` | `npm run build:app`（打包未签名 `.app`） |
| `09-app-smoke.log` | 打包 `.app` 的冒烟命令与退出码 |
| `09-app-smoke-detail.log` | 冒烟全过程日志 + 库文件检查结果（`walHeader` / `schemaVersion` / `tableCount`） |
| `10-summary.txt` | 每一步的命令、实际退出码、预期退出码与总判定 |
| `sha256.txt` | 全部产物的 SHA-256 |

## 9. 自动化测试覆盖

`apps/desktop/test/sqlite-storage.test.mjs`（21 项）与 `apps/desktop/test/sqlite-crash.test.mjs`（4 项）：

| 验收点 | 用例 |
| --- | --- |
| 建库 / 重开读回 | 「建库：打开即建表 + WAL 生效 + 重开后数据可读回」 |
| 打开参数 | 「打开参数：journal_mode=WAL、foreign_keys=ON、busy_timeout=5000、synchronous=FULL」 |
| Up / Down | 「迁移：schema_migrations 记账完整，up 幂等」「迁移：down 可回退到指定版本」「down 目标非法」 |
| 未知更高版本拒绝 | 「迁移：库里版本高于本 runner 认识的最高版本时拒绝继续」 |
| 未知版本拒绝 | 「迁移：库里存在本 runner 不认识的版本时拒绝继续」 |
| checksum 漂移拒绝 | 「迁移：已应用版本的校验和漂移时拒绝继续，不静默覆盖旧库」 |
| 迁移失败回滚 | 「迁移：某个版本 DDL 失败时该版本事务回滚并报错，不留下半截 schema」 |
| 事务原子性 | 「事务：多步写入在单事务里整体生效，中途抛错整体回滚」「嵌套事务被拒绝」 |
| kill -9 恢复 | 「崩溃恢复：SIGKILL 后已提交事务可见」「SIGKILL 后未提交事务不可见」「未提交事务的写锁在重开后已释放」 |
| 并发写 | 「并发写：多进程同时写，全部行都在且不丢写」 |
| 敏感标记不泄露 | 「敏感值：凭证类键名与已登记敏感值都拒绝入库，DB 字节里查无此值」 |
| 短缓存过期语义 | 「短缓存：到期即不可见，清理只删过期行」「TTL 非法时拒绝写入」 |

## 10. 与 T2 的边界

- 本票交付数据库打开、WAL、事务边界、**唯一**迁移 runner 与 `schema_migrations` 表，
  以及 `app_config` / `short_cache` / `order_intents` / `audit_events` 四张表。
- T2 后续迁移**只给 `order_intents` / `audit_events` 加列**，不改这两张表既有列名与语义；
  其余 8 张业务表（`trading_accounts`、`orders`、`fills`、`positions`、`protections`、
  `exit_plans`、`ledger_entries`、`risk_state`）由 T2 增量迁移创建。
- **不得**另建迁移目录、**不得**另建第二张 `schema_migrations`、**不得**重复 `CREATE TABLE`
  已由本票创建的表。`npm run scan:storage` 会在 CI 里把这条锁死。
- 本地状态**不是交易所权威**：恢复后不据此开新风险（本票也不实现任何开仓逻辑）。

## 11. 未在本票解决、留给后续的项

- T2 迁移若要加列，只能用 `ALTER TABLE ... ADD COLUMN`；`STRICT` 表允许追加 `TEXT` 列。
- `account_id` 形态当前强制 `acct_<字母数字下划线连字符>`（契约 §3 的 `acct_...` 字面量）。
  T2 若要别的形态，必须先改契约文档，再改 `apps/desktop/src/storage/sensitive.ts` 里的常量。
- 意图状态机、风险预算、停机锁、幂等提交策略属于 T2 领域逻辑，本票只提供存储原语。
- 备份 / 导出 / 迁移到别的机器的运维流程未做。

