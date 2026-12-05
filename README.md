# trade-keel

风控优先的桌面加密交易系统，首站接入 OKX。项目包含独立的 K 线数据服务与 macOS 交易桌面端。

## 目标产品边界

- **K 线数据服务（规划）**：计划以 Go 单二进制 CLI 采集 OKX REST/WebSocket 行情，使用 PostgreSQL 保存规范 K 线与任务状态，并提供 REST 查询和 WebSocket 订阅。目标首版单 worker，不引入 Redis，也不执行交易。
- **交易桌面端（规划）**：计划首发 macOS Electron + TypeScript/Node 应用，使用 SQLite 保存本机交易状态，提供策略 A/B、手动交易、OKX 实盘、OKX 虚拟盘和实盘行情沙盘。目标架构要求交易桌面端只从 K 线服务读取策略 K 线。
- **AI 边界**：AI 托管只是候选方向。外部模型可在后续验收中分析固定的公开市场数据，账户裁决、风控、订单和逐笔复盘留在本机；Trade 1.0 不开放 AI 自主开仓。

## 核心技术栈

| 产品 | 技术栈 | 当前确认状态 |
| :--- | :--- | :--- |
| K 线服务 | Go、PostgreSQL、OKX REST/WebSocket | Go 单二进制、PostgreSQL、首版单 worker 已确定 |
| 交易桌面端 | Electron、TypeScript/Node、SQLite、OKX REST/WebSocket | macOS 首发路线已确认；Electron M0-S2 spike 尚未运行 |
| 网络与凭证 | 本机受限 `.env`、HTTP/HTTPS/SOCKS5 出站代理 | 实盘与虚拟盘凭证隔离，不授予提币权限 |

## 当前状态

仓库处于文档阶段，尚未开始实现。当前没有业务源码、数据库迁移、API/事件契约、测试脚本、CI 配置或已发布二进制。

- Electron + TypeScript/Node 是待验证路线，不能描述为已验证能力。
- Kline 0.1 至 1.0 与 Trade 0.1 至 1.0 是两条独立发版线。
- 运行命令、端口约定、数据库初始化、迁移、测试和 E2E 均暂未配置。

## 运行方式

暂未配置。项目尚未提供可执行程序、安装包、启动脚本或部署脚本。

## 文档索引

- [研发与多智能体协作规范](AGENTS.md)
- [领域术语与命名词典](GLOSSARY.md)
- [架构决策记录](docs/adr/README.md)
- [首批 OS/CPU 清单与资源测量基线（Issue #11）](docs/architecture/target-os-cpu-resource-baseline.md)
- [需求清单（按交付顺序 / 按功能点）](docs/requirements/README.md)
- [历史否决范围与非目标](.out-of-scope/README.md)
- [交易系统技术实现方案](交易系统技术实现方案.md)
- [交易策略与产品方案](交易策略与产品方案.md)

命令、端口与 E2E 约定将在对应实现里程碑验收后补充，当前不提供不存在的运行示例。
