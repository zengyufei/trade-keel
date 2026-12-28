# #210 实现契约 v1.3：托管启停审计（REQ-T2-14 遗留 G3）

| 项 | 值 |
|---|---|
| 票 | trade-keel #210（Milestone T8，`ready-for-agent`） |
| 需求 | REQ-T2-14 遗留 G3；功能归属 FN-11.2 审计日志 |
| 前置 | #224（已合入 main，PR #252 → `097b5c5`）；口径对齐 #74 |
| 版本 | **v1.3（2026-12-28）**，替代 v1.2（sha256 `83fac36a…f22f9`，作废）、v1.1（`90e9b805…d262`，作废）、v1（`210ca418…a35e`，作废） |
| 范围裁定 | PMBot 2026-12-28：**收缩**为「补校验 + 补断言 + 证据包 + 文档更正」（#210 comment 8138886660） |
| 入口形态 | 沿用 owner 对 #224 的裁定**乙**：主进程服务入口 + 状态机，零 IPC/UI；不新增审计查询面 |
| 分流 | 实现 = BackendBot（非界面）；复核 = ReviewBot；合入 = PMBot 按流程提请 owner 授权 |

## 0. 修订记录

| 版本 | 变更 | 依据 |
|---|---|---|
| v1 | 首版 | 差距核定 |
| v1.1 | ① AUD-08 与 §4 的「payload 键白名单」按实现改正：写入口只校验 `payload.request_id_kind`，其它键放行；② AUD-03 删 `watermark`（halt 行不写它），挪到 AUD-04 的 settled 行；③ AUD-10 改两段：另建绑定另一作用域的实例查询为空，原实例传别的作用域抛 `trade_scope_violation`；④ AUD-11 按 #74 实际行字段（`trading_arm_gate`、`{armed}`、`risk.reject` 的 unknown 行）改写；⑤ 补 `docs/architecture/t2-execution-contract.md:283/:286` 的更正与「合入不关闭 #39」声明 | PMBot 核对回执 msg_0b2e8c737747（4 阻断 + 1 缺失） |
| v1.2 | ⑥ AUD-02 按实现改正：`disable`/`estop` 行 `after` **仅** `{"state":<to>}`，行级 `reason_code` 为 `null`，`halt_status` 与 `cancelled_count/kept_count/pending_count` 只在 `payload`（`haltLike` 不传 `haltStatus/reasonCode` extras）；⑦ AUD-11③ #74 `unknownRow` 字段写实（`managed_halt` / `risk.reject` / 两个状态 `null` / `unknown_state_reconcile_required` / kind `managed_halt_unknown`） | PMBot 核对回执 msg_5c523257a83b（1 阻断 + 1 建议） |
| v1.3 | ⑧ §3 证据路径改仓库根 `output/issue-210/**`（v1.2 的 `apps/desktop/` 前缀为笔误）；⑨ AUD-07 按可达路径写实：控制字符只在服务入口 `assertContext` 拦 `request_id`/`actor`，写入口 `assertSafeAuditIdentifier` 只拦凭证形态；新增 Q-210-5 记录该差异 | BackendBot 回交 msg_1eafa4ae9e76（AUD-07 实测分歧）+ 我复核 `storage/driver.ts:143-147`、`managed-hosting-service.ts:39` |

## 1. 结论摘要（三句话）

1. #210 的 AC-1「缺字段明确失败」**在主分支上已经成立**，不需要改任何源码：共享强写入口 `TradeRepository.appendAuditEvent` 在写库前已调用单一规则源 `assertAuditEventRequired`。因此本票对 PMBot 的甲/乙选择取**乙**——不改共享入口，只在测试层断言既有行为。
2. 本票唯一代码产物是**断言与证据**：新增一个测试文件，把「字段齐全 / 缺字段明确失败 / 按 request_id 检索重放 / 模式与账户隔离 / 与 #74 口径一致 / 零新增面」逐条钉住，证据落 `output/issue-210/`。
3. 不做新表、新 action、新 IPC、新 UI、新领域码；`host.toggle` + `entity_type=managed_hosting` + 5 个 kind 的口径由 #224 定义，本票只引用不改动。**本票只清 #39 缺口清单 G3；#39 整体收口口径仍待 owner（item 322），本票合入不关闭 #39。**

## 2. 现状差距核定（直接证据，基线 `097b5c5`）

| 票面要求 | 现状 | 证据（`097b5c5`） | 结论 |
|---|---|---|---|
| 启停各有真实业务入口 | 已交付 `enable/disable/estop/halt/resume` 五入口，状态机五态 | #224 实现（`managed-hosting-service.ts`，PR #252，ReviewBot AUDIT_VALID） | 已成立，不重做 |
| 审计事件字段齐全：操作者、模式、时间、前后状态、关联请求标识 | 行含 `actor / occurred_at / before_state / after_state / request_id`，`entity_id=<mode>:<mask>`，`action=host.toggle`，`entity_type=managed_hosting` | `managed-hosting-service.ts:42-43`（ACTION/ENTITY_TYPE）、`:433`（`entityId`）、`:437`（`eventId`）、`writeTransitionRow` | 结构上已成立 |
| 缺字段明确失败 | 强入口写库前已校验必填与非空、时间可解析、前后状态显式提供 | `audit-event-rules.ts:60` `assertAuditEventRequired`；`repository.ts:284` `appendAuditEvent`，`:289` 调用；弱入口 `storage/store.ts:305`、`:308` 同规则 | **已成立**，本票只补断言 |
| 可按请求标识检索重放 | `findAuditEventByRequest(scope, requestId, 'host.toggle', 'managed_hosting')` 已是 #224 幂等锚点；列举面可用 `listAuditEvents({request_id})` | `repository.ts` `findAuditEventByRequest` / `listAuditEvents`；`managed-hosting-service.ts:481`、`:485` | 已成立，不新增查询面 |
| 模式/账户隔离 | 审计读写按绑定作用域过滤，跨域直接拒绝 | `repository.ts:232-233` `assertScope(scope, boundScope)` → `trade_scope_violation`；`findAuditEventByRequest` / `listAuditEvents` 首行调用 | 已成立（**跨域是抛错，不是返回空**，见 AUD-10） |
| 与 #74 停/急停口径一致 | `disable/estop` 复用 #74 `applyHalt(trigger='manual_estop')`；`resume` 透传 #74 | 契约 v1.1 §A3/A4；#74 `live-managed-halt-service.ts` `haltRow` / `resumeRow` / `unknownRow`（`:936`、`:956`、`:975`） | 已成立，本票按实际字段补断言 |
| 证据落 `output/issue-<号>/` | 无 | — | **本票交付** |

## 3. 写入边界（白名单）

实现切片只此两处：
1. **新增** `apps/desktop/test/trade-issue-210-managed-hosting-audit.test.mjs`（唯一测试文件；用例 `AUD-01`…`AUD-13`，与 §5 一一对应）。
2. **新增** `output/issue-210/**`（仓库根；`apps/desktop/output` 不存在，#72/#74/#224 证据同址）（README、assertion-matrix、audit-field-matrix、logs）。

doc-only 分支（本契约所在分支）另有且仅有：
3. `docs/architecture/issue-210-implementation-contract.md`（本文件）。
4. `docs/architecture/t2-execution-contract.md` 的两处更正（§7 末尾列明原文与改文）。

**禁止路径零 diff**：`apps/desktop/src/trade/repository.ts`、`apps/desktop/src/trade/audit-event-rules.ts`、`apps/desktop/src/storage/store.ts`（共享审计入口与规则源，本票取乙零改）；`apps/desktop/src/main/**`、`apps/desktop/src/trade/**`（#224 已冻结行）；IPC 两文件、`preload`、`renderer`、`storage/migrations*.ts`、`scripts/**`、`package.json`、`docs/contracts/**`。

判据：`git diff $M..HEAD -- <上述全部>` 输出空；提交后 `git status --porcelain` 0 行。

## 4. 字段与语义口径（只引用，不定义）

| 字段 | 来源 | 必填 | 缺失/非法时 |
|---|---|---|---|
| `event_id` | `host.toggle:managed_hosting:<request_id>`（`managed-hosting-service.ts:437`） | 是 | `trade_invalid_argument`，`field='event_id'` |
| `occurred_at` | 入口 `input.occurred_at`（ISO 可解析） | 是 | 同上，`field='occurred_at'` |
| `actor` | 入口 `input.actor` | 是 | 同上，`field='actor'` |
| `action` | 常量 `host.toggle` | 是 | 同上，`field='action'` |
| `entity_type` | 常量 `managed_hosting` | 是 | 同上，`field='entity_type'` |
| `entity_id` | `<mode>:<mask(account_id)>`（`:433`） | 是 | 同上，`field='entity_id'` |
| `request_id` | 入口 `input.request_id` | 是 | 同上，`field='request_id'` |
| `before_state` | `{"state":<from>}` | 必须显式（允许 `null`） | 缺字段即拒，`field='before_state'` |
| `after_state` | `{"state":<to>}`；仅 halt 额外 `halt_status/reason_code`、仅 settled 额外 `watermark`；`disable`/`estop` 不传 extras，`after` 仅 `{"state":<to>}` | 必须显式（允许 `null`） | 缺字段即拒，`field='after_state'` |
| `payload` | 各 kind 的业务字段（见 AUD-01…AUD-04） | 否 | 必须是 JSON 对象或显式 `null`（`sanitizeAuditEventJson`，`audit-event-rules.ts:157`） |
| `payload.request_id_kind` | 若出现，必须 ∈ `{request, intent_fallback}` | 否（缺键放行，语义「未标注」） | 非法值整体拒写，`field='payload.request_id_kind'`（`audit-event-rules.ts:121-147`） |
| `reason_code` | #74 口径（`RecoveryGateReasonCode` 或 `null`） | 否 | 省略归一为 `null` |

**两处必须澄清的事实**（v1 写错过，v1.1 改正）：
- **写入口没有 payload 键白名单**。`assertAuditEventPayloadKeys` 只判 `payload.request_id_kind` 一个键的取值；其它键一律放行，缺该键也放行。`payload.kind` 为 5 值是 **#224 写入方义务**，由 AUD-05 观测覆盖，不是写入口校验。
- `watermark` 只在 `settled` 行出现（`writeTransitionRow` 仅当 `extras.watermark` 显式传入才写，唯一传它的是 resume 路径 `:369-370`，值 `outcome.watermark`）；halt 行只有 `halt_status`/`reason_code` 与 payload 计数。

标识安全：`event_id / entity_id / request_id / actor / occurred_at / action / entity_type` 均过 `assertSafeAuditIdentifier`（`audit-event-rules.ts:87`，`repository.ts:292` 调用）。**该校验只拦凭证形态**（`storage/driver.ts:143-147`：`redact` 后不等即拒），**不拦换行/控制字符**；控制字符拦截发生在服务入口（`ManagedHostingService.assertContext`，`/^[A-Za-z0-9_.:@-]{1,128}$/`，只约束 `request_id` 与 `actor`）。`entity_id` 由服务派生（`assertTradingMode` + `ACCOUNT_ID_PATTERN` 的 `account_id` 掩码），调用方不可注入。本票不新增错误码；错误语义沿用 `trade_invalid_argument`（领域层）与 `storage_invalid_argument`（弱入口），只断言其可辨识性（`field` 必填）。

## 5. 断言清单（13 条，测试文件内唯一编号）

| 编号 | 断言 | 判据要点 |
|---|---|---|
| AUD-01 | `enable` 写一行：kind `managed_hosting_enable`，`before={"state":"disabled"}`，`after={"state":"enabled"}`，`actor/occurred_at/request_id/entity_id` 与入参一致 | 行字段逐项比对 |
| AUD-02 | `disable` → `managed_hosting_disable`，`enabled→stopped`；`estop` → `managed_hosting_estop`，`enabled→estop`；两行 `after` **仅** `{"state":<to>}`（深比较），行级 `reason_code` 为 `null`，`halt_status` 与 `cancelled_count/kept_count/pending_count` 只在 `payload`（`managed-hosting-service.ts:405-420` `haltLike` 不传 `haltStatus/reasonCode` extras） | 行存在 + `after` 深比较 + payload 字段 |
| AUD-03 | `halt`（`trigger='assess'`）：`stop → stopped`、`unknown → pending_recovery`，kind `managed_hosting_halt`，`after` 含 `halt_status`/`reason_code`，payload 含 `cancelled_count/kept_count/pending_count`；**断言 after 与 payload 均不含 `watermark`** | 两场景各一行；负向断言 |
| AUD-04 | `resume` 写 `managed_hosting_settled`，`from∈{stopped,estop,pending_recovery} → disabled`，不回 `enabled`；`after.watermark` 与 `payload.watermark` 同值且等于 #74 `outcome.watermark` | 三起点各一行 + watermark |
| AUD-05 | 五 kind 实际出现值集合 = `MANAGED_HOSTING_AUDIT_KINDS`（5 值），无第六种；`action` 仅 `host.toggle`，`entity_type` 仅 `managed_hosting` | 集合相等（观测口径，不是写入口校验） |
| AUD-06 | 缺字段明确失败：分别缺 `actor`、缺 `after_state`、`before_state` 未提供、`occurred_at` 不可解析、`event_id` 空串直调 `appendAuditEvent` → `trade_invalid_argument` 且 `details.field` 命中对应字段；`audit_events` 行数前后相等 | 五子例 + 零写 |
| AUD-07 | 标识安全（按**可达路径**，v1.3 写实）：服务入口 `assertContext`（`managed-hosting-service.ts:39`）拒绝含换行/NUL 的 `request_id` 与 `actor`（`trade_invalid_argument`，零写）；`entity_id` 由服务派生、调用方不可注入。写入口 `assertSafeAuditIdentifier` 只拦凭证形态、不拦控制字符——直调写入口带控制字符会被接受，记为 **Q-210-5**，不属本票 | 服务入口两子例 + 直调行为记录 |
| AUD-08 | `payload.request_id_kind` 非法值（如 `'unknown_kind'`）→ 拒写 `trade_invalid_argument`，`field='payload.request_id_kind'`，零写；**同时断言**：payload 含其它自定义键（如 `foo`）与缺该键两种输入**均被放行**（写入口无键白名单） | 一拒一放，防未来误加白名单 |
| AUD-09 | 按 `request_id` 检索重放：`findAuditEventByRequest` 命中行与写入行逐字段一致；`listAuditEvents({request_id})` 同集；同 `request_id` 重放返回同一 `event_id` 且状态不变（#224 幂等） | 三面一致 |
| AUD-10 | 隔离两段：① 同一 driver 另建绑定 `(另一 mode 或另一 account_id)` 的仓储/存储实例 → `findAuditEventByRequest` 返回 `undefined`、`listAuditEvents` 为空；② 原实例传入另一个 scope → 抛 `trade_scope_violation`（`repository.ts:232-233`） | 空结果 + 抛错各断言 |
| AUD-11 | 与 #74 口径一致，按实际行字段：① `estop`/`disable` 后 #74 行（`event_id=host.toggle:<rid>`、`entity_type=trading_arm_gate`、`before={"armed":true}`、`after={"armed":false}`、`reason_code=null`、`payload.kind=managed_halt` 且 `trigger='manual_estop'`）与本服务行（`host.toggle:managed_hosting:<rid>`、`managed_hosting`、`after.state` 为停机态）**并存且同 `request_id`、`event_id` 不同**，两行可按 `(action, entity_type)` 分别检索；② `resume` 后 #74 `resumeRow`（`before={"armed":false}`、`after={"armed":true}`、`payload.kind=manual_resume`）与本服务 settled 行并存，`armed false→true` 对应 hosting 停机态→`disabled`；③ `halt` 的 unknown 场景 #74 写 `unknownRow`：`action='risk.reject'`、`entity_type='managed_halt'`、`before_state=null`、`after_state=null`、`reason_code='unknown_state_reconcile_required'`、`payload.kind='managed_halt_unknown'`（`live-managed-halt-service.ts:975-989`），与本服务 `pending_recovery` 行（`host.toggle` / `managed_hosting`）并存且同 `request_id` | 三子例；**不断言** #74 行与 settled 行 watermark 相等（来源不同：`input.occurred_at` vs `outcome.watermark`） |
| AUD-12 | 零新增面：`LATEST_SCHEMA_VERSION` 与 `MIGRATIONS` 条目数不变（8）；IPC 通道数 13 不变；`src/main` `.arm(` 调用仍 0；`payload.kind` 不新增值 | 静态断言 |
| AUD-13 | 拒绝路径零审计行：`state_conflict`、`duplicate_id`（同 `request_id` 不同 kind）、确认无效三类拒绝后 `audit_events` 行数不变 | 三场景 |

**测试纪律**：从 `../dist/**` 导入（仓库既有约定）；无 `.skip`/`.only`；编号唯一；每例比较 `tableCounts` 前后相等（拒绝路径）。

## 6. 不做什么

- 不改 `appendAuditEvent` / `audit-event-rules.ts` / `store.ts`（甲方案不做：目标行为已存在，改共享强写入口对 20+ 生产写点只有回归风险、无增益）。
- 不新增 IPC、审计查看/导出界面；若将来要产品面，另开票走界面契约 + ADR-0009，并先由 owner 重新裁定入口形态（会与 #224 裁定乙冲突）。
- 不把 demo 虚拟盘强退（`trade-session.ts` 的 `host.toggle` 用途）当托管启停入口、不混用语义。
- 不接实盘写请求、不新增领域码、不读取/输出/提交真实凭证。
- 不关闭 #39（本票只清 G3）。

## 7. 文档更正（本分支内一并提交）

`docs/architecture/t2-execution-contract.md`：
1. `:283`「action 覆盖口径」括号内原文「`host.toggle` 现仅用于 demo 虚拟盘强退审计，**不是托管启停事件**」→ 改为：`host.toggle` 现落三个科目，按 `entity_type` + `payload.kind` 区分——`trading_arm_gate`（#74 停机/恢复闸门行，kind `managed_halt` / `manual_resume`）、`managed_hosting`（#224 托管启停行，kind `managed_hosting_enable/disable/estop/halt/settled`）、demo 虚拟盘强退（`trade-session.ts`）；三者不得混用。
2. `:286`「托管启停 → #210（无业务入口）」→ 改为：托管启停 → #210（业务入口已由 #224 交付并合入 main；审计要素的断言与证据包由 #210 补齐，**合入前仍不得记为已验收**）。
3. 同段末尾补一句「#39 整体收口口径仍待 owner（item 322），#210 合入不关闭 #39。」

## 8. 证据包（`output/issue-210/`）

| 文件 | 内容 |
|---|---|
| `README.md` | 契约引用（v1.3 行数/字节/sha256/合入 commit）、BASE 行（`b3acc3d`）、结论、复跑命令 |
| `assertion-matrix.md` | 13 行，`AUD-01`…`AUD-13` ↔ 用例名 ↔ 票面 AC |
| `audit-field-matrix.md` | 五入口 × 字段实测表（含 #74 并存行） |
| `logs/*.log` | `npm-test.log`（全量，期望 1266+13）、单文件日志、`typecheck.log`、`build.log`、`scan:ipc/storage/trade` |

证据纪律：不写绝对路径（无 `/Users/`、`/tmp/`）；合成 scope；数字必须来自当次实跑。

## 9. 基线与判据

- 契约正文**不写死 BASE OID**；实际值由实现切片在 `output/issue-210/README.md` 记「BASE」行（开工时 `origin/main`）。
- 实现与复核一律用 `M = git merge-base origin/main HEAD` 作基线，并断言 `<BASE>` 是 `M` 的祖先（`git merge-base --is-ancestor <BASE> M`）；**禁** `git diff origin/main..HEAD` 直比、禁写死主分支 OID。
- 身份交付：head / tree / 父链 / `--first-parent <BASE>..HEAD` 提交数 / `HEAD:docs` 树对象 / 工作树状态。

## 10. 顺序与分流

1. #224 清理 PR 先合（BackendBot，基线 `097b5c5`）。
2. 本契约 v1.3 doc-only PR（我，分支 `zengyufei/trade-keel-210-contract-v13`）→ PMBot 核身份后提审。
3. 实现切片 = BackendBot：唯一测试文件 + `output/issue-210/**`；回交 head/tree/父链/提交数/各门禁读数。
4. 复核 = ReviewBot：按 §5 十三条 + 变异，至少证明 AUD-06 在 `assertAuditEventRequired` 被摘除时打红、AUD-09 在幂等锚点被关时打红、AUD-03 的 watermark 负向断言在实现误加 watermark 时打红。
5. 合入 = PMBot（clone 复跑 → 实现 PR → owner 授权 → merge commit）。

## 11. 票面验收映射

| 票面 AC | 由谁证明 |
|---|---|
| 启停有真实业务入口与对应审计事件，字段齐全、缺字段明确失败 | AUD-01…AUD-05（字段齐全）+ AUD-06/07/08（明确失败）；入口由 #224 交付并已合入 |
| 与 #74 停机/急停口径一致，可按请求标识检索重放，模式/账户隔离 | AUD-11 + AUD-09 + AUD-10 |
| 自动化断言 + 证据落 `output/issue-210/` | §5 全部 + §8 |
| REQ-G-06 证据包齐全 | §8；无数据库变更，故无 Up/Down 迁移项 |
| 不读/输出/提交真实凭证 | AUD-07 + 证据脱敏纪律 |

## 12. 待决问题

- **Q-210-1（已定，PMBot 2026-12-28）**：不做公开审计查询面；AC-2 的「检索重放」只要求领域层/测试层可达。
- **Q-210-2（已定，本契约 §6）**：不改共享审计写入口（取乙）。
- **Q-210-3（继承 #224）**：异步入口 in-flight 串行语义未定，触发点＝生产入口装配 PR 提审前；与本票无交集（本票零入口接线）。
- **Q-210-4（新增，待 owner）**：#39 整体收口（G1–G7 全项）的验收口径与关闭时点，owner item 322；本票只交 G3。
- **Q-210-5（新增，v1.3）**：审计**写入口**不拒绝换行/控制字符（`assertSafeAuditIdentifier` 只拦凭证形态）；控制字符只在托管服务入口被 `assertContext` 拦下（`request_id`/`actor`），`entity_id` 不可注入。是否要求写入口统一拦控制字符属产品改动（影响 20+ 写点），另开票评估；本票不覆盖。
