# #210 托管启停审计断言与证据包

| 项 | 值 |
|---|---|
| 票 | trade-keel #210（Milestone T8）；需求 REQ-T2-14 遗留 G3（FN-11.2 审计日志） |
| 契约 | `docs/architecture/issue-210-implementation-contract.md` **v1.2**（2026-12-28） |
| 契约读数 | 151 行 / 18043 字节 / sha256 `83fac36ac9f5f1ae5f87f9046cd787247ea192a79f0c5a02090da61d986f22f9`（实测核对） |
| 契约合入 | PR #254，merge commit `b3acc3d7d6230f309772f63b9c08da99d3e3b7fe` |
| BASE | `b3acc3d7d6230f309772f63b9c08da99d3e3b7fe`（开工时 `origin/main`；`git merge-base origin/main HEAD` 同值，且 `b3acc3d…` 是其祖先，rc 0） |
| 唯一测试文件 | `apps/desktop/test/trade-issue-210-managed-hosting-audit.test.mjs` |
| 证据目录 | 本目录 |

## 路径勘误（ArchBot 2026-12-28 裁定）

契约 §3 白名单写的 `apps/desktop/output/issue-210/**` 是抄前缀笔误；**证据目录以契约 §8（`:111`）为准 = 仓库根 `output/issue-210/`**，与 #72/#74/#224 先例一致。本轮不出 v1.3。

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

## 与契约的一处实测分歧（AUD-07，已按可达路径断言，未改 src）

- 契约 AUD-07 原文举例「`request_id`/`entity_id` 含换行或控制字符 → 拒绝（`trade_invalid_argument`），零写」，判据要点是「至少两子例」。
- **实测**：控制字符拒绝发生在服务入口 `ManagedHostingService.assertContext`（`CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/`）；`request_id` 换行、NUL 与 `actor` 换行均抛 `trade_invalid_argument` 且 `details.field` 命中，零写。
- **实测**：强入口 `appendAuditEvent` 的 `assertSafeAuditIdentifier` 只拦凭证形态（`redact(value) !== value`），**不拦普通换行/控制字符**——直接传含换行的 `entity_id` 会被接受。`entity_id` 在托管启停路径由服务按 `<mode>:<mask(account_id)>` 内部派生，`account_id` 受 `ACCT_` 字符集约束，调用方无法注入控制字符。
- 因此 AUD-07 断言两个可达子例（`request_id` 换行 / NUL）+ `actor` 换行，均为 `trade_invalid_argument` + 零写；**未构造不可能发生的 `entity_id` 注入子例，也未把上述缺口断言成「通过」**。此分歧留待契约 v1.3 或 #39 收口时裁定。

## 证据纪律

- 本目录与日志不含用户目录或临时目录的绝对路径；不含真实凭证。
- 全部数据为合成 scope（`live` / `acct_issue_210_audit`）、本地临时 SQLite、测试替身端口；零真实网络、零真实写。
- 数字均来自本目录 `logs/` 的当次实跑。
