# ADR-0005: 行情契约版本协商与 K 线收盘状态语义

- **状态**：Proposed
- **日期**：2026-12-04
- **决策者**：ArchBot（草案，待人类管理员确认）
- **关联 Issue**：#6（REQ-M0-01）

## 1. 背景与问题（Context）

ADR-0003 已确定 Kline 与 Trade 独立发版、以版本化行情契约协作，但没有定义三件互相耦合的事：契约版本不兼容时消费方该做什么、未收盘 K 线（`provisional`）能否进入信号计算、收盘后交易所修订同一根 K 线时如何区分「修订」与「新增」。REQ-M0-01 的契约草案必须先把这三条定成可被后续 Track 直接引用的条文，否则 #9 无法构造异常样本，实现方也会各自解释。

## 2. 关键权衡因素（Decision Drivers）

- 风控优先：默认拒绝，而不是猜测兼容或静默降级。
- 策略正确性：产品方案 §3.1 只允许使用已确认的收盘 K 线。
- 可判定：每条规则都要能被样本校验脚本判真假，不能依赖人工判断。

## 3. 备选方案（Considered Options）

1. **主版本严格匹配 + 收盘状态显式 + revision 递增**：不兼容即拒绝；`provisional` 只展示；`closed` 可被更高 `revision` 的 `closed` 覆盖。
2. 字段级兼容（缺字段给默认值、旧版本继续可用）：实现简单，但会让消费方在不知情时使用语义已变的数据。
3. 用「同一根第二次出现」表示修订，不引入 `revision`：消费方无法区分修订与重复投递，也无法判断回退。

## 4. 最终决策（Decision Outcome）

采用**方案 1**。契约版本为 `kline.contract/v1`，只有主版本参与兼容判断；`candle.state` 取 `provisional` | `closed`；同一 `candle_key` 的 `revision` 严格递增，`closed` 不得回退为 `provisional`。判定细节与字段见 `docs/architecture/market-data-contract-v0.1.md`。

## 5. 影响与代价（Consequences）

- **消费方义务（可被 #9 与后续 Track 直接引用）**：主版本不兼容时，消费方必须拒绝依赖该数据开新仓（REQ-G-02）；`409 CONTRACT_VERSION_UNSUPPORTED` 只是传输层表达，不构成该义务的替代，消费方也不得改为直连数据库或直连 OKX 取数（OOS-005）。
- **信号输入边界**：策略、A/B 与任何自动化只消费 `state=closed` 的 K 线；`provisional` 仅供展示与指标预热，不进入信号计算。
- **修订语义**：`closed` 可被更高 `revision` 的 `closed` 覆盖，不得回退为 `provisional`；消费方按 `revision` 递增识别修订，不得当作新增 K 线；`close_time` 必须是 `open_time + bar 时长` 的派生量，不一致即无效样本。
- **正向收益**：不兼容与数据质量问题的表现是「明确拒绝 + 可判定」，而不是静默降级。
- **已知代价**：每次不兼容升级都要双方同时改版本；交易所修订会迫使下游重算，需要额外异常上报路径。

## 6. 重新评估触发条件（Revisit Trigger）

出现必须在同一次发版内兼容两种字段语义的强需求，或交易所修订频率导致下游无法稳定消费时，重新评估；变更需新建更高编号 ADR 并将本文件标为 `Superseded`。
