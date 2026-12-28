# #257 审计标识控制字符拒写：实现证据包

| 项 | 值 |
|---|---|
| 票 | trade-keel #257 `[T8] 托管启停审计写入口对控制字符的拒绝策略（Q-210-5）` |
| 契约 | `docs/architecture/issue-257-audit-identifier-chars-contract.md` **v1.1**（2026-12-28） |
| 契约读数 | 123 行 / 15509 字节 / sha256 `9d52836d6c72fc88d0861b02159ce210a8e5dc054ce5b7caacdd8b314e852b2b`（实测核对） |
| 契约分支 / head | `origin/zengyufei/trade-keel-257-contract-v11` @ `d92d7a30ff54307c5bea5897c1a4094a9d7342bf` |
| 契约合入 commit | `7ff011e4c6bb59f788d3e6c51a7769bf83b28c3a`（PR #259，父 `a5fffcda` + `d92d7a30`） |
| BASE | BASE = 开工时 `origin/main` = `a5fffcdaa31878135c56350dba33193877d884c6`（`git merge-base --is-ancestor a5fffcda origin/main` rc 0） |
| M | M = `git merge-base origin/main HEAD` = `7ff011e4c6bb59f788d3e6c51a7769bf83b28c3a`（= v1.1 合入后的新 main，`git merge origin/main` 快进） |
| 唯一新测试文件 | `apps/desktop/test/trade-issue-257-audit-identifiers.test.mjs` |
| 证据目录 | 本目录（仓库根 `output/issue-257/`） |

## 结论

1. 在**单一规则源** `apps/desktop/src/trade/audit-event-rules.ts` 新增导出 `assertAuditEventIdentifierChars`（零 import，不造错误类型），由两个写入口各自注入本层 `fail`。
2. 强入口 `TradeRepository.appendAuditEvent` 注入 `TradeError('trade_invalid_argument', …, { field })`；弱入口 `LocalStore.appendAuditEvent` 注入 `StorageError('storage_invalid_argument', …, { field })`；两处都在 `assertAuditEventRequired` 之后、`assertAuditEventIdentifiers` 之前调用。
3. 行为变化只有一类：标识含 C0（U+0000–U+001F）或 DEL（U+007F）的写入从「接受」变「拒写」；空格（U+0020）与非 ASCII（含中文）放行。`storage/driver.ts` 的凭证形态判定（`storage_sensitive_value_rejected`）不动。
4. `account_id` 受更早的 `ACCOUNT_ID_PATTERN` 约束（v1.1 §2 结构性例外），其可观测行为由 CHR-01b / CHR-02b 覆盖，未改写 `sensitive.ts`。
5. v1.1 §3.3 授权收窄两条既有守卫（AU-04 / MH-11）：`src/storage` 整目录 → `database.ts`、`driver.ts`、`migrations.ts`、`migrator.ts` 四个文件；其余断言不动。

## 实跑读数（全部来自本目录 `logs/`）

| 门禁 | 读数 |
|---|---|
| 单文件 `node --test test/trade-issue-257-audit-identifiers.test.mjs` | tests 7 / pass 7 / fail 0 / skipped 0（CHR-01、01b、02、02b、03、04、05） |
| 全量 `npm test` | tests **1288** / pass 1288 / fail 0 / cancelled 0 / skipped 0 / todo 0（基线 1281 + 本票 7） |
| `npm run typecheck` | rc 0 |
| `npm run build` | rc 0 |
| `npm run scan:ipc` | rc 0，0 违规 |
| `npm run scan:storage` | rc 0，0 违规 |
| `npm run scan:trade` | rc 0，0 违规 |
| `npm run scan:credential` / `scan:live` / `scan:safety` / `scan:compat` / `scan:health` / `scan:recovery` | 全部 rc 0，conclusion `pass` |
| `npm run evidence:marker` | rc 0（脱敏链路成立） |
| `npm run drill:live-health` / `drill:live-safety` / `drill:recovery` | 全部 rc 0 |

CHR-06（全量回归与门禁读数）不设 `node --test` 用例，读数为上表与 `logs/`。

## 复跑命令

```sh
cd apps/desktop
npm ci
npm run build
node --test test/trade-issue-257-audit-identifiers.test.mjs
npm test                       # 含 build + 全量测试 + 三个边界扫描
npm run typecheck
npm run scan:ipc && npm run scan:storage && npm run scan:trade
npm run scan:credential && npm run scan:live && npm run scan:safety && npm run scan:compat && npm run scan:health && npm run scan:recovery
npm run evidence:marker
npm run drill:live-health && npm run drill:live-safety && npm run drill:recovery
```

## 变异验证（只动 `apps/desktop/dist`，逐次 `cmp` 复原）

| 变异 | 改动位置 | 实测结果 | 复原 |
|---|---|---|---|
| A：摘两处新规则调用 | `dist/trade/repository.js` + `dist/storage/store.js` 的 `assertAuditEventIdentifierChars` 前加 `if (false)` | CHR-01/02/03/04 红；CHR-01b/02b/05 绿（`logs/mutation-A.log`） | `cmp` 与备份一致；复原后单文件 7/7 |
| B：只摘强入口 | 仅 `dist/trade/repository.js` | CHR-01 红、CHR-02 绿；CHR-03/04 因含强入口子例亦红；CHR-01b/02b/05 绿（`logs/mutation-B.log`） | `cmp` 与备份一致；复原后单文件 7/7 |

说明：契约 §8 只列 CHR-01/02/03；CHR-04 同时覆盖「控制字符先于凭证形态」，摘掉规则后它的组合子例同样转红，属预期而非超范围。变异只改未跟踪的 `dist`，`git status` 不因此产生改动。

## 白名单外改动声明（v1.1 §3.3）

本切片仅改两条既有测试的 `src/storage` 整目录项（各自替换为四文件 + 一行注释），属契约 v1.1 §3.3 明确授权：

- `apps/desktop/test/trade-issue-224-managed-hosting.test.mjs`：AU-04 `forbidden` 数组；
- `apps/desktop/test/trade-issue-74-managed-halt.test.mjs`：MH-11 的 `git diff` 参数与 `git status --porcelain --` 参数两处。

其余既有测试、断言、`CONTRACT_BASE`/`base`/`mergeBase` 判据一律未动。

## 测试纪律

从 `../dist/**` 导入；无 `.skip` / `.only`；编号唯一；临时 SQLite、合成数据、零网络零凭证；证据日志无绝对路径、无真实账户标识。
