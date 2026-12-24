# #209 验收证据包（REQ-G-06）

- 事项：trade-keel #209《[T2] 保护管理操作入口与调用级追溯要素（REQ-T2-14 遗留 G2）》
- 实现契约：`/tmp/archbot-209-implementation-contract.md` **v1.3**（sha256 `9056064ed04404c0fff0fe8c65295277bf896e9654725fff5635b328d6927dcb`，269 行，2026-12-24 冻结；v1.3 补强 §3.4 序号口径与 §4 仓储只读能力）
- 基线 / 父提交：`7e4a16ed43ba9e04bad234ed9a32d6c436aa2430`（= `origin/main`，#208 已由 PR #222 合入）
- 分支：`zengyufei/trade-keel-209-protection-audit`（单父链，未 rebase / squash / 折叠）

> 提交链：`7e4a16ed`（基线）→ `ebc5e506`（实现提交）→ **返工提交（v1.3 序号口径）**。
> 返工提交父为 `ebc5e5064eff9e0ee6f7598663fc30ad117bdde1`；本次返工的 head / tree 实测值记在交付回报里
> （提交无法自含自身哈希）。文件清单与逐文件行数变化见第 10 节，均为 `git diff --numstat` 实测。

---

## 1. 运行命令（实测退出码）

全部在 `apps/desktop/` 目录、`sandbox-exec`（`(deny network*)`）下执行。

| 命令 | 退出码 | 实测结果 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | `tsc -p tsconfig.json --noEmit` 无输出（0 错误） |
| `npm test` | 0 | build + `node --test test/*.test.mjs`：**tests 919 / pass 919 / fail 0 / skipped 0**；`scan:ipc` 0 违规；`scan:storage` 0 违规；`scan:trade` 0 违规 |
| `npm run evidence:marker` | 0 | 合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中 |

- 基线（#208 收口后）为 904/904；本票新增 **15** 条用例（`test/trade-protection-audit.test.mjs`：
  A-01…A-14 + v1.3 序号回归 1 条），总数 **919 ≥ 918 ≥ 904**，新增用例只增不减。
- 详细输出摘要见 `test-summary.txt`（同目录）。

## 2. 配置与迁移（**无迁移**）

- **本票无任何数据库迁移**：`protections` 与审计事件表结构均不变，审计事件表仍 **13 列**（A-12 实测 `PRAGMA table_info` = 13 列），不开 v-N 迁移。
- **原因**：契约 §1 / §7 冻结「不改表结构、不新增迁移」；本票只在既有 `audit_events` 表追加既有 schema 允许的事件行（`action='protection.update'` 是既有 `action` 枚举值，见 §9.1），不引入新列、新表、新索引。
- **配置项**：本票**不新增任何配置项**，不读环境变量，不新增开关（单切片，无特性开关）。
- **新增领域码**：无。`reason_code` 恒为 `null`（A-12 实测）；判定结论仍由保护管理器既有的 `decision` 结构化字段表达。

## 3. 演示步骤（可复现）

### 3.1 单元验收（真实 SQLite + 真实仓储 + 真实 `ProtectionManager`）

```sh
cd apps/desktop
npm run build
node --test test/trade-protection-audit.test.mjs
```

输出：`tests 15 / pass 15 / fail 0`（A-01…A-14 各一条用例 + 序号回归 1 条，见第 5 节）。

### 3.2 策略回放里的真实审计事件（生产路径）

策略回放经 `ProtectionManager` 写入保护时，会同步追加 `protection.update` 审计事件。实测样例（一次性脚本，跑完即删，不入库）：

```sh
# 策略 A v0.1 回放
保护写入事件数：1
{"event_id":"protection.update:a4fe4570d785acafff874d88502f7644:1","occurred_at":"2026-01-10T08:35:01.000Z",
 "actor":"strategy_a","action":"protection.update","entity_type":"protection",
 "entity_id":"a4fe4570d785acafff874d88502f7644","request_id":"209-evidence-intent",
 "before_state":null,"after_state":"active",
 "payload":{"operation":"ensure","request_id_kind":"intent_fallback","kind":"stop_loss",
            "position_id":"pos-209-evidence-entry","applied":true}}
回放库内已建立意图：["209-evidence-intent"]

# 策略 B v0.1 回放
策略 B 保护写入事件数：4
{"actor":"strategy_b", ... "payload":{"operation":"ensure","request_id_kind":"intent_fallback", ...}}
{"actor":"strategy_b", ... "payload":{"operation":"ensure","request_id_kind":"intent_fallback", ...}}
{"actor":"strategy_b", ... "payload":{"operation":"tighten","request_id_kind":"intent_fallback", ...}}
{"actor":"strategy_b", ... "payload":{"operation":"retire","request_id_kind":"intent_fallback", ...}}
已建立意图：["209-evidence-b-intent","209-evidence-b-exit-intent-first_target_38_2-000",
             "209-evidence-b-exit-intent-final_target_66_7-001"]

# 策略 A v0.2 回放
策略 A v0.2 保护写入事件数：1
{"actor":"strategy_a", ... "payload":{"operation":"ensure","request_id_kind":"intent_fallback", ...}}
```

要点：事件 `request_id` 是该持仓**开仓订单**的客户端意图标识（可在 `order_intents` 回查），
`request_id_kind='intent_fallback'`；同一持仓的 ensure → tighten → retire 共用同一 `request_id`，
按 `occurred_at ASC, rowid ASC` 逐条前后相接（见 A-11）。

### 3.3 检索与重放

```sh
# 按请求标识检索（既有接口，未改动）
repository.listAuditEvents(scope, { request_id: '<标识>' })
# 追加序重放
repository.listAuditEvents(scope, { request_id: '<标识>' })   # ORDER BY julianday(occurred_at) ASC, rowid ASC
```

## 4. 测试摘要（真实数字）

- `npm test`：**919 / 919 通过，0 失败，0 跳过**（918 → 本次返工 +1 条序号回归用例）。
- 新增用例文件：`apps/desktop/test/trade-protection-audit.test.mjs`（15 条：A-01…A-14 + 序号回归 1 条）。
- 既有测试文件机械适配：`trade-protection.test.mjs`（17 处调用点）、`trade-issue-62.test.mjs`（20 处）、
  `trade-recovery.test.mjs`（8 处）、`trade-strategy-a-v01.test.mjs`（6 处）——见第 6 节清单。
- 三条静态扫描各 **0 违规**；`evidence:marker` 退出码 **0**；`typecheck` 退出码 **0**。

## 5. 验收条目逐条结果（证据等级：直接 = 自动化断言或实测输出；推断 = 读码推导；未知 = 未覆盖）

| 条目 | 结果 | 证据 | 等级 |
| :--- | :--- | :--- | :--- |
| A-01 ensure 新建恰 1 条 | 通过 | `trade-protection-audit.test.mjs` A-01：恰 1 条，`action/entity_type/entity_id/actor` 齐、`before_state=null`、`after_state` 五字段与库行逐字段一致、`payload.operation='ensure'`、`request_id_kind='request'` | 直接 |
| A-02 ensure 非写入结论 0 事件 | 通过 | A-02：终态行 / 无已对清成交量 / 方向矩阵不通过三态各 0 事件 | 直接 |
| A-03 tighten 收紧恰 1 条 | 通过 | A-03：`before_state.trigger_price=95.00000000`、`after_state.trigger_price=97.00000000`、`operation='tighten'` | 直接 |
| A-04 tighten 被拒 0 事件 | 通过 | A-04：放宽 / 相等 / 保护不存在各 0 事件，库行三字段不变 | 直接 |
| A-05 transition 合法 1 条、非法 0 事件 | 通过 | A-05：`before.state='active' ≠ after.state='failed'`；非法迁移抛 `trade_invalid_argument` 且 0 事件 | 直接 |
| A-06 retire applied 1 条 / applied=false 四态 0 事件 | 通过 | A-06：`after.state='canceled'`、`after.quantity='0.00000000'`；无持仓 / 无保护 / 已终态 / 非法迁移降级四态各 0 事件 | 直接 |
| A-07 缺要素 fail closed | 通过 | A-07：`audit` 缺失 / 两标识都缺 / 都空白 → `trade_invalid_argument` + `detail.field='request_id'`；保护行 0、审计行 0；**仓储调用计数 0**（失败先于任何仓储调用） | 直接 |
| A-08 标识语义 | 通过 | A-08：`request` / `intent_fallback` / 两者都给取 `request_id` 三态；事件 `request_id ≠ entity_id ≠ position_id` | 直接 |
| A-09 审计失败整体回滚 | 通过 | A-09：注入 `appendAuditEvent` 抛错 → 错误上抛、保护行 0、审计行 0 | 直接 |
| A-10 外层事务不嵌套 | 通过 | A-10：`repository.writeTransaction` 内调用不出现 `storage_nested_transaction`；审计失败使外层整体回滚（保护行 0） | 直接 |
| A-11 检索与重放 / 模式账户隔离 | 通过 | A-11：同一标识 3 条事件按 ensure→tighten→retire 顺序返回且 `before_state` 与上一条 `after_state` 逐条相接；跨账户、跨模式检索为空；跨域写抛 `trade_scope_violation` | 直接 |
| A-12 无绕过 | 通过 | A-12：`protection.ts` 无审计表字面量、无插入 / 删除 / 更新语句；审计表仍 13 列；`reason_code` 恒 `null` | 直接 |
| A-13 actor 归属 | 通过 | A-13：三个策略回放模块实测产出 `strategy_a` / `strategy_b`（见 3.2）；静态检查三个模块无 `system` / `user` actor；本票未新增 `system` / `user` 事件 | 直接 |
| A-14 回归与门禁 | 通过 | A-14：只收紧不放宽、数量不超已对清成交量、终态不复活、字段未变不重复记事件；`typecheck` 0；`npm test` 919/919 fail 0（≥918 ≥904）；三扫描各 0；`evidence:marker` 0 | 直接 |
| 序号回归（v1.3 §3.4 补强） | 通过 | `trade-protection-audit.test.mjs`「序号回归」：同作用域审计事件 1200 条 + 另一作用域 5 条（制造 `rowid` 间隙）后，`ensure` 事件 id 为 `protection.update:<pid>:1206`、`tighten` 事件 id 为 `protection.update:<pid>:1207`（= 该作用域 `max(rowid)+1`，**未被 1000 条分页上限截断**），两条 id 互不相同，保护行已收紧到 `97.00000000`（后续变更成功落库）；用旧的「条数 + 1」实现复跑该用例**报错失败**（实测），确认其为真回归用例 | 直接 |
| E-01 证据包 | 通过 | 本文件 `output/issue-209/verification.md`（六项齐全：运行命令、配置迁移、演示步骤、测试摘要、已知问题、本版不做清单） | 直接 |

## 6. 14 处生产保护调用点（actor 与标识来源）

actor 由**调用方**显式给出（`ProtectionManager` 不推断）；三个策略回放模块均无真实请求标识，
故一律按 G6 用**该持仓开仓订单的客户端意图标识**兜底（`request_id_kind='intent_fallback'`）。
标识解析入口：`protectionIntentId(repository, scope, position_id)`（`protection.ts` 导出）——
取该持仓**开仓订单**的 `intent_id`，该列是指向 `order_intents (mode, account_id, client_intent_id)`
的外键，建单与建意图同事务，因此该标识**已建立且可回查**。

| # | 文件:行号 | 调用 | actor | 标识来源 | 所用标识的具体来源 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `src/trade/strategy-a-v01.ts:1226` | `ensure` | `strategy_a` | `intent_fallback` | 入场保护：`enteredPosition` 开仓订单的 `intent_id`（回放内 `${sample_id}-intent`） |
| 2 | `src/trade/strategy-a-v01.ts:1495` | `retire` | `strategy_a` | `intent_fallback` | `positionIdForExit` 开仓订单的 `intent_id` |
| 3 | `src/trade/strategy-a-v01.ts:1512` | `ensure` | `strategy_a` | `intent_fallback` | `reloaded` 开仓订单的 `intent_id` |
| 4 | `src/trade/strategy-a-v01.ts:1577` | `tighten` | `strategy_a` | `intent_fallback` | `positionIdForExit` 开仓订单的 `intent_id` |
| 5 | `src/trade/strategy-a-v01.ts:1959` | `retire` | `strategy_a` | `intent_fallback` | `positionIdForExit` 开仓订单的 `intent_id` |
| 6 | `src/trade/strategy-a-v02.ts:1562` | `ensure` | `strategy_a` | `intent_fallback` | `enteredPosition` 开仓订单的 `intent_id` |
| 7 | `src/trade/strategy-a-v02.ts:1887` | `ensure` | `strategy_a` | `intent_fallback` | `currentPosition` 开仓订单的 `intent_id` |
| 8 | `src/trade/strategy-a-v02.ts:1936` | `tighten` | `strategy_a` | `intent_fallback` | `currentPosition` 开仓订单的 `intent_id` |
| 9 | `src/trade/strategy-a-v02.ts:1991` | `tighten` | `strategy_a` | `intent_fallback` | `currentPosition` 开仓订单的 `intent_id` |
| 10 | `src/trade/strategy-b-v01.ts:1990` | `ensure` | `strategy_b` | `intent_fallback` | `enteredPosition` 开仓订单的 `intent_id` |
| 11 | `src/trade/strategy-b-v01.ts:2230` | `retire` | `strategy_b` | `intent_fallback` | `positionIdForExit` 开仓订单的 `intent_id` |
| 12 | `src/trade/strategy-b-v01.ts:2247` | `ensure` | `strategy_b` | `intent_fallback` | `reloaded` 开仓订单的 `intent_id` |
| 13 | `src/trade/strategy-b-v01.ts:2299` | `tighten` | `strategy_b` | `intent_fallback` | `positionIdForExit` 开仓订单的 `intent_id` |
| 14 | `src/trade/strategy-b-v01.ts:2768` | `retire` | `strategy_b` | `intent_fallback` | `positionIdForExit` 开仓订单的 `intent_id` |

- 本票**未**使用 `request_id_kind='request'` 的生产调用点：策略回放路径上不存在真实请求标识
  （三个模块内 `request_id` 零命中），按契约 §5.2「两者都拿不到 → 停止并回报」的反面，
  本票全部走「已建立意图标识兜底」这条合法路径，未臆造、未用实体标识顶替。
- 本票**未**产生 `system` / `user` 事件；`user` / `system` 在 `ProtectionAuditContext` 中保留枚举位置，
  但无任何生产调用点。

## 7. 测试文件适配点清单（机械适配 + 一处断言更新）

| 文件 | 处数 | actor | 所用标识 | `request_id_kind` |
| :--- | :--- | :--- | :--- | :--- |
| `test/trade-protection.test.mjs` | 17 | `strategy_a` | `test:trade-protection:01…17` | `request` |
| `test/trade-issue-62.test.mjs` | 20 | `strategy_a` | `test:trade-issue-62:01…20` | `request` |
| `test/trade-recovery.test.mjs` | 8 | `strategy_a` | `test:trade-recovery:01…08` | `request` |
| `test/trade-strategy-a-v01.test.mjs` | 6 | `strategy_a` | `test:trade-strategy-a-v01:01…06` | `request` |

- 标识均为**测试作用域内唯一**的合成标识（契约 §5.2 末条），未使用任何实体标识
  （`client_intent_id` / `protection_id` / `position_id` / `client_order_id`），也未进入生产路径。
- 两个 v1.2 新入白名单的文件（`trade-recovery.test.mjs` / `trade-strategy-a-v01.test.mjs`）只补了一行
  `audit` 上下文，未改任何断言、期望值、夹具数据与用例顺序，未新增用例、未 skip。
- **唯一一处断言更新**：`test/trade-protection.test.mjs`「用例 5：拒绝放宽时保留原保护（不写库）」原断言
  `listAuditEvents(...)` 为空（前提是「保护写入无可透传的请求标识 → 不写伪造审计」，即 #209 之前的口径）。
  #209 冻结口径要求保护写入**必须**留审计（契约 §3.3 明确否决「缺要素则不写审计」的方案），
  故该断言更新为：保护事件恰 2 条（建立 + 收紧），且**被拒的放宽**（`test:trade-protection:06`）0 事件。
  这是本票唯一一处断言语义变更，理由与新断言原文见该文件注释。

## 8. 已知问题

1. **策略回放库内会出现保护审计事件**：策略回放是既有回放路径的副作用，回放库（临时 SQLite）里现在会多出
   `action='protection.update'` 的行。属预期行为（契约 §10 待定项④要求在「已知问题」中列明），不影响回放结论。
2. **审计事件序号 `seq` 的取数方式（v1.3 补强后已闭合）**：契约 §3.4 要求 `seq = 该作用域内 max(rowid)+1`，
   且**不得受列表分页上限截断**。v1.1 之前的实现用「作用域内条数 + 1」（经 `listAuditEvents` 读取，
   上限 1000）近似，v1.3 复核**不认可**该近似（`rowid` 全表单调递增、跨作用域有间隙，两者不等价；
   且计数触顶即截断 → 序号停滞 → 同一保护第二次变更生成相同 `event_id` → 主键冲突 → 保护写入整体失败）。
   现按 v1.3 在 `TradeRepository` 新增**只读**方法 `maxAuditEventRowId(scope)`（SQL 留在仓储层，
   `protection.ts` 内仍无审计表字面量 / 裸 SQL），`nextAuditSeq` 改用该取数源 + 1，
   并由一条专门的回归用例直接证据化（见第 5 节「序号回归」行）。
   说明：回归用例的造数**全部经仓储强写入口 `TradeRepository.appendAuditEvent`**（未直插审计表、
   未 mock 仓储写路径），只用于制造「同作用域 > 1000 条」与「跨作用域 `rowid` 间隙」两个前置条件，
   不构成生产绕过。
3. **Electron 真机打包 / GUI 演示不在本票验证面**：本票无界面与 preload 改动（契约 §10 待定项④）。
4. **两个测试文件曾不在契约白名单**：契约 v1.1 §4 只列了两个测试文件，v1.2 §12.2 已把
   `test/trade-recovery.test.mjs` 与 `test/trade-strategy-a-v01.test.mjs` 补入白名单并授权机械适配；
   v1.3 沿用。本票按 v1.2 / v1.3 执行。
5. **`protectionIntentId` 依赖开仓订单**：若某持仓**没有**任何开仓订单（只由外部直接写入持仓行），
   标识解析返回 `null`，保护写入将因缺标识而 fail closed（`trade_invalid_argument`）。当前三个策略回放模块
   的持仓均来自执行器建单（有外键保证意图已建立），实测未触发该分支。

## 9. 本版不做清单（契约 §1 / §10）

- 不做保护界面展示；**不新增用户侧保护管理入口**、不新增任何 IPC 通道、不改 `ipc-manifest.ts` / preload / renderer。
- 不改保护判定口径（只收紧不放宽、方向矩阵、终态不复活、数量不超已对清成交量）与止损 / 移动保护策略参数。
- 不改表结构、不新增迁移、不新增领域码、不改 REQ-G-05 既有口径。
- 不做托管启停审计（#210）；#210 与本票互不阻塞。
- 不接实盘 / 交易所写请求；不写真实凭证、真实账户数据；证据包内不含 DB 绝对路径。
- 不新增用户侧入口相关的预埋字段、不顺手加通道。

## 9.1 v1.3 返工说明（序号口径）

复核裁定：①（`trade-protection.test.mjs` 断言语义变更）认可、③（`trade-recovery` 实为 8 处）认可，
均**不需再改**；②（`seq` 取数口径）**不认可，需最小返工**。本次返工只做 ②：

| 项 | 返工前（v1.2 实现） | 返工后（v1.3） |
| :--- | :--- | :--- |
| 取数方式 | `listAuditEvents(scope, { limit: 1000 }).length + 1`（**分页上限会截断**） | `repository.maxAuditEventRowId(scope) + 1`（`MAX(rowid)`，**不受分页上限影响**） |
| 仓储层改动 | — | 新增**只读** `maxAuditEventRowId(scope)`（`SELECT MAX(rowid) … WHERE mode/account_id`，SQL 留在仓储层） |
| `protection.ts` 改动 | — | 仅 `nextAuditSeq` 换取数源 + 注释；**仍无审计表字面量、无裸 SQL** |
| 事件字段语义 | — | **完全不变**（`action` / `entity_type` / `entity_id` / payload 键位 / `reason_code=null` / 不带 `idempotent`） |
| 回归用例 | 无 | 新增 1 条（见第 5 节「序号回归」行）：同作用域 1200 条 + 跨作用域 5 条间隙 → seq = 1206 / 1207，不重复、后续变更成功落库；用旧实现复跑该用例**失败**（实测），确认为真回归用例 |

## 10. 白名单与禁区自证

- 改动文件（全部在契约 §4 白名单内），行数变化为**累计**口径（`git diff --numstat 7e4a16ed HEAD`）：

  | 文件 | 累计行数变化 | 其中本次返工（v1.3） |
  | :--- | :--- | :--- |
  | `apps/desktop/src/trade/protection.ts` | +285 / -4 | +5 / -5（`nextAuditSeq` 改取数源 + 注释） |
  | `apps/desktop/src/trade/repository.ts` | +39 / -0（**仅**新增两个只读方法：`inTransaction()`、`maxAuditEventRowId()`） | +27 / -0（新增 `maxAuditEventRowId()`） |
  | `apps/desktop/src/trade/strategy-a-v01.ts` | +29 / -0 | 0 |
  | `apps/desktop/src/trade/strategy-a-v02.ts` | +26 / -0 | 0 |
  | `apps/desktop/src/trade/strategy-b-v01.ts` | +29 / -0 | 0 |
  | `apps/desktop/src/trade/index.ts` | +5 / -0（仅导出新增类型与两个新增函数） | 0 |
  | `apps/desktop/test/trade-protection.test.mjs` | +29 / -2（含第 7 节那一处断言更新） | 0 |
  | `apps/desktop/test/trade-issue-62.test.mjs` | +20 / -0 | 0 |
  | `apps/desktop/test/trade-recovery.test.mjs` | +8 / -0 | 0 |
  | `apps/desktop/test/trade-strategy-a-v01.test.mjs` | +6 / -0 | 0 |
  | `apps/desktop/test/trade-protection-audit.test.mjs` | 新增 979 行（A-01…A-14 + 序号回归） | +104 / -0（序号回归用例） |
  | `output/issue-209/verification.md`、`output/issue-209/test-summary.txt` | 本证据包 | 证据更新 |

- 本次返工的改动**仅限**契约 §4 白名单内的三个文件 + 证据包：
  `apps/desktop/src/trade/repository.ts`、`apps/desktop/src/trade/protection.ts`、
  `apps/desktop/test/trade-protection-audit.test.mjs`、`output/issue-209/**`；
  未改接口签名、未改事件字段语义（`action` / `entity_type` / `entity_id` / payload 键位 /
  `reason_code=null` / 不带 `idempotent` 均不变）、未改 `appendAuditEvent` 语义与既有 SQL、
  未改 `writeTransaction`。
- 禁区（`renderer/**`、`preload/**`、`main/**`、`trade/trade-ipc-contract.ts`、`storage/**`、`migrations.ts`、
  `docs/**`、`AGENTS.md`、`strategy-a-entry.ts` / `strategy-b-entry.ts`、其它 `trade/` 模块、其它策略文件）
  **零改动**：`git diff --stat 7e4a16ed HEAD -- <禁区路径>` 实测为 0 行（见交付回报的实测命令与输出）。
- 无新增 IPC 通道、无新增领域码、无迁移、无表结构变更。
