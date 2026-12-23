# Issue #56 / REQ-T4-02 验证结果（脱敏）

- `rule_version`：`B-v0.1`
- `semantics_version`：`B-v0.1-contract-v1`
- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`
- OWNER-DECISION 校验：`owner_confirmed` / `frozen: true` / `missing=[]` / `mismatch=[]`（沿用 #55，#56 准入评论 reaffirm）
- 产品回放默认参数状态：`pending_owner_decision`（`frozen: false`，`owner_decision_ref: null`）
- 基线：`origin/main = 21162e90ee97e3bcf7247b1b4e33718faf579ad8`
- 分支：`zengyufei/trade-keel-56-prefix-verify`
- 验证代码：本票单一提交（`parent = 21162e90`，无 squash/rebase/amend）；HEAD/tree SHA 见交付报告
- 日期：2026-12-23
- 环境：macOS（darwin 27.0.0）、Node.js v24.11.1；离线依赖（无 `npm install`/联网下载）；应用命令均在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行。

## 1. 完整回归与边界扫描

命令（在 `apps/desktop/`）：

```bash
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test
```

结果：退出码 `0`。

| 项目 | 结果 |
| :--- | :--- |
| `npm run build`（`tsc` + bundle + renderer 静态资源） | 通过；`bundled: dist/preload/preload.js, dist/renderer/renderer.js` |
| `node --test test/*.test.mjs` | 总计 `699`，通过 `699`，失败 `0`，跳过 `0`，取消 `0`，todo `0`（#55 基线 690 + 本票 9） |
| `npm run scan:ipc` | `0 违规` |
| `npm run scan:storage` | `0 违规` |
| `npm run scan:trade` | `0 违规` |
| `apps/desktop/src` 产品源码 | 零变化（`git diff 21162e90 -- apps/desktop/src` 为空）；`strategy-b-v01.ts`/`strategy-b-indicators.ts`/`strategy-b-params.ts`/`trade/index.ts` 未改 |

## 2. 类型检查与构建

```bash
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck
```
退出码 `0`。

```bash
npm run build
```
退出码 `0`（`npm test` 内含）。

## 3. 本票验证测试

```bash
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node --test test/trade-strategy-b-prefix.test.mjs
```

退出码 `0`；`9` 总计 / `9` 通过 / `0` 失败 / `0` 跳过。覆盖：

1. 摆动点严格 3+3、平高/平低不算、确认 = `center_index+3` 根收盘。
2. 逐根回放（`upTo=240..297`）确认根收盘前无依赖该摆动点的 setup/信号；确认根后形成等待触发 setup。
3. 时间线 `extreme_time < setup_confirm_time < trigger_close_time < submit_time ≤ fill_time`，信号不回填中心。
4. 时间门：`submit−trigger_close` 29s 正常成交、30s `intent_expired`、命中 `blocks` → `time_window_blocked`。
5. 前缀不变性：截断 vs 追加 30 根极端未来 K 线历史前缀逐项深相等；截断流水是完整流水前缀。
6. 数据不足/未收盘：`observable_only` 只等待，未收盘 K 线不被读取、不提前触发。
7. 成交时序：报价 + 滑点成交（94.74 ≠ close 94.65），费用=名义额×taker 费率，3 次全新库 JSON 深相等，缺 ask 不猜价。
8. 参数门：沿用 #55 快照/规则；`evaluateOwnerDecision` 为 `owner_confirmed/frozen=true`；错快照/缺字段/自填 `frozen` fail closed。
9. `StrategyBPrefixVerifyOutput` 结构完整、不可变、可 JSON 序列化、确定性。

## 4. 证据样本复算

```bash
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node output/issue-56/samples/generate-samples.mjs
```

退出码 `0`；重写 8 个 `sample-S56-*.json` + `swing-probe.json` + `params-and-owner-gate.json`，脚本内同步断言全部通过。

## 5. 脱敏与断网验证

| 项目 | 命令 | 结果 |
| :--- | :--- | :--- |
| 合成标记脱敏链路 | `npm run evidence:marker` | 退出码 `0`；合成标记在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中均 0 命中；错误展示为 `连接失败：[REDACTED]` |
| 断网沙箱探测 | `node -e "fetch('https://example.com')..."`（`deny network*`） | 退出码 `3`；`NETWORK_DENIED:ENOTFOUND` |

## 6. 一致性与白名单核对

- `cmp -s /tmp/archbot-trade-keel-56-contract-v1.md output/issue-56/CONTRACT-v1.md` → 一致（逐字相同）。
- `git diff --check` → 通过（无空白错误）。
- 改动文件（提交前 `git status --short`）：
  - `M apps/desktop/test/strategy-b-fixtures.mjs`（仅追加 #56 夹具）
  - `A apps/desktop/test/trade-strategy-b-prefix.test.mjs`
  - `A output/issue-56/`（证据包）
- 全部落在契约 §3 白名单内；未新增 IPC/schema/迁移/领域码；未接真实账户/交易所/凭证/网络。

## 7. 未执行的操作

未 merge、未 rebase、未 amend 旧提交、未删除远端分支、未关闭 issue/PR、未改动 PR ready/draft 状态；合并与收口由 PMBot 执行。
