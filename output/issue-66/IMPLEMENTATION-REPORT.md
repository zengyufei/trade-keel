# #66 实现报告 — 实盘只读健康快照、可追踪告警与最后成功对账时间（REQ-T7-03）

口径来源：实现契约 v1（**520 行**，sha256 `cb303393ca6c97464bd62a4a53d78c4a855232abc94d0e7de328006e7f3ec6cb`）。开工前实算行数与 sha256 均相符后才动手；契约未修改、未扩白名单。

## 1. 改了什么

| # | 文件 | 动作 | 契约条款 |
| --- | --- | --- | --- |
| 1 | `apps/desktop/src/trade/live-health.ts` | 新增 | §5 类型逐字实现；§4.1 等级、§4.2 绿色安全、§4.3 告警分类、§4.4 成功时间写入、§4.5 新鲜度 |
| 2 | `apps/desktop/src/main/live-health-service.ts` | 新增 | §6 服务层（端口、fail-closed、事件流、日志行） |
| 3 | `apps/desktop/src/main/live-health-fixture.ts` | 新增 | §6 规则 3 默认路径用本地合成 provider |
| 4 | `apps/desktop/src/trade/index.ts` | **仅追加**导出 | §9.1 仅追加，不改既有导出顺序 |
| 5 | `apps/desktop/scripts/scan-live-health-boundary.mjs` | 新增 | §11 扫描项 + 阳性对照 |
| 6 | `apps/desktop/scripts/drill-live-health.mjs` | 新增 | §10 十场景 + 断言 |
| 7 | `apps/desktop/test/live-health.test.mjs` | 新增 | §12 领域层断言 |
| 8 | `apps/desktop/test/live-health-service.test.mjs` | 新增 | §12 服务层断言 |
| 9 | `apps/desktop/test/fixtures/live-health-*.json`（4 份） | 新增 | §9.1 合成数据 ≥ 3 份 |
| 10 | `apps/desktop/package.json` | **仅追加** `scan:health`、`drill:live-health` | §9.1；§14 新脚本不并入 `npm test` 主链 |
| 11 | `output/issue-66/**` | 新增 | §15 证据包 |

禁区文件**零 diff**（门禁 11 实测，见 `logs/gate-11-whitelist.txt`）。

## 2. 判定口径落地（逐条）

### 2.1 健康等级与绿色安全

- `healthy`：`sync.status==='consistent'` 且 `consistent===true` 且 `unknown_state===false` 且 `rule_checks_evaluated===true` 且快照新鲜（`now - observed_at <= LIVE_SYNC_MAX_DATA_AGE_MS`）且**无任何告警**。
- `unknown`：连接类 / 新鲜度类 / 完整性类告警任一出现，或 `status!=='consistent'`、`consistent!==true`、`unknown_state===true`、`rule_checks_evaluated!==true`。
- `degraded`：连接正常、数据新鲜、对账已执行，但存在一致性类未知条目（`unknowns` 非空且 `unknown_state===false`）。
- **`green_safety_allowed = (level === 'healthy')`**：唯一真值来源，历史成功时间存在 ≠ 当前安全。

### 2.2 告警分类与来源

| category | 触发 | diagnostic | 文案来源 |
| --- | --- | --- | --- |
| connection | 端口读取抛错 | `query_failed` | 服务层固定文案（不含异常原文） |
| connection | 快照来源未验证 | `source_not_verified` | 沿用 #65 `unknowns[].detail` |
| freshness | `now - observed_at > 30_000` | `snapshot_stale` | 健康层固定文案（与 #65 同源措辞） |
| freshness | `observed_at` 缺失 / 不可解析 / `now < observed_at` | `snapshot_time_invalid` | 健康层固定文案（与 #65 同源措辞） |
| consistency | `sync.unknowns[]` 每一条 | 该条 `unknowns[].diagnostic` | **逐条沿用 #65 同名字段**，不另建文案表 |
| completeness | `sync.rule_checks_evaluated === false` | `rule_checks_not_evaluated` | 健康层固定文案（**本层唯一新增标签**） |

实现要点：

1. **分类由诊断标签推导**：`query_failed` / `source_not_verified` ⇒ connection；`snapshot_stale` / `snapshot_time_invalid` ⇒ freshness；其余 ⇒ consistency。这样 #65 产出的未知条目在健康层也能落到正确类别。
2. **同源事实只报一次**：健康层自己判出的快照级新鲜度与 #65 的同名条目属同一事实，去重后只留一条（`snapshot_stale` / `snapshot_time_invalid` 各至多一条）。
3. **一致性告警逐条**：诊断标签、实体、文案三项逐字沿用 #65 `unknowns[]`，条数相等（A-07 实测）。
4. **本层自身告警的固定文案**只有三条（`snapshot_stale` / `snapshot_time_invalid` / `rule_checks_not_evaluated`）；一致性告警一律不走这张表。

### 2.3 时间与新鲜度

- `observed_at` 缺失（`null`）或 `Date.parse` 失败 ⇒ `snapshot_time_invalid`，**不当作「刚刚」**。
- `now < observed_at`（时钟回拨）⇒ `snapshot_time_invalid`（fail closed）。
- `now - observed_at > LIVE_SYNC_MAX_DATA_AGE_MS` ⇒ `snapshot_stale`；**恰好等于 30_000 不算过期**（阈值是上界，调用方不得放大）。
- 阈值**复用** #65 的 `LIVE_SYNC_MAX_DATA_AGE_MS`，本票**未新增**任何数据年龄 / 新鲜度阈值常量（`scan:health` 的「新阈值常量」规则零命中）。

### 2.4 最后成功对账时间

- **仅当 `level === 'healthy'`** 时记录**对账判定通过时刻**（`now`，ISO 8601 UTC），不是 `observed_at`。
- 任何非 healthy ⇒ **保留历史值**（不清空、不覆盖）。
- 按 `TradeScope`（mode + account_id）**分别持有**：持有者绑定命名空间，跨命名空间的结论不写入（`LiveHealthTracker.record` 的作用域守卫）。
- **纯进程内存**，无持久化、无 schema 变更、无 `audit_events`。

### 2.5 服务层

- 端口读取抛错 ⇒ `connection` 告警（`query_failed`）、`level='unknown'`、`green_safety_allowed=false`；**异常原文不进 `detail`、不进日志行**。
- 事件流容量上限 **100** 条（超出丢最旧）；条目按 `(category, diagnostic, entity, occurred_at)` 去重，重复评估不产生重复条目；只读暴露，不提供清库接口（`reset()` 只在 tracker 上）。
- `log_line` 过 `redact()`；只带命名空间标签（`scopeLabel`，不含账户号明文）、等级、计数与追踪标识；不含价格、数量、凭证、原始异常文本。
- `request_id` **一律不含凭证键名**：不合格或含凭证键名时改用派生标识 `req_health_<sha256 前 16 位>`（不回显原文）。
- 默认路径用本地合成 provider：**不读凭证文件、不联网、不落库**；本票服务只接受 `live` 命名空间（`sandbox` / `demo` 直接拒绝）。

## 3. 与契约的对应关系（要点）

| 契约条款 | 落地位置 |
| --- | --- |
| §4.1 等级 | `live-health.ts` 的 `evaluateLiveHealth` 定级段 |
| §4.2 绿色安全 | `const greenSafetyAllowed = level === 'healthy'`（唯一真值来源） |
| §4.3 告警分类 | `categoryOf()` + `evaluateLiveHealth` 的 emit 段 |
| §4.4 成功时间 | `LiveHealthTracker.record()` + 服务层的快照合成 |
| §4.5 时间与新鲜度 | `freshnessDiagnostic()` |
| §5 类型 | 逐字实现（见 §2 与 `live-health.ts` 顶部注释） |
| §6 服务层 | `live-health-service.ts`（端口、fail-closed、事件流、日志） |
| §10 演练十场景 | `scripts/drill-live-health.mjs` |
| §11 扫描 | `scripts/scan-live-health-boundary.mjs` |
| §12 A-01…A-16 | 两个测试文件 |
| §13 N-01…N-08 | `logs/negative/` |
| §14 门禁 12 条 | `logs/gate-*.txt` 与 `logs/gate-summary.json` |
| §15 证据包 | 本目录 |

## 4. 偏差与实现选择（需要冻结方知晓）

| # | 事项 | 选择 | 理由 |
| --- | --- | --- | --- |
| D-1 | `LiveHealthTracker` 的构造 | 需要传入 `TradeScope`（契约未列构造函数） | 契约 §4.4 要求「按 TradeScope 分别持有、互不串用」；绑定命名空间才能在类型之外强制隔离。四个契约成员（两个 getter + `record` + `reset`）全部保留，另加一个只读 `scope` getter |
| D-2 | `evaluateLiveHealth` 的成功时间 | 本轮 healthy 时返回 `now`，非 healthy 时返回 `null` | 契约 §5 的 `LiveHealthInput` 不含历史状态，纯函数无法知道跨轮次历史；跨轮次记忆由 `LiveHealthTracker` 持有，由服务层合成进最终快照（服务层返回的快照在失败时保留历史值，满足 A-09） |
| D-3 | 读失败时的告警组合 | `connection` + `freshness` + `completeness` 三条 | 端口读失败 ⇒ 端口未提供观测时刻（契约 §4.5：缺失 ⇒ `snapshot_time_invalid`）+ 交叉对账未实际执行（#65 的读失败出口 `rule_checks_evaluated=false`）。三条都是同一事实的不同侧面，契约的分类表要求如实列出 |
| D-4 | 健康层自身告警的固定文案 | 三条（`snapshot_stale` / `snapshot_time_invalid` / `rule_checks_not_evaluated`） | 契约要求健康层自己的告警有固定文案且不得含原始异常文本；一致性告警仍逐条沿用 #65 文案，不另建文案表 |
| D-5 | 事件流条目去重 | 按 `(category, diagnostic, entity, occurred_at)` 去重 | 契约 A-16 要求「重复评估不产生重复条目」；`occurred_at` 在一次评估内恒定，故一次评估内的唯一性与四元组一致 |
| D-6 | `request_id` 不合格时 | 改用派生标识而非抛错 | 只读路径的可用性优先；派生标识不含凭证键名且不回显原文，调用方仍可按 hash 对齐 |

## 5. 未验证项（本版不声称）

- **真实 OKX 侧连接健康信号**：本票不引入真实适配器，健康判定完全基于 #65 的只读同步结论与快照级观测时刻。真实侧信号（心跳、连接器状态）映射属后项（契约 §7.5）。
- **跨重启保持**：进程内存不持久化，重启后 `has_reconcile_result=false`、不给绿色安全。跨重启闸门保持归 #68。
- **跨重启可追踪的健康告警**：本票告警只进进程内事件流 + 脱敏日志 + 证据包，不落库（Q-OWN-1，未裁定）。
- **界面呈现**：无 UI、无新 IPC 通道（Q-OWN-2 / Q-OWN-3，归 T8 #81）。
- **真实凭证读取、交易所写接口、托管任务、生产打包**：全部未做。

## 6. 「本版不做」清单

- 不新增对外 `reason_code`、不新增审计 action、不新增 `TradeErrorCode`、不新增阈值常量、不新增 IPC 通道。
- 不写 `audit_events`、不写业务表、不写 `risk_state`、不做任何 schema 变更。
- 不复用 #61 虚拟盘同步路径、不实现重启后闸门、不做最小 UI。
- 不把 `scan:health` / `drill:live-health` 并入 `npm test` 主链（契约 §7.5 后项）。

## 7. git 动作声明

- 未 push、未建 PR、未合并、未改 `origin/main`、未关 issue。
- 0 merge 提交；单亲链；不换基线、不折叠历史、不 amend。
- 提交只用显式路径 `git add <file>`；`node_modules` 临时软链已删除、未进提交。
