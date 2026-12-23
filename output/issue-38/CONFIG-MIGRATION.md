# v7 迁移与配置口径（#38）

## 表数量口径

- 迁移前：13 张 = 12 张业务表 + `schema_migrations`。
- 迁移后：14 张 = 13 张业务表 + `schema_migrations`（新增 `time_gate_config`）。
- `LATEST_SCHEMA_VERSION` 由 `6` 变为 `7`。
- `docs/architecture/t2-execution-contract.md` §8 表清单与数量、§12 快照字段已同步；§10 对「§8 表数量」的引用同步为 14。
- 计数断言：`trade-migration.test.mjs` 中 `LATEST_SCHEMA_VERSION === 7`、业务表集合含 `time_gate_config`、总数为 14、`revertedVersions` 为 `[7, 6, 5, 4]`。

## v7 Up（`007_time_gate_config`）

```sql
CREATE TABLE time_gate_config (
  mode       TEXT NOT NULL,
  account_id TEXT NOT NULL,
  enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT
```

- 只建表、不写默认行：**缺行 = 默认启用**，只持久化显式变更。
- `STRICT`；主键 `(mode, account_id)`；外键指向 `trading_accounts`；`enabled` 仅 `0/1`。
- 未改 v1–v6 任何迁移。

## v7 Down（有行守卫）

```sql
CREATE TABLE _time_gate_config_down_guard (
  has_rows INTEGER NOT NULL CHECK (has_rows = 0)
) STRICT;
INSERT INTO _time_gate_config_down_guard
SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END FROM time_gate_config;
DROP TABLE _time_gate_config_down_guard;
DROP TABLE time_gate_config;
```

- 表内任意一行即触发 CHECK 失败，整版本事务回滚并报 `storage_migration_failed`，库与数据不变：不静默丢用户选择。
- 空表可回滚并重新升级。

## 隔离测试

`trade-migration.test.mjs` 新增三项（均实跑通过）：

1. `#38 v7：time_gate_config 为 STRICT，主键 (mode, account_id)、外键与 enabled CHECK 正确`
2. `#38 v7 Down：有任意行时整版本回滚报错且库不变；空表可回滚并重升`
3. `#38 v7 隔离：两个账户的开关读写不串，跨作用域访问抛 trade_scope_violation`

运行证据：`npm test` 807/807 全绿；基线与本票前后用例数见 `TEST-RESULTS.md`。

## 端口 N/A 理由

- 交易桌面端为 Electron 主进程内嵌 SQLite（`SqliteDriver` + WAL），不监听任何本地/远程端口。
- 本票只增加表与读写 API，未新增 HTTP/WS 服务或 IPC 通道；因此不存在动态端口或端口隔离要求。
- 测试与迁移验证均使用 `mkdtempSync` 临时文件库，结束后删除；无固定端口、无共享数据库。

## 审计与幂等

- `TimeGateSettings.setEnabled` 在单写事务内完成：作用域校验 → `request_id` 幂等（同请求同结果成功；不同结果 `trade_duplicate_id`）→ 读前值 → 写表 → `TradeRepository.appendAuditEvent`。
- 审计字段：`action='config.change'`、`entity_type='time_gate'`、`entity_id='time_gate'`、`before/after={"enabled":…}`、`reason_code=null`、`payload={source, observed_at, sync_healthy, offset_ms}`。
- 任一步失败整事务回滚（用例内注入 SQL 失败验证状态与审计均不变）；不直写 `audit_events` SQL。
