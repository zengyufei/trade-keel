# REQ-G-06 验收记录（#63 / REQ-T6-05）

## 1. 运行命令与结果

所有应用命令在 `apps/desktop`、OS 级禁网 `(version 1) (deny network*) (allow default)` 下执行；依赖来自本机既有离线工具链临时软链，未下载依赖。

验证代码 SHA（集成前）：`250d07e1ade40a6386b170f183c8736c55e0e730`（BackendBot 实现提交 `4940a9f47a936e79304e118094627fabc5670764` 的父提交）。下表前一组计数在该基线的未提交实现上取得；纳入 FrontendBot 补丁并完成集成接线后，我在同一分支工作树再次复跑，结果见本表「集成后」一列。验证代码不含最终文档提交 SHA。

| 命令 | 集成前结果（基线 + 实现） | 集成后结果（含 FrontendBot 两文件 + index.ts 接线） |
|---|---|---|
| `npm run typecheck` | 退出码 `0` | 退出码 `0` |
| `npm run build` | 退出码 `0` | 退出码 `0` |
| 指定 7 文件 `node --test` | 退出码 `0`，`107` 通过 / `0` 失败 | 退出码 `0`，`107` 通过 / `0` 失败（另测 `test/demo-exit-confirmation.test.mjs`：`10` 通过 / `0` 失败） |
| `npm test` | 退出码 `0`，`617` 通过 / `0` 失败 | 退出码 `0`，`627` 通过 / `0` 失败；含 IPC / storage / trade 三扫描各 `0` 违规 |
| `npm run evidence:marker` | 退出码 `0` | 退出码 `0` |
| 仓库根 `node output/issue-63/network-probe.mjs` | `network_probe_result=EPERM`，退出码 `0` | `network_probe_result=EPERM`，退出码 `0` |

验证代码 SHA 为执行时实际工作树对应的代码版本（BackendBot 实现提交 `4940a9f4`，FrontendBot 补丁来源 `cbaa7b6`）；最终文档提交 SHA 不作为上述验证 SHA。

## 2. 配置与迁移

无新增配置、无新增 schema、无迁移。使用既有 `TRADEKEEL_TRADE_MODE`、`TRADEKEEL_TRADE_ACCOUNT`，验收仅使用临时本地 SQLite 库和合成账户；不读取真实凭证、不连接交易所。

## 3. 四场景与退出路径

覆盖未知（`not_found`、`unknown`、仅成交无订单状态、查询与恢复不符）、已成交、已撤销（含历史部分成交）、部分成交；验证重复成交/手续费/保护幂等，保护数量只按确认成交量计算。

默认留宿：`stay`；宿主未停、窗口未销毁、会话未关闭、未写承接风险审计行。强退：二次确认后先写同作用域 `audit_events`，成功后才承诺退出；审计失败留宿。两条路径均不提交、不撤单、不平仓。

### A1 原生警告对话框（已纳入 FrontendBot 补丁）

补丁来源：FrontendBot 本地提交 `cbaa7b6972bc2adef9f308d2a0c139a1873a9e55`（分支 `fe/issue-63-exit-confirmation`，基线 `250d07e1ade40a6386b170f183c8736c55e0e730`），通过 `/Users/Zhuanz1/orca/patches-fe63/demo-exit-confirmation.patch` 原样纳入 `feat/issue-63`，仅含 `apps/desktop/src/main/demo-exit-confirmation.ts` 与 `apps/desktop/test/demo-exit-confirmation.test.mjs`；BackendBot 补上 `apps/desktop/src/main/index.ts` 中 `dialog.showMessageBox` 的接线（展开 `DEMO_EXIT_WARNING_OPTIONS.buttons` 为 `string[]`）与该补丁同批提交。

逐字文案（与导出常量/测试内联期望一致）：
- 类型：`warning`
- message：`仍要退出虚拟盘交易应用？`
- detail：`虚拟盘挂单可能在应用离线时成交，且成交后无人管理。退出不会自动撤销挂单，也不会自动平仓。本地模拟保护不等于交易所确认，未获交易所确认的保护在离线期间不会执行。`
- 按钮原文：`继续运行`（索引 0）、`仍要退出`（索引 1）；索引 0 同时是 `defaultId` 与 `cancelId`（默认、高亮、取消项均为继续运行）。
- 映射：只有响应索引 1 返回 `force`；其余索引（0、2、-1、非数字）、无效响应结构、取消/Esc/关闭对话框、注入回调抛错或返回 rejected Promise，一律 `stay`。

默认留宿复现记录（用户请求退出但选择继续运行）：`stay` → 不调用宿主停止、不销毁窗口、不关闭交易会话（仅 `isQuitRequested()` 仍为 false）、不写 `host.toggle` 承接风险审计行；下一次请求重新取证。证据来自 `apps/desktop/test/demo-exit-confirmation.test.mjs` 的注入替身回调边界测试（10/10 通过）与 `apps/desktop/test/explicit-quit.test.mjs` 的留宿/审计边界测试；**未做 macOS 实机验证**，不把替身测试称为实机证据。本票不接 #39 / PR #192 回放。

## 4. 测试摘要

验证代码 SHA：`4940a9f47a936e79304e118094627fabc5670764`（BackendBot 实现）+ `cbaa7b6972bc2adef9f308d2a0c139a1873a9e55`（FrontendBot 原生对话框补丁来源）；集成后目标测试 `107/107`、全量测试 `627/627` 均通过，退出码均为 `0`。证据包括同作用域审计追加/读回、幂等、非 demo 拒绝、退出在途合并、审计失败留宿、对话回调映射与禁网探针。

## 5. 已知问题

集成后已纳入 FrontendBot 原生对话框补丁并逐字记录 A1；未做 macOS 实机渲染验证，只把替身回调测试作为证据。本票不接 #39 / PR #192（其基线为 OPEN draft）。

## 6. 本版不做

不接实盘、真实虚拟盘、OKX、真实凭证、提币/划转；不自动撤单、默认减仓/平仓、拆保护；不新增 IPC、manifest、preload、schema、配置迁移、后台任务或交易写口；不实现 #77 T8、#74 T8、#66 T7、T7/T8/AI 工作；不部署、不发布、不合并。
