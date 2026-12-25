# #65 实盘账户只读同步（REQ-T7-02）证据包

- 主文档：[`verification.md`](verification.md)（REQ-G-06 六项齐全 + A-01…A-14 对应关系 + 负向验证记录）
- 运行输出：[`logs/`](logs/)（每条验证命令一个 `.log`）
- 负向验证：[`logs/negative/`](logs/negative/)（临时改坏 → 用例变红 → 还原 → 全绿）

口径来源：契约 v1（`/tmp/archbot-65-implementation-contract.md`，sha256 `5905d870…ff8738`）。
本包不含凭证值、凭证文件绝对路径与真实账户数据。
