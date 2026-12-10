# Issue #45 外部/手动仓风险覆盖（base `cc3d83cc980ec8458c5fa6eaf2069d9f40de0991`）

## 现有路径

`StrategyAEntry.assessRisk` 在策略入场写事务中按 `(mode, account_id)` 查询所有未平仓位，并将 `position_id`、`instId`、`ownership`、数量传入 `StrategyRiskEvidencePort.snapshot`。`verifyAccountRiskObservation` 要求快照逐一、唯一覆盖持仓，核对账户/模式、归属、数量、止损、标记价、未入账费用与资金费以及同一时点/新鲜度；未覆盖、重复、冲突或无法核对时返回 unknown，入口以 `risk_unknown_position` 拒绝并不调用撮合。

已知限制：本仓库没有交易所同步器或外部账户快照生产者；本票只能验证既有证据端口的 fail-closed 契约，不声称已实现远端仓位自动发现。`position-view.ts` 已把 `ownership=external` 展示为外部持仓，并将其策略归属视为未知。

## 本票验证

- 风险快照单测加入策略、手动沙盘仓（库内 `ownership=strategy`，由沙盘 manual 的来源/归属判定识别）与外部仓（`ownership=external`）三类持仓混合样本，确认三笔 stop-risk 均被完整计入。
- 遗漏外部仓、ownership 冲突、止损字段缺失均使快照校验失败。
- 真实 `StrategyAEntry.enter` 用例插入同账户外部仓；风险证据缺失时返回 `risk_unknown_position`，撮合调用数为零，外部仓数量保持不变且无新订单，验证入口在没有完整风险证据时无法创建任何减仓动作。
- 未改共享契约、UI、schema、IPC、#34 风险/停机实现；只验证既有 `AccountRiskObservation` 和 `evaluateAccountRisk` 路径。

## 已执行门禁

- `npm ci`：exit 0。
- `npm run typecheck`：exit 0。
- `npm run build`：exit 0。
- `npm test`：491/491，exit 0（包含三个扫描器；IPC/storage/trade 各 0 违规）。
- 无 schema/migration 改动，不需迁移测试。
- 仓库级 `git diff --check cc3d83cc980ec8458c5fa6eaf2069d9f40de0991..HEAD`：exit 0。

未验证项：实际交易所外部仓快照采集、策略/手动仓全部 stop-risk 输入的生产提供方；仓库当前没有自动退出/减仓提交路径，本票没有验证该路径，也没有验证外部改仓后的对账恢复管理。本票不新增数据源。
