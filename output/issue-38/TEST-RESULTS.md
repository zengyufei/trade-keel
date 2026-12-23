# 测试结果（#38）

## 环境与命令

所有命令在 `apps/desktop/` 下执行，统一包裹：

```sh
sandbox-exec -p '(version 1) (deny network*) (allow default)' <command>
```

禁止真实账户、交易所、凭证与网络。测试注入假时钟与假调度器，不等待真实 30s。

## 前后用例数（实测）

| 时点 | 命令 | 用例数 |
| :--- | :--- | :--- |
| 基线 `c8ea1c2`（临时只读 worktree，链接同一依赖目录） | `npm run build && node --test test/*.test.mjs` | `tests 780 / pass 780 / fail 0` |
| 本票实现 | `npm test` | `tests 807 / pass 807 / fail 0` |
| A6 返工（仅测试与证据包） | `node --test test/*.test.mjs`（另以 `npm test` 复跑含扫描） | `tests 810 / pass 810 / fail 0` |

相对基线净增 30 个用例：实现阶段 +27（`trade-trusted-clock.test.mjs` 7、`trade-time-gate-service.test.mjs` 13、`trade-migration.test.mjs` 3、`trade-manual-desk.test.mjs` 2、`trade-strategy-a-entry.test.mjs` 2；`trade-strategy-b-entry.test.mjs` 的 S58-04 改写为 #38 语义，不新增计数）；A6 返工阶段 +3：策略 B 阻断用例扩展为「撤 strategy_b 入场单并释放 swing 占用」（替换不新增）、会话保护保留 +1、StrategyAEntry / StrategyBEntry 构造非函数 `time_gate` +2。

## 真实输出摘要

```text
> trade-keel-desktop@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit
exit 0

ℹ tests 810
ℹ pass 810
ℹ fail 0

静态扫描结果：0 违规        （目标 7，IPC 边界）
存储边界扫描结果：0 违规    （目标 15）
交易边界扫描结果：0 违规    （目标 112）

> trade-keel-desktop@0.1.0 evidence:marker
exit 0
合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中
```

## A 断言映射

| 断言 | 用例 |
| :--- | :--- |
| A1 时钟六类不可信 + 成功路径 | `trade-trusted-clock.test.mjs`：成功路径、缺/未知 source、observed 过旧/超前/非法、同步不健康/offset 超限/sync 过旧、判定时刻非法不抛异常、严格日历解析 |
| A2 四态映射 / 作用域隔离 | `trade-time-gate-service.test.mjs`：四态映射、三份窗口样本直读、作用域隔离 |
| A3 时区/夏令时/周末边界 | 既有 `trade-time-gate.test.mjs` 未改（8/8），门禁样本 S38-02 复用同一 `calculateSchedule` 期望 |
| A4 手动阻断、降险不受阻 | `trade-manual-desk.test.mjs`：#38 阻断用例（`trade_state_conflict` + `detail.reason_code`、零写入）+ 降险用例 |
| A5 策略 A | `trade-strategy-a-entry.test.mjs`：#38 A5（display_only / 撤单 / 释放占用 / 零意图 / 门禁回执） |
| A6 策略 B | `trade-strategy-b-entry.test.mjs`：#38/S58-04（统一门禁 display_only、零新意图零成交；种真实 strategy_b 未成交入场单 → order_state=canceled、swing_reserved 10→0；reduce-only 与 reduce_only 未声明的手动单不被清扫触碰） |
| A7 窗外触发窗内提交 / 手动撤单不碰降险 | A5 用例 + `#38 A7 手动未成交入场单在 A 门禁阻断时被撤销；降险订单不碰` |
| A8 fail closed | `trade-time-gate-service.test.mjs` S38-05 直读、清扫仍执行、只撤手动入场单 |
| A9 v7 Up/Down/隔离 | `trade-migration.test.mjs`：#38 v7 STRICT/PK/FK/CHECK、Down 有行回滚、双账户隔离 |
| A10 开关 | `trade-time-gate-service.test.mjs`：幂等/不同结果拒绝/失败注入原子回滚、关闭后放行、恢复后拒绝、S38-06 直读 |
| A11 快照按 G-05 接口 8 项（A11 计数表述差异见 KNOWN-ISSUES）+ 无副作用 | `trade-ipc.test.mjs`（逐字段白名单）+ A13 会话用例（快照前后不清扫） |
| A12 三入口同源 | A/B/手动用例均断言同一 `TimeGateResult` 的 `reason` / `domain_code` / `unlock` |
| A13 宿主节拍 | 假调度器推进 30s 触发清扫、stop 后不再触发、tick=0 不启动；会话 `refreshTimeGate` 窗口推进清扫且 deny 不重复清扫；S38-04 保护保留用例证明清扫只撤目标入场单，保护行与 reduce-only 单逐列不变 |
| A14 接线强制 | `trade-time-gate-service.test.mjs`（ManualDesk 缺省/非函数）、`trade-strategy-a-entry.test.mjs`（StrategyAEntry 非函数）、`trade-strategy-b-entry.test.mjs`（StrategyBEntry 非函数）均抛 `trade_invalid_argument`；既有入口用例注入开放态门禁后期望值不变 |

## 未改 `host-ipc.test.mjs` 的原因

该文件的快照断言针对宿主 `host:state`（`host_state` / `services` 等字段），不是交易 `trade:snapshot`；交易快照字段白名单由 `trade-ipc.test.mjs` 覆盖。810/810 全绿即证明宿主视角无回归。

## 未做

- 不等待真实 30s：节拍用 `node:test` 的假定时器与注入 clock。
- 无 UI 端到端：本票无界面切片（见 `UI-CHECKS.md`）。
