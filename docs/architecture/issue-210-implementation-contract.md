# #210 实现契约 v1：托管启停审计（REQ-T2-14 遗留 G3）

| 项 | 值 |
|---|---|
| 票 | trade-keel #210（Milestone T8，`ready-for-agent`） |
| 需求 | REQ-T2-14 遗留 G3；功能归属 FN-11.2 审计日志 |
| 前置 | #224（已合入 main，PR #252 → `097b5c5`）；口径对齐 #74 |
| 版本 | v1（2026-12-28） |
| 范围裁定 | PMBot 2026-12-28：**收缩**为「补校验 + 补断言 + 证据包 + 文档更正」，不重做能力（#210 comment 8138886660） |
| 入口形态 | 沿用 owner 对 #224 的裁定**乙**：主进程服务入口 + 状态机，零 IPC/UI；不新增审计查询面 |
| 分流 | 实现 = BackendBot（非界面）；复核 = ReviewBot；合入 = PMBot 按流程提请 owner 授权 |

## 1. 结论摘要（三句话）

1. #210 的 AC-1「缺字段明确失败」**在主分支上已经成立**，不需要改任何源码：共享强写入口 `TradeRepository.appendAuditEvent` 在写库前已调用单一规则源 `assertAuditEventRequired`。因此本票对 PMBot 的甲/乙选择取**乙**——不改共享入口，只在测试层断言既有行为。
2. 本票唯一产物是**断言与证据**：新增一个测试文件，把「字段齐全 / 缺字段明确失败 / 按 request_id 检索重放 / 模式与账户隔离 / 与 #74 口径一致 / 零新增面」逐条钉住，证据落 `output/issue-210/`。
3. 不做新表、新 action、新 IPC、新 UI、新领域码；`host.toggle` + `entity_type=managed_hosting` + 5 个 kind 的口径由 #224 定义，本票只引用不改动。

## 2. 现状差距核定（直接证据，基线 `097b5c5`）

| 票面要求 | 现状 | 证据（`097b5c5`） | 结论 |
|---|---|---|---|
| 启停各有真实业务入口 | 已交付 `enable/disable/estop/halt/resume` 五入口，状态机五态 | #224 实现（`managed-hosting-service.ts`，PR #252，ReviewBot AUDIT_VALID） | 已成立，不重做 |
| 审计事件字段齐全：操作者、模式、时间、前后状态、关联请求标识 | 行含 `actor / occurred_at / before_state / after_state / request_id`，`entity_id=<mode>:<mask>`，`action=host.toggle`，`entity_type=managed_hosting` | `managed-hosting-service.ts:42-43`（ACTION/ENTITY_TYPE）、`:433`（`entityId`）、`:437`（`eventId`）、`writeTransitionRow` 行构造 | 结构上已成立 |
| 缺字段明确失败 | 强入口写库前已校验必填与非空、时间可解析、前后状态显式提供 | `audit-event-rules.ts:60` `assertAuditEventRequired`；`repository.ts:284` `appendAuditEvent`，`:289` 调用；弱入口 `storage/store.ts:305`、`:308` 同规则 | **已成立**，本票只补断言 |
| 可按请求标识检索重放 | `findAuditEventByRequest(scope, requestId, 'host.toggle', 'managed_hosting')` 已是 #224 幂等锚点；列举面亦可用 `listAuditEvents({request_id})` | `repository.ts` `findAuditEventByRequest` / `listAuditEvents`；`managed-hosting-service.ts:481`、`:485` | 已成立，不新增查询面 |
| 模式/账户隔离 | 所有审计读写按 `(mode, account_id)` 作用域过滤 | `repository.appendAuditEvent` 首行 `assertScope`；`store.listAuditEvents` 两段作用域过滤 | 已成立 |
| 与 #74 停/急停口径一致 | `disable/estop` 复用 #74 `applyHalt(trigger='manual_estop')`；`resume` 透传 #74 | 契约 v1.1 §A3/A4；#74 实现 | 已成立，本票补跨口径断言 |
| 证据落 `output/issue-<号>/` | 无 | — | **本票交付** |

## 3. 写入边界（白名单，只此三处）

1. **新增** `apps/desktop/test/trade-issue-210-managed-hosting-audit.test.mjs`（唯一测试文件；用例编号 `AUD-01`…`AUD-13`，与 §5 一一对应）。
2. **新增** `apps/desktop/output/issue-210/**`（README、assertion-matrix、audit-field-matrix、logs）。
3. 文档更正只改 `docs/`（归本契约的 doc-only 分支，由 PMBot 单独提审），**不**并入实现切片。

**禁止路径零 diff**（沿用 #224 契约 §9，并补两条本票专列）：
- `apps/desktop/src/trade/repository.ts`、`apps/desktop/src/trade/audit-event-rules.ts`、`apps/desktop/src/storage/store.ts`（共享审计入口与规则源：本票取乙，零改动）；
- `apps/desktop/src/main/managed-hosting-service.ts` 及其余既有服务、`src/trade/managed-hosting.ts`（#224 已冻结口径行，零改动）；
- IPC 两文件、`preload`、`renderer`、`storage/migrations*.ts`、`scripts/**`、`package.json`、`docs/contracts/**`。

判据：`git diff $M..HEAD -- <上述全部>` 输出空；`git status --porcelain` 提交后 0 行。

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
| `after_state` | `{"state":<to>}` + 可选 `halt_status/reason_code/watermark` | 必须显式（允许 `null`） | 缺字段即拒，`field='after_state'` |
| `payload.kind` | 5 值之一（`managed-hosting.ts:38-44`） | 是 | 键白名单外拒写（`audit-event-rules.ts:121`） |
| `reason_code` | #74 口径（`RecoveryGateReasonCode` 或 `null`） | 否 | 省略归一为 `null` |

标识安全：`event_id / entity_id / request_id / actor / occurred_at / action / entity_type` 均过 `assertSafeAuditIdentifier`（`audit-event-rules.ts:87`，`repository.ts:292` 调用）。本票**不新增错误码**，错误语义沿用 `trade_invalid_argument`（领域层）与 `storage_invalid_argument`（弱入口），只断言其可辨识性（`field` 必填）。

## 5. 断言清单（13 条，测试文件内唯一编号）

| 编号 | 断言 | 判据要点 |
|---|---|---|
| AUD-01 | `enable` 成功写一行：kind `managed_hosting_enable`，`before={"state":"disabled"}`，`after={"state":"enabled"}`，`actor/occurred_at/request_id/entity_id` 与入参一致 | 行字段逐项比对 |
| AUD-02 | `disable` 写 `managed_hosting_disable`，`from=enabled → to=stopped`；`estop` 写 `managed_hosting_estop`，`→ estop`；两行 `after` 含 `halt_status/reason_code` | 行存在 + 状态对 |
| AUD-03 | `halt`（`trigger='assess'`）：`stop → stopped`、`unknown → pending_recovery`，kind `managed_hosting_halt`，`watermark` 取自 `input.occurred_at` | 两场景各一行 |
| AUD-04 | `resume` 成功写 `managed_hosting_settled`，`from∈{stopped,estop,pending_recovery} → disabled`，且**不回** `enabled` | 三起点各一行 |
| AUD-05 | 五 kind 集合实际出现值 = `MANAGED_HOSTING_AUDIT_KINDS`（5 值），无第六种；`action` 集合仅 `host.toggle`，`entity_type` 仅 `managed_hosting` | 集合相等 |
| AUD-06 | 缺字段明确失败：分别构造缺 `actor`、缺 `after_state`、`before_state` 未提供、`occurred_at` 不可解析、`event_id` 空串的输入直调 `appendAuditEvent` → 抛 `trade_invalid_argument` 且 `details.field` 命中对应字段；`audit_events` 行数前后相等 | 五子例 + 零写 |
| AUD-07 | 标识安全：`request_id`/`entity_id` 含换行或控制字符 → 拒绝（`trade_invalid_argument`），零写 | 至少两子例 |
| AUD-08 | `payload` 非白名单键（如 `kind` 之外的任意键）→ 拒绝，零写 | 一子例 |
| AUD-09 | 按 `request_id` 检索重放：`findAuditEventByRequest` 命中的行与写入行逐字段一致；`listAuditEvents({request_id})` 结果同集；同 `request_id` 重放返回同一 `event_id` 且状态不变（#224 幂等语义） | 三面一致 |
| AUD-10 | 模式/账户隔离：同 `request_id` 在另一 `(mode, account_id)` 作用域 `findAuditEventByRequest` 返回 `undefined`；`listAuditEvents` 不跨作用域出现 | 两断言 |
| AUD-11 | 与 #74 口径一致：`estop` 后 #74 停机行与本服务 `estop` 行的 `request_id`/`reason_code` 语义对应、`after.state` 分别为 `estop` 与闸门关闭态；`resume` 后 `settled` 行 `from` 与 #74 恢复行的 `to` 一致 | 两入口各一断言 |
| AUD-12 | 零新增面：`LATEST_SCHEMA_VERSION` 与 `MIGRATIONS` 条目数不变（8）；IPC 通道数 13 不变；`src/main` `.arm(` 调用仍 0；`payload.kind` 不新增值 | 静态断言 |
| AUD-13 | 拒绝路径零审计行：`state_conflict`、`duplicate_id`（同 `request_id` 不同 kind）、确认无效三类拒绝后 `audit_events` 行数不变 | 三场景 |

**测试纪律**：所有用例从 `../dist/**` 导入（仓库既有约定）；无 `.skip`/`.only`；编号唯一；每例结束比较 `tableCounts` 前后相等（拒绝路径）。

## 6. 不做什么

- 不改 `appendAuditEvent` / `audit-event-rules.ts` / `store.ts`（PMBot 的甲方案不做：改动共享强写入口对 20+ 生产写点有回归风险，而目标行为已存在，收益为零）。
- 不新增 IPC、审计查看/导出界面；若将来要产品面，另开票走界面契约 + ADR-0009，并先由 owner 重新裁定入口形态（会与 #224 裁定乙冲突，不得在本票内顺手扩）。
- 不把 demo 虚拟盘强退（`trade-session.ts` 的 `host.toggle` 用途）当托管启停入口、不混用语义。
- 不接实盘写请求、不新增领域码、不读取/输出/提交真实凭证。

## 7. 证据包（`output/issue-210/`）

| 文件 | 内容 |
|---|---|
| `README.md` | 契约引用（本文件 v1 身份：行数/字节/sha256/合入 commit）、结论、复跑命令 |
| `assertion-matrix.md` | 13 行，`AUD-01`…`AUD-13` ↔ 用例名 ↔ 票面 AC |
| `audit-field-matrix.md` | 五入口 × 字段表（§4 的实测落表） |
| `logs/*.log` | `npm-test.log`（全量，期望 1266+13）、单文件日志、`typecheck.log`、`build.log`、`scan:ipc/storage/trade` |

证据纪律：不写绝对路径（无 `/Users/`、`/tmp/`）；不放真实账户标识（用合成 scope）；数字必须来自当次实跑。

## 8. 基线与判据

- 契约入档时 `origin/main` 值记在证据 README 的「BASE」行；**契约正文不写死 OID**（清理 PR 会先合入，main 会前进）。
- 实现与复核一律用 `M = git merge-base origin/main HEAD` 作基线，并断言 `<BASE>` 是 `M` 的祖先（`git merge-base --is-ancestor <BASE> M`）；**禁** `git diff origin/main..HEAD` 直比、禁写死主分支 OID。
- 身份交付：head / tree / 父链 / `--first-parent <BASE>..HEAD` 提交数 / `HEAD:docs` 树对象 / 工作树状态。

## 9. 顺序与分流

1. #224 清理 PR 先合（BackendBot，基线 `097b5c5`）。
2. 本契约 doc-only PR（我，分支 `zengyufei/trade-keel-210-contract-v1`）→ PMBot 核身份后提审。
3. 实现切片 = BackendBot：唯一测试文件 + `output/issue-210/**`；回交 head/tree/父链/提交数/各门禁读数。
4. 复核 = ReviewBot：按 §5 十三条 + 变异（至少要证明 AUD-06 在 `assertAuditEventRequired` 被摘除时打红、AUD-10 在作用域过滤被摘除时打红）。
5. 合入 = PMBot（clone 复跑 → 实现 PR → owner 授权 → merge commit）。

## 10. 票面验收映射

| 票面 AC | 由谁证明 |
|---|---|
| 启停有真实业务入口与对应审计事件，字段齐全、缺字段明确失败 | AUD-01…AUD-05（字段齐全）+ AUD-06/07/08（明确失败）；入口本身由 #224 交付并已合入 |
| 与 #74 停机/急停口径一致，可按请求标识检索重放，模式/账户隔离 | AUD-11（口径）+ AUD-09（重放）+ AUD-10（隔离） |
| 自动化断言 + 证据落 `output/issue-210/` | §5 全部 + §7 |
| REQ-G-06 证据包齐全 | §7；无数据库变更，故无 Up/Down 迁移项 |
| 不读/输出/提交真实凭证 | AUD-07 + 证据脱敏纪律 |

## 11. 待决问题

- **Q-210-1（已定，PMBot 2026-12-28）**：不做公开审计查询面；AC-2 的「检索重放」只要求领域层/测试层可达。若日后要产品面，另开票。
- **Q-210-2（已定，本契约 §6）**：不改共享审计写入口（取乙）。若将来确需统一错误形态，单独开票并做全量回归。
- **Q-210-3（继承 #224）**：异步入口 in-flight 串行语义未定，触发点＝生产入口装配 PR 提审前；与本票无交集（本票零入口接线）。
