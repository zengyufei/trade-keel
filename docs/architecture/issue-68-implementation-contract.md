# #68 实现契约 v1.5 —— 崩溃与休眠恢复保持新增风险关闭（REQ-T7-05）

> 状态：**v1.5（定稿，替代 v1.4 及更早）** · 作者：ArchBot（系统架构） · 日期：2026-12-27
> 基线：`origin/main` = `76e585d2baf7c39aa10dc32f589100b75425b4ba`（#66 收口后），对象 `apps/desktop`（T 系列正式应用）
> 上游：PMBot #68 准入（`#68 comment 8116624221`）· 前置 #66/#65/#67/#69 均 CLOSED
> 本文件即本票**唯一实现契约**；冻结后任何口径变化出新版本（v1.6、v1.7…），不就地编辑本版。
> v1.1 相对 v1 的变更：§2 负向断言表述精确化；§8 A-03/A-04 标注各自可证明范围；§12 L-2 挂跟进票 #233；§5 白名单新增 `src/main/trade-session.ts` 一行只读访问器（复用会话既有 `TradeRepository`，不建第二个数据库连接）。实现范围除这一行外不变。
> v1.2 相对 v1.1 的变更：新增 §5.1 `repository` 访问面复核判据（基线 `76e585d` 实算 38 行 / 4 文件，只判增量、基线命中不判阻断）；实现范围与断言不变。
> v1.3 相对 v1.2 的变更：§5 / §5.1 / §6 把 `trade-session.ts` 的只读访问器由 `get repository()` 改为 `get recoveryRepository()`。原因：TS 同名字段与 accessor 冲突（`TS2300 Duplicate identifier`），PMBot 在工作区 tsc 探针实测确认；按方案 D 落地——不改私有字段、不绕过 `private`、不加第二数据库连接。实现范围其余与断言 A-01…A-18 / V-01…V-06 不变。
> v1.4 相对 v1.3 的变更：只订正 §6 `dispose()` 的文字自述（原文「退订 + 幂等」把端口退订错归给服务，而服务不持有端口，退订由 `index.ts` 的 `releasePower()` 成对完成）。把职责写清为「释放内部状态 + 幂等；端口退订归装配层」。**实现范围、切片 A/B 已冻结代码、断言 A-01…A-18 / V-01…V-06、门禁与顺序全部不变**；切片 A（`7ec63ca`）按 v1.3 的落地与 v1.4 文字完全一致，无需返工。
> v1.5 相对 v1.4 的变更：只订正 §7 `occurred_at` 的精度口径（原文「ISO 8601 秒」来自秒级假端口，与生产端口注入的毫秒时钟不符，且按秒合并会与 A-06「resume 每次恰一条」相冲突）；并把复核确认的两项限制写入 §12（L-4 `index.ts` 装配层接线无自动化用例、L-5 `currentScope`/`gateFor` 抛错路径不 disarm 的前置条件）。**实现、断言 A-01…A-18 / V-01…V-06、白名单、门禁与顺序全部不变**；切片 A（`7ec63ca`）无需返工。

---

## §1 依据与基线（架构侧只读核对，已核实）

| 编号 | 事实 | 证据（main 76e585d 实测） |
| :--- | :--- | :--- |
| F-1 | `apps/desktop` 全仓无电源生命周期接入 | `grep -r powerMonitor apps/desktop/src` 命中 0；仅 `prototypes/desktop-spike/src/power/power-bridge.ts` 有 HostPowerBridge（写 host stdin，不属正式应用） |
| F-2 | live 无重启恢复路径 | `recoverAfterRestart`（`src/trade/recovery.ts:242`）生产调用点仅 `src/main/demo-sync-service.ts:231`（demo） |
| F-3 | 闸门 `TradingArmGate` 内存态、默认 false、无持久化 | `src/trade/recovery.ts:749-774`；`arm()` 生产调用点 0（仅测试与策略回放 `strategy-a-v01.ts:670`、`strategy-a-v02.ts:1101`、`strategy-b-v01.ts:515`、`live-safety.ts:259`） |
| F-4 | 未 arm 时 `increase_risk` 拒绝码为 `risk_trading_disarmed` | `src/trade/recovery.ts:678-702` + `src/trade/live-sync.ts:192,715` |
| F-5 | live 零落库（#65 裁定）⇒ 重启后恢复输入只能是重新拉取只读同步/健康，不是本地账本 | 复用 #65 结论，无本地 live 账本 |
| F-6 | 呈现面已就绪：`live:health` 提供 view/loading/failure（R8），`LiveHealthView` 11 字段白名单、`green_safety_allowed` 唯一绿色真值 | `src/main/live-health-view.ts`；`src/main/ipc-manifest.ts:43,201`；`src/renderer/renderer.ts:590-692`（首载 + visibilitychange 触发，无轮询） |
| F-7 | 健康「本次运行内成功对账」由 `LiveHealthTracker` 内存持有，`reset()` 已存在 | `src/trade/live-health.ts:262-300`；`src/main/live-health-service.ts:273-278` |
| F-8 | 审计 `action` 六值枚举：`order_intent.submit / order.cancel / risk.reject / protection.update / config.change / host.toggle`；已落库四个 | `docs/architecture/t2-execution-contract.md:268,283`；#67 已用 `host.toggle`（entity `trading_arm_gate`）与 `config.change`（entity `live_reconcile`），见 `src/main/live-safety-service.ts:284-312,451-481` |
| F-9 | 渲染层已有首载/可见性触发刷新，可复用为「唤醒后重拉」，无需新通道 | `src/renderer/renderer.ts:590-692` |
| F-10 | 既有门禁名：`typecheck` / `test`(build+node --test+scan:ipc+scan:storage+scan:trade) / `scan:credential` / `scan:live` / `scan:safety` / `scan:compat` / `scan:health` / `evidence:marker` / `drill:live-health` / `drill:live-safety` / `build` | `apps/desktop/package.json` |

---

## §2 范围与不做

**做**：崩溃重启 / 睡眠唤醒 → 先重新同步只读账户与健康 → 对账完成前新增风险关闭 → 仅显式动作可恢复。
含：电源事件接入（suspend/resume）、恢复窗口闸门保持关闭、恢复可审计且脱敏、自动化断言（两项负向：**对账成功不自动 arm**、**恢复路径写接口调用计数 0**）。

**不做（硬边界）**：
1. 不接真实 OKX、不读真实凭证、不调任何下单/撤单/改单/保护单写接口、不含提币与划转；
2. 不新增 `halt_flags` 值、不改风控停机语义；T8 托管启停（#74/#224）不在本票；
3. 不新增 IPC 通道、不新增 `LiveHealthView` 字段、不新增错误码、不新增阈值常量；
4. 不新增审计 `action`；不写任何新表、不做数据迁移；
5. 不提供生产级「重新 arm」UI 入口（见 §12 Q-68-1）。

---

## §3 六项裁定（A1–A6）

### A1 powerMonitor 接入形态 —— 裁：**可注入端口（`PowerLifecyclePort`），主进程只在 `index.ts` 注入真实实现**
- 理由：与既有端口惯例一致（`LiveHealthSnapshotProvider`、`LiveReadOnlyQueryPort` 均注入 + 假端口）；睡眠/唤醒在 CI 与离屏测试中无法真实触发，注入是唯一可断言路径；#108 的 `HostPowerBridge` 只证明「能力要收口成端口」，不证明「主进程内联注册」。
- 结论：新文件 `src/main/power-lifecycle-bridge.ts` 提供
  - 类型 `PowerLifecycleEvent = { kind: 'suspend' | 'resume'; occurred_at: string }`
  - `PowerLifecyclePort = { name: string; writable: false; subscribe(listener: (e: PowerLifecycleEvent) => void): () => void }`
  - `createElectronPowerLifecyclePort({ powerMonitor, now })`：注册 `suspend` / `resume` 两个事件，返回的退订函数**一次调用即移除这两者**（成对注册与移除）；真实实现只能在 `app.whenReady()` 之后构造（`powerMonitor` 未 ready 时不可用）
  - `createFakePowerLifecyclePort({ now })`：测试/演练用，`emit(kind)` 驱动，`listenerCount` 只读观测
- 监听注册**成对**：`subscribe` 在 `index.ts` 窗口创建处调用，退订在 `before-quit` 与 `window-all-closed` 两处调用（幂等，重复调用无损失）；一个进程一个订阅，不按窗口重复注册。
- 被否方案：①主进程内联 `app.whenReady()` 里直接 `powerMonitor.on` —— 测试只能靠真睡眠或桩全局，离线不可断言，且退订散落；②渲染层监听（不可用，渲染层无电源权限）。代价：端口多一层文件，但换来可注入与成对生命周期。

### A2 唤醒后闸门处置 —— 裁：**suspend 与 resume 都即时 disarm；arm 只能由显式用户动作**
- 理由：fail-closed。resume 时若先等对账再决定，中间窗口 armed=true，违反「对账完成前新增风险关闭」。suspend 时进程仍活，睡眠期间同样不得 armed。
- 结论：
  - `suspend` 到达 → 同步 `disarm()`（不 await 任何 IO、不联网、不查对账）
  - `resume` 到达 → 再次 `disarm()`（幂等；已 false 则状态不变、不写审计）
  - 对账成功**不**自动 arm；本票不实现生产 reengage（入口归 #74/#224），只保证「不自动放开」
- 被否方案：①保持 armed 但阻断至对账成功——需在阻断期引入新 reason_code 与文案，且 armed=true 内存态与「关闭」语义冲突，审计会记录 armed 前后不变而实际不可交易，易误读；②resume 后等对账完成自动复位——直接违反「仅显式动作可恢复」。代价：用户必须再按一次启用；对 live 当前无生产入口的现实无实际损失（F-3）。

### A3 「对账成功」判据 —— 裁：**以 `live:health` 的 evaluate 结果为准：`level === 'healthy' && has_reconcile_result === true`，且该成功必须是唤醒后重新建立的**
- 理由：`live:health` 已有唯一真值来源（R8/R11）与本次运行内口径（#66 收口结论）；另建判据会产生第二真值。
- 结论：resume 时让健康持有者失效（§5 的 `invalidate`），使 `has_reconcile_result` 归零；下一次 `live:health` 读取重新 evaluate，成功才算「唤醒后对账成功」。判据**只用于呈现**，绝不作为 arm 条件。
- 被否方案：①复用 `live-sync` 的 status 一致——`live-sync` 不区分健康等级与新鲜度，判据更弱且要新增聚合；②只看同步 status 一致——无法覆盖一致性/完整性未知。代价：唤醒后第一次读取承担一次只读同步（可接受，本来就要重拉）。

### A4 审计落点 —— 裁：**复用既有 `host.toggle`（entity_type `trading_arm_gate`）与 `config.change`（entity_type `live_reconcile`）；不新增 action**
- 结论：
  - disarm 有状态变化 → `host.toggle`，`before_state {armed: true}`、`after_state {armed: false}`、`payload {kind: 'lifecycle', event: 'suspend'|'resume'}`、`reason_code: null`、`request_id` 形态合法（§7）
  - resume 事件到达 → 一条 `config.change` / `live_reconcile`，`after_state {status: 'unknown'}`、`payload {status: 'unknown', reference: <事件标识>}`（表示「唤醒后尚未确认一致」；后续成功不追加事件，成功由 `live:health` 呈现）
  - 状态未变（已 disarmed）→ **不写** `host.toggle`（幂等，与 #67 `changed:false` 一致）
- 被否方案：新增 `lifecycle.*` action —— 违反 F-8 六值白名单，且 #39 审计口径会多一个未验收路径。代价：`host.toggle` 语义扩容（从手工切换扩到生命周期切换），以 `payload.kind` 区分，不改表、不改枚举。

### A5 呈现面 —— 裁：**完全复用 `live:health` 的 view/loading/failure 与 11 字段；不新增通道、不新增字段**
- 结论：
  - 主进程：resume 后使健康服务失效（丢弃缓存实例与本次运行内成功记录），下一次读取重新 evaluate；失败即 `unknown`（不伪造 healthy）
  - 渲染层：`loadLiveHealth()` 起步先渲染 `loading`（既有，绿立即清除）；在既有 `visibilitychange` 之外**新增 `window` `focus` 触发**（唤醒后窗口取得焦点即重拉），一行级改动，无新通道
  - 「待对账 / 读取中」由既有 `kind: 'loading'` 与 `view.level !== 'healthy'` 呈现，不新增文案键；`data_source` 徽章照旧
- 被否方案：新增推送通道（main → renderer 的「生命周期事件」消息）——违反 §2.3，且要动 `ipc-manifest`/`preload`/契约三处并升 R 版本；本票不做。代价见 §12 L-1（窗口全程可见且不聚焦的唤醒路径可能残留上一帧）。

### A6 写入边界与门禁增量 —— 见 §5 与 §9；禁区不变（renderer 通用 IPC、凭证、写接口、`docs/**`、`contracts/**`、根方案文档）
- 新文件落点：领域层 `src/trade/`、主进程 `src/main/`、脚本 `scripts/`、证据 `output/issue-68/`。
- 扫描增量：新增 `scripts/scan-live-recovery-boundary.mjs`（形态照 `scan-live-safety-boundary.mjs`：零写接口字面量、领域层只相对 import、禁网络、禁 `process.env`、禁凭证占位字面量、禁 renderer→main 运行时引用），带阳性对照自检。`PowerLifecyclePort` 的成员白名单固定为 `{ name, writable, subscribe }`，任何多出成员计为违规（同 #66/#67 端口白名单纪律，`writable: false` 与类型级断言同在）。
- 演练增量：新增 `scripts/drill-live-recovery.mjs`（假端口驱动 suspend/resume/重复/失败/中途再睡五场景，输出 `output/issue-68/` 证据）。

---

## §4 状态机与事件语义

状态只有两态：`armed ∈ {true, false}`（内存，无持久化）。

| 事件 | 前置 | 动作（顺序固定） | 审计 | 后置 |
| :--- | :--- | :--- | :--- | :--- |
| E-STARTUP | 进程启动 / live 会话建立 | 构造闸门（默认 false） | 无（无状态变化） | armed=false；`has_reconcile_result=false` |
| E-SUSPEND | 任意 | ① `gate.disarm()` ② 健康失效 ③ 写审计（失败只记日志） | `host.toggle`（仅当 armed 由 true→false） | armed=false |
| E-RESUME | 任意 | ① `gate.disarm()` ② 健康失效 ③ 写审计 | `host.toggle`（仅当 true→false）+ `config.change/live_reconcile`（每次 resume 一条） | armed=false；`has_reconcile_result=false` |
| E-REPEAT | 同 kind 多次 | 同 E-SUSPEND/E-RESUME，状态幂等 | 状态未变不写 `host.toggle`；`config.change` 按 `request_id` 幂等 | 不变 |
| E-EVAL-OK | 唤醒后第一次成功 evaluate | 只更新健康呈现 | 无（`live:health` 只读，不写审计） | armed 仍 false |
| E-EVAL-FAIL | evaluate 抛错/非 healthy | 呈现 unknown | 无 | armed 仍 false |
| E-REARM | 显式用户动作（本票不接生产入口） | 走 #67 `LiveHaltControl` 顺序（审计成功才 arm） | `host.toggle` | armed=true |

**顺序纪律**：E-SUSPEND/E-RESUME 的 `disarm` 必须在任何 IO（审计写库、网络）之前完成；审计失败**不得**回滚 disarm、不得保持 armed、不得向 IPC 抛错，只写脱敏日志。这与 #67「审计成功才 commit」相反，理由：用户切换的审计是操作证据，失败不应假装成功；生命周期 disarm 是 fail-closed 保护，不能因审计失败放弃保护。

**事件丢失**：以「事件到达即关闭」为准，不以事件计数/时钟推断状态；丢失时保持当前值（缺口见 §12 L-2）。

---

## §5 模块与写入边界

### 切片 A（BackendBot，非界面）
| 文件 | 动作 | 说明 |
| :--- | :--- | :--- |
| `src/trade/live-recovery.ts` | 新增 | 领域层：`RecoveryLifecycle` 纯状态机（`onSuspend` / `onResume` / `snapshot`）、`isReconcileSuccess({level,has_reconcile_result})` 判据纯函数；零 IO、零 import 外目录 |
| `src/main/power-lifecycle-bridge.ts` | 新增 | `PowerLifecyclePort` + 真实/假两种实现（§3 A1） |
| `src/main/live-recovery-service.ts` | 新增 | 主进程编排：事件 → disarm（安全优先）→ 审计（`host.toggle`/`config.change`，幂等）→ 健康失效；无 live 会话时只记日志、不写审计 |
| `src/main/live-recovery-wiring.ts` | 新增 | 装配：从 `currentScope()` 取 live 会话，按 `${mode}\|${account_id}` 建/缓存 `TradingArmGate`（同 scope 同一实例，scope 变化丢弃旧实例），串联 repository / health invalidate；无会话时返回空操作服务（`handle` 只记日志） |
| `src/main/live-health-service.ts` | 改（增量） | 新增 `invalidate()`：清 `LiveHealthTracker`（`reset()`）并置「下次读取重新评估」；不改 `view` 输出形状 |
| `src/main/live-health-wiring.ts` | 改（增量） | 新增 `invalidate()`：丢弃缓存实例（下次读取新建，历史事件流一并重置，属预期） |
| `src/main/trade-session.ts` | 改（一行） | 只新增只读访问器 `get recoveryRepository(): TradeRepository { return this.repository; }`（v1.3 裁定）：同名字段与 accessor 在 TS 不成立（TS2300），故访问器**改名**、字段不动；复用会话既有 `SqliteDriver` / `TradeRepository`，**不得**在 `index.ts` 另建第二个数据库连接；不改其它逻辑与接口 |
| `src/main/index.ts` | 改（接线） | 创建 power 端口、注入 recovery 服务、`subscribe` 一次、`before-quit`/`window-all-closed` 退订 |
| `test/power-lifecycle-bridge.test.mjs` | 新增 | 端口契约与成对退订 |
| `test/live-recovery.test.mjs` | 新增 | 领域状态机与判据 |
| `test/live-recovery-service.test.mjs` | 新增 | 编排 + 审计 + 幂等 + 安全优先次序 |
| `test/live-recovery-wiring.test.mjs` | 新增 | 装配、无会话降级、健康失效 |
| `scripts/scan-live-recovery-boundary.mjs` | 新增 | 边界扫描 + 阳性对照自检 |
| `scripts/drill-live-recovery.mjs` | 新增 | 五场景演练 → `output/issue-68/` |
| `apps/desktop/package.json` | 改（仅两行） | 新增 `scan:recovery`、`drill:recovery` 两个 script；不改依赖、不改其它 script |
| `output/issue-68/**` | 新增 | 证据包（不含凭证、不含账户明文） |

### 切片 B（FrontendBot，界面）
| 文件 | 动作 | 说明 |
| :--- | :--- | :--- |
| `src/renderer/renderer.ts` | 改（增量） | 增加 `window` `focus` 触发 `loadLiveHealth()`（与既有 visibilitychange 并列）；不改 loading/view/failure 判别 |
| `test/renderer-live-health.test.mjs` | 改（增量） | 新增唤醒相关渲染断言（V-01…V-05） |
| `output/issue-68/slice-b/**` | 新增 | 证据包 |

**禁止**：任何一方改 `ipc-manifest.ts`、`host-ipc.ts`、`preload/host-api.ts`、`LiveHealthView` 字段、`docs/**`、`contracts/**`、根《交易系统技术实现方案.md》；`package.json` 只允许 §5 表格所列两条 script 行，不得改依赖与其它 script；不得新建通道。

---

## §5.1 复核判据：`repository` 访问面（v1.2 新增，阻断项）

基线 `76e585d` 上 `git grep -n '\.repository' HEAD -- apps/desktop/src/main` 实算命中 **38 行 / 4 文件**（ArchBot 于 2026-12-27 在基线树实测）：

| 文件 | 命中行数 | 性质 |
| :--- | :--- | :--- |
| `src/main/account-mode-compat-service.ts` | 7 | 既有服务自持 repository（审计 / 事务） |
| `src/main/demo-sync-service.ts` | 3 | demo 同步自持 repository |
| `src/main/live-safety-service.ts` | 10 | #67 演练服务自持 repository（审计 / 事务） |
| `src/main/trade-session.ts` | 18 | 会话自持 repository（业务读写） |

口径（**只判增量，基线命中不判阻断**）：
1. 基线 38 行 / 4 文件的命中集合**必须保持**：不得删除、不得改写引用形态来规避判据；行号可随本切片改动平移（本切片不触碰前三文件）。
2. 允许**新增**命中只落在两处：`src/main/live-recovery-service.ts`（经注入的 `repositoryFor` 调 `appendAuditEvent` / `findAuditEventByRequest`、及 `inTransaction()` / `writeTransaction()` 事务判断）与 `src/main/index.ts`（取会话既有 repository 实例并按 `scopeEquals` 校验命名空间）。
3. `src/main/trade-session.ts` 的新增命中只允许**一行**（`get recoveryRepository()` 的 `return this.repository;`，该文件合计 19 行）；访问器名固定为 `recoveryRepository`，`index.ts` 只用该名访问，不得用类型断言绕过 `private`。被否方案：A 私有字段改名（19 行机械替换）、B 类型断言读私有字段（绕过封装）、C 删 `private` 改公开字段（API 面无用途命名）。
4. 其它任何文件的新增命中、或新增命中用于读写以外的用途（建第二个 `SqliteDriver` / `TradeRepository`、改 schema、数据迁移、绕过审计）→ **阻断**，停并回契约冲突，不在实现内解释。
5. 复核命令与实现者自查命令同一口径：`git grep -c '\.repository' HEAD -- apps/desktop/src/main`，按文件计数与上表比对；差异逐条解释。
6. 既有扫描脚本不得为放行本切片而改动；新 `scan-live-recovery-boundary.mjs` 只扫本切片五个文件（`src/trade/live-recovery.ts`、`src/main/power-lifecycle-bridge.ts`、`src/main/live-recovery-service.ts`、`src/main/live-recovery-wiring.ts`、`scripts/drill-live-recovery.mjs`），不把 `live-health-*` 等既有文件纳入新规则。

---

## §6 接口与错误语义

```ts
// src/main/power-lifecycle-bridge.ts
export interface PowerLifecycleEvent { readonly kind: 'suspend' | 'resume'; readonly occurred_at: string }
export interface PowerLifecyclePort {
  readonly name: string;             // 'electron_power_monitor' | 'fake_power_lifecycle'
  readonly writable: false;
  subscribe(listener: (event: PowerLifecycleEvent) => void): () => void;
}

// src/main/live-recovery-service.ts
export interface LiveRecoveryOptions {
  readonly currentScope: () => TradeScope | null;   // 无 live 会话返回 null
  readonly gateFor: (scope: TradeScope) => TradingArmGate;   // 同一 scope 返回同一实例
  readonly repositoryFor: (scope: TradeScope) => TradeRepository | null;  // 由 index.ts 取当前 TradeSession 的既有 repository（v1.3：经 trade-session 的 `get recoveryRepository()`，不建第二连接）
  readonly invalidateHealth: () => void;
  readonly log: (message: string) => void;
  readonly now: () => string;
}
export interface LiveRecoveryService {
  handle(event: PowerLifecycleEvent): void;   // 同步、不返回 Promise、不抛错（内部吞并 + 日志）
  dispose(): void;                            // 释放内部状态 + 幂等；端口退订归装配层（见下）
}
```

**端口订阅生命周期（v1.4 订正）**：端口订阅由装配层 `index.ts` 在 `whenReady` 后建立（`powerPort.subscribe(e => liveRecovery.handle(e))`），对应退订只能由同一处的 `releasePower()` 完成——该函数在 `window-all-closed` 与 `before-quit` 双处调用，内部为「退订一次 + `liveRecovery.dispose()`」，重复调用无损（幂等）。因此 `LiveRecoveryService` 不持有端口、**不承担退订**；`dispose()` 只释放自身内部状态并幂等。A-15 以「退订后两端事件都停止、`listenerCount === 0`、重复退订无损失」观测这一分工，不以「服务内部退订」为判据。

**错误语义**：`handle` 对任何输入都**不抛出**（非 live 会话、非法 scope、审计失败、健康失效失败 → 一律记脱敏日志后继续）；不新增错误码；`live:health` 读取仍只可能返回 `ipc_internal`（既有）。`request_id` 形态须满足既有 `^[A-Za-z0-9_.:@-]{1,128}$`（`live-safety-service.ts` 的 `CONTEXT_IDENTIFIER`）；`occurred_at` 无法解析时实现可兜底为固定时刻（须仍满足该形态），但 disarm 必须先于任何审计/IO 完成，兜底不改变「先关闭新增风险」的语义。

---

## §7 审计口径（脱敏）

- `request_id`：`lifecycle:<kind>:<occurred_at>`（`occurred_at` 为可解析的 ISO 8601 字符串：生产端口取注入时钟原值，毫秒精度；假端口为确定性取秒级）。幂等以**出现完全相同的 `occurred_at` 字符串**为准，不按「同一秒」合并——同一秒内不同毫秒的两次事件视为两次，A-06「resume 每次写恰一条 `config.change`」依赖该粒度；重放同串事件仍返回首次、不重复落库。
- `event_id`：`host.toggle:${request_id}` / `config.change:lifecycle:${request_id}`（前缀与 #67 同风格）。
- `actor`：`lifecycle:power`（固定字面量，不含机器名/账户）。
- `entity_type` / `entity_id`：`trading_arm_gate` + scope 标识（`"${mode}:${account_id}"`，与 #67 `entityIdOf` 同口径）；`live_reconcile` + scope 标识。该标识是内部命名空间标识（既有审计口径），不是交易所账户号、不是凭证；呈现面、日志文案与错误文本仍不得出现账户号明文。
- `payload`：只允许 `{kind, event}` 与 `{status, reference}`；**不得**出现账户号明文、凭证值、价格、数量、路径、堆栈、原始异常文本。
- 写入口：只走 `TradeRepository.appendAuditEvent`（禁裸 SQL）；无 live 会话时不伪造 scope、不写审计。

---

## §8 断言清单（可观察）

### 后端 A-01…A-18（BackendBot 交付，ReviewBot 独立复核）
| 编号 | 断言 | 观察点 |
| :--- | :--- | :--- |
| A-01 | `suspend` 到达 → `gate.isArmed === false`，且 disarm 先于任何审计写库（注入慢写库仍先 disarm） | 领域 spy / 编排时序 |
| A-02 | `resume` 到达 → `gate.isArmed === false`（幂等：先 false 仍 false） | 同上 |
| A-03 | 启动即 `armed=false`，启动不写审计（事件数 0）。**本断言只证明「启动即关闭」，不证明「电源事件不到达仍关闭」**（后者见 §12 L-2） | 假库计数 |
| A-04 | armed=false 时 `increase_risk` 评估返回 `allowed=false`、`reason_code='risk_trading_disarmed'`（前提构造：`report.unknown_state=false` 且无未覆盖持仓，否则先命中 `unknown_state_reconcile_required` / `protection_unconfirmed`）；`reduce_risk/cancel/protection_maintenance/reconcile` 不受影响。**本断言只证明「armed=false 时新增风险被拒」，不证明「armed=true 且事件丢失时闸门会自动关闭」** | `evaluateRiskGate` |
| A-05 | suspend 有状态变化 → 写 **恰一条** `host.toggle`，`before_state.{armed}=true`、`after_state.{armed}=false`、`payload.kind='lifecycle'`、`payload.event='suspend'` | 审计行 |
| A-06 | 状态未变（已 false）→ 不写 `host.toggle`；resume 每次写 **恰一条** `config.change`/`live_reconcile`（`after_state.status='unknown'`） | 审计行计数 |
| A-07 | 审计抛错 → 闸门仍 disarm、`handle` 不抛、无错误外泄（日志不含异常原文中的敏感串） | 注入抛错库 |
| A-08 | resume → `invalidateHealth()` 被调用，且其后 `has_reconcile_result === false` 直到下一次成功 evaluate | 假健康端口 |
| A-09 | 唤醒后第一次 evaluate 失败 → `level='unknown'`、`green_safety_allowed=false`、`has_reconcile_result=false` | 假 provider 抛错 |
| A-10 | 唤醒后第一次 evaluate 成功 → `level='healthy'`、`has_reconcile_result=true`、`last_successful_reconcile_at=本次时刻` | 假 provider 正常 |
| A-11 | A-10 成立后 `gate.isArmed` 仍为 false（对账成功不自动 arm） | 同上 |
| A-12 | 同一 `request_id` 重放 → 返回首次结果、审计不增长 | 假库 |
| A-13 | 恢复中途再次 `suspend` → 保持 disarm；已完成的 evaluate 结果不改变 armed | 事件序列 |
| A-14 | 审计 payload/before/after 不含账户号明文、凭证值、价格数量；日志行同 | 脱敏断言 |
| A-15 | 退订一次即两端事件都停止；`dispose` 幂等；`window-all-closed`/`before-quit` 后 `listenerCount===0` | 假端口计数 |
| A-16 | 恢复路径对交易写接口调用计数 **0**（假端口类型级无写方法 + 静态扫描） | 端口成员白名单 |
| A-17 | `scan:live-recovery` 阳性对照每类规则命中（扫描非空转） | 脚本自检 |
| A-18 | `drill:live-recovery` 五场景（suspend / resume / 重复 / 评估失败 / 中途再睡）全部按契约结论，证据落 `output/issue-68/` | 演练输出 |

### 界面 V-01…V-06（FrontendBot 交付）
| 编号 | 断言 | 观察点 |
| :--- | :--- | :--- |
| V-01 | `loadLiveHealth()` 起步即渲染 `loading`，面板绿色标记在同帧清除 | 假 DOM |
| V-02 | 唤醒后读取到 `level='unknown'` → 面板不显示绿色「安全」，显示未知/待对账类文案 | 假 DOM |
| V-03 | 唤醒后读取到 `level='healthy' && has_reconcile_result=true` → 可显示绿色，且 `data_source` 徽章照旧标注 | 假 DOM |
| V-04 | `window.focus` 触发一次重拉（无新通道、无轮询） | 假 DOM 事件计数 |
| V-05 | 失败态（`ipc_internal`）→ 清空绿色、不沿用旧值 | 假 DOM |
| V-06 | 静态断言：IPC 通道集合与 `LiveHealthView` 字段集合均不变（11 字段、manifest 通道数不变） | 静态扫描 |

---

## §9 门禁与证据协议

**每切片合并前必须全绿（真实退出码，禁止管道吞码）**：
`npm run typecheck` · `npm test`（build + `node --test test/*.test.mjs` + `scan:ipc` + `scan:storage` + `scan:trade`）· `npm run scan:credential` · `npm run scan:live` · `npm run scan:safety` · `npm run scan:compat` · `npm run scan:health` · `npm run evidence:marker` · `npm run drill:live-health` · `npm run drill:live-safety` · **`npm run scan:recovery`（新增，须加入 package.json scripts）** · **`npm run drill:recovery`（新增）** · `npm run build`。

**证据**：`output/issue-68/` 存十三个门禁日志 + 演练输出 + 断言矩阵；`output/issue-68/slice-b/` 存界面切片证据。证据不含凭证、账户号明文；日志里标记值只出长度与指纹。

**测试计数**：不写死总数（基线随 #188 等已变化），以实现环境 `npm test` 实测为准，由实现者在首日登记到 `output/issue-68/`；契约不认「约等于」。

---

## §10 分流、顺序、回交

- **切片 A** → **BackendBot**（非界面）。基线 `origin/main` 76e585d，新分支 `zengyufei/trade-keel-68-slice-a`（或既有命名惯例），父 76e585d。
- **切片 B** → **FrontendBot**（界面）。与 A 无文件重叠，可并行；B 的断言用假桥，不依赖 A 的代码实现，但**合并顺序为 A 先 B 后**（B 合并前须在 A+B 组合树上全量复跑）。
- 每个切片：实现 → 冻结 head/tree → ArchBot 复核 → ReviewBot 独立复核（A）→ UIQABot 实测（B/V 断言，可选）→ PMBot 组合树全量并提请 owner 授权 → merge commit 合入 → 删远端分支。
- **回交**：两切片各自完成后向 ArchBot 回报 head/tree/父链/提交数/门禁真实性；ArchBot 复核后交 PMBot。
- **下一责任人**：ArchBot（复核与冻结）；PMBot（推送 PR、请 owner 授权、收口 #68）。

---

## §11 回滚与兼容

- **无数据迁移**：不新增表、不改列；审计事件写入既有 `audit_events`（历史事件不删）。
- **回滚**：revert 对应 merge commit；`TradingArmGate` 无持久化，回滚后行为回到「内存态、默认 false」。
- **兼容**：`live:health` 字段/通道/错误码零变化；`data_source` 仍只能 `synthetic|adapter`；不改变 sandbox/demo 行为。
- **发布顺序**：A → B；A 合入后 B 以 merge commit 并入最新 main 再全量复跑。

---

## §12 待决与已知限制

- **Q-68-1（待 owner/PM）**：生产级「重新 arm」入口不在本票，归 #74/#224；本票只保证不自动放开。若 owner 要求本票提供入口，须新出 R1 并扩范围。
- **Q-68-2（待议）**：事件丢失（OS 未发 resume）时闸门保持当前值，无看门狗；需要看门狗须新增阈值常量，属契约变更，另开票。
- **L-1（已知限制）**：窗口全程可见且休眠→唤醒未触发 `visibilitychange`/`focus` 时，面板可能残留上一帧视图直到下次触发；主进程已 disarm 且 `new_reconcile` 已失效，读取到的是 safety 值，但**残留帧本身未被断言覆盖**（依赖 Electron 实际行为，标为未验证）。
- **L-2（已知限制）**：事件丢失不可防御（同 Q-68-2）；跟进票 **#233**（看门狗，前置 #68 与 #74/#224/#76）。本票无生产 arm 入口（`arm()` 只在测试与策略回放），live 只读在 T7 恒不授予新增风险，故 T7 阶段该缺口可接受；进入 T8 托管后该缺口成立，须由 #233 关闭。
- **L-3（未验证）**：Electron 实窗口睡眠/唤醒目视验收不在本票（与 #66 同类未验证项）；自动化以注入端口与离屏渲染覆盖。
- **L-4（已知限制 / 测试面缺口）**：`index.ts` 装配层接线（`whenReady` 后订阅一次、`window-all-closed` 与 `before-quit` 双处 `releasePower()`）**无自动化用例**，证据为代码审读 + 端口与演练的等价序列（A-15）；属测试面缺口、非实现缺陷。前提记录（复核记录，ReviewBot）：当前窗口关闭语义为 hide，`window-all-closed` 仅在 `closeAllWindows()` 退出路径触发；若将来改为「关窗即销毁但应用常驻」，须复核该处退订是否会移除生命周期保护。
- **L-5（前置条件 / 未验证路径）**：`currentScope()`（`live-recovery-service.ts` 取会话 scope）与 `gateFor(scope)` 抛错时不执行 `disarm()`（异常被外层吞并）。二者当前均为同步内存读取（会话字段 / 缓存闸门），该路径不可达；若将来变为重操作（读库 / 网络），须复核「disarm 先于任何审计/IO」在该异常路径仍成立，并补断言。

---

## §13 版本与冻结

- 本文件为 **v1.5** 定稿，冻结后公布：行数、字节数、sha256（在定稿字节上计算，公布后不再编辑；修订出新版本号）。
- 版本历史：v1（259 行 / 25341 字节 / `f1a57cca…46fe4c`）→ v1.1（262 行 / 26930 字节 / `b879683d…fa3b1`：断言表述与跟进票挂接；白名单新增 `src/main/trade-session.ts` 一行只读访问器，复用既有 repository，不建第二数据库连接）→ v1.2（284 行 / 29462 字节 / `6380e057…0991`：新增 §5.1 复核判据与基线命中集合 38 行 / 4 文件）→ v1.3（285 行 / 30511 字节 / `fff789e7…ed48`：同名字段与 accessor 的 TS2300 冲突，访问器改名 `recoveryRepository`，字段不动；实现范围其余与断言不变）→ v1.4（288 行 / 32186 字节 / `5f71fc74…c6c9`：§6 订正 `dispose()` 职责归属——服务只释放内部状态并幂等，端口退订由装配层 `releasePower()` 双处成对完成；`occurred_at` 非法兜底写入文字。实现、断言、门禁不变）→ v1.5（本版：§7 订正 `occurred_at` 精度口径——生产端口毫秒、假端口秒级，幂等以完整字符串为准而非「同一秒」；§12 新增 L-4 / L-5。实现、断言、门禁不变）。
- 版本号规则：v1.6、v1.7… 每次口径变化（裁定、断言、边界、顺序）出一版；实现者遇到未覆盖冲突必须停并回报，不得自行解释。
