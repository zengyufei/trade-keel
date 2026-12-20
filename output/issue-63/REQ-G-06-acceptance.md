# REQ-G-06 验收记录（#63 / REQ-T6-05）

## 1. 运行命令与结果

所有应用命令在 `apps/desktop`、OS 级禁网 `(version 1) (deny network*) (allow default)` 下执行；依赖来自本机既有离线工具链，未下载依赖。

**验证代码 SHA：`9f55c248b9c7ff39a610d9add5679d68833bcdf7`**（tree `32e3b68231b898a367eafaa59ee8f0ba0a565382`；父 `a30e4e935ba3a1c2dcea500ca714531404364700`；固定 base `250d07e1ade40a6386b170f183c8736c55e0e730`）。本文件与其提交 SHA 不作为验证代码 SHA，不写最终文档提交 SHA。

| 命令 | 实际退出码 | 实测数量 / 结果 |
|---|---:|---|
| `npm run typecheck` | `0` | 无诊断 |
| `npm run build` | `0` | TypeScript + bundles 构建成功 |
| 指定 7 文件 `node --test` | `0` | `143` 通过 / `0` 失败 / `0` 跳过 |
| `node --test test/demo-exit-confirmation.test.mjs` | `0` | `10` 通过 / `0` 失败 / `0` 跳过 |
| `npm test` | `0` | `663` 通过 / `0` 失败 / `0` 跳过；静态 IPC / 存储 / 交易三扫描各 `0` 违规 |
| `npm run evidence:marker` | `0` | `TK_TEST_SECRET_MARKER` 未在快照、IPC 错误、主进程日志、渲染 DOM 中出现 |
| 仓库根 `node output/issue-63/network-probe.mjs` | `0` | `network_probe_result=EPERM` |

## 2. 配置与迁移

无新增配置、无 schema 变更、无迁移。使用既有 `TRADEKEEL_TRADE_MODE` / `TRADEKEEL_TRADE_ACCOUNT`，验收仅使用临时本地 SQLite 库和合成账户；不读取真实凭证、不连接交易所。

## 3. 四场景与退出路径

测试文件：`apps/desktop/test/trade-issue-63.test.mjs`、`apps/desktop/test/explicit-quit.test.mjs`。

撤单超时事实是主进程内显式类型化的本地合成记录（`scope`、`action:'cancel'`、`issued:true`、`result:'timeout'`、`client_order_id`），与行情快照分离；默认 `index.ts → TradeSession → DemoSyncService` 可达。旧 `order_intents` 的 `unknown` / `cancel_pending` 状态不再被推断为已发撤单超时，也不触发 resolver。同一判定时间先 `queryOrders` / `queryFills`，再完整四快照同步、恢复与 #62 覆盖核对，每轮共 6 次只读查询。

| 场景 | 判定 |
|---|---|
| `filled` | `clear`，按已成交退出，不称已撤，不自动平仓；重复同步不新增成交/手续费/持仓 |
| `canceled`（含历史部分成交） | `clear`，确认已撤；保留真实成交、仓位与保护 |
| `new` / `open` / `partially_filled` | `pending`，活单或余量未决，默认留宿 |
| `not_found` / `unknown` | `unknown`，无法解释撤单结果，默认留宿 |
| 仅成交无订单状态 | `unknown`，不合成撤销/失败状态 |
| 预查与全量目标状态或 Decimal 累计量冲突、目标只剩旧库行、账缺失、过期、越作用域、查询异常 | 未决或拒绝；不落库、不以旧行放行 |

退出适配：首次 `before-quit` 只拦截并启动核对，不关会话/宿主/窗口；未决时由主进程调用原生警告框。确认后复查当前证据、判定、会话对象与 scope，再同步写同作用域审计，成功后承诺退出并关闭会话（仅一次），随后 `stop` → `destroy` → `app.quit()`；承诺后的原生重复回调不重复关闭。缺审计、审计失败、取证/确认异常均留宿。非 demo 沿用正常退出与幂等。

### A1 原生警告对话框（FrontendBot 补丁已纳入）

FrontendBot 补丁来源 `cbaa7b6972bc2adef9f308d2a0c139a1873a9e55`，经 `git apply` 原样纳入 `a30e4e935ba3a1c2dcea500ca714531404364700`，仅含 `apps/desktop/src/main/demo-exit-confirmation.ts` 与 `apps/desktop/test/demo-exit-confirmation.test.mjs`；`git diff cbaa7b6 HEAD -- <两文件>` 为空。

- `type`: `warning`
- `message`: `仍要退出虚拟盘交易应用？`
- `detail`: `虚拟盘挂单可能在应用离线时成交，且成交后无人管理。退出不会自动撤销挂单，也不会自动平仓。本地模拟保护不等于交易所确认，未获交易所确认的保护在离线期间不会执行。`
- 按钮：`继续运行`（索引 0）、`仍要退出`（索引 1）；索引 0 同时为 `defaultId` 与 `cancelId`。
- 映射：仅索引 1 返回 `force`；索引 0、2、-1、非数字、无效响应结构、取消/Esc/关闭对话框、异常均 `stay`。

默认留宿复现：用例 `原生 before-quit 先拦截；答复 0 留宿，会话/宿主/窗口/承接审计均未执行`、`答复 2 留宿...`。观察：宿主未停止、窗口未销毁、会话未关闭、`host.toggle` 审计 0 行。强退顺序与异常路径由 `force pending/unknown` 与 `实际适配器 ... 失败留宿` 用例覆盖。**仅验证对话回调边界，未做 macOS 实机验证**。

## 4. 审计与写调用证据

`open` 判定写 `before_state={exit_requested:true,reconcile:'pending'}`、`reason_code=NULL`；`not_found` 判定写 `reconcile:'unknown'`、`reason_code='unknown_state_reconcile_required'`。`actor='user'`、`action='host.toggle'`、`entity_type='risk_state'`、`entity_id='demo:<account_id>'`，`event_id='host.toggle:<request_id>'`，`payload={accepted_unmanaged_fill_risk:true}`；临时 SQLite 同作用域读回恰好一行，重复请求幂等。

真实写监测覆盖 `ManualDesk.submit/cancel/closePosition`、`SandboxExecutor.execute`、`DisabledExchangeTransport.submitOrder/cancelOrder`、`FakeDemoTransport.submitOrder/cancelOrder`，退出核对期间调用数均为 0。demo/live 公开交易入口仍抛 `trade_mode_not_executable`。

## 5. 已知问题

- 未做 macOS 实机界面验证，原生对话框只以注入回调边界验证。
- 契约 §1 的掉线/重连时段归因（断线前已知挂单、成交时间与 `(disconnect,reconnect]`）尚未形成独立判断字段；本轮只验证当前快照证据与恢复对账一致，不冒称掉线期间成交。
- 契约 §6 的首次部分成交、继续成交、重复快照、减仓保护回归由既有领域测试覆盖，本轮焦点测试不逐项重放。
- #39 / PR #192 回放未纳入，其基线仍为 OPEN draft。

## 6. 本版不做

不接实盘、真实虚拟盘、OKX、真实凭证或提币/划转；不自动撤单、默认减仓/平仓、拆保护；不新增 IPC、manifest、preload、schema、配置迁移、后台任务或交易写口；不实现 #77 T8、#74 T8、#66 T7 或 T7/T8/AI 工作；不部署、不发布、不合并。
