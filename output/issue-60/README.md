# Issue #60 / REQ-T6-02 意图准入判定与拒绝路径 — 验证记录

## 1. 基线与本次交付 SHA

- 基线：`5f1f79b2044fe845e584bbd80edb94d85aae7dc4`；分支：`feat-intent-admission-rejection`；PR #195。
- 原实现提交：`c995d11d90aa40e203fe8bffbe35aca19ea77f61`。
- **本次冻结实现 SHA（代码 + 测试）**：`3098035409253fffcfef1f258693729f46102bd7`（`fix(trade): harden intent admission rejection checks (#60)`）。
- **实现冻结 SHA（代码 + 测试）**：`3098035409253fffcfef1f258693729f46102bd7`。
- **Head SHA 核验记录**：`9ea399a4ae67ada619ccb33f531d7bc8f2637b8d` 时，`gh pr view 195` 确认 PR head 与本地一致且状态 `OPEN`；此后仅本 README 的记录字段有更新，最终 PR head 以本次 README 提交后的 `git rev-parse HEAD` / GitHub 查询为准。PR #195：<https://github.com/zengyufei/trade-keel/pull/195>；不合并、不自批、不部署。

## 2. 实现与边界

- `apps/desktop/src/trade/intent-admission.ts` 继续作为纯准入判定模块，仅复用本地风险 / 预算 / 时间计算，不持网络客户端，不提交订单、不占用预算、不改阈值；只处理本地 fake-only、OS 级禁网及合成快照场景。
- B1：`sanitizeIdentity` 统一生成来源、意图引用、关联引用、模式、账户、操作者与时间的净化白名单值。source 仅允许 `manual` / `strategy_a` / `strategy_b`，否则为 `unknown`；intent 引用经 `riskReference`，非法值为 `invalid`；correlation 非法则省略；scope 的 mode/account 非法则使用安全占位；actor 限枚举；时间用 `riskTime` 检验，非法时使用安全时间。decision id、返回判定和事件共同使用这份身份。Repository sink 对拒绝事件逐字段防御校验，并校验事件 mode/account 与绑定 scope 一致；scope 不一致或事件不合法时拒绝写入，不回退落原文。拒绝审计保持 `risk.reject`、`order_intent` 五要素与原有 payload 白名单，event id 幂等。
- B2：`validateIntent` 在 allowlist 调用前校验 `instId` 是非空字符串且 `parseInstrument` 接受的仓库格式；缺失、非字符串、非法字符或不支持格式统一返回 `trade_invalid_argument`。
- B3：降风险、平仓与撤单快捷放行前统一校验快照 source/schema、as_of 新鲜度、config 版本与 armed 类型、account/halt flags；这些状态不完整时返回 `unknown_state_reconcile_required`。reduce/close/cancel 还要求 known 且可解析 positions；降风险方向/数量仍由持仓事实验证。合法路径仍不经过开仓白名单、时间窗、预算及风险阈值；预算和快照保持只读。
- 不新增大写码、不合并相邻码、不改阈值及 #34/#59 接口语义；判定模块不导入 #59 transport/连接器、不持网络客户端。

## 3. 脱敏与 SQLite 证据

- 定向测试使用中性唯一哨兵 `SENTINEL_MARKER_ISSUE_60_MUST_NOT_LEAK_0123456789!`（非凭证格式），置于 source、intent_id、correlation_id、account、instId、actor 与异常文本等输入。
- 测试断言判定和事件 JSON、SQLite audit 行（含 payload）、`request_id` 与 `entity_id` 均不含哨兵；非法引用落为 `invalid`，非法来源为 `unknown`，非法 correlation 不写，非法时间使用安全占位。
- 真实本地 SQLite 迁移库测试验证拒绝事件仍幂等且恰好一行，`action='risk.reject'` / `entity_type='order_intent'` / 五要素字段齐全，重复拒绝不会增加行。另验证非法事件及 scope 与 sink 绑定 scope 不一致时零落库。

## 4. 命令与退出码

验证均在 macOS `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下运行，复用本机既有依赖符号链接，未联网安装；链接在提交前移除。

| 命令（工作目录 `apps/desktop`，除注明外） | 退出码 | 结果 |
|---|---:|---|
| `sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck` | 0 | TypeScript 检查通过 |
| 同 profile `npm run build` | 0 | 构建通过 |
| 同 profile `node --test test/trade-intent-admission.test.mjs` | 0 | 31 tests / 31 pass，含新增 B1/B2/B3 |
| 同 profile `npm test` | 0 | build 通过；539 tests / 539 pass；scan:ipc、scan:storage、scan:trade 均 0 违规 |
| 同 profile `npm run scan:trade` | 0 | 84 个源码 / 构建产物目标，0 违规 |
| 仓库根目录 `git diff --check` | 0 | 无空白错误 |
| 同 profile 禁网探针建连 | 0 | `DENIED EPERM`（预期拒绝） |
| 同 profile 本地 Node 执行探针 | 0 | `local exec ok` |

## 5. 变更前问题及新增覆盖

- B1 修复未校验引用可能回显到判定、事件与审计字段；新增哨兵 JSON/SQLite 断言、sink 非法字段拒绝、scope 一致性拒绝及幂等检查。
- B2 修复缺少 `instId` 形态检查导致非法输入进入 allowlist；新增缺失、null、数值、空白、非法字符、无效格式和非标量测试，并验证 allowlist 调用数为 0；合法未授权 instrument 仍维持既有码。
- B3 修复减风险/平仓/撤单早于快照信任校验放行；新增非 synthetic source、schema 错误、快照缺失/空、as_of 无效/陈旧、account/config/positions unknown 矩阵，以及合法降风险放行与 budget/snapshot 前后只读断言。

## 6. 既有理由码与未验证项

- 对外仍使用契约既有小写 reason code；`trade_invalid_argument` 用于输入形态错误，`unknown_state_reconcile_required` 用于快照/账户/配置可信度不足，`risk_unknown_position` 保持增风险路径未知持仓语义。
- 本轮定向测试 `node --test test/trade-intent-admission.test.mjs`：退出码 0，31/31 通过；`npm run typecheck`：0；`npm run build`：0；`npm test`：0，539/539 通过；`npm run scan:trade`：0；`git diff --check`：0；禁网建连探针：0（`DENIED EPERM`）；本地执行探针：0。
- 未验证项：真实 Electron GUI / 打包应用（本票只涉及纯领域判定，未改变 host/IPC 路径）；未连真实交易接口。
