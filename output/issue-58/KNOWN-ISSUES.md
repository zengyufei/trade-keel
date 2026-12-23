# #58 已知问题与本版不做

## 基线说明（#192）

- 本分支从 `origin/main` 的 `8c8e162bf0dbce596bf93faa23b9356db9775115`（#192 `feat/be-39-audit-close` 合入后）新建，未在其上 rebase/squash。#192 已强化的审计写入纪律（`TradeRepository.appendAuditEvent` 必填字段与脱敏）被本票直接复用；B 的 `config.change` 与拒绝回执没有直写 SQL。
- 开工 worktree 的基线实测为 749/749（契约 G-06 归档的 302/302 为另一计数口径，以实测为准）；本票后 776/776。
- 本票未改 #39 已含的审计回放行为，仅按 #192 后的形制新增自己的审计调用。

## 已知限制（不阻塞本票验收）

1. **样本 S58-03 只落「余量不足」分支**：`risk_budget_exhausted` 已由专门用例证明；`risk_insufficient_balance` 共用同一 `checkBudgetAvailability`，由既有 A 侧用例覆盖，未另建 B 样本。
2. **未接实盘 / 虚拟盘**：B 与 A 一样只提交 `SandboxExecutor` 本地撮合；`submit_local` 为注入点，便于模拟回报丢失。OKX 写接口未接入，本票不涉及。
3. **所有者状态无界面**：见 `UI-CHECKS.md`（N/A）；`owner` 仅作为领域结果供后续 T8 消费。
4. **`owner_switch_blocked` 不是 `TradeError` 稳定码**：按契约它是切换错误细节（`OwnerSwitchBlockedError`），只允许出现在错误/展示层，禁止写入 `reason_code`；测试已静态 + 运行断言。
5. **并发保证依赖单写者串行化**：better-sqlite3 单写事务 + `order_intents` 主键 + `positions` 唯一索引；若未来引入多进程写库，需要重新评估。

## 本版不做（契约 §1 不变量）

- 不为 B 新建独立账本、独立风险额度或第二套阈值；
- 不让 A/B 并行自动开仓，不让未选中策略产生入场意图；
- 不连 OKX 写接口，不接实盘/虚拟盘；
- 不静默转移既有仓位，不在切换时自动平仓/撤单；
- 不扩展 AI/T7/T8，不新增可视化组件或界面规范；
- 不新增领域码（`AdmissionReasonCode` 仍 15 键，`SameCoinDomainCode` 仍 3 成员）；
- 不新增 IPC 通道、表列或第二迁移目录；v1–v5 迁移未改。

## 环境备注

- `apps/desktop/node_modules` 是本地测试用的符号链接（来自既有 worktree），**不提交**；提交前已清除。
- 交付按派单要求：仅本地提交，未 push、未开 PR、未请求评审、未合并、未关闭 #58。
