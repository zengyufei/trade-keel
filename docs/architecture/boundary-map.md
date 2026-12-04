# 双产品边界图（草案）

> 关联：REQ-M0-01、ADR-0001、ADR-0002、ADR-0003、OOS-005、OOS-012、REQ-G-07
> 状态：草案。本文只描述**逻辑边界与调用方向**，不规定连接形态（见第 5 节，Q4 未决）。

## 1. 三分标注

| 标注 | 本文件中的内容 |
| :--- | :--- |
| **已确认** | 两个部署单元各自独立构建/发布/部署（ADR-0003）；Kline 为 Go 单二进制 + PostgreSQL（ADR-0001、0002）；两产品只经版本化行情契约协作（ADR-0003、REQ-G-02）；交易端不直连 K 线数据库、不直连 OKX 策略 K 线（OOS-005）；数据库与代理端口不对公网暴露（OOS-012）；桌面仅 macOS 首发，Windows 不在范围（REQ-G-07、OOS-001）；不使用 Redis（OOS-002）；多 worker 不是 Trade 1.0 前置（OOS-006） |
| **待验证假设** | 桌面端采用 Electron + TypeScript/Node（ADR-0004 仍为 `Proposed`，M0-S2 样机未运行）；行情 WebSocket 的实际推送延迟与心跳行为（技术方案 §3.5 要求在联调期校准）；macOS 的 CPU 清单（Intel 是否纳入）待 #11 / REQ-M0-06 的资源基线确认 |
| **待 owner 决定** | Q4 部署形态：同机 / 可信私网 / 公网 TLS（第 5 节只列选项与代价，不给默认值） |

## 2. 边界图

图中实线为允许的调用方向，虚线为待决连接形态。图仅供阅读，**权威描述是第 3 节表格**。

```mermaid
flowchart LR
    OKXREST["OKX REST（行情）"]
    OKXWS["OKX WebSocket（行情）"]
    OKXTRADE["OKX 交易 / 账户 API"]

    subgraph KL["部署单元 A：Kline 服务"]
        COL["采集器 / 回补任务"]
        REST["REST /api/v1/klines"]
        WS["WS /api/v1/stream"]
        JOBS["任务与调度"]
        PG[("PostgreSQL\n仅 Kline 可写")]
    end

    subgraph TR["部署单元 B：Trade 桌面端（macOS）"]
        STRAT["策略 A/B · 人工交易 · 本地风控 · 对账"]
        SQL[("本地 SQLite\n仅 Trade 可写")]
    end

    OKXREST -->|"采集（Kline 凭证）"| COL
    OKXWS -->|"订阅（Kline 凭证）"| COL
    COL --> PG
    PG --> REST
    PG --> WS
    JOBS --> COL
    REST -->|"行情契约 kline.contract/v1"| STRAT
    WS -->|"行情契约 kline.contract/v1"| STRAT
    STRAT -->|"本机订单/仓位"| SQL
    STRAT -->|"下单 / 查单 / 对账（Trade 凭证）"| OKXTRADE

    Q4["Q4 连接形态未决：同机 / 可信私网 / 公网 TLS"]
    REST -.-> Q4
    WS -.-> Q4
```

## 3. 边界表（权威）

| 边 | 方向 | 协议 / 载体 | 数据责任 | 是否允许 | 依据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| OKX REST/WS → Kline 采集器 | 入 | HTTPS / WSS | K 线原始行情；Kline 独占采集 | 允许 | ADR-0001、技术方案 §3.1 |
| Kline 采集器 → PostgreSQL | 写 | SQL | K 线、任务、缺失区间；**仅 Kline 进程写** | 允许 | ADR-0002 |
| PostgreSQL → Kline REST/WS | 读 | 进程内 | 只读投影 | 允许 | ADR-0002 |
| Kline REST/WS → Trade 桌面 | 出 | 行情契约 `kline.contract/v1`（HTTP + WS） | 只输出契约字段，不输出库表结构 | 允许，唯一行情来源 | ADR-0003、REQ-G-02 |
| 外部行情消费者 → Kline | 入 | 同上 | 按契约查询/订阅 | 允许（只读） | ADR-0003 |
| Trade 桌面 → OKX 交易/账户 API | 出 | HTTPS / WSS | 下单、查单、持仓、对账；**不含策略 K 线** | 允许 | 技术方案 §4.3 |
| Trade 桌面 → 本地 SQLite | 读写 | 进程内 | 本机订单/仓位/账本；**仅 Trade 进程读写** | 允许 | 技术方案 §4.1、§4.2 |
| Trade 桌面 → Kline 数据库 | — | 任何直连 | — | **禁止** | OOS-005、REQ-M0-01 验收 |
| Trade 桌面 → OKX 策略 K 线 | — | 任何直连 | — | **禁止** | OOS-005 |
| 公网 → Kline 数据库 / 代理端口 | 入 | — | — | **禁止** | OOS-012 |
| Kline ↔ Trade 共享进程、共享工作目录、共享数据库实例 | — | — | — | **禁止**（两部署单元独立） | ADR-0003 |

补充约束：

- 两个部署单元**各自构建、各自发版、各自回滚**；不因一方发版要求另一方同版本发布（ADR-0003）。
- 契约版本不兼容时，Trade 端不得退化为直连数据库或直连 OKX 取数（OOS-005），只能拒绝依赖该数据开新仓（REQ-G-02，见 `market-data-contract-v0.1.md` 第 3 节）。
- 凭证隔离：Kline 只持有行情凭证，交易凭证留在 Trade 端本机受限 `.env`（REQ-G-03、技术方案 §5）。

## 4. 平台范围

| 平台 | 桌面端 | Kline 服务 | 依据 |
| :--- | :--- | :--- | :--- |
| macOS（Apple Silicon 优先；Intel 待 #11 确认） | 首发目标 | 可作为单点替代运行 | REQ-G-07、REQ-M0-06 |
| Linux x86_64 | 不在桌面端范围 | 优先部署目标 | REQ-G-07 |
| Windows | **不在范围**，无兼容性承诺 | 不提供目标产物 | REQ-G-07、OOS-001 |

## 5. Q4 部署形态（待 owner 决定）

| 选项 | 说明 | 代价 / 风险 |
| :--- | :--- | :--- |
| 同机部署 | Kline 与 Trade 桌面跑在同一台 macOS 机器，走 `127.0.0.1` | 单机故障即双失；不适合长期采集 |
| 可信私网 | Kline 在 Linux 服务器，桌面经私网 / VPN 访问 | 需维护网络与访问控制；桌面离线时无行情 |
| 公网 TLS | Kline 暴露 HTTPS/WSS 到公网，证书 + 鉴权 | 攻击面最大；需限流、鉴权与审计；与 OOS-012 的“端口不暴露公网”边界需要 owner 明确例外 |

本文不给默认值、不写端口号、不写证书方案。选择结果确定后，另立 ADR 记录，并回填本节。
