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

---

# Issue #39 G6 口径批次（`request_id_kind` 标注）验证

本批次只做契约 `/tmp/archbot-trade-keel-39-g6-contract-v1.md`（**v1.1**，2026-12-24，sha256 `96f50c319ff77214e581b0d67cf86bbc308c7bc99a2e9c4c468fdde0b10c8652`）的 **G6 口径批次**与 §9 增补 **O1**。
**本批次合入不构成关闭 #39**（手动交易族 / 保护族 / 托管启停族仍未落审计，见下文「三类未落审计路径保持」）。

本节**只追加**，不改写上方 G4 / G5 / G9 批次的既有记录；上方「本版不做清单」第 1 条（"不改 `request_id` 赋值路径（G6 待 owner 裁定）"）描述的是 G4 批次当时的范围，**G6 已按 owner 裁定实现**，以本节为准。

## 基线与身份

| 项 | 值 |
| :--- | :--- |
| 基线 `origin/main` | `8c8c2ed010ab9b67cfc506a755949dab6d88ead5`（PR #211 / #212 合入后） |
| 工作分支 | `zengyufei/trade-keel-39-g6` |
| 工作区 | `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-39-g6` |
| 实现提交 head | 见本节末「提交身份回填（G6）」 |
| 实现提交 tree | 见本节末「提交身份回填（G6）」 |
| 实现提交父提交 | `8c8c2ed010ab9b67cfc506a755949dab6d88ead5`（= 基线） |

开工前核对：`git rev-parse HEAD` = `8c8c2ed010ab9b67cfc506a755949dab6d88ead5`（与契约基线一致）；`apps/desktop/src/trade/audit-event-rules.ts` 存在（G4 已合入，规则单一源可用）。

## 口径（本批次实际实现）

| 项 | 内容 |
| :--- | :--- |
| 唯一产生点 | `apps/desktop/src/trade/intent-admission.ts` 的准入拒绝审计写入点。`event.correlation_id !== null` → `request_id_kind = 'request'`；`event.correlation_id === null` → `request_id_kind = 'intent_fallback'`。取值由布尔判定派生，全仓只有 `'request'` 与 `'intent_fallback'` 两个字面量，无第三个取值。 |
| `request_id` 取值 | **一字未改**：仍是 `correlation_id ?? intentId`（`intent-admission.ts:859`），只额外算出 kind。 |
| 写入位置 | 审计事件 `payload` 的**顶层键** `request_id_kind`，与 `decision_id` / `source` / `intent_class` / `safe_reason` / `risk_context_version` 并列，同一个 JSON、同一脱敏链路（`sanitizeAuditJson` → `redactFields` + 已登记凭证拦截）。 |
| 未写入 | `reason_code`（仍是既有领域码）、审计表独立列、`before_state` / `after_state`、`order_intents` 行 payload、其它业务字段。 |
| 规则单一源 | `apps/desktop/src/trade/audit-event-rules.ts` 追加 `assertAuditEventPayloadKeys`：payload 含 `request_id_kind` 时取值必须是 `'request'` / `'intent_fallback'`，否则拒写（存储层 `storage_invalid_argument` / 领域层 `trade_invalid_argument`，分层不变）。**G4 既有规则语义（必填、时间可解析、标识安全、脱敏）未改**。 |
| 写入口签名 | **未新增入参**：调用点直接在 payload JSON 里组装该键，写入口只做取值校验；`AuditEventRow` 未加入非列字段。 |
| 覆盖范围 | 仅 `intent-admission` 一个写入点；其它写入点（`strategy-a/b`、`instrument-authorization`、`auto-open-owner`、`account-risk-state`、`time-gate-service`、`main/trade-session`）本批次不标注，保持「未标注 = 未知」。 |
| O1（§9 增补，同批实施） | 强入口 `TradeRepository.appendAuditEvent` 的 `reason_code` 改为 `input.reason_code ?? null` 归一，与弱入口 `LocalStore.appendAuditEvent` 对同一输入同结论：省略形态两入口都落库 `null` 且不抛错（改前强入口触发 NOT NULL → `storage_sql_error`）。显式 `null` 与有值形态行为不变，其它校验未放宽，错误类型分层不变。 |
| O2 / O3 / O4 | 记录性观察，本批次不做（O3 弱入口 JSON 落库文本的 `JSON.stringify` 规范化留待另批）。 |

## 变更文件清单

修改：

- `apps/desktop/src/trade/intent-admission.ts` —— 派生 `request_id_kind`（两个取值）并在准入拒绝审计 payload 顶层写入该键；`request_id` 取值表达式未动。
- `apps/desktop/src/trade/audit-event-rules.ts` —— 追加 `AUDIT_REQUEST_ID_KINDS` / `AUDIT_REQUEST_ID_KIND_KEY` / `assertAuditEventPayloadKeys`（**零 import**，未改既有导出语义）。
- `apps/desktop/src/trade/repository.ts` —— 强入口接入 payload 键白名单校验；`reason_code` 缺省归一为 `null`（O1）。
- `apps/desktop/src/storage/store.ts` —— 弱入口接入 payload 键白名单校验（脱敏已由 G4 收敛到规则单一源，其余零改动）。
- `apps/desktop/test/trade-intent-admission.test.mjs` —— 两处既有**精确**期望同步更新（payload 键集合与逐字 payload 文本），并补 `request_id_kind === 'request'` 断言；断言未被改宽松。
- `output/issue-39/verification.md` —— 本 G6 段落。

新增：

- `apps/desktop/test/trade-audit-request-id-kind.test.mjs` —— G6 专项用例（B1 / B2 / B3 / B4 / B5 / B9，9 例）。

未改（禁区零改动）：`apps/desktop/src/storage/migrations.ts`、`src/trade/{manual-desk,protection,capital-budget,strategy-a-entry,strategy-b-entry,auto-open-owner,instrument-authorization,account-risk-state,time-gate-service}.ts`、`apps/desktop/src/main/**`、`renderer/**`、`preload/**`、`docs/architecture/**`、`contracts/**`、`AGENTS.md`、`GLOSSARY.md`。

## 命令与真实数字

全部命令在 `apps/desktop` 下以 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 执行：纯本地沙箱、合成数据、无实盘/交易所写请求、不读写真实凭证，日志与错误栈脱敏。

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` | 退出码 0 |
| `npm test` | 退出码 0；**tests 828 / pass 828 / fail 0**（基线 819/819，本批次 +9） |
| `npm test` 内置三扫描 | IPC 边界：目标 7、**0 违规**；存储边界：目标 15、**0 违规**；交易边界：目标 114、**0 违规** |
| `npm run evidence:marker` | 退出码 0；合成标记在快照、IPC 错误（`ipc_bad_args` / `ipc_forbidden`）、主进程日志、渲染进程 DOM 文本中均 0 命中 |
| 审计专项清单（8 个文件，见下） | **85 / 85 通过，0 失败、0 跳过** |
| 审计专项清单（不含本批次新文件的原 7 个文件） | **76 / 76 通过，0 失败、0 跳过**（与 G4 批次同一清单同数，本批次 +9 全部来自新文件） |

审计专项清单命令与口径：

```sh
node --test test/trade-audit-paths.test.mjs test/trade-audit-entry-parity.test.mjs \
  test/trade-strategy-a-entry.test.mjs test/trade-account-risk.test.mjs \
  test/trade-instrument-authorization.test.mjs test/trade-ipc.test.mjs \
  test/trade-protection.test.mjs test/trade-audit-request-id-kind.test.mjs
```

## B1–B9 自证

| 断言 | 自证 | 落点 |
| :--- | :--- | :--- |
| **B1 真实请求标识路径** | 走完整准入判定链（`correlation_id = 'req-g6-real'`）落一条 `risk.reject`：`payload.request_id_kind === 'request'`，`request_id === 'req-g6-real'` 且 `!== entity_id`。 | `test/trade-audit-request-id-kind.test.mjs`「B1 真实请求标识路径」 |
| **B2 兜底路径** | `correlation_id === null` 时：`payload.request_id_kind === 'intent_fallback'`，`request_id === entity_id === 'intent_g6_open_btc'`。 | 同上「B2 兜底路径」 |
| **B3 取值集合** | 合法取值两个写入口都接受（4 行落库，取值均属两值集合）；`'REQUEST'` / `'unknown'` / `'intent'` / `''` / `null` / `1` / `true` / 对象 共 8 组非法取值，存储层抛 `storage_invalid_argument`、领域层抛 `trade_invalid_argument`，`audit_events` 行数 0。全仓该键只有 `'request'` 与 `'intent_fallback'` 两个字面量。 | 同上「B3 取值集合只有两种」「B3 其它取值两个写入口都拒写且不落库」 |
| **B4 位置约束** | `reason_code` 仍为既有领域码 `product_unauthorized`；`pragma_table_info('audit_events')` 仍 **13 列**且不含 `request_id_kind`；`schema_migrations` 版本仍 `[1,2,3,4,5,6,7]`；`before_state` / `after_state` 为 `null` 且不含该键；`order_intents` 0 行（准入拒绝不写意图行）。 | 同上「B4 标注只进 payload 顶层键」「B4 标注不进 before_state / after_state，也不进 order_intents 行 payload」 |
| **B5 向后兼容** | 写入一条无该键的「历史事件」后，两个读接口各返回 1 行、**不报错**，payload 不含该键（语义为「未标注 / 未知」，不被推断为 `'request'`）；`UPDATE` 该行被 append-only 触发器拒绝（错误含 `append-only`），行内容保持原样。 | 同上「B5 历史事件（无该键）读取不报错……」 |
| **B6 不弱化** | 基线 `npm test` 819/819 全绿 → 改动后 828/828 全绿且用例数不降；既有 fail-closed 用例（缺必填、非法时间、敏感标识、非法 JSON、哨兵不回显、幂等、隔离）全部保持绿；两处既有期望为**精确匹配**同步更新，未改宽松。 | 本节「命令与真实数字」+ `test/trade-intent-admission.test.mjs` |
| **B7 边界** | `git diff 8c8c2ed0..HEAD -- apps/desktop/src` 只含 `src/trade/intent-admission.ts`、`src/trade/audit-event-rules.ts`、`src/trade/repository.ts`、`src/storage/store.ts` 四个白名单文件；禁区零改动；`audit-event-rules.ts` 零 import、无 `scan-trade-boundary` 禁止项（交易边界扫描目标 114、0 违规）；未新增审计写入点、未新增表列与迁移、未新增领域码 / IPC 通道。 | 本节「变更文件清单」+ 提交后 `git diff` 复核 |
| **B8 命令** | `npm run typecheck` 0；`npm test` 828/828 全绿（≥ 基线 819）；三扫描 0 违规；`npm run evidence:marker` 0；本文件含 G6 段落与全部真实数字。 | 本节「命令与真实数字」 |
| **B9 两入口 reason_code 省略同结论** | 省略 `reason_code` 的输入：存储层与领域层都落库 `null` 且不抛错（改前强入口为 `storage_sql_error`）；显式 `null` 两入口落 `null`、有值 `risk_daily_stop` 两入口落同值，行为不变。 | 同上「B9 两入口对 reason_code 省略的输入同结论」「B9 显式 null 与有值形态两入口行为不变」 |

## 向后兼容说明

- **写侧**：被标注的写入点**总是**写 `'request'` 或 `'intent_fallback'` 之一，不写第三值，也不省略。
- **读侧**：历史事件（本批次之前写入）没有该键。两个读接口按「**未标注 / 未知**」处理——不抛错、不拒绝返回该事件、不推断为 `'request'`；本批次未新增任何读侧字段，未牵出 IPC 字段与 ADR-0009。
- **历史行不改写**：`audit_events` 的 append-only 触发器本就拒绝 `UPDATE` / `DELETE`；本批次未新增改写入口，也未回填历史行。
- **可检索性不变**：`request_id` 仍按原值可查（按 `request_id` / `entity_type` + `entity_id` 检索语义未动），事件顺序未动。

## 三类未落审计路径保持（标注亦未覆盖）

| 业务路径 | 现状 | 票号 | 本批次说明 |
| :--- | :--- | :--- | :--- |
| 手动下单 / 撤单 / 减仓 / 平仓与手动风控拒绝 | **未落库** | #208 | 无真实 `request_id` 可透传，不得用 `intent_id` / `operation_id` 冒充；本批次不新增落库路径，也不为其伪造 `request_id_kind`。 |
| 保护建立 / 收紧 / 状态更新 | **未落库** | #209 | `ProtectionTightenRequest` 缺 `actor` / `request_id`；同上，不标注。 |
| 托管启停 | **未落库**（当前无业务入口） | #210 | `host.toggle` 仅 demo 虚拟盘强退，不是托管启停事件；同上，不标注。 |

**三类路径仍未通过 REQ-G-05 验收，#39 保持 OPEN。** 本批次不关闭 #39。

## 其它写入点保持「未标注 = 未知」

`strategy-a-entry.ts` / `strategy-b-entry.ts` / `instrument-authorization.ts` / `auto-open-owner.ts` / `account-risk-state.ts` / `time-gate-service.ts` / `main/trade-session.ts` 本批次**零改动**，其事件 payload 不含 `request_id_kind`，读侧按「未标注 / 未知」处理。是否全域标注由 PMBot 决定，属后续批次。

## 配置迁移

**本批次无 schema 迁移、无 Up/Down 脚本。** `request_id_kind` 是审计事件 `payload` JSON 内的键，不是表列；`audit_events` 仍 13 列、约束与索引未变，`schema_migrations` 版本未变。

## 边界自查

- `git diff 8c8c2ed0..HEAD -- apps/desktop/src`：只含 `src/trade/intent-admission.ts`、`src/trade/audit-event-rules.ts`、`src/trade/repository.ts`、`src/storage/store.ts`。
- 禁区（`migrations.ts` / `manual-desk.ts` / `protection.ts` / `capital-budget.ts` / `strategy-a-entry.ts` / `strategy-b-entry.ts` / `auto-open-owner.ts` / `instrument-authorization.ts` / `account-risk-state.ts` / `time-gate-service.ts` / `src/main/**` / `renderer/**` / `preload/**` / `docs/architecture/**` / `contracts/**`）：零改动。
- `src/trade/audit-event-rules.ts`：零 import（含零类型 import），无 `node:` / `electron` / `fs` / `fetch(` / `process.` / `WebSocket` 等 `scan-trade-boundary` 禁止项。
- 工作树干净（无未跟踪改动、无临时依赖链接残留）。

## 提交身份回填（G6）

实现提交 head / tree / 父提交（本地提交，不 push、不建 PR、不关票）：

- 实现提交 head：`6aa0df43be688ff0117884f0f1ef4caf3954b60c`
- 实现提交 tree：`fab059ec6955fde72ad5dd003ebabab5dbf7a1cb`
- 实现提交父提交：`8c8c2ed010ab9b67cfc506a755949dab6d88ead5`（= 基线 `origin/main`）

本回填提交只改证据包的身份行，不改代码内容。
