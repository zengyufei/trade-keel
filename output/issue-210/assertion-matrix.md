# #210 断言矩阵（AUD-01…AUD-13 ↔ 用例 ↔ 票面 AC）

- 唯一测试文件：`apps/desktop/test/trade-issue-210-managed-hosting-audit.test.mjs`
- 契约：v1.3（153 行 / 19692 字节 / sha256 `572c8096…7353`）；判据见契约 §5。
- 用例名与 `logs/AUD-NN.log` 一一对应；AUD-11 按契约三子例拆为 ①②③。

| 编号 | 用例名 | 契约 §5 判据要点 | 票面 AC（契约 §11） | 日志 |
|---|---|---|---|---|
| AUD-01 | `AUD-01 enable 写一行：action/entity_type/event_id/entity_id 与 before/after 逐项正确` | 行字段逐项比对 | AC-1 字段齐全 | `logs/AUD-01.log` |
| AUD-02 | `AUD-02 disable/estop：after 仅 {state:<to>}，行级 reason_code=null，halt_status 与计数只在 payload` | 行存在 + `after` 深比较 + payload 字段 | AC-1 字段齐全 | `logs/AUD-02.log` |
| AUD-03 | `AUD-03 halt(assess)：stop/unknown 各一行，after 含 halt_status/reason_code，after 与 payload 均不含 watermark` | 两场景各一行；watermark 负向断言 | AC-1 字段齐全 | `logs/AUD-03.log` |
| AUD-04 | `AUD-04 resume：三起点均落 settled 到 disabled（不回 enabled），after/payload watermark 同值且等于 #74 outcome.watermark` | 三起点各一行 + watermark | AC-1 字段齐全 | `logs/AUD-04.log` |
| AUD-05 | `AUD-05 五 kind 实际出现值集合 = MANAGED_HOSTING_AUDIT_KINDS；action/entity_type 唯一` | 集合相等（观测口径） | AC-1 字段齐全 | `logs/AUD-05.log` |
| AUD-06 | `AUD-06 缺字段明确失败：五子例均 trade_invalid_argument，details.field 命中，审计零写` | 五子例 + 零写 | AC-1 缺字段明确失败 | `logs/AUD-06.log` |
| AUD-07 | `AUD-07 request_id 含换行或控制字符 → trade_invalid_argument，details.field=request_id，零写` | 至少两子例 | AC-1 / AC-5 凭证与标识安全 | `logs/AUD-07.log` |
| AUD-08 | `AUD-08 request_id_kind 非法值拒写且 field 命中；其它自定义键与缺键均放行` | 一拒一放，防未来误加白名单 | AC-1 字段校验 | `logs/AUD-08.log` |
| AUD-09 | `AUD-09 findAuditEventByRequest / listAuditEvents({request_id}) / #224 幂等重放三面一致` | 三面一致 | AC-2 按请求标识检索重放 | `logs/AUD-09.log` |
| AUD-10 | `AUD-10 隔离：另一作用域实例查为空；原实例传别的作用域抛 trade_scope_violation` | 空结果 + 抛错各断言 | AC-2 模式/账户隔离 | `logs/AUD-10.log` |
| AUD-11 | ① `AUD-11 ① disable 后 #74 闸门行与本服务行并存：同 request_id、event_id 不同、字段各按本义`<br>② `AUD-11 ② resume 后 #74 resumeRow 与本服务 settled 并存：armed false→true 对应 stopped→disabled`<br>③ `AUD-11 ③ halt unknown 后 #74 unknownRow 与本服务 pending_recovery 行并存且同 request_id` | 三子例；不断言 #74 行与 settled 行 watermark 相等 | AC-2 与 #74 口径一致 | `logs/AUD-11.log`（3/3） |
| AUD-12 | `AUD-12 零新增面：schema 8 / 迁移 8 / IPC 13 / src-main 零 arm / kind 仍 5 值` | 静态断言 | AC-3 自动化断言 | `logs/AUD-12.log` |
| AUD-13 | `AUD-13 三类拒绝（state_conflict / duplicate_id / 确认无效）后 audit_events 行数不变` | 三场景 | AC-3 拒绝路径零审计行 | `logs/AUD-13.log` |

## 实跑结果

- 单文件：tests 15 / pass 15 / fail 0 / skipped 0（`logs/single-file.log`）。
- 逐条：除 AUD-11 为 3 用例全绿外，其余各 1 用例全绿（`logs/AUD-*.log`）。
- 全量：tests 1281 / pass 1281 / fail 0 / skipped 0（`logs/npm-test.log`）。
