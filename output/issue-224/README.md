# #224 交付说明：托管启停入口与状态机（契约 v1）

> 契约：`docs/architecture/issue-224-implementation-contract.md` v1（324 行 / 27668 字节 /
> sha256 `647a519ce42e63af9662490def7120f6600f983f05910ca5d46fb3b7a9fc8eec`，实测核对）。
> 切片基线 `09fd3a989be12ee323b7dc292d00899341587974`（origin/main，契约 v1 合入后）。
> 分支 `zengyufei/trade-keel-224-managed-hosting`；不推送、不建 PR、不合并。

## 1. 交付内容

| 文件 | 说明 |
| :--- | :--- |
| `apps/desktop/src/trade/managed-hosting.ts` | 五态常量、9 转换表、`nextManagedHostingState`；零 IO、零 import |
| `apps/desktop/src/main/managed-hosting-service.ts` | `enable`（同步）/`disable`/`estop`/`halt`（async）/`resume`（同步）；自写转换审计 |
| `apps/desktop/src/trade/index.ts` | 仅追加状态机导出，未改既有行 |
| `apps/desktop/test/trade-issue-224-managed-hosting.test.mjs` | 30 条断言（ST/EN/HL/AU），本地临时 SQLite + 测试替身 |
| `output/issue-224/` | 本文件、`assertion-matrix.md`、`audit-hooks.md`、`logs/` |

白名单外文件零改动（`git diff 09fd3a9..HEAD --stat` 见回交报告）。

## 2. 关键口径

- 状态唯一、进程内（重启默认 `disabled`，A1）；非法转换返回 `managed_hosting_state_conflict`，
  状态不变、零写、不调 #74。
- `enable`：零写校验（#72 `validateEnablement` + #71 `resolve()` 与配置 `strategy` 一致且 ≠ `none`
  + 状态 `disabled`）→ #72 `consume` 先行 → 本服务转换行 → `enabled`；**不调用 `arm`**。
- `disable` / `estop`：`halt.applyHalt({...ctx, trigger:'manual_estop'})` → 转换行
  `managed_hosting_disable` / `managed_hosting_estop` → `stopped` / `estop`。
- `halt`：透传 #74 `assess`；`stop→stopped`、`unknown→pending_recovery`、`none` 状态不变零本服务行。
- `resume`：透传 #74 `resume`；成功写 `managed_hosting_settled` 并回到 `disabled`（不回 `enabled`）。
- 幂等锚点 `(request_id, 'host.toggle', 'managed_hosting')`；同 kind 重放 `duplicate=true`，
  kind 不符抛 `trade_duplicate_id`；与 #74 共用 `request_id` 属设计内。

## 3. 自跑读数（清理前所测）

`apps/desktop` 下 `npm test`：

```
tests 1266 / pass 1266 / fail 0 / skipped 0 / rc 0
```

基线（改动前同命令）：`tests 1236 / pass 1236 / fail 0 / skipped 0 / rc 0`。
增量恰为 30 条新断言（本文件逐编号对应见 `assertion-matrix.md`）。
三条扫描均 0 违规（静态 / 存储 / 交易边界）。

十三门禁（`sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run <s>`，
`npm test` 为普通执行但含 build + 全量 + `scan:ipc`/`scan:storage`/`scan:trade`）：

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
| `npm test` | 0 | `logs/npm-test.log` |

日志为清理前所测；写清理时点 2026-12-28。`node_modules` 与 `dist` 保留，未做清理。

## 4. 与契约的偏离 / 待 ArchBot 确认（3 项，均不改业务语义）

1. **`owner` DI 采用结构类型**：`ManagedOwnerResolver { resolve(): 'none'|'strategy_a'|'strategy_b' }`
   （运行期仍传 #71 的 store）。原因：既有 #71 OA-08 静态守卫禁止 `src/main/**` 出现
   `AutoOpenOwner` / `auto-open-owner` / `auto_open_owner` 字样，OA-09 限定其出现面；
   本票白名单与 §9 又禁改 `src/trade/auto-open-owner.ts` 与 #71 测试。判定逻辑不变（只调 `resolve()`）。
2. **配置 `strategy` 的读取路径**：`ManagedConfigService` 未暴露配置只读 getter，且本票禁改 #72；
   服务经既有 `TradeRepository.listAuditEvents(entity_type='managed_config')` 最近一条
   `after_state.strategy` 读取（#72 配置写入与审计同事务，值等价当前配置）。读不到按
   `managed_owner_conflict`（fail-closed）。
3. **EN-02 与 EN-07 对「已消费」的口径冲突**：两条断言语义不可同时按字面成立。
   实现裁决：`confirmation_reason='consumed'` 且状态 `enabled` → `managed_confirmation_unavailable`（EN-07）；
   其余 `consumed`（状态 `disabled`）→ `managed_confirmation_invalid`（EN-02）；
   `request_id` 已有 `managed_confirmation_consume` 行 → `managed_confirmation_unavailable`（EN-09）。
   请 ArchBot 在 v1.1 澄清或确认本裁决。

## 5. 已知限制

- §7.3 跨服务两事务不可原子：`disable/estop/halt` 在 #74 成功后本服务转换行写失败 → 抛错、
  状态保持原值（闸门已按 #74 关闭，安全方向）；同 `request_id` 重试由 #74 重放结论补写转换行收敛（HL-09 覆盖）。
- 状态不落库：重启即 `disabled`；重启/升级验收归 #76，本票不做持久化、不在启动时自动启用。
- #74 `applyHalt` 的 `abandoned`（并发放弃）结论映射为 `pending_recovery`（fail-closed），无专项断言。
- 配置策略读取依赖审计行；极端超过 1000 条配置变更时 `listAuditEvents` 分页上限需 #72 提供只读 getter 后收敛。
- `disable` 与 `estop` 在 #74 侧审计形状相同，仅本服务 `payload.kind` 可区分（Q-224-1，报备 #210）。

## 6. 本版不做

IPC / preload / renderer / 界面；新表 / 新列 / 新迁移；新审计 action；新领域 `reason_code`；
真实凭证与交易所写接口；重启/升级语义（#76）；显式退出与未知撤单（#77）；看门狗（#233）；
审计字段落库口径（#210）。
