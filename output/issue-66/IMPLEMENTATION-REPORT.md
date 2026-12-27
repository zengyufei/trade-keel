# #66 实现报告 — 实盘只读健康快照、可追踪告警、最后成功对账时间与只读健康视图（REQ-T7-03）

契约版本：**v1 + R2 + R3 + R4 + R5 + R6 + R7 + R8 + R9**（冲突处以 R9 为准；R9 未覆盖的旧条款全部有效）。开工前与收尾各实算一次行数与 sha256 均相符（v1 520 行 / R2 235 行 / R3 68 行 / R4 117 行 / R5 220 行 / R6 207 行 / R7 113 行 / R8 72 行 / R9 105 行；摘要见 `README.md`）。契约未修改、白名单未私扩：R2 的通道面由 owner 裁定（tracking item 350），R4 授权 docs 三处机械追加，R5 授权测试追加与 §10.7 定稿；R6 仅更正分支名笔误，R7 / R8 只约束切片 B；R9 开切片 **A+**（生产装配 + 证据刷新），授权文件仅三件（见 §1.3）。

## 1. 改了什么

### 1.1 v1 基础（领域层 + 服务层 + 脚本 + 证据）

| # | 文件 | 动作 | 契约条款 |
| --- | --- | --- | --- |
| 1 | `apps/desktop/src/trade/live-health.ts` | 新增 | §5 类型逐字实现；§4.1 等级、§4.2 绿色安全、§4.3 告警分类、§4.4 成功时间写入、§4.5 新鲜度 |
| 2 | `apps/desktop/src/main/live-health-service.ts` | 新增（R2 追加 `view()`） | §6 服务层（端口、fail-closed、事件流、日志行）；R2 §18.3 视图构造 |
| 3 | `apps/desktop/src/main/live-health-fixture.ts` | 新增 | §6 规则 3 默认路径用本地合成 provider |
| 4 | `apps/desktop/src/trade/index.ts` | **仅追加**导出 | §9.1 仅追加，不改既有导出顺序 |
| 5 | `apps/desktop/scripts/scan-live-health-boundary.mjs` | 新增（R2 扩展） | §11 扫描项 + 阳性对照；R2 §18.7 扩到视图 / preload 桥 / 渲染层 |
| 6 | `apps/desktop/scripts/drill-live-health.mjs` | 新增 | §10 十场景 + 断言 |
| 7 | `apps/desktop/test/live-health.test.mjs` | 新增（R3 追加） | §12 领域层断言；R3 §1 A-17、§2 合成 degraded、A-16 三分支 |
| 8 | `apps/desktop/test/live-health-service.test.mjs` | 新增 | §12 服务层断言 |
| 9 | `apps/desktop/test/fixtures/live-health-*.json`（4 份） | 新增 | §9.1 合成数据 ≥ 3 份 |
| 10 | `apps/desktop/package.json` | **仅追加** `scan:health`、`drill:live-health` | §9.1；§14 新脚本不并入 `npm test` 主链 |
| 11 | `output/issue-66/**` | 新增 | §15 证据包 |

### 1.2 R2 / R3 / R4 / R5 追加（切片 A）

| # | 文件 | 动作 | 契约条款 |
| --- | --- | --- | --- |
| 12 | `apps/desktop/src/main/live-health-view.ts` | 新增 | R2 §18.3 视图模型逐字；§18.4 掩码（`maskLiveAccountId`） |
| 13 | `apps/desktop/src/main/ipc-manifest.ts` | **仅追加** | R2 §18.1 / §18.5①：`IPC_CHANNELS.liveHealth`、`IpcReturnType`、`IpcReturnTypeMap`（纯类型 import）、`IPC_MANIFEST` 末项 |
| 14 | `apps/desktop/src/main/host-ipc.ts` | **仅追加** | R2 §18.1 / §18.9：`live:health` 注册（`guard` 同形保护 + 无参数），错误只回 `ipc_internal` / `ipc_bad_args` |
| 15 | `apps/desktop/src/preload/host-api.ts` | **仅追加** | R2 §18.1：具名方法 `getLiveHealth`，通道名取自清单；`preload.ts` 未改 |
| 16 | `apps/desktop/test/live-health-view.test.mjs` | 新增 | R2 §18.7 新增 4：字段白名单 / 掩码 / 绿安全透传 / 无 `account_id`·`request_id` 字段 |
| 17 | `apps/desktop/test/preload-contract.test.mjs` | **追加断言** | R2 §18.5③ / R5 §2.2：暴露方法集合与清单双向相等；既有路由用例追加 `getLiveHealth` |
| 18 | `apps/desktop/test/ipc-manifest.test.mjs` | **追加 + 计数同步** | R2 §18.5③ / R5 §5：`CONTRACT_CHANNELS` 13、`IPC_MANIFEST.length` 13、可调用 12、参数 schema Map、preload 方法 13 |
| 19 | `apps/desktop/test/ipc-boundary.test.mjs` | **追加断言** | R2 §18.5③：`live:health` 参数校验（`args=none`，传 `mode` / `account_id` 一律 `ipc_bad_args`） |
| 20 | `apps/desktop/test/host-ipc.test.mjs` | **追加 + 无参枚举同步** | R2 §18.5③ / R5 §2.1：注册 / 参数 / 来源 / 非 live 模式 / 视图白名单 / 端口异常六条；既有无参通道数组末尾追加 `live:health` |
| 21 | `docs/architecture/desktop-ipc-contract.md` | **三处机械追加** | R4 §2.1 / §2.2（§3 / §5 行）+ R5 §4.3（§10.7 整节） |

禁区文件**零 diff**（门禁 11 实测，见 `logs/gate-11-whitelist.txt`）；`src/renderer/**`、`contracts/**`、`GLOSSARY.md`、`AGENTS.md`、`preload.ts` 均零 diff。

### 1.3 切片 A+ 生产装配（R9 §1，父 `608f8c9`）

| # | 文件 | 动作 | 契约条款 |
| --- | --- | --- | --- |
| 22 | `apps/desktop/src/main/live-health-wiring.ts` | **新增** | R9 §1.2 / §1.3：`createLiveHealthPort` 把当前会话命名空间适配为 `LiveHealthViewPort` |
| 23 | `apps/desktop/src/main/index.ts` | **仅两处追加**（+1 import 行） | R9 §1.2：构造 `liveHealth` 并传入既有 `registerHostIpc({…})` |
| 24 | `apps/desktop/test/live-health-wiring.test.mjs` | **新增** | R9 §1.4：六条装配用例 |

A+ 只碰上述三文件与 `output/issue-66/**`；R9 §1.2 列出的其余区域（`ipc-boundary.ts`、`ipc-manifest.ts`、`host-ipc.ts`、`src/preload/**`、`src/renderer/**`、`docs/**`）**零 diff**；服务层文件仅在负向复跑时被临时改动并原样还原（sha256 `8656fe64…` 前后一致）。

## 2. 判定口径落地（逐条）

### 2.1 健康等级与绿色安全

- `healthy`：`sync.status==='consistent'` 且 `consistent===true` 且 `unknown_state===false` 且 `rule_checks_evaluated===true` 且快照新鲜（`now - observed_at <= LIVE_SYNC_MAX_DATA_AGE_MS`）且**无任何告警**。
- `unknown`：连接类 / 新鲜度类 / 完整性类告警任一出现，或 `status!=='consistent'`、`consistent!==true`、`unknown_state===true`、`rule_checks_evaluated!==true`。
- `degraded`：连接正常、数据新鲜、对账已执行，但存在一致性类未知条目（`unknowns` 非空且 `unknown_state===false`）。真实路径通常不可达，R3 以**合成**用例覆盖（见 `known-issues.md` §4）。
- **`green_safety_allowed = (level === 'healthy')`**：唯一真值来源，历史成功时间存在 ≠ 当前安全；视图模型原样透传，渲染层不得自行推断。

### 2.2 告警分类与来源

| category | 触发 | diagnostic | 文案来源 |
| --- | --- | --- | --- |
| connection | 端口读取抛错 | `query_failed` | 服务层固定文案（不含异常原文） |
| connection | 快照来源未验证 | `source_not_verified` | 沿用 #65 `unknowns[].detail` |
| freshness | `now - observed_at > 30_000` | `snapshot_stale` | 健康层固定文案（与 #65 同源措辞） |
| freshness | `observed_at` 缺失 / 不可解析 / `now < observed_at` | `snapshot_time_invalid` | 健康层固定文案（与 #65 同源措辞） |
| consistency | `sync.unknowns[]` 每一条（按 R3 §1.2 去重） | 该条 `unknowns[].diagnostic` | **逐条沿用 #65 同名字段**，不另建文案表 |
| completeness | `sync.rule_checks_evaluated === false` | `rule_checks_not_evaluated` | 健康层固定文案（**本层唯一新增标签**） |

实现要点：

1. **分类由诊断标签推导**：`query_failed` / `source_not_verified` ⇒ connection；`snapshot_stale` / `snapshot_time_invalid` ⇒ freshness；其余 ⇒ consistency。
2. **同源事实只报一次（R3 §1.2）**：本层自己判出的快照级新鲜度与 #65 的同 `diagnostic` 条目属同一事实，去重后只留快照级那条；其它 `diagnostic` 的条目仍逐条生成。A-07 因此为条件式，A-17 钉死去重行为。
3. **一致性告警字段逐字沿用 #65 `unknowns[]`**（`diagnostic` / `entity` / `detail`）。
4. **本层自身告警的固定文案**只有三条（`snapshot_stale` / `snapshot_time_invalid` / `rule_checks_not_evaluated`）；一致性告警一律不走这张表。

### 2.3 时间与新鲜度

- `observed_at` 缺失（`null`）或 `Date.parse` 失败 ⇒ `snapshot_time_invalid`，**不当作「刚刚」**。
- `now < observed_at`（时钟回拨）⇒ `snapshot_time_invalid`（fail closed）。
- `now - observed_at > LIVE_SYNC_MAX_DATA_AGE_MS` ⇒ `snapshot_stale`；**恰好等于 30_000 不算过期**（阈值是上界）。
- 阈值**复用** #65 的 `LIVE_SYNC_MAX_DATA_AGE_MS`，本票**未新增**任何数据年龄 / 新鲜度阈值常量（`scan:health` 的「新阈值常量」规则零命中，含渲染层面）。

### 2.4 最后成功对账时间

- **仅当 `level === 'healthy'`** 时记录**对账判定通过时刻**（`now`，ISO 8601 UTC），不是 `observed_at`。
- 任何非 healthy ⇒ **保留历史值**（不清空、不覆盖）。
- 按 `TradeScope`（mode + account_id）**分别持有**：持有者绑定命名空间，跨命名空间的结论不写入（`LiveHealthTracker.record` 的作用域守卫；MY-01 负向证明该守卫受测试保护）。
- **纯进程内存**，无持久化、无 schema 变更、无 `audit_events`。

### 2.5 服务层

- 端口读取抛错 ⇒ `connection` 告警（`query_failed`）、`level='unknown'`、`green_safety_allowed=false`；**异常原文不进 `detail`、不进日志行**。
- 事件流容量上限 **100** 条（超出丢最旧）；条目按 `(category, diagnostic, entity, occurred_at)` 去重；只读暴露。
- `log_line` 过 `redact()`；只带命名空间标签（`scopeLabel`，不含账户号明文）、等级、计数与追踪标识。
- `request_id` **一律不含凭证键名**：不合格或含凭证键名时改用派生标识 `req_health_<sha256 前 16 位>`。
- 默认路径用本地合成 provider：**不读凭证文件、不联网、不落库**；服务只接受 `live` 命名空间。

### 2.6 视图模型与掩码（R2 §18.3 / §18.4）

- `LiveHealthView` 精确 10 字段（`mode` / `account_masked` / `level` / `green_safety_allowed` / `has_reconcile_result` / `last_successful_reconcile_at` / `evaluated_at` / `alerts` / `new_risk_allowed` / `managed`），`alerts[]` 为 5 字段 `LiveHealthAlertView`。
- **不含** `account_id` 明文、`request_id`、`unknowns[]` 原始数组、堆栈、路径、凭证；不新增 `stale` / `ok` 等判定字段。
- `maskLiveAccountId(accountId)`：保留 `acct_` 前缀与末 **4** 位，其余以 `*` 等长填充（总长度不变）；**`body`（前缀之后字符数）≤ 4（含恰好 4）⇒ 全部掩码**、长度不变；输入不合 `ACCOUNT_ID_PATTERN` ⇒ 固定 `acct_****`；**「永不返回明文」优先于「保留末 4 位」**，不引入哈希 / 加密依赖（R9 §3 写死，边界详见 `known-issues.md` §9）。
- 掩码在**主进程侧**完成（`buildLiveHealthView` 构造视图时掩码）；preload / 渲染层不二次掩码、收不到明文。
- 实现细节：视图输入字段用 `rawAccount`（camelCase）接收 `snapshot.account_id`，使视图文件本身不出现被扫描禁止的字段名词元（`scan:health` 规则⑥文本级零命中）。

### 2.7 只读通道与登记（R2 §18.1 / §18.2 / §18.9）

- `live:health`：`renderer-to-main` / `invoke` / `args='none'` / 返回 `LiveHealthView` / preload 方法 `getLiveHealth`；**本票唯一新增通道**（清单 13 条、renderer 可调用 12 条）。
- 通道名唯一事实源 `src/main/ipc-manifest.ts`；`host-ipc.ts` 与 `preload/host-api.ts` 均取 `IPC_CHANNELS.liveHealth`，源码不写自定义字面量（门禁 13 断言；打包产物内联清单常量属预期）。
- `host-api.ts` **无条件**暴露 `getLiveHealth`；`registerHostIpc` 的健康服务依赖为**可选参数**：缺席时仍注册 handler 并回 `ipc_internal`，注册期不抛错、不跳过注册。
- 错误语义只沿用既有稳定码：`ipc_internal`（服务未装配 / 会话未就绪 / `mode` 非 `live`）与 `ipc_bad_args`（参数非法）；**不新增错误码**，`mode` 非 `live` 时**不返回伪造的健康结论**。
- 无 `subscribe` 推送、无自动轮询、无后台定时器；刷新节奏归渲染层（切片 B）。

### 2.8 生产装配适配器（A+）

- `createLiveHealthPort({ currentScope })`：`scope` getter 原样返回当前会话 scope；`currentScope()` 为 `null` ⇒ `IpcBoundaryError('ipc_internal')`。非 live 的拒绝仍由 `host-ipc` 既有检查完成——适配器**不**伪装 sandbox / demo 为 live。
- `view(requestId)`：无会话 ⇒ `ipc_internal`；`mode !== 'live'` ⇒ `ipc_internal`；否则按 `${mode}|${account_id}` **懒构造并缓存** `LiveHealthService`。同 scope 复用同一实例，tracker 历史与事件流在两次拉取间保留；scope 变化立即丢弃旧实例，新 scope 首拉 `has_reconcile_result=false`、`last_successful_reconcile_at=null`。
- **异常归一**：适配器内所有异常（含 `LiveHealthService` 构造抛出的 `TradeError`，如 `trade_scope_violation`）一律转成 `IpcBoundaryError('ipc_internal')`，不让交易领域码经 `toBoundaryError` 暴露到 `live:health`。
- 只读：无定时器、无订阅、不读写凭证、不联网、零写库；无新增字段 / 错误码 / 通道，不改清单与文档。

## 3. 与契约的对应关系（要点）

| 契约条款 | 落地位置 |
| --- | --- |
| v1 §4.1 等级 | `live-health.ts` 的 `evaluateLiveHealth` 定级段 |
| v1 §4.2 绿色安全 / R2 §18.3 透传 | `const greenSafetyAllowed = level === 'healthy'` + `buildLiveHealthView` 原样透传 |
| v1 §4.3 告警分类 / R3 §1.2 去重 | `categoryOf()` + `evaluateLiveHealth` 的 emit 段与去重守卫 |
| v1 §4.4 成功时间 | `LiveHealthTracker.record()` + 服务层的快照合成 |
| v1 §4.5 时间与新鲜度 | `freshnessDiagnostic()` |
| v1 §5 类型 | 逐字实现（见 §2 与 `live-health.ts` 顶部注释） |
| v1 §6 服务层 | `live-health-service.ts` |
| R2 §18.1 通道裁定 | `ipc-manifest.ts` spec + `host-ipc.ts` 注册 + `host-api.ts` 具名方法 |
| R2 §18.3 视图模型 | `live-health-view.ts` 的 `LiveHealthView` / `LiveHealthAlertView` / `buildLiveHealthView` |
| R2 §18.4 掩码 | `live-health-view.ts` 的 `maskLiveAccountId` / `maskLiveEntity` |
| R2 §18.9 降级与失败路径 | `host-ipc.ts` 的 `requireLiveHealthView` / `guardAsync` |
| R4 §2.1 / §2.2 + R5 §4.3 文档三处 | `docs/architecture/desktop-ipc-contract.md` 的 §3 行 / §5 行 / §10.7 |
| R3 §1 / §2 | `live-health.test.mjs` 的 A-17 两条 + 合成 degraded + A-16 三分支 |
| R5 §2 / §5 测试追加 | `host-ipc.test.mjs` / `preload-contract.test.mjs` / `ipc-manifest.test.mjs`（行号见 §4） |
| R9 §1.2 / §1.3 生产装配 | `live-health-wiring.ts` 的 `createLiveHealthPort` + `index.ts` 两处追加 |
| R9 §1.4 装配用例 | `test/live-health-wiring.test.mjs`（六条） |
| R9 §2 负向刷新 | `logs/negative/N-03.log` / `N-06.log` / `N-08.log` + `negative-summary.json` |
| R9 §3 掩码边界 | `live-health-view.ts`（实现未改）+ `known-issues.md` §9 |
| v1 §10 演练十场景 | `scripts/drill-live-health.mjs` |
| v1 §11 / R2 §18.7 扫描 | `scripts/scan-live-health-boundary.mjs` |
| v1 §12 / R3 §1.4–§1.5 / R2 §18.7 A-01…A-17 | 领域层与服务层测试 + `live-health-view.test.mjs` |
| v1 §13 / R3 §3 N-01…N-09 + MY-01 / MY-02 | `logs/negative/` |
| v1 §14 + R2 §18.7 门禁 | `logs/gate-01…14-*.txt` 与 `logs/gate-summary.json` |
| v1 §15 证据包 | 本目录 |

## 4. 测试追加的逐条行号（R5 §5 / §2.1 / §2.2）

| 文件 | 行号 | 追加内容 |
| --- | ---: | --- |
| `test/ipc-manifest.test.mjs` | 34 | `CONTRACT_CHANNELS` 末尾追加 `'live:health'`（13 项） |
| 同上 | 40 | `IPC_MANIFEST.length` 断言 `12 → 13` |
| 同上 | 67 / 69 | `RENDERER_CALLABLE_CHANNELS` 末尾追加 `IPC_CHANNELS.liveHealth`；计数 `11 → 12` |
| 同上 | 101 | 参数 schema `Map` 末尾追加 `[IPC_CHANNELS.liveHealth, { args: 'none', returns: 'LiveHealthView', transport: 'invoke' }]` |
| 同上 | 120–122 区间 | `ALL_PRELOAD_METHODS` 排序期望插入 `'getLiveHealth'`（`getLaunchAtLogin` 与 `getSignalEvidence` 之间，13 项） |
| 同上 | 134–145 | 新增用例：清单末位 / 可调用末位 / spec 形态 |
| `test/host-ipc.test.mjs` | 149 | 既有「无参通道拒收任何参数」数组末尾追加 `IPC_CHANNELS.liveHealth`（循环体与断言体一字未动） |
| 同上 | 412–560 区间 | 新增六条用例（未注入 / 参数 / 来源 / 非 live / 视图白名单 / 端口异常） |
| `test/preload-contract.test.mjs` | 168 | 既有路由用例的 responder 追加 `[IPC_CHANNELS.liveHealth]: liveHealthViewFixture()` |
| 同上 | 186 | 既有调用序列末尾追加 `await api.getLiveHealth();` |
| 同上 | 204 | `invokeChannels` 期望列表按字符串序插入 `IPC_CHANNELS.liveHealth`（`launch-at-login:set` 之后、`signal:evidence` 之前） |
| 同上 | 88–114 / 116–134 / 136–150 | 新增 fixture 与两条独立用例（白名单 / 错误归一） |
| `test/ipc-boundary.test.mjs` | 新用例段 | `live:health` 的 `args=none` 与参数拒绝（R2 §18.5③） |
| `test/trade-time-gate-set-ipc.test.mjs` | — | **未修改**（`git diff` 空，hash-object 记录见 `logs/gate-13-ipc-channel.txt`） |
| `test/live-health-wiring.test.mjs`（A+） | 全文件新增 | R9 §1.4 六条装配用例（无会话 / live 白名单 / 同 scope 复用 / A→B 重建 / sandbox / 异常归一） |

全部为**追加 + 计数同步**：无删除、无 `deepEqual` 降级、无改值、无 `skip`、无排序规避（R5 §1.1 / §1.2）。

## 5. 偏差与实现选择（需要冻结方知晓）

| # | 事项 | 选择 | 理由 |
| --- | --- | --- | --- |
| D-1 | `LiveHealthTracker` 的构造 | 需要传入 `TradeScope`（契约未列构造函数） | v1 §4.4 要求「按 TradeScope 分别持有、互不串用」；绑定命名空间才能在类型之外强制隔离。四个契约成员全部保留，另加只读 `scope` getter |
| D-2 | `evaluateLiveHealth` 的成功时间 | 本轮 healthy 时返回 `now`，非 healthy 时返回 `null` | v1 §5 的 `LiveHealthInput` 不含历史状态；跨轮次记忆由 tracker 持有、服务层合成 |
| D-3 | 读失败时的告警组合 | `connection` + `freshness` + `completeness` 三条 | 端口读失败 ⇒ 无观测时刻 + 对账未执行；同一事实的不同侧面，按契约分类如实列出 |
| D-4 | 自身告警固定文案 | 三条（`snapshot_stale` / `snapshot_time_invalid` / `rule_checks_not_evaluated`） | 契约要求固定文案且不得含原始异常文本；一致性告警仍逐条沿用 #65 |
| D-5 | 事件流去重键 | `(category, diagnostic, entity, occurred_at)` | A-16 要求重复评估不产生重复条目；`occurred_at` 在一次评估内恒定 |
| D-6 | `request_id` 不合格时 | 改用派生标识而非抛错 | 只读路径可用性优先；派生标识不含凭证键名、不回显原文 |
| D-7 | 清单追加方式 | 新联合成员插在既有末成员**之前**、`IPC_MANIFEST` 条目追加在**末尾**；既有行内容与顺序不动 | 保持「仅追加」（diff 0 删除）并满足 I-7 顺序敏感断言：清单末项 == 文档 §3 表末行 |
| D-8 | 视图输入字段命名 | `rawAccount`（camelCase） | 视图文件不得出现 `account_id` / `request_id` 字段名词元（R2 §18.7 规则⑥为文本级扫描）；明文只在服务层内部传递 |
| D-9 | `host-ipc.test.mjs` 的 `setup()` | 追加一行可选透传 `liveHealth: options.liveHealth` | R5 §2.1.5 允许在 `setup()` 内提供最小 stub；`registerHostIpc` 调用点本身未补必填参数，既有用例行为不变 |
| D-10 | `live:health` 的守卫形态 | 追加 `guardAsync`（与既有 `guard` 同形：来源 + 参数校验 → 运行 → 错误归一），错误只映射到 `ipc_internal` | 既有 `guard` 为同步形；健康视图是异步端口读取，不能复用同步包装，故并行追加异步版本，不改既有 `guard` |
| D-11 | §10.7 标题层级 | `### 10.7`（R5 §4.1 定稿；R4 的 `## 10.7` 作废） | 与 §10.1–§10.4 / §10.6 同级；`section()` 两种层级都能解析，不影响 I-7 断言 |
| D-12（A+） | 适配器缓存键 | `${mode}|${account_id}` 字符串键，scope 变化即丢弃旧实例 | R9 §1.3.2 / §1.3.3 要求同 scope 复用、跨 scope 不迁移历史；键与 tracker 的命名空间口径一致 |
| D-13（A+） | `scope` getter 的失败边界 | 只对 `null` 抛 `ipc_internal`；非 live 由 `host-ipc` 既有检查拒绝 | R9 §1.3.1 明确适配器不得把 sandbox / demo 伪装成 live；重复实现拒绝会扩大改动面 |
| D-14（A+） | 装配用例 4 的构造 | scope B 的 provider 首读抛错，使 B 首拉为 `unknown`、`has=false`、`last=null` | `LiveHealthService.evaluate` 在 healthy 首拉时先记成功再出快照，healthy 首拉本身会得到 `has=true`；要让 R9 §1.3.3「历史不迁移」可观测，必须让 B 首拉非 healthy |

## 6. 未验证项（本版不声称）

- **真实 OKX 侧连接健康信号**：本票不引入真实适配器，健康判定完全基于 #65 的只读同步结论与快照级观测时刻。真实侧信号（心跳、连接器状态）映射属后项。
- **跨重启保持**：进程内存不持久化，重启后 `has_reconcile_result=false`、不给绿色安全。跨重启闸门保持归 #68。
- **跨重启可追踪的健康告警**：只进进程内事件流 + 脱敏日志 + 证据包，不落库（Q-OWN-1，未裁定）。
- **界面呈现**：切片 A 只交付视图模型 / 通道 / preload 具名方法与主进程侧测试；`src/renderer/**` 与 V-01…V-10 的界面断言归切片 B，本包不声称已完成。
- **真实凭证读取、交易所写接口、托管任务、生产打包**：全部未做。

## 7. git 动作声明

- 未 push、未建 PR、未合并、未改 `origin/main`、未关 issue。
- 0 merge 提交；单亲链：切片 A+ 实现 `b558b5c2a9b98b6fd9639e6767fbe07d28fde9ef` ← 切片 A 冻结 head `608f8c9` ← `89bef2b` ← `469cb5d` ← `db1e5a6` ← `69765ae` ← `7a4cddd` ← `14eb8a2` ← `827529a`。切片 A 共 7 个提交；切片 A+ **追加 3 个**（实现 + 证据 + 门禁记录），不换基线、不折叠历史、不 amend、不 rebase。
- 提交只用显式路径 `git add <file>`；`node_modules` 临时软链已删除、未进提交。
