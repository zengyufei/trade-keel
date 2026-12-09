# Issue #170 验收证据

- 基线：`7e98a1221485b1e8026f645738fee3beee8048bd`
- 改动：`trade_mode_not_executable` 时按 `submitted → cancel_pending → canceled` 终结占位意图；两步 `reason_code` 均为 `null`，历史说明确定性前置失败且无订单在途；原错误仍传给调用方。
- 幂等：同一 `client_intent_id` 重复请求返回既有 `canceled` intent，不再次调用端口、不增加 intent 或 history。
- 正常沙盘路径：全量 `npm test` 通过，包含原有 `submitted → filled` 与占用释放覆盖。
- NOT VERIFIED：真实 OKX、真实进程终止恢复、#30 IPC 联调。
