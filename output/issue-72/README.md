# Issue #72 — 实盘托管配置（REQ-T8-02）实现证据

## 基线

- 基线提交：`dd7bc4ed23f68ec671d6a358a2354d8121716608`（origin/main）
- 分支：`zengyufei/trade-keel-72-managed-config`
- 实现契约：`docs/architecture/issue-72-implementation-contract.md` v1.2
  - 235 行 / 29824 字节
  - sha256 `4b224dd45c554a476d802e764a9ec4090fdc6f6874b702885deaf976dc6ad28d`
  - 工作树内该文件与基线一致（`docs` 树对象 `d57e3578ce8cc098a669e65ccafb710b0f20eec5`，HEAD 与基线相同）

## 改动清单

新增：

- `apps/desktop/src/trade/managed-config.ts` — 纯校验 / 规范化 / 完整性判定（MC-03）
- `apps/desktop/src/trade/managed-config-store.ts` — 作用域绑定的两表存储（MC-01/02/05/06/07/08/09）
- `apps/desktop/src/main/managed-config-service.ts` — 主进程编排：sha256 摘要、审计、脱敏、事务
- `apps/desktop/test/trade-issue-72-managed-config.test.mjs` — MC-01…MC-12 共 17 条测试

追加（只加不改）：

- `apps/desktop/src/storage/migrations.ts` — 仅在 v7 之后追加 v8 `008_managed_live_config`；v1–v7 字节不变
- `apps/desktop/src/trade/index.ts` — 仅追加新模块导出

已授权机械改动（契约 v1.2 §5，仅版本号 / 列表 / 名称 / 标题）：

- `apps/desktop/test/trade-migration.test.mjs`
- `apps/desktop/test/trade-audit-request-id-kind.test.mjs`

## 门禁结果（无网络沙箱，真实退出码）

所有命令均在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行，原始日志见 `logs/`。

| 门禁 | 退出码 | 日志 |
| --- | --- | --- |
| build | 0 | `logs/build.log` |
| typecheck | 0 | `logs/typecheck.log` |
| test | 0 | `logs/test.log` |
| scan:ipc | 0 | `logs/scan_ipc.log` |
| scan:storage | 0 | `logs/scan_storage.log` |
| scan:trade | 0 | `logs/scan_trade.log` |
| scan:credential | 0 | `logs/scan_credential.log` |
| scan:live | 0 | `logs/scan_live.log` |
| scan:safety | 0 | `logs/scan_safety.log` |
| scan:compat | 0 | `logs/scan_compat.log` |
| scan:health | 0 | `logs/scan_health.log` |
| evidence:marker | 0 | `logs/evidence_marker.log` |
| drill:live-health | 0 | `logs/drill_live-health.log` |
| drill:live-safety | 0 | `logs/drill_live-safety.log` |
| scan:recovery | 0 | `logs/scan_recovery.log` |
| drill:recovery | 0 | `logs/drill_recovery.log` |

`npm test` 实测：tests 1203 / pass 1203 / fail 0 / skipped 0（基线 `1ce76b01` 为 1194，R-72-1 共新增 9 条：4 条负向守卫 + 5 条正重放/双连接；首切片 1177 + 17）。
`npm test` 自身内含 build + `node --test test/*.test.mjs` + scan:ipc + scan:storage + scan:trade。

## R-72-1 补充守卫（ArchBot 裁定 msg_347fbc04d93f）

确认类入口（`confirm` / `revoke` / `consume`）在做任何动作前，先按同一 `request_id` 查 `managed_config_confirmation` 审计并解析 `payload.kind`：

- 已有行且 `kind ≠ 本次操作 kind` → 抛 `trade_duplicate_id`，零写、不删确认行、不写审计。
- `confirm` 同 kind 重放：确认行存在且 `request_id` 匹配 → 返回原 event 与该行 `config_digest`（有效期口径取该行）；行已被配置写入删除或被后续确认覆盖 → `trade_duplicate_id`。
- `revoke` 同 kind 重放：确认行不存在 → 返回原结果；之后又有新确认 → `trade_duplicate_id`，不删除新行。
- `consume` 同 kind 重放：返回 `ok:false` + `managed_confirmation_unavailable`，零新增审计（不抛，沿用偏差 3）。
  - 正重放旁证：`consumed_at` 保持首次消费值，消费审计仍 1 条；消费成功后同 `request_id` 反向调 `confirm` → `trade_duplicate_id`、零写，确认行仍属首次 confirm 的 `request_id`。
  - 双连接旁证：两条独立 `SqliteDriver` 连同一 SQLite 文件、两个不同 `request_id` 交叉 `consume`，恰一个 `ok:true`、恰一条消费审计；两连接读到的 `consumed_at` / `consumed_request_id` 一致，无半写状态。
- `setConfig` 判重不变。

九例（4 条负向守卫 + 5 条正重放/双连接）见 `assertion-matrix.md` 的 R-72-1 行；属 MC 之外的补充守卫，不改变 MC-01…MC-12 语义。ReviewBot 非阻断项 3（静态 DML 守卫的表名/关键字拆行边界）仅记录，本次不补守卫规则。

## 未核实项

- 各门禁耗时未单独计时（同一循环内顺序执行，未记录时间戳）。
- 未做真实 Electron 启动 / 实盘环境运行；本切片不含该验收要求。

## 已声明偏差

1. **`trade-migration.test.mjs` 第 238 行**（`revertedVersions [7,6,5,4] → [8,7,6,5,4]`）：属 v1.2 §5 授权的同类机械改动（版本列表），但未逐行列入契约枚举。按同类机械改动处理并在此单列声明。
2. **撤销（revoked）语义**：`revoke` 删除确认行后，行缺失本身无法区分「撤销过」与「从未确认」。实现改为读最近一条 `managed_config_confirmation` 审计的 `payload.kind`：`managed_confirmation_revoke` → `revoked`，否则 `missing`。两者都 fail-closed，仅对外原因码不同。**已知上限**：`latestConfirmationKind` 走 `listAuditEvents(limit:1000)`（时间升序），只取窗口内末条；确认类审计累计超过 1000 条时可能读不到真正的最新 kind，`confirmation_reason` 退化为 `missing`——仍 fail-closed，不影响有效性判定。
3. **`consume` 的 request_id 重放口径**：首次消费执行带 `consumed_at IS NULL` 的原子 UPDATE（保证 MC-08 唯一赢家），不按 request_id 返回首次结果；同 `request_id` 重放经 kind 守卫返回 `managed_confirmation_unavailable`（零新增审计）。`setConfig` / `confirm` / `revoke` 保持 request_id 幂等（含同 kind 正重放）。
