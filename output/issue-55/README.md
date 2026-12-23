# Issue #55 / REQ-T4-01 策略 B v0.1 规则与 owner 已确认冻结参数快照（契约 v1）证据包

**owner 已确认：曾玉飞于 2026-12-22 确认本快照 `B-v0.1-research-2040ff951dbca4d8`（规则 `B-v0.1`）并授权合并后收口；`OWNER-DECISION` 校验为 `owner_confirmed` / `frozen: true`**

- `rule_version`：`B-v0.1`
- `semantics_version`：`B-v0.1-contract-v1`
- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`
- OWNER-DECISION 校验状态：`owner_confirmed`（`frozen: true`，`missing=[]`、`mismatch=[]`；owner 曾玉飞，2026-12-22）
- owner 决定引用（decision_ref）：https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7976687311
- 绑定样例（binding_samples）：https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7930101120
- 产品回放默认参数状态：`pending_owner_decision`（`frozen: false`，`owner_decision_ref: null`，契约 v1 §1.1；回放样本不改写此默认）
- 本包中的全部 K 线、报价与账户数据均为受控合成样本；不含真实账户、凭证、网络或交易所数据。

## 证据包导航

| 文件 | 内容 |
| :--- | :--- |
| `README.md` | 本说明：owner 已确认冻结标注、命令与结果、演示步骤、边界与不做清单 |
| `CONTRACT-v1.md` | 契约 v1 副本（与任务契约原文逐字一致） |
| `PARAMETERS.md` | 逐项参数来源、默认值、固定范围、分类与 `snapshot_id` 复算口径 |
| `OWNER-DECISION.json` | owner 确认记录：由 owner 在 issue #55 的书面决定逐项转录，含 decision_ref 与绑定样例；不含研发自填 `frozen` 字段 |
| `SAMPLES.md` | 必测项到 42 个可复算样本的映射、输入摘要与断言说明 |
| `samples/` | `generate-samples.mjs`、42 个 `sample-S*.json`、`indicators-snapshot.json`、`params-and-owner-gate.json` |
| `TEST-RESULTS.md` | 脱敏后的命令、退出码、通过/失败/跳过统计、边界扫描与 OWNER-DECISION 校验结果 |

## 实际运行命令与结果

均在离线沙箱 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行，完整记录见 `TEST-RESULTS.md`：

- `apps/desktop/`：`npm test` → 退出码 `0`；构建通过，自动化测试 `690` 总计 / `690` 通过 / `0` 失败 / `0` 跳过；IPC/存储/交易边界扫描均 `0 违规`。
- `apps/desktop/`：`npm run typecheck` → 退出码 `0`。
- `apps/desktop/`：三个策略 B 测试文件 → `27` 总计 / `27` 通过 / `0` 失败 / `0` 跳过。
- 仓库根目录：`node output/issue-55/samples/generate-samples.mjs` → 退出码 `0`，生成 `42` 个回放样本 + `2` 个辅助快照。
- `apps/desktop/`：`npm run evidence:marker` → 退出码 `0`；合成标记在快照、IPC 错误、日志、DOM 中均 0 命中。
- 断网探测 → 退出码 `3`，`NETWORK_DENIED:ENOTFOUND`。
- `OWNER-DECISION.json` 校验（证据包状态） → `owner_confirmed`、`frozen=true`、`missing=[]`、`mismatch=[]`（decision_ref 指 issue #55 comment 7976687311，绑定样例 7930101120）。
- 产品回放默认 `STRATEGY_B_PARAMETER_STATUS` → 仍为 `pending_owner_decision`、`frozen=false`、`owner_decision_ref=null`（契约 v1 §1.1，产品输出与 42 个样本不改写此默认）。
- 15 种非法/伪造/自填 `frozen` 记录 → 仍全部 fail closed 为 `pending_owner_decision`。

## 配置迁移

**不适用。** 本票只新增纯 TypeScript 交易领域模块（参数快照、指标辅助、确定性回放）及其测试与证据文档；未新增或修改 IPC、参数 schema、SQLite 表结构、Up/Down 迁移、既有领域错误码或运行时配置加载。参数对象编译期 `Object.freeze`，不读取环境变量/配置文件，运行时不可覆盖。

## 演示步骤（如何运行测试与查看样本）

```bash
# 1) 运行策略 B 专属测试（需 apps/desktop 已构建，离线依赖可用）
cd apps/desktop
npm run build
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node --test test/trade-strategy-b-indicators.test.mjs \
  test/trade-strategy-b-params.test.mjs \
  test/trade-strategy-b-v01.test.mjs

# 2) 运行完整回归与边界扫描
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test

# 3) 复算并查看合成样本（仓库根目录）
cd ../..
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node output/issue-55/samples/generate-samples.mjs
node -e "const s=require('./output/issue-55/samples/sample-S01-long-base.json'); console.log(s.sample_id, s.output.conclusion, s.output.signal.zone.source, s.output.entry.average_price, s.output.exits.map(e=>e.kind))"
```

## 测试摘要

| 项 | 结果 |
| :--- | :--- |
| 全套自动化测试 | 总计 `690`，通过 `690`，失败 `0`，跳过 `0` |
| 策略 B 专项测试 | 总计 `27`，通过 `27`，失败 `0`，跳过 `0`（指标 4、参数 5、回放 18） |
| 边界扫描 | IPC `0 违规`、存储 `0 违规`、交易 `0 违规` |
| 可复算样本 | 42 个回放样本 + 指标/参数门 2 个辅助快照，全部断言通过 |
| 关键断言 | 指标手工一致与 `observable_only`；摆动 3+3 与确认时序；1h/1d/前一日关键区与方向过滤；无 MACD 不入场；量 0.9×中位数严格边界；Fib 影线/第 12、13 根；三类失效与重扫；止损 1%、默认 0.5%E 与既有 sizing 拒单；五类入场门禁与 `duplicate_intent`；报价成交非 close；保护未确认 fail closed；38.2% 半仓/66.7% 全平/dust 整仓；同 Bar 止损优先；同时到 66.7 不重复减半；部分成交补量与缩量幂等；移动只收紧不放宽且无持仓时限；无未来函数与重复回放 JSON 深相等；参数快照与 owner 门 fail closed |

说明：上表统计中的"通过"仅指自动化断言与边界扫描的验证结果；自动化通过不等于收益、寻优或验收结论，owner 批准记录见 `OWNER-DECISION.json` 且仅绑定该快照/规则/样例。

## 已知问题

- 参数与规则基线已由 owner 曾玉飞于 2026-12-22 确认并冻结于快照 `B-v0.1-research-2040ff951dbca4d8`（规则 `B-v0.1`）；证据包 `OWNER-DECISION` 校验为 `owner_confirmed`/`frozen=true`，产品回放默认仍显示 `pending_owner_decision`。本票仍不做寻优，不宣称收益/胜率，测试与样本不构成交易建议。
- `apps/desktop/scripts/scan-credential-boundary.mjs` 独立运行时存在既有调用签名不一致问题（不属于本票写入边界，未修改）；凭证边界既有测试 `test/credential-boundary.test.mjs` 在 `npm test` 中通过。
- 所有样本为受控合成回放，仅验证规则链、风控与确定性，不构成交易建议或收益宣称。

## 本版不做清单

- 不实现寻优、参数搜索、收益/胜率/回撤宣称；本票只固化研究基线快照与确定性规则回放。
- 不接入 OKX 实盘/虚拟盘、真实行情网络、真实账户或凭证；只使用受控合成行情与既有离线 SQLite 端口。
- 不新增 IPC、参数/返回 schema、数据库迁移、UI 入口或领域错误码；不改既有共享契约/术语/架构文档与 `strategy-a-*`。
- 不实现后续需求：REQ-T4-02（无未来函数与信号时间后移的系统级扩展）、REQ-T4-03（信号交互展示与解释 UI）、REQ-T4-04（A/B 共用预算与唯一开仓所有者）留待各自票；本票仅覆盖 REQ-T4-01。
- 不编造或自行发明 owner 决定；`OWNER-DECISION.json` 逐项转录 owner 在 issue #55 的公开确认评论（comment 7976687311），绑定样例为 comment 7930101120。
- 本轮仅推送新 head 待复核；不 merge、不关闭 issue、不改 PR ready/draft 状态、不强推、不 squash/rebase、不删除远端分支，合并/清理/关闭由 PMBot 执行。

## 脱敏声明

- 全部 K 线、报价、账户与订单标识均为合成数据（`fixture` / `acct_issue_55` 等），未读取、输出、提交或打包任何真实凭证、密钥、Token、Cookie、连接串或账户隐私。
- 证据包与样本 JSON 不含绝对路径；日志与错误信息已脱敏（`npm run evidence:marker` 验证合成标记 0 命中）。
- 所有验证命令在拒绝网络访问的沙箱内执行。
