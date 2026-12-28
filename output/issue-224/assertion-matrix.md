# #224 断言矩阵（30 条）

测试文件：`apps/desktop/test/trade-issue-224-managed-hosting.test.mjs`（`node --test`，全部本地）。
本轮读数：**tests 30 / pass 30 / fail 0 / skipped 0**（该文件）；全量 `npm test` 1266/1266/0/0。

| 编号 | 断言（契约 §8） | 用例与证据 |
| :--- | :--- | :--- |
| ST-01 | 五态常量顺序与取值固定，非法输入拒绝 | `ST-01`：常量逐一比对；`'running'/'launch'/null` 均拒绝 |
| ST-02 | 9 个允许组合逐一返回目标态 | `ST-02`：遍历 `MANAGED_HOSTING_TRANSITIONS`（长度 9）逐行断言；`halt_none` 状态不变 |
| ST-03 | 26 个非法组合全部 conflict | `ST-03`：5×7 表驱动，允许 9 个跳过，其余 26 个逐一断言 reason |
| ST-04 | `halt_none` 仅 `enabled` 允许 | `ST-04`：`enabled` 返回 `enabled`；其余四态拒绝 |
| ST-05 | 纯函数零 IO、只 import 同目录相对模块 | `ST-05`：源码 import 规格全部 `./`；禁词（node/storage/main/electron/Date/timer/fetch）0 命中；无对象构造 |
| ST-06 | 状态只以常量集合取值 | `ST-06`：转换表 from/to ∈ 常量集合；源码状态字面量均来自常量 |
| EN-01 | 配置缺任一字段 → incomplete，`missing` 只含字段名，零写 | `EN-01`：strategy/whitelist/budget/leverage/on_disconnect 五案例；均零写、consume 0 次 |
| EN-02 | 确认缺失/过期/digest 不一致/已撤销 → invalid；已消费 → unavailable（任何状态一致），零写 | `EN-02`：五案例逐一按 v1.1 期望（`consumed` → `managed_confirmation_unavailable`，其余 → `managed_confirmation_invalid`）；`tableCounts` 前后相等、consume 调用数不变 |
| EN-03 | `resolve()='none'` 或与配置 strategy 不一致 → owner conflict，零写 | `EN-03`：owner=none 与 strategy_b vs owner_a 两案例；零写 |
| EN-04 | 状态非 disabled（四种）且确认有效 → state conflict，不调 consume，零写 | `EN-04`：enabled/stopped/estop/pending_recovery 四案例；先 `confirm()` 保证确认有效，consume 计数不变，先命中④状态 |
| EN-05 | 成功：consume 先于转换行、恰 2 行、enabled、闸门 disarmed、两 event_id | `EN-05`：审计 +2；rowid 断言 consume < toggle；`gate.isArmed=false`；event_id 两值非空 |
| EN-06 | 同 request 重放 duplicate；kind 不符 duplicate_id | `EN-06`：重放零新增、consume 1 次；`disable` 复用 request → `trade_duplicate_id`、状态/行数不变 |
| EN-07 | 已消费（任意状态、任意 request_id）→ unavailable；enabled + 有效确认 → state conflict，零写 | `EN-07`：成功启用后新 request → `managed_confirmation_unavailable`；再 `confirm()` 后新 request → `managed_hosting_state_conflict`；两段均零写、不调 consume |
| EN-08 | consume 审计失败 → 回滚、抛错、disabled、0 行；同 request 重试成功 | `EN-08`：注入 append 失败一次；`consumed_at` 仍 null、审计 0 新增；重试 +2 行 |
| EN-09 | 转换行审计失败（consume 已成功）→ 抛错、disabled；同 request → unavailable | `EN-09`：注入 managed_hosting append 失败；consume 行 1、转换 0；重试 0 新增 |
| EN-10 | 所有拒绝路径业务表/审计行数不变 | `EN-10`：六类拒绝（配置/确认/owner/状态×2/resume）；`tableCounts`（含 WHITELIST/确认/订单）前后相等 |
| HL-01 | disable：#74 manual_estop，armed 时写 halt/撤单、disarmed 零行；本服务 1 行、stopped | `HL-01`：armed 案例断言 `managed_halt` + `managed_halt_cancel`、撤单调用、闸门关闭；disarmed 案例仅本服务 +1 行 |
| HL-02 | estop：同路径，estop 状态，kind estop | `HL-02`：kind `managed_hosting_estop`、after `{state:'estop'}`；#74 trigger `manual_estop` |
| HL-03 | halt：stop→stopped、unknown→pending_recovery、none 不变零行 | `HL-03`：三案例；stop 行含 `risk_daily_stop`；unknown 行含 `unknown_state_reconcile_required`；none 审计 0 新增 |
| HL-04 | 不自动恢复、无定时器/订阅、重复读恒定 | `HL-04`：三次读 + setImmediate 后仍 stopped；两源文件无 timer/subscribe/EventEmitter |
| HL-05 | resume 成功 → disabled、一篇 settled、#74 manual_resume | `HL-05`：state `disabled`；settled after 含 watermark；#74 `manual_resume` 行 1；闸门 armed |
| HL-06 | resume 被拒 → 状态不变、零本服务行、#74 拒绝零审计 | `HL-06`：health/protection/flags 三案例；`tableCounts` 不变、`resumeCalls=1` |
| HL-07 | 五入口同 request 重放 → duplicate、零新增、首次结论 | `HL-07`：enable/disable/estop/halt/resume 五案例；重放 0 新增、不重复调 #74 |
| HL-08 | 非法入口 → state conflict、零写、不调 #74 | `HL-08`：disabled 下 disable/estop/halt（applyHalt 0 次）、stopped 下 enable（consume 0 次）、disabled 下 resume（resume 0 次） |
| HL-09 | #74 注入异常 → 状态不变、抛错、0 行；同 request 收敛；§7.3 补测 | `HL-09`：入口前抛错案例重试收敛；#74 成功后转换行写失败案例：状态保持 enabled、闸门已关、重试 `halt.duplicate=true` 收敛 |
| AU-01 | 只用 host.toggle/managed_hosting/5 kind；无新 action/表、schema 不变 | `AU-01`：全生命周期审计行逐条；5 kind 集合相等；`LATEST_SCHEMA_VERSION=8`、`MIGRATIONS=8`；源文件无建表/迁移字样 |
| AU-02 | entity_id 脱敏；无 account 明文/凭证键名/绝对路径 | `AU-02`：逐行扫描 entity_id/before/after/payload；账户明文、`apiKey`/`secretKey`/`passphrase`/`SYNTHETIC_ONLY`、`/` 均 0 命中 |
| AU-03 | IPC 13 通道、无托管通道；renderer/preload 0 命中；main 无 arm 调用 | `AU-03`：通道数/命名；两目录文本扫描；`src/main` `.arm(` 计数 0；renderer/preload 相对 merge-base 0 diff；live 视图断言文件未改 |
| AU-04 | 基线为 merge-base 祖先；§9 禁止路径 0 diff、工作区干净 | `AU-04`：`merge-base --is-ancestor 3764469 M` 通过；§9 全部路径 `git diff M..HEAD` 与 `git status --porcelain` 为空 |
| AU-05 | audit-hooks 转换表与代码常量一一对应 | `AU-05`：文档表行数 = 5 = `MANAGED_HOSTING_AUDIT_KINDS` 长度；kind 集合相等；声明不新增 action/不写新表/schema 不变；另列 #74 行 |

负向用例覆盖：EN-01/02/03/04/07/09、HL-06/08、ST-03/04、AU-03、EN-10（零写）均已在上表用例内。
