# Issue #60 / REQ-T6-02 意图准入判定与拒绝路径 — 验证记录

## 1. 基线与本次交付 SHA

- 基线：`5f1f79b2044fe845e584bbd80edb94d85aae7dc4`；分支：`feat-intent-admission-rejection`；PR #195。
- 上一轮实现提交：`3098035409253fffcfef1f258693729f46102bd7`（`fix(trade): harden intent admission rejection checks (#60)`）。
- **本轮冻结代码 SHA（仅代码 + 测试）**：`a31c5a28ac3fc0aedfd3412f3f28b564c1af8aa5`（`fix(trade): harden admission audit identity handling (#60)`）。
- **冻结代码推送后的远程 head**：`a31c5a28ac3fc0aedfd3412f3f28b564c1af8aa5`，由 `git ls-remote origin refs/heads/feat-intent-admission-rejection` 核验。
- 本文档提交后的最终远程 head 以 `git ls-remote` 与 PR #195 查询为准；本轮不合并、不自批、不部署。PR #195：<https://github.com/zengyufei/trade-keel/pull/195>。

## 2. 实现范围与边界

- 仅使用本地 fake-only 输入、合成快照与本机 SQLite；全程 OS 级禁网运行验证，不联网安装依赖、不连接真实交易接口、不读取真实凭证。
- `apps/desktop/src/trade/intent-admission.ts` 仍是纯判定模块：只读复用 #34/#35/#38 的权威实现，不持连接器、不提交订单、不占用或释放预算、不改阈值。
- 临时 `apps/desktop/node_modules` 链接只用于复用本机既有的 TypeScript 5.9.3 依赖目录；验证完成后、代码提交前已移除，链接未进入提交或工作树交付。
- 生产源码不写入评审报告中的样例文本；精确样例仅保留在既有测试中，通过常量与既有测试构造读取。

## 3. B4 / B5 与既有修复

- B4：`decision_id` 改为 `admission:<mode>:<account>:<16 位十六进制摘要>`，摘要由净化后的 mode、account、intent_id 以 FNV-1a 64 确定性计算；合法长标识仍可追溯，`decision_id` 长度有界。Repository sink 使用同一算法复核，避免伪造或拼接漂移。长合法 account / intent_id 的拒绝审计测试断言：真实 SQLite 恰好一行、`entity_id` 保留原合法意图标识、`request_id` 保留原关联标识、payload 中 `decision_id` 长度不超过 128，重复拒绝保持幂等。
- B5：外部输入在判定入口统一净化后进入 decision、事件 JSON 与 SQLite 落库。source 限制为既有枚举，intent / correlation 走安全引用校验，instId 走 `parseInstrument` 形态校验，mode / account 走作用域枚举与模式规则，actor 走白名单，时间走 `riskTime`；凭证形态前缀与大写标记式标识符按通用规则拒绝，不按单条样例文字硬编码。注入端口抛出的异常被捕获为 `unknown_state_reconcile_required`，原始异常文本不进入任何输出。
- 合法拒绝事件写入失败继续显式抛出，调用方可感知，不静默丢弃审计。缺 sink 或 `validateIntent` 失败时入口返回 `trade_invalid_argument`，不出现 `TypeError`。
- B2 保留：`instId` 缺失、非字符串、非法字符或格式不符一律在调用 allowlist 前返回 `trade_invalid_argument`。
- B3 保留：reduce / close / cancel 在来源、schema、快照新鲜度、account/config/positions 不完整时一律按 `increase_risk` 的 `unknown_state_reconcile_required` 拒绝；合法降风险通道仍不经过开仓闸门，预算与阈值快照只读不变。
- scope 一致性防护保留：sink 绑定作用域与事件作用域不一致时拒绝落库，不回退写原文；同一意图重复拒绝只保留一条 `risk.reject` 审计行。

## 4. 命令与退出码

除注明外，工作目录为 `apps/desktop`。禁网 profile：`sandbox-exec -p '(version 1) (deny network*) (allow default)'`。

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `npm run typecheck`（禁网 profile） | 0 | TypeScript 检查通过 |
| `npm run build`（禁网 profile） | 0 | 编译与 bundle 生成通过 |
| `node --test test/trade-intent-admission.test.mjs`（禁网 profile） | 0 | 34 tests / 34 pass / 0 fail |
| `npm test`（禁网 profile） | 0 | 542 tests / 542 pass / 0 fail；scan:ipc、scan:storage、scan:trade 均 0 违规 |
| `npm run scan:trade`（禁网 profile） | 0 | 84 个源码 / 构建产物目标，0 违规 |
| 仓库根目录 `git diff --check` | 0 | 无空白错误 |
| 禁网 IP 建连探针（禁网 profile） | 0 | `EPERM`，符合预期拒绝 |
| 本地 Node 执行探针（禁网 profile） | 0 | `local exec ok` |
| `git push origin HEAD:refs/heads/feat-intent-admission-rejection` | 0 | 冻结代码已推送至 PR #195 分支 |
| `git ls-remote origin refs/heads/feat-intent-admission-rejection` | 0 | 返回本轮冻结代码 SHA |

## 5. 验证结论与未验证项

- 结论：B4 组合 `decision_id` 已长度安全且可追溯；合法长标识的 SQLite 拒绝审计恰好一行且幂等；合法拒绝写入失败显式抛错。B5 覆盖的外部标识与异常文本在 decision、事件 JSON、SQLite payload / `request_id` / `entity_id` 中不回显，正常 ID 追溯保留。缺 sink 与 `validateIntent` 失败路径不抛 `TypeError`，B2/B3 与 scope 防护保持有效。
- 未验证项：真实 Electron GUI 与打包应用（本轮只改纯领域判定与测试，未改 host/IPC 路径）；真实交易接口与凭证（按边界禁止接入）；合并与部署（本轮禁止）。
