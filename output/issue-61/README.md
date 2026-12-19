# Issue #61 / REQ-T6-03 虚拟盘只读同步与重连对账 — 验证记录

## 1. 基线与本次交付 SHA

- 基线（授权基线 / PR base）：`e785264ababd9055642c426c03e7cc61e6fa3c7a`（`origin/main`，本轮只读实测一致）。
- 实现工作区：`/Users/Zhuanz1/orca/workspaces/trade-keel/paddlefish`（**不是** `/Users/Zhuanz1/orca/trade-keel`；后者是 detached HEAD `adbfea6c…` 的陈旧检出）。
- 分支：`feat/issue-61-demo-sync`（自上述基线新建）。
- **本轮冻结代码 SHA（仅代码 + 测试）**：`b2d851433f23cb054ec320311553349356a382f7`（`feat(trade): add demo read-only sync and reconnect reconciliation (#61)`）。
- 冻结代码推送后的远程 head 与本 SHA 一致，由 `git ls-remote origin refs/heads/feat/issue-61-demo-sync` 核验。
- 本文档所在提交只新增 `output/issue-61/`（本 README 与禁网探针），不含任何 `src/` / `test/` 改动；`git diff --stat b2d8514..<本文档提交>` 仅显示 `output/issue-61/`。
- 合并由 PMBot 决定；本轮不自批、不合并、不部署、不发布。

## 2. 实现范围与边界

- 新增实现面只有一个文件：`apps/desktop/src/trade/demo-sync.ts`（纯 TypeScript，不 import Node / Electron API，不联网，不读环境变量）。
- **独立只读查询端口** `DemoReadOnlyQueryPort`：只有 `queryOrders / queryFills / queryPositions / queryAccountReport` 四个查询方法，**没有下单 / 撤单入口**；未改写 #59 的 `FakeDemoTransport`（`writable = false`、无查询方法），也未借它发任何写请求。
- **exchange-confirmed 与 local 分离**：只有来源标记为 `demo_fake_confirmed`、且逐实体 `confirmation = confirmed` 的快照才算「虚拟盘已确认」证据；本地账本、重放、推测都不能升级成已确认。缺字段 / 来源不可验证 / 超期 / 无法归属 / 枚举或精度不可解析一律按 unknown，**不做零值默认**。
- **fail-closed 对账顺序**（固定）：scope 与来源 → 快照字段 / 新鲜度 / 归属 → 交叉对账 → 仅 exchange-confirmed 增量幂等写入 → 输出同步结果与未知清单 → 新增风险交 #60 闸门。前三步任一条不通过即返回风险未知并**一行都不写**。
- **复用既有实现，不新增语义**：
  - T2 六条不变量与成交对清口径复用 `reconcileFills` / `replayFills`（只复算，不改写）；
  - 写入复用既有 `TradeRepository` 幂等 API 与 `TradeSqlPort` 事务端口（append-only）；
  - 手续费账本条目复用既有 `buildFeeEntry` 构造，标识由成交号派生 → 重复同步不重复入账；
  - 对外闸门码只用契约 §9.2 既有码 `unknown_state_reconcile_required` / `risk_trading_disarmed`；本模块内部的 `DemoSyncDiagnostic` 是**诊断标签**，不写进任何 `reason_code` 字段，也不新增大写类别码；
  - 不重算阈值、不改 `halt_flags` / `armed` 语义、不改保护与退出计划。
- **超时只查询不重发**：`resolveTimedOutOrder` 只读订单与成交两个已确认快照；端口上不存在重发入口，测试用带计数的 spy 断言提交 / 撤单调用数为 0。
- **跨 scope 隔离**：仓储绑定作用域与请求作用域不一致、端口返回的快照作用域与请求不一致，一律按 `trade_scope_violation` 拒绝；不同 `(mode, account_id)` 的账本互不可见。
- **脱敏**：注入端口抛出的异常原文不进入任何输出；实体标识只在「形态合法且不像凭证」时才回显，否则退化为 `invalid`；凭证形态前缀（`sk` / `pk` / `api_key` / `secret` / `token` / `bearer`）与全大写分段式标记按通用规则拒绝。
- 全部验证为**本地 fake / 合成数据**、**OS 级禁网**运行：没有连接交易 API 或外网、没有读取真实凭证、没有下单 / 撤单、没有实盘 / 资金 / 提币划转、没有建 T7 / T8 / AI、没有部署发布。

## 3. 运行 / 验证命令与退出码

工作目录 `apps/desktop`；禁网 profile 统一为 `sandbox-exec -p '(version 1) (deny network*) (allow default)'`。

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `npm run typecheck`（禁网 profile） | 0 | TypeScript 检查通过 |
| `npm run build`（禁网 profile） | 0 | 编译与 bundle 生成通过 |
| `node --test test/trade-demo-sync.test.mjs`（禁网 profile） | 0 | 9 tests / 9 pass / 0 fail |
| `npm test`（禁网 profile） | 0 | 551 tests / 551 pass / 0 fail；scan:ipc / scan:storage / scan:trade 均 0 违规 |
| `npm run scan:trade`（禁网 profile） | 0 | 交易边界扫描：0 违规（含新增 `src/trade/demo-sync.ts` 与构建产物） |
| `npm run scan:ipc`（禁网 profile） | 0 | IPC 边界扫描：0 违规 |
| `npm run scan:storage`（禁网 profile） | 0 | 存储边界扫描：0 违规 |
| `npm run evidence:marker`（禁网 profile） | 0 | 合成标记未出现在快照 / IPC 错误 / 主进程日志 / 渲染 DOM；渲染错误为 `[REDACTED]` |
| `node ../../output/issue-61/network-probe.mjs`（禁网 profile） | 0 | `network_probe_result=EPERM`（建连被 OS 级拒绝，符合预期） |
| 仓库根目录 `git diff --check` | 0 | 无空白错误 |

- 依赖来源：本机既有离线工具链 `apps/desktop/node_modules` → 符号链接自
  `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-64-config/apps/desktop/node_modules`。
  未安装、未下载、未 fetch 任何依赖；该链接不进入提交，验证完成后已移除。
- 禁网能力自检：`sandbox-exec -p '(version 1) (deny network*) (allow default)' /usr/bin/true` → 退出码 0。

## 4. 测试矩阵（`apps/desktop/test/trade-demo-sync.test.mjs`）

| 验收项 | 用例 | 断言要点 |
|---|---|---|
| 虚拟盘 → 本地最终一致 | 最终一致 | 订单 / 成交 / 持仓 / 手续费账本各落一行且与快照逐字段一致；`recoverAfterRestart` 的 `unknown_state = false`、`unknowns = []` |
| 重连一致 | 重连一致 | 换一个端口实例（重新取得完整快照）重复同步：`applied.orders/fills/positions/ledger_entries = 0`，行数不变，持仓与成交量未被放大 |
| 未知 fail-closed | 未知态 12 例 | 来源不可验证、快照超龄、观测时刻不可解析、查询失败、实体未确认、缺字段、取值不可解析、无法识别、订单与成交数量不一致、持仓无法复算、虚拟盘回报与成交明细不一致、成交无法归属 → `status = unknown`、`reason_code = unknown_state_reconcile_required`、`applied` 全 0、**账本零写入** |
| 本地与虚拟盘不一致 | 本地订单未确认 | 本地已终结订单未出现在完整快照 → 未知；本地推进中（`new` / `open`）订单 → 只报告 `pending`，不标未知 |
| 超时只查询 | 零重发 | `resolveTimedOutOrder` 判定 `confirmed`（成交数量与订单状态取自虚拟盘）；提交 / 撤单 spy 计数 = 0；出货的 fake 只读端口没有下单 / 撤单方法 |
| 幂等 | 重连一致用例 | 重复同步不新增行、不重复入账、不放大持仓与风险 |
| 跨 scope 隔离 | 隔离 3 段 | 仓储绑定另一作用域 → `trade_scope_violation`；快照作用域不符 → `trade_scope_violation`；两个命名空间各写各的、互不可见 |
| 脱敏 | 哨兵脱敏 | 端口抛出的异常原文与形似凭证的实体标识都不进入结果；不可信标识退化为 `invalid` |
| 保护 / 退出计划 / 阈值只读 | 只读不变 | 同步前后 `protections` / `exit_plans` / `risk_state`（含 `halt_flags`）逐字段相同 |

## 5. 已知问题与未验证项

- 已知问题（本版不做，不影响本票验收）：
  - 本票**不实现**真实虚拟盘查询适配器：出货的只有本地合成数据端口（`FakeDemoReadOnlyQueryPort`）与端口契约，接真实 OKX 虚拟盘需后续票。
  - 快照完整性口径：已确认快照被当作该命名空间的**完整**快照，因此本地已终结订单 / 成交若不在快照中即判为不一致；本地 `new` / `open` 订单按正常中间态只报告。
  - 持仓数量可复算性校验只对 `ownership = strategy` 的持仓生效（外部仓位的数量不来自本机成交）；`ownership = external` 的持仓只做不可变字段冲突检查。
  - 同步写入的订单以既有 `ensureOrderIntent` 建立最小意图行（满足 `orders → order_intents` 外键），意图状态恒为既有 `awaiting_submit`，本票不改写意图状态机，也不触发任何提交路径。
  - 虚拟盘账户级回报只做「累计手续费 ↔ 已确认成交明细」一致性核对，不写 `risk_state`，不改 `halt_flags` / `armed`。
- 未验证项：
  - 真实 Electron GUI 与打包应用（本轮只改纯领域模块与测试，未改 host / IPC / 渲染路径）。
  - 真实交易接口、真实凭证、真实虚拟盘数据（按边界禁止接入）。
  - 合并与部署（本轮禁止，由 PMBot 决定）。

## 6. 本版不做清单

- 不下单、不撤单、不实现任何写路径；不实现下单超时后的重发。
- 不改写 #59 `FakeDemoTransport` / `ExchangeTransport`，不新增交易所写端口。
- 不连接交易 API 或外网，不读真实凭证，不做实盘 / 资金操作 / 提币划转。
- 不建 T7 / T8 / AI 相关能力，不部署、不发布、不合并。
- 不新增对外原因码，不改契约 §9.2 既有码，不改任何风险阈值。
