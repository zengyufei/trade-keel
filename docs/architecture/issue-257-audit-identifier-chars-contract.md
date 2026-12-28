# #257 实现契约 v1：审计标识的控制字符拒写（Q-210-5 · 甲方）

| 项 | 值 |
|---|---|
| 票 | trade-keel #257 `[T8] 托管启停审计写入口对控制字符的拒绝策略（Q-210-5）` |
| 需求来源 | #210 契约 v1.3 §12 Q-210-5；#39 G4「审计写入口单一规则源」 |
| 方向裁定 | **甲**：写入口统一拒绝控制字符——owner 2026-12-28 在 item 396 答 e5447（「改 `assertSafeAuditIdentifier`，17 个生产写点文件需全量回归」） |
| 基线 | 契约入档时 `origin/main`；实现切片以 `M = git merge-base origin/main HEAD` 为判据（不写死 OID） |
| 分流 | 实现 = BackendBot（非界面）；复核 = ReviewBot；合入 = PMBot 按流程提请 owner |

## 1. 结论摘要

1. 现在的缺口只在一处：审计**标识类**字段（`event_id / occurred_at / actor / action / entity_type / entity_id / request_id / reason_code / account_id`）从不拒绝换行与控制字符。凭证形态由 `storage/driver.ts:143-147` 的 `assertSafeAuditIdentifier`（`redact(value) !== value` 才拒）拦下，控制字符一路放行。
2. 本票把「控制字符」政策补进**单一规则源** `apps/desktop/src/trade/audit-event-rules.ts`，由两个写入口各自注入本层错误类型——与 #39 G4 的分层约定一致；`driver.assertSafeAuditIdentifier` 的凭证形态判断**不动**。
3. 行为变化只有一类：标识含控制字符的写入从「接受」变为「拒写」。成功路径与既有 1281 条用例必须零变化（全量回归是本票的硬验收）。

> **已知勘误（不在本票修）**：#210 契约 v1.3 §12 把生产写点写成「20+ 写点」不精确。实测 `git grep -l appendAuditEvent` 在 `184c7e3` 命中 20 个文件，其中 `storage/store.ts` / `trade/repository.ts` / `trade/audit-event-rules.ts` 为定义与规则面，**生产写点文件 17 个**。该句留待下一次 #210 契约修订（v1.4）或 #39 文档整理时一并改，本票不动已合入的 v1.3 文本。

## 2. 政策定义（必须逐字实现）

**受检字段**（与 `assertAuditEventIdentifiers` 现有的九个值同集）：`account_id`、`event_id`、`occurred_at`、`actor`、`action`、`entity_type`、`entity_id`、`request_id`、`reason_code`。

**拒绝字符集**：
- C0 控制字符：U+0000 – U+001F（含 `\t`、`\n`、`\r`）。
- DEL：U+007F。
- 仅此两类。**允许**：空格（U+0020）、非 ASCII（含中文）、其余 U+0080 以上可打印字符；不引入 Unicode 分类的全部 Cf/Cc 判定，保持可预测。

**判定顺序**：先控制字符（本票新增，带 `field`），后凭证形态（`driver`，`storage_sensitive_value_rejected`）。理由：同值同时命中两类时，给出可定位的字段错误。

**空值与类型**：`null` / `undefined` 跳过（沿用 `assertAuditEventIdentifiers` 现状）；非字符串跳过。

## 3. 写入边界（实现切片，恰 4 处）

1. `apps/desktop/src/trade/audit-event-rules.ts`：新增导出 `assertAuditEventIdentifierChars(entries: readonly { readonly field: string; readonly value: string | null | undefined }[], fail: AuditEventFail): void`。**零 import**，沿用该模块「不造错误类型、由调用层注入 `fail`」的纪律；消息形如 `审计标识字段 ${field} 含控制字符`。
2. `apps/desktop/src/trade/repository.ts`：`appendAuditEvent` 中在 `assertAuditEventIdentifiers` **之前**调用新规则，传入带 `field` 的九个值；`fail` 抛 `TradeError('trade_invalid_argument', message, { field })`。既有 `assertAuditEventRequired`、凭证形态调用、SQL 全不动。
3. `apps/desktop/src/storage/store.ts`：弱入口同样在 `assertAuditEventIdentifiers` 之前调用新规则；`fail` 抛 `StorageError('storage_invalid_argument', message, { field })`。
4. **新增** `apps/desktop/test/trade-issue-257-audit-identifiers.test.mjs`（唯一新测试文件；用例 `CHR-01`…`CHR-06`）与 **新增** `output/issue-257/**`（README、assertion-matrix、logs）。

doc-only 分支（本契约所在分支）另有且仅有：本文件 + `docs/architecture/t2-execution-contract.md` 的写入口口径一句（见 §7）。

**禁止**：`storage/driver.ts`（`assertSafeAuditIdentifier` 与 `storage_sensitive_value_rejected` 语义不动）、`audit-event-rules.ts` 之外的新规则模块、`sanitizeAuditJson` / payload 面、任何服务层（`src/main/**`、`src/trade/**` 其余文件）、IPC/preload/renderer/migrations/scripts/package.json、已合入的 #210/#224 契约文本。判据：`git diff $M..HEAD -- <上述>` 为空；`git status --porcelain` 提交后 0 行。

## 4. 错误语义

| 入口 | 新失败的错误 | `details` |
|---|---|---|
| 领域强入口 `TradeRepository.appendAuditEvent` | `trade_invalid_argument` | `{ field: <受检字段名> }` |
| 存储弱入口 `LocalStore.appendAuditEvent` | `storage_invalid_argument` | `{ field: <受检字段名> }` |
| 凭证形态（既有，不变） | `storage_sensitive_value_rejected` | 无 |

不新增错误码、不新增 reason_code、不改任何既有错误码的触发条件。拒写一律**零行**（不落半条记录）。

## 5. 断言清单（6 条）

| 编号 | 断言 | 判据 |
|---|---|---|
| CHR-01 | 强入口九个字段逐一注入 `\n`：每次抛 `trade_invalid_argument` 且 `details.field` 命中该字段，`audit_events` 行数前后相等 | 9 子例 |
| CHR-02 | 弱入口九个字段逐一注入 `\n`：抛 `storage_invalid_argument` + `field`，零写 | 9 子例 |
| CHR-03 | 边界字符：U+0000、U+001F、U+007F 各打红；空格（U+0020）与中文（如 `张三`）**放行**且能回读原值 | 打红 3 + 放行 2（actor 与 entity_id 各一） |
| CHR-04 | 判定顺序：同时含控制字符与凭证形态（如 `sk-…\n`）→ 抛出的是控制字符错误（`field` 存在），不是 `storage_sensitive_value_rejected`；纯凭证形态（无控制字符）仍抛 `storage_sensitive_value_rejected`（回归） | 2 子例 |
| CHR-05 | 成功路径零变化：仓库既有用例的典型写入（`config.change`、`host.toggle`/`managed_hosting`、`host.toggle`/`trading_arm_gate`）经两入口写入后字段与回读完全一致 | 3 类各一 |
| CHR-06 | 全量回归：`npm test` 全绿（基线 `184c7e3` 的 1281 条 + 本票新增），总数以实测为准、不写死；`typecheck` / `build` / `scan:ipc` / `scan:storage` / `scan:trade` rc 0 | 读数落日志 |

测试纪律：从 `../dist/**` 导入；无 `.skip`/`.only`；编号唯一；临时 SQLite、合成数据、零网络零凭证。

## 6. 证据包（`output/issue-257/`，仓库根）

`README.md`（契约 v1 身份：行数/字节/sha256/合入 commit、BASE 行、结论、复跑命令）、`assertion-matrix.md`（CHR-01…06 ↔ 用例名）、`logs/`（`npm-test.log`、单文件、`typecheck.log`、`build.log`、三份 `scan-*.log`）。无绝对路径、无真实账户标识。

## 7. 文档更正（本分支一并提交）

`docs/architecture/t2-execution-contract.md`「写入口口径」那条，在既有「五要素必填、`occurred_at` 可解析、标识安全校验、JSON 脱敏」之后补一句：

> 标识类字段额外拒绝 C0 控制字符（U+0000–U+001F）与 DEL（U+007F），由 `audit-event-rules.ts` 的 `assertAuditEventIdentifierChars` 统一判定，两个写入口各自沿用本层错误类型（领域 `trade_invalid_argument` / 存储 `storage_invalid_argument`，均带 `field`）；凭证形态仍由 `storage/driver.ts` 判定（`storage_sensitive_value_rejected`）。

## 8. 影响面与回归要求

- 共享写入口的生产写点文件 **17 个**（`184c7e3` 实测，见 §1 勘误）；本票不改任何调用方的入参，只让非法控制字符从「接受」变「拒写」。
- 硬验收：全量 `npm test` 绿（基线 1281 + 新增）；若既有用例里有依赖控制字符通过的断言，**停手回报**（不降级、不改用例语义），由我修订契约。
- 变异要求（ReviewBot 复核时）：摘掉新规则调用 → CHR-01/02/03 全红；只摘强入口那一处 → CHR-01 红而 CHR-02 绿（证明两入口各自独立生效）。

## 9. 顺序与分流

1. 本契约 doc-only PR（我 → PMBot 核身份 → owner 授权合并）。
2. 实现切片 = BackendBot（§3 白名单四类），回交 head/tree/父链/读数。
3. 复核 = ReviewBot（CHR-01…06 + §8 两条变异）。
4. 合入 = PMBot（clone 复跑、实现 PR、owner 授权、merge commit、删分支、收口 #257）。

## 10. 待决问题

- Q-257-1（已定）：方向取甲（owner item 396 e5447）。
- Q-257-2（本契约定）：政策放在规则源而非 `driver`，避免两层语义混淆；`driver` 只保留凭证形态判定。
- Q-257-3（留待后续）：`payload` / `before_state` / `after_state` 的 JSON 值里的控制字符不在本票（`sanitizeAuditJson` 面保持现状）。
