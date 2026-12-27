# #66 已知问题与「本版不做」清单

契约版本：**v1 + R2 + … + R10 + R11**（冲突处以 R11 为准；R11 未覆盖的旧条款全部有效）。

## 1. 告警去重边界（R3 §1 追认，口径定稿）

**边界形态**：本轮**快照级**新鲜度已判定 `snapshot_stale` 或 `snapshot_time_invalid`，同时 #65 `sync.unknowns[]` 中含**同 `diagnostic`** 的条目。

**触发条件（可复述、可复现）**：

1. `LIVE_SYNC_MAX_DATA_AGE_MS` 判定快照超龄（`now - observed_at > 30_000`）⇒ 快照级 `snapshot_stale`；或观测时刻缺失 / 不可解析 / 时钟回拨 ⇒ 快照级 `snapshot_time_invalid`；
2. 同一轮 #65 同步结论的 `unknowns[]` 中带有一条 `diagnostic` 与上述快照级标签**相同**的条目。

**实现取舍 = 不重复告警，已由契约 R3 追认（R3 §1.2）**：

- 同 `diagnostic` 的 #65 条目不再逐条生成一致性告警，保留快照级那条；
- 其它 `diagnostic` 的条目**仍逐条生成**，不被整类抑制；
- 抑制只影响**重复条目**，不影响 fail-closed：`level` 仍为 `unknown`（或按 §4.1 为 `degraded`），`green_safety_allowed` 仍为 `false`；
- A-07 相应改为条件式（条数 = `unknowns` 条数扣除被抑制条数），并由新增 **A-17** 钉死；负向 N-09 让 A-17 变红，证明该行为受测试保护。

复现用例：`test/live-health.test.mjs`「A-17 去重：快照级 stale 与 #65 同 diagnostic 条目只报一次，其它条目仍逐条」（`observed_at=2026-12-27T00:00:00Z`、`now=2026-12-27T00:00:30.001Z`、`unknowns=[snapshot_stale(pos_live_local_0001), entity_not_confirmed(ord_live_local_0001)]`）。

## 2. IPC 契约文档的归属与授权（R4 §3.5 / R5 §3.4，定稿措辞）

**R4 §3.5 定稿记录**：IPC 契约文档由 ArchBot 起草、切片 A 机械追加，文本逐字取自契约 R4 §2（§10.7 最终文本取 R5 §4.3）；原因：I-7 断言要求文档与清单同批相等（ADR-0009）。仅 `docs/architecture/desktop-ipc-contract.md` 一个文件、仅三处（§3 表尾行 / §5 表尾行 / 文件末尾 §10.7），其它 `docs/**` 零 diff。

**R5 §3.4 定稿措辞（逐字）**：

> `docs/architecture/desktop-ipc-contract.md` §3 约束「上表之外不存在任何通道。新增通道必须先改本文并另立票，不得在实现里临时注册」中的「票」即本票 #66：#66 是 owner 于 2026-12-27 在 tracking item 350 裁定「在本票内加界面」的票，单一只读 `live:health` 通道是该裁定的最小必要接入，本票即该变更的载体，不另立票。文档文本由 ArchBot 在实现开工前起草并冻结（契约 R4 / R5），实现只做逐字机械落地；清单与文档在同一冻结 head 同批相等，满足「先改本文」与「不得在实现里临时注册」两条实质。

**R6 §1 分支名勘误**：R5 §7.1 的分支名是笔误，正确分支为 `zengyufei/trade-keel-66-live-health`（与本工作区实际分支 `refs/heads/zengyufei/trade-keel-66-live-health` 一致）。切片 A 无需任何操作；R5 五项要求继续有效。

**R9 §4 两处措辞澄清（保留，不删）**：① `ipc-boundary.test.mjs` 的 +23/−1 **保留**——R2 §18.5③ 已授权该文件为切片 A 测试面，R5 §2.4「无需改动」只是当时的盘点结论，不构成删除义务；`-1` 为 import 行扩宽，非断言删除。② `host-ipc.test.mjs` 的 `setup()` 追加 `liveHealth: options.liveHealth` **保留**——R5 §2.1#5 允许最小 stub / 可选透传；默认 `undefined` 路径由 `live-health-wiring.test.mjs` 用例 1 覆盖。③ R9 §5 同时更正冻结记录里的 `scan:health` 措辞：**实为 24 类 / 29 命中**（本证据包各文件原本即记录 24 类 / 29 命中，无需改动）。

## 3. 待 owner 裁定项

### Q-OWN-1（不阻塞本票）健康告警是否需要跨重启可追踪？

- 本票口径：**不落库**。告警只进**进程内只读事件流**（容量 100）+ 主进程脱敏日志 + 证据包；`audit_events` 零写入。
- 若 owner 要求持久化 ⇒ 需在 #39 冻结的六动作中新增一个 action（例如 `health.alert`），**属共享契约变更，必须 owner 裁定并另立票**，并同步更新六动作清单、`audit-event-rules.ts` 的允许集合、相关扫描脚本与 T8 消费者。
- 本票**未**擅自新增 action，**未**复用 `risk.reject` 承载健康告警（健康告警并未拒绝任何风险动作，语义错位会误导 T8 等消费者）。

### Q-OWN-2 / Q-OWN-3（已由 owner 裁定关闭，R2）

owner 于 2026-12-27 裁定「在本票内加界面」。本票因此新增**唯一一条只读 `live:health` 通道**（`invoke` / 无参数 / `LiveHealthView` 视图白名单）与主进程侧视图模型、掩码、preload 具名方法；界面呈现归切片 B（`src/renderer/**`，由 ArchBot 组织的界面实现角色在同一分支顺序追加），**切片 A 不写渲染层**。

## 4. 已知不可达形态

### `degraded` 等级在真实路径上通常不可达

契约 v1 §4.1 已登记：`degraded`（连接正常、数据新鲜、对账已执行，但存在一致性类未知条目且 `unknown_state===false`）在 #65 口径下通常不可达——`unknowns` 非空时 #65 必置 `unknown_state=true`。

- 本票**保留**该等级，是为了让「有未知条目但闸门未置未知」的异常形态可表达。
- **不得**用 `degraded` 替代 `unknown` 给出绿色安全：`green_safety_allowed` 的唯一真值来源是 `level === 'healthy'`，`degraded` 恒为 false。
- R3 追加**合成**用例把该分支钉死：`test/live-health.test.mjs`「A-16/A-02 合成 degraded（真实路径不可达）：不给绿色安全、无对账结果、告警逐条仍在」；用例名显式标注合成，避免被误读为真实路径可达。
- R3 负向②复跑（MY-02：`greenSafetyAllowed` 改为 `level !== 'unknown'`）使该用例变红、其余全绿，证明 degraded 分支的绿安全真值受测试保护（日志 `logs/negative/MY-02.log`）。

## 5. 本版不做（契约明令）

- 不写 `audit_events`、不落业务表、不写 `risk_state`、不改 schema。
- **切片 A 不写 `src/renderer/**`**、不做界面呈现；界面归切片 B（依赖切片 A 冻结 head 顺序追加）。
- 不新增第二条 IPC 通道、不做 `subscribe` 推送、不做自动轮询、不引入后台定时器。
- 不新增对外 `reason_code`、不新增 `TradeErrorCode`、不新增审计 action、不新增阈值常量（新鲜度复用 `LIVE_SYNC_MAX_DATA_AGE_MS`）。
- 不实现重启 / 休眠恢复后的闸门保持（归 #68）；不写 `risk_state`。
- 不复用 #61 虚拟盘同步路径；`sandbox` / `demo` 不进入健康语义（通道对非 `live` 模式回 `ipc_internal`，不伪造 healthy）。
- 不引入真实 OKX 只读适配器、不读真实凭证、不调用任何交易所写接口、不建托管任务、不含提币 / 划转。
- 不把 `scan:health` / `drill:live-health` 并入 `npm test` 主链（契约 §7.5 后项，与 #69 Q3 同批）。

## 6. 实现期的口径说明（非缺陷，但需要知晓）

1. **读失败会同时产生三条告警**：`connection`（`query_failed`）、`freshness`（`snapshot_time_invalid`，因为端口读失败自然没有观测时刻，契约 §4.5 要求缺失即时间无效）、`completeness`（`rule_checks_evaluated=false`，与 #65 的读失败出口同形）。三条是同一事实的不同侧面，按契约分类如实列出，不做静默合并。
2. **事件流按四元组去重**：`(category, diagnostic, entity, occurred_at)`。同一秒内同一告警重复出现只保留一条；若需要区分多次发生，需由调用方保证 `now` 的推进。
3. **`request_id` 不合格时改用派生标识** `req_health_<sha256 前 16 位>`（不回显原文、不含凭证键名），而不是抛错：只读路径可用性优先，代价是原始标识不再逐字出现在告警里。
4. **健康层自身告警的固定文案**只有三条（`snapshot_stale` / `snapshot_time_invalid` / `rule_checks_not_evaluated`）；一致性告警一律逐条沿用 #65 `unknowns[]` 的 `diagnostic` / `entity` / `detail`，不另建文案表。
5. **N-08 负向变异的形态**：以内存 sink 模拟 `appendAuditEvent` 落库调用（健康层出现写审计行的路径）。A-13 的断言是「健康三文件零落库调用标识」，该变异直接使其变红；由于服务层本身不持有数据库连接，落库调用在运行时不可能真正发生。
6. **视图不携带追踪标识**：`LiveHealthView` 不含 `request_id`，`alerts[].entity` 改为主进程掩码后的 `entity_masked`；掩码保留 `acct_` 前缀与末 4 位、等长填充（短体边界见 §9），非法输入固定 `acct_****`，不引入哈希 / 加密依赖，掩码结果不得当作可关联标识（界面不得用掩码做主键比较）。
7. **通道注册与依赖可选**：`registerHostIpc` 的健康服务依赖是可选参数，缺席时**仍注册** `live:health` handler 并回 `ipc_internal`（不伪造 healthy、不在注册期抛错）；`src/preload/host-api.ts` **无条件**暴露 `getLiveHealth`。这样既有调用点（含 `trade-time-gate-set-ipc.test.mjs`）无需补参即可全绿。

## 7. 跨票后项（本票不修，已登记）

- **既有 `trade:snapshot` 返回 `account_id` 明文**（`src/trade/trade-ipc-contract.ts` 与 `src/renderer/renderer.ts` 既有字段）：本票不改既有通道、不做全局治理；「渲染进程不得出现账户号明文」在全仓范围当前**不成立**。建议 T8 / 安全票统一（字段裁剪或掩码），归 ArchBot 跟进。
- `docs/architecture/desktop-ipc-contract.md` 既有 §10.5 标题层级偏差（`##` 而其余 §10.x 为 `###`）：与本票无关，R5 §4.1 登记为后项文档清理，本票不修。

## 8. 后项登记

- 真实 OKX 只读适配器 + wire → 语义映射 + 真实连接健康信号（需 owner 授权读真实凭证）。
- 真实侧「连接健康」信号（心跳、连接器状态）到健康告警的映射（本票健康判定完全基于 #65 的只读同步结论与快照级观测时刻）。
- 健康告警跨重启持久化（待 Q-OWN-1 裁定）。
- 界面呈现（切片 B：`src/renderer/**` 健康面板 + `test/renderer-live-health.test.mjs`，V-01…V-10 界面断言）。
- `scan:health` / `drill:live-health` 并入 `npm test` 主链（与 #69 Q3 同批）。
- `docs/requirements` REQ-T7-03 补基线指向、`GLOSSARY.md` 补术语（切片 C，归 ArchBot 独立 doc-only 分支）。

## 9. 掩码边界（R9 §3 写死）

`maskLiveAccountId` 的短体边界以 **R9 §3** 为准（实现位于 `src/main/live-health-view.ts:111`，本票**未改码**；测试已钉死 `acct_abcd → acct_****`）：

- **`body`（`acct_` 前缀之后的字符数）≤ 4（含恰好 4）⇒ 全部掩码**，长度不变；
- **`body > 4` ⇒ 保留末 4 位**，其余（前缀之后部分）以 `*` 填充，总长度不变；
- 优先级：**「永不返回明文」高于「保留末 4 位」**——`body === 4` 时两条规则互斥，取前者；
- 非法输入（不合 `ACCOUNT_ID_PATTERN`）⇒ 固定 `acct_****`。

R2 §18.4 的「剩余可保留字符不足 4 位」措辞以 R9 本条为准；`docs/architecture/desktop-ipc-contract.md` §10.7 **不改**（现有「绝不含明文」已足以覆盖）。

## 10. 切片 A+ 的其他记录

- **服务层负向刷新（R9 §2 / A++ 复核）**：N-03 / N-06 / N-08 在 A+ head 首次刷新（`8656fe64…00e5d`），A++ head 因 `source` 字段再次刷新为 `ea16f21e…df95f5`；三条均还原一致、`git diff` 为空、复跑 28/28 绿；红集与 ReviewBot 一致。新增来源校验负向记录见 §11。
- **生产装配已通；当前数据来源为本地合成 provider（v1 §6 规则 3）；真实只读适配器为后项，接入后视图 `data_source` 由 `'synthetic'` 变为 `'adapter'`**。无会话 / 非 live 仍回 `ipc_internal`，不伪造 healthy。界面呈现（含 R11 §1.3 来源徽章）归切片 B。
- **视图第 11 字段 `data_source`（R11 §1.1）**：仅 `'synthetic' | 'adapter'`，位于字段末尾；来源只透传 `provider.source`，不按 `name` / 模式 / 配置推断。`green` 只代表该来源链路自身健康。

## 11. R11 更正记录（证据措辞与负向编号）

**更正前后文（`known-issues.md` §10「生产装配已接通」条）**：

- 更正前（A++ 前，错误）：`生产装配已接通：index.ts 传入 liveHealth 后，真实应用里 live:health 具备真实数据来源；无会话 / 非 live 仍回 ipc_internal，不伪造 healthy。`
- 更正后（R11 §2.2）：`生产装配已通；当前数据来源为本地合成 provider（v1 §6 规则 3）；真实只读适配器为后项，接入后视图 data_source 由 'synthetic' 变为 'adapter'。`

**负向编号冲突说明**：派单要求「新增 N-09」，但既有 R3 负向 **N-09**（移除快照级新鲜度去重，目标 `src/trade/live-health.ts`）编号已被占用。为不覆盖既有证据，本次来源校验负向记录编为 **`N-09R11`**（日志 `logs/negative/N-09R11.log`）；既有 `N-09` 原样保留。
