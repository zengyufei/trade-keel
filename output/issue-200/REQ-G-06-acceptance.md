# REQ-G-06 验收包 — #200 三条非阻断遗留（候选交付）

> 证据产物，不是规范。配套说明见同目录 `README.md`。本包记录 **BackendBot 领域层候选 + FrontendBot 渲染侧增量**，
> 不是集成最终冻结，也不含合并授权。契约版本：ArchBot 实现契约 **v1.2**（item 293 当前附件
> `/Users/Zhuanz1/Library/Application Support/orca/agent-session-attachments/a708a2f3-7642-4c41-bb28-f6aa7aa37642/archbot-trade-keel-200-contract-v1.2.md`）。

## 0. 版本口径

| 项 | 值 |
|---|---|
| 最终候选 head | PR #201 的 head，即本包与 `README.md` 所在提交（本批为纯文档订正，无代码改动） |
| 最后代码提交 | `44a31b124c9d1bf94d062eb9004a723c181d1cae`（渲染修订；领域代码止于 `1ddfaadd9cfa89b03f6513c01d53b77e33535bf7`） |
| 最后文档提交 | 同「最终候选 head」；本批之前为 `299d2db` |
| 复跑点 | `44a31b124c9d1bf94d062eb9004a723c181d1cae`（下表计数取自该提交上的禁网复跑） |

## 1. 运行命令

工作目录：`apps/desktop`。全部在 OS 级禁网沙箱内执行：

```sh
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run build
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run evidence:marker
sandbox-exec -p '(version 1) (deny network*) (allow default)' node output/issue-200/network-probe.mjs
```

单跑本票相关用例：

```sh
node --test test/trade-intent-admission.test.mjs
node --test test/trade-position-view.test.mjs
node --test test/trade-ipc.test.mjs
```

依赖说明：验证期**未下载依赖**，临时软链本机既有离线工具链到 `apps/desktop/node_modules`（验证后移除，不进提交）。

## 2. 配置迁移说明

**本票无配置迁移。**

- 未改数据库 schema 与迁移版本；未新增 / 修改任何 `.env`、凭证 profile 或受保护配置文件。
- 准入快照的 `positions[].ownership` 是**调用方在合成快照里给出的字段**，不是存储层迁移：
  显式 `'external'` 的仓位不进入保护覆盖闸门；缺标注按 `'strategy'` 处理（fail closed）。
- 保护来源明细沿用既有 `protections.confirmation_source` 列（#62 迁移版本 5 的三值白名单），
  本票未新增来源取值。

## 3. 演示步骤（全部本地合成数据，无网络、无真实凭证）

1. **裁定一 · 外部仓不进入覆盖闸门**：准入快照 `positions` 含
   `{instId:'BTC-USDT', ownership:'strategy', quantity:'0.5', stop_risk:'0.5'}` 与
   `{instId:'ETH-USDT', ownership:'external', quantity:'0.5', stop_risk:'0.5'}`，
   `protection_coverage` 只给 BTC 满覆盖 → `admitIntent` 判 `allowed`。
2. **裁定一 · 策略仓缺口**：同上但 BTC 覆盖量改为 `0.4` → `rejected` + `protection_unconfirmed`。
3. **裁定一 · 外部仓风险仍计入前六闸门**：ETH 外部仓 `stop_risk` 调到 `100` → `risk_total_limit`
   （证明快照未被提前过滤）。
4. **裁定一 · 降风险与未 arm 优先**：`reduce_only` 意图 + 覆盖事实缺失 → `allowed`；
   未 arm + 有缺口 → `risk_trading_disarmed`。
5. **裁定二 · 同仓混合来源分列**：同一持仓的 `active` 保护行分别给出 `exchange` /
   `sandbox_sim` / 未知来源 → `buildPositionViewRows` 产生 `protection_sources` 明细，
   三态依次为 `confirmed` / `local_only` / `unknown`。
6. **裁定二 · 单来源不分列**：把其中两条改成同源，或只保留一条 → 明细消失（属性不存在），
   `protection_status` / `protection_label` / `protection_detail` 与既有文案逐字一致。
7. **裁定二 · 无 `active` 保护**：明细不存在，状态仍 `unknown`（「未知 / 未确认」）。
8. **裁定二 · 端到端承载**：主进程 `TradeSession.snapshot()` 与 IPC 边界 `toTradeIpcSnapshot()`
   都带出 `protection_sources`；字段缺失时两处都不写该属性。
9. **裁定三 · 文档修订**：`output/issue-62/README.md` 的「五处口径更新」与 §8 表一致；
   `output/issue-62/REQ-G-06-acceptance.md` 的单跑命令为 `node --test test/trade-issue-62.test.mjs`。

## 4. 测试摘要

| 项 | 值 |
|---|---|
| 涉及测试文件 | `apps/desktop/test/trade-intent-admission.test.mjs`、`apps/desktop/test/trade-position-view.test.mjs`、`apps/desktop/test/trade-ipc.test.mjs`（均为非渲染测试）；渲染侧断言在 `apps/desktop/test/renderer-protection-sources.test.mjs`（FrontendBot 写入） |
| 全量测试（复跑点 `44a31b1`） | `tests 611 / pass 611 / fail 0 / skipped 0 / todo 0`（退出码 0） |
| 全量测试（早期领域切片复跑点 `8108475`） | `tests 600 / pass 600 / fail 0 / skipped 0 / todo 0`（退出码 0）——**已过期**，仅为早期切片记录，最终以 `44a31b1` 的 611/611 为准 |
| 类型检查 / 构建 | `npm run typecheck` 退出码 0；`npm run build` 退出码 0 |
| 静态扫描 | `scan:ipc` 0 违规、`scan:storage` 0 违规、`scan:trade` 0 违规 |
| 脱敏链路 | `npm run evidence:marker` 退出码 0，合成标记未进入快照 / IPC 错误 / 主进程日志 / DOM 文本 |
| 禁网探针 | `network_probe_result=EPERM`（退出码 0；目标 `1.1.1.1:443`） |

裁定一 / 裁定二的逐条用例映射见 `README.md` §3。

## 5. 已知问题

- **候选交付，非集成冻结**：渲染侧已由 FrontendBot 独立提交并消费 `protection_sources`（`e72610e` / `82dbd8b` / `44a31b1`），与领域改动无文件重叠；最终冻结与合并由原事项决定。
- **未启动真实 Electron**：**本票含渲染侧增量，未做浏览器实机渲染**；界面渲染路径未在真实 Electron 中验证。
- **快照归属依赖调用方标注**：`ownership` 缺标注按 `'strategy'` 处理；外部仓必须显式标注才会被排除。
- **`node_modules` 临时软链**：验证后已移除，不进提交。

## 6. 本版不做清单

- 不新增 / 不修改 IPC 通道；不改 `ipc-manifest.ts`、通道名、参数、权限与拒绝语义。
- 不由 BackendBot 写渲染层（`apps/desktop/src/renderer/**`）与渲染侧测试：该处改动由 FrontendBot 独立提交，本票只消费其对 `protection_sources` 的呈现。
- 不改受保护文档（`docs/architecture/`、`docs/requirements/`、`docs/adr/`、`contracts/`、`AGENTS.md`、`GLOSSARY.md`）。
- 不改保护键派生、`order_fee_mismatch` 判据、#59 拒绝路径与既有拒绝码分工。
- 不新增领域码；不新增风险参数；不扩展实盘退出能力。
- 不接真实 OKX 虚拟盘 / 实盘 API；不开放 demo 下单；不部署、不发布、**不合并**。
