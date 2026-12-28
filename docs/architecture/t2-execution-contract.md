# T2 交易执行契约（已确认）

> 关联：REQ-T2-01～T2-19、REQ-G-04、REQ-G-05、ADR-0008、ADR-0009
> 来源：`交易策略与产品方案.md` §2.1、§2.5、§3.1.1–3.1.4、§3.3、§5.1（原文为准）；本文只做实现口径冻结，不改写产品规则。
> 状态：**已确认**。#20 起的所有 T2 票按本文实现；与本文冲突时先停下报 ArchBot，不得各自发明。

## 1. 目录与归属

- T2 领域代码：`apps/desktop/src/trade/`，纯 TypeScript，**不得 import Electron / Node API**，可无窗口单测。
- UI：`apps/desktop/src/renderer/`；IPC 扩展按 ADR-0009 的 manifest 机制（第 12 节）。
- `apps/desktop/` 仍归 FrontendBot；不新开进程、不新开服务、不改产品根目录。
- SQLite 只在主进程打开；渲染进程只能经 IPC 读快照/提交意图。

## 2. 数值与取整

- **禁止浮点**：价格、数量、金额、费率统一用定点 `Decimal`（内部整数 + scale，JSON/SQLite 用字符串）。`number` 只用于序号、计数、时间戳。
- 标度：价格 8 位小数、数量 8 位小数、金额 8 位小数、费率 8 位小数；比较一律用 Decimal。
- 数量向 **下** 取交易单位（`floor(qty / lot) * lot`）；价格按 tick 取整：
  - 买入限价 `C × 1.001` **向下**取 tick；卖开限价 `C × 0.999` **向上**取 tick；
  - 止损按 tick 向风险更不利方向取整：多头向下、空头向上；
  - 压力目标向上取 tick。
- 止损距离校验用取整后的止损 `S` 与 `P_plan`：`abs(P_plan - S) / P_plan <= 1%`；超限直接弃单，不缩量、不缩窄止损。
- 交易单位/最小量/合约面值不可核实时不发单。

## 3. 模式与命名空间

| 模式 | 取值 | 凭证 | 执行 |
| :--- | :--- | :--- | :--- |
| 实盘行情沙盘 | `sandbox` | 无交易密钥 | 本地模拟撮合 |
| OKX 虚拟盘 | `demo` | 本机 `.env`（模拟盘） | OKX 模拟环境 |
| OKX 实盘 | `live` | 本机 `.env`（实盘） | OKX 真实下单 |

- 所有持久化实体、意图 ID、审计事件都必须带 `(mode, account_id)`；跨模式读写一律拒绝。
- `account_id` 是逻辑标识，不得是 API key、UID 明文或路径。
- 意图 ID 生成：`intent_<mode>_<account_id>_<ulid>`；重复提交同一 `client_intent_id` 返回既有意图，不新建。
- 首版只有 `sandbox` 可执行；`demo`/`live` 只允许用禁用连接状态与合成数据验证隔离，不宣称已接入。

## 4. 资金基数 T 与预算

- `T0` 按模式确定：`live`/`demo` 取交易所账户余额快照（统一折算 USDT）；`sandbox` 才使用默认 `1000 USDT` 的可配置模拟本金。
- `T = T0 + 已实现盈亏 + 入金 − 出金`。未实现盈亏不改变 `T`。
- 底牌比例 `r ∈ [0, 0.329]`，基础权重固定 `35.7 : 31.4`。预算和底牌以 `max(0, T)` 为可分配本金。
  - `day_budget = (1 - r) × max(0, T) × 35.7 / 67.1`
  - `swing_budget = (1 - r) × max(0, T) × 31.4 / 67.1`
  - `reserve_amount = r × max(0, T)`
- 字段命名见 §4.1。日内与波段预算不互借，底牌不进入自动交易。

### 4.1 预算字段与 SQLite 列

| 语义 | 领域字段（IPC 有该值时同名） | `risk_state` 列 |
| :--- | :--- | :--- |
| 初始本金 `T0` | `initial_capital` | `base_equity` |
| 当前资金基数 `T` | `capital_base` | `total_equity` |
| 两桶预算基数 | `day_budget` / `swing_budget` | 派生 |
| 两桶占用（未成交订单与已成交持仓） | `day_occupied` / `swing_occupied` | `day_reserved` / `swing_reserved` |
| 两桶占用合计 | `total_occupied` | 派生 |
| 两桶余量（见 §4.2） | `day_remaining` / `swing_remaining` | 派生 |
| 账户可用余额 | `available_balance` | 无，由当前模式的余额来源提供 |

- 领域接口和 IPC 采用表中的字段名，SQLite 读写层负责列名映射。IPC 与审计摘要的 `capital_base` 表示 `T` 的十进制字符串，领域模型中的 `CapitalBase.total` 对应同一金额。
- 准入同时检查对应桶余量和 `available_balance`。一笔资金从订单占用转为持仓占用时，只计入一次。快照里的 `reserved_margin` 仅展示持仓保证金合计。

### 4.2 资金耗尽与预算重算

- 已入账的资金变动均须更新 `T`。账本保留资金变动，`risk_state.total_equity` 保留真实的 `T`，包括零和负值。
- `T > 0` 时，各桶余量等于该桶预算减该桶占用。`T ≤ 0` 时，两桶预算、两桶余量、底牌和沙盘本地计算的可用余额均为零，既有订单和持仓占用照常记录。
- `T ≤ 0` 时拒绝开仓、加仓等新增风险，返回 `risk_insufficient_balance`。准入仅使用已核对当前账本的预算结果。账本未对清或重算未成功时暂停新增风险，已有风险继续按 §5 管理。

## 5. 账户风险 E 与停机

- `E = max(0, min(day_budget + swing_budget, equity_ex_unrealized))`；`equity_ex_unrealized = T`（本文口径）。
- 单笔计划风险：默认 `0.5% × E`，硬上限 `1% × E`；杠杆不改变风险额度。
- 现有持仓 + 未成交入场单的合计止损风险 ≤ `1.5% × E`；手动/外部可归属仓位一并计入。
- `R` = 启用自动交易时锁定的单笔计划风险金额（USDT），在本次启用周期内不变。
- 停机阈值（先到先锁，`Asia/Shanghai` 日/周：日 00:00、周一 00:00 起算）：
  - 日亏损 ≥ `1.5% × 日初 E` 或 `3R` → 锁定新开仓；**跨日不自动解锁**，解除条件见 §5.1；
  - 周亏损 ≥ `3% × 周初 E` 或 `6R` → 锁定至人工复核；
  - 资金高水位回撤 ≥ `5%` → 硬停机，两策略新开仓暂停，人工复核后重新启用。
- 亏损统计含已实现 + 浮动净损益、手续费、资金费；外部入/出金单独记账，不算盈亏。
- 停机动作：撤销未成交入场单，保留保护单，继续管理已有持仓；平仓、减仓、撤单可用。
- `halt_flags` 是规范字符串：无锁定时为 `none`；一个或多个活动锁定时为去重后的码，以逗号连接，并按固定顺序 `daily_stop,weekly_stop,drawdown_stop` 排列。合法单项为 `daily_stop`、`weekly_stop`、`drawdown_stop`，合法组合为这些单项的非空子集；禁止空格、重复项、未知项及数组序列化。日、周、回撤锁各自按本节解锁规则独立保留，不得用单一最高级别覆盖其它活动锁定。
- `risk_state.halt_flags` 读入边界必须统一归一化：`NULL`、空串 `''`、`'0'` 与 `'[]'` 是已知旧夹具/旧值，映射为 `none`；合法单项或合法逗号组合解析后按固定顺序重新序列化；任何其他非空值均视为状态损坏，fail closed（禁止新增风险并报告一致性问题），不得按 `none` 处理。所有读端（含快照的 `halted` 计算）只能使用归一化后的值，且 `halted` 等价于归一化后不为 `none`。
- 无法归属或无法核对风险的仓位 → `risk_unknown_position`（§9.2），暂停新增风险。
- **恢复对账完成后开仓权限默认关闭**：重启恢复（或任何一次对账闭环）完成并不等于开仓权限恢复；此时新增风险一律被拒，原因码 `risk_trading_disarmed`，直到用户显式 arm。arm 是显式动作，**不自动恢复**；arm 之前只允许平仓、减仓、撤单与保护维护。见 §9.2.2。

### 5.1 停机锁的存储、归一化与实现边界（REQ-T2-06，#34）

- 停机锁的唯一持久化事实是 `risk_state.halt_flags`（§8）。写入端只能写 §5 的规范字符串，不得写数组、空串、`'0'`、`'[]'` 或其它历史占位值；库列保持 `TEXT NOT NULL` 且不依赖数据库默认值。
- **归一化是读端唯一事实源**：任何读取 `risk_state.halt_flags` 并据此判断是否停机或对外展示的代码，必须先归一化再判断，禁止直接比较原始字符串。已知误判处必须随 #34 一并修掉，包括快照里「缺省 `none` + 原始值不等于 `none` 即停机」的写法——它会把库里存过 `''` / `'0'` / `'[]'` 的行判成已停机。
- 归一化必须是 `apps/desktop/src/trade/` 内的单一纯 TypeScript 实现，手动台账、自动执行、恢复对账与快照共用同一函数；不得在各读端各写一份解析。
- 日锁解除必须同时具备两项证据：同一账户已同步并确认交易所状态正常，且用户明确执行 re-arm。周锁和回撤锁必须经人工复核并明确批准解除，记录复核人和复核证据。只解除满足条件且被明确指定的锁；其他锁原样保留。缺少或无法验证任一适用的前置证据时不得解锁。解除停机锁不绕过 §9.2.2 的 arm 闸门。#34 的沙盘验收只使用可验证的模拟证据，不以缺少交易所连接等同于状态正常。
- 停机锁变更及 §5.3 的锚点变更与相应的 `config.change` 审计必须在同一 SQLite 事务内提交或回滚。按 `(mode, account_id)` 和 `request_id` 识别重试，基于事务内读取的当前状态判定变更。重试不得重复应用已提交的变更；未改变状态的请求不得重写状态或追加重复的 `config.change`。
- 审计沿用 §9.1：`entity_type='risk_state'`，`entity_id` 为该作用域标识。`before_state` / `after_state` 记录归一化后的 `halt_flags` 及发生变更的锚点；`payload` 记录足以核对决定的脱敏证据。触发时记录对应的锁、阈值及观测值；解除时记录对应的锁和解除证据；锚点变更时记录相应周期和计算依据。显式 re-arm 和人工复核必须可追溯至对应操作者、时间及请求。触发锁时 `reason_code` 为对应领域码（`risk_daily_stop` / `risk_weekly_stop` / `risk_drawdown_stop`），解除锁或仅变更锚点时为 `null`。被停机拒绝的新增风险请求沿用 `risk.reject` 并记录对应领域码。
- #34 原实现票的写入边界为 `apps/desktop/src/trade/`（E、阈值、停机判定、归一化）、`apps/desktop/src/main/`（快照与准入接线）和 `apps/desktop/test/`。本契约更新由 ArchBot 通过独立文档 PR 发布；在此契约 PR 合并前，#34 实现保持冻结，不与新契约协调或改动。新增 IPC 字段仍须按 §12 走 ADR-0009。契约生效后的实现仍由 #34 按批准口径完成。`E` 由 #34 计算后传入尺寸入口，预算模块只提供 `day_budget` / `swing_budget`。
- 必测断言：固定输入下 `E` 可复算；单笔 `0.5%` / `1%`、合计 `1.5%` 的边界（等于边界允许、超过拒绝）；日 / 周 / 回撤三阈值按 `Asia/Shanghai` 边界触发；跨日不自动解锁；停机后撤销未成交入场、保留保护、减仓 / 平仓 / 撤单仍可用；`''` / `'0'` / `'[]'` / `null` 归一化为 `none`、未知值 fail closed；多锁并存时按固定顺序序列化且各锁独立解除。

### 5.2 StrategyAEntry 与风险准入输入（#34）

- 同一次准入对每个产品使用同一账户与产品快照，即同一 `(mode, account_id, instId)` 的一致观测。标记价格、逐仓持仓的止损风险和包含手续费与资金费的未实现净盈亏必须来自该快照。账户级汇总只纳入同一账户同一评估时点的产品快照，不混用其他账户、产品或时点的数据。
- 每项输入必须记录可追溯的来源、单位、`(mode, account_id, instId)` 归属、观测时间和可验证的新鲜度。派生值须能追溯到计算依据。逐仓止损风险须可核对到具体持仓及其止损依据；亏损统计不得用仅已实现盈亏替代，也不得重复计入账本已计入的手续费与资金费。
- 必需输入缺失、过期、无法归属或口径无法验证时，拒绝新增风险（fail closed）。不得以零、空值或空集合代填。持仓风险无法验证时使用已有的 `risk_unknown_position`（§9.2），不新增领域原因码。外部数据来源和新鲜度参数未指定，仍是接口要求；本节不指定行情提供方、最大数据年龄，也不引入 K2 依赖。

### 5.3 日初与周初锚点（#34）

- `day_anchor` 对应 `Asia/Shanghai` 当日 `00:00:00`，`week_anchor` 对应该时区当周周一 `00:00:00`。两列沿用 §8 的 SQLite `TEXT NOT NULL`。每列存一段无多余空白的 JSON 文本，固定为 `{"period_start":"<RFC3339>","e":"<Decimal>"}`，键顺序为 `period_start`、`e`。
  - `period_start` 使用 `YYYY-MM-DDTHH:mm:ss±HH:MM`，写入该上海边界的本地日期和显式 UTC 偏移，不带小数秒。
  - `e` 为边界时点的 `E`，单位 USDT，按 §2 写非负十进制字符串，固定八位小数，不用指数表示或前导零（整数部分为 `0` 除外）。
  - 示例：`{"period_start":"2026-12-07T00:00:00+08:00","e":"671.00000000"}`。禁止写入实现私有的 `date:E` 编码，读到时按旧值处理。
- 初始化与进入新周期时，使用该账户可核对的周期边界状态，按 §5 的同一公式计算 `E` 并持久化。日界只刷新日锚点；周一日界同时刷新日、周锚点。有效的同周期锚点重启后复用，不随盘中 `E` 改写。跨界刷新不清除任何停机锁，也不改变 arm 权限。
- 无记录、`NULL`、空值、旧版纯金额、`date:E` 或无效格式都不是可信锚点。重启若错过边界，或遇到缺失、过期周期或旧值，须用同一账户现有、可追溯的历史状态或账本证据复算目标边界的 `E`；同一边界和同一证据必须得出同一持久化值。证据不足时不得用当前时刻、盘中 `E` 或零冒充边界锚点，须暂停新增风险并保留既有停机锁。不为重建引入或假定外部数据源。
- 必测断言：同一快照可复算准入结果；缺失、过期、错归属及口径不明的输入均拒绝新增风险；锚点可往返解析，跨日与跨周刷新正确，重启可复用或依据相同证据重建，缺证据不解锁；无有效解除证据时各锁保持，事务失败不留下单边状态或审计，重复请求不产生重复审计。

## 6. 订单意图（intent）状态机

```text
draft → risk_rejected
draft → awaiting_submit → submitted → acknowledged → partially_filled → filled
acknowledged → filled
submitted → filled
submitted | acknowledged → unknown → reconciled_filled | reconciled_canceled | reconciled_partial
awaiting_submit | submitted | acknowledged → cancel_pending → canceled
任何未入场状态 → expired
已入场状态 → position_managed
```

- 一次触发只产生一次自动入场机会；触发收盘到提交必须 `< 30 秒`，超时即 `expired`，不补单。
- 回报未知先查单/查成交，风险继续占用，不发第二笔。
- 一次撮合全成可走 `acknowledged → filled`。提交回报本身确认全成时，可直接走 `submitted → filled`，并保留实际收到的确认回报。两条路径都须查库核对：同作用域、同意图关联的落库订单为 `filled`，且原订单量、订单累计成交量与去重后的落库成交量合计完全一致，才推进到 `filled`。没有发生部分成交时不得补写 `partially_filled`。
- 部分成交只管理已成交量，余量不补；`Q0` 在全部入场回报对账后锁定。
- 部分成交后，只要余量仍可成交或尚未确认终结，就继续保留其风险占用。用原订单量减去已对清的累计成交量，两者采用同一订单单位及十进制精度，差值不再按手数向下取整。按 `原始预留风险 × 未成交量 ÷ 原订单量` 计算余量占用，仅在最终写入时按金额精度向上取整。已对清成交部分转入持仓占用，避免重复计入。证据不足以安全拆分时保留尚未移交的预留，确认余量终结并对清后才释放。
- **「`expired`」只属于 intent 行**：§10.4 的 setup 到期发生在**还没有 intent 之前**（未触发即无 intent），不写 `order_intents`、不产生任何 intent 状态，用独立原因码 `setup_expired`（§9.2）。本节的 `expired` 与 §9.2 的 `intent_expired` **只指「触发收盘到提交 ≥ 30 秒」这一种超时**，两种到期不得互相顶替。

## 7. 订单 / 成交 / 持仓 / 保护 / 退出计划

| 实体 | 状态 | 关键不变量 |
| :--- | :--- | :--- |
| `order` | `new → open → partially_filled → filled`；`open/partially_filled → canceled`；`→ rejected` | 每个 order 关联唯一 intent；`client_order_id` 唯一 |
| `fill` | `recorded`（不可变） | 只追加；成交数量/价格/费用逐笔可复算 |
| `position` | `opening → open → closing → closed`；外部仓位 `external` | 同一 `(mode, account_id, instId)` 只有一条策略持仓；外部仓位单独标记 |
| `protection` | `none → pending → active → triggered`；`pending/active → failed/canceled` | 只有覆盖实际仓量的确认才算 `active`；`confirmation_source` 区分 `exchange`（OKX 回报）与 `sandbox_sim`（本地模拟撮合确认）；只收紧不放宽 |
| `exit_plan` | `draft → active → completed/canceled` | 目标价锁定后不随行情改线；全平意图存在时不再发分批单 |

退出执行顺序（冲突时）：`保护止损/风险退出 → 结构失效或到期全平 → 最终目标全平 → 首次分批 → 止损上移`。有全平意图就不再发分批。

### 7.1 保护单确定性标识与覆盖口径（REQ-T2-09，#40）

- **确定性键**：`protection_id = sha256(mode|account_id|position_id|kind|epoch)[:32]`。同一份成交证据重放必得同一个 id，因此「不重复建保护」靠**确定性键**而不是内存状态；id 由实现内纯 TypeScript 的 SHA-256 计算，不用 `node:crypto`。
- **开仓轮次 `epoch`**：由该持仓 `instId` 的成交按 `filled_at` 升序回放重建——净敞口「从 0 变为非 0」或「跨 0 翻转」各算一轮，从 1 开始，无持仓为 0。**不得**取 `positions.opened_at`（反手翻仓时沿用旧值，区分不出轮次）；成交表是可复算的事实源。
  - 回放范围**按 `instId`**：同账户不同品种互不影响；`ownership='external'` 的持仓不参与策略覆盖判定。
- **覆盖来源**：覆盖数量只来自**已与订单回报对清**的成交（订单存在、状态已离开 `new`/`open`、订单声称成交量 ≥ 该订单已记录成交合计）。未对清的成交不计入覆盖。
- **按 `kind` 分别统计**，是否「受保护」以 **`stop_loss` 口径**判定：`take_profit` / `trailing_stop` 不计入风险覆盖（否则同一笔仓量被重复覆盖）；`trailing_stop` 是止损的细化，`stop_loss` 行缺失即视为未覆盖。
- **只认当前轮次那一行**：只有与当前 `(position, kind, epoch)` 确定性键一致、且 `state='active'` 的那一行计入覆盖；旧轮次遗留的 `active` 行不计入。宁可少算（少算 → 未覆盖 → 拒绝新增风险），不可多算。
- **`ensure` 的数量对齐**：保护数量对齐到已对清成交量（可增可减），但**永不超过**该值；减仓后保护必须跟着减，否则触发 §7.2 规则 3（保护过量）并可能导致多卖。`ensure` **不改已有保护的触发价**——触发价只由 `tighten` 改，且只许收紧。
- **只收紧不放宽**（逐方向不等式）：long 止损只能上移、short 止损只能下移；long 止盈上移、short 止盈下移；trailing 锚点按方向单调，且候选价必须仍在最新成交价的正确一侧（long 锚点低于最新成交价，short 锚点高于最新成交价）。候选被拒时**不写库**，原保护行保持不动。
- **缺口的表达方式**：覆盖缺口用结构化字段 `uncovered_quantity`（**数值**）+ 领域码 `protection_unconfirmed`；不用「拒绝」类码表达缺口。收紧判定用结构化 `decision` 字段表达，不占用领域码拼写。
- **对账输入边界**：`src/trade` 不得 import `src/storage`（§1）。恢复对账访问已打开的本机状态库时，由主进程注入结构端口（如 `TradeSqlPort`）提供 SQL 能力。保护管理与恢复对账**必须共用同一证据读取源**，且该读取**无条数上限**——仓储层 `list*` 有 1000 行硬上限且按时间升序截断最旧记录，会把 `epoch` 算错，导致 `protection_id` 对不上、对账「认不出」管理器刚写的保护行。

### 7.2 未知状态的判定（REQ-T2-15，#40）

**只有下表六条不变量被破坏才记未知**（原因码 `unknown_state_reconcile_required`），其余都是正常中间态，只报告、不标未知：

| # | 触发条件 | 判定依据 |
| :--- | :--- | :--- |
| 1 | 订单声称的成交量没有对应成交 | 逐订单比较：该订单 `filled_quantity` 大于成交表里该订单已记录的数量合计 |
| 2 | 有生效保护但该持仓没有任何成交 | 逐持仓检查：`state='active'` 的保护存在，而该持仓 `instId` 的成交为空 |
| 3 | 保护数量超过持仓数量 | 逐保护比较：`protection.quantity > position.quantity`（过量可能导致多卖） |
| 4 | 状态机滞后于事实 | 逐订单检查两个子条件：①有成交但订单状态仍停在 `new`/`open`；②订单声称成交量落后于该订单已记录成交合计 |
| 5 | 持仓记账恒等式破裂 | 逐持仓把该 `instId` 的成交按时间回放，净敞口必须等于持仓数量 |
| 6 | 账本与成交费用对不上 | 逐作用域比较：`ledger_entries` 里 `entry_type='fee'` 的金额绝对值合计必须等于 `fills.fee_amount` 合计 |

**下列现象属正常中间态，只报告、不标未知**：`new`/`open` 订单尚无成交；订单有未成交余量（部分成交待继续，余量不补）；保护已建但尚未确认生效（`pending`）；该确定性键下还没有保护行；退出计划缺失或未完成（`draft`/`active`）。

- 「有成交无保护」属正常中间态：它表现为**未覆盖数量 > 0**（`protection_unconfirmed`），**不是** `unknown_state_reconcile_required`。
- `exit_plan` 在恢复对账中**只读**：可报告缺口与状态，不得改写退出计划、不实现退出顺序（退出顺序见 §7 末段，属后续票）。
- 三个码不得互相顶替，分工见 §9.2.2。

### 7.3 R_trade、+nR 与扣费保本价（REQ-T2-17，#148）

本节是这三条判定的**唯一事实源**。实现、脚本与回放一律按本节执行，不得另算一套；产品方案与需求说明只引用本节，不复制公式。

产品方案 §3.1.1 用的是**持仓级**口径（`R_trade` 为到初始止损的计划亏损总额，判定时再除以 `Q0`）；本节统一为**每单位标的**口径，两者的换算关系是 `持仓级 R_trade / Q0 = 本节每单位 R_trade`。凡与产品方案措辞不一致之处，以本节为准。

- **两个时点不得混用**：下单位数仍按产品方案 §3.1.1 的 `P_plan`（IOC 最不利入场价）估算；本节锁定的 `R_trade` 只用于**成交后**的 `+nR` 与扣费保本价判定。不得用实际成交均价 `P` 反算下单位数，也不得用持仓级 `R_trade` 直接参与本节的逐报价比较。

- **`R_trade`（每单位标的的计划亏损）**：在**全部入场回报对账完成后**锁定一次，此后不再重算。

  ```text
  R_trade = |P − S| + 入场费分摊 + 预计平仓吃单费(S × taker 费率) + 止损滑点缓冲(0.1% × S) + 永续资金费缓冲
  ```

  - `P` = 实际成交均价（按实际成交价与成交量加权），**不是** `P_plan`；
  - `S` = 按 tick 向风险更不利方向取整后的初始止损价；
  - 费用与缓冲按**实际成交量**分摊；永续按**标的数量**口径，不按张数。
  - 本项按止损价 `S` 估；下文 +nR 逐报价评估里的「预计平仓吃单费按 `X × taker 费率`、不得用 `S` 估算」只约束那一条评估，两处口径不同，不得互相套用。

- **+nR 按「逐报价评估」判定，不反解价位**：对每个候选的可成交方向报价 `X`（多头 `bid`、空头 `ask`）：

  ```text
  净收益(单位标的) = 方向 × (X − P) − 入场费分摊 − 预计平仓吃单费(X) − 资金费缓冲
  ```

  当 `净收益 ≥ n × R_trade` 时判定达成：`n=1` 首次分批，`n=3` 全平。预计平仓吃单费按 `X × taker 费率` 计算，**不得**用 `S` 估算，否则会高估或低估。

- **扣费保本价**是同一公式在 `n=0` 的解（`净收益 = 0` 的那个 `X`），不再使用 `entry × (1 ± 2×fee)` 的简化式；仍按 tick 取整，且**向收紧方向取整**：多头向上、空头向下（取整后在该价位平仓的净收益 ≥ 0）。**不得**沿用初始止损 `roundStopPrice` 的取整方向——那是「向风险不利方向」，对保本价正好是放宽。取整后的价位若落在最新成交价的错误一侧，按 §7.1 拒绝写入、原保护保持不动。

- 同刻多目标仍按 §7 的既有顺序：保护止损/风险退出 → 结构失效或到期全平 → 最终目标全平 → 首次分批 → 止损上移；同根内止损与 `+1R`/`+3R` 目标同时命中、且按该顺序判定为止损先发生时，回放输出的布尔标记 `ReplayOutput.same_bar_stop_first` 置真。该标记是**过程留痕，不是 §9.2 领域码**，不进入原因码表、不写 `reason_code`（见 §9.3、§11）。

- **固定样本（实现 PR 必须带）**
  - A：第一个 `1h` 回撤在第 13 根 `5m` 到期无触发，之后出现新的 `1h` 回撤并有效触发 —— 回放必须命中**第二次**回撤，且第一次 setup 的到期记录仍可查（`rejection_reason='setup_expired'`、`state='ended'`、`rule_trace` 含 `expired:<bar>`）。
  - B：毛价差已达 `1R` 但扣费后净收益 `< 1R` —— 不得触发 `+1R` 减半；只有净收益达到 `1R` 才触发。`+3R` 同理。

## 8. SQLite schema 与迁移

表（全部含 `mode TEXT NOT NULL`、`account_id TEXT NOT NULL`）：

| 表 | 主键 / 唯一键 | 说明 |
| :--- | :--- | :--- |
| `trading_accounts` | `(mode, account_id)` | 模式/账户元数据，不含凭证 |
| `order_intents` | `(mode, account_id, client_intent_id)` | 状态、来源、策略版本、请求关联 |
| `orders` | `(mode, account_id, client_order_id)` | `intent_id` 外键；交易所订单号可空 |
| `fills` | `(mode, account_id, fill_id)` | 不可变成交记录 |
| `positions` | `(mode, account_id, position_id)`；唯一 `(mode, account_id, instId, ownership)`；另对 `ownership='strategy'` 唯一 `(mode, account_id, base_ccy)` | `ownership = strategy \| external`；`base_ccy` 由 instId 推导（现货/永续同基础币互斥，#44） |
| `protections` | `(mode, account_id, protection_id)` | 保护类型、数量、状态、交易所确认 |
| `exit_plans` | `(mode, account_id, exit_plan_id)` | 目标、分批、时限 |
| `ledger_entries` | `(mode, account_id, entry_id)` | 已实现盈亏、费用、资金费、入出金 |
| `audit_events` | `(mode, account_id, event_id)` | 追加写，不更新不删除 |
| `risk_state` | `(mode, account_id)` | `T`、`r`、`day_reserved`/`swing_reserved`、`day_anchor`/`week_anchor`（日初/周初 E，`TEXT NOT NULL`，见 §5.3）、`high_water`、`halt_flags`、`updated_at` |
| `instrument_authorizations` | `(mode, account_id, base_ccy, product)` | 存在行表示该账户授权该基础币的该产品；`product` 仅 `spot` / `perp`。按作用域独立存储，不含策略或交易所凭证 |
| `auto_open_owner` | `(mode, account_id)` | 唯一自动开仓所有者；`owner ∈ none \| strategy_a \| strategy_b`，缺行按 `strategy_a` 解析（#58） |
| `time_gate_config` | `(mode, account_id)` | 时间禁入启用状态；`enabled INTEGER CHECK IN (0, 1)`；缺行按启用解析，只持久化显式变更（#38） |
| `schema_migrations` | `version` | Up/Down 记录、校验和、应用时间 |

- 金额/价格/数量/费率为 `TEXT` 十进制；时间 `TEXT` RFC3339 UTC。
- 所有 Up/Down 迁移在隔离测试库验证，`down` 不静默丢数据；版本未知/迁移失败明确报错，不覆盖旧库。
- 重启恢复：持仓、订单、保护、预算占用与停机锁必须与重启前一致；恢复前不开放新风险。

**与 #20 的边界（不出现两套迁移）**：

- #20 交付数据库打开、WAL、事务边界与**唯一**迁移 runner（`schema_migrations` 一张表），以及它自己的最小持久化表。
- #20 按自身 AC 预建最小 `order_intents` 与 `audit_events` 两张表（测试数据，不触发下单）；T2 迁移只**加列**，不改这两张表既有列名与语义。
- 其余 11 张业务表（`trading_accounts`、`orders`、`fills`、`positions`、`protections`、`exit_plans`、`ledger_entries`、`risk_state`、`instrument_authorizations`、`auto_open_owner`、`time_gate_config`）由 T2 增量迁移创建，加在 #20 的 runner 之上。
- 不得另建迁移目录、不得另建第二张 `schema_migrations`；任何一方都不得重复 `CREATE TABLE` 已由对方创建的表。
- 表数量：14 张（13 张业务表 + `schema_migrations`，含 `instrument_authorizations`、`auto_open_owner` 与 `time_gate_config`）。`app_config` / `short_cache` 是本地基础设施表，不计入此契约口径。
- `instrument_authorizations` 由增量 Up 迁移创建，主键 `(mode, account_id, base_ccy, product)`，`base_ccy` 存大写规范值，`product` 限制为 `spot` / `perp`。该迁移为已存在的每条 `trading_accounts` 记录插入 BTC/ETH × `spot`/`perp` 四种固定授权；不得依赖账户无授权记录时的全开默认值。新账户创建须在同一事务中插入相同四条固定授权。任何其他币种/产品组合只有显式插入授权行后才允许新增风险。
- 授权查询无匹配行一律按未授权处理（包括固定组合缺行）；迁移/账户创建保证正常账户拥有四条固定行，缺失固定行须 fail closed 并报告一致性问题，不能隐式补授权。Down 迁移仅在 `instrument_authorizations` 无数据时删除表；有授权行则拒绝回滚并保留数据。版本化迁移与校验和仍由唯一 runner 管理。

### 8.1 产品授权与白名单（REQ-T2-04，#35）

- `instrument_authorizations` 是独立的授权实体，而非 `trading_accounts` 元数据：授权粒度是 `(mode, account_id, base_ccy, product)`，同一基础币的现货与永续授权彼此独立。
- BTC 与 ETH 的现货、永续四种组合是系统固定授权，不能通过用户操作移除；其保护由交易领域授权策略层统一执行，手动与自动风险增加入口必须调用同一判定。存储层保留授权事实，不得将绕过授权检查视为合法调用。移除固定授权的请求以 `whitelist_denied` 拒绝且不改库。
- 新账户初始仅授权 BTC/ETH 的现货与永续；其他币种/产品默认未授权。新增其他组合须显式授权；授权变更按 `(mode, account_id)` 隔离。被移除授权仅阻止该组合的新增风险，不撤销已有保护，不阻止减仓、平仓或撤单。
- 产品类别只允许由已校验的标的标识推导为 `spot` 或 `perp`；无法识别的产品 fail closed，不得通过白名单获得授权。现货做空继续以 `short_not_supported` 拒绝。
- 未授权组合的新增风险请求返回稳定领域码 `product_unauthorized`；白名单变更拒绝（包括移除固定授权）返回 `whitelist_denied`。不新增领域码。
- 每次成功的授权新增/移除，以及被拒绝的移除固定授权尝试，均追加 `config.change` 审计事件，`entity_type='instrument_authorization'`，作用域、目标 `base_ccy`、`product`、变更前后授权状态、操作者、时间、`request_id` 必须齐全；拒绝事件 `reason_code='whitelist_denied'`。拒绝未授权交易的审计事件沿用 `risk.reject`，记录目标基础币/产品及 `product_unauthorized`，不得记录凭证或完整原始请求。
- #35 的实现文件边界：授权策略及共享判定在 `apps/desktop/src/trade/`。**授权判定**（仓储查询）必须同时接入手动与自动两条风险增加入口，至少覆盖 `manual-desk.ts` 的 `submit()` 与自动提交路径。**授权变更入口独立于交易入口**，按 `(mode, account_id)` 隔离、可审计、有测试；renderer 不持有授权事实。**#35 首版不新增 renderer IPC 通道**：授权变更入口落在领域层与主进程，renderer 的授权管理面另开票（走设计流程）；将来若确需通道，必须按 §12 走 ADR-0009 且单独开票，不得在 #35 内顺手加。迁移只由 `apps/desktop/src/storage/migrations.ts` 唯一 runner 管理。测试须覆盖跨模式/账户隔离、缺行拒绝、四种固定组合不能移除、只阻止增风险及既有保护持续管理。更新 `apps/desktop/test/trade-migration.test.mjs` 的契约表数断言为 12，并保留基础设施表不计数的断言。

## 9. 审计事件与原因码

### 9.1 事件 schema（REQ-G-05）

```json
{
  "event_id": "evt_...",
  "occurred_at": "2026-12-07T00:00:00Z",
  "actor": "user | system | strategy_a | strategy_b",
  "mode": "sandbox",
  "account_id": "acct_...",
  "action": "order_intent.submit | order.cancel | risk.reject | protection.update | config.change | host.toggle",
  "entity_type": "order_intent | order | position | protection | config | risk_state | instrument_authorization",
  "entity_id": "...",
  "request_id": "...",
  "client_intent_id": "... | null",
  "before_state": { },
  "after_state": { },
  "reason_code": "... | null",
  "payload": { }
}
```

- 五要素必须齐全：操作者、模式、时间、前后状态、关联请求标识；缺字段写入失败并告警，不静默丢记录。
- `payload` 只放脱敏后的业务字段；不得含凭证、代理认证、绝对路径。
- **持久化口径（2026-12-24 #39 收口批次 G7 修正）**：落库表以 `audit_events` 的 13 列为准（`apps/desktop/src/storage/migrations.ts` v1：mode / account_id / event_id / occurred_at / actor / action / entity_type / entity_id / request_id / before_state / after_state / reason_code / payload，PK `(mode, account_id, event_id)`，STRICT，附 UPDATE/DELETE 拒绝触发器）。**没有 `client_intent_id` 独立列**：上面 schema 块中的 `client_intent_id` 只表示语义，不是列名；客户端意图标识以 `entity_type='order_intent'` + `entity_id=<client_intent_id>` 等效承载，可经 `TradeRepository.listAuditEvents(scope, { intent_id })` 按意图检索（`apps/desktop/src/trade/repository.ts`）。为此不再新增迁移列。
- **action 覆盖口径**：上面 `action` 枚举是目标集合，不等于已实现。当前实际落库的仅 `config.change` / `risk.reject` / `order_intent.submit` / `host.toggle`。`host.toggle` 现按 `entity_type` + `payload.kind` 分三个科目：`trading_arm_gate`（#74 停机 / 恢复闸门行，kind `managed_halt` / `manual_resume`）、`managed_hosting`（#224 托管启停行，kind `managed_hosting_enable` / `_disable` / `_estop` / `_halt` / `_settled`）、demo 虚拟盘强退（`trade-session.ts`）；三者不得混用，不得把 demo 强退当托管启停事件。`order.cancel` / `protection.update` 尚未落库。已实现范围以 `output/issue-39/` 证据包为准，不得据枚举宣称路径已实现。
- **写入口口径**：审计写入有两条入口——`TradeRepository.appendAuditEvent`（领域层，生产路径全部走它）与 `LocalStore.appendAuditEvent`（存储层，`src/` 内无生产调用点）。两者必须产生相同结论：五要素必填、`occurred_at` 可解析、标识安全校验、JSON 脱敏；规则唯一源为 `apps/desktop/src/trade/audit-event-rules.ts`，错误类型仍分层（领域层 `trade_invalid_argument` / 存储层 `storage_invalid_argument`）。**不得**任何路径绕过这两项校验写审计，也不得弱化既有 fail-closed。标识类字段额外拒绝 C0 控制字符（U+0000–U+001F）与 DEL（U+007F），由 `apps/desktop/src/trade/audit-event-rules.ts` 的 `assertAuditEventIdentifierChars` 统一判定，两个写入口各自沿用本层错误类型（领域 `trade_invalid_argument` / 存储 `storage_invalid_argument`，均带 `field`）；凭证形态仍由 `apps/desktop/src/storage/driver.ts` 判定（`storage_sensitive_value_rejected`）。
- **读接口口径**：两个审计读接口的时间线统一为「时间正序 + 同刻按追加序」（`ORDER BY julianday(occurred_at) ASC, rowid ASC`）；模式 / 账户隔离与跨域拒绝语义不变。
- **尚未落审计的业务路径**（不得记为已验收，#39 保持开放）：手动下单 / 撤单 / 减仓 / 平仓与手动风控拒绝 → #208（宿主手动入口透传真实 `request_id`）；保护建立 / 收紧 / 状态更新 → #209（缺调用级要素与真实入口）；托管启停 → #210（业务入口已由 #224 交付并合入 main；审计要素的断言与证据包由 #210 补齐，合入前仍不得记为已验收）；预算参数重算 `config.change` 随「预算 / 风险参数配置入口」票接线。`request_id` 的赋值口径（G6）待 owner 裁定，未定前不得改动现有赋值路径。#39 整体收口口径仍待 owner（item 322）；#210 合入不关闭 #39。

### 9.2 稳定原因码

| 组 | 码 |
| :--- | :--- |
| 风险 | `risk_trade_limit`、`risk_total_limit`、`risk_daily_stop`、`risk_weekly_stop`、`risk_drawdown_stop`、`risk_trading_disarmed`、`risk_stop_too_wide`、`risk_stop_direction_invalid`、`risk_leverage_unsupported`、`risk_user_limit`、`risk_below_min_qty`、`risk_insufficient_balance`、`risk_budget_exhausted`、`risk_unknown_position` |
| 权限/范围 | `whitelist_denied`、`product_unauthorized`、`short_not_supported` |
| 时间/数据 | `time_window_blocked`、`stale_market_data`、`data_gap`、`instrument_incomplete` |
| 执行 | `duplicate_intent`、`intent_expired`、`setup_expired`、`unknown_state_reconcile_required`、`protection_unconfirmed`、`exchange_rejected`、`trade_state_conflict`、`trade_position_conflict` |

原因码是领域码，与 IPC 的 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal` 不同层，不得混用。

- `intent_expired` 与 `setup_expired` 不得互相顶替：`intent_expired` **只**表示「触发收盘到提交 ≥ 30 秒」（§6，落在 intent 行上）；`setup_expired` **只**表示「setup 在第 13 根 `5m` 未触发即到期」（§10.4，未触发时没有 intent 行）。
- `same_bar_stop_first` 是**同根结算的顺序标记**（回放输出 `ReplayOutput.same_bar_stop_first` 布尔字段），**不是领域码**，不在本表内，也不写 `reason_code`（见 §9.3、§11）。
- `whitelist_denied` 与 `product_unauthorized` 分工（#35）：`product_unauthorized` **只**表示「新增风险请求的目标 `(base_ccy, product)` 当前无授权」；`whitelist_denied` **只**表示「授权变更请求本身被拒」（含移除 BTC/ETH 固定授权）。两者不得互相顶替，也不得用于参数层错误。

### 9.2.1 尺寸入口新增码（REQ-T2-07，#37）

- 领域码：`risk_stop_direction_invalid`（止损落在错误一侧）、`risk_leverage_unsupported`（杠杆不是 1x/2x/3x，或现货请求加杠杆）、`risk_user_limit`（用户名义额或数量上限生效）、`instrument_incomplete`（交易单位、最小量、合约面值、费率或资金费字段不可核实 → 不发单）。`short_not_supported` 沿用既有权限/范围组。
- **调用方参数形态错误**（缺字段、类型错误）走参数层码 `trade_invalid_argument`，与 `ipc_bad_args` 同层，**不进 §9.2 领域码表**；不得再出现 `invalid_request` 这类同义新拼写。
- 尺寸入口的拒绝结果不带 `quantity` 字段；拒绝明细只放计数/长度，不回显价格、数量、费率或账户内容。

### 9.2.2 恢复后的 arm 闸门（REQ-T2-15，#40）

- 恢复对账闭环完成后，系统处于**已完成对账但未武装**的默认状态：`armed=false`，新增风险（开仓、加仓、放大敞口）一律拒绝，原因码 `risk_trading_disarmed`。
- 该码与既有码的分工必须明确，不得互相顶替：
  - `protection_unconfirmed` = 保护覆盖不足（`uncovered_quantity > 0`），属覆盖事实问题；
  - `unknown_state_reconcile_required` = 存在被破坏的不变量，状态未知，需人工核对；
  - `risk_trading_disarmed` = 状态清楚、覆盖完整，但**尚未显式 arm**，是权限闸门而非事实问题。
- 只有用户显式 arm 才解除该闸门；arm 不由对账结果自动触发，不随跨日或时间推进自动解除。
- arm 之前允许的动作：平仓、减仓、撤单、保护维护与对账复核；禁止任何新增风险。
- 调用方参数形态错误仍按 §9.2.1 走参数层码 `trade_invalid_argument`；本闸门不得用参数层码表达。

### 9.2.3 手动交易台的两个状态类码（#30）

- `trade_state_conflict`：目标实体存在，但**当前状态不允许该动作**——撤销已成交/已撤/已拒委托、对已平仓持仓再平仓、对不可减仓状态发起减仓等。与 `trade_entity_not_found`（实体不存在）和 `trade_invalid_argument`（入参形态错误）三者分工明确，不得互相顶替。
- `trade_position_conflict`：同一作用域同一品种/基础币存在**归属不同**的持仓或未对清的增风险订单，本次操作会与之叠加或对冲——手动单撞策略 A 持仓、策略 A 入场撞手动/外部持仓等。拒绝理由必须能指出冲突来源（手动 / 外部 / 策略），不能只报「已占用」。

### 9.3 过程追踪 `rule_trace`（非领域码）

`rule_trace` 是策略 A **扫描与结算的过程留痕**，回答「为什么没做 / 为什么这样做」。它落在回放输出 `ReplayOutput.rule_trace`（`readonly string[]`），元素形如 `<动词>:<参数>`（如 `expired:<bar>`、`intake:1h:<close_time>`、`signal:<trigger_close_time>`、`submit:<submit_time>`）。它是流水，**不是** SQLite 表（§8 表数量固定为 14 张），**不是** §9.2 的领域码：不得写入 `reason_code`，不得当作拒绝原因对外暴露。与 `audit_events`（§9.1，审计事件）并行但不同层。

- **领域码的唯一出口是 `rejection_reason`**；`rule_trace` 只回答「怎么走到这一步的」。
- **两种到期在 `rule_trace` 上可分辨**：setup 到期（§10.4）只有 `expired:<bar>`，**没有** `signal:` / `submit:`；30 秒提交超时（§6）一定有 `signal:<trigger_close_time>` 与 `submit:<submit_time>`。
- `same_bar_stop_first` 是回放输出的独立布尔字段，**不是** `rule_trace` 元素、**不是**领域码（§9.2 不新增该码）。

## 10. 策略 A 常量（按 `交易策略与产品方案.md` 冻结）

### 10.1 共用

- warm-up：目标 K 线 + 前 199 根连续 K 线；EMA 用首 N 个 close 简单平均初始化，之后 `2/(N+1)` 递推。
- ATR：首 14 个 TR 均值初始化，Wilder 递推；TR 定义见 §3.1.1。
- ADX：Wilder 14；`+DM/‑DM` 规则、`+DI/‑DI`、`DX`、ADX 首 14 DX 均值后 Wilder，全按 §3.1.1。
- 摆动点：左右各 N 根严格比较，平高/平低不算；右侧第 N 根收盘后确认，不回填。
- 触发到提交 `< 30 秒`；报价年龄 ≤ `2 秒`。
- 限价：买入 ≤ `C×1.001` 向下取 tick；卖开 ≥ `C×0.999` 向上取 tick。
- 止损滑点缓冲 `0.1%×S`；资金费单次 `max(0.01%, |最近已结算费率|, |当前预计费率|)`，按最长持有期结算次数预留。

### 10.2 v0.1（日内趋势回撤）

| 常量 | 冻结值 |
| :--- | :--- |
| 趋势门槛 | 4h close > EMA(50)；4h EMA(50) > 3 根前；1h EMA(20) > EMA(50)；1h EMA(20) > 3 根前；1h ADX(14) > 20 |
| 回撤带 | t0 的 1h EMA20 ↔ EMA50；`[low, high]` 与带相交；多头 close > EMA50，空头 close < EMA50 |
| 确认窗口 | t0 后第 1–12 根 5m 收盘；第 12 根可触发；第 13 根仍未触发则该 setup 到期结束（原因码 `setup_expired`，不写 intent 行，见 §9.2 与 §10.4），但不终止本轮扫描 |
| 摆动点 | 左右各 2 根；中心 K 线收盘在 t0 后，确认早于触发 K 线收盘 |
| 穿越条件 | 多头：当根 close > open，前 close ≤ 摆动价，当根 close > 摆动价；空头镜像 |
| 趋势持续性 | 五个趋势条件必须从形成到触发持续满足；任一不再满足立即失效 |
| 计时冻结 | 存续中不以新的 1h 回撤刷新 t0；失效后需等新的 1h 回撤重新开始。到期后继续扫描的规则见 §10.4 |
| 初始止损 | 启动 1h 至触发的最低 low − 0.2×ATR(14,5m)（空头：最高 high + 缓冲） |
| 退出 | +1R 减 50%；余仓按扣费保本价与确认 5m 摆动低点 − 0.2×ATR 收紧；+3R 全平；首笔成交满 24h 市价全平。`R_trade`、`+nR` 与扣费保本价的判定口径以 §7.3 为唯一事实源 |

### 10.3 v0.2（日线下降趋势线突破回踩做多）

| 常量 | 冻结值 |
| :--- | :--- |
| 锚点 | 最近 180 根 UTC 日线，最近两个已确认日线摆动高点（左右各 3 根）；较新 < 较旧；日序号差 ≥ 5 |
| 趋势线 | 普通价格坐标，`L(日序号)`；不用对数轴 |
| 日门槛 | `H = max(L(当日) + 0.25×当日 ATR(14,1d), 较新锚点 high)`；前日 close ≤ 前日门槛，突破日 close > 当日门槛；盘中刺穿不算 |
| 冻结量 | `A0 = 突破日 ATR(14,1d)`；`B = L(突破日) + 0.25×A0`；回踩区 `[B−0.25×A0, B+0.25×A0]` |
| 等待窗口 | 突破日 UTC 收盘后的 1h 起，最迟 `30×24h` 前提交；触及不续期 |
| 取消 | 首次触及前 1h high > 突破日 high + A0；或任一已收盘日线 close < 区间下沿；同根同时回踩+冲高按取消；与 1h 触发同刻先取消 |
| 触发 | 首次触及的 1h 起，第一根 close > open 且 close > `B + 0.1×ATR(14,1h)` 的已收盘 1h |
| 止损 | 首次触及至触发（两端均计）的最低 low − 0.2×ATR(14,1h)，ATR 取触发值 |
| 第一目标 | 信号时已知 180 根日线摆动高点中 P_plan 上方最近一处（同价取较新）− 0.25×最新日线 ATR；不足 1.5×最不利计划风险则拒单 |
| 退出 | +1R 只把止损抬到扣费保本；到第一目标减 50%；+3R / 日线 close < 下沿 / 保护止损 / 满 72h 任一即全平；+3R 先到则直接全平 |

回踩区与失效边界以突破日冻结的 `A0`/`B` 为准，**不随趋势线外推移动**。

### 10.4 v0.1 到期后继续扫描

到期结束的是**该 setup**，不是**本轮扫描**。规则如下：

1. setup 在 `t0` 后第 13 根 `5m` 未触发即到期：**结束的是该 setup，不是本轮扫描**。到期的落点写死如下，实现不得各算一套：
   - **实体**：只有回放输出与 `rule_trace`，**不产生 `order_intents` 行**——到期的前提是「未触发」，没有 intent 可写（§6 里 setup 到期不产生 `expired`）；
   - **字段**：回放输出 `rejection_reason = 'setup_expired'`、`state = 'ended'`（**两者同时成立**，不得只改其一）；`rule_trace` 含 `expired:<bar>`；
   - **状态值**：`state = 'ended'` 是**回放输出态** `ReplaySetupState`（`waiting_pullback` / `triggered` / `entry_reconciled` / `managing_position` / `completed` / `ended`），**不是** §6 的 intent 行状态——§6 的 intent 状态机里没有 `ended`；
   - **原因码**：用独立码 `setup_expired`（§9.2 执行组），**不占用 `intent_expired`**——后者只表示 §6 的「触发收盘到提交 ≥ 30 秒」。
2. 继续用后续「新的 `1h` 收盘」重新走趋势门槛 + 回撤条件形成新 setup；同一 setup 内不因新回撤刷新计时，**新 setup 必须来自新的 `1h` 收盘**。
3. **一轮回放最多产生一次自动入场机会**：首次触发即锁定，后续 setup 不再产生第二次入场。
4. 到期记录必须可追溯：`rule_trace` 保留 `expired:<bar>` 与新的 setup 起点 `intake:1h:<close_time>`；到期记录与新 setup 起点属于同一轮回放。
5. **收尾口径**：回放输出反映**最后一个 setup** 的状态；不得用「曾经到期过」的一次性布尔把收尾钉死在 `setup_expired` / `ended`。若某个 setup 到期后已形成新 setup，而数据在该新 setup 到期或触发之前结束，收尾为 `state='waiting_pullback'`、`rejection_reason=null`（**不新增原因码**）；已到期 setup 的 `expired:<bar>` 仍保留在 `rule_trace`。只有最后一个 setup 也已到期时，才返回 `rejection_reason='setup_expired'`、`state='ended'`。

## 11. 同根冲突与互斥

- 同一账户、同一基础币（现货 + 永续合计）A 只允许一笔入场意图或一笔 A 持仓。
- 同一 `(mode, account_id, instId)` 上已有**手动或外部**持仓、或存在未对清的增风险订单时，不新开策略 A 仓；策略 A 持仓期间，会增加同方向敞口的手动委托被拒（`trade_position_conflict`）。手动/外部归属由本地台账与意图 `source` 判定。
- **「A 持仓」不能只用 `positions.ownership='strategy'` 判定**：沙盘手动模拟单经 `SandboxExecutor` 落库时同样是 `ownership='strategy'`（§12.1），只按 `ownership` 会把手动仓误当成 A 持仓。判定必须取自策略台账/`order_intents` 的策略版本；来源不明时按未知处理，不做有利推断。
- 相同收盘时刻：先纳入所有到期必需高周期 K 线 → 判失效 → 处理优先级 → 最后判触发。
- v0.2 已确认突破并进入等待回踩/1h 确认时优先于 v0.1；v0.1 待触发状态作废，需等新 1h 回撤。
- 同币同刻多产品争同一自动位：先 setup 优先级，同级做多优先已授权现货；败选只展示，不换产品重试。
- v0.1 已成交则管理现有仓，v0.2 只展示不进场。
- 同根内止损与 `+1R`/`+3R` 目标同时命中时，按 §7 末段的退出执行顺序判定先后、先判止损；此时回放输出 `ReplayOutput.same_bar_stop_first` 置真。该布尔标记是过程留痕，**不是** §9.2 领域码，不写 `reason_code`（§9.3）。

## 12. IPC 扩展（#30）

新增通道必须走 ADR-0009：先改 `docs/architecture/desktop-ipc-contract.md` 与 `ipc-manifest.ts`，再加白名单测试。首版最小集：

| 通道 | 方向 | 参数 | 返回 |
| :--- | :--- | :--- | :--- |
| `trade:snapshot` | renderer → main | 无 | 当前模式的账户/持仓/订单/预算/停机状态快照（只读、字段白名单） |
| `trade:intent-submit` | renderer → main | 一个 `TradeIntentRequest`（`mode` / `account_id` 仅供一致性校验） | `{client_intent_id, state, message}` |
| `trade:intent-cancel` | renderer → main | `{client_intent_id}` | `{state, message}` |
| `trade:position-close` | renderer → main | `{position_id, fraction?}` | `{state, message}` |

- `trade:snapshot` 的快照含只读 `time_gate`（`enabled` / `blocked` / `reason` / `unlock_at_beijing` / `clock_status` / `clock_source` / `observed_at` / `domain_code`）；本票（#38）不新增 IPC 通道，界面展示与关闭交互由 #188 负责。

- 主进程当前会话是模式与账户的权限来源。渲染进程传入的 `mode` / `account_id` 是供一致性校验的逻辑标识。请求载荷禁止携带凭证。
- 所有新通道同样做 sender/参数校验、错误只回稳定码、快照字段白名单。

### 12.1 字段白名单的展开与展示口径（#30）

- `docs/architecture/desktop-ipc-contract.md` §10 是上述四通道的字段展开（请求、返回与快照白名单）与展示冻结口径，属本契约的配套规范；实现检查以该节字段表为准。
- 持仓展示来源枚举固定为 `manual_sandbox` / `strategy` / `external` / `unknown`；保护状态枚举固定为 `confirmed` / `local_only` / `unknown`。`unknown` 必须明确标注，不得显示为已确认安全。
- 沙盘手动单属于**本地模拟账本**，不是外部仓位，也不是策略 A 成交；展示层的 `manual_sandbox` 必须由本地台账登记推导，不能只靠库内 `ownership` 二值猜测。若持久化层需要区分手动模拟仓与策略仓，须另开票先改 §8 表结构与迁移口径，不得在 #30 里私自加列或扩 CHECK 约束。
- 只有 `sandbox` 有本地模拟执行入口；`demo` / `live` 的四通道只能读快照，写通道返回 `trade_mode_not_executable`，不得静默回退。
- 手动委托不并进策略 A 持仓：同一账户同一基础币的自动交易占用判定（§11）不得把沙盘手动单当成策略 A 持仓，也不得让手动单绕过同币互斥。

## 13. 非目标

- 不实现交易桌面之外的账户服务、AI 托管或提币。
- 不在本契约冻结策略 B（T4）与 AI 额度（REQ-AI-02）。
- 不把回测收益当作上线前置；回放规则见 §3.1.4 末尾。
