# Issue #170 验收证据

- 基线：`b78c4c6eb0593b13f6a958cb0c14fb556fdaaefb`（PR #177 合并提交，也是 PR #181 的实际 base）
- 改动：`trade_mode_not_executable` 时以单次 `advance(..., 'canceled', ...)` 终结占位意图；既有迁移路径实算为 `submitted → cancel_pending → canceled`，一次写入得到同样两条历史且两步 `reason_code` 均为 `null`，避免第二次写入失败留下悬挂 `cancel_pending`。
- 错误码：对外稳定码始终为 `trade_mode_not_executable`，不新增错误码或原因码、不复用 `intent_expired`、不改 IPC 契约。
- 终结诊断：终结成功与失败均构造新的 `TradeError`，保留端口原 code / message / detail，不就地修改端口错误对象；成功补 `termination_recorded: true`，失败补 `termination_recorded: false`。
- 状态诊断：失败路径从 `this.store.find(client_intent_id)?.state` 读取真实库状态作为 `intent_state`；状态读取失败或意图不存在时省略该字段，不硬编码、不伪造状态，稳定错误码保持不变。
- 诊断边界：detail 不携带迁移或存储异常的原始 message、SQL 原文；不在库里追加 history note，避免同一写入失败时再次失败并掩盖原始错误。
- 幂等：同一 `client_intent_id` 重复请求返回既有 `canceled` intent，不再次调用端口、不增加 intent 或 history。
- 正常沙盘路径：全量 `npm test` 通过，包含原有 `submitted → filled` 与占用释放覆盖。
- 回归：原有 #170 断言继续覆盖历史末两条为 `cancel_pending` / `canceled`、`reason_code=null`、无悬挂 `submitted` 与重复标识幂等；正常路径断言返回新错误对象、端口原 detail 未被修改且 `termination_recorded: true`。advance 层与存储层故障注入均断言 `termination_recorded: false`、`intent_state` 等于真实库状态 `submitted`、history 不含 `cancel_pending`；状态读取失败断言省略 `intent_state` 且稳定错误码不变。
- 变异验证：临时将实现回退为两次 `advance`（保留 `try/catch` 与诊断逻辑）后，订单意图专项测试为 36/39，三条故障注入断言因真实状态或 history 出现 `cancel_pending` 而失败；恢复单次实现后专项测试为 39/39。
- 残留语义：终结写失败后意图停在 `submitted`，占用 `1.00000000` 保留，该状态在契约 §6 图内合法；`reconcile()` 会把 `submitted` 推进为 `unknown` + `unknown_state_reconcile_required`，但查不到订单时返回 `unresolved`，占用继续保留且不会自动释放。调用方看到 `termination_recorded: false` 必须走对账，不得把该意图当成已终结；这属于需人工或对账处置的占用泄漏。
- 已知项：成功路径改为构造新 `TradeError` 后，抛出对象的 `stack` 指向 manager 的 catch 处而非端口抛出点（`src/trade/errors.ts` 的构造器无 `cause` 选项，无法透传原栈）；对外稳定码 `trade_mode_not_executable` 与端口原文 message 不变，IPC 只归一稳定码与固定短句、不受影响。若后续需要保留端口栈，需给 `TradeError` 增加 `cause` / `options` 参数，属独立改动。
- 验证：Node `v24.11.1` 下 `npm run typecheck`、`npm run build`、`npm test`（464/464 tests）、`npm run scan:ipc`、`npm run scan:storage`、`npm run scan:trade`、`git diff --check b78c4c6eb0593b13f6a958cb0c14fb556fdaaefb..HEAD` 均通过。
- NOT VERIFIED：真实 OKX、真实进程终止恢复、#30 IPC 联调。
