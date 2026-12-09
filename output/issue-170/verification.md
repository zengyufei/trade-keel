# Issue #170 验收证据

- 基线：`8b4fccba88e2a5a9dd5583851a3263797f4888c8`（PR #176 合并提交，承接 #170/#171 的改动）
- 改动：`trade_mode_not_executable` 时以单次 `advance(..., 'canceled', ...)` 终结占位意图；既有迁移路径实算为 `submitted → cancel_pending → canceled`，一次写入得到同样两条历史且两步 `reason_code` 均为 `null`，避免第二次写入失败留下悬挂 `cancel_pending`。
- 错误码：对外稳定码始终为 `trade_mode_not_executable`，不新增错误码或原因码、不复用 `intent_expired`、不改 IPC 契约。
- 终结诊断：终结成功时保留端口原错误对象与既有 detail，并补 `termination_recorded: true`；终结写失败时抛新的 `TradeError`，保留原 code / message / detail，并补 `termination_recorded: false` 与 `intent_state: 'submitted'`。
- 诊断边界：detail 不携带迁移或存储异常的原始 message、SQL 原文；不在库里追加 history note，避免同一写入失败时再次失败并掩盖原始错误。
- 幂等：同一 `client_intent_id` 重复请求返回既有 `canceled` intent，不再次调用端口、不增加 intent 或 history。
- 正常沙盘路径：全量 `npm test` 通过，包含原有 `submitted → filled` 与占用释放覆盖。
- 回归：原有 #170 断言继续覆盖历史末两条为 `cancel_pending` / `canceled`、`reason_code=null`、无悬挂 `submitted` 与重复标识幂等；正常路径断言 `termination_recorded: true`，故障注入断言终结迁移只调用一次、`termination_recorded: false`、`intent_state: 'submitted'`、state 为 `submitted` 且 history 不含 `cancel_pending`。
- 变异验证：临时将实现回退为两次 `advance`（保留 `try/catch`）后，订单意图专项测试为 36/37，新断言因实际终结写入 2 次、期望 1 次而失败；恢复单次实现后专项测试为 37/37。
- 残留语义：终结写失败后意图停在 `submitted`，占用 `1.00000000` 保留，该状态在契约 §6 图内合法；`reconcile()` 会把 `submitted` 推进为 `unknown` + `unknown_state_reconcile_required`，但查不到订单时返回 `unresolved`，占用继续保留且不会自动释放。调用方看到 `termination_recorded: false` 必须走对账，不得把该意图当成已终结；这属于需人工或对账处置的占用泄漏。
- 验证：Node `v24.11.1` 下 `npm run typecheck`、`npm run build`、`npm test`（462/462 tests）、`npm run scan:ipc`、`npm run scan:storage`、`npm run scan:trade`、`git diff --check 8b4fccba88e2a5a9dd5583851a3263797f4888c8..HEAD` 均通过。
- NOT VERIFIED：真实 OKX、真实进程终止恢复、#30 IPC 联调。
