# #224 交付说明：托管启停入口与状态机（契约 v1.1）

> 契约：`docs/architecture/issue-224-implementation-contract.md` **v1.1**（337 行 / 31125 字节 /
> sha256 `f966325fef635332e6f168ad3798fd44e0141d2f34b56cd3ae8c1c70a1058637`，实测核对）。
> 返工基线：`3764469cbde8ad9ab1b91b575f718715b4aa31c3`（origin/main，契约 v1.1 入档 merge），
> 已以 merge commit 合入本分支；切片起点 `09fd3a9…` 为其祖先。
> 分支 `zengyufei/trade-keel-224-managed-hosting`；不推送、不建 PR、不合并到 main。

## 1. 交付内容

| 文件 | 说明 |
| :--- | :--- |
| `apps/desktop/src/trade/managed-hosting.ts` | 五态常量、9 转换表、`nextManagedHostingState`；零 IO、零 import |
| `apps/desktop/src/main/managed-hosting-service.ts` | `enable`（同步）/`disable`/`estop`/`halt`（async）/`resume`（同步）；自写转换审计 |
| `apps/desktop/src/trade/index.ts` | 仅追加状态机导出，未改既有行 |
| `apps/desktop/test/trade-issue-224-managed-hosting.test.mjs` | 30 条断言（ST 6 / EN 10 / HL 9 / AU 5），本地临时 SQLite + 测试替身 |
| `output/issue-224/` | 本文件、`assertion-matrix.md`、`audit-hooks.md`、`logs/` |

白名单外文件零改动（§9 禁止路径 `git diff M..HEAD` 为空，M=`3764469`）。

## 2. 关键口径（v1.1）

- 状态唯一、进程内（重启默认 `disabled`，A1）；非法转换返回 `managed_hosting_state_conflict`，
  状态不变、零写、不调 #74。
- `enable` 校验顺序固定：①配置完整性（`managed_config_incomplete`）→ ②二次确认
  （`consumed` 一律 `managed_confirmation_unavailable`，任何状态一致；`missing/expired/
  digest_mismatch/revoked` → `managed_confirmation_invalid`）→ ③所有者
  （`managed_owner_conflict`）→ ④状态（非 `disabled` → `managed_hosting_state_conflict`）。
- 所有者判定只调 #71 `resolve()`；当前配置经 `new ManagedConfigStore(db, scope).read()` **直读**
  （只读、不写 SQL、不经审计窗口）；缺行或与 owner 不一致即 fail-closed。
- 写段：`#72 consume` 先行 → 本服务转换行 → `enabled`；**不调用 `arm`**。
- `disable` / `estop`：`halt.applyHalt({...ctx, trigger:'manual_estop'})` → 转换行
  `managed_hosting_disable` / `managed_hosting_estop` → `stopped` / `estop`。
- `halt`：透传 #74 `assess`；`stop→stopped`、`unknown→pending_recovery`、`none` 状态不变零本服务行。
- `resume`：透传 #74 `resume`；成功写 `managed_hosting_settled` 并回到 `disabled`（不回 `enabled`）。
- 幂等锚点 `(request_id, 'host.toggle', 'managed_hosting')`；同 kind 重放 `duplicate=true`，
  kind 不符抛 `trade_duplicate_id`；与 #74 共用 `request_id` 属设计内。
- DI：`repository`、`db: TradeTransactionalPort`、`config`、`halt`、`owner: ManagedOwnerResolver`、
  `gate`、`now`。

## 3. 自跑读数（清理前所测）

`apps/desktop` 下 `npm test`（断网沙箱）：

```
tests 1266 / pass 1266 / fail 0 / skipped 0 / rc 0
```

本票测试文件单跑：`tests 30 / pass 30 / fail 0 / skipped 0 / rc 0`。
上一轮（v1，`6e89b79`）全量同样为 1266 条；本返工未增删用例（30 条不变），仅改判定与读取路径。
三条扫描（`scan:ipc` / `scan:storage` / `scan:trade`）均 0 违规。

十三项门禁（含 `npm test`；均在同一沙箱
`sandbox-exec -p '(version 1) (deny network*) (allow default)'` 内执行，`npm test` 含 build + 全量 + 三条扫描）：

| 门禁 | rc | 日志 |
| :--- | :--- | :--- |
| `typecheck` | 0 | `logs/typecheck.log` |
| `scan:credential` | 0 | `logs/scan-credential.log` |
| `scan:live` | 0 | `logs/scan-live.log` |
| `scan:safety` | 0 | `logs/scan-safety.log` |
| `scan:compat` | 0 | `logs/scan-compat.log` |
| `scan:health` | 0 | `logs/scan-health.log` |
| `evidence:marker` | 0 | `logs/evidence-marker.log` |
| `drill:live-health` | 0 | `logs/drill-live-health.log` |
| `drill:live-safety` | 0 | `logs/drill-live-safety.log` |
| `scan:recovery` | 0 | `logs/scan-recovery.log` |
| `drill:recovery` | 0 | `logs/drill-recovery.log` |
| `build` | 0 | `logs/build.log` |
| `npm test`（含三扫描） | 0 | `logs/npm-test.log` |

日志均为本次实跑产物；写入时点 2026-12-28。`node_modules` 与 `dist` 保留，未做清理。

## 4. 与契约的偏离

无。v1 阶段的 3 项偏离已被 v1.1 吸收：`owner` 结构端口 `ManagedOwnerResolver`、`strategy` 经
`ManagedConfigStore.read()` 直读、`consumed → managed_confirmation_unavailable`（任何状态一致）
与固定校验顺序，均按 v1.1 原文实现。

## 5. 已知限制

- §7.3 跨服务两事务不可原子：`disable/estop/halt` 在 #74 成功后本服务转换行写失败 → 抛错、
  状态保持原值（闸门已按 #74 关闭，安全方向）；同 `request_id` 重试由 #74 重放结论补写转换行收敛（HL-09 覆盖）。
- 状态不落库：重启即 `disabled`；重启/升级验收归 #76，本票不做持久化、不在启动时自动启用。
- #74 `applyHalt` 的 `abandoned`（并发放弃）结论映射为 `pending_recovery`（fail-closed），无专项断言。
- `disable` 与 `estop` 在 #74 侧审计形状相同，仅本服务 `payload.kind` 可区分（Q-224-1，报备 #210）。

## 6. 本版不做

IPC / preload / renderer / 界面；新表 / 新列 / 新迁移；新审计 action；新领域 `reason_code`；
真实凭证与交易所写接口；重启/升级语义（#76）；显式退出与未知撤单（#77）；看门狗（#233）；
审计字段落库口径（#210）。
