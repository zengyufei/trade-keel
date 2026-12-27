# #66 验证记录 — 门禁 14 条、A-01…A-28、N-01…N-09 / N-09R11 / MY-01 / MY-02、V 主进程侧

契约版本：**v1 + R2 + … + R10 + R11**（冲突处以 R11 为准；R11 未覆盖的旧条款全部有效）。逐份实算核对（开工前与收尾各一次）：

| 版本 | 行数 | 字节 | sha256 |
| --- | ---: | ---: | --- |
| v1 | 520 | 34446 | `cb303393ca6c97464bd62a4a53d78c4a855232abc94d0e7de328006e7f3ec6cb` |
| R2 | 235 | 21397 | `6ddff7d6fb442054bee0ab70f3fe3bee6fb905f66cbc567f139e755654ac460f` |
| R3 | 68 | 8383 | `523374be6597398a9e41706e37a5781b3078b55171f940bfd904e12ffd37717d` |
| R4 | 117 | 9147 | `7af6f0372729eae691db19d910522aa5ed76aed713007dddc6e84b39187f16dc` |
| R5 | 220 | 18341 | `687108c59c0c31db193982443e67eb3aa56f4dcb6864a604d19cb50838215dab` |
| R6 | 207 | 17051 | `2420402b27be9c2e895588196207e0422dc1ff20681dd0057bc37b79c67c68fb` |
| R7 | 113 | 8328 | `dd3eae31ec6a72e5e29dba4695065c1cbba4394e61bcface91b1a7349324a7b9` |
| R8 | 72 | 4691 | `43eab4d89df18309ed9ac4e0d970b651bce6fdd91c69424d246548726f85280b` |
| R9 | 105 | 8279 | `2bcf3660a093b2b5de48f6093a64fda3f15c04bbf7704c2d23a1f790df157deb` |
| R10 | 63 | 5590 | `91d11f8dff3a90149bd44df9f4446198c054d00020d35d8a8a72d150ef5d8f14` |
| R11 | 84 | 7600 | `816c7b3c92d1af44ea803892d6bce1798fdf6011c38072d21f584df2d8cf53f0` |

R7 / R8 / R10 只约束切片 B 设计侧，R9 交付切片 A+（生产装配），R11 交付切片 A++（来源字段、适配器加固与证据更正）；A++ 不改前 10 字段、通道与错误码。

所有命令在 `apps/desktop` 下以 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 执行。

## 1. 门禁 14 条（真实退出码）

| # | 命令 | 通过标准 | 实测退出码 | 实测结果 | 日志 |
| --- | --- | --- | ---: | --- | --- |
| 1 | `npm run typecheck` | 0 错误 | **0** | 无输出（`tsc --noEmit` 通过） | `logs/gate-01-typecheck.txt` |
| 2 | `npm test` | 全绿，既有测试数不得减少 | **0** | `tests 1076 / pass 1076 / fail 0`（切片 A+ 1069 → A++ **+7** 用例，未减少）；`scan:ipc` / `scan:storage` / `scan:trade` 均 0 违规 | `logs/gate-02-npm-test.txt` |
| 3 | `npm run scan:credential` | 0 违规，阳性 3/3 | **0** | 阳性对照 3/3；SQLite 字节扫描命中 0 | `logs/gate-03-scan-credential.txt` |
| 4 | `npm run scan:live` | 0 违规，阳性 7 | **0** | 阳性对照命中 7 | `logs/gate-04-scan-live.txt` |
| 5 | `npm run scan:safety` | 0 违规，阳性 14 类 / 22 命中 | **0** | 阳性对照 14 类 / 22 命中 | `logs/gate-05-scan-safety.txt` |
| 6 | `npm run scan:compat` | 0 违规，阳性 17 类 / 23 命中 | **0** | 阳性对照 17 类 / 23 命中 | `logs/gate-06-scan-compat.txt` |
| 7 | `npm run scan:health`（R2 扩展） | 0 违规，阳性对照 ≥1 | **0** | 违规 0；阳性对照 **24 类 / 29 命中**；覆盖 domain 3+3、ui 2+2、renderer 15 个源文件，逐文件命中 0；`renderer health files: 0（切片 B 尚未落地 ⇒ 落地后需复跑）` | `logs/gate-07-scan-health.txt` |
| 8 | `npm run evidence:marker` | 0 | **0** | 合成标记未出现在快照 / IPC 错误 / 主进程日志 / DOM 文本 | `logs/gate-08-evidence-marker.txt` |
| 9 | `npm run drill:live-health`（v1 新） | 十场景全过 | **0** | 十场景全过 + 事件流上限压力步；业务表与 `audit_events` 0 → 0 | `logs/gate-09-drill-live-health.txt`、`logs/drill-live-health.out.txt` |
| 10 | `npm run build` | 0 | **0** | `tsc` + esbuild 打包通过 | `logs/gate-10-build.txt` |
| 11 | 白名单 / 禁区核对（切片 A++ 版，R11 §6） | `c240b8ab..HEAD` 严格等于 R11 白名单；禁区 0 diff；`docs/**` 仅 §10.7 授权一行；0 merge；未推；工作树干净 | **pass** | 基线 `c240b8ab`、受检 HEAD `d6d0fec`（实现 + 证据 2 提交）；白名单外 0；禁区 diff 0（含 `src/renderer/**`、`src/preload/**`、`src/trade/**`、`contracts/**`、`GLOSSARY.md`、`AGENTS.md`、`package.json`、`.github/**`、`.env*`、其它脚本）；`docs/**` 仅 `desktop-ipc-contract.md` §10.7 **+1/−0**；merge 0；首提交父 = `c240b8ab`；上游未配置（未推送）；`git status --porcelain` 0 行 | `logs/gate-11-whitelist.txt` |
| 12 | 脱敏与表计数复核 | 证据包 0 凭证命中 + 阳性对照命中；七表 0 → 0 | **pass** | A++ head 复跑：证据文件 39；canary 0、凭证形态字面量 0；阳性对照 canary 1、字面量 1；七张表全部 0 → 0 | `logs/gate-12-redaction-tables.txt` |
| 13 | R2 通道登记与视图测试（新） | 六测试文件全绿；通道数 1；manifest 与文档末位一致；`scan:ipc` 0 | **pass** | A++ head 复跑：`node --test` 六文件 `tests 77 / pass 77 / fail 0`（含 A-28）；`live:health` 恰好 1 条 / 清单共 13 条；`IPC_MANIFEST` 末位 = 文档 §3 表末行 = `live:health`；`trade-time-gate-set-ipc.test.mjs` 未修改且 I-1 / I-7 自然转绿；`scan:ipc` 0 | `logs/gate-13-ipc-channel.txt` |
| 14 | 文档逐字追加核对（R11 §1.5：R4 §2.1/§2.2 + R5 §10.7，授权一行） | `row-3` / `row-5` 逐字节等于 R4；§10.7 剥离 R11 授权行后逐字节等于 R5；位置一致；docs 只此一文件且仅 +1/−0 | **pass** | A++ head 复跑 `overall: PASS`；`row-3` = `618050b8…ce6fb6`、`row-5` = `a81c5d27…fe5b5c`；§10.7 剥离授权行后 = `11ddc4ac…0cd2b5`（expected 与 doc 两侧 sha256 相同）；剥离行恰为 R11 授权 `data_source` 一行；docs numstat **1 / 0**；位置一致；`docs/**` 相对 `c240b8ab` 仅此一行 | `logs/gate-14-doc-append.txt` |

既有门禁（`scan:ipc` / `scan:storage` / `scan:trade` / `scan:credential` / `scan:live` / `scan:safety` / `scan:compat`）的语义与断言**未改动、未放宽**；`scan:health` 由 v1 扩展到视图 / preload 桥 / 渲染层，v1 规则一条未删；`scan:health` / `drill:live-health` **未并入** `npm test` 主链（契约 §7.5 后项）。

## 2. A-01…A-17 逐条结论

| 编号 | 断言 | 实测 | 证据 |
| --- | --- | --- | --- |
| A-01 | 一致且新鲜 ⇒ `healthy` / `alerts=[]` / 绿色安全 / 不授予新增风险 / 不托管 | ✅ | `test/live-health.test.mjs`「A-01 一致且新鲜 ⇒ healthy / 无告警 / 允许绿色安全 / 永不授予新增风险」 |
| A-02 | 无历史且本轮非 healthy ⇒ 无成功时间 / 无对账结果 / 不给绿色安全 | ✅ | 同文件「A-02 无历史且本轮非 healthy …」；R3 合成 degraded 用例（A-16/A-02）同断言 |
| A-03 | 读取失败 ⇒ `connection`/`query_failed` + `unknown` + 不给绿色安全；异常原文不进 `detail` | ✅ | `test/live-health-service.test.mjs`「A-03 端口读取抛错 …」；演练场景 3 |
| A-04 | `> 30_000` ⇒ `freshness`/`snapshot_stale` + `unknown` | ✅ | 领域层「A-04 快照超龄（>30_000 ms）…」；演练场景 4 |
| A-05 | 恰好 `= 30_000` **不**判过期；`30_001` 判过期 | ✅ | 领域层「A-05 新鲜度阈值是上界 …」；负向 N-01 / N-02 分别命中 A-05 / A-04 |
| A-06 | `observed_at` 缺失 / 不可解析 / `now < observed_at` ⇒ `snapshot_time_invalid` + `unknown` | ✅ | 领域层「A-06 观测时刻缺失 / 不可解析 / 落在判定时刻之后 …」；演练场景 5 |
| A-07（R3 修订为条件式） | 一致性告警的 `diagnostic` / `entity` / `detail` 与 #65 `unknowns[]` 同名字段逐一相等；**条数** = `unknowns` 条数**扣除**被本轮快照级新鲜度告警抑制的同 diagnostic 条数后的数量；被抑制条数 ≥ 0；抑制发生时 `level` 仍 `unknown`、`green_safety_allowed` 仍 `false` | ✅（条件式：无抑制时条数相等；有抑制时按 A-17 计数） | 领域层「A-07 未知条目 ⇒ consistency 告警逐条 …」；演练场景 6（2 条 = 2 条，无抑制）；去重形态由 A-17 钉死 |
| A-08 | `rule_checks_evaluated=false` ⇒ `completeness` 告警 + `unknown`，不得声称健康 | ✅ | 领域层「A-08 对账未实际执行 …」；演练场景 7 |
| A-09 | 先 healthy（记 t1）再失败 ⇒ 成功时间仍 = t1 + `unknown` + 不给绿色安全 | ✅ | 服务层「A-09 先 healthy（记 t1）再失败 …」；负向 N-04 命中 A-09 |
| A-10 | 恢复后 healthy ⇒ 成功时间更新为恢复后时刻（≥ t1 且 ≠ t1） | ✅ | 服务层「A-10 恢复后 healthy …」；负向 N-05 命中 A-10；演练场景 8 / 9 |
| A-11 | 每条告警 `mode` 与 scope 一致、`occurred_at` 合法 ISO 8601 UTC、`request_id` 非空 | ✅ | 领域层「A-11 每条告警的 mode 与 scope 一致 …」 |
| A-12 | 注入合成凭证 canary 与凭证形态字面量 ⇒ 快照 / 告警 / 日志 0 命中；`request_id` 不含凭证键名 | ✅ | 服务层「A-12 注入合成凭证 canary …」；演练场景 10；门禁 12 证据包 0 命中 |
| A-13 | `audit_events` 与六业务表全程 0 → 0 | ✅ | 演练 `logs/drill-table-counts.json`（七张表 0 → 0）；测试「A-13 健康层零写入：三文件无任何落库调用标识」；负向 N-08 命中 A-13 |
| A-14 | 全场景 `new_risk_allowed=false` / `managed=false` | ✅ | 领域层与服务层各一条 A-14；演练「全场景不变式」段；视图测试断言两字段恒 `false` |
| A-15 | `LIVE_HEALTH_PORT_IS_WRITE_FREE === true`（类型级 + 运行时）；健康三文件 0 写接口标识 / 0 凭证读取 / 0 落库调用 | ✅ | 服务层「A-15 端口类型级只读 …」；`scan:health` 零命中；类型级断言由 `npm run typecheck` 覆盖 |
| A-16（R3 扩到三分支） | 一次评估内告警按 `(category, diagnostic, entity, occurred_at)` 唯一；重复评估不产生重复条目；**覆盖 healthy / degraded / unknown 三分支** | ✅ 三分支 | 领域层「A-16 同一次评估内告警按四元组唯一」；「A-16/A-02 合成 degraded（真实路径不可达）：不给绿色安全、无对账结果、告警逐条仍在」；「A-16 三分支（healthy / degraded / unknown）各自告警唯一」；服务层 A-16；事件流 100 上限压力步 |
| A-17（R3 新增） | 快照已过期 + `unknowns` 含一条同 `diagnostic` + 一条其它 diagnostic ⇒ `snapshot_stale` **只出现一次**（快照级那条），另一条仍逐条；`level='unknown'`；`green_safety_allowed=false` | ✅ | 领域层「A-17 去重：快照级 stale 与 #65 同 diagnostic 条目只报一次，其它条目仍逐条」；「A-17 去重互不抑制：快照级 stale 不抑制 #65 的 snapshot_time_invalid 条目」；负向 N-09 命中前一条 |
| A-28（R11 新增） | 视图白名单恰 11 字段（末尾 `data_source`）；取值仅 `'synthetic' \| 'adapter'`；合成路径 `data_source==='synthetic'`；provider 无 `source`/非法 ⇒ 服务构造抛 `TradeError(trade_invalid_argument)`，经通道回 `ipc_internal` 且不返回视图 | ✅ | `test/live-health-view.test.mjs`「A-28 视图来源字段…」「A-28 视图构造拒绝缺失 / 非法 data_source…」；`test/live-health-service.test.mjs` 三条 A-28；`test/live-health-wiring.test.mjs`「A-28 provider 缺 source / 非法 source…」「A-28 scope getter 加固…」 |

> A-16 的 degraded 分支用例是**合成形态**：`unknowns` 非空而 `unknown_state === false` 在真实 #65 路径上不可达（契约 R3 §2.1 已登记）。用例名显式标注「合成 degraded（真实路径不可达）」，只用于把「绿色安全真值来源 = `level === 'healthy'`」在 degraded 分支钉死。

## 3. V-01…V-10 的主进程侧部分（R2 §18.3 / §18.4 / §18.9）

切片 A 不写渲染层；下表只列主进程侧已落地的可验证项。界面呈现（V-04 / V-08 / V-10 与 V-01…V-03 的视觉部分）归切片 B，本包**不声称**已完成。

| 编号 | 主进程侧落点 | 实测 | 证据 |
| --- | --- | --- | --- |
| V-01 / V-02 / V-03（真值来源） | 视图模型**原样透传** `green_safety_allowed` / `has_reconcile_result` / `level`，主进程不二次判定、不新增 `ok` / `stale` 字段 | ✅ | `test/live-health-view.test.mjs`「green_safety_allowed 真值透传：healthy+false 仍 false、unknown+true 仍 true」「无新增判定字段（无 stale / ok）」；字段白名单 10 项 / 告警 5 项 |
| V-05（掩码） | `maskLiveAccountId`：保留 `acct_` 前缀与末 4 位、其余等长 `*`；非法输入固定 `acct_****`；视图只含 `account_masked` | ✅ | `test/live-health-view.test.mjs` 掩码表 4 例 + 短体 5 例 + 非法输入 10 例；端到端断言 JSON 中无 `acct_live` 明文 |
| V-06（无成功记录） | `last_successful_reconcile_at` / `has_reconcile_result` 取自 tracker；无历史为 `null` / `false` | ✅ | 合成 degraded 用例断言 `null` / `false`；服务层 A-02 / A-09 |
| V-07（拉取失败） | 通道失败只回既有稳定码 `ipc_internal` / `ipc_bad_args`，不伪造 healthy、不新增错误码 | ✅ | `test/host-ipc.test.mjs`：服务未注入 / 端口抛错 / `mode` 非 live ⇒ `ipc_internal`，参数 ⇒ `ipc_bad_args`；`test/preload-contract.test.mjs`：跨进程错误归一成固定短句 |
| V-09（阈值） | 渲染层 / preload 桥不出现任何健康阈值常量 | ✅ | `scan:health`「渲染层健康阈值常量」规则（ui + renderer 面）0 命中 |
| 字段最小化（§18.3 差异 5 条） | 无 `account_id` 明文、无 `request_id`、无 `unknowns[]` 原始数组、`entity` → `entity_masked`、无新增判定字段 | ✅ | 视图测试源码级字段解析（`account_id` / `request_id` 零出现）+ 运行时对象键断言 |

## 4. N-01…N-09 / MY-01 / MY-02 负向验证

方法：备份 → 精确锚点注入（锚点唯一命中）→ 重建 → 跑受影响测试文件（记录**变红用例名**）→ 原样还原 → 重建 → sha256 前后一致 + `git diff -- <file>` 为空 → 复跑全绿。日志见 `logs/negative/*.log` 与 `logs/negative/negative-summary.json`。

**切片 A+ 刷新（R9 §2）**：N-03 / N-06 / N-08 在 A+ head 上重跑（服务层文件 sha256 `8656fe64…`），红/绿集合与 ReviewBot 复跑一致：N-03 红 = A-03 / A-09 / 事件流容量上限 100；N-06 红 = A-03 / A-12；N-08 红 = A-13 / A-15。三条均在还原后验证 sha256 一致、`git diff` 为空，并复跑 `live-health.test.mjs` + `live-health-service.test.mjs` 得到 `tests=25 / pass=25 / fail=0`（服务层单独 9/9 绿）。`generated_at` 与 `review_status` 已随 `negative-summary.json` 更新。

**切片 A++ 刷新（R11 §5）**：服务层加入 `source` 后 sha256 为 `ea16f21e…df95f5`，N-03 / N-06 / N-08 在 A++ head 重跑，红集不变（N-03 = A-03 / A-09 / 事件流容量上限 100；N-06 = A-03 / A-12；N-08 = A-13 / A-15），还原后 `tests=28 / pass=28 / fail=0`（服务层 12/12）。新增来源校验负向 **`N-09R11`**（派单编号 N-09 与既有 R3 N-09 冲突，为不覆盖旧证据而加后缀）：来源校验直接放行 ⇒ A-28 两条构造校验用例变红，还原后全绿、sha256 一致、diff 空。每条 refreshed 记录均带 `head_sha`（A++ 实现提交）与 `generated_at`。

| 编号 | 变异 | 预期变红 | 实测变红用例 | 变红退出码 | 还原后 sha256 一致 | 还原后 `git diff` 空 | 复跑退出码 |
| --- | --- | --- | --- | ---: | --- | --- | ---: |
| N-01 | 新鲜度 `>` 改 `>=` | A-05 | A-01、A-05、两条 tracker 用例 | 1 | 是 | 是 | 0 |
| N-02 | 阈值放大到 60_000 | A-04 | A-04、A-05 | 1 | 是 | 是 | 0 |
| N-03 | provider 抛错被吞成 healthy | A-03 | A-03、A-09、事件流上限用例 | 1 | 是 | 是 | 0 |
| N-04 | 失败时清空 `last_successful_reconcile_at` | A-09 | A-09、tracker 用例 | 1 | 是 | 是 | 0 |
| N-05 | 恢复后不更新成功时间 | A-10 | A-09、A-10、两条 tracker 用例 | 1 | 是 | 是 | 0 |
| N-06 | 告警 `detail` 拼接原始异常文本 | A-03、A-12 | A-03、A-12 | 1 | 是 | 是 | 0 |
| N-07 | `green_safety_allowed` 直接取 true | A-02、A-09 | A-02、A-03、A-04、A-07、A-08、A-09 | 1 | 是 | 是 | 0 |
| N-08 | 健康层写入 `audit_events` | A-13 | A-13、A-15 | 1 | 是 | 是 | 0 |
| N-09（R3） | 移除快照级新鲜度去重 | A-17 | A-17 去重用例（且仅此一条） | 1 | 是 | 是 | 0 |
| N-09R11（A++） | 来源校验直接放行（缺省不补、非法不拒） | A-28 构造校验 | A-28 provider 无 source / A-28 provider source 非法（两条） | 1 | 是 | 是 | 0 |
| MY-01（自查） | 移除 tracker 的跨命名空间守卫 | 命名空间用例 | 「最后成功对账时间按命名空间分别持有，跨命名空间不串用」（且仅此一条） | 1 | 是 | 是 | 0 |
| MY-02（R3 负向②复跑） | `greenSafetyAllowed` 改为 `level !== 'unknown'` | 合成 degraded 用例 | 「A-16/A-02 合成 degraded（真实路径不可达）：不给绿色安全、无对账结果、告警逐条仍在」（且仅此一条） | 1 | 是 | 是 | 0 |

还原证明（完整 sha256 见 `logs/negative/negative-summary.json`）：

| 编号 | 目标文件 | 还原前 / 后 sha256 |
| --- | --- | --- |
| N-01 / N-02 / N-04 / N-05 / N-07 / N-09 / MY-01 / MY-02 | `src/trade/live-health.ts` | `0ad0c6d2a8e1598d49b815241162bd828277117f3f3ce6395ab8621f82e62b1a`（前后一致） |
| N-03 / N-06 / N-08 / N-09R11（A++ 刷新） | `src/main/live-health-service.ts` | `ea16f21edf0de4534ff7e126dad2a928ba0bb3dd8bf92b65015a3c57e2dd95f5`（前后一致；A+ 时为 `8656fe64…00e5d`） |

> N-09 / MY-01 / MY-02 的复核状态标注为「BackendBot 自查、ArchBot R3 追认」（见 `negative-summary.json` 的 `review_status` 字段）。
> 说明：部分变异会让**多于一条** A 断言变红（如 N-01 的 `>=` 连带 A-01）。契约要求「至少一条 A 断言变红」，多于一条不构成放宽；R3 的三条复跑均**只**命中目标用例。

## 5. 演练十场景结论（`npm run drill:live-health`，退出码 0）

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

## 6. 表计数

`logs/drill-table-counts.json`：`positions` / `orders` / `order_intents` / `fills` / `risk_state` / `trading_accounts` / `audit_events` 七张表演练前后均为 **0 行**。详见 `table-counts.md`。

## 7. docs 三处 diff（R5 §7.4.1）

唯一改动文件 `docs/architecture/desktop-ipc-contract.md`，相对切片 A 起点 `7a4cddd` **37 插入 / 0 删除**，仅三处：

| 位置 | 文本来源 | 逐字节比对 |
| --- | --- | --- |
| §3 通道表末行 | R4 §2.1（`[[COPY-BEGIN row-3]]` 区间） | `[PASS]` sha256 `618050b8ebb43a67139284504b02e38df1d6462ec5389a19f4a0b70d23ce6fb6` |
| §5 参数校验表末行 | R4 §2.2（`[[COPY-BEGIN row-5]]` 区间） | `[PASS]` sha256 `a81c5d27470413223fff347e17748c54380de6893d30c85603f421b813fe5b5c` |
| 文件末尾 §10.7 整节 | R5 §4.3（`section-10.7-v2` 区间；R4 §2.3 已作废） | `[PASS]` sha256 `11ddc4acc30dee1a4ac63e19fd52e0c07afde440f4454dbe71b275f55a0cd2b5` |

- 位置一致：`IPC_MANIFEST` 末项 == 文档 §3 表末行 == `live:health`。
- 其它 `docs/**` 文件 diff 数 **0**；`contracts/**` / `GLOSSARY.md` / `AGENTS.md` 零 diff。
- 机械提取由脚本完成（`/tmp/tk66-r5-doc-replace.py`、`/tmp/tk66-doc-verify.py`，均在仓库外运行、不入提交）；COPY 标记行未写入文档。
- 完整 diff 见 `logs/gate-14-doc-append.txt`「docs 三处 diff」段。
- R6 仅更正 R5 §7.1 的分支名笔误（以 `zengyufei/trade-keel-66-live-health` 为准），**不改** §3 行 / §5 行 / §10.7 文本，因此门禁 14 的比对对象仍为 R5 §4.3 + R4 §2.1 / §2.2，结论沿用。R9 §3 同样明确 §10.7 **不改**；切片 A+ 对 `docs/**` 零 diff（门禁 11）。

## 8. 证据脱敏

- 证据包（`output/issue-66/**`）对合成凭证 canary 命中 **0**、对凭证形态字面量命中 **0**（门禁 12 实测，逐文件计数见 `logs/gate-12-redaction-tables.txt`）。
- 阳性对照：同一检测规则对探针文本命中 canary **1** 次、凭证形态字面量 **1** 次，证明零命中不是空转。
- 演练与日志中的账户号只以命名空间标签出现（`实盘/acct#17`，即模式名 + 账户号长度），不回显账户号明文；视图测试断言 `getLiveHealth` 返回 JSON 不含 `acct_live` 明文。

## 9. 切片 A+ 生产装配（R9 §1.3 / §1.4）

新增 `src/main/live-health-wiring.ts`，`index.ts` 两处追加（构造 + 传入 `registerHostIpc`），新增 `test/live-health-wiring.test.mjs` 六条用例。全部命令在切片 A+ head（实现提交 `b558b5c`）上实测。

| # | 用例 | 断言要点 | 实测 |
| --- | --- | --- | --- |
| 1 | 无会话：经 `registerHostIpc` 调用 `live:health` ⇒ `ipc_internal`（固定短句、不含通道细节） | 无会话 ⇒ `IpcBoundaryError('ipc_internal')`，消息固定、不含 `live:health` | ✅ |
| 2 | live 会话：返回 `LiveHealthView`（10 字段白名单、`account_masked` 无明文） | 字段恰 10 项；`account_masked='acct_******ocal'`；JSON 无 `acct_live` 明文；`healthy` / `green_safety_allowed=true` / `evaluated_at=NOW` | ✅ |
| 3 | 同一 live scope 连续两次：实例被复用，第二次保住历史成功时间与对账结果 | 构造工厂只调用 1 次、读取 2 次；第二次虽 `unknown` 仍保留 `has_reconcile_result=true` 与 `last_successful_reconcile_at` | ✅ |
| 4 | live scope A → live scope B：实例被重建，B 首拉无历史（`has_reconcile_result=false`） | 工厂调用 2 次；B 首拉 `unknown` / `green=false` / `has=false` / `last=null`，掩码随 B 账户 | ✅ |
| 5 | sandbox 会话：通道回 `ipc_internal`，不伪造 healthy | 拒绝码 `ipc_internal`，消息不含 `healthy` | ✅ |
| 6 | 异常归一：适配器内的无会话 / 非 live / 构造期 `TradeError` 一律转成 `ipc_internal` | 直接读 `scope` 与调用 `view()` 均抛 `IpcBoundaryError(ipc_internal)`；错误消息 / 堆栈无 `trade_*` 领域码 | ✅ |

结果：`node --test test/live-health-wiring.test.mjs` → `tests 6 / pass 6 / fail 0`；并入全量 `npm test` 后 `tests 1069 / pass 1069 / fail 0`。装配不改清单、不改 docs、不新增错误码；`docs/**` 相对 `608f8c9` 零 diff。

## 10. 切片 A++（R11）：来源字段、适配器加固与证据更正

| 文件 | numstat | 要点 |
| --- | ---: | --- |
| `src/main/live-health-service.ts` | +11/−1 | provider 必填 `source`；Exclude 加 `'source'`；构造校验（缺/非法 ⇒ `TradeError('trade_invalid_argument')`）；`view()` 透传 |
| `src/main/live-health-view.ts` | +22/−0 | 第 11 字段 `data_source`；输入同型；构造校验枚举；末尾透传 |
| `src/main/live-health-fixture.ts` | +1/−0 | `readonly source = 'synthetic' as const` |
| `src/main/live-health-wiring.ts` | +6/−1 | `scope` getter try/catch ⇒ `internalError()` |
| `scripts/scan-live-health-boundary.mjs` | +1/−1 | `PORT_ALLOWED_MEMBERS` 仅加 `'source'`（阳性对照仍用 `placeOrder`，规则 24 类 / 29 命中不变） |
| `docs/architecture/desktop-ipc-contract.md` | +1/−0 | §10.7 白名单仅追加 `data_source` 一行 |
| `test/live-health-view.test.mjs` | +29/−1 | 字段 10→11；A-28 两条 |
| `test/live-health-service.test.mjs` | +58/−0 | A-28 三条（缺/非法 source 构造抛、adapter 透传） |
| `test/live-health-wiring.test.mjs` | +62/−1 | 字段 10→11；provider 补 `source`；A-28 两条（通道 fail-closed、getter 加固） |
| `test/host-ipc.test.mjs` | +2/−0 | 字段清单与 fixture 补 `data_source` |
| `test/preload-contract.test.mjs` | +3/−1 | 字段清单与 fixture 补 `data_source`（R11 §1.5） |

- docs 一行 diff 原文：
  `+  data_source                  'synthetic' | 'adapter'（数据来源：本地合成 provider / 真实只读适配器；green 只代表该来源链路自身的健康）`
- A-28 用例（7 条新增）：
  1. `A-28 视图来源字段：恰 11 字段，synthetic / adapter 两值逐字透传（R11 §1.5）`
  2. `A-28 视图构造拒绝缺失 / 非法 data_source ⇒ TradeError（trade_invalid_argument）`
  3. `A-28 provider 无 source ⇒ LiveHealthService 构造抛 TradeError(trade_invalid_argument)，不猜来源`
  4. `A-28 provider source 非法 ⇒ 同抛，错误不含来源原值`
  5. `A-28 adapter 对照：来源只透传 provider.source，视图 data_source === adapter`
  6. `A-28 provider 缺 source / 非法 source：经 registerHostIpc 调用 ⇒ ipc_internal，不返回视图`
  7. `A-28 scope getter 加固：currentScope 抛 TradeError ⇒ port.scope 与通道调用均只得 ipc_internal`
- 全量结果：`npm test` **1076 / 1076 / 0**（A+ 1069 + 7）。
