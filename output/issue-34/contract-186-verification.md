# #34 沙盘验收记录：与 #186 协调

- 基线：`9574df5100b0792b359b9b9a9efe6b23fae60f16`；不修改架构、IPC、Schema 或 #35 文件。
- 红测：当日净亏损 6 USDT、锁定 R 为 2 USDT 时，修复前得到 `none`，预期为 `daily_stop`。本分支改按百分比金额与 R 倍数中的先达阈值判断。
- 锚点：测试固定时间及账本流水；检查初始化、有效锚点重启复用、旧值/空值、缺证据拒绝、上海日/周跨界和跨界时锁保留。跨界示例中周初 E 为 738.1 USDT、日初 E 为 872.3 USDT，盘中入金不改写锚点。
- 快照：交易前按账户、产品、持仓和时间校验；包含标记价格、仓位止损风险及只含未入账费用与资金费的未实现净损益。用真实 SQLite 沙盘验证停机后取消未成交入场单及审计去重。
- 解除：用合成同步证据、显式 re-arm / 人工复核验证各锁独立解除；注入 SQLite 审计失败，确认状态与审计均未提交。解除不改变既有开仓权限。
- 完整门禁（Node 24.11.1）：在 `apps/desktop` 执行 `npm run typecheck`、`npm run build`、`npm test`、`npm run scan:ipc`、`npm run scan:storage`、`npm run scan:trade`，在仓库执行 `git diff --check`。仅重跑当前候选代码；不采用同目录旧日志作为证据。
- 演示：在构建后运行 `node --test test/trade-account-risk.test.mjs test/trade-strategy-a-entry.test.mjs`。没有 SQLite 迁移；未接入实盘、虚拟盘、K2 或新行情源。快照/历史及解除证据端口由可信调用方提供；缺失时保守拒绝，不以无连接等同于健康。
