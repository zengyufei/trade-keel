# Issue #170 验收证据

- 基线：`7e98a1221485b1e8026f645738fee3beee8048bd`
- 改动：`trade_mode_not_executable` 时以单次 `advance(..., 'canceled', ...)` 终结占位意图；既有迁移路径实算为 `submitted → cancel_pending → canceled`，一次写入得到同样两条历史且两步 `reason_code` 均为 `null`，避免第二次写入失败留下悬挂 `cancel_pending`。
- 错误码：终结迁移自身抛错时仍优先抛出端口原始 `trade_mode_not_executable`，不以迁移异常替换稳定错误码。
- 幂等：同一 `client_intent_id` 重复请求返回既有 `canceled` intent，不再次调用端口、不增加 intent 或 history。
- 正常沙盘路径：全量 `npm test` 通过，包含原有 `submitted → filled` 与占用释放覆盖。
- 回归：原有 #170 断言继续覆盖历史末两条为 `cancel_pending` / `canceled`、`reason_code=null`、无悬挂 `submitted` 与重复标识幂等；新增断言锁定正常路径和迁移故障注入路径抛出的错误码均为 `trade_mode_not_executable`。
- 验证：Node `v24.11.1` 下 `npm run typecheck`、`npm run build`、`npm test`（461 tests）、`npm run scan:ipc`、`npm run scan:storage`、`npm run scan:trade`、`git diff --check <baseline>..HEAD` 均通过。
- NOT VERIFIED：真实 OKX、真实进程终止恢复、#30 IPC 联调。
