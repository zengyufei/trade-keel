# GLOSSARY.md — 领域术语与命名词典

> **维护权限**：仅 `ArchBot` 可修改本文件（经独立 Worktree 提交）。`PMBot` 在 Issue Brief 中提议新术语；`FrontendBot`、`BackendBot`、`ReviewBot`、`QABot` 严格只读并遵守。

## Bot 使用规则

1. **统一语言**：前后端代码标识、API 路径、JSON 字段、数据库表/列与测试断言必须严格使用下表定义的「英文代码标识」，严禁自行发明近义词。
2. **冲突处理**：若 Issue 描述与本词典冲突，研发 Bot 必须暂停编码并在群组 `@ArchBot` 或 `@PMBot` 确认，严禁私自改名。

---

## 1. 核心业务实体与术语

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 行情契约 | `kline_contract` | Kline 服务与 Trade 桌面端之间唯一的行情交互面，含 REST 查询与 WebSocket 订阅；不含库表结构、不含内部任务细节 | 行情接口、数据同步协议、Kline API | ADR-0003、ADR-0005、`docs/architecture/market-data-contract-v0.1.md` |
| 契约版本 | `contract_version` | 契约的主版本标识，字面量形如 `kline.contract/v1`；只有主版本参与兼容判断 | api_version、schema_version | REQ-G-02、ADR-0005 |
| K 线 | `candle` | 一根周期内的 OHLCV 记录，由 `candle_key` 唯一确定；未收盘与已收盘是同一根的两个状态 | bar、KLine 记录、行情行 | 技术方案 §3.4、ADR-0005 |
| K 线唯一键 | `candle_key` | 四元组 `(exchange, instId, bar, open_time)`，全系统唯一的去重与覆盖依据 | 主键、复合键、instId+time | 技术方案 §3.4、REQ-K2-04 |
| 周期 | `bar` | K 线时间粒度字面量，首版仅 `5m`、`1h`、`4h`、`1d`，全部小写并按 UTC 对齐 | interval、timeframe、period | 产品方案 §3.1 |
| 开盘时间 | `open_time` | 周期起点，含；RFC3339 UTC，以 `Z` 结尾 | start_time、bar_time、timestamp | 技术方案 §3.4 |
| 收盘时间 | `close_time` | 周期终点，不含；必须等于 `open_time + bar 时长`，是可校验派生量，不作为第二时间源 | end_time、close_at | ADR-0005 |
| 收盘状态 | `candle_state` | 一根 K 线是否已定稿：`provisional` 为未收盘更新，`closed` 为已确认收盘 | is_closed、finished、confirmed | 产品方案 §3.1、ADR-0005 |
| 修订号 | `revision` | 同一 `candle_key` 内的版本序号，从 1 开始严格递增；用于区分「交易所修订」与「新增 K 线」 | version、seq、update_count | ADR-0005 |
| 数据年龄 | `data_age` | `now − 最新已收盘 K 线应到达时刻` 的毫秒数，非负整数；判延迟与 stale 的依据 | lag、delay | 技术方案 §3.5 |
| 数据健康度 | `data_health` | 数据服务状态：`healthy`、`delayed`（10 秒未入库）、`stale`（30 秒）、`unavailable` | status、healthz、alive | 技术方案 §3.5 |
| 健康检查命令 | `health` | K1 CLI 子命令名：报告「进程就绪 / 配置有效 / 各外部依赖状态」三类，不监听端口；与 `data_health` 的四态语义无关，不得混用 | status、healthz、alive、data_health | ADR-0007、REQ-K1-01 |
| 覆盖比例 | `coverage_ratio` | 请求区间内实际有数据的时长占比，缺失时小于 1，并给出缺失区间 | completeness、fill_rate | 技术方案 §3.4、REQ-K2-03 |
| 断线补齐 | `gap_fill` | 断线恢复时先用 REST 拉 `[最后确认的 open_time, now)`，再带游标恢复订阅的顺序 | backfill、replay、补数 | 技术方案 §3.4 |
| 未解决缺口段数 | `unresolved_gaps` | 某 `(instId, bar)` 仍未补齐的真实数据缺口**段数**（不是根数）；未收盘尾部不计，判定基准是最新已收盘 K 线的收盘时刻 | 缺口根数、`gap_count`、`missing_bars` | #33、行情契约 §9.3、§9.4 |
| 游标 | `seq` | 按 `(instId, bar)` 单调递增的事件序号，用于续订与去重 | offset、cursor_id、last_id | REQ-K2-04 |
| 回补游标 | `backfill_cursor` | K1 持久化的「最后确认的 `open_time`」，按 `(instId, bar, task)` 记录回补进度；是时间点，不是事件序号 | `seq`、offset、cursor_id、last_id | ADR-0002、REQ-K1-02、#15 |
| 采集任务 | `collect_task` | K1 单 worker 的采集任务记录：幂等键、状态、重试与优先级；同一幂等键唯一，重复提交返回既有行（含终态），不新建 | job、worker_task | ADR-0002、REQ-K1-02、#15 |
| 部署单元 | `deployment_unit` | 可独立构建、独立发版、独立部署、独立回滚的最小运行体；本项目有两个：Kline 服务、Trade 桌面端 | 服务、进程、容器 | ADR-0003 |

> **数据库列名映射**：配置、JSON、API 与契约使用 `instId`；数据库列统一 snake_case，`inst_id` ↔ `instId` 一一映射，`candle_key` 在库内为 `(exchange, inst_id, bar, open_time)`。实现与测试断言按库内列名。

---

## 2. 关键状态机与枚举值

> 明确枚举字面量与合法流转方向，防止前后端写死不同字符串。

| 所属实体 | 字段名 | 枚举值（代码字面量） | 业务含义与允许的下一状态 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| `candle` | `state` | `provisional` \| `closed` | `provisional → closed` 允许；`closed → closed` 仅在同一 `candle_key` 且 `revision` 更大时允许（交易所修订）；`closed → provisional` 禁止 | ADR-0005 |
| `candle` | `bar` | `5m` \| `1h` \| `4h` \| `1d` | 周期字面量，全小写；`1d` 在 00:00 UTC 收盘；其它取值（含 `1H`、`1D`）一律 `unsupported_bar` | 产品方案 §3.1、REQ-M0-01 |
| `query` | `category` | `SPOT` \| `SWAP` | 产品类别；现货与永续不互相驱动订单或 K 线 | 产品方案 §3.1.1 |
| `freshness` | `health` | `healthy` \| `delayed` \| `stale` \| `unavailable` | `delayed`：该 K 线不得用于信号计算、不得据此开依赖该 K 线的新仓（缺任一必需收盘数据先等）；`stale`/`unavailable`：暂停依赖该数据的新开仓；恢复需数据补齐且服务状态正常 | 技术方案 §3.5、产品方案 §3.1 |
| `backfill` | `state` | `idle` \| `running` \| `scheduled` \| `failed` | 回补任务状态；`failed` 需转为高优先级修复任务并对外报告缺口 | 技术方案 §3.4、§3.5 |
| `collect_task` | `state` | `pending` \| `running` \| `succeeded` \| `failed` \| `cancelled` | `pending → running`；`running → succeeded`/`failed`；`pending`/`failed` 可重试回 `running`；`succeeded` 与 `cancelled` 为终态 | ADR-0002、REQ-K1-02、#15 |
| 订阅事件 | `type` | `kline.update` \| `kline.closed` \| `service.status` \| `heartbeat` | `kline.update` 只带 `provisional`；`kline.closed` 只带 `closed`；`service.status` 带健康度变化；`heartbeat` 仅维持连接 | 技术方案 §3.4、REQ-K2-04 |

---

## 3. 角色与权限标识

| 角色名称 | 权限代码标识 | 核心权限边界 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- |
| — | — | 当前代码库暂无显式定义，后续随业务迭代由 ArchBot 补充 | Issue #1 |

---

## 4. 代理与网络验证术语

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| OKX 出站代理 | `okx_proxy` | K 线服务与桌面端访问 OKX REST/WebSocket 时使用的代理配置键；只表达代理地址与类型，不表示已连通 | okxProxy、exchange_proxy | 技术方案 §5、#10 |
| K 线服务出站代理 | `kline_service_proxy` | 桌面端访问远端 K 线服务 REST/WebSocket 时使用的独立代理配置键，与 `okx_proxy` 分别配置、分别验证 | service_proxy、remote_proxy | 技术方案 §5、#10 |
| 代理类型 | `proxy_type` | 仅 `http`、`https`、`socks5` 三种字面量的枚举 | scheme、protocol、proxy_kind | #10 |
| 代理链路 | `proxy_link` | 一条独立出站路径，取值为 `okx` 或 `kline_service`；一条链路通过不代表另一条 | proxy_path、route | #10 |
| 代理 fail-closed | `proxy_fail_closed` | 显式启用代理后，代理不可达、认证失败或连接中断即失败，禁止回退直连的行为约束 | failover、fallback | 技术方案 §5/§7、REQ-M0-05 |
| 静默直连 | `proxy_bypass` | 代理已显式启用却绕过代理直连的被禁止行为；判定以受控端点与代理两侧请求计数为准 | bypass、fallback direct | #10 |
| 受控测试端点 | `controlled_test_endpoint` | 本票自建、可重复、可记录请求的 HTTP/HTTPS/WebSocket 测试服务，不访问第三方 | mock server、echo | #10 |
| 测试代理 | `test_proxy` | 本票自建、支持三种协议、认证与故障注入的代理，仅用于验证 | fake proxy、本地代理 | #10 |
| 测试认证标记 | `proxy_auth_canary` | 只用于证明认证值未泄露的唯一测试字符串；真实凭证不得使用 | test password、dummy token | #10 |

---

## 5. 桌面端宿主术语

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 桌面宿主 | `desktop_host` | Electron 主进程内的服务宿主，负责启动/停止各 `host_service` 并维护其状态；首版默认主进程内，不引入独立守护进程 | backend、daemon、sidecar | ADR-0008、#14 |
| 宿主服务 | `host_service` | 由 `desktop_host` 管理的可启动服务单元（如 K 线服务客户端、代理、状态查询/存储适配器），有独立 `service_state` | module、plugin、worker | ADR-0008、#14 |
| 服务状态 | `service_state` | 单个宿主服务的状态：`starting` \| `ready` \| `failed` \| `skipped` \| `stopped`；`skipped` 表示因依赖失败而隔离启动。UI 逐模块显示，同时保留顶层 `host_state`，不得用 `service_state` 合成单一全局状态 | status、health、ready | ADR-0008、#14 |
| 宿主状态 | `host_state` | 顶层宿主状态：`starting` \| `ready` \| `degraded` \| `not_ready` \| `stopping` \| `stopped`；`not_ready` 表示必需服务失败、宿主未就绪 | overall status、app health | ADR-0008、#14 |
| 登录启动 | `launch_at_login` | 用户级开关，默认关闭；开启后登录时静默启动到 Dock，不自动弹主窗口；唯一例外是启动后 `host_state=not_ready`（见 ADR-0008） | autostart、startup、boot | ADR-0008、#14 |
| 显式退出 | `explicit_quit` | 用户主动退出应用的唯一动作，结束宿主与窗口；关闭窗口不等于退出 | close、terminate、kill | ADR-0008、#14 |

---

## 6. 桌面端 IPC 术语

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 渲染进程 | `renderer` | Electron 窗口中运行 UI 的进程；**不可信边界**，不持有凭证、文件句柄或 Node API，只能调用 `ipc_channel` 白名单 | render process、web process、前端进程 | ADR-0008 §3、ADR-0009 |
| IPC 通道 | `ipc_channel` | 主进程与 `renderer` 之间的一条具名消息通道，含方向与参数/返回类型；不在 `ipc_manifest` 中的通道一律不存在 | channel、event、message | ADR-0009、`docs/architecture/desktop-ipc-contract.md` |
| IPC 清单 | `ipc_manifest` | 通道名、方向、参数 schema 与返回类型的唯一事实源（`apps/desktop/src/main/ipc-manifest.ts`）；`host-ipc.ts`、preload 与测试都从这里派生 | route table、channel list | ADR-0009 |
| IPC 错误码 | `ipc_error_code` | 跨 IPC 的稳定错误码，仅 `ipc_forbidden`（sender/来源被拒）、`ipc_bad_args`（参数不合法）、`ipc_internal`（宿主内部错误）；不得按调用泄露细节 | error message、status | ADR-0009 |
| 合成标记 | `synthetic_secret_marker` | 只用于验证脱敏链路的测试字符串，不是真实凭证；证据必须证明它不出现在快照、错误、日志或 UI | 测试专用字符串、dummy secret | REQ-G-03、ADR-0009 |

---

## 7. 策略 A 执行术语

> **唯一事实源**：`docs/architecture/t2-execution-contract.md` §7.3、§9.3 与 §10.4。本表只固定代码标识与禁止混用的近义词，公式以契约正文为准。

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 每单位标的的计划亏损 | `R_trade` | 全部入场回报对账完成后锁定一次的计划亏损（每单位标的口径）：含价差、入场费分摊、预计平仓吃单费（按止损价 `S` 估）、止损滑点缓冲与永续资金费缓冲；`P` 取实际成交均价而非 `P_plan`，`S` 取按 tick 向不利方向取整后的初始止损价；只用于成交后的 `+nR` 与扣费保本价判定，下单位数仍按 `P_plan` 估算；+nR 评估用的平仓费按候选报价 `X` 估，与本行不是同一口径 | 计划风险、名义 1R、初始风险金额；产品方案 §3.1.1/§3.1.2 的 `R_trade` 为**持仓级**口径，除以 `Q0` 才是本表口径，两者不得混用 | #148、契约 §7.3 |
| 单位标的净收益 | `net_gain_per_unit` | 逐报价评估得到的扣费后收益：方向 × (报价 − 实际成交均价) − 入场费分摊 − 预计平仓吃单费 − 资金费缓冲；`+nR` 判定以它与 `n × R_trade` 比较，不反解价位 | 毛价差、名义浮盈、账面收益 | #148、契约 §7.3 |
| 扣费保本价 | `fee_breakeven_price` | 同一净收益公式在 `n=0` 的解（净收益为 0 的报价），按 tick 取整、只收紧不放宽；不再使用 `entry × (1 ± 2×fee)` 的简化式 | 保本价、零成本价、盈亏平衡价 | #148、契约 §7.3 |
| 到期继续扫描 | `expired_rescan` | setup 在 `t0` 后第 13 根 5m 未触发即到期结束：原因码 `setup_expired`，落在回放输出的 `rejection_reason` 与 `rule_trace` 的 `expired:<bar>` 上；不写 `order_intents` 行、不写任何 intent 状态，也不占用 §9.2 执行组的 `intent_expired`（该码只表示 §6 的 30 秒提交超时）；到期结束的是该 setup 不是本轮扫描，后续新的 1h 收盘可形成新 setup，一轮回放最多产生一次自动入场机会 | 过期终止、重开一轮、回测重启 | #148、契约 §9.2、§10.4 |
| 过程追踪 | `rule_trace` | 策略 A 扫描与结算的过程留痕，落在回放输出 `ReplayOutput.rule_trace`（`readonly string[]`，元素形如 `<动词>:<参数>`，如 `expired:<bar>`、`signal:<trigger_close_time>`、`submit:<submit_time>`）；**不是** SQLite 表（§8 表数量固定），**不是** §9.2 领域码，不得写入 `reason_code` | 审计事件、领域码、拒绝原因、拒绝码、reason_code | #148、契约 §9.3 |

---

## 8. 交易 IPC 与持仓展示术语

> **唯一事实源**：`docs/architecture/desktop-ipc-contract.md` §10、`docs/architecture/t2-execution-contract.md` §12。本表只固定代码标识与展示文案，不复制字段表。

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 交易快照 | `trade_snapshot` | 当前交易会话的只读快照：模式/账户/持仓/委托/预算/停机状态；只在主进程组装，经 IPC 白名单传给渲染进程 | 账户快照、持仓列表、host:snapshot | #30、契约 §12、desktop-ipc-contract §10.2 |
| 交易会话命名空间 | `trade_scope` | 当前模式与逻辑账户 `(mode, account_id)`；由主进程持有，渲染进程传值只做一致性校验 | 会话、workspace、user | 契约 §3、§12、#30 |
| 手动模拟持仓来源 | `manual_sandbox` | 沙盘本地模拟台账成交产生的持仓展示来源；必须由本地台账登记推导，不能只靠库内 `ownership` 二值猜测 | 手动仓、外部仓位、策略成交 | #30、契约 §12.1 |
| 策略归属未知 | `unknown_strategy_attribution` | 持仓无法确认是哪条策略下的单：`strategy_known=false` 且 `strategy_label` 为固定文案「归属未知（未标注策略）」 | 无策略、空归属、默认策略 | #30、REQ-T2-18 |
| 保护状态三态 | `protection_status` | 持仓展示的保护状态：`confirmed`（交易所已确认）、`local_only`（仅本机在线有效）、`unknown`（未知或未受保护）；`unknown` 不得显示为已确认安全 | protected、safe、已保护 | #30、REQ-T2-18、契约 §7.1 |
| 本地模拟执行入口 | `sandbox_local_execution` | 只在 `sandbox` 模式存在；`demo`/`live` 只有只读展示，不产生任何交易所写请求 | 虚拟盘已接入、实盘已接入、演示下单 | #30、REQ-T2-02/19 |

---

## 9. 资金与预算术语

> 字段映射见 `docs/architecture/t2-execution-contract.md` §4.1。

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 当前资金基数 | `capital_base` | 当前作用域的 `T`，按初始本金、已实现盈亏及入出金计算 | `budget_base`、`initial_capital`、`available_balance` | #31、执行契约 §4 |
| 日内与波段占用 | `day_occupied` / `swing_occupied` | 各桶由订单和持仓占用的资金，已成交部分从订单转入持仓时计一次 | `reserved`、`reserved_margin`、桶余量 | #31、执行契约 §4 |
| 账户可用余额 | `available_balance` | 当前作用域可用于下单的账户余额，与各桶剩余额度分别检查 | `available`、`day_remaining`、`swing_remaining` | #31、执行契约 §4 |
| 停机标记 | `halt_flags` | 账户风险停机状态的规范字符串：`none` 或按固定顺序逗号连接的 `daily_stop`、`weekly_stop`、`drawdown_stop` 非空子集；各停机锁独立保留与解除，具体规则见执行契约 §5 | halt_reason、无序/重复的停机码字符串 | #34、执行契约 §5 |
| 产品授权 | `instrument_authorization` | 某交易作用域对一个基础币和一个产品类别（`spot` / `perp`）新增风险的明确许可；未授权不代表禁止管理已有风险 | 币种白名单、交易品种、产品开关 | #35、执行契约 §8.1 |

---

## 10. 实盘只读健康术语

> **唯一事实源**：`docs/architecture/desktop-ipc-contract.md` §10.7（`live:health` 通道与视图白名单）与 #66 的实现契约（v1 + R2…R11）。本表只固定代码标识与口径，不写实现细节。

| 中文术语 | 英文代码标识（唯一准绳） | 精确业务定义 | 禁止混用的近义词 | 来源（Issue / ADR） |
| :--- | :--- | :--- | :--- | :--- |
| 实盘健康等级 | `LiveHealthLevel`（视图字段 `level`） | 实盘只读健康结论的三态：`healthy`（一致且新鲜）、`degraded`（存在部分未知项）、`unknown`（连接/新鲜度/一致性/完整性任一无法确认）；`unknown` **不得**被表述为健康 | 健康状态、ok、状态码 | #66、REQ-T7-03、IPC 契约 §10.7 |
| 绿色安全 | `green_safety_allowed` | 是否允许显示绿色「安全」的唯一真值（布尔）：缺少成功对账结果或等级非 `healthy` 时一律为假；渲染层不得自行推断 | safe、安全状态、是否可交易 | #66、REQ-T7-03 |
| 最后成功对账时间 | `last_successful_reconcile_at` | 最近一次成功对账的时刻（ISO 8601 UTC），从未成功过为 `null`；**只代表本次运行内**——不落库、进程重启后不可知，界面须写「本次运行内」口径 | 最后心跳时间、上次同步时间、历史对账时间 | #66、REQ-T7-03 |
| 是否有成功对账结果 | `has_reconcile_result` | 本次运行内是否至少发生过一次成功对账（布尔）；为假时不得显示绿色「安全」 | 是否已对账、对账标志 | #66、REQ-T7-03 |
| 健康告警分类 | `LiveHealthAlertView.category` | 告警的四类归属：`connection`（连接类）、`freshness`（新鲜度类）、`consistency`（一致性类）、`completeness`（完整性类）；每条告警须含时刻 | 告警类型、错误类型、reason_code | #66、IPC 契约 §10.7 |
| 健康数据来源 | `data_source` | 健康数据的来源标记：`synthetic`（本地合成 provider，不联网、不读凭证）或 `adapter`（真实只读交易适配器）；界面必须标注来源，**合成来源下的绿色只代表该来源链路自身健康**，不得表述为真实账户安全 | 数据源类型、provider 名称、实盘标志 | #66、REQ-T7-03 |
| 账户掩码 | `account_masked` | 账户标识的掩码形态（`acct_` 前缀 + 掩码体）：短标识全掩码，**永不返回明文**，也不得作为可关联主键 | 账户号、账号、account_id | #66、REQ-G-03 |
