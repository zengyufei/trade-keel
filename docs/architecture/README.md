# docs/architecture/ — 架构草案与共享契约

> **维护权限**：仅 `ArchBot` 可修改本目录。`BackendBot`、`FrontendBot`、`ReviewBot`、`QABot` 只读并遵守；需要变更时先提 Issue 由 `ArchBot` 改。

## 1. 本目录索引

| 文件 | 内容 | 状态 |
| :--- | :--- | :--- |
| `boundary-map.md` | 双产品（Kline 服务 / Trade 桌面端）边界图、数据责任、允许与禁止的调用边、平台范围 | 草案，REQ-M0-01 |
| `market-data-contract-v0.1.md` | 行情数据契约 v0.1 草案：REST 查询、WebSocket 订阅、字段表、唯一键、周期与版本、消费方义务；附录 C 已冻结 K2 增量（REST 边界/错误信封、订阅游标与恢复顺序、data_health 阈值） | 草案；附录 C 已确认，#29/#33/#36 |
| `k1-cli-and-config.md` | K1 运行入口与配置契约（冻结）：validate/run/health 三命令、JSON schema、坏配置 10 类、退出码、干净目标机口径 | 已确认，ADR-0007、REQ-K1-01/REQ-K1-10 |
| `k1-postgres-schema.md` | K1 schema v1（candle / collect_task / backfill_cursor / schema_migration）、可回滚迁移与 migrate 退出码 | 已确认，#15 |
| `production-postgres-compose.md` | Linux 生产 PostgreSQL 的 Docker Compose 部署要点、账号分离、TLS/sslmode、备份与恢复演练验收口径 | 已确认（owner 拍板 Compose，M0），#12，docs-only |
| `desktop-ipc-contract.md` | 桌面端渲染进程 → 宿主 IPC 边界：6 通道唯一事实源、sender/参数校验、快照字段白名单、错误脱敏与非目标 | 已确认，#14 落地最小集、#16 补齐可审计边界 |
| `t2-execution-contract.md` | T2 交易执行契约：十进制与取整、三模式命名空间、T/E 与风险停机、状态机与 SQLite 表、审计 schema 与原因码、策略 A v0.1/v0.2 常量、IPC 扩展 | 已确认，#20 起 T2 全链 |
| `static-boundary-guard-rule.md` | 静态边界守卫判据规则（按各票合入点历史范围 `M^1..M`，Q-257-4）与存量清点（2 文件 6 条断言，Q-257-6）、Q-257-3 结论 | 草案，doc-only 待合入 |

## 2. 建议阅读顺序

1. `../adr/0001`–`0004`：先看已生效的架构决策与仍为 `Proposed` 的 Electron 路线。
2. `boundary-map.md`：确认两个部署单元各管什么、谁不能调谁。
3. `market-data-contract-v0.1.md`：确认字段、唯一键、收盘状态与版本协商。
4. `k1-postgres-schema.md` 与 `production-postgres-compose.md`：确认 K1 库表契约与生产部署/备份边界。

## 3. 三分标注图例

本目录每节都按下列三类标注，不得把假设或未决项写成已确认：

| 标注 | 含义 | 处理方式 |
| :--- | :--- | :--- |
| **已确认** | 已被 ADR（`Accepted`）、需求文档或被 owner 确认的方案固定 | 可直接据此实现 |
| **待验证假设** | 有依据但尚未实测/尚未批准（如 Electron 路线、OKX 推送实际行为） | 实现时必须补验证，不得当作保证 |
| **待 owner 决定** | 需要人类拍板的选项，本文只列选项与代价 | 不写默认值，不替 owner 选 |

## 4. 本目录不包含

- 业务代码、数据库迁移、CI 配置（仓库当前仍为文档阶段）。
- 契约样本与校验脚本：由 REQ-M0-04 基于本目录草案创建。
