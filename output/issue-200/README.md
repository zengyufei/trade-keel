# Issue #200 领域层切片（裁定一 / 裁定二 / 裁定三）— 验证记录（候选交付）

> 证据产物，不是规范。本目录记录 **BackendBot 领域层候选 + FrontendBot 渲染侧增量** 的实现与离线验证结果；
> 它**不是**集成最终冻结，也不含合并授权。契约版本：ArchBot 实现契约 **v1.2**
> （item 293 当前附件：`/Users/Zhuanz1/Library/Application Support/orca/agent-session-attachments/a708a2f3-7642-4c41-bb28-f6aa7aa37642/archbot-trade-keel-200-contract-v1.2.md`；
> 同名早期副本 v1.0 / v1.1 已被取代，v1.1 缺主进程两处透传的授权说明，不得作为依据）。

## 1. 基线与分支

| 项 | 值 |
|---|---|
| 授权基线 / PR base | `main` = `5a10200730c3080a1d106fb517671b3781d7b293`（#199 / #62 合并提交） |
| 工作区 | `/Users/Zhuanz1/orca/workspaces/trade-keel/paddlefish`（**不是** `/Users/Zhuanz1/orca/trade-keel` 的 detached 陈旧检出） |
| 分支 | `feat/be-issue-200-followups`（自 `origin/main` 新建，未变基、未强推、未改 PR base） |
| 实现 SHA | `1ddfaadd9cfa89b03f6513c01d53b77e33535bf7`（领域代码 + 非渲染测试 + #62 两处文字修订） |
| 渲染增量 SHA | `e72610e`（渲染实现）+ `82dbd8be8a32619343c7c80fad9b7bf45bca88cb`（补齐虚拟盘 `demo_sim` 用例）+ `44a31b124c9d1bf94d062eb9004a723c181d1cae`（契约 v1.2 §2.4：混合来源整仓不下确认结论），均由 FrontendBot 独立提交 |
| **最终候选 head** | PR #201 的 head，即本目录 README 与验收包所在提交（本批为纯文档订正，无代码改动） |
| **最后代码提交** | `44a31b124c9d1bf94d062eb9004a723c181d1cae`（渲染修订；领域代码止于 `1ddfaad`） |
| **最后文档提交** | 同「最终候选 head」；本批之前的文档提交为 `299d2db`（去掉自指 head 表述） |
| **复跑点** | `44a31b124c9d1bf94d062eb9004a723c181d1cae`（本轮禁网复跑在该提交上，`tests 611 / pass 611`）；早期领域切片的复跑点为 `810847508cd43c6e4980c037ea3b2f726c1b6768`（`tests 600 / pass 600`），仅作过程记录 |
| PR | https://github.com/zengyufei/trade-keel/pull/201 （**draft**，base `main` @ `5a102007`） |
| 合并状态 | **未合并、未部署、未发布**；合并由 PMBot 在复核通过并取得 owner 授权后决定 |
| 前端协作 | 字段由 BackendBot 交付后**由 BackendBot 协调 FrontendBot 独立写入**；本轮未派 ReviewBot，未作集成冻结 |

## 2. 交付范围

### 2.1 裁定一：准入覆盖闸门只对 `strategy` 持仓生效

- `apps/desktop/src/trade/intent-admission.ts`
  - `AdmissionPositionFact` 新增 `ownership: 'strategy' | 'external'`（新增导出类型 `AdmissionPositionOwnership`）。
  - `parsePositions` 解析归属：**显式 `external` 记为外部仓；缺标注或未知取值按 `strategy` 处理**（fail closed，仍要求覆盖事实）。
  - 闸门 7 不再用 `byInstrument.size !== positions.length` 做全量数量比较，改为：先把覆盖事实按 `instId` 建索引，再**只对 `ownership='strategy'` 的持仓**逐个配对校验。
  - 覆盖事实若指向快照里不存在的 `instId`（覆盖集与持仓集不一致）仍按 `unknown_state_reconcile_required` 拒绝；**外部仓缺覆盖事实不触发该拒绝**。
  - 前六道闸门仍读取**完整持仓快照**（含 `external` 的 `stop_risk`），风险阈值输入未被过滤；判定顺序、三条既有码分工（`protection_unconfirmed` / `unknown_state_reconcile_required` / `risk_trading_disarmed`）、`reduce_only` 降风险通道行为全部未变。
- 拒绝码未新增、未顶替；`ADMISSION_SAFE_REASONS` 未改。

### 2.2 裁定二：同仓混合保护来源才分列

- `apps/desktop/src/trade/position-view.ts`
  - 新增导出 `PositionProtectionSourceView`（`source` / `status` / `label` / `detail`）与函数 `assessProtectionSources(protections)`。
  - **只有同一持仓的 `active` 保护行出现多个不同实际来源时**才返回明细；单一来源（含多条同源 `active` 行）与没有 `active` 保护都返回 `undefined`。
  - `buildPositionViewRows` 只在有明细时写入 `protection_sources` 属性；单来源时**属性不存在**（不是 `undefined`），既有响应结构与文案逐字不变。
  - 每个来源各自按既有白名单 `CONFIRMATION_SOURCE_STATUS` 映射三态：`exchange` → `confirmed`（「交易所已确认保护」/「保护单已由交易所确认」）；`sandbox_sim` / `demo_sim` → `local_only` 并保留「未获交易所确认」的否定文案；未知来源 → `unknown`（「未知 / 未确认」/「保护单确认来源不在已知范围内，未确认生效」），**不得显示为安全**。
  - 明细按 `position_id` 隔离，不同仓的来源不合并、不触发分列。`position-view.ts` 仍是保护文案唯一来源，渲染侧不得复制文案或另做三态映射。
- `apps/desktop/src/trade/trade-ipc-contract.ts`
  - 新增 `TradeProtectionSourceView` 与 `TradePositionView.protection_sources?`（可选字段）。
- `apps/desktop/src/main/trade-session.ts` / `apps/desktop/src/main/ipc-boundary.ts`
  - 两处 `trade:snapshot` 持仓白名单**逐字段透传**该可选明细；字段缺失时**不写该属性**（不写 `undefined` 属性），响应结构保持现状。
  - 这是 ArchBot 原链 `msg_9cada5129ca3` 明确扩边后的**唯一**两处 `src/main` 改动：不新增 / 不修改 IPC 通道名、参数、权限与拒绝语义，`ipc-manifest.ts` 未改动。

### 2.3 裁定三：#62 证据文档两处修订（**#62 合并后的文档修订**）

- `output/issue-62/README.md` §7：「既有测试的两处口径更新」→「既有测试的五处口径更新」（与 §8 表的五行一致）。
- `output/issue-62/REQ-G-06-acceptance.md` §1：单跑命令 `node --test apps/desktop/test/trade-issue-62.test.mjs` → `node --test test/trade-issue-62.test.mjs`（工作目录 `apps/desktop`，去掉重复前缀）。

除这两处文字外未改 #62 的任何冻结语义内容、结论与用例。

### 2.4 改动文件清单

| 文件 | 类型 |
|---|---|
| `apps/desktop/src/trade/intent-admission.ts` | 修改（裁定一） |
| `apps/desktop/src/trade/position-view.ts` | 修改（裁定二） |
| `apps/desktop/src/trade/trade-ipc-contract.ts` | 修改（裁定二字段定义） |
| `apps/desktop/src/trade/index.ts` | 修改（导出新类型与函数） |
| `apps/desktop/src/main/trade-session.ts` | 修改（白名单逐字段透传） |
| `apps/desktop/src/main/ipc-boundary.ts` | 修改（白名单逐字段透传） |
| `apps/desktop/test/trade-intent-admission.test.mjs` | 修改（准入用例 + fixture 补 `ownership`） |
| `apps/desktop/test/trade-position-view.test.mjs` | 修改（混合来源 / 单来源 / 跨仓用例） |
| `apps/desktop/test/trade-ipc.test.mjs` | 修改（两级白名单承载用例，非渲染测试） |
| `output/issue-62/README.md`、`output/issue-62/REQ-G-06-acceptance.md` | 文字修订（各一处） |
| `output/issue-200/README.md`、`output/issue-200/REQ-G-06-acceptance.md`、`output/issue-200/network-probe.mjs` | 新增证据 |

渲染侧改动（**FrontendBot 独立提交，BackendBot 未写**）：`apps/desktop/src/renderer/renderer.ts`、`apps/desktop/src/renderer/renderer.css`、`apps/desktop/test/renderer-protection-sources.test.mjs`。

## 3. 领域验收用例

### 3.1 裁定一（`apps/desktop/test/trade-intent-admission.test.mjs`）

| 用例 | 期望 | 断言 |
|---|---|---|
| 1 个 `external` + 1 个 `strategy`，策略仓满覆盖 | `allowed` | 覆盖集只含 BTC 时 ETH 外部仓不触发拒绝 |
| 同上但策略仓有覆盖缺口 | `protection_unconfirmed` | 缺口码不被 `unknown_state_reconcile_required` 顶替 |
| `external` 的 `stop_risk` 很大 | `risk_total_limit` | 前六闸门仍读完整快照，未提前过滤外部仓 |
| `reduce_only` 意图 + 覆盖事实缺失 | `allowed` | 降风险通道不受闸门 7 约束 |
| 未 arm + 有覆盖缺口 | `risk_trading_disarmed` | 判定顺序不变 |
| 覆盖事实只覆盖外部仓、策略仓无事实 | `unknown_state_reconcile_required` | 策略仓自身不可核实仍拒绝 |
| 覆盖事实含快照不存在的 `instId` | `unknown_state_reconcile_required` | 覆盖集与持仓集不一致仍 fail closed |

新增风险写入数：`admitIntent` 判定入口不写订单 / 意图 / 预算；既有 #62「用例 4」的零写入断言仍随全量测试通过（`orders` / `order_intents` 均为 0 行，拒绝事件恰好一条）。

### 3.2 裁定二（`apps/desktop/test/trade-position-view.test.mjs`、`apps/desktop/test/trade-ipc.test.mjs`）

| 用例 | 期望 |
|---|---|
| 同仓 `exchange` + `sandbox_sim` + 未知来源 | 产生去重明细，三态依次为 `confirmed` / `local_only` / `unknown`，文案取自 `position-view.ts` |
| 同仓两条同源 `active` 行（`sandbox_sim` / `demo_sim` / `exchange` / 未知来源各自） | 不产生明细，属性不存在，状态与既有文案不变 |
| 无 `active` 保护 | 不产生明细，状态仍 `unknown` |
| 两个仓各自单一来源 | 都不分列，不跨仓合并 |
| `trade:snapshot` 承载 | 主进程快照与 IPC 边界两处都带明细；取消其中一条保护后字段消失且属性不存在 |

## 4. 禁网验证结果（本轮实测退出码）

工作目录 `apps/desktop`；全部命令在 OS 级禁网沙箱内执行，依赖为**本机既有离线工具链的临时软链**（`/Users/Zhuanz1/orca/wt-qa-191c/apps/desktop/node_modules`），**未下载、未安装任何依赖**，验证后软链已移除、不进提交。

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npm run typecheck` | 0 | 无类型错误 |
| `npm run build` | 0 | 构建成功 |
| `npm test` | 0 | **复跑点 `44a31b1`**：`tests 611 / pass 611 / fail 0 / skipped 0 / todo 0`；`scan:ipc` / `scan:storage` / `scan:trade` 均 `0 违规`（早期领域切片复跑点 `8108475`：`tests 600 / pass 600`） |
| `npm run evidence:marker` | 0 | 合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中 |
| `node output/issue-200/network-probe.mjs` | 0 | `network_probe_result=EPERM`（目标 `1.1.1.1:443`） |

## 5. 已知问题与未验证项

- **本目录记录的是候选交付，不是集成最终冻结**：渲染侧已由 FrontendBot 独立提交（`e72610e` / `82dbd8b` / `44a31b1`，仅 `apps/desktop/src/renderer/renderer.ts`、`renderer.css` 与渲染侧测试），与本票领域改动无文件重叠；`44a31b1` 按契约 v1.2 §2.4 在混合来源时省略整仓三态条目与整仓详情。PR #201 为 draft，最终冻结与合并由原事项（ArchBot 只读核验 → ReviewBot 独立复核）决定。
- **未启动真实 Electron**：**本票含渲染侧增量，未做浏览器实机渲染**；界面渲染路径未在真实 Electron 中验证。
- **未接真实数据源**：全部用例使用本地合成夹具；`exchange` 来源只在离线合成夹具中出现，本票未新增可产出 `exchange` 的路径。
- **`node_modules` 为临时软链**：验证后已移除，不进提交。
- **快照归属由调用方提供**：`ownership` 缺标注时按 `strategy` 处理；若未来需要区分「未知归属」与「外部仓」，属契约变更，须回到 ArchBot。

## 6. 本版不做清单

- 不新增 / 不修改 IPC 通道；不改 `ipc-manifest.ts`、通道名、参数、权限与拒绝语义。
- 不由 BackendBot 写渲染层（`apps/desktop/src/renderer/**`）与渲染侧测试：该处改动由 FrontendBot 独立提交，本票只消费其对 `protection_sources` 的呈现。
- 不改 `docs/architecture/`、`docs/requirements/`、`docs/adr/`、`contracts/`、`AGENTS.md`、`GLOSSARY.md` 等受保护文件。
- 不改保护键派生、`order_fee_mismatch` 严格判据、#59 拒绝路径与既有拒绝码分工。
- 不新增风险参数；不扩展实盘退出能力；不接真实 OKX 虚拟盘 / 实盘 API；不开放 demo 下单。
- 不部署、不发布、**不合并**。
