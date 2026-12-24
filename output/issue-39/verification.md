# Issue #39 收口批次（G4 / G5 / G9）验证

本批次只做契约 `/tmp/archbot-trade-keel-39-closeout-contract-v1.md`（v1，2026-12-24，sha256 `bfdac290340581882a4d4d8427ffe942ef70969b4d778b5984d73a6c5206e60c`）里的 **G4 / G5 / G9** 三项。
**本批次合入不构成关闭 #39**（AC2 未满足，见下文「AC2 覆盖现状表」）。

## 基线与身份

| 项 | 值 |
| :--- | :--- |
| 基线 `origin/main` | `3a56c02d076fd29b79143cd14764bb46a7602761`（#38 合入后） |
| 工作分支 | `zengyufei/trade-keel-39-closeout` |
| 工作区 | `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-39-closeout` |
| 实现提交 head | `dc18b7826b8c33380460dea4664294a28a4ac112` |
| 实现提交 tree | `aa77a779407941fd995017cc2e7cc40bc95f17ed` |
| 实现提交父提交 | `3a56c02d076fd29b79143cd14764bb46a7602761`（= 基线） |

开工前核对：`git rev-parse HEAD` = `3a56c02d076fd29b79143cd14764bb46a7602761`（与契约基线一致，基线不符即停）。
未使用本地旧 checkout `/Users/Zhuanz1/orca/trade-keel`（其 HEAD 停在过期提交 `adbfea6`）。

## 交付范围

| 项 | 状态 | 内容 |
| :--- | :--- | :--- |
| G4 两个审计写入口校验等价 | 完成 | 新增单一规则源 `apps/desktop/src/trade/audit-event-rules.ts`（零 import），存储层弱入口 `LocalStore.appendAuditEvent` 与领域层强入口 `TradeRepository.appendAuditEvent` 同规则同结论；生产路径仍全部走强入口，`src/` 内弱入口调用点仍为 0。 |
| G5 两个读接口时间线口径统一 | 完成 | 两个读接口统一 `ORDER BY julianday(occurred_at) ASC, rowid ASC`（时间正序 + 同刻按追加序）；过滤与 limit 语义不变。 |
| G9 证据包刷新 | 完成 | 本文件 + `audit-coverage-inventory.md` 刷新到本基线与真实数字。 |
| G7 §9.1 口径文档修正 | 不在本批次 | `docs/architecture/**` 为 ArchBot 专属目录，由 ArchBot 单独提审，本批次零改动。 |

## 变更文件清单

新增：

- `apps/desktop/src/trade/audit-event-rules.ts` —— 审计写入口的单一规则源（纯 TypeScript，**零 import**）。
- `apps/desktop/test/trade-audit-entry-parity.test.mjs` —— G4/G5 等价与排序断言（A1–A5）。

修改：

- `apps/desktop/src/trade/repository.ts` —— 领域层强入口改用共享规则（行为等价，错误类型仍为 `trade_invalid_argument`）。
- `apps/desktop/src/storage/store.ts` —— 存储层弱入口补齐三项校验并改用共享规则；`listAuditEvents` 改 ORDER BY。
- `apps/desktop/test/sqlite-storage.test.mjs` —— 弱入口补齐后的期望更新（见「口径变更说明」）。
- `apps/desktop/test/trade-audit-paths.test.mjs` —— 新增两个读接口排序口径断言。
- `output/issue-39/verification.md`、`output/issue-39/audit-coverage-inventory.md` —— G9 证据包。

未改：`apps/desktop/src/trade/{intent-admission,manual-desk,protection,capital-budget}.ts`、`apps/desktop/src/storage/{migrations,sensitive,driver}.ts`、`apps/desktop/src/main/**`、`renderer/**`、`preload/**`、`docs/architecture/**`、`contracts/**`、`AGENTS.md`、`GLOSSARY.md`。

## 命令与真实数字

全部命令在 `apps/desktop` 下以 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 执行：纯本地沙箱、合成数据、无实盘/交易所写请求、不读写真实凭证，日志与错误栈脱敏。

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` | 退出码 0 |
| `npm test` | 退出码 0；**tests 819 / pass 819 / fail 0**（基线 810/810，本批次 +9） |
| `npm test` 内置三扫描 | IPC 边界：目标 7、**0 违规**；存储边界：目标 15、**0 违规**；交易边界：目标 114、**0 违规** |
| `npm run evidence:marker` | 退出码 0；合成标记在快照、IPC 错误、主进程日志、渲染进程 DOM 文本中均 0 命中 |
| 审计专项清单（7 个文件，见下） | **76 / 76 通过，0 失败、0 跳过**（复核时同一清单为 67/67，本批次 +9） |

审计专项清单命令与口径：

```sh
node --test test/trade-audit-paths.test.mjs test/trade-audit-entry-parity.test.mjs \
  test/trade-strategy-a-entry.test.mjs test/trade-account-risk.test.mjs \
  test/trade-instrument-authorization.test.mjs test/trade-ipc.test.mjs \
  test/trade-protection.test.mjs
```

- 含本批次新增的 `trade-audit-entry-parity.test.mjs`（8 例）与 `trade-audit-paths.test.mjs` 新增的排序口径例（1 例）后为 76 例。
- 只跑复核时同一清单的 6 个原文件（不含新文件）为 **68 / 68**（复核时 67/67 + 本批次在 `trade-audit-paths` 新增的 1 例）。

## A1–A8 自证

| 断言 | 自证 | 落点 |
| :--- | :--- | :--- |
| **A1 必填等价** | 缺 `request_id` / `actor` / `occurred_at` / `before_state` / `after_state` 五组用例：存储层抛 `storage_invalid_argument`、领域层抛 `trade_invalid_argument`，两边 `audit_events` 行数增量均为 0；空串同样拒写；前后状态显式 `null` 两边都可写。 | `test/trade-audit-entry-parity.test.mjs`「A1 必填要素等价」「A1 空字符串与显式 null 的口径一致」 |
| **A2 时间校验等价** | `not-a-timestamp` / `2026-13-45T99:99:99Z` / 空串三组，两入口均拒写且行数增量 0。 | 同上「A2 时间校验等价」 |
| **A3 标识安全等价** | `actor` / `event_id` / `request_id` / `entity_id` 含合成敏感标记时两入口均拒写（`storage_sensitive_value_rejected`），行数增量 0。领域层的标识判定委托同一驱动端口 `assertSafeAuditIdentifier`，与存储层同口径、同错误码。 | 同上「A3 标识安全等价」 |
| **A4 JSON 脱敏等价** | `before_state` / `after_state` / `payload` 内的合成敏感标记，两入口落库均为 `[REDACTED]`，两入口落库文本逐字相同；库文件与 WAL 边车对原值 0 命中；非法 JSON 两入口均拒写。 | 同上「A4 JSON 脱敏等价」「A4 非法 JSON 两入口都拒写且不落库」 |
| **A5 排序统一** | 同一份数据经两接口读取返回完全相同的 `event_id` 顺序；同刻三条事件按写入顺序返回；跨模式 / 跨账户仍不可见；过滤（request / entity）与 limit（默认 200、上限 1000）语义不变。 | 同上「A5 排序统一」「A5 过滤与 limit 语义不变」；`test/trade-audit-paths.test.mjs`「两个读接口时间线口径统一」 |
| **A6 不弱化** | 基线 `npm test` 810/810 全绿；改动后 819/819 全绿且用例数不降；三扫描 0 违规；`npm run evidence:marker` 0；`npm run typecheck` 0。既有隔离、append-only、脱敏、幂等等用例全部保持绿。 | 本文件「命令与真实数字」 |
| **A7 边界** | `git diff 3a56c02d..HEAD -- apps/desktop/src` 只含 `src/trade/audit-event-rules.ts`（新增）、`src/trade/repository.ts`、`src/storage/store.ts` 三个白名单文件；禁区零改动；`src/trade/audit-event-rules.ts` 零 import、无 `scan-trade-boundary` 禁止项（该扫描目标 114、0 违规）。 | 本文件「变更文件清单」+ 提交后 `git diff` 复核 |
| **A8 证据包** | 本文件含基线/head/tree/父提交、真实命令数字、「配置迁移」「本版不做清单」「仍未落审计路径 + #208/#209/#210 + #39 保持开放」「AC2 覆盖现状表」；`audit-coverage-inventory.md` 的过时描述已更正并标注历史快照基线。 | 本文件 + `output/issue-39/audit-coverage-inventory.md` |

## 口径变更说明（必须知悉的一处行为变更）

存储层弱入口的审计 JSON 路径，由「命中已登记凭证即拒写」改为「**先脱敏再落库**」——这是 G4「补齐弱入口到与强入口等价」的直接结果：

- 领域层强入口既有口径就是脱敏后落库（`driver.sanitizeAuditJson`），弱入口必须与之同结论，才满足契约不变量 2「两个写入口对同一输入必须产生相同结论（同拒同放）」与 A4「两写入口 JSON 脱敏等价」。
- 落库值为脱敏后的占位值（`[REDACTED]`），**凭证原值不进 SQL、不进主库、不进 WAL**；库文件与 WAL 边车对原值 0 命中（用例 + `scanDatabaseForSecrets`）。
- 脱敏后仍残留的已登记凭证，仍由驱动侧 `assertNoRegisteredSecretValue` 拒写（`storage_sensitive_value_rejected`）；键名类凭证拦截、其他表（`app_config` / `short_cache` / `order_intents`）的已登记凭证拒写口径均未改。
- 标识类字段（`actor` / `event_id` / `request_id` / `entity_id` 等）仍是**拒写而非改名**（A3），口径未放宽。
- 受影响的既有用例：`test/sqlite-storage.test.mjs` 的「敏感值：…」用例中，审计载荷一段的期望由「抛 `storage_sensitive_value_rejected`」更新为「落库为 `[REDACTED]` 且库字节 0 命中」（用例标题同步更正）。

## 配置迁移

**本批次无 schema 迁移、无 Up/Down 脚本。**

原因：G4 只改写入口的校验规则（规则抽到纯函数模块，不改表结构、不改列、不改约束）；G5 只改读接口的 `ORDER BY` 表达式，不改表结构。契约 §3.1 / §3.2 明确禁止新增审计写入点、改 `request_id` 语义与改表结构。

当前 `audit_events` 口径（`apps/desktop/src/storage/migrations.ts:68-83`，本批次未改动）：

- 13 列：`mode` / `account_id` / `event_id` / `occurred_at` / `actor` / `action` / `entity_type` / `entity_id` / `request_id` / `before_state` / `after_state` / `reason_code` / `payload`。
- 主键：`(mode, account_id, event_id)`；表为 `STRICT`。
- 索引 3 条：`occurred_at` / `(entity_type, entity_id)` / `request_id`。
- append-only：`trg_audit_events_no_update` / `trg_audit_events_no_delete` 两个 `BEFORE UPDATE` / `BEFORE DELETE` 触发器，`RAISE(ABORT, 'audit_events is append-only')`——审计事件只有追加，没有改写入口。
- `request_id` 保持 `NOT NULL`，本批次未改其赋值路径。

## 本版不做清单

1. **不改 `request_id` 赋值路径**（G6 待 owner 裁定）：`trade/intent-admission.ts` 的 `correlation_id ?? intentId` 一字未动；`payload` 未增 `request_id_kind` 标注。
2. **不改审计表结构、不开 v8 迁移**：不新增列、不改约束、不动 `migrations.ts`。
3. **不新增审计写入点与业务路径覆盖**：生产路径仍全部走 `TradeRepository.appendAuditEvent`，`src/` 内 `LocalStore.appendAuditEvent` 调用点仍为 0；不新增 IPC 通道、不新增领域码或 `TradeErrorCode` 成员。
4. **不做实盘 / 交易所写请求、不碰真实凭证**：全部验证在禁网沙箱内用合成数据完成，不读写真实 `.env`，日志与错误栈脱敏。
5. **不动 #57 / #58 / #38 已冻结链路**：`src/trade/{intent-admission,manual-desk,protection,capital-budget}.ts`、`src/storage/{migrations,sensitive,driver}.ts`、`src/main/**`、`docs/architecture/**` 零改动。

## 仍未落审计的业务路径（逐条 + 票号 + 理由）

| 业务路径 | 现状 | 票号 | 理由 |
| :--- | :--- | :--- | :--- |
| 手动下单 / 撤单 / 减仓 / 平仓与手动风控拒绝 | **未落库** | #208 | 宿主手动入口没有可透传的真实 `request_id`；`audit_events.request_id` 为 `NOT NULL`，不得用 `intent_id` / `operation_id` 冒充伪造。业务继续运行，不新增这些事件。 |
| 保护建立 / 收紧 / 状态更新 | **未落库** | #209 | `ProtectionTightenRequest` 没有 `actor` / `request_id`，缺调用级追溯要素与真实入口；不得合成 `actor='system'` 或 `protection:<id>` 冒充请求标识。 |
| 托管启停 | **未落库**（且当前无业务入口） | #210 | 当前不存在托管启停业务入口；`host.toggle` 现在仅是 demo 虚拟盘强退（`src/main/trade-session.ts:336-352`），**不是**托管启停事件，不得当作已实现。 |
| 预算参数重算 `config.change` | **未落库** | 随「预算 / 风险参数配置入口」票 | 事件构造器已在（`src/trade/capital-budget.ts:1033` `toBudgetConfigAuditEvent`），但 `src/` 内无 `.configure(` 调用点，没有真实触发入口。 |

**以上三类（手动交易族、保护族、托管启停族）未通过 REQ-G-05 验收，#39 保持开放。**

## AC2 覆盖现状表（五类业务路径）

| 业务路径 | 覆盖状态 | 说明 |
| :--- | :--- | :--- |
| 订单 / 意图（策略入场与拒绝） | **已落库** | 策略 A / 策略 B 入场与拒绝走 `TradeRepository.appendAuditEvent`，`action` 为 `order_intent.submit` / `risk.reject`，含 `actor`、时间、`request_id`、前后状态与原因码。 |
| 配置变化 | **已落库（部分入口）** | 授权变更、账户风险状态变化、时间门禁配置、托管 owner 切换写 `config.change`；预算参数重算**未落库**（见上表，真实入口缺失）。 |
| 风险拒绝 | **已落库** | 策略 A / 策略 B / 意图准入 / 产品授权拒绝写 `risk.reject`；**手动**风控拒绝**未落库**（#208）。 |
| 保护建立 / 收紧 / 状态更新 | **未落库** | #209：`ProtectionTightenRequest` 缺 `actor` / `request_id`。 |
| 托管启停 | **未落库** | #210：无业务入口；`host.toggle` 仅 demo 虚拟盘强退。 |

测试构造的存储层载荷仅用于验证边界（`test/trade-audit-entry-parity.test.mjs` 等），**不计为业务路径覆盖**；上表只统计真实业务入口产生的审计事件。

## 边界自查

- `git diff 3a56c02d..HEAD -- apps/desktop/src`：只含 `src/trade/audit-event-rules.ts`（新增）、`src/trade/repository.ts`、`src/storage/store.ts`。
- 禁区（`intent-admission.ts` / `manual-desk.ts` / `protection.ts` / `capital-budget.ts` / `migrations.ts` / `sensitive.ts` / `driver.ts` / `src/main/**` / `renderer/**` / `preload/**` / `docs/architecture/**` / `contracts/**`）：零改动。
- `src/trade/audit-event-rules.ts`：零 import（含零类型 import），无 `node:` / `electron` / `fs` / `fetch(` / `process.` / `WebSocket` 等 `scan-trade-boundary` 禁止项；交易边界扫描 0 违规。
- 工作树干净（无未跟踪改动、无临时依赖链接残留）。

## 提交身份回填

实现提交 head / tree / 父提交（本地提交，不 push、不建 PR、不关票）：

- 实现提交 head：`dc18b7826b8c33380460dea4664294a28a4ac112`
- 实现提交 tree：`aa77a779407941fd995017cc2e7cc40bc95f17ed`
- 实现提交父提交：`3a56c02d076fd29b79143cd14764bb46a7602761`（= 基线 `origin/main`）

本回填提交只改证据包的身份行，不改代码内容。
