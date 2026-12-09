# Issue #171 验收证据

- 基线：`7e98a1221485b1e8026f645738fee3beee8048bd`
- 改动：端口返回不可解析 `filled_quantity` 时使用现有证据不一致路径，意图进入 `unknown`，原因为 `unknown_state_reconcile_required`，不写 `submit_ack`；历史 payload 恢复时将不可解析的 ack 视为不可信并丢弃。
- 回归：`#171 不可解析的受理成交量转 unknown 且不持久化 submit_ack`；`#171 恢复历史 payload 时丢弃不可解析的 submit_ack`。
- 合法数量路径：完整意图测试套件覆盖现有合法 ack，包括零成交量，断言保持通过。
- NOT VERIFIED：真实 OKX、真实进程终止恢复、#30 IPC 联调。
