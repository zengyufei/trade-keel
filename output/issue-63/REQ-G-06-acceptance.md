# REQ-G-06 验收记录（#63 / REQ-T6-05）

## 1. 运行命令与结果

所有应用命令在 `apps/desktop`、OS 级禁网 `(version 1) (deny network*) (allow default)` 下执行；依赖来自本机既有离线工具链临时软链，未下载依赖。

验证代码 SHA（执行时）：`250d07e1ade40a6386b170f183c8736c55e0e730`。

- `npm run typecheck`：退出码 `0`。
- `npm run build`：退出码 `0`。
- 目标测试（7 个既有测试文件 + `trade-issue-63` + `explicit-quit`）：退出码 `0`，`107` 个通过、`0` 失败。
- `npm test`：退出码 `0`，`617` 个通过、`0` 失败；包含 IPC/storage/trade 扫描。
- `npm run evidence:marker`：退出码 `0`，脱敏扫描通过。
- 仓库根 `node output/issue-63/network-probe.mjs`：输出 `network_probe_result=EPERM`，退出码 `0`。

验证使用了固定基线代码 SHA；最终文档提交 SHA 不作为上述验证 SHA。

## 2. 配置与迁移

无新增配置、无新增 schema、无迁移。使用既有 `TRADEKEEL_TRADE_MODE`、`TRADEKEEL_TRADE_ACCOUNT`，验收仅使用临时本地 SQLite 库和合成账户；不读取真实凭证、不连接交易所。

## 3. 四场景与退出路径

覆盖未知（`not_found`、`unknown`、仅成交无订单状态、查询与恢复不符）、已成交、已撤销（含历史部分成交）、部分成交；验证重复成交/手续费/保护幂等，保护数量只按确认成交量计算。

默认留宿：`stay`；宿主未停、窗口未销毁、会话未关闭、未写承接风险审计行。强退：二次确认后先写同作用域 `audit_events`，成功后才承诺退出；审计失败留宿。两条路径均不提交、不撤单、不平仓。

### A1 原生警告对话框（待回填）

待 BackendBot 纳入 FrontendBot 补丁后逐字回填；本票不读取或纳入该补丁，不编造文案，不宣称 macOS 实机验证。需回填：对话框正文原文、两个按钮原文、索引 0 = 继续运行且为默认/取消、索引 1 = 仍要退出且只有索引 1 为 `force`、其它索引/异常为 `stay`，以及回调边界测试证据。

## 4. 测试摘要

验证代码 SHA：`250d07e1ade40a6386b170f183c8736c55e0e730`。目标测试 107/107 通过，全量测试 617/617 通过；退出码均为 0。证据包括同作用域审计追加/读回、幂等、非 demo 拒绝、退出在途合并、审计失败留宿与禁网探针。

## 5. 已知问题

FrontendBot 原生对话框文案待串行纳入后回填；本票不接 #39 / PR #192（其基线为 OPEN draft）。不得将回调替身测试称为 macOS 实机验证。

## 6. 本版不做

不接实盘、真实虚拟盘、OKX、真实凭证、提币/划转；不自动撤单、默认减仓/平仓、拆保护；不新增 IPC、manifest、preload、schema、配置迁移、后台任务或交易写口；不实现 #77 T8、#74 T8、#66 T7、T7/T8/AI 工作；不部署、不发布、不合并。
