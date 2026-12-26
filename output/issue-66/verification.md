# #66 验证记录 — 门禁 12 条、A-01…A-16、N-01…N-08

口径来源：实现契约 v1（520 行，sha256 `cb303393ca6c97464bd62a4a53d78c4a855232abc94d0e7de328006e7f3ec6cb`）。所有命令在 `apps/desktop` 下以 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 执行。

## 1. 门禁 12 条（真实退出码）

| # | 命令 | 通过标准 | 实测退出码 | 实测结果 | 日志 |
| --- | --- | --- | ---: | --- | --- |
| 1 | `npm run typecheck` | 0 错误 | **0** | 无输出（`tsc --noEmit` 通过） | `logs/gate-01-typecheck.txt` |
| 2 | `npm test` | 全绿，既有测试数不得减少 | **0** | `tests 1038 / pass 1038 / fail 0`（基线 1017 **+21** 新用例，未减少）；`scan:ipc` / `scan:storage` / `scan:trade` 均 0 违规 | `logs/gate-02-npm-test.txt` |
| 3 | `npm run scan:credential` | 0 违规，阳性 3/3 | **0** | 阳性对照 3/3；SQLite 字节扫描命中 0 | `logs/gate-03-scan-credential.txt` |
| 4 | `npm run scan:live` | 0 违规，阳性 7 | **0** | 阳性对照命中 7 | `logs/gate-04-scan-live.txt` |
| 5 | `npm run scan:safety` | 0 违规，阳性 14 类 / 22 命中 | **0** | 阳性对照 14 类 / 22 命中 | `logs/gate-05-scan-safety.txt` |
| 6 | `npm run scan:compat` | 0 违规，阳性 17 类 / 23 命中 | **0** | 阳性对照 17 类 / 23 命中 | `logs/gate-06-scan-compat.txt` |
| 7 | `npm run scan:health`（新） | 0 违规，阳性对照 ≥1 | **0** | 违规 0；阳性对照 **18 类全部命中**（19 命中）；新增文件与 `dist/` 产物各 3 个，命中 0 | `logs/gate-07-scan-health.txt` |
| 8 | `npm run evidence:marker` | 0 | **0** | 合成标记未出现在快照 / IPC 错误 / 主进程日志 / DOM 文本 | `logs/gate-08-evidence-marker.txt` |
| 9 | `npm run drill:live-health`（新） | 十场景全过 | **0** | 十场景全过 + 事件流上限压力步；业务表与 `audit_events` 0 → 0 | `logs/gate-09-drill-live-health.txt`、`logs/drill-live-health.out.txt` |
| 10 | `npm run build` | 0 | **0** | `tsc` + esbuild 打包通过 | `logs/gate-10-build.txt` |
| 11 | 白名单 / 禁区核对 | diff 逐条落在 §9.1；禁区 0 diff；0 merge；未推；工作树干净 | **pass** | 白名单外 0；禁区各项 0；merge 0；上游未配置（未推送）；`git status --porcelain` 0 行 | `logs/gate-11-whitelist.txt` |
| 12 | 脱敏与表计数复核 | 证据包 0 凭证命中 + 阳性对照命中；六表 0 → 0 | **pass** | 证据文件 canary 命中 0、凭证形态字面量命中 0；阳性对照 canary 1 命中、凭证字面量 1 命中；七张表全部 0 → 0 | `logs/gate-12-redaction-tables.txt` |

既有门禁（`scan:ipc` / `scan:storage` / `scan:trade` / `scan:credential` / `scan:live` / `scan:safety` / `scan:compat`）的语义与断言**未改动、未放宽**；新脚本**未并入** `npm test` 主链（契约 §7.5 后项）。

## 2. A-01…A-16 逐条结论

| 编号 | 断言 | 实测 | 证据 |
| --- | --- | --- | --- |
| A-01 | 一致且新鲜 ⇒ `healthy` / `alerts=[]` / 绿色安全 / 不授予新增风险 / 不托管 | ✅ | `test/live-health.test.mjs`「A-01 一致且新鲜 ⇒ healthy / 无告警 / 允许绿色安全 / 永不授予新增风险」 |
| A-02 | 无历史且本轮非 healthy ⇒ 无成功时间 / 无对账结果 / 不给绿色安全 | ✅ | 同文件「A-02 无历史且本轮非 healthy …」 |
| A-03 | 读取失败 ⇒ `connection`/`query_failed` + `unknown` + 不给绿色安全；异常原文不进 `detail` | ✅ | `test/live-health-service.test.mjs`「A-03 端口读取抛错 …」；演练场景 3 |
| A-04 | `> 30_000` ⇒ `freshness`/`snapshot_stale` + `unknown` | ✅ | 领域层「A-04 快照超龄（>30_000 ms）…」；演练场景 4 |
| A-05 | 恰好 `= 30_000` **不**判过期；`30_001` 判过期 | ✅ | 领域层「A-05 新鲜度阈值是上界 …」；负向 N-01 / N-02 分别命中 A-05 / A-04 |
| A-06 | `observed_at` 缺失 / 不可解析 / `now < observed_at` ⇒ `snapshot_time_invalid` + `unknown` | ✅ | 领域层「A-06 观测时刻缺失 / 不可解析 / 落在判定时刻之后 …」；演练场景 5 |
| A-07 | `unknowns` 非空 ⇒ `consistency` 告警逐条，诊断 / 实体 / 文案与 #65 同名字段逐一相等，条数相等 | ✅ | 领域层「A-07 未知条目 ⇒ consistency 告警逐条 …」；演练场景 6（2 条 = 2 条） |
| A-08 | `rule_checks_evaluated=false` ⇒ `completeness` 告警 + `unknown`，不得声称健康 | ✅ | 领域层「A-08 对账未实际执行 …」；演练场景 7 |
| A-09 | 先 healthy（记 t1）再失败 ⇒ 成功时间仍 = t1 + `unknown` + 不给绿色安全 | ✅ | 服务层「A-09 先 healthy（记 t1）再失败 …」；负向 N-04 命中 A-09 |
| A-10 | 恢复后 healthy ⇒ 成功时间更新为恢复后时刻（≥ t1 且 ≠ t1） | ✅ | 服务层「A-10 恢复后 healthy …」；负向 N-05 命中 A-10；演练场景 8 / 9 |
| A-11 | 每条告警 `mode` 与 scope 一致、`occurred_at` 合法 ISO 8601 UTC、`request_id` 非空 | ✅ | 领域层「A-11 每条告警的 mode 与 scope 一致 …」 |
| A-12 | 注入合成凭证 canary 与凭证形态字面量 ⇒ 快照 / 告警 / 日志 0 命中；`request_id` 不含凭证键名 | ✅ | 服务层「A-12 注入合成凭证 canary …」；演练场景 10；门禁 12 证据包 0 命中 |
| A-13 | `audit_events` 与六业务表全程 0 → 0 | ✅ | 演练 `logs/drill-table-counts.json`（七张表 0 → 0）；测试「A-13 健康层零写入：三文件无任何落库调用标识」；负向 N-08 命中 A-13 |
| A-14 | 全场景 `new_risk_allowed=false` / `managed=false` | ✅ | 领域层与服务层各一条 A-14；演练「全场景不变式」段 |
| A-15 | `LIVE_HEALTH_PORT_IS_WRITE_FREE === true`（类型级 + 运行时）；健康三文件 0 写接口标识 / 0 凭证读取 / 0 落库调用 | ✅ | 服务层「A-15 端口类型级只读 …」；`scan:health` 零命中；类型级断言由 `npm run typecheck` 覆盖 |
| A-16 | 一次评估内告警按 `(category, diagnostic, entity, occurred_at)` 唯一；重复评估不产生重复条目 | ✅ | 领域层与服务层各一条 A-16；事件流去重与 100 上限压力步 |

## 3. N-01…N-08 负向验证

方法：`cp` 备份 → 精确锚点注入（锚点唯一命中）→ 重建 → 跑两个新测试文件（记录**变红用例名**）→ 原样还原 → 重建 → sha256 前后一致 + `git diff -- <file>` 为空 → 复跑全绿。日志见 `logs/negative/N-01…N-08.log` 与 `logs/negative/negative-summary.json`。

| 编号 | 变异 | 预期变红 | 实测变红用例 | 变红退出码 | 还原后 sha256 一致 | 还原后 `git diff` 空 | 复跑退出码 |
| --- | --- | --- | --- | ---: | --- | --- | ---: |
| N-01 | 新鲜度 `>` 改 `>=` | A-05 | A-01、A-05（+ 两条 tracker 用例因阈值同时被影响） | 1 | 是 | 是 | 0 |
| N-02 | 阈值放大到 60_000 | A-04 | A-04、A-05 | 1 | 是 | 是 | 0 |
| N-03 | provider 抛错被吞成 healthy | A-03 | A-03、A-09、事件流上限用例 | 1 | 是 | 是 | 0 |
| N-04 | 失败时清空 `last_successful_reconcile_at` | A-09 | A-09、tracker 用例 | 1 | 是 | 是 | 0 |
| N-05 | 恢复后不更新成功时间 | A-10 | A-10、A-09、tracker 用例 | 1 | 是 | 是 | 0 |
| N-06 | 告警 `detail` 拼接原始异常文本 | A-03、A-12 | A-03、A-12 | 1 | 是 | 是 | 0 |
| N-07 | `green_safety_allowed` 直接取 true | A-02、A-09 | A-02、A-03、A-04、A-07、A-08、A-09 | 1 | 是 | 是 | 0 |
| N-08 | 健康层写入 `audit_events` | A-13 | A-13、A-15 | 1 | 是 | 是 | 0 |

还原证明（sha256 前后一致，完整值见 `logs/negative/negative-summary.json`）：

| 编号 | 还原前 sha256 | 还原后 sha256 |
| --- | --- | --- |
| N-01 | `0ad0c6d2a8e1598d…` | `0ad0c6d2a8e1598d…` |
| N-02 | `0ad0c6d2a8e1598d…` | `0ad0c6d2a8e1598d…` |
| N-03 | `22b22c61b78a1966…` | `22b22c61b78a1966…` |
| N-04 | `0ad0c6d2a8e1598d…` | `0ad0c6d2a8e1598d…` |
| N-05 | `0ad0c6d2a8e1598d…` | `0ad0c6d2a8e1598d…` |
| N-06 | `22b22c61b78a1966…` | `22b22c61b78a1966…` |
| N-07 | `0ad0c6d2a8e1598d…` | `0ad0c6d2a8e1598d…` |
| N-08 | `22b22c61b78a1966…` | `22b22c61b78a1966…` |

> 说明：部分变异会让**多于一条** A 断言变红（例如 N-01 的 `>=` 同时把「恰好 30_000」判成过期，连带 A-01 变红）。契约要求「至少一条 A 断言变红」，多于一条不构成放宽。

> N-08 的变异形态：以内存 sink 模拟 `appendAuditEvent` 落库调用（健康层出现写审计行的路径）。A-13 的断言是「健康三文件零落库调用标识」，该变异直接使其变红；由于服务层本身不持有数据库连接，落库调用在运行时不可能真正发生，这一点在 `IMPLEMENTATION-REPORT.md` §5 已登记为未验证口径。

## 4. 演练十场景结论（`npm run drill:live-health`，退出码 0）

| # | 场景 | level | 告警 | 绿色安全 | 最后成功对账时间 |
| --- | --- | --- | --- | --- | --- |
| 1 | 一致且新鲜 | healthy | 无 | true | `2026-12-27T00:00:00Z`（有） |
| 2 | 首次无历史 | unknown | connection / freshness / completeness | false | null（`has_reconcile_result=false`） |
| 3 | 读取失败（断网） | unknown | connection(`query_failed`) 等 | false | 保留断网前值 |
| 4 | 数据过期 | unknown | freshness(`snapshot_stale`) 等 | false | 保留历史值 |
| 5 | 观测时间无效 | unknown | freshness(`snapshot_time_invalid`) 等 | false | 保留历史值 |
| 6 | 未知条目 | unknown | consistency **2 条**（逐条沿用 #65） | false | 保留历史值 |
| 7 | 对账未实际执行 | unknown | completeness(`rule_checks_not_evaluated`) | false | 保留历史值 |
| 8 | 恢复重连 | healthy | 无 | true | `2026-12-27T00:00:40Z`（≥ 断网前） |
| 9 | 失败不清空历史 | unknown | connection 等 | false | `2026-12-27T00:00:40Z`（未清空） |
| 10 | 脱敏 | unknown | connection 等 | false | null（新持有者） |

附加断言：全场景 `new_risk_allowed=false` / `managed=false`；六业务表 + `audit_events` 0 → 0；一次评估内告警四元组唯一；注入 120 次评估后事件流只剩 **100** 条。

## 5. 表计数

`logs/drill-table-counts.json`：`positions` / `orders` / `order_intents` / `fills` / `risk_state` / `trading_accounts` / `audit_events` 七张表演练前后均为 **0 行**。详见 `table-counts.md`。

## 6. 证据脱敏

- 证据包（`output/issue-66/**`）对合成凭证 canary 命中 **0**、对凭证形态字面量命中 **0**（门禁 12 实测，逐文件计数见 `logs/gate-12-redaction-tables.txt`）。
- 阳性对照：同一检测规则对探针文本命中 canary **1** 次、凭证形态字面量 **1** 次，证明零命中不是空转。
- 演练与日志中的账户号只以命名空间标签出现（`实盘/acct#17`，即模式名 + 账户号长度），不回显账户号明文。
