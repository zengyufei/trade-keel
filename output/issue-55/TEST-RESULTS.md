# Issue #55 / REQ-T4-01 验证结果（脱敏）

**待 owner 决策：参数未冻结，本票不得宣称参数已批准或验收通过**

- `rule_version`：`B-v0.1`
- `semantics_version`：`B-v0.1-contract-v1`
- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`
- 参数状态：`pending_owner_decision`（`frozen: false`，`owner_decision_ref: null`）
- 分支：`zengyufei/trade-keel-55-strategy-b`
- 基点提交（开始实现前 HEAD）：`b955522a5086a97b5344c5080f6066c1e11839c4`
- 验证代码 SHA：`c17f894d14d3f08c692a824e9d76ebc5fbca26e3`（tree `33d29edf29498c0c2b6129e4be99128aadfae14a`）
- 日期：2026-12-22
- 环境：macOS（darwin 27.0.0）、Node.js v24.11.1、离线依赖仅用于本地命令（无 `npm install`/联网下载）；所有应用命令均在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行。

## 1. 完整回归与边界扫描

命令（在 `apps/desktop/`）：

```bash
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test
```

结果：退出码 `0`。

| 项目 | 结果 |
| :--- | :--- |
| `npm run build`（`tsc` + bundle + 复制 renderer 静态资源） | 通过；`bundled: dist/preload/preload.js, dist/renderer/renderer.js` |
| `node --test test/*.test.mjs` | 总计 `690`，通过 `690`，失败 `0`，跳过 `0`，取消 `0`，todo `0` |
| `npm run scan:ipc` | 静态扫描结果：`0 违规` |
| `npm run scan:storage` | 存储边界扫描结果：`0 违规` |
| `npm run scan:trade` | 交易边界扫描结果：`0 违规` |
| 策略 A v0.1/v0.2、same-coin-priority、sizing/exit 等既有测试 | 全部通过，未改动既有测试文件 |
| IPC 清单/Preload 契约、SQLite 迁移/存储、凭证边界既有测试 | 全部通过；未新增 IPC 通道、参数/返回 schema、数据库迁移或领域码 |

## 2. 类型检查

```bash
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck
```

结果：退出码 `0`，无输出错误。

## 3. 策略 B 专属自动化测试

```bash
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node --test test/trade-strategy-b-indicators.test.mjs \
  test/trade-strategy-b-params.test.mjs \
  test/trade-strategy-b-v01.test.mjs
```

结果：退出码 `0`；总计 `27`，通过 `27`，失败 `0`，跳过 `0`。

| 测试文件 | 测试数 | 覆盖摘要 |
| :--- | ---: | :--- |
| `trade-strategy-b-indicators.test.mjs` | 4 | MACD/RSI/ATR 与独立手工前缀逐项一致；未收盘/缺根/窗口不足 `observable_only` 且未来 K 线不改变历史值；摆动点严格 3+3、平高平低不算与确认时刻；量 `<0.9×20 根中位数` 严格边界与偶数窗口中位数定义 |
| `trade-strategy-b-params.test.mjs` | 5 | 参数键顺序/`Object.freeze`/固定值；`snapshot_id` 可复算与 canonicalJson；默认 `pending_owner_decision`；`evaluateOwnerDecision` fail closed（含自填 `frozen:true`、错快照、错规则、空引用）；`OWNER-DECISION.json` 初始 pending 且 README 顶部待 owner 决策标注 |
| `trade-strategy-b-v01.test.mjs` | 18 | 基础多空镜像；1h/1d/前一日关键区与方向过滤；摆动确认时序；背离与等级/量边界；Fib 影线/第 12、13 根；三类失效与失效后重扫；止损/sizing/入场门禁；成交价来自报价；保护未确认 fail closed；同 Bar 止损优先；同时到 66.7 直接全平；部分成交补量与缩量幂等；dust 整仓全平；移动只收紧不放宽与无持仓时限；无未来函数与重复回放 JSON 深相等 |

## 4. 合成样本复算

```bash
# 仓库根目录
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node output/issue-55/samples/generate-samples.mjs
```

结果：退出码 `0`，输出 `generated 42 replay samples + 2 auxiliary snapshots`；脚本内全部断言通过后写出 `sample-S01..S42.json`、`indicators-snapshot.json`、`params-and-owner-gate.json`。映射表见 `SAMPLES.md`。

## 5. OWNER-DECISION 与参数门校验结果

- `output/issue-55/OWNER-DECISION.json` 初始记录：

```text
status=pending_owner_decision, decision_owner=null, decided_at=null,
approved_snapshot_id=null, approved_rule_version=null,
approval_of_values=null, binding_samples=[], decision_ref=null
```

- `evaluateOwnerDecision(OWNER-DECISION.json, B-v0.1-research-2040ff951dbca4d8)` → `state=pending_owner_decision`、`frozen=false`，`missing+mismatch>0`。
- `params-and-owner-gate.json` 中 15 种非法/伪造/自填已冻结记录全部 fail closed 为 `pending_owner_decision`；仅完整有效 owner 记录（显式 `approval_of_values=true`、非空 `binding_samples`/`decision_ref`、匹配快照/规则版本且无自填 `frozen`）才判 `owner_confirmed`。
- 测试通过、样本复算通过或本文件均不代表 owner 已批准；无真实 owner 决定时该记录保持 pending。
- 校验入口：`node --test test/trade-strategy-b-params.test.mjs`。

## 6. 脱敏与断网验证

| 检查 | 命令 | 结果 |
| :--- | :--- | :--- |
| 合成标记脱敏链路 | `sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run evidence:marker` | 退出码 `0`；合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中（均为 0 命中），错误展示为 `连接失败：[REDACTED]` |
| 断网沙箱探测 | `sandbox-exec -p '(version 1) (deny network*) (allow default)' node -e "fetch('https://example.com')..."` | 退出码 `3`；`NETWORK_DENIED:ENOTFOUND`，确认应用/验证命令在无网络下运行 |
| 凭证边界 | 既有 `test/credential-boundary.test.mjs`（`npm test` 内） | 通过；未读取/输出/提交/打包真实凭证 |

## 7. 变更文件清单（仅本票允许范围）

实现与测试：

- `apps/desktop/src/trade/strategy-b-params.ts`（新增）
- `apps/desktop/src/trade/strategy-b-indicators.ts`（新增）
- `apps/desktop/src/trade/strategy-b-v01.ts`（新增）
- `apps/desktop/src/trade/index.ts`（仅追加策略 B 导出）
- `apps/desktop/test/strategy-b-fixtures.mjs`（新增）
- `apps/desktop/test/trade-strategy-b-indicators.test.mjs`（新增）
- `apps/desktop/test/trade-strategy-b-params.test.mjs`（新增）
- `apps/desktop/test/trade-strategy-b-v01.test.mjs`（新增）

证据包：

- `output/issue-55/README.md`
- `output/issue-55/CONTRACT-v1.md`（契约副本，逐字一致）
- `output/issue-55/PARAMETERS.md`
- `output/issue-55/OWNER-DECISION.json`（pending）
- `output/issue-55/SAMPLES.md`
- `output/issue-55/TEST-RESULTS.md`
- `output/issue-55/samples/generate-samples.mjs` 及 `sample-S*.json`、`indicators-snapshot.json`、`params-and-owner-gate.json`

边界核对：未修改既有 `strategy-a-*`、共享契约/术语/架构文档、IPC/preload/renderer、存储迁移、领域错误码、`package.json` 依赖；未提交 `node_modules` 临时软链；未新增网络/真实账户/凭证访问。

## 8. 已知问题与说明

- 参数与规则为研究快照，Q3 仍待 owner 决策，未冻结；本票不做寻优、收益或胜率宣称。
- `apps/desktop/scripts/scan-credential-boundary.mjs` 独立运行时因既有调用参数与当前 `loadCredentialVault(profilePath, slot)` 签名不一致而抛 `credential_connector_unknown`；该脚本不在 `npm test` 链且属于本票写入边界之外，未改动。凭证边界既有自动化测试 `test/credential-boundary.test.mjs` 已通过。
- 所有 K 线、报价、账户均为受控合成数据；`output/issue-55/` 内不含绝对路径、密钥、Cookie、Token 或真实账户隐私。
