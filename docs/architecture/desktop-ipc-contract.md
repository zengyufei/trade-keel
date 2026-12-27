# 桌面端渲染进程 → 宿主 IPC 边界（已确认）

> 关联：ADR-0008 §3/§6、REQ-T1-04、REQ-G-03、`docs/architecture/boundary-map.md`
> 状态：**已确认**。#14 已落地最小白名单（`apps/desktop/src/main/host-ipc.ts`）；本文冻结 #16 要补齐的审计口径，实现不得自行增删通道。
> #30 交易通道：§3 的六通道仍是宿主最小集；交易四通道由 `docs/architecture/t2-execution-contract.md` §12 定义，参数与快照字段以 **§10** 为唯一事实源。
> 平台：macOS 首发（Apple Silicon 实测）；Intel macOS 与 Linux 未验证。

## 1. 三分标注

| 标注 | 本文件中的内容 |
| :--- | :--- |
| **已确认** | 渲染进程是不可信边界（ADR-0008 §3）；宿主服务只在主进程运行；渲染进程只经 `contextBridge` 暴露的具名方法访问宿主；通道集合、方向、参数与快照字段以本文第 3–6 节为唯一事实源 |
| **待验证假设** | Electron 的 `senderFrame` 在 dev（`http://localhost:<port>`）与打包（`file://`）两种形态下的 URL 形态一致；真实恶意页注入未跑（#16 证据按单测 + 静态扫描口径） |
| **待 owner 决定** | 无。新增业务通道（行情/交易/凭证）不在本文范围，须另立契约与票 |

## 2. 进程与信任模型

- 一个主进程（`desktop_host`）+ 一个渲染进程（窗口）。`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。
- 渲染进程**不持有**凭证、文件句柄、数据库连接或任何 Node API；只能调用第 3 节列出的具名方法。
- preload 不暴露 `ipcRenderer` 本体，也不提供通用 `invoke(channel, ...)` / `send(channel, ...)` 逃生口。
- 主进程对每个入站调用做 sender 校验与参数校验（第 4、5 节）；错误统一脱敏后返回（第 7 节）。
- 边界目标是「Electron 正常隔离下不存在越权通路」；**不**宣称能抵御已攻破渲染进程的任意代码执行（见第 8 节）。

## 3. 通道表（唯一事实源）

实现必须新增 `apps/desktop/src/main/ipc-manifest.ts`（或等价模块），导出下表的通道名、方向、参数 schema 与返回类型；`host-ipc.ts` 与 `preload.ts` 都从该模块取通道名，不得各写字面量。

| 通道 | 方向 | 形式 | 参数 | 返回 | 语义 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `host:snapshot` | renderer → main | `invoke` | 无 | `HostSnapshot` | 读取当前宿主快照（第 6 节字段白名单） |
| `host:state` | main → renderer | `webContents.send` | — | `HostSnapshot` | 状态变化推送；主进程单向，**不**注册到 `ipcMain` |
| `host:explicit-quit` | renderer → main | `send` | 无 | 无 | 请求显式退出：按严格反向顺序停止全部已启动服务后退出 |
| `window:hide` | renderer → main | `send` | 无 | 无 | 隐藏主窗口（不退出进程） |
| `launch-at-login:get` | renderer → main | `invoke` | 无 | `boolean` | 读取当前登录启动开关（默认 `false`） |
| `launch-at-login:set` | renderer → main | `invoke` | 恰好一个 `boolean` | `boolean` | 设置登录启动开关，返回生效值 |
| `trade:snapshot` | renderer → main | `invoke` | 无 | `TradeSnapshot`（§10.2） | 只读当前交易会话快照；会话未就绪回 `ipc_internal` |
| `trade:intent-submit` | renderer → main | `invoke` | 恰好一个 `TradeIntentRequest`（§10.3） | `{client_intent_id, state, message}` | 提交一笔本地模拟委托；模式/账户由主进程会话决定 |
| `trade:intent-cancel` | renderer → main | `invoke` | 恰好一个 `{client_intent_id}`（§10.3） | `{state, message}` | 撤销未成交完的委托；未知意图不重复发单 |
| `trade:position-close` | renderer → main | `invoke` | 恰好一个 `TradePositionCloseRequest`（§10.3） | `{state, message}` | 减仓/平仓；只允许 sandbox，且只针对已登记归属的持仓 |
| `signal:evidence` | renderer → main | `invoke` | 无 | `SignalEvidenceRecord`（§10.5） | 只读策略 B 信号证据记录（固定样本，由主进程按 `TRADEKEEL_SIGNAL_SAMPLE` 选择）；会话未就绪回 `ipc_internal` |
| `trade:time-gate-set` | renderer → main | `invoke` | 恰好一个 `TradeTimeGateSetRequest`（§10.6） | `TradeTimeGateSetResult`（§10.6） | 关闭 / 启用时间禁入，写 `config.change` 审计；主进程按 `request_id` 幂等；会话未就绪回 `ipc_internal` |
| `live:health` | renderer → main | `invoke` | 无 | `LiveHealthView`（§10.7） | 只读实盘健康快照（模式 / 健康等级 / 告警 / 最后成功对账时间）；无参数，按主进程已绑定命名空间取当前作用域；会话或健康服务未就绪回 `ipc_internal` |

约束：

- 上表之外不存在任何通道。新增通道必须先改本文并另立票，不得在实现里临时注册。
- `trade:*` 四通道虽然不是宿主状态机的一部分，但同样受§1–§5、§7 的 sender 校验、参数白名单、错误码与脱敏约束；它们的方向、参数与返回在 t2-execution-contract §12 首版最小集内冻结，本文 §10 只展开字段，不新增通道。
- preload 暴露的方法集合必须与「renderer 可调用」集合**双向相等**（无遗漏、无多余）。`host:state` 只以回调形式暴露，不暴露 `send`。
- 所有载荷字段名为 `snake_case`（`service_state` / `host_state`），与 GLOSSARY §5、ADR-0008 一致。

## 4. Sender 校验

每个 `ipcMain.handle` / `ipcMain.on` 必须先校验 `event.senderFrame`：

1. `event.senderFrame` 必须存在，且**等于主窗口的顶层 frame**（`mainWindow.webContents.mainFrame`）。
2. frame URL 必须命中当前形态的允许规则：
   - 开发：`http://localhost:<dev-port>/...`，端口取自实际加载地址，不写死；
   - 打包：应用自身的 `file://.../renderer/index.html`，路径必须解析后等于打包内的 renderer 入口。
3. 子 frame、其他 `webContents`、`null` frame 一律拒绝。

拒绝时返回统一错误码 `ipc_forbidden`，**不得**回显 URL、路径、frame 名称或任何来源信息。

## 5. 参数校验

| 通道 | 规则 | 失败行为 |
| :--- | :--- | :--- |
| `host:snapshot` | 不接受任何参数 | `ipc_bad_args` |
| `host:explicit-quit` | 不接受任何参数 | `ipc_bad_args` |
| `window:hide` | 不接受任何参数 | `ipc_bad_args` |
| `launch-at-login:get` | 不接受任何参数 | `ipc_bad_args` |
| `launch-at-login:set` | 恰好一个参数，且 `typeof === 'boolean'` | `ipc_bad_args` |
| `trade:snapshot` | 不接受任何参数 | `ipc_bad_args` |
| `trade:intent-submit` | 恰好一个参数，字段严格等于 §10.3 `TradeIntentRequest` 白名单；未知字段/类型不符/数量或价格不是十进制字符串 | `ipc_bad_args` |
| `trade:intent-cancel` | 恰好一个参数，字段严格等于 `{client_intent_id}` | `ipc_bad_args` |
| `trade:position-close` | 恰好一个参数，字段严格等于 `TradePositionCloseRequest` 白名单；`fraction` 是 `(0,1]` 的十进制字符串 | `ipc_bad_args` |
| `signal:evidence` | 不接受任何参数 | `ipc_bad_args` |
| `trade:time-gate-set` | 恰好一个参数，字段严格等于 §10.6 `TradeTimeGateSetRequest` 白名单；未知字段 / 类型不符 / `enabled` 非布尔 / 标识非法（`actor`、`request_id` 只接受 `^[A-Za-z0-9_.:-]{1,120}$`）/ `occurred_at` 不可被 `parseTrustedInstant` 解析 | `ipc_bad_args` |
| `live:health` | 不接受任何参数（§10.7） | `ipc_bad_args` |

- 错误不得引用被拒参数的值（避免把凭证或路径带进 UI/日志）。
- 未注册通道不得被误接到已有 handler；用 fake `ipcMain` 断言「未注册即无 handler」。
- 交易载荷中的 `mode` / `account_id` 只做一致性校验，**不是权限来源**；与当前会话不符按 `trade_scope_violation`（§10.4）返回，不回退到别的命名空间。

## 6. 快照字段白名单

`host:snapshot` 与 `host:state` 的载荷只允许下列字段，多一个都不行：

```text
HostSnapshot
  host_state          starting | ready | degraded | not_ready | stopping | stopped
  startup_error       null | { code, message, service_ids }
  services[]          见下
  sequence            number
  updated_at          ISO-8601 字符串

services[]
  id                  string
  title               string
  required            boolean
  depends_on          string[]
  service_state       starting | ready | failed | skipped | stopped
  reason              string | null
  reason_code         start_failed | dependency_not_ready | config_error |
                      startup_aborted | stopped_after_required_failure |
                      stopped | stop_failed | not_started
  started_at          ISO-8601 字符串 | null
  stopped_at          ISO-8601 字符串 | null
```

禁止出现在快照中的内容：绝对路径、命令行、环境变量、凭证、代理地址、数据库 DSN、堆栈、文件句柄、任何未列入上表的诊断字段。

## 7. 错误与脱敏

- IPC 错误对外只有三个稳定码：`ipc_forbidden`、`ipc_bad_args`、`ipc_internal`；`message` 为固定短句。
- 所有可能进入渲染进程或日志的文本（错误、快照中的 `reason`、诊断串）必须先过 `apps/desktop/src/host/redact.ts`。
- 断言脱敏链路：注入合成标记（如 `TK_TEST_SECRET_MARKER`）到进程环境，快照、IPC 错误、日志与 DOM 文本均不得包含该值；文本中不得出现 `/Users/`、真实 home 路径或环境变量值。
- 堆栈不得穿过 IPC 边界；主进程内部记录完整错误，对外只给稳定码。
- 交易通道禁止回传数据库路径、连接串与凭证。展示字段遵循 §10.2，并经过脱敏。

## 8. 非目标

- 不新增行情、交易、凭证加载等业务通道（归后续票）。
- 本节的历史口径已被 t2-execution-contract §12 与 #30 更新；`trade:*` 四通道是 protocol extension，不是通用行情/凭证/下单到交易所的通道。它们只在主进程本地模拟账本上执行，不产生任何交易所写请求。
- 不做通用文件选择器或任意文件读写。
- 不实现模型 Provider。
- 不改变 #14 的 `service_state` / `host_state` 状态机与启动/停止顺序语义。
- 不宣称抵御已攻破渲染进程的任意代码执行；本文只覆盖「正常隔离下不提供越权通路」。

## 9. #16 验收

- `ipc-manifest.ts` 为唯一事实源，preload 方法集合与 manifest 双向一致（单测）。
- sender 拒绝、参数拒绝、未知通道、快照字段白名单、合成标记不泄露、静态扫描（renderer/preload 无 `fs` / `child_process` / `process.env` / 通用 `invoke`）各有测试。
- `npm run typecheck`、`npm run build:app`、`npm test` 全绿；证据落 `output/issue-16/`，含命令、计数、扫描结果与未验证项。

## 10. #30 交易通道字段与载荷

> 通道语义来源：`docs/architecture/t2-execution-contract.md` §12。本节只固定跨 IPC 的白名单字段；领域含义与禁止混用口径见 `GLOSSARY.md` §7/§8。任何新增字段都要同时改契约、manifest、白名单测试与本文。

### 10.1 会话上下文与权限

- 当前模式与账户由主进程交易会话绑定，取 `TRADEKEEL_TRADE_MODE` / `TRADEKEEL_TRADE_ACCOUNT`（逻辑标识，不是 API key、UID 明文或路径），非法值回退到该模式默认账户并记脱敏日志。
- 三种模式 `sandbox` / `demo` / `live` 的展示必须不同；`demo` / `live` 只有只读快照，`trade:intent-submit` / `trade:intent-cancel` / `trade:position-close` 一律回领域码 `trade_mode_not_executable`，不得静默回退到 sandbox。
- 四个通道都按 `(mode, account_id)` 命名空间隔离；切换模式/账户必须重新读取对应命名空间，不残留上一模式的数据。
- 跨 IPC 只用逻辑 id：`client_intent_id`、`client_order_id`、`position_id` 不含路径、凭证或交易所账号。

### 10.2 `TradeSnapshot` 字段白名单

```text
TradeSnapshot
  mode                 sandbox | demo | live
  mode_label           string
  mode_description     string（说明是否已接入交易所）
  account_id           acct_<字母数字下划线连字符> 逻辑标识
  account_display_name string
  venue                string
  connection_state     string（离线样本/不可交易连接状态枚举）
  connection_label     string
  executable           boolean（只有 sandbox 为真）
  execution_label      string
  namespace            string（由 mode/account_id 派生的展示标识）
  updated_at           ISO-8601 UTC 字符串
  positions[]          见下
  orders[]             见下
  budget               见下
  halted               boolean
  halt_flags           string（none；或按 daily_stop,weekly_stop,drawdown_stop 固定次序逗号连接的非空子集；旧值 '' / '0' / '[]' / null 归一化为 none；未知值 fail closed）
  ledger_entry_count   number
  consistency_ok       boolean
  consistency_issues[] string[]（只含问题类型与简短说明，不含被拒值）
  time_gate            见下（TradeTimeGateView，8 字段；只读，界面不重算窗口 / 不倒计时）

positions[]
  position_id            string
  inst_id                string
  direction              long | short
  state                  opening | open | closing | closed | external
  quantity               TEXT 十进制字符串（非负，方向由 direction 表达）
  average_entry_price    TEXT 十进制字符串
  margin                 TEXT 十进制字符串
  source                 manual_sandbox | strategy | external | unknown
  source_label           string
  strategy_known         boolean
  strategy_id            string | null（未登记为 null）
  strategy_label         string（未登记固定为「归属未知（未标注策略）」，不许空值）
  auto_managed           boolean
  auto_managed_label     string
  protection_status      confirmed | local_only | unknown
  protection_label       string
  protection_detail      string

orders[]
  client_order_id   string
  client_intent_id  string
  inst_id           string
  side              buy | sell
  order_type        limit | market
  state             new | open | partially_filled | filled | canceled | rejected
  price             TEXT 十进制字符串 | null
  quantity          TEXT 十进制字符串
  filled_quantity   TEXT 十进制字符串
  average_price     TEXT 十进制字符串 | null
  fee_total         TEXT 十进制字符串
  currency          string
  cancelable        boolean（new/open/partially_filled 为真）

budget
  initial_capital   TEXT 十进制字符串
  capital_base      TEXT 十进制字符串
  net_deposit       TEXT 十进制字符串
  day_occupied      TEXT 十进制字符串
  swing_occupied    TEXT 十进制字符串
  high_water        TEXT 十进制字符串
  reserved_margin   TEXT 十进制字符串
  realized_pnl      TEXT 十进制字符串

time_gate（TradeTimeGateView；#38 读路径 + #188 时间禁入展示）
  enabled             boolean（配置状态；false = 已关闭，不等于「开放」）
  blocked             boolean（是否阻断新增风险；不阻止减仓 / 平仓 / 撤单）
  reason              open | daily_window | weekend_lock | clock_unavailable | disabled
  unlock_at_beijing   string | null（北京时间原串 `YYYY-MM-DD HH:mm +08:00`，界面不换算、不倒计时）
  clock_status        trusted | unavailable
  clock_source        string | null（如 synthetic_fixture / host_synced；缺项 null）
  observed_at         string | null（ISO-8601 UTC 原串；缺项 null）
  domain_code         time_window_blocked | unknown_state_reconcile_required | null
```

展示文案由 #30 UI 实现票确定。本契约固定字段、枚举与下列业务语义，另固定未知策略归属的文案。

- **持仓来源**：`manual_sandbox` 是沙盘手动模拟单，`strategy` 是策略 A 成交，`external` 是外部登记仓位，`unknown` 是无法归属。归属未知时 `strategy_known=false` 且 `strategy_label` 必须是固定文案，不用空值或推测值。
- **保护状态三态**：`confirmed` = 交易所已确认保护；`local_only` = 仅本机在线有效（沙盘 `sandbox_sim` 属此态）；`unknown` = 未知或未受保护。`unknown` 的 label/detail 不得含「已确认」「安全」「受保护」等会误导的文字。
- **自动管理**：`auto_managed` 是该持仓是否由自动策略管理，与来源独立；手动模拟仓恒为 `false`，外部/未知归属也不得显示为自动管理开启。
- **预算与占用**按 `t2-execution-contract.md` §4.1 映射。`reserved_margin` 仅展示未平仓持仓保证金合计，两桶预算以 `day_occupied` 和 `swing_occupied` 各自计入一次。
- **快照只读**：`trade:snapshot` 不改任何状态；`consistency_ok=false` 时仍返回完整字段，但 `consistency_issues` 要列出不一致项，不把展示视为实盘或虚拟盘已接入。

### 10.3 请求载荷白名单

```text
TradeIntentRequest
  mode              string（只做与当前会话一致性校验）
  account_id        string（只做与当前会话一致性校验）
  inst_id           string
  side              buy | sell
  order_type        limit | market
  limit_price?      TEXT 十进制字符串（limit 必填，market 禁填）
  quantity          TEXT 十进制字符串
  slippage_rate?    TEXT 十进制字符串

TradeIntentCancelRequest
  client_intent_id  string

TradePositionCloseRequest
  position_id       string
  fraction?         TEXT 十进制字符串，落在 (0, 1]；缺省为全平
```

- 字段白名单是**精确集合**：未知字段一律 `ipc_bad_args`；数量、价格与比例只接受非负十进制字符串，不接受科学计数法、符号、千分位。
- `client_intent_id` 是**主进程内部生成字段**：不由渲染进程传入，由主进程用 #32 冻结的 `makeClientIntentId` 生成并随结果返回；请求载荷出现该字段一律按未知字段拒绝。客户端幂等键语义归 REQ-T2-08（#32），不得新增平行通道或让渲染进程自造标识。
- `inst_id`（领域/数据库侧仍为 `instId`）/ `position_id` / `client_intent_id` 只接受短逻辑标识；出现路径形态、凭证形态或超长串一律 `ipc_bad_args`。
- 模式/账户与会话不一致时回 `trade_scope_violation`，不回退到当前会话的账户替渲染进程下单。
- `fraction` 经过交易单位向下取整后低于最小量回 `trade_below_min_qty`；零头不伪装为已卖出。

### 10.4 返回与领域码边界

- 提交返回 `{client_intent_id, state, message}`；撤单与平仓返回 `{state, message}`。`message` 是固定短句，可含委托 id 与状态，不含路径、凭证、账户内容或被拒参数值。
- IPC 层稳定码只有 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal`；领域错误走领域码（如 `trade_mode_not_executable`、`trade_scope_violation`、`trade_entity_not_found`、`trade_below_min_qty`），两者不得混写。
- 不把「未知委托状态」洗成成功：超时、回报延迟、重复回报只查单/查成交对账，不盲目重发；字段 `state` 保持可解释状态。
- 本版所有四通道只在本地模拟账本执行；`demo` / `live` 的展示不代表已接入 OKX 虚拟盘或实盘。

## 10.5 `signal:evidence` 返回字段白名单（#57 / REQ-T4-03）

> 契约来源：`output/issue-57/CONTRACT-v1.md` §2/§4。只读通道，无写通道、无推送订阅；**不复用** `trade:*`。
> 固定样本目录、样本切换（`TRADEKEEL_SIGNAL_SAMPLE`）与固定样本口径见该契约 §5（表内 11 条；正文「12 条」与表的差异已在 `output/issue-57/README.md` §6 记录，待 ArchBot 复核）；ArchBot 复审后才可定稿。

`signal:evidence` 的载荷只允许下列字段，多一个都不行；`output` 是唯一领域事实，**原样透传**，不裁剪、不聚合、不改写：

```text
SignalEvidenceRecord
  record_id           固定样本档案标识（如 S57-S16），不是领域码
  output              SignalEvidenceOutput，见下
  observation         SignalObservationView | null，见下
  context             SignalEvidenceContext，见下

SignalEvidenceOutput（与 StrategyBReplayOutput 逐字段相同，仅 parameter_status 允许为 null）
  sample_id / rule_version / semantics_version / snapshot_id
  parameter_status    {state, frozen, owner_decision_ref} | null（唯一冻结权威）
  params / conclusion / state / signal / invalidation / decision_reasons
  rejection_reason / entry / exits / same_bar_stop_first / trailing_moves
  dust / rule_trace / not_run_reasons / database_dump

SignalObservationView
  setup_confirm_time / direction / zone / previous_extreme / new_extreme
  macd_divergence / rsi_divergence / volume_weakening
  fib_anchor_a / fib_anchor_b / fib_range / trigger_threshold
  current_bar_open_time / current_close
  distance_to_trigger / distance_ratio
  wait_bar_index / wait_max_5m_bars / remaining_bars / expires_at
  （每个字段都可为 null → 缺项；仅 state=waiting_trigger 且 signal=null 时 observation 允许非 null）

SignalEvidenceContext
  instId              string | null（宿主注入；缺省不显示假标的）
  bar                 string | null（宿主注入）
  instrument_provenance  synthetic_fixture | market_data
  kline_jump          preview_only | disabled
```

- 参数校验：不接受任何参数；带参回 `ipc_bad_args`。
- 会话未就绪（未注入只读 session）回 `ipc_internal`，与 `tradeSession?` 同口径、不泄露细节。
- 错误只走既有 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal`；**不经此通道回传任何领域码**。
- 本通道不发起网络请求、不读文件、不写任何状态；冻结状态只按 `parameter_status` 如实展示，不读 owner 文件、不在前端升级。
- 通道名唯一事实源仍是 `src/main/ipc-manifest.ts`；本文、manifest 与测试三处必须同步。

### 10.6 `trade:time-gate-set` 载荷与返回白名单（#188 / REQ-T2-05 · FN-6.4）

> 契约来源：`docs/adr/0009-desktop-ipc-boundary.md`（Accepted）与 #188 实现契约 §2.2 / §2.3。
> 通道名唯一事实源是 `src/main/ipc-manifest.ts`；本文、manifest 与测试三处必须同步。

**入参载荷白名单 `TradeTimeGateSetRequest`**（精确集合，未知字段一律 `ipc_bad_args`；失败不回显被拒值）：

```text
TradeTimeGateSetRequest
  enabled      boolean（必填；true = 启用，false = 关闭。首版界面不提供「启用」入口，协议保留）
  actor        string（必填；`^[A-Za-z0-9_.:-]{1,120}$`，逻辑标识，非凭证、非路径）
  request_id   string（必填；`^[A-Za-z0-9_.:-]{1,120}$`，主进程按它幂等）
  occurred_at  string（必填；RFC3339，可被 `parseTrustedInstant` 解析）
  evidence?    object | null（可选，缺省 null；字段精确等于下列 4 项）

TradeTimeGateSetEvidence
  source        string | null（非空串，≤120 字符）
  observed_at   string | null（RFC3339，可被 `parseTrustedInstant` 解析）
  sync_healthy  boolean | null
  offset_ms     number | null（整数，毫秒）
```

- `evidence` 缺项 / 显式为 `null` / 其子字段缺项 → 按 `null` 归一（返回 `payload` 对应项为 `null`）。
- `evidence` 出现白名单以外的字段（含领域侧 `TrustedClockEvidence.synced_at`）一律 `ipc_bad_args`。
- 跨 IPC 只用逻辑标识：不传路径、凭证、环境变量、DSN。

**返回白名单 `TradeTimeGateSetResult`**（字段与 `config.change` 审计事件一一对应）：

```text
TradeTimeGateSetResult
  action         'config.change'（固定）
  entity_type    'time_gate'（固定）
  entity_id      'time_gate'（固定）
  request_id     string（= 入参 request_id）
  occurred_at    string（= 入参 occurred_at）
  actor          string（= 入参 actor，原样）
  before_state   { enabled: boolean }（变更前开关值）
  after_state    { enabled: boolean }（生效值 = 入参 enabled）
  payload        { source, observed_at, sync_healthy, offset_ms }（入参 evidence，缺项 null）
```

- 幂等：同一 `request_id` 已在 `config.change` / `time_gate` 审计里且结果相同 → 返回与首次相同的结果（`before_state` 取首次审计的 `before_state`），**不重复写审计**；结果不同 → 领域码 `trade_duplicate_id`。
- 错误：边界层 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal`；领域码 `trade_invalid_argument` / `trade_duplicate_id` / `trade_scope_violation` 原码穿透（固定短句，不回显被拒值或命名空间）。
- 该通道只写本机状态库的 `time_gate_config` 与 `config.change` 审计；不发起网络请求、不读凭证。
- 关闭后状态以服务端**下一次快照**为准：本通道返回的是审计结果，不携带也不改 `TradeSnapshot.time_gate`。

### 10.7 `live:health` 返回字段白名单（#66 / REQ-T7-03）

> 契约来源：`docs/adr/0009-desktop-ipc-boundary.md`（Accepted）与 #66 实现契约 v1 + R2 + R3 + R4 + R5。
> 通道名唯一事实源是 `src/main/ipc-manifest.ts`；本文、manifest 与测试三处必须同步。
> 本通道**只读**：不写任何表、不写 `audit_events`、不新增审计 action、不新增对外原因码与阈值常量。

**入参**：不接受任何参数（`args = none`）。主进程按已绑定命名空间（`mode` + `account_id`）取当前作用域；渲染进程不得传 `mode` / `account_id`。

**返回白名单 `LiveHealthView`**（精确集合，多一个字段都不行）：

```text
LiveHealthView
  mode                         string（`sandbox` / `demo` / `live`）
  account_masked               string（掩码账户标识：保留 `acct_` 前缀与末 4 位，其余以 `*` 等长填充；绝不含明文）
  level                        'healthy' | 'degraded' | 'unknown'
  green_safety_allowed         boolean（唯一真值来源：`level === 'healthy'`；渲染层不得自行推断）
  has_reconcile_result         boolean（是否存在至少一次成功对账记录；false 时强制不显示绿色安全）
  last_successful_reconcile_at string | null（ISO 8601 UTC；从未成功对账为 null）
  evaluated_at                 string（ISO 8601 UTC）
  alerts                       LiveHealthAlertView[]（见下）
  new_risk_allowed             false（固定；只读事实，不授予新增风险）
  managed                      false（固定；只读事实，不开启托管）
  data_source                  'synthetic' | 'adapter'（数据来源：本地合成 provider / 真实只读适配器；green 只代表该来源链路自身的健康）

LiveHealthAlertView
  category                     'connection' | 'freshness' | 'consistency' | 'completeness'
  diagnostic                   string（既有 `LiveSyncDiagnostic`，或完整性标签 `rule_checks_not_evaluated`）
  occurred_at                  string（ISO 8601 UTC）
  detail                       string（固定文案；不含价格、数量、凭证、原始异常文本）
  entity_masked                string（脱敏实体标识；无实体时固定 `invalid`）
```

- **不含**：账户号明文、`request_id`、`unknowns[]` 原始数组、堆栈、路径、凭证。
- **错误语义**：只沿用既有稳定码 `ipc_bad_args`（参数非法）与 `ipc_internal`（会话 / 健康服务未就绪，或 `mode` 非 `live`）；**不新增错误码**；`mode` 非 `live` 时**不得**返回伪造的健康结论。
- **失败路径**：渲染层拉取失败必须显示「健康未知」并清空绿色安全状态，不得沿用上一次快照。
