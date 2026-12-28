# #257 实现契约 v1.1：审计标识的控制字符拒写（Q-210-5 · 甲方）

| 项 | 值 |
|---|---|
| 票 | trade-keel #257 `[T8] 托管启停审计写入口对控制字符的拒绝策略（Q-210-5）` |
| 需求来源 | #210 契约 v1.3 §12 Q-210-5；#39 G4「审计写入口单一规则源」 |
| 方向裁定 | **甲**：写入口统一拒绝控制字符——owner 2026-12-28 在 item 396 答 e5447（「改 `assertSafeAuditIdentifier`，17 个生产写点文件需全量回归」） |
| 版本 | **v1.1**（2026-12-28）——替代 v1（合入 `a5fffcda`，PR #258）中的两处结论：§3「恰 4 处」写入白名单、§5 CHR-01/02 的 `account_id` 子例。差异与理由见 §0 |
| 基线 | 本文件入档时 `origin/main`；实现切片以 `M = git merge-base origin/main HEAD` 为判据（不写死 OID） |
| 分流 | 实现 = BackendBot（非界面）；复核 = ReviewBot；合入 = PMBot 按流程提请 owner |

## 0. 修订记录（v1 → v1.1）

1. **写入白名单遗漏两条既有静态守卫**。v1 §3 写「恰 4 处」，但 `apps/desktop/test/trade-issue-224-managed-hosting.test.mjs` 的 AU-04（`:1647` 的 `forbidden` 数组，`:1648` 起首项）与 `apps/desktop/test/trade-issue-74-managed-halt.test.mjs` 的 MH-11（`:1324` 的 `git diff` 参数、`:1334` 的 `git status --porcelain --` 参数）都把 `src/storage` **整目录**列为「0 diff 且工作区干净」。本票必须改 `apps/desktop/src/storage/store.ts`（弱入口），于是这两条老测试必然打红——实测 `npm test` 的 rc 1 只因这两条。v1.1 授权把整目录项收窄为具体文件（§3.3），两条测试的其余断言一律不动。
2. **`account_id` 子例不可达**。v1 §5 要求九个标识字段逐一注入控制字符；`account_id` 在到达本规则之前就被形态校验拦下：弱入口在 `apps/desktop/src/storage/store.ts:307` 先调 `apps/desktop/src/storage/sensitive.ts:84` 的 `assertAccountId`（`ACCOUNT_ID_PATTERN` 只允许 `[A-Za-z0-9_-]`，控制字符必然不匹配，抛 `storage_invalid_argument`，`details` 仅有 `account_id_length`、**无 `field`**）；强入口的 `account_id` 在 `makeScope`（`apps/desktop/src/trade/modes.ts:77`）就被 `trade_invalid_account_id` 拒，进不到 `appendAuditEvent` 的标识校验。v1.1 改为「8 字段逐字 + `account_id` 结构性子例」（§5）。
3. 政策（§2）、错误语义（§4）、判定顺序、变异要求（§8）、证据包与顺序（§6/§9）与 v1 一致，未变。

## 1. 结论摘要

1. 现在的缺口只在一处：审计**标识类**字段从不拒绝换行与控制字符。凭证形态由 `storage/driver.ts:143-147` 的 `assertSafeAuditIdentifier`（`redact(value) !== value` 才拒）拦下，控制字符一路放行。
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

**`account_id` 的结构性例外**：它受更早的形态校验 `ACCOUNT_ID_PATTERN`（`apps/desktop/src/trade/modes.ts:36`）约束，控制字符在可达路径上到不了本规则。本规则仍把 `account_id` 列入受检集（防御性、零成本），其可观测行为由 §5 的结构性子例覆盖；**不得**为此放宽或改写 `sensitive.ts` 的 `assertAccountId`。

## 3. 写入边界（实现切片）

1. `apps/desktop/src/trade/audit-event-rules.ts`：新增导出 `assertAuditEventIdentifierChars(entries: readonly { readonly field: string; readonly value: string | null | undefined }[], fail: AuditEventFail): void`。**零 import**，沿用该模块「不造错误类型、由调用层注入 `fail`」的纪律；消息形如 `审计标识字段 ${field} 含控制字符`。
2. `apps/desktop/src/trade/repository.ts`：`appendAuditEvent` 中在 `assertAuditEventIdentifiers` **之前**调用新规则，传入带 `field` 的九个值；`fail` 抛 `TradeError('trade_invalid_argument', message, { field })`。既有 `assertScope`、`assertAuditEventRequired`、凭证形态调用、SQL 全不动。
3. `apps/desktop/src/storage/store.ts`：弱入口同样在 `assertAuditEventIdentifiers` **之前**调用新规则；`fail` 抛 `StorageError('storage_invalid_argument', message, { field })`。既有 `assertTradingMode` / `assertAccountId` 的调用位置不动。
4. **新增** `apps/desktop/test/trade-issue-257-audit-identifiers.test.mjs`（唯一新测试文件；用例 `CHR-01`、`CHR-01b`、`CHR-02`、`CHR-02b`、`CHR-03`…`CHR-06`）与 **新增** `output/issue-257/**`（README、assertion-matrix、logs）。
5. **改既有** `apps/desktop/test/trade-issue-224-managed-hosting.test.mjs`：只改 AU-04 的 `forbidden` 数组一项，见 §3.3。
6. **改既有** `apps/desktop/test/trade-issue-74-managed-halt.test.mjs`：只改 MH-11 的两处 storage 项，见 §3.3。

doc-only 分支（本契约所在分支）只有本文件（v1.1 全文）。`docs/architecture/t2-execution-contract.md` 的写入口口径一句已随 v1 合入（`a5fffcda`），本版不再改动它。

**禁止**：`apps/desktop/src/storage/` 下除 `store.ts` 以外的任何文件（`driver.ts`、`sensitive.ts`、`migrations.ts`、`migrator.ts`、`database.ts`、`errors.ts`、`index.ts`、`paths.ts`）；`audit-event-rules.ts` 与两入口之外的任何 `src/**`；`sanitizeAuditJson` / payload 面；`src/main/**`、`src/renderer/**`、`src/preload/**`、`scripts/**`、`package.json`；已合入的 #210/#224 契约文本。判据：`git diff $M..HEAD -- <上述>` 为空；两条既有测试的改动只允许出现在 §3.3 指明的行。

### 3.3 两条既有守卫的收窄（本票唯一允许的既有测试改动）

背景见 §0.1。收窄后这两条守卫的保护面是「schema / 迁移 / 驱动」四个文件，不再覆盖 `store.ts`——它属本票授权的审计写入口，保护它等于禁止本票实施。

**#224 AU-04**（`apps/desktop/test/trade-issue-224-managed-hosting.test.mjs`，`:1647` 的 `forbidden` 数组）：把 `:1648` 的 `'apps/desktop/src/storage'` 一项替换为四项——
`'apps/desktop/src/storage/database.ts'`、`'apps/desktop/src/storage/driver.ts'`、`'apps/desktop/src/storage/migrations.ts'`、`'apps/desktop/src/storage/migrator.ts'`。
数组其余 20 项、`CONTRACT_BASE` 祖先断言、`git diff` 与 `git status --porcelain` 两条判据全部不动。在该项位置加一行注释：`// #257：store.ts 属审计写入面（弱入口），已由契约 v1.1 授权改动；storage 的保护面收窄到 schema/迁移/驱动。`

**#74 MH-11**（`apps/desktop/test/trade-issue-74-managed-halt.test.mjs`，test 名以 `:1298` 为首）：**两处都改**——`:1324` 的 `git diff` 参数数组里的 `'src/storage'`、`:1334` 的 `git status --porcelain --` 参数里的 `'src/storage'`，各自替换为 `'src/storage/database.ts'`、`'src/storage/driver.ts'`、`'src/storage/migrations.ts'`、`'src/storage/migrator.ts'`（`:1334` 那一行可拆成多行数组，保持与文件内既有引号/逗号风格一致）。其余元素（`src/renderer`、`src/preload`、`scripts`、`package.json`）、`base` 与 `mergeBase` 断言不动；同样加一行注释。

**先自查**：在 `apps/desktop` 下跑 `git grep -n "src/storage" -- test`；若除上述两条外还有其它整目录守卫（任何引号变体），**停手回报**，不得自行扩大改动范围。回交时单列这两个文件与各自 diff 摘要，并声明这两条改动属契约 §3.3 授权。

## 4. 错误语义

| 入口 / 子例 | 失败错误 | `details` |
|---|---|---|
| 领域强入口 `TradeRepository.appendAuditEvent`，8 个标识字段含控制字符 | `trade_invalid_argument` | `{ field: <受检字段名> }` |
| 存储弱入口 `LocalStore.appendAuditEvent`，8 个标识字段含控制字符 | `storage_invalid_argument` | `{ field: <受检字段名> }` |
| 凭证形态（既有，不变） | `storage_sensitive_value_rejected` | 无 |
| 弱入口 `account_id` 形态（既有，不变） | `storage_invalid_argument` | `{ account_id_length }`（**无 `field`**） |
| 强入口 `account_id` 形态（既有，不变，`makeScope` 期） | `trade_invalid_account_id` | `{ account_id_length }` |

不新增错误码、不新增 reason_code、不改任何既有错误码的触发条件。拒写一律**零行**（不落半条记录）。

## 5. 断言清单

| 编号 | 断言 | 判据 |
|---|---|---|
| CHR-01 | 强入口 8 个字段逐一注入 `\n`（`event_id / occurred_at / actor / action / entity_type / entity_id / request_id / reason_code`）：每次抛 `trade_invalid_argument` 且 `details.field` 等于该字段名，`audit_events` 行数前后相等 | 8 子例 |
| CHR-01b | 强入口 `account_id` **结构性子例**：含 `\n` 的 `account_id` 在 scope 构造期（`makeScope`）抛 `trade_invalid_account_id`，`details` 只有 `account_id_length`（无 `field`），零写；用例注明该错误发生在 `appendAuditEvent` 之前、不经本规则 | 1 子例 |
| CHR-02 | 弱入口同样 8 个字段逐一注入 `\n`：抛 `storage_invalid_argument` 且 `details.field` 等于该字段名，零写 | 8 子例 |
| CHR-02b | 弱入口 `account_id` **结构性子例**：`LocalStore.appendAuditEvent` 传入含 `\n` 的 `account_id` → `storage_invalid_argument`，`details` 只有 `account_id_length`（**无 `field`**），零写 | 1 子例 |
| CHR-03 | 边界字符：U+0000、U+001F、U+007F 各打红；空格（U+0020）与中文（如 `张三`）**放行**且能回读原值 | 打红 3 + 放行 2（actor 与 entity_id 各一） |
| CHR-04 | 判定顺序：同时含控制字符与凭证形态（如 `sk-…\n`）→ 抛出的是控制字符错误（`field` 存在），不是 `storage_sensitive_value_rejected`；纯凭证形态（无控制字符）仍抛 `storage_sensitive_value_rejected`（回归） | 2 子例 |
| CHR-05 | 成功路径零变化：仓库既有用例的典型写入（`config.change`、`host.toggle`/`managed_hosting`、`host.toggle`/`trading_arm_gate`）经两入口写入后字段与回读完全一致 | 3 类各一 |
| CHR-06 | 全量回归：`npm test` 全绿（基线 `a5fffcda` 的 1281 条 + 本票新增，总数以实测为准、不写死）；`typecheck` / `build` / `scan:ipc` / `scan:storage` / `scan:trade` rc 0 | 读数落日志 |

测试纪律：从 `../dist/**` 导入；无 `.skip`/`.only`；编号唯一；临时 SQLite、合成数据、零网络零凭证。

## 6. 证据包（`output/issue-257/`，仓库根）

`README.md`（契约 **v1.1** 身份：行数/字节/sha256/合入 commit、BASE 行「BASE = 开工时 `origin/main` = `a5fffcda`；冻结时 M = `git merge-base origin/main HEAD`；祖先断言 rc 0」、结论、复跑命令）、`assertion-matrix.md`（CHR-01…06 与 CHR-01b/02b ↔ 用例名）、`logs/`（`npm-test.log`、单文件日志、`typecheck.log`、`build.log`、三份 `scan-*.log`）。无绝对路径、无真实账户标识。

## 7. 文档更正

`docs/architecture/t2-execution-contract.md`「写入口口径」那条的补句已随 v1 合入（`a5fffcda`），本版 v1.1 **不再改动**任何既有文档；唯一写入是 §3.3 的两条既有测试（含注释）。

## 8. 影响面与回归要求

- 共享写入口的生产写点文件 **17 个**（`184c7e3` 实测，见 §1 勘误）；本票不改任何调用方的入参，只让非法控制字符从「接受」变「拒写」。
- 硬验收：全量 `npm test` 绿（基线 1281 + 新增）；若既有用例里有依赖控制字符通过的断言，**停手回报**（不降级、不改用例语义），由我修订契约。
- 变异要求（ReviewBot 复核时，须实测并复原）：
  - 摘掉新规则的**两处**调用 → `CHR-01`、`CHR-02`、`CHR-03` 全红；`CHR-01b`、`CHR-02b` 仍绿（结构性子例不经本规则）。
  - 只摘强入口那一处 → `CHR-01` 红而 `CHR-02` 绿（证明两入口各自独立生效）。
  - 两条守卫的收窄若无注释、或改动超出 §3.3 指明的行，视为越界，复核直接判红。

## 9. 顺序与分流

1. 本契约 v1.1 doc-only PR（我 → PMBot 核身份 → owner 授权合并）。
2. 实现切片 = BackendBot（§3 白名单 6 项）：v1.1 合入后先 `git merge origin/main`（M 随之为新 main），再提交回交 head/tree/父链/读数。
3. 复核 = ReviewBot（CHR-01…06 含 01b/02b + §8 三条变异）。
4. 合入 = PMBot（clone 复跑、实现 PR、owner 授权、merge commit、删分支、收口 #257）。

## 10. 待决问题

- Q-257-1（已定）：方向取甲（owner item 396 e5447）。
- Q-257-2（已定）：政策放在规则源而非 `driver`，避免两层语义混淆；`driver` 只保留凭证形态判定。
- Q-257-3（留待后续）：`payload` / `before_state` / `after_state` 的 JSON 值里的控制字符不在本票（`sanitizeAuditJson` 面保持现状）。
- Q-257-4（记录，不在本票）：`#224 AU-04` 与 `#74 MH-11` 以 `merge-base(origin/main, HEAD)..HEAD` 为判据，因此任何**后续票**碰到它们列出的受保护路径（含 `src/renderer`、`scripts`、`package.json`）都会把这两条老测试打红；本票的收窄只解决 `store.ts`。结构性解法是把这类「本票自身边界」的守卫改成对**各自合并点的历史范围**做 diff（`<该票 BASE>..<该票 merge commit>`，不写死主分支 OID），由 #39 文档整理或另开票处理。
- Q-257-5（本契约定，供 owner/PMBot 知悉）：收窄两条既有测试属「已被更早票冻结的测试」的修订，代价是保护面变小（`store.ts`、`sensitive.ts`、`errors.ts`、`index.ts`、`paths.ts` 不再由这两条守卫保护）；替代方案（保留整目录、改按本票授权路径白名单排除）会让守卫逻辑依赖逐票白名单，更易腐化。取收窄 + Q-257-4 记录结构性解法。
