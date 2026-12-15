# Issue #36 验证记录

- 固定基线：`0c39f01b6680db7f9a7efba8ba5bf31747067b40`
- 契约：`kline.contract/v1`；未变更共享契约/架构文件、迁移或主版本。
- 覆盖修改：REST freshness 仅将最新收盘边界之前的 coverage gap 计作未解决缺口，忽略尚未收盘尾段；健康阈值明确测得 10,000ms/30,000ms；REST 恢复消费者要求 coverage 完整且 health=healthy 后才恢复订阅。
- 合成测试：受控时钟、synthetic candle/gap 数据；无公网行情、真实凭证或数据库包消费依赖。

## 验证命令

| 命令 | 退出码 | 摘要 |
|---|---:|---|
| `cd services/kline && go test ./...` | 0 | 全部 kline package 通过。 |
| `cd services/kline && go test -race ./...` | 1 | K2/history、stream、streamclient 等测试通过；现有 `internal/cli/TestRunExitsOnSIGTERM` 检测到 race，位置 `cli_test.go:162-169`，`bytes.Buffer` 被 `os/exec` 输出 goroutine 写入时并发读取。未修改 CLI（范围外）。 |
| `python3 scripts/check-kline-contract.py --check-sync` | 0 | `contracts/kline/v0.1/schema.json matches contract appendix A`。 |
| `git diff --check` | 0 | 无空白错误。 |

## 未验证与不做

- race 门禁整体未通过，因上述已有 CLI 测试竞态；建议下一责任人 ReviewBot 复核并另行决定是否修复。
- 未运行真实 DB、OKX、公网端点或真实凭证验证；未声称已验证部署连接。
- 不做：桌面/策略/账户/开仓闸门实现、迁移、共享契约文档、#29 REST schema/查询重复实现、凭证/外部日志留存。

仅使用固定合成时间与相对路径；本证据不包含地址、凭证或原始外部日志。
