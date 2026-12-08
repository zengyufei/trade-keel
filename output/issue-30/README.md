# #30 T2 手动模拟闭环、持仓视图与模式标识（FrontendBot）

工单：<https://github.com/zengyufei/trade-keel/issues/30>
分支：`feat/fe-30-t2-manual-desk`（base `origin/main` `ae4523df`）
契约：桌面 IPC 契约见 ArchBot 的 docs PR **#159**（`docs/architecture/desktop-ipc-contract.md` §10 字段白名单、§12 四个交易通道）。
本票不改契约文档，只按 #159 实现；#159 里与本实现有出入的两处已在 PR 正文列出，请 ArchBot 同步修订 #159。

## 1. 做了什么

| 验收项 | 实现位置 | 证据 |
| --- | --- | --- |
| REQ-T2-02 手动模拟闭环 | `apps/desktop/src/trade/manual-desk.ts`（`ManualDesk.submit / cancel / closePosition / verifyConsistency`） | `manual-desk-run.txt`、`test/trade-manual-desk.test.mjs`（6 例）、`test/trade-ipc.test.mjs`（7 例） |
| REQ-T2-18 持仓视图 | `apps/desktop/src/trade/position-view.ts` + `apps/desktop/src/renderer/renderer.ts`（`renderPositionRow`） | `mode-sandbox.png`、`mode-demo.png`、`test/trade-position-view.test.mjs`（5 例）、`test/renderer-trade.test.mjs` |
| REQ-T2-19 模式标识 | `apps/desktop/src/trade/mode-account.ts` + `apps/desktop/src/renderer/renderer.ts`（`renderModeBanner`） | `mode-sandbox.png` / `mode-demo.png` / `mode-live.png`、`test/trade-mode-account.test.mjs`（3 例）、`test/renderer-trade.test.mjs` |

四个 IPC 通道（契约 §12）：`trade:snapshot`、`trade:intent-submit`、`trade:intent-cancel`、`trade:position-close`，
在 `apps/desktop/src/main/ipc-manifest.ts` / `ipc-boundary.ts` / `host-ipc.ts` / `src/preload/host-api.ts` 一路接通到渲染进程。

### 关键口径

- **模式与账户由主进程当前会话决定**（`TRADEKEEL_TRADE_MODE` / `TRADEKEEL_TRADE_ACCOUNT`）；渲染进程只读。
  切换模式 = 换会话并按新命名空间重读，列表整体重建（`replaceChildren`），上一模式的持仓与委托不残留。
- **只有沙盘有本地模拟执行入口**：`demo` / `live` 的写通道回 `trade_mode_not_executable`，界面上的下单按钮置灰；
  执行路径只走本地 `SandboxExecutor`，传输层是禁用通道，**不产生任何交易所写请求**。
- **保护状态三态**：`confirmed`（只来自 `exchange`）、`local_only`（只来自 `sandbox_sim`）、`unknown`。
  未知保护显示为「未知 / 未确认」，文案里没有「已确认」「安全」「受保护」这类误导词（有断言守着）。
- **策略归属**：库内没有可靠的策略归属时显示「归属未知（未标注策略）」，不猜。
- **手动仓来源**：由本地台账（`order_intents.payload` 的 `source=manual_sandbox` 登记）推导，
  不靠库内 `ownership` 二值反推，也不并进策略 A 持仓行。
- **`budget.reserved_margin` 只表示「未平仓持仓保证金合计」**，**不是 §4 的预算占用**，预算口径归 #31。
- **模式/账户不一致**回 `trade_scope_violation`；`consistency_ok=false` 时**仍返回完整字段**并列出不一致项。

## 2. 实际运行命令

```bash
cd apps/desktop
npm ci                # 需要时
npm test              # build + node --test + scan:ipc + scan:storage + scan:trade
npm run typecheck
cd ../..
git diff --check ae4523df..HEAD
```

取证样本（合成数据，不连交易所、不读凭证）：

```bash
# 生成三模式样本库 + 快照 JSON + 操作日志
node output/issue-30/seed-sample.mjs --db /tmp/issue30-evidence.db --out output/issue-30

# 三张模式截图（沙盘用未平仓样本库 --keep-open）
node output/issue-30/seed-sample.mjs --db /tmp/issue30-shot.db --out /tmp/issue30-shot-out --keep-open
cd apps/desktop
for mode in sandbox demo live; do
  TRADEKEEL_SQLITE_PATH=/tmp/issue30-shot.db \
  TRADEKEEL_TRADE_MODE=$mode \
  TRADEKEEL_VERIFY_CAPTURE_PATH=../../output/issue-30/mode-$mode.png \
  TRADEKEEL_VERIFY_SETTLE_MS=3000 \
  TRADEKEEL_VERIFY_CLOSE_WINDOW_MS=5000 \
  npx electron .
done
```

## 3. 演示步骤

1. 沙盘（`TRADEKEEL_TRADE_MODE=sandbox`）：持仓区显示一笔 BTC-USDT 手动模拟持仓，
   逐行给出「来源 / 策略归属 / 自动管理 / 保护状态」四要素；委托区可见 `filled` 与 `canceled` 两笔。
2. 手动模拟闭环（`manual-desk-run.txt`）：
   - 未成交后撤销：市价买入成交 → ETH-USDT 限价挂单（远离市价，不成交）→ 撤单 → 委托状态 `canceled`；
   - 成交后平仓：市价买入成交生成持仓 → 全平 → 持仓关闭、账本条目与已实现盈亏同步；
   - 委托状态、持仓、资金占用、模拟账本在同一次快照里互相对得上（`consistency_ok=true`）。
3. 虚拟盘（`demo`）/ 实盘（`live`）：横幅换成蓝 / 红，连接状态显示「连接已禁用」，
   下单按钮置灰，界面提示「本阶段仅展示，无本地执行入口」；写通道被拒（`trade_mode_not_executable`，见 `manual-desk-run.txt`）。
4. 切换模式：改 `TRADEKEEL_TRADE_MODE` 重启会话后按新命名空间重读，
   持仓区与委托区整体重建，不残留上一模式的数据（`test/renderer-trade.test.mjs` 有对应断言）。

## 4. 测试摘要

`npm test`：**447 passed / 0 failed / 0 skipped**（含 build、`node --test`、`scan:ipc`、`scan:storage`、`scan:trade`）。

本票新增用例（23 条；447 = main 现有 424 + 本票 23）：

| 文件 | 例数 | 覆盖 |
| --- | --- | --- |
| `apps/desktop/test/trade-manual-desk.test.mjs` | 6 | 未成交撤销、成交后平仓、减仓取整、demo/live 不可执行、不并入策略仓、撤单状态限制 |
| `apps/desktop/test/trade-position-view.test.mjs` | 5 | 持仓四要素、归属未知、保护三态、未知文案无误导词、`confirmed` 只来自 `exchange` |
| `apps/desktop/test/trade-mode-account.test.mjs` | 3 | 三模式标识、切换无残留、跨命名空间拒绝 |
| `apps/desktop/test/trade-ipc.test.mjs` | 7 | 四通道注册与快照白名单、手动闭环、撤销、参数白名单、sender 403、领域错误码、`consistency_ok=false` 仍返回完整字段 |
| `apps/desktop/test/renderer-trade.test.mjs` | 2 | 模式横幅与持仓行渲染文本、切换模式不残留 |

日志：`npm-test.txt`、`typecheck.txt`、`scan-ipc.txt`、`scan-storage.txt`、`scan-trade.txt`、`manual-desk-run.txt`。

## 5. 已知问题

- `mode-demo.png` / `mode-live.png` 的持仓是**合成样本**（外部持仓、无保护单登记），
  用于演示只读视图，不代表真实交易所持仓。
- 本机的 `node` 若解析到 Homebrew 的 25.x（缺 `libsimdjson.29.dylib`）会起不来；
  本次取证用 `PATH=/Users/Zhuanz1/.nvm/versions/node/v24.11.1/bin:$PATH`（Node 24.11.1）。
- 截图窗口宽度 1920（Retina 1376 逻辑像素），未做窄视口回归；窄屏裁切本票未覆盖。

## 6. 本版不做

- 不做幂等 / 查单 / 超时补发（归 #32，REQ-T2-08）；主进程生成 `client_intent_id`，渲染进程传入按未知字段拒绝。
- 不改 §8 表结构、不加列、不改 CHECK 约束；手动仓归属靠本地台账推导。
- 不接交易所写请求、不做真实下单；虚拟盘 / 实盘只读。
- 不实现保护单与真实止损的联动（保护状态只做三态展示）。
- 不动 #43 / #46 已合入实现，不改契约文档、术语表、需求清单与产品方案。

## 7. NOT VERIFIED

- 未在真实交易所（虚拟盘 / 实盘）环境验证：连接状态、账户、持仓、保护单全部来自本地合成样本。
- 未验证真实 tick 顺序、真实成交回报、真实费用与滑点下的账本一致性。
- 未验证跨重启的未完成退出单、未完成撤单恢复。
- 未验证窄视口 / 缩放下的布局与键盘可达性（无自动化断言，仅有 1920 宽截图）。
- 未做实机压力与长时间运行验证；未验证大量持仓行时的渲染性能。
- 未验证 OKX 接口报错的真实报文与错误码映射。
