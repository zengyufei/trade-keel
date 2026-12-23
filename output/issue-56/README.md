# Issue #56 / REQ-T4-02 策略 B 无未来函数与信号时间验证（实现契约 v1）证据包

**owner 快照沿用 #55：曾玉飞于 2026-12-22 确认快照 `B-v0.1-research-2040ff951dbca4d8`（规则 `B-v0.1`）；本票不自行冻结或改参数，`OWNER-DECISION` 校验为 `owner_confirmed` / `frozen: true`**

- 基线：`origin/main = 21162e90ee97e3bcf7247b1b4e33718faf579ad8`（#55 / PR #203 合并提交）
- `rule_version`：`B-v0.1`
- `semantics_version`：`B-v0.1-contract-v1`
- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`
- 产品回放默认参数状态：`pending_owner_decision`（`frozen: false`，`owner_decision_ref: null`；回放输出不改写此默认）
- OWNER-DECISION 校验状态：`owner_confirmed`（`frozen: true`，`missing=[]`、`mismatch=[]`；owner 曾玉飞，2026-12-22）
- 决定引用：`decision_ref` 指向 #56 准入评论 <https://github.com/zengyufei/trade-keel/issues/56#issuecomment-7978631345> 与 #55 owner 确认评论 <https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7976687311>；其余批准字段与 `output/issue-55/OWNER-DECISION.json` 逐字一致，不含研发自填 `frozen`。
- 本包全部 K 线、报价与账户数据均为受控合成样本；不含真实账户、凭证、网络、交易所数据或绝对路径。

## 证据包导航

| 文件 | 内容 |
| :--- | :--- |
| `README.md` | 本说明：命令与结果、配置迁移、演示步骤、测试摘要、已知问题与本版不做 |
| `CONTRACT-v1.md` | 实现契约 v1 副本（与 `/tmp/archbot-trade-keel-56-contract-v1.md` 逐字一致，`cmp` 通过） |
| `PARAMETERS.md` | 沿用 #55 快照 `B-v0.1-research-2040ff951dbca4d8` / 规则 `B-v0.1` 的说明与参数清单 |
| `OWNER-DECISION.json` | owner 确认记录（沿用 #55 批准值，`owner_confirmed`，无 `frozen` 字段，`decision_ref` 引用 #56 准入与 #55 owner 评论） |
| `SAMPLES.md` | 必测断言到 10 个可复算样本的映射、输入摘要与断言说明 |
| `samples/` | `generate-samples.mjs`、8 个 `sample-S56-*.json`、`swing-probe.json`、`params-and-owner-gate.json` |
| `TEST-RESULTS.md` | 脱敏后的命令、退出码、通过/失败/跳过统计、三扫描、marker 与断网探测结果 |

## 实现边界（唯一新增/修改）

- 新增验证测试：`apps/desktop/test/trade-strategy-b-prefix.test.mjs`（9 项断言）。
- 仅追加 #56 专用合成夹具：`apps/desktop/test/strategy-b-fixtures.mjs`（`buildIssue56SwingProbeSeries`、`buildIssue56FutureTailCloses`、`buildIssue56ExtendedFiveMinuteCandles`；不改既有夹具语义）。
- 证据包：`output/issue-56/`（本目录）。
- **产品源码 `apps/desktop/src` 零变化**；`strategy-b-v01.ts` / `strategy-b-indicators.ts` / `strategy-b-params.ts` / `trade/index.ts` 均未修改；未新增 IPC / schema / 迁移 / 共享账本 / 领域码。

## 实际运行命令与结果

均在 `apps/desktop/` 下、离线沙箱 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 中执行，详见 `TEST-RESULTS.md`：

- `npm test` → 退出码 `0`；自动化测试 `699` 总计 / `699` 通过 / `0` 失败 / `0` 跳过；IPC/存储/交易边界扫描均 `0 违规`（基线 #55 为 690，新增本票 9 项）。
- `node --test test/trade-strategy-b-prefix.test.mjs` → 退出码 `0`；`9/9` 通过。
- `npm run typecheck` → 退出码 `0`。
- `npm run build` → 退出码 `0`（`npm test` 内含）。
- `npm run evidence:marker` → 退出码 `0`；合成标记 0 命中。
- 断网探测 → 退出码 `3`，`NETWORK_DENIED:ENOTFOUND`。
- 仓库根目录 `node output/issue-56/samples/generate-samples.mjs` → 退出码 `0`，重写 10 个样本并同步断言通过。
- `OWNER-DECISION.json` 校验 → `owner_confirmed`、`frozen=true`、`missing=[]`、`mismatch=[]`；错快照/缺字段/自填 `frozen` 均 fail closed。

## 配置迁移

**不适用。** 本票只新增验证测试、仅追加合成夹具与证据文档，未新增或修改 IPC、参数 schema、SQLite 表结构、Up/Down 迁移、既有领域错误码或运行时配置加载；参数对象仍为 #55 的编译期 `Object.freeze` 快照，不读取环境变量/文件/IPC。

## 演示步骤（如何复现）

```bash
# 1) 构建并运行本票验证测试（离线依赖可用前提下）
cd apps/desktop
npm run build
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node --test test/trade-strategy-b-prefix.test.mjs

# 2) 完整回归与边界扫描
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test

# 3) 复算并查看合成样本（仓库根目录）
cd ../..
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node output/issue-56/samples/generate-samples.mjs
```

## 测试摘要

- 摆动点严格 3+3：中心低/高点严格优于左右各 3 根已收盘 K 线才确认；平高/平低不确认；确认时刻 = `center_index+3` 根 `close_time`。
- 逐根回放：确认根收盘前不出现依赖该摆动点的 `swing_confirm`/`setup_confirm`/信号。
- 时间线：`extreme_time`（极值中心收盘）< `setup_confirm_time` < `trigger_close_time` < `submit_time` ≤ `fill_time`；信号不回填中心。
- 时间门：`submit_time − trigger_close_time ≥ 30s` → `intent_expired`；`< 30s` 正常；命中 `blocks` → `time_window_blocked`。
- 前缀不变性：截断运行与追加 30 根极端未来 K 线的历史前缀逐项深相等，截断流水是完整流水的前缀。
- 数据不足/未收盘：`observable_only` 只等待，未收盘 K 线不被读取、不提前触发。
- 成交时序：成交价来自提交时点报价 + 滑点 + tick 取整，不取信号收盘价；费用=名义额×taker 费率；3 次全新临时库回放 JSON 深相等。

## 已知问题

- 本票只做确定性沙盘与合成样本验证，不提供收益/胜率结论，也不构成参数已冻结的声明；产品回放默认 `parameter_status` 仍为 `pending_owner_decision`。
- `StrategyBPrefixVerifyOutput` 为测试侧组装结构（由 #55 `StrategyBReplayOutput` + `prefix_decisions` + `timeline` 派生），未新增产品导出（契约 §3.4）。

## 本版不做（边界）

- 不做信号解释 UI（#57 / REQ-T4-03）。
- 不做 A/B 共用预算账本与唯一开仓所有者（#58 / REQ-T4-04）。
- 不接入真实账户/交易所写接口/凭证/网络，不部署、不发布、不新增 IPC/schema/迁移/领域码，不另建第二套回放引擎。

## 脱敏声明

仅使用 `apps/desktop/test/strategy-b-fixtures.mjs` 的合成 K 线与报价；不含真实凭证、密钥、账户隐私或绝对路径；回放日志/输出未包含敏感标记（`npm run evidence:marker` 0 命中）。
