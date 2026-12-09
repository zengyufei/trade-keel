# Issue #170 验收证据

- 基线：`8b4fccba88e2a5a9dd5583851a3263797f4888c8`（PR #176 合并提交，承接 #170/#171 的改动）
- 改动：`trade_mode_not_executable` 时以单次 `advance(..., 'canceled', ...)` 终结占位意图；既有迁移路径实算为 `submitted → cancel_pending → canceled`，一次写入得到同样两条历史且两步 `reason_code` 均为 `null`，避免第二次写入失败留下悬挂 `cancel_pending`。
- 错误码：终结迁移自身抛错时仍优先抛出端口原始 `trade_mode_not_executable`，不以迁移异常替换稳定错误码。
- 幂等：同一 `client_intent_id` 重复请求返回既有 `canceled` intent，不再次调用端口、不增加 intent 或 history。
- 正常沙盘路径：全量 `npm test` 通过，包含原有 `submitted → filled` 与占用释放覆盖。
- 回归：原有 #170 断言继续覆盖历史末两条为 `cancel_pending` / `canceled`、`reason_code=null`、无悬挂 `submitted` 与重复标识幂等；新增故障注入断言锁定迁移调用仅一次且写入失败后状态仍为 `submitted`，同时终结写失败不替换 `trade_mode_not_executable`。
- 变异验证：临时将实现回退为两次 `advance`（保留 `try/catch`）后，订单意图专项测试为 36/37，新断言因实际终结写入 2 次、期望 1 次而失败；恢复单次实现后专项测试为 37/37。
- 验证：Node `v24.11.1` 下 `npm run typecheck`、`npm run build`、`npm test`（462/462 tests）、`npm run scan:ipc`、`npm run scan:storage`、`npm run scan:trade`、`git diff --check 8b4fccba88e2a5a9dd5583851a3263797f4888c8..HEAD` 均通过。
- NOT VERIFIED：真实 OKX、真实进程终止恢复、#30 IPC 联调。
