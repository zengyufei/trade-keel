# Issue #180 验收证据

- 基线：`origin/main = 0f91fafd4f86d8058d6978c8548696b0b97330b5`（含 #177 的 `b78c4c6eb0593b13f6a958cb0c14fb556fdaaefb`）
- 改动：`apps/desktop/src/trade/order-intent.ts` 中 `ack.status === 'rejected'` 分支由两次 `advance`（`cancel_pending` → `canceled`）改为**单次** `advance(..., 'canceled', ...)`；复用 `advance()` 既有的 §6 最短路径展开，历史仍逐条追加 `cancel_pending` 与 `canceled` 两步，但只做**一次** `store.update`。
- 口径不变：终态 `reason_code` 仍为 `exchange_rejected`（两步历史条目均为 `exchange_rejected`）；不新增领域码 / 错误码、不改 §6 迁移图、不改 IPC 契约、不改迁移文件；无 DB 迁移。
- 悬挂消除：不再存在「先写 `cancel_pending` 成功、再写 `canceled` 失败」的窗口；终结写失败时意图保持原状态 `submitted` 并向调用方抛错，不产生无后续处理的中间态。
- 幂等：原子终结后同一 `client_intent_id` 重复提交返回 `duplicate`，不重发端口、不重复终结、不追加历史。
- 回归（新增 3 条）：
  1. `#180 受理回报 rejected 单次 advance 直达 canceled：历史保留两步且只写库一次` —— 断言 advance 目标序列为 `['awaiting_submit','submitted','canceled']`、终结写库仅一次且 `row.state === 'canceled'`、历史末两条为 `cancel_pending` / `canceled` 且 `reason_code` 均为 `exchange_rejected`、占用释放为 `0.00000000`、`cancel_pending` 列表为空。
  2. `#180 受理回报 rejected 终结写失败时意图保持 submitted，不留 cancel_pending 悬挂` —— 存储层注入「写 `canceled` 失败」，断言抛错、终结写只尝试一次、意图仍为 `submitted`、history 不含 `cancel_pending` / `canceled`、`cancel_pending` 列表为空。
  3. `#180 原子终结后重复提交仍幂等` —— 断言 `duplicate` / `port_called=false` / 历史长度不变 / 端口只调用一次。
- 复现证据（TDD 先红）：改动前 `node --test test/trade-order-intent.test.mjs` 为 40 pass / 2 fail，两条失败正是「advance 目标出现 `cancel_pending`」与「终结写尝试序列为 `['cancel_pending','canceled']`（悬挂）」，见 `red-test-run.txt`（exit=1）。改动后 42/42 通过，见 `green-order-intent-test.txt`（exit=0）。

## 实际命令与退出码（Node v24.11.1，npm 11.6.2，worktree `be-180`）

| 命令 | 退出码 | 证据 |
| --- | --- | --- |
| `npm run typecheck` | 0 | `typecheck.txt` |
| `npm run build` | 0 | `build.txt` |
| `npm test`（build + 467 tests + 三项扫描） | 0 | `test.txt`（tests 467 / pass 467 / fail 0） |
| `npm run scan:ipc` | 0 | `scan-ipc.txt` |
| `npm run scan:storage` | 0 | `scan-storage.txt` |
| `npm run scan:trade` | 0 | `scan-trade.txt` |
| `node --test test/trade-order-intent.test.mjs` | 0 | `green-order-intent-test.txt` |
| `git diff --check <base>..HEAD` | 0 | `diff-check.txt` |

## NOT VERIFIED

- 真实 OKX（实盘 / 虚拟盘）拒单回报：本票全程只用本机 `sandbox_sim` 与端口替身。
- 真实进程终止后的恢复：未做真实进程 kill 恢复验证。
- #30 IPC 联调：未做端到端 IPC 联调，仅跑静态边界扫描。
