# #58 配置与迁移证据

## 1. 迁移 v6 `006_auto_open_owner`

`apps/desktop/src/storage/migrations.ts` 追加（v1–v5 未动）：

```sql
CREATE TABLE auto_open_owner (
  mode       TEXT NOT NULL,
  account_id TEXT NOT NULL,
  owner      TEXT NOT NULL CHECK (owner IN ('none', 'strategy_a', 'strategy_b')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT
```

- **Up**：只建表，不写默认行。缺行时 `AutoOpenOwnerStore.resolve()` 固定返回 `strategy_a`（兼容缺省，A 是当前唯一已接线的自动开仓路径）。
- **Down**：沿用 v4/v5 守卫表模式——`_auto_open_owner_down_guard` 在表内任意行时使 CHECK 失败，整版本事务回滚报错，不静默丢用户选择；空表可正常回滚，回滚后可再次 Up。
- `LATEST_SCHEMA_VERSION` 由 5 升至 6（由 `MIGRATIONS.reduce` 自动推导）。

## 2. 表数量口径

- 迁移测试断言：**13 张 = 12 业务表 + `schema_migrations`**（含本票新增的 `auto_open_owner`）。
- `docs/architecture/t2-execution-contract.md` §8 表清单已增 `auto_open_owner`，表数量由「12 张（11 业务 + schema_migrations）」更正为「13 张（12 业务 + schema_migrations，含 `instrument_authorizations` 与 `auto_open_owner`）」；§9 `rule_trace` 处同步为 13。

## 3. 迁移测试结果（`apps/desktop/test/trade-migration.test.mjs`，全部通过）

| 用例 | 断言 |
| :--- | :--- |
| `#58 v6：auto_open_owner 为 STRICT，主键、外键与 owner CHECK 正确` | `sqlite_master` 确认 STRICT 表；`PRAGMA table_info` 主键为 `(mode, account_id)`；非法 owner 插入被 CHECK 拒绝；不存在账户插入被外键拒绝；Up 后表内 0 行 |
| `#58 v6 Down：有任意行时整版本回滚报错且库不变；空表可回滚并重升` | 写入一行后 `migrateDown(6)` 抛错且表仍在、行仍在；清空后 Down 成功；再次 Up 成功 |
| `#58 隔离：两个账户的 owner 读写不串，跨作用域访问抛 trade_scope_violation` | 账户 A 设 `strategy_b`、账户 B 解析仍 `strategy_a`；`assertScope` 跨域抛 `trade_scope_violation` |

Down 版本列表已由 `[5, 4, 3]` 更新为 `[6, 5, 4]`，其余既有迁移用例期望未改。

## 4. 监听端口

**N/A**：本票不新增、不修改任何监听服务。`services/kline` 是 CLI/collector，无 HTTP 监听；交易桌面端本票无新增网络入口（仅本地 SQLite 与注入的 `SandboxExecutor.submit_local`），因此不存在需要动态配置端口的新服务。

## 5. 环境变量 / 配置项

本票未新增配置项：所有者选择通过 `auto_open_owner` 表（`AutoOpenOwnerStore`）持久化，不走环境变量；B 的桶映射 `swing` 是契约口径，不新增策略参数，不触发 owner 参数冻结门。
