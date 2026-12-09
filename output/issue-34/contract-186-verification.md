# #34 沙盘验收记录：与 #186 协调

- 基线：`9574df5100b0792b359b9b9a9efe6b23fae60f16`；不修改架构、IPC、Schema 或 #35 文件。
- 红测：当日净亏损 6 USDT、锁定 R 为 2 USDT 时，修复前得到 `none`，预期为 `daily_stop`。本分支改按百分比金额与 R 倍数中的先达阈值判断。
- 锚点：测试固定时间及账本流水；检查初始化、有效锚点重启复用、旧值/空值、缺证据拒绝、上海日/周跨界和跨界时锁保留。跨界示例中周初 E 为 738.1 USDT、日初 E 为 872.3 USDT，盘中入金不改写锚点。
- 快照：交易前按账户、产品、持仓和时间校验；包含标记价格、仓位止损风险及只含未入账费用与资金费的未实现净损益。用真实 SQLite 沙盘验证停机后取消未成交入场单及审计去重。
- 解除：用合成同步证据、显式 re-arm / 人工复核验证各锁独立解除；注入 SQLite 审计失败，确认状态与审计均未提交。解除不改变既有开仓权限。
- 完整门禁（Node 24.11.1）：在 `apps/desktop` 执行 `npm run typecheck`、`npm run build`、`npm test`、`npm run scan:ipc`、`npm run scan:storage`、`npm run scan:trade`，在仓库执行 `git diff --check`。仅重跑当前候选代码；不采用同目录旧日志作为证据。
- 演示：在构建后运行 `node --test test/trade-account-risk.test.mjs test/trade-strategy-a-entry.test.mjs`。没有 SQLite 迁移；未接入实盘、虚拟盘、K2 或新行情源。快照/历史及解除证据端口由可信调用方提供；缺失时保守拒绝，不以无连接等同于健康。

## PR #187 审查返工

- 请求幂等：红测复现首次建锚并触发日锁产生三条 `config.change`（日锚、周锚、日锁），期望一条。现在同次锚点证据并入首条停机审计；多锁同时触发时，各锁仍保留契约要求的独立领域码。跨批次重试用同一作用域和 `request_id` 查找已提交的 `config.change` / `risk_state`，不重复修改风险状态；仅有 `risk.reject` 不拦截后续评估。
- AC3 撤单原子性：用真实 SQLite 沙盘创建未成交的 `open` 入场单。故障注入只在写连接看到已撤单且已写日锁审计时报告预期错误；独立读连接确认失败后仍为 `open` 且无锁、无审计，移除注入后同时读到已撤单、日锁及审计。删除 `dist/trade/strategy-a-entry.js` 停机分支中的 `cancelPendingEntries` 调用后，定向用例以 `halt did not cancel open entry` 失败；重新构建恢复调用后再跑门禁。
- 未实现／未验证：逐锁解除只通过领域证据端口和合成夹具验证，未接入主进程或应用入口；`evidence_id` 仅随请求和审计留痕，未对接 `evidence.verify` 回查。真实 OKX、真实进程终止恢复、#30 IPC 联调也均未验证。
