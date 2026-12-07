# #145：同账户 BTC / ETH 止损保护隔离回归

- 基线：`origin/main` `7bacbd9cd15b67c2af635a53040fe19011df5e07`（#40 实现）。
- 验收依据：`docs/architecture/t2-execution-contract.md` §7.1；前次人工核验见 `output/issue-40/README.md` §10.11。
- 用例：`apps/desktop/test/trade-protection.test.mjs` 中「#145：BTC 和 ETH 同账户并存时，止损数量、开仓轮次与覆盖缺口互不影响」。

## 样本与精确预期

在同一临时 SQLite 库、同一 `sandbox / acct_alpha` 下，用 `SandboxExecutor` 写入两笔策略持仓及对应订单和成交：

| 顺序 | 成交与操作 | 预期 |
| --- | --- | --- |
| 1 | BTC-USDT 卖 1，再买 4 反手，调用 `ensure` | BTC 净多 3，`epoch = 2`，止损量 `3.00000000` |
| 2 | ETH-USDT 卖单委托 7、实际对清 5，调用 `ensure` | ETH 净空 5，`epoch = 1`，止损量 `5.00000000`（不是委托量 7） |
| 3 | ETH 开仓后再次对 BTC 调 `ensure`，对两仓调 `assess` | BTC 仍为第 2 轮，数量与 ID 不变。两仓各有一条可按 `(position_id, stop_loss, epoch)` 的确定性键找回的 `active` 止损，ID 互异，缺口均为 `0.00000000` |
| 4 | BTC 再买 1，不补保护；调用 `assess` 和 `recoverAfterRestart` | BTC 已对清 `4.00000000`、覆盖 `3.00000000`、缺口 `1.00000000`，原止损 ID 不变，评估原因码为 `protection_unconfirmed`；ETH 仍为第 1 轮，原止损 ID 不变，已对清和覆盖均为 `5.00000000`，缺口为 `0.00000000`、评估原因码为 `null`。恢复报告分别找回两条止损，且 `unknown_state = false` |

与 #40 的人工样本相比，这里刻意选用相反方向和不同轮次。若错误地按账户合并回放，ETH 首次开仓会把混算净敞口从 `+3` 翻到 `-2`，得到第 3 轮和数量 2，无法通过两仓的数量和轮次断言。新增测试只通过公开接口读取保护与对账结果，不构造保护行，也不检查私有调用。

## 命令与结果

在 macOS arm64、Node `v24.11.1`、npm `11.6.2` 环境，从 `apps/desktop/` 执行。`npm ci --no-audit --no-fund` 成功安装锁定依赖。以下是最终版本的本地实跑证据：

| 命令 | 退出码 | 实测结果 |
| --- | --- | --- |
| `npm run typecheck` | 0 | `tsc --noEmit` 通过 |
| `npm run build` | 0 | 成功编译并打包 `dist/preload/preload.js`、`dist/renderer/renderer.js` |
| `node --test test/trade-protection.test.mjs` | 0 | 15 通过、0 失败、0 跳过，含 #145 |
| `npm test` | 0 | 250 通过、0 失败、0 跳过，含 #145；内置三项扫描均为 0 违规 |
| `npm run scan:ipc` | 0 | 7 个目标，0 违规 |
| `npm run scan:storage` | 0 | 14 个目标，0 违规 |
| `npm run scan:trade` | 0 | 46 个目标，0 违规 |

## 差异与 NOT VERIFIED

- 未观察到与 §7.1 的本次验收范围有差异；这是给已正常工作的行为补回归，并非修复已知缺陷。未改生产代码、共享契约或其他测试。
- 未验证第三品种、跨账户或跨模式隔离、真实 OKX 实盘/虚拟盘回报，也未启动 Electron 界面。
- 未验证 `ownership='external'` 的成交隔离；#40 §10.12 已记录该边界，由 #30 跟进。本次恢复断言直接调用 `recoverAfterRestart`，不模拟进程重启。
