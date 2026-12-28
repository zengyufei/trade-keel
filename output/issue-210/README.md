# #210 托管启停审计断言与证据包

| 项 | 值 |
|---|---|
| 票 | trade-keel #210（Milestone T8）；需求 REQ-T2-14 遗留 G3（FN-11.2 审计日志） |
| 契约 | `docs/architecture/issue-210-implementation-contract.md` **v1.3**（2026-12-28） |
| 契约读数 | 153 行 / 19692 字节 / sha256 `572c809687ad80483768940c203c4817f7591903e4a745ce16f8dc4d847f7353`（实测核对） |
| 契约合入 | PR #255，merge commit `cedd9e89f9bfa5508e55a0708e216b41b8eee3a4` |
| BASE | BASE = 开工时 `origin/main`（`b3acc3d`）；冻结时 `M = git merge-base origin/main HEAD` = `cedd9e8`（切片已并入 main）；`b3acc3d` 为 `M` 的祖先（`git merge-base --is-ancestor` rc 0） |
| 唯一测试文件 | `apps/desktop/test/trade-issue-210-managed-hosting-audit.test.mjs` |
| 证据目录 | 本目录 |

## 路径勘误（ArchBot 2026-12-28 裁定）

**证据目录以契约 v1.3 §3 为准 = 仓库根 `output/issue-210/`**，与 #72/#74/#224 先例一致。v1.2 §3 白名单写的 `apps/desktop/output/issue-210/**` 是抄前缀笔误，v1.3 §3 已把该前缀改正为仓库根 `output/issue-210/**`。

## 结论

1. #210 的 AC-1「缺字段明确失败」在 main 上已经成立：共享强入口 `TradeRepository.appendAuditEvent` 写库前调用单一规则源 `assertAuditEventRequired`。本票取乙——**零 src 改动**，只在测试层把既有行为钉住。
2. 唯一代码产物是一个测试文件：AUD-01…AUD-13（AUD-11 按契约拆三子例），覆盖字段齐全、缺字段明确失败、按 request_id 检索/幂等重放、模式与账户隔离、与 #74 口径并存、零新增面、拒绝路径零审计行。
3. 不新增表 / action / IPC / UI / 领域码；`host.toggle` + `entity_type=managed_hosting` + 5 个 kind 仍由 #224 定义。**本票只清 #39 缺口清单 G3；#39 整体收口口径仍待 owner（item 322），本票合入不关闭 #39。**

## 实跑读数（全部来自本目录 `logs/`）

| 门禁 | 读数 |
|---|---|
| 单文件 `node --test test/trade-issue-210-managed-hosting-audit.test.mjs` | tests 15 / pass 15 / fail 0 / skipped 0（13 个编号，AUD-11 含 ①②③ 三用例） |
| 逐条门禁 `--test-name-pattern=AUD-NN` | AUD-01…AUD-10、AUD-12、AUD-13 各 1/1；AUD-11 3/3；全绿（见 `logs/AUD-*.log`） |
| 全量 `npm test` | tests **1281** / pass 1281 / fail 0 / skipped 0 / cancelled 0 / todo 0（基线 1266 + 本票 15） |
| `npm run typecheck` | rc 0 |
| `npm run build` | rc 0 |
| `npm run scan:ipc` | rc 0，0 违规 |
| `npm run scan:storage` | rc 0，0 违规 |
| `npm run scan:trade` | rc 0，0 违规 |

## 复跑命令

```sh
cd apps/desktop
npm ci
npm run build
node --test test/trade-issue-210-managed-hosting-audit.test.mjs
npm test                       # 含 build + 全量测试 + 三个边界扫描
npm run typecheck
npm run scan:ipc && npm run scan:storage && npm run scan:trade
```

逐条复跑：

```sh
cd apps/desktop
for n in 01 02 03 04 05 06 07 08 09 10 11 12 13; do
  node --test --test-name-pattern="AUD-$n" test/trade-issue-210-managed-hosting-audit.test.mjs
done
```

## 变异验证（只动 `apps/desktop/dist`，逐次复原并 `cmp` 相同）

| 变异 | 改动位置 | 打红用例 | 结果 | 复原 |
|---|---|---|---|---|
| MUT-1 | `dist/trade/repository.js`：摘除 `assertAuditEventRequired(...)` 调用（3 行） | **AUD-06** | 14 pass / 1 fail | 复原后 `cmp` 相同 |
| MUT-2 | `dist/main/managed-hosting-service.js`：`findAnchor()` 恒返回 `undefined`（关闭 #224 幂等锚点） | **AUD-09**、AUD-13（duplicate_id 依赖锚点） | 13 pass / 2 fail | 复原后 `cmp` 相同 |
| MUT-3 | `dist/main/managed-hosting-service.js`：`halt` 行的 `writeTransitionRow` extras 与 payload 各加 `watermark` | **AUD-03**（watermark 负向断言） | 14 pass / 1 fail | 复原后 `cmp` 相同 |

变异后执行 `npm run clean && npm run build` rc 0，末次 dist 由源码重建，全量测试 1281 全绿。

## AUD-07 实测分歧记录（v1.3 已写实；写入口缺口记 Q-210-5）

- 契约 v1.3 AUD-07 按**可达路径**写实：服务入口 `ManagedHostingService.assertContext`（`managed-hosting-service.ts:39`，`CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/`）拒绝含换行/NUL 的 `request_id` 与 `actor`（`trade_invalid_argument`，零写）；`entity_id` 由服务按 `<mode>:<mask(account_id)>` 派生，`account_id` 受 `ACCT_` 字符集约束，调用方不可注入。
- **实测**：服务入口两子例 `request_id` 换行 / NUL，加 `actor` 换行，均抛 `trade_invalid_argument` 且 `details.field` 命中，零写。
- **实测（直调写入口）**：强入口 `appendAuditEvent` 的 `assertSafeAuditIdentifier` 只拦凭证形态（`redact(value) !== value`），**不拦普通换行/控制字符**——直调写入口传入含换行的 `entity_id` / `request_id` / `actor` 会被接受；根因即 `storage/driver.ts:143-147`。
- 本票断言的是服务入口两个可达子例（`request_id` 换行 / NUL）+ `actor` 换行，均为 `trade_invalid_argument` + 零写；**未把写入口缺口断言成「通过」，也未改 src**。
- 写入口是否统一拦换行/控制字符属产品改动（影响 20+ 写点），契约 v1.3 记为 **Q-210-5**，另开票评估，不属本票。

## 证据纪律

- 本目录与日志不含用户目录或临时目录的绝对路径；不含真实凭证。
- 全部数据为合成 scope（`live` / `acct_issue_210_audit`）、本地临时 SQLite、测试替身端口；零真实网络、零真实写。
- 数字均来自本目录 `logs/` 的当次实跑。
