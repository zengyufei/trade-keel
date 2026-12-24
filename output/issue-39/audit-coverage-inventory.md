# Issue #39 审计覆盖盘点

> **身份**：本批次（G4 / G5 / G9）基线 `origin/main` = `3a56c02d076fd29b79143cd14764bb46a7602761`；
> 实现提交 head `dc18b7826b8c33380460dea4664294a28a4ac112`，tree `aa77a779407941fd995017cc2e7cc40bc95f17ed`，
> 父提交 `3a56c02d`。命令与真实数字见 `verification.md`。
>
> **本文件分两层阅读**：
>
> - 「开工盘点（历史快照）」原样保留，其盘点基线为 `cc3d83cc980ec8458c5fa6eaf2069d9f40de0991`，
>   **是历史快照，不代表当前事实，也不代表五类业务路径已经齐备或已验收**。
> - 「以当前 `main`（`3a56c02d`）为准的现状更正」给出该快照在当前基线上的更正；
>   冲突时**以现状更正与 `verification.md` 为准**。
>
> 本批次（G4 / G5 / G9）只做「两个审计写入口校验等价 + 两个读接口时间线口径统一 + 证据包刷新」，
> **不新增任何审计写入点，不新增业务路径覆盖**；#39 保持开放。

---

## 开工盘点（历史快照，盘点基线 `cc3d83c`）

本文件是开工盘点，不代表五类业务路径已经齐备。核查范围为 base 上 `apps/desktop/src` 与相邻测试。

| 路径 | 当前真实入口/落库 | 当前要素情况 | 缺口 |
| --- | --- | --- | --- |
| 订单 / 意图 | `OrderIntentManager.submit` 建立 client intent 并推进生命周期；策略 A 入口 `StrategyAEntry.recordReceipt` / `recordRiskRejection` 直接写审计；`TradeSession.submitIntent` 有独立的 `risk.reject` SQL | 策略入口部分有 actor、mode、时间、request_id、状态及 client intent id；存储层表、按请求检索及订单意图查询已存在 | 手动订单路径没有统一审计；策略写入绕过 `LocalStore.appendAuditEvent`；事件规范与订单/意图关联不统一；TradeSession 风险拒绝是裸 SQL；不能据当前测试声称所有订单入口都有审计 |
| 配置变化 | `LocalStore.appendAuditEvent` 有通用写入；`CapitalBudgetBook` 记录 `config.change`；#34 风险状态及 #35 授权模块各有专用写入 | 部分配置事件具有前后状态、actor、时间、请求；按 requestId 可查 | 入口分散，校验/脱敏有绕过可能；未证明所有相关配置变化真实业务入口均写完整事件 |
| 托管启停 | base 中未发现可写的托管启停业务入口 | 无 | 本票不伪造实现；记录为该 base 尚无业务事件来源，等待 ArchBot 确认现有可验证入口范围或由真实入口后续接入 |
| 风险拒绝 | `StrategyAEntry.recordRiskRejection` 与 `TradeSession.submitIntent` 写 `risk.reject`；授权模块用 `TradeRepository.appendAuditEvent` | 有具体拒绝原因及请求关联，但写入方式、实体/状态字段不统一 | 需对实际入口增加真实断言并统一使用存储辅助；不得新增/伪造不存在的风险路径 |
| 保护建立/修改 | `ProtectionManager` 对保护状态落 `protections` 表 | 未发现 `audit_events` 写入 | 保护建立/收紧等真实路径缺审计事件；本票可在保护业务入口接入写入，不改保护业务语义 |

### 已有基础能力

- `audit_events` 表已有 `actor/mode/occurred_at/before_state/after_state/request_id` 等列；不需要 schema 迁移。
- 数据库层已有 `UPDATE` / `DELETE` append-only trigger。
- `LocalStore.appendAuditEvent` 已做非空校验、JSON 校验、已登记秘密值拦截；但 `occurred_at` 缺省自动填当前时间，`before_state` / `after_state` 缺省被规范成 null，缺少“字段未提供”与“显式 null”的区别。
- `LocalStore.listAuditEvents` 已按模式/账户隔离，支持实体、请求过滤；时间线为 `occurred_at DESC, event_id ASC`。已有时间与实体索引，无单独请求/重放读接口，但可用同一列表 API 的 `requestId` 过滤。
- `TradeRepository.appendAuditEvent` 为另一套裸写实现；`strategy-a-entry.ts`、`trade-session.ts`、`account-risk-state.ts` 仍直接 SQL 写审计。

### 初步补齐计划

1. 让统一写入口对调用方显式提供所有必填字段；`occurred_at`、状态键缺失时失败，显式 null 仍允许。
2. 在允许范围内将专用调用点接到统一辅助或提供等价统一验证，保证写失败不会静默降级。
3. 给真实订单（通过真实订单意图入口）、配置、风险拒绝及保护建立/修改业务路径增加事件完整性断言；托管启停仅在确认存在真实业务入口时覆盖，不造假事件。
4. 以合成敏感标记穿过真实业务路径并扫描持久化字段，验证零泄漏；验证按请求/实体检索、时间顺序、mode/account 隔离与 append-only。

如果进一步核验发现缺少契约要求的列，暂停并上报 ArchBot/PMBot；当前 schema 已包含 brief 所列全部要素，暂不计划改表。

### 本次实现与剩余限制（partial / NOT VERIFIED）

- `LocalStore.appendAuditEvent` 现在要求显式传入 `occurred_at`、`before_state`、`after_state`；状态允许显式 `null`，缺字段时在 SQL 前失败。新增测试验证缺时间/前状态/后状态均拒绝且合法 null 可写。
- 本票不再给 `ProtectionManager` 合成 `actor='system'` 或 `protection:<id>` request_id。该管理器现有请求类型没有操作者/请求字段，无法满足 REQ-G-05 的调用级追溯；必须由真实入口补充字段后才能接入审计，当前列为接口缺口。
- 托管启停真实写入口在 base 不存在，不能生成或伪造审计事件；列为接口缺口，需真实入口和操作者/请求标识后再接。
- 分散在手动订单、配置及风险拒绝路径的 SQL 尚未迁移到统一辅助；本 incremental 交付只收紧存储层必填校验，不声称统一审计完成。
- 不得据本文件宣称五类审计路径全覆盖、`REQ-G-05` 已完成或 Issue #39 可关闭。其余既有真实路径及原始缺口仍按上表记录。

### 本轮验证（历史快照，盘点基线 `cc3d83c` 当时）

- `npm ci`、`npm run typecheck`、`npm run build`、`npm test` 均已执行；`npm test` 全量通过，含 IPC/storage/trade 扫描 0 违规。
- 针对新增内容：`node --test test/sqlite-storage.test.mjs` 22/22 通过。
- 仓库级 `git diff --check cc3d83cc980ec8458c5fa6eaf2069d9f40de0991..HEAD`：0。
- 未改 schema/migrations；无需迁移演练。

---

## 以当前 `main`（`3a56c02d`）为准的现状更正

以下逐条更正上表中的过时描述。**历史快照的结论不改写为「已验收」**，只标注事实变化与仍未落地的部分。

| 快照中的描述 | 当前 `main` 事实 | 状态 |
| --- | --- | --- |
| 「`TradeSession.submitIntent` 有独立的 `risk.reject` SQL」「TradeSession 风险拒绝是裸 SQL」 | `src/` 内**没有**任何绕过仓储层的 `audit_events` 裸 SQL：全部写入集中在 `src/trade/repository.ts:265`（`TradeRepository.appendAuditEvent`）与 `src/storage/store.ts:326`（`LocalStore.appendAuditEvent`）。手动会话 `TradeSession.submitIntent`（`src/main/trade-session.ts:236`）**不写审计**；策略与准入链路的风险拒绝走 `src/trade/intent-admission.ts:862`、`strategy-a-entry.ts:575`、`strategy-b-entry.ts:766` 的 `TradeRepository.appendAuditEvent`。 | 快照描述已过时；以本行为准 |
| 「策略写入绕过 `LocalStore.appendAuditEvent`」「`strategy-a-entry.ts`、`trade-session.ts`、`account-risk-state.ts` 仍直接 SQL 写审计」 | 策略 A / 策略 B / 准入 / 账户风险状态 / 授权 / 时间门禁 / 托管 owner 切换 / 宿主 `host.toggle` 全部走**同一个**领域层入口 `TradeRepository.appendAuditEvent`（`src/` 内 `git grep` 共 11 处调用点，无裸 SQL）。`LocalStore.appendAuditEvent` 在 `src/` 内**无生产调用点**，仅测试使用。 | 快照描述已过时；以本行为准 |
| 「入口分散，校验/脱敏有绕过可能」 | 本批次（G4）已把「必填要素 + `occurred_at` 可解析 + 标识安全 + JSON 脱敏」抽到单一规则源 `src/trade/audit-event-rules.ts`，两个写入口同规则同结论；错误类型仍分层（`storage_invalid_argument` / `trade_invalid_argument`）。 | 已收敛；细节见 `verification.md` |
| 「`LocalStore.listAuditEvents` 时间线为 `occurred_at DESC, event_id ASC`」 | 本批次（G5）已统一为 `ORDER BY julianday(occurred_at) ASC, rowid ASC`（时间正序 + 同刻按追加序），与 `TradeRepository.listAuditEvents` 相同；过滤与 limit 语义不变。 | 已统一 |
| 「`LocalStore.appendAuditEvent` … `occurred_at` 缺省自动填当前时间，`before_state`/`after_state` 缺省被规范成 null」 | 该快照期已修正为「必须显式提供」，本批次继续沿用并扩展到两个入口（`occurred_at` 必须可解析；前后状态显式 `null` 合法、缺字段拒写）。 | 仍然成立（已加强） |
| 「手动订单路径没有统一审计」 | **仍然成立**：手动下单 / 撤单 / 减仓 / 平仓与手动风控拒绝仍未落审计 → 票 **#208**（宿主手动入口需透传真实 `request_id`，`request_id` 为 `NOT NULL`，不得伪造）。 | 未落地 |
| 「保护建立/收紧等真实路径缺审计事件」 | **仍然成立**：`src/trade/protection.ts` 至今无审计写入 → 票 **#209**（`ProtectionTightenRequest` 无 `actor` / `request_id`）。 | 未落地 |
| 「base 中未发现可写的托管启停业务入口」 | **仍然成立**：`host.toggle` 只是 demo 虚拟盘强退（`src/main/trade-session.ts:336-352`），不是托管启停 → 票 **#210**（当前无托管启停业务入口）。 | 未落地 |
| 「预算参数重算 `config.change`」 | 事件构造器已在（`src/trade/capital-budget.ts:1033` `toBudgetConfigAuditEvent`），但 `src/` 内无 `.configure(` 调用点，**无真实触发入口**，因此不落库；随「预算 / 风险参数配置入口」票跟进。 | 未落地 |

### 当前实际落库的 `action` 取值

`config.change`、`risk.reject`、`order_intent.submit`、`host.toggle`（后者仅 demo 虚拟盘强退）。
目标枚举 ≠ 已实现：`order.cancel` / `protection.update` **未落库**。

### 结论口径（不变）

不得据本文件宣称五类审计路径全覆盖、`REQ-G-05` 已完成或 Issue #39 可关闭。
本批次（G4 / G5 / G9）合入**不构成关闭 #39**；#39 保持开放，等待 #208 / #209 / #210 与 G6 落地。
