# #66 已知问题与「本版不做」清单

## 1. 待 owner 裁定项

### Q-OWN-1（不阻塞本票）健康告警是否需要跨重启可追踪？

- 本票口径：**不落库**。告警只进**进程内只读事件流**（容量 100）+ 主进程脱敏日志 + 证据包；`audit_events` 零写入。
- 若 owner 要求持久化 ⇒ 需在 #39 冻结的六动作中新增一个 action（例如 `health.alert`），**属共享契约变更，必须 owner 裁定并另立票**，并同步更新六动作清单、`audit-event-rules.ts` 的允许集合、相关扫描脚本与 T8 消费者。
- 本票**未**擅自新增 action，**未**复用 `risk.reject` 承载健康告警（健康告警并未拒绝任何风险动作，语义错位会误导 T8 等消费者）。

### Q-OWN-2（不阻塞）界面呈现

模式、健康、告警、最后成功对账时间、绿色安全规则的呈现归 T8 #81（owner 裁定后由界面实现角色承接）。本票**不产出任何 UI 代码、不新增 IPC 通道**。

### Q-OWN-3（提示）票面第一条验收含「展示」

若 owner 要求本票内交付最小呈现，则需**先改 IPC 契约文档并另立票**（ADR-0009：通道表唯一事实源是 `src/main/ipc-manifest.ts`）。默认不做。

## 2. 已知不可达形态

### `degraded` 等级在真实路径上通常不可达

契约 §4.1 已登记：`degraded`（连接正常、数据新鲜、对账已执行，但存在一致性类未知条目且 `unknown_state===false`）在 #65 口径下通常不可达——`unknowns` 非空时 #65 必置 `unknown_state=true`。

- 本票**保留**该等级，是为了让「有未知条目但闸门未置未知」的异常形态可表达。
- **不得**用 `degraded` 替代 `unknown` 给出绿色安全：`green_safety_allowed` 的唯一真值来源是 `level === 'healthy'`，`degraded` 恒为 false。
- 本轮没有构造 `degraded` 的用例（真实路径不可达），其可达性由类型与代码路径保证：只有 `unknowns` 非空、`unknown_state===false`、`consistent===true`、`status==='consistent'`、`rule_checks_evaluated===true` 且无连接 / 新鲜度 / 完整性告警时才会落到该等级。

## 3. 本版不做（契约明令）

- 不写 `audit_events`、不落业务表、不写 `risk_state`、不改 schema。
- 不新增 IPC 通道、不做 renderer / preload / UI。
- 不新增对外 `reason_code`、不新增 `TradeErrorCode`、不新增审计 action、不新增阈值常量（新鲜度复用 `LIVE_SYNC_MAX_DATA_AGE_MS`）。
- 不实现重启 / 休眠恢复后的闸门保持（归 #68）；不写 `risk_state`。
- 不复用 #61 虚拟盘同步路径；`sandbox` / `demo` 不进入本路径（服务层只接受 `live`）。
- 不引入真实 OKX 只读适配器、不读真实凭证、不调用任何交易所写接口、不建托管任务、不含提币 / 划转。
- 不把 `scan:health` / `drill:live-health` 并入 `npm test` 主链（契约 §7.5 后项，与 #69 Q3 同批）。

## 4. 实现期的口径说明（非缺陷，但需要知晓）

1. **读失败会同时产生三条告警**：`connection`（`query_failed`）、`freshness`（`snapshot_time_invalid`，因为端口读失败自然没有观测时刻，契约 §4.5 要求缺失即时间无效）、`completeness`（`rule_checks_evaluated=false`，与 #65 的读失败出口同形）。三条是同一事实的不同侧面，按契约分类如实列出，不做静默合并。
2. **事件流按四元组去重**：`(category, diagnostic, entity, occurred_at)`。同一秒内同一告警重复出现只保留一条；若需要区分多次发生，需由调用方保证 `now` 的推进。
3. **`request_id` 不合格时改用派生标识** `req_health_<sha256 前 16 位>`（不回显原文、不含凭证键名），而不是抛错：只读路径可用性优先，代价是原始标识不再逐字出现在告警里。
4. **健康层自身告警的固定文案**只有三条（`snapshot_stale` / `snapshot_time_invalid` / `rule_checks_not_evaluated`）；一致性告警一律逐条沿用 #65 `unknowns[]` 的 `diagnostic` / `entity` / `detail`，不另建文案表。
5. **N-08 负向变异的形态**：以内存 sink 模拟 `appendAuditEvent` 落库调用（健康层出现写审计行的路径）。A-13 的断言是「健康三文件零落库调用标识」，该变异直接使其变红；由于服务层本身不持有数据库连接，落库调用在运行时不可能真正发生。

## 5. 后项登记

- 真实 OKX 只读适配器 + wire → 语义映射 + 真实连接健康信号（需 owner 授权读真实凭证）。
- 真实侧「连接健康」信号（心跳、连接器状态）到健康告警的映射（本票健康判定完全基于 #65 的只读同步结论与快照级观测时刻）。
- 健康告警跨重启持久化（待 Q-OWN-1 裁定）。
- `scan:health` / `drill:live-health` 并入 `npm test` 主链（与 #69 Q3 同批）。
- `docs/requirements` REQ-T7-03 补基线指向、`GLOSSARY.md` 补术语（归 ArchBot）。
